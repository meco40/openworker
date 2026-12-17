import { driveSpeech, featureCount, outputs, type SpeechModel } from '../master/avatar/speechModel';
import type { Example } from './training';

export const minimumRows = 48;
const scales = [1, 0.25, 4] as const;
type Scale = (typeof scales)[number];
export type TrainingSettings = {
  regularization: 'auto' | Scale;
  weighting: 'frames' | 'clips';
};
export const defaultTrainingSettings: TrainingSettings = Object.freeze({
  regularization: 'auto',
  weighting: 'frames',
});

export function isTrainingSettings(value: unknown): value is TrainingSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes('regularization') || !keys.includes('weighting'))
    return false;
  const { regularization, weighting } = value as Partial<TrainingSettings>;
  return (
    (regularization === 'auto' || scales.some((scale) => regularization === scale)) &&
    (weighting === 'frames' || weighting === 'clips')
  );
}

// Preserve the effective sample count for ridge regularization. In clips
// mode each clip contributes the same total weight, even after trimming.
function weightedData(rows: Example[], ends: number[], weighting: TrainingSettings['weighting']) {
  const factors = new Float64Array(rows.length);
  const trainShares = ends.map((end, i) => {
    const start = ends[i - 1] ?? 0;
    const count = end - start;
    const equal = weighting === 'clips';
    factors.fill(equal ? rows.length / (ends.length * count) : 1, start, end);
    return equal ? 1 / ends.length : count / rows.length;
  });
  return { rows, factors, trainShares };
}
type TrainingData = ReturnType<typeof weightedData>;

// Collect sufficient statistics once per training fold. Neither the final
// fit nor regularization selection has access to the user's test videos.
function emptyStats() {
  const n = featureCount;
  const gram = Array.from({ length: n }, () => new Float64Array(n));
  const weights = outputs.map(() => Array<number>(n).fill(0));
  return { gram, weights, size: 0, mass: 0 };
}
type Stats = ReturnType<typeof emptyStats>;

function accumulate(
  { rows, factors }: TrainingData,
  start: number,
  end: number,
  stats = emptyStats(),
) {
  const { gram, weights } = stats;
  for (let index = start; index < end; index++) {
    const {
      feature: { x, gate },
      target,
    } = rows[index];
    const factor = factors[index];
    stats.mass += factor;
    for (let i = 0; i < featureCount; i++) {
      const a = x[i] * gate * factor;
      const scaled = a * gate;
      const row = gram[i];
      for (let j = 0; j <= i; j++) row[j] += scaled * x[j];
      for (let k = 0; k < outputs.length; k++) weights[k][i] += a * target![outputs[k]];
    }
  }
  stats.size += end - start;
  return stats;
}

// Reuse both folds for the final fit instead of repeating O(frames × features²) work.
function combine(left: Stats, right: Stats) {
  for (let i = 0; i < featureCount; i++) {
    for (let j = 0; j <= i; j++) left.gram[i][j] += right.gram[i][j];
    for (let k = 0; k < outputs.length; k++) left.weights[k][i] += right.weights[k][i];
  }
  left.size += right.size;
  left.mass += right.mass;
  return left;
}

// Ridge regression with a free intercept. A positive diagonal makes Cholesky
// stable even when adjacent windows or frequency bands are linearly dependent.
function solve(stats: Stats, scale: Scale) {
  const n = featureCount;
  const gram = stats.gram.map((row) => row.slice());
  const weights = stats.weights.map((row) => row.slice());
  // A subset may contain disproportionately long clips. Normalize its
  // average sample weight to one by rescaling the penalty equivalently.
  const penalty = scale * Math.max(4, stats.size * 0.04) * (stats.mass / stats.size);
  for (let i = 0; i < n; i++) {
    if (i) gram[i][i] += penalty;
    for (let j = 0; j <= i; j++) {
      let a = gram[i][j];
      for (let k = 0; k < j; k++) a -= gram[i][k] * gram[j][k];
      gram[i][j] = i === j ? Math.sqrt(a) : a / gram[j][j];
    }
  }
  for (const w of weights) {
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < i; j++) w[i] -= gram[i][j] * w[j];
      w[i] /= gram[i][i];
    }
    for (let i = n - 1; i >= 0; i--) {
      for (let j = i + 1; j < n; j++) w[i] -= gram[j][i] * w[j];
      w[i] /= gram[i][i];
    }
  }
  return weights;
}

// Keep related frames together. Prefer two disjoint groups of whole clips.
// In a single learning clip leave eight measurements out of the middle:
// at <=24 Hz that exceeds the span of the overlapping acoustic windows.
function split(ends: number[]) {
  const size = ends.at(-1) ?? 0;
  const midpoint = Math.floor(size / 2);
  if (ends.length === 1) {
    if (midpoint - 4 < minimumRows) return;
    return {
      leftEnd: midpoint - 4,
      rightStart: midpoint + 4,
      tuning: 'blocks' as const,
    };
  }
  const choices = ends.filter((end) => end >= minimumRows && size - end >= minimumRows);
  if (!choices.length) return;
  const cut = choices.reduce((best, end) =>
    Math.abs(end - midpoint) < Math.abs(best - midpoint) ? end : best,
  );
  return { leftEnd: cut, rightStart: cut, tuning: 'clips' as const };
}

export function tuningMode(trainEnds: number[], settings = defaultTrainingSettings) {
  return settings.regularization === 'auto' ? (split(trainEnds)?.tuning ?? 'fixed') : 'fixed';
}

function losses(stats: Stats, { rows, factors }: TrainingData, start: number, end: number) {
  return scales.map((scale) => {
    const model: SpeechModel = {
      version: 1,
      enabled: outputs.map(() => true),
      weights: solve(stats, scale),
    };
    let error = 0;
    for (let i = start; i < end; i++) {
      const { baseline, target, feature } = rows[i];
      // Evaluate the runtime's jaw and teeth constraints, not just
      // the unconstrained linear estimates.
      const prediction = driveSpeech(baseline, model, feature);
      for (const channel of outputs)
        error += factors[i] * (target![channel] - prediction[channel]) ** 2;
    }
    return error / outputs.length;
  });
}

export function calibrate(train: Example[], ends: number[], settings = defaultTrainingSettings) {
  if (!isTrainingSettings(settings)) throw Error('Ungültige Trainingseinstellungen.');
  const data = weightedData(train, ends, settings.weighting);
  const folds = split(ends);
  const automatic = settings.regularization === 'auto';
  let regularization: Scale = settings.regularization === 'auto' ? 1 : settings.regularization;
  let trials: { regularization: Scale; rmse: number }[] = [];
  let stats: Stats;
  if (folds) {
    // Use the same order of summation for a fixed setting as for an automatic
    // run, so manually replaying the chosen scale reproduces the exact weights.
    const left = accumulate(data, 0, folds.leftEnd);
    const right = accumulate(data, folds.rightStart, train.length);
    if (automatic) {
      const a = losses(left, data, folds.rightStart, train.length);
      const b = losses(right, data, 0, folds.leftEnd);
      // Default: each fold counts equally. With clip balancing, each whole
      // clip counts equally even when the groups contain different counts.
      const balanceClips = folds.tuning === 'clips' && settings.weighting === 'clips';
      const combined = a.map((loss, k) =>
        balanceClips
          ? (loss + b[k]) / (left.mass + right.mass)
          : (loss / right.mass + b[k] / left.mass) / 2,
      );
      trials = scales.map((scale, k) => ({ regularization: scale, rmse: Math.sqrt(combined[k]) }));
      const best = Math.min(...combined);
      // Require over 1% improvement in MSE, not RMSE, to leave the default.
      if (best < combined[0] * 0.99) regularization = scales[combined.indexOf(best)];
    }
    stats = combine(left, right);
    accumulate(data, folds.leftEnd, folds.rightStart, stats);
  } else {
    stats = accumulate(data, 0, train.length);
  }
  return {
    weights: solve(stats, regularization),
    tuning: automatic && folds ? folds.tuning : ('fixed' as const),
    regularization,
    trials,
    trainShares: data.trainShares,
    settings: { ...settings },
  };
}
