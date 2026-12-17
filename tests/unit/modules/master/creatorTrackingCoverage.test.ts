import { describe, expect, it } from 'vitest';
import { retainScan, type Item } from '@/modules/creator/media';
import { sampleTimes } from '@/modules/creator/project';
import type { Frame, Scan } from '@/modules/creator/scan';
import { sampleTracking, trackingCoverage } from '@/modules/creator/trackingCoverage';
import type { LivePose } from '@/modules/master/training/liveMotion';

const pose: LivePose = {
  surface: new Float32Array(),
  time: 0,
  angles: [0, 0, 0],
  lips: [0, 0, 0, 0, 0, 0],
  gaze: [0, 0, 0, 0],
  expression: [0, 0, 0, 0],
  lids: [0, 0],
  asymmetry: [0, 0],
  offset: [0, 0, 0],
  mouth: [0, 0, 0, 0],
};
function frame(tracking?: Frame['tracking'], head = false, shoulders = false): Frame {
  return {
    time: 0,
    face: [],
    body: [],
    extra: [],
    outline: [],
    tracking,
    pose: head ? pose : undefined,
    shoulders: shoulders ? [0, 0] : undefined,
  };
}
const frames = [
  frame('missing'),
  frame('acquired', true, true),
  frame('tracked', true, true),
  frame('missing', false, true),
  frame('cut'),
  frame('acquired', true),
  frame('tracked', false, true),
  frame('tracked', true, true),
  frame('missing'),
];

describe('Creator indexed tracking coverage', () => {
  it('counts genuine head and shoulder measurements, post-gap observations and reset boundaries', () => {
    expect(trackingCoverage({ duration: 1, frames })).toEqual({
      samples: 9,
      sceneResets: 1,
      head: { observed: 4, resumed: 2, longest: { first: 4, last: 5 } },
      shoulders: { observed: 5, resumed: 1, longest: { first: 5, last: 6 } },
    });
    expect(sampleTracking(frames[3])).toBe('Kopfpose fehlt · Schultern gemessen');
    expect(sampleTracking(frame('cut', true, true))).toBe(
      'Kopfpose gemessen · Schultern gemessen · Tracker neu gestartet',
    );
    expect(sampleTracking(frame('missing', true))).toBe('Kopfpose fehlt · Schultern fehlen');
  });

  it('does not infer data for old or incomplete results, while correctly reporting genuine loss', () => {
    expect(sampleTracking(frame())).toBeUndefined();
    expect(trackingCoverage({ duration: 0, frames })).toBeUndefined();
    expect(trackingCoverage({ duration: Infinity, frames })).toBeUndefined();
    expect(trackingCoverage({ duration: 1, frames: [] })).toBeUndefined();
    expect(trackingCoverage({ duration: 1, frames: [...frames, frame()] })).toBeUndefined();
    expect(trackingCoverage({ duration: 1, frames: [frame('missing'), frame('cut')] })).toEqual({
      samples: 2,
      sceneResets: 1,
      head: { observed: 0, resumed: 0, longest: { first: 1, last: 2 } },
      shoulders: { observed: 0, resumed: 0, longest: { first: 1, last: 2 } },
    });
  });

  it('uses the sparse sample grid rather than extrapolating across a long clip or trusting nonfinite geometry', () => {
    const duration = 120;
    const indexed = sampleTimes(duration).map((time, i) => ({
      ...frame(i === 0 || i === 719 ? 'acquired' : 'missing', i === 0 || i === 719),
      time,
    }));
    expect(indexed).toHaveLength(720);
    expect(indexed[1].time - indexed[0].time).toBeCloseTo(1 / 6);
    expect(trackingCoverage({ duration, frames: indexed })).toMatchObject({
      samples: 720,
      head: { observed: 2, resumed: 1, longest: { first: 2, last: 719 } },
      shoulders: { observed: 0, resumed: 0, longest: { first: 1, last: 720 } },
    });
    expect(
      sampleTracking({
        ...frame('cut', true, true),
        pose: { ...pose, angles: [0, NaN, 0] },
        shoulders: [NaN, 0],
      }),
    ).toBe('Kopfpose fehlt · Schultern fehlen · Tracker neu gestartet');
  });

  it('preserves only the compact counters when a full video preview is evicted', () => {
    const scan: Scan = { duration: 1, width: 640, height: 480, frames, thumbnail: 'thumb' };
    const file = new File(['mock'], 'test.webm', { type: 'video/webm' });
    const entries = ['a', 'b', 'c'].map((url): Item => ({ file, url, frame: 0, role: 'train' }));
    const a = retainScan(entries, 'a', scan, []);
    const b = retainScan(a, 'b', scan, [], 'b', 'a');
    const c = retainScan(b, 'c', scan, [], 'c', 'b');
    expect(c[0].result).toBeUndefined();
    expect(c[0].tracking).toEqual(a[0].tracking);
    expect(c[0].tracking?.head.observed).toBe(4);
    expect(c[0].tracking?.samples).toBe(9);
    expect(JSON.stringify(c[0].tracking)).not.toMatch(/surface|pose|face|url|name|time/i);
    const renewed = retainScan(c, 'a', { ...scan, frames: [frame('acquired', true, true)] }, []);
    expect(renewed[0].tracking?.samples).toBe(1);
    expect(renewed[0].tracking?.shoulders.longest).toBeUndefined();
  });
});
