export type Motion = {
  yaw: number;
  pitch: number;
  jaw: number;
  blink: number;
  smile: number;
};

export const scenes = {
  listen: 'Zuhören',
  speak: 'Sprechen',
  pause: 'Pause',
  laugh: 'Lachen',
  interrupt: 'Unterbrechung',
} as const;

export type Scene = keyof typeof scenes;
export type Split = 'train' | 'test';

export type Clip = {
  id: string;
  scene: Scene;
  split: Split;
  rating: number;
  frames: Motion[];
};

export type Sample = {
  id: string;
  split: Split;
  rating: number;
  features: number[];
  score?: number;
};

export type Job = {
  id: string;
  status: 'running' | 'ready' | 'cancelled';
  gain: number;
  baselineId: string | null;
  progress: number;
  steps: number;
  weights: number[];
  baselineWeights: number[];
  samples: Sample[];
  trainCount: number;
  testCount: number;
  testMae: number | null;
  baselineMae: number | null;
  modelVersion: string;
  frameMs: number;
  iterationsPerStep: number;
  learningRate: number;
  regularization: number;
};

export type TrainingState = {
  revision: number;
  clips: Clip[];
  jobs: Job[];
  active: string | null;
  history: (string | null)[];
};

export type Command =
  | { action: 'add'; scene: Scene; split: Split; rating: number; frames: Motion[] }
  | { action: 'rate'; id: string; rating: number }
  | { action: 'delete' | 'step' | 'cancel' | 'approve'; id: string }
  | { action: 'start'; id: string; gain: number }
  | { action: 'rollback' };

export const neutral: Motion = {
  yaw: 0,
  pitch: 0,
  jaw: 0,
  blink: 0,
  smile: 0,
};

export const frameMs = 100;

export function calibrate(frame: Motion, gain: number): Motion {
  const scale = (value: number, min: number, max: number) =>
    Math.min(max, Math.max(min, value * gain));

  return {
    yaw: scale(frame.yaw, -0.3, 0.3),
    pitch: scale(frame.pitch, -0.3, 0.3),
    jaw: scale(frame.jaw, 0, 1),
    blink: scale(frame.blink, 0, 1),
    smile: scale(frame.smile, 0, 1),
  };
}

export function interpolate(frames: Motion[], elapsedMs: number): Motion | undefined {
  if (frames.length === 0 || elapsedMs < 0 || elapsedMs >= frames.length * frameMs) {
    return undefined;
  }
  const position = elapsedMs / frameMs;
  const index = Math.floor(position);
  const a = frames[index];
  if (!a) return undefined;
  const b = frames[index + 1] ?? a;
  const t = position - index;
  const mix = (from: number, to: number) => from + (to - from) * t;

  return {
    yaw: mix(a.yaw, b.yaw),
    pitch: mix(a.pitch, b.pitch),
    jaw: mix(a.jaw, b.jaw),
    blink: mix(a.blink, b.blink),
    smile: mix(a.smile, b.smile),
  };
}

export function selectClip(
  state: TrainingState,
  scene: Scene,
  jobId: string | null = state.active,
): Clip | undefined {
  const job = state.jobs.find((entry) => entry.id === jobId && entry.status === 'ready');
  if (!job) return undefined;

  let best: Clip | undefined;
  let bestScore = -Infinity;

  for (const sample of job.samples) {
    if (sample.split !== 'train') continue;
    const clip = state.clips.find((entry) => entry.id === sample.id);
    if (!clip || clip.scene !== scene || clip.split !== 'train') continue;
    const score =
      job.modelVersion === 'motion-mlp-v1'
        ? sample.score
        : sample.features.reduce(
            (sum, feature, index) => sum + feature * (job.weights[index] ?? 0),
            0,
          );
    if (score === undefined || !Number.isFinite(score)) continue;
    if (score > bestScore) {
      best = clip;
      bestScore = score;
    }
  }

  return best;
}

export function selectMotion(
  state: TrainingState,
  scene: Scene,
  jobId: string | null = state.active,
): Motion[] | undefined {
  const job = state.jobs.find((entry) => entry.id === jobId && entry.status === 'ready');
  if (!job) return undefined;
  return selectClip(state, scene, jobId)?.frames.map((frame) => calibrate(frame, job.gain));
}

export function canApprove(state: TrainingState, job: Job): boolean {
  return (
    job.status === 'ready' &&
    state.active !== job.id &&
    state.active === job.baselineId &&
    state.clips.length === job.samples.length &&
    job.samples.every((sample, index) => {
      const clip = state.clips[index];
      return clip?.id === sample.id && clip.split === sample.split && clip.rating === sample.rating;
    })
  );
}
