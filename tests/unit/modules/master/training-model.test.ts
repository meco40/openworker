import { describe, expect, it } from 'vitest';

import {
  calibrate,
  canApprove,
  interpolate,
  neutral,
  selectClip,
  selectMotion,
  type Clip,
  type Job,
  type TrainingState,
} from '@/modules/master/training/model';

function fixture(): TrainingState {
  const clips: Clip[] = [
    {
      id: 'weak',
      scene: 'listen',
      split: 'train',
      rating: 1,
      frames: [neutral, { ...neutral, smile: 0.2 }],
    },
    {
      id: 'strong',
      scene: 'listen',
      split: 'train',
      rating: 5,
      frames: [neutral, { ...neutral, smile: 0.9 }],
    },
    {
      id: 'held-out',
      scene: 'listen',
      split: 'test',
      rating: 5,
      frames: [neutral, { ...neutral, smile: 1 }],
    },
  ];

  const job: Job = {
    id: 'candidate',
    status: 'ready',
    gain: 1.5,
    baselineId: null,
    progress: 40,
    steps: 40,
    weights: [1, 3],
    baselineWeights: [3, 0],
    samples: clips.map((clip) => ({
      id: clip.id,
      split: clip.split,
      rating: clip.rating,
      features: [1, clip.frames[1]?.smile ?? 0],
    })),
    trainCount: 2,
    testCount: 1,
    testMae: 1,
    baselineMae: 2,
    modelVersion: 'motion-ridge-v1',
    frameMs: 100,
    iterationsPerStep: 16,
    learningRate: 0.045,
    regularization: 0.012,
  };

  return {
    revision: 1,
    clips,
    jobs: [job],
    active: null,
    history: [],
  };
}

describe('Master motion training', () => {
  it('does not use a candidate before explicit activation', () => {
    const state = fixture();
    expect(selectMotion(state, 'listen')).toBeUndefined();
    expect(selectClip(state, 'listen', 'candidate')?.id).toBe('strong');

    state.active = 'candidate';
    expect(selectClip(state, 'listen')?.id).toBe('strong');
    expect(selectMotion(state, 'listen')?.[1]?.smile).toBe(1);
  });

  it('excludes test clips and unrelated scenes from gesture selection', () => {
    const state = fixture();
    state.active = 'candidate';
    expect(selectClip(state, 'listen')?.id).not.toBe('held-out');
    expect(selectClip(state, 'laugh')).toBeUndefined();
  });

  it('uses learned weights instead of the current rating', () => {
    const state = fixture();
    state.active = 'candidate';
    const job = state.jobs[0]!;
    job.weights = [5, -3];
    expect(selectClip(state, 'listen')?.id).toBe('weak');
  });

  it('rejects stale candidates and cancelled jobs', () => {
    const state = fixture();
    const job = state.jobs[0]!;
    expect(canApprove(state, job)).toBe(true);
    state.clips[0]!.rating = 4;
    expect(canApprove(state, job)).toBe(false);
    state.clips[0]!.rating = 1;
    job.status = 'cancelled';
    expect(canApprove(state, job)).toBe(false);
    expect(selectMotion(state, 'listen', job.id)).toBeUndefined();
  });

  it('clamps all calibrated channels without changing the source', () => {
    const source = {
      yaw: -0.3,
      pitch: 0.3,
      jaw: 0.8,
      blink: 1,
      smile: 0.9,
    };
    expect(calibrate(source, 1.5)).toEqual({
      yaw: -0.3,
      pitch: 0.3,
      jaw: 1,
      blink: 1,
      smile: 1,
    });
    expect(source.jaw).toBe(0.8);
  });

  it('interpolates on a fixed timebase and releases the final frame', () => {
    const frames = [neutral, { ...neutral, yaw: 0.2, smile: 1 }];
    expect(interpolate(frames, 50)?.yaw).toBeCloseTo(0.1);
    expect(interpolate(frames, 50)?.smile).toBeCloseTo(0.5);
    expect(interpolate(frames, 199)?.smile).toBe(1);
    expect(interpolate(frames, 200)).toBeUndefined();
    expect(interpolate(frames, -1)).toBeUndefined();
    expect(interpolate([], 0)).toBeUndefined();
  });
});
