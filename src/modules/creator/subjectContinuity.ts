import type { Point } from '../master/training/surface';

type Region = { x: number; y: number; size: number; time: number };

function region(points: readonly Point[], aspect: number, time: number): Region {
  const left = points[234];
  const right = points[454];
  const top = points[10];
  const bottom = points[152];
  const span = (a: Point, b: Point) => Math.hypot((a.x - b.x) * aspect, a.y - b.y);
  return {
    x: ((left.x + right.x + top.x + bottom.x) * aspect) / 4,
    y: (left.y + right.y + top.y + bottom.y) / 4,
    size: Math.max(span(left, right), 0.72 * span(top, bottom)),
    time,
  };
}

export type SubjectState = 'tracking' | 'missing' | 'ambiguous' | 'interrupted';

// Only transient position/scale continuity; no embedding, face matching, or
// identity assumption. Similar-looking or co-located geometry can still pass.
export function createSubjectContinuity(strict: boolean) {
  let previous: Region | undefined;
  let missed = false;
  let blocked = false;
  function reset() {
    previous = undefined;
    missed = false;
    blocked = false;
  }
  function update(
    time: number,
    aspect: number,
    points: readonly Point[] | undefined,
    faceCount: number,
  ): SubjectState {
    if (strict && faceCount > 1) {
      blocked = true;
      return 'ambiguous';
    }
    if (blocked) return 'interrupted';
    // The preview smoother already checked all 478 points. Any unaccepted
    // input is evidence of a gap, never evidence of another matched person.
    if (!points) {
      missed = true;
      return 'missing';
    }
    const current = region(points, aspect, time);
    if (previous) {
      const larger = Math.max(current.size, previous.size);
      const smaller = Math.min(current.size, previous.size);
      const gap = Math.hypot(current.x - previous.x, current.y - previous.y);
      // A normal head turn and a brief occlusion within the same patch
      // shouldn't require re-arming. Only gross changes interrupt a track.
      if (
        gap > 1.12 * larger ||
        larger > 1.95 * smaller ||
        (strict && missed && time - previous.time > 1000)
      ) {
        blocked = true;
        return 'interrupted';
      }
    }
    previous = current;
    missed = false;
    return 'tracking';
  }
  return { update, reset };
}
