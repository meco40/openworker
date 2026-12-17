export type SourceTime = { seconds: number; basis: 'presented' | 'container' | 'requested' };
type Extent = { startSeconds?: number; durationSeconds?: number };
const time = (value: number | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const finite = (value: number | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const ms = (seconds: number) => Math.round(seconds * 10000) / 10;

export function videoTimestamp(requestedSeconds: number, presentedSeconds?: number): SourceTime {
  if (time(presentedSeconds)) return { seconds: presentedSeconds, basis: 'presented' };
  if (!time(requestedSeconds)) throw Error('Ungültiger Zeitpunkt für die Videoanalyse.');
  return { seconds: requestedSeconds, basis: 'requested' };
}

export function inspectTrackTiming(video: Extent, audio: Extent) {
  // Both starts come from the same container clock (negative starts may be legal).
  // Do not fill missing starts with zero or equate matching length with sync.
  const startDeltaMs =
    finite(video.startSeconds) && finite(audio.startSeconds)
      ? ms(audio.startSeconds - video.startSeconds)
      : undefined;
  const durationDeltaMs =
    time(video.durationSeconds) && time(audio.durationSeconds)
      ? ms(audio.durationSeconds - video.durationSeconds)
      : undefined;
  return { basis: 'container' as const, startDeltaMs, durationDeltaMs };
}

export type AvReference = {
  // Corresponding visible/audible occurrences of the same independently
  // identified event, mapped to one source timeline by the caller.
  video: SourceTime;
  audioSeconds: number;
  uncertaintyMs: number;
};

export function inspectAvReferences(events: readonly AvReference[]) {
  // One offset is only meaningful at the sampled event. Unknown/approximate
  // seek timestamps are unqualified, as are duplicate or reordered markers.
  const samples: { atSeconds: number; offsetMs: number; uncertaintyMs: number }[] = [];
  let lastVideo = -Infinity,
    lastAudio = -Infinity;
  for (const { video, audioSeconds, uncertaintyMs } of events) {
    if (
      video.basis === 'requested' ||
      !time(video.seconds) ||
      !time(audioSeconds) ||
      !time(uncertaintyMs) ||
      video.seconds <= lastVideo ||
      audioSeconds <= lastAudio
    )
      return { basis: 'out-of-scope' as const, samples: [] };
    lastVideo = video.seconds;
    lastAudio = audioSeconds;
    samples.push({
      atSeconds: video.seconds,
      offsetMs: ms(audioSeconds - video.seconds),
      uncertaintyMs,
    });
  }
  return {
    basis: samples.length ? ('reference-events' as const) : ('out-of-scope' as const),
    samples,
  };
}

// Observe only timestamps actually emitted by the decoder/compositor. The
// caller correlates each ticket with one paused seek; never guess PTS from fps.
export function observePresentation(video: HTMLVideoElement, signal: AbortSignal) {
  let frame: number | undefined;
  let sequence = 0;
  let wake: (() => void) | undefined;
  let timedOut = false;
  let lastPts = 0;
  let present: { mediaTime: number; clockTime: number } | undefined;
  let closed = signal.aborted;
  const enabled =
    typeof video.requestVideoFrameCallback === 'function' &&
    typeof video.cancelVideoFrameCallback === 'function';
  function close() {
    if (closed) return;
    closed = true;
    wake?.();
    signal.removeEventListener('abort', close);
    if (frame !== undefined) video.cancelVideoFrameCallback(frame);
  }
  function next(_now: number, value: VideoFrameCallbackMetadata) {
    if (closed) return;
    sequence++;
    present =
      !video.seeking && video.paused && time(value.mediaTime)
        ? { mediaTime: value.mediaTime, clockTime: video.currentTime }
        : undefined;
    frame = video.requestVideoFrameCallback(next);
    if (present) {
      timedOut = false;
      wake?.();
    }
  }
  if (enabled && !closed) {
    signal.addEventListener('abort', close, { once: true });
    frame = video.requestVideoFrameCallback(next);
  }
  function read(tick: number, requested: number) {
    // A late callback may belong to a prior seek. Prefer "requested" over a
    // timestamp that disagrees by more than two common frame intervals.
    const current =
      !closed &&
      sequence > tick &&
      !video.seeking &&
      video.paused &&
      Math.abs(video.currentTime - requested) <= 0.008 &&
      present !== undefined &&
      present.mediaTime >= lastPts &&
      (!Number.isFinite(video.duration) || present.mediaTime <= video.duration) &&
      Math.abs(present.clockTime - requested) <= 0.008 &&
      Math.abs(present.mediaTime - requested) <= 0.084
        ? present.mediaTime
        : undefined;
    return videoTimestamp(requested, current);
  }
  return {
    close,
    ticket: () => sequence,
    read,
    async afterSeek(tick: number, requested: number) {
      // Fast inference can finish before the compositor. Don't pay a timeout
      // per sample in hidden tabs or browsers that never present paused seeks.
      if (enabled && !closed && !timedOut && read(tick, requested).basis === 'requested') {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            timedOut = true;
            wake?.();
          }, 50);
          wake = () => {
            clearTimeout(timer);
            wake = undefined;
            resolve();
          };
        });
      }
      const stamp = read(tick, requested);
      if (stamp.basis === 'presented') lastPts = stamp.seconds;
      return stamp;
    },
  };
}
