import { cameraTracker } from './cameraTracker';
import { coverage } from './surface';
import { liveMotion, type LivePose, type Calibration } from './liveMotion';
import { pairedCapture, liveDurationMs } from './pairedCapture';

export type LiveStatus = {
  face: 'loading' | 'missing' | 'neutral' | 'tracking';
  fps: number;
  coverage?: string;
  accelerated?: boolean;
};
export type LiveSession = ReturnType<typeof liveSession>;

function release(stream?: MediaStream) {
  stream?.getTracks().forEach((track) => track.stop());
}

export function liveSession(
  video: HTMLVideoElement,
  events: {
    pose: (pose?: LivePose) => void;
    status: (status: LiveStatus) => void;
    stop: (reason?: string) => void;
    recording: (state: 'off' | 'pending' | 'on', result?: Blob, error?: string) => void;
  },
) {
  const controller = new AbortController();
  const { signal } = controller;
  let tracker: Awaited<ReturnType<typeof cameraTracker>> | undefined;
  let camera: MediaStream | undefined;
  let mic: MediaStream | undefined;
  let audio: ReturnType<typeof pairedCapture> | undefined;
  let recording = false;
  let timer: number | undefined;
  let frame: number | undefined;
  let calibration: Calibration | undefined;
  const calibrated = (value: Calibration) => {
    calibration = value;
  };
  let map = liveMotion(calibrated);
  let measured = 0,
    frames = 0,
    fps = 0;
  let last: LiveStatus['face'] = 'loading';

  function finish(keep: boolean, message?: string) {
    clearTimeout(timer);
    release(mic);
    mic = undefined;
    recording = false;
    const take = audio;
    audio = undefined;
    if (!take) return;
    const result = take.finish(keep);
    events.recording(
      'off',
      result,
      message ??
        (keep && !result
          ? 'Zu wenige Gesichtsdaten oder unterbrochene Tonspur. Bitte erneut aufnehmen.'
          : undefined),
    );
  }
  function stop(reason?: string, keep = true) {
    if (signal.aborted) return;
    controller.abort();
    if (frame !== undefined) video.cancelVideoFrameCallback(frame);
    release(camera);
    video.srcObject = null;
    tracker?.close();
    finish(keep && recording);
    events.pose();
    events.stop(reason);
  }

  async function tick(now: number, meta: VideoFrameCallbackMetadata) {
    if (!tracker || signal.aborted) return;
    try {
      // Snapshot the shared audio clock BEFORE inference. Where available,
      // subtract the camera delivery delay reported on the performance clock.
      const take = recording ? audio : undefined;
      const capture = meta.captureTime ?? now;
      const stamp = take ? take.timestamp() - Math.max(0, performance.now() - capture) / 1000 : 0;
      const { detail, points } = await tracker.detect(now);
      if (signal.aborted) return;
      let face: LiveStatus['face'] = 'missing';
      if (detail && points?.length === 478) {
        const pose = map(now, detail, points, video.videoWidth / video.videoHeight);
        face = pose ? 'tracking' : 'neutral';
        events.pose(pose);
        if (take && audio === take) take.frame(stamp, points, detail);
      }
      frames++;
      const update = now - measured >= 1000;
      if (update) {
        fps = Math.round((1000 * frames) / (now - measured));
        measured = now;
        frames = 0;
      }
      if (update || face !== last) {
        events.status({
          face,
          fps,
          accelerated: tracker.accelerated,
          coverage: detail?.surface ? coverage(detail.surface) : undefined,
        });
        last = face;
      }
      frame = video.requestVideoFrameCallback(tick);
    } catch {
      stop('Gesichtserkennung unterbrochen. Bitte Kamera neu starten.');
    }
  }

  function hide() {
    if (document.hidden) stop('Kamera und Mikrofon beim Tabwechsel gestoppt.');
  }

  async function start() {
    if (!navigator.mediaDevices?.getUserMedia || !video.requestVideoFrameCallback) {
      stop('Für das Live-Studio bitte einen aktuellen Browser auf localhost verwenden.');
      return;
    }
    document.addEventListener('visibilitychange', hide, { signal });
    window.addEventListener('pagehide', () => stop(), { signal });
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 60, max: 60 },
        },
        audio: false,
      });
      if (signal.aborted) return release(stream);
      camera = stream;
      stream
        .getVideoTracks()[0]
        .addEventListener('ended', () => stop('Kamera getrennt.'), { signal });
      video.srcObject = stream;
      await video.play();
      signal.throwIfAborted();
      const worker = await cameraTracker(
        video,
        { accelerated: true, compensate: false, withAudio: false, detailed: true },
        signal,
      );
      if (signal.aborted) return worker.close();
      tracker = worker;
      measured = performance.now();
      frame = video.requestVideoFrameCallback(tick);
    } catch (error) {
      stop(
        camera
          ? 'Lokale Gesichtserkennung konnte nicht starten.'
          : error instanceof DOMException && error.name === 'NotAllowedError'
            ? 'Kamerazugriff verweigert. Bitte im Browser freigeben.'
            : 'Keine Kamera verfügbar. Bitte Anschluss und Zugriff prüfen.',
      );
    }
  }
  async function record() {
    if (audio || signal.aborted || last !== 'tracking') return;
    events.recording('pending');
    let take: ReturnType<typeof pairedCapture> | undefined;
    try {
      take = pairedCapture({ width: video.videoWidth, height: video.videoHeight, calibration });
      audio = take;
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1 },
        video: false,
      });
      if (audio !== take) return release(stream);
      mic = stream;
      stream.getAudioTracks()[0].addEventListener(
        'ended',
        () => {
          if (audio === take) finish(false, 'Mikrofon getrennt. Aufnahme verworfen.');
        },
        { signal },
      );
      await take.start(stream);
      if (audio !== take) return;
      recording = true;
      timer = window.setTimeout(() => finish(true), liveDurationMs);
      events.recording('on');
    } catch {
      if (!signal.aborted && audio === take) {
        if (audio) finish(false, 'Mikrofon nicht verfügbar. Bitte Zugriff prüfen.');
        else events.recording('off', undefined, 'Audioaufnahme nicht verfügbar.');
      }
    }
  }
  return {
    start,
    stop,
    dispose: () => stop(undefined, false),
    record,
    finish: () => finish(recording),
    calibrate() {
      calibration = undefined;
      map = liveMotion(calibrated);
      events.pose();
      last = 'neutral';
      events.status({ face: last, fps, accelerated: tracker?.accelerated });
    },
  };
}
