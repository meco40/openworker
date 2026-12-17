import type { Frame, Scan } from './scan';

type Channel = {
  observed: number;
  resumed: number;
  // One-based positions in the clip, inclusive at both ends.
  longest?: { first: number; last: number };
};
export type TrackingCoverage = {
  samples: number;
  sceneResets: number;
  head: Channel;
  shoulders: Channel;
};

const headObserved = ({ pose, tracking }: Frame) =>
  tracking !== 'missing' &&
  pose?.angles.length === 3 &&
  pose.angles.every(Number.isFinite) &&
  pose.offset.length === 3 &&
  pose.offset.every(Number.isFinite);
const shouldersObserved = ({ shoulders }: Frame) => !!shoulders?.every(Number.isFinite);

function coverage(frames: Frame[], measure: (frame: Frame) => boolean): Channel {
  let observed = 0,
    resumed = 0;
  let start: number | undefined, longest: Channel['longest'];
  const endGap = (last: number) => {
    if (start !== undefined && (!longest || last - start > longest.last - longest.first))
      longest = { first: start, last };
    start = undefined;
  };
  frames.forEach((frame, i) => {
    if (!measure(frame)) {
      start ??= i + 1;
    } else {
      if (start !== undefined && observed > 0) resumed++;
      endGap(i);
      observed++;
    }
  });
  endGap(frames.length);
  return { observed, resumed, longest };
}

// Indexed tracking and live playback are different data paths. Do not infer
// a missing measurement when the tracker did not provide any provenance.
export function trackingCoverage({ duration, frames }: Pick<Scan, 'duration' | 'frames'>) {
  if (
    !Number.isFinite(duration) ||
    duration <= 0 ||
    !frames.length ||
    frames.some((frame) => frame.tracking === undefined)
  )
    return;
  return {
    samples: frames.length,
    sceneResets: frames.filter((frame) => frame.tracking === 'cut').length,
    head: coverage(frames, headObserved),
    shoulders: coverage(frames, shouldersObserved),
  } satisfies TrackingCoverage;
}

export function sampleTracking(frame: Frame) {
  if (frame.tracking === undefined) return;
  return (
    'Kopfpose ' +
    (headObserved(frame) ? 'gemessen' : 'fehlt') +
    ' · Schultern ' +
    (shouldersObserved(frame) ? 'gemessen' : 'fehlen') +
    (frame.tracking === 'cut' ? ' · Tracker neu gestartet' : '')
  );
}
