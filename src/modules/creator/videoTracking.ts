import { cameraTracker } from '../master/training/cameraTracker';
import { createMeshTemporal } from './meshTemporal';
import type { Frame } from './scan';
import { createSubjectContinuity, type SubjectState } from './subjectContinuity';

export type VideoMeshStatus = 'idle' | 'loading' | 'unsupported' | 'error' | SubjectState;
export type VideoMesh = { status: VideoMeshStatus; frame?: Frame };
type Tracker = Awaited<ReturnType<typeof cameraTracker>>;

const freshMs = 220;
const rasterSize = 1280;

export function observeVideoMesh(
  video: HTMLVideoElement,
  publish: (state: VideoMesh) => void,
  open = cameraTracker,
  strictSingleFace = false,
) {
  if (
    typeof video.requestVideoFrameCallback !== 'function' ||
    typeof video.cancelVideoFrameCallback !== 'function' ||
    typeof Worker === 'undefined' ||
    typeof OffscreenCanvas === 'undefined' ||
    typeof createImageBitmap !== 'function'
  ) {
    publish({ status: 'unsupported' });
    return;
  }

  const events = new AbortController();
  const options = { signal: events.signal };
  let loader: AbortController | undefined;
  let tracker: Tracker | undefined;
  let busy = false;
  let active = false;
  let status: VideoMeshStatus | undefined;
  let callback: number | undefined;
  let expiry: number | undefined;
  let latestTime = -1;
  let analysisWidth = 0;
  let analysisHeight = 0;
  const temporal = createMeshTemporal();
  const continuity = createSubjectContinuity(strictSingleFace);
  let reset = true;
  let gpu = true;
  let generation = 0;

  function report(next: VideoMeshStatus, frame?: Frame) {
    if (events.signal.aborted || (next === status && !frame)) return;
    status = next;
    publish({ status: next, frame });
  }

  function cancelFrame() {
    if (callback !== undefined) video.cancelVideoFrameCallback(callback);
    callback = undefined;
    window.clearTimeout(expiry);
  }

  function suspend(next: VideoMeshStatus = 'idle') {
    active = false;
    generation++;
    latestTime = -1;
    temporal.reset();
    reset = true;
    cancelFrame();
    report(next);
  }

  function discardTracker() {
    loader?.abort();
    loader = undefined;
    tracker?.close();
    tracker = undefined;
    busy = false;
    reset = true;
  }

  function canTrack() {
    return (
      !video.paused && !video.ended && !video.seeking && !document.hidden && video.readyState >= 2
    );
  }

  function error() {
    suspend('error');
    discardTracker();
  }

  function prepare() {
    if (tracker || loader) return;
    const run = new AbortController();
    loader = run;
    const width = video.videoWidth;
    const height = video.videoHeight;
    const scale = rasterSize / Math.max(width, height);
    const resize =
      scale < 1
        ? {
            resizeWidth: Math.max(1, Math.round(width * scale)),
            resizeHeight: Math.max(1, Math.round(height * scale)),
            resizeQuality: 'medium' as const,
          }
        : undefined;
    analysisWidth = resize?.resizeWidth ?? width;
    analysisHeight = resize?.resizeHeight ?? height;
    void open(
      video,
      {
        accelerated: gpu,
        compensate: false,
        withAudio: false,
        clip: 'displayed',
        strictSingleFace,
      },
      run.signal,
      resize,
    )
      .then((value) => {
        if (run.signal.aborted) {
          value.close();
          return;
        }
        tracker = value;
      })
      .catch(() => {
        if (!run.signal.aborted) error();
      })
      .finally(() => {
        if (loader === run) loader = undefined;
      });
  }

  function schedule() {
    if (!active || callback !== undefined) return;
    const run = generation;
    callback = video.requestVideoFrameCallback((now, metadata) => {
      if (run !== generation) return;
      callback = undefined;
      if (!canTrack()) {
        suspend();
        return;
      }
      presented(now, metadata);
      schedule();
    });
  }

  function begin() {
    if (active || !canTrack() || events.signal.aborted) return;
    active = true;
    report('loading');
    prepare();
    schedule();
  }

  function presented(now: DOMHighResTimeStamp, { mediaTime }: VideoFrameCallbackMetadata) {
    if (!Number.isFinite(mediaTime) || mediaTime < 0 || mediaTime === latestTime) return;
    if (latestTime >= 0 && mediaTime < latestTime) {
      // A looping or externally repositioned element can jump even before
      // the seeking event. Discard in-flight results from the old timeline.
      generation++;
      temporal.reset();
      continuity.reset();
      reset = true;
      window.clearTimeout(expiry);
      report('loading');
    }
    latestTime = mediaTime;
    const worker = tracker;
    if (!worker || busy) return;
    const run = generation;
    busy = true;
    const restart = reset;
    reset = false;
    // Capture only in a presented-frame callback and never queue a bitmap.
    // The tracker immediately snapshots the current element before awaiting.
    void worker
      .detect(mediaTime * 1000 + 1, restart)
      .then((result) => {
        if (!active || !canTrack() || run !== generation || tracker !== worker) return;
        window.clearTimeout(expiry);
        const age = Math.max(
          performance.now() - now,
          ((latestTime - mediaTime) * 1000) / Math.max(video.playbackRate, 0.25),
        );
        const aspect = analysisWidth / analysisHeight;
        const faceCount = result.faceCount ?? 0;
        if (result.cut) {
          temporal.reset();
          continuity.reset();
        }
        if (age >= freshMs) {
          temporal.reset();
          // A delayed completion from this same sequence may still warn
          // of a cut or ambiguity; its old landmarks must never be shown.
          if (strictSingleFace && faceCount > 1) {
            continuity.update(mediaTime * 1000, aspect, undefined, faceCount);
            report('interrupted');
          } else if (result.cut || (status !== 'interrupted' && status !== 'ambiguous')) {
            report('loading');
          }
          return;
        }
        const mesh = temporal.update(
          mediaTime * 1000,
          result.points,
          analysisWidth,
          analysisHeight,
        );
        // A held frame is not a new observation. Check geometric continuity
        // on accepted *raw* landmarks, so filters can't hide a gross jump.
        const plausible = mesh.status === 'tracking' && mesh.points;
        const subject = continuity.update(
          mediaTime * 1000,
          aspect,
          plausible ? result.points : undefined,
          faceCount,
        );
        if (subject !== 'tracking' || !plausible) {
          if (subject === 'ambiguous' || subject === 'interrupted') temporal.reset();
          report(subject === 'tracking' ? 'missing' : subject);
          return;
        }
        report('tracking', {
          time: mediaTime,
          mediaTime,
          face: plausible,
          body: [],
          outline: [],
          extra: [],
        });
        // Keep neither a face from the previous shot nor one that outlives
        // the freshest presented sample. No geometry is synthesized.
        expiry = window.setTimeout(() => {
          if (run === generation) {
            temporal.reset();
            report('loading');
          }
        }, freshMs - age);
      })
      .catch(() => {
        if (tracker !== worker) return;
        if (worker.accelerated && gpu) {
          gpu = false;
          discardTracker();
          if (active && canTrack()) {
            report('loading');
            prepare();
          }
        } else {
          error();
        }
      })
      .finally(() => {
        if (tracker === worker) busy = false;
      });
  }

  const stop = () => suspend();
  function restart() {
    suspend();
    discardTracker();
    begin();
  }
  video.addEventListener('playing', begin, options);
  video.addEventListener(
    'seeking',
    () => {
      continuity.reset();
      suspend();
    },
    options,
  );
  video.addEventListener('seeked', begin, options);
  for (const event of ['pause', 'ended', 'waiting']) {
    video.addEventListener(event, stop, options);
  }
  video.addEventListener('resize', restart, options);
  for (const event of ['emptied', 'loadstart']) {
    video.addEventListener(
      event,
      () => {
        continuity.reset();
        suspend();
        discardTracker();
      },
      options,
    );
  }
  video.addEventListener('error', error, options);
  document.addEventListener(
    'visibilitychange',
    () => {
      if (document.hidden) {
        suspend();
        discardTracker();
      } else begin();
    },
    options,
  );
  function close() {
    events.abort();
    suspend();
    discardTracker();
  }
  function reacquire() {
    continuity.reset();
    suspend();
    begin();
  }
  window.addEventListener('pagehide', close, options);
  report('idle');
  begin();
  return { close, reacquire };
}
