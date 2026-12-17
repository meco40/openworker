import { validAvatarExclusions, type AvatarExclusion } from './avatarDatasetFormat.ts';

export const donorChannels = [
  'jaw',
  'round',
  'mouthWidth',
  'blinkL',
  'blinkR',
  'yaw',
  'pitch',
  'roll',
] as const;
const motions = [
  [0, 1, 2],
  [0, 1, 2],
  [0, 1, 2],
  [3, 4],
  [3, 4],
  [5, 6, 7],
  [5, 6, 7],
  [5, 6, 7],
] as const;
type DonorRow = { ptsUs: number; values: readonly number[] };
type Clip = {
  clip: string;
  role: 'motion-train' | 'motion-eval';
  sourceSha256: string;
  rows: DonorRow[];
  exclusions?: { version: 1; ranges: AvatarExclusion[] };
};
type Package = {
  format: 'betaclaw.creator.avatar-motion';
  version: 1;
  channels: typeof donorChannels;
  clips: Clip[];
};
const tickUs = 40000;
const minStep = 8000;
const maxStep = 125000;
const minWindows = 12;
const maxDeltaPerTick = 3;
const maxCoefficient = 6;

const clipToRange = (x: number, i: number) => Math.max(i < 5 ? 0 : -1, Math.min(1, x));
const clamp = (x: number, limit: number) => Math.max(-limit, Math.min(limit, x));

function validRow(input: unknown): input is DonorRow {
  const row = input as DonorRow | null;
  return (
    !!row &&
    Number.isSafeInteger(row.ptsUs) &&
    row.ptsUs >= 0 &&
    row.ptsUs <= 7_200_000_000 &&
    Array.isArray(row.values) &&
    row.values.length === donorChannels.length &&
    row.values.every((v, i) => Number.isFinite(v) && v === clipToRange(v, i))
  );
}

function keys(value: object, required: readonly string[]) {
  return (
    Object.keys(value).length === required.length &&
    required.every((key) => Object.hasOwn(value, key))
  );
}

// Canonical exact equality, not identity matching or a similarity search.
// An offset in timestamp origin doesn't make the same motion independent.
// Don't flag clips with only immaterial movement from quantization.
function movingTimingKey(rows: readonly DonorRow[]) {
  const lower = [...rows[0].values];
  const upper = [...rows[0].values];
  for (const { values } of rows) {
    for (let i = 0; i < donorChannels.length; i++) {
      if (values[i] < lower[i]) lower[i] = values[i];
      if (values[i] > upper[i]) upper[i] = values[i];
    }
  }
  if (!upper.some((max, i) => max - lower[i] >= 0.01)) return;
  const origin = rows[0].ptsUs;
  return JSON.stringify(rows.map(({ ptsUs, values }) => [ptsUs - origin, ...values]));
}

function checked(value: unknown): Package {
  const p = value as Package | null;
  if (
    !p ||
    typeof p !== 'object' ||
    !keys(p, ['format', 'version', 'channels', 'clips']) ||
    p.format !== 'betaclaw.creator.avatar-motion' ||
    p.version !== 1 ||
    !Array.isArray(p.channels) ||
    p.channels.length !== donorChannels.length ||
    !p.channels.every((v, i) => v === donorChannels[i]) ||
    !Array.isArray(p.clips) ||
    p.clips.length < 3 ||
    p.clips.length > 64
  )
    throw Error('Ungültiges Bewegungsformat. Mindestens drei Clips sind nötig.');
  const hashes = new Set<string>();
  const names = new Set<string>();
  const observed = new Map<string, Clip['role']>();
  for (const clip of p.clips) {
    const hasMask = !!clip && typeof clip === 'object' && Object.hasOwn(clip, 'exclusions');
    if (
      !clip ||
      typeof clip !== 'object' ||
      !keys(clip, ['clip', 'role', 'sourceSha256', 'rows', ...(hasMask ? ['exclusions'] : [])]) ||
      typeof clip.clip !== 'string' ||
      !/^clip-[0-9]{2,3}$/.test(clip.clip) ||
      names.has(clip.clip) ||
      (clip.role !== 'motion-train' && clip.role !== 'motion-eval') ||
      typeof clip.sourceSha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(clip.sourceSha256) ||
      hashes.has(clip.sourceSha256) ||
      !Array.isArray(clip.rows) ||
      clip.rows.length < 16 ||
      clip.rows.length > 720
    )
      throw Error('Ungültiger oder bereits verwendeter Bewegungsclip.');
    hashes.add(clip.sourceSha256);
    names.add(clip.clip);
    if (hasMask) {
      if (clip.role !== 'motion-train') throw Error('Prüfclips müssen vollständig bleiben.');
      const mask = clip.exclusions;
      if (
        !mask ||
        typeof mask !== 'object' ||
        !keys(mask, ['version', 'ranges']) ||
        mask.version !== 1 ||
        !validAvatarExclusions(mask.ranges, 120_000_000) ||
        !mask.ranges.length ||
        mask.ranges.some((r, i) => i > 0 && mask.ranges[i - 1].endUs > r.startUs)
      )
        throw Error('Ungültiger Lernausschluss im Bewegungsclip.');
    }
    const ranges = clip.exclusions?.ranges ?? [];
    let time = -1;
    for (const row of clip.rows) {
      if (!validRow(row) || !keys(row, ['ptsUs', 'values']) || row.ptsUs <= time)
        throw Error('Ungültige, doppelte oder ungeordnete Bewegungszeitstempel.');
      if (ranges.some(({ startUs, endUs }) => row.ptsUs >= startUs && row.ptsUs < endUs))
        throw Error('Der Lernclip enthält eine ausgeschlossene Bewegungsmessung.');
      time = row.ptsUs;
    }
    const key = movingTimingKey(clip.rows);
    if (key !== undefined) {
      const prior = observed.get(key);
      if (prior && prior !== clip.role)
        throw Error('Identische Bewegungswiederholung in Lern- und Prüfclips.');
      observed.set(key, clip.role);
    }
  }
  if (
    p.clips.filter((clip) => clip.role === 'motion-train').length < 2 ||
    !p.clips.some((clip) => clip.role === 'motion-eval')
  )
    throw Error('Mindestens zwei Lernclips und ein separater Prüfclip sind nötig.');
  return p;
}

const median = (a: number[]) => a.sort((a, b) => a - b)[Math.floor(a.length / 2)];
const pair = (a: DonorRow, b: DonorRow) => b.ptsUs - a.ptsUs;
const speed = (a: DonorRow, b: DonorRow, i: number) =>
  clamp(((b.values[i] - a.values[i]) * tickUs) / pair(a, b), maxDeltaPerTick);

type Window = {
  older: DonorRow;
  previous: DonorRow;
  current: DonorRow;
  next: DonorRow;
};
type Series = { clip: Clip; windows: Window[]; cadenceUs: number; skipped: number };
function observations(clip: Clip): Series {
  const { rows } = clip;
  const cadenceUs = median(rows.slice(1).map((b, i) => pair(rows[i], b)));
  const gap = Math.min(maxStep, Math.max(50000, 2.1 * cadenceUs));
  const windows: Window[] = [];
  for (let i = 3; i < rows.length; i++) {
    const [older, previous, current, next] = rows.slice(i - 3, i + 1);
    const dt = [pair(older, previous), pair(previous, current), pair(current, next)];
    if (dt.some((v) => v < minStep || v > gap)) continue;
    // Even a single masked source frame may leave a gap shorter than the
    // normal cadence tolerance. An explicit review exclusion is a hard cut.
    if (
      clip.exclusions?.ranges.some(
        ({ startUs, endUs }) => startUs < next.ptsUs && endUs > older.ptsUs,
      )
    )
      continue;
    windows.push({ older, previous, current, next });
  }
  if (cadenceUs > maxStep || windows.length < minWindows)
    throw Error('Zu wenige zusammenhängende Bewegungsmessungen im Clip ' + clip.clip + '.');
  return { clip, windows, cadenceUs, skipped: rows.length - 3 - windows.length };
}

const features = ({ older, previous, current }: Omit<Window, 'next'>, channel: number) =>
  motions[channel].flatMap((i) => [speed(previous, current, i), speed(older, previous, i)]);
const dot = (a: readonly number[], b: readonly number[]) =>
  a.reduce((sum, v, i) => sum + v * b[i], 0);

function estimate(train: Series[], channel: number) {
  const n = motions[channel].length * 2;
  const gram = Array.from({ length: n }, () => new Float64Array(n));
  const right = new Float64Array(n);
  for (const { windows } of train) {
    const weight = 1 / (train.length * windows.length);
    for (const w of windows) {
      const row = features(w, channel);
      const wanted = speed(w.current, w.next, channel);
      for (let i = 0; i < n; i++) {
        const a = row[i] * weight;
        right[i] += a * wanted;
        for (let j = 0; j <= i; j++) gram[i][j] += a * row[j];
      }
    }
  }
  // Weighted ridge; each clip has total weight one before group averaging.
  const penalty = 0.000002 + (0.008 * gram.reduce((sum, row, i) => sum + row[i], 0)) / n;
  // Solve the small positive-definite normal system in place via Cholesky.
  for (let i = 0; i < n; i++) {
    gram[i][i] += penalty;
    for (let j = 0; j <= i; j++) {
      let a = gram[i][j];
      for (let k = 0; k < j; k++) a -= gram[i][k] * gram[j][k];
      gram[i][j] = i === j ? Math.sqrt(a) : a / gram[j][j];
    }
  }
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < i; j++) right[i] -= gram[i][j] * right[j];
    right[i] /= gram[i][i];
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let j = i + 1; j < n; j++) right[i] -= gram[j][i] * right[j];
    right[i] /= gram[i][i];
  }
  return Array.from(right, (value) => clamp(value, maxCoefficient));
}

const advance = (base: number, velocity: number, dt: number, channel: number) =>
  clipToRange(base + (clamp(velocity, maxDeltaPerTick) * dt) / tickUs, channel);

function assess(series: Series[], channel: number, weights: number[]) {
  const square = [0, 0, 0];
  const clipGains: boolean[] = [];
  for (const { windows } of series) {
    const losses = [0, 0, 0];
    for (const w of windows) {
      const current = w.current.values[channel],
        wanted = w.next.values[channel];
      const dt = pair(w.current, w.next);
      const steps = [
        current,
        advance(current, speed(w.previous, w.current, channel), dt, channel),
        advance(current, dot(features(w, channel), weights), dt, channel),
      ];
      steps.forEach((value, i) => {
        losses[i] += (value - wanted) ** 2 / windows.length;
      });
    }
    losses.forEach((loss, i) => {
      square[i] += loss / series.length;
    });
    clipGains.push(losses[2] <= losses[0] + 0.000001);
  }
  const [persistence, constantVelocity, fitted] = square.map(Math.sqrt);
  return {
    persistence,
    constantVelocity,
    fitted,
    // At least 3% RMSE benefit over both baselines, no material regression
    // relative to holding the last observation on any held-out clip.
    accepted:
      Math.min(persistence, constantVelocity) > 0.001 &&
      fitted < 0.97 * Math.min(persistence, constantVelocity) &&
      clipGains.every(Boolean),
  };
}

export const donorFocus = ['all', 'mouth', 'eyes', 'head'] as const;
type DonorFocus = (typeof donorFocus)[number];
const requestedChannel = (focus: DonorFocus, index: number) =>
  focus === 'all' || focus === (index < 3 ? 'mouth' : index < 5 ? 'eyes' : 'head');

export function trainDonorDynamics(input: unknown, focus: DonorFocus = 'all') {
  if (!donorFocus.includes(focus)) throw Error('Unbekannter Bewegungsschwerpunkt.');
  const pkg = checked(input);
  const series = pkg.clips.map(observations);
  const train = series.filter((s) => s.clip.role === 'motion-train');
  const evaluation = series.filter((s) => s.clip.role === 'motion-eval');
  const bounds = {
    minGapUs: minStep,
    maxGapUs: Math.min(maxStep, Math.max(50000, 2.1 * median(train.map((s) => s.cadenceUs)))),
  };
  return {
    format: 'betaclaw.creator.dynamics' as const,
    version: 1 as const,
    bounds,
    focus,
    channels: donorChannels.map((name, i) => {
      const requested = requestedChannel(focus, i);
      const weights = requested ? estimate(train, i) : Array<number>(2 * motions[i].length).fill(0);
      const scores = assess(evaluation, i, weights);
      return { name, requested, weights, ...scores, accepted: requested && scores.accepted };
    }),
    clips: {
      train: train.length,
      evaluation: evaluation.length,
      windows: train.reduce((sum, s) => sum + s.windows.length, 0),
      evaluationWindows: evaluation.reduce((sum, s) => sum + s.windows.length, 0),
      nonContiguous: series.reduce((sum, s) => sum + s.skipped, 0),
    },
  };
}

type DonorDynamics = ReturnType<typeof trainDonorDynamics>;

function validModel(value: DonorDynamics) {
  return (
    value?.format === 'betaclaw.creator.dynamics' &&
    value.version === 1 &&
    donorFocus.includes(value.focus) &&
    value.bounds?.minGapUs === minStep &&
    Number.isFinite(value.bounds.maxGapUs) &&
    value.bounds.maxGapUs >= 50000 &&
    value.bounds.maxGapUs <= maxStep &&
    Array.isArray(value.channels) &&
    value.channels.length === donorChannels.length &&
    value.channels.every((v, i) => {
      const requested = requestedChannel(value.focus, i);
      return (
        v?.name === donorChannels[i] &&
        v.requested === requested &&
        typeof v.accepted === 'boolean' &&
        Array.isArray(v.weights) &&
        v.weights.length === 2 * motions[i].length &&
        v.weights.every(
          (n) => Number.isFinite(n) && Math.abs(n) <= maxCoefficient && (requested || n === 0),
        ) &&
        [v.persistence, v.constantVelocity, v.fitted].every(
          (n) => Number.isFinite(n) && n >= 0 && n <= 2,
        ) &&
        (!v.accepted ||
          (requested &&
            Math.min(v.persistence, v.constantVelocity) > 0.001 &&
            v.fitted < 0.97 * Math.min(v.persistence, v.constantVelocity)))
      );
    })
  );
}

// An optional one-step correction on already observed target controls. It
// neither estimates identity nor generates speech or a complete animation.
export function forecastDonorDelta(
  model: DonorDynamics,
  context: readonly DonorRow[],
  nextPtsUs: number,
) {
  if (
    !validModel(model) ||
    context.length !== 3 ||
    !context.every(validRow) ||
    !Number.isSafeInteger(nextPtsUs)
  )
    return;
  const [older, previous, current] = context;
  const dt = nextPtsUs - current.ptsUs;
  if (
    [pair(older, previous), pair(previous, current), dt].some(
      (v) => v < model.bounds.minGapUs || v > model.bounds.maxGapUs,
    )
  )
    return;
  return model.channels.map(({ accepted, weights }, channel) =>
    accepted
      ? advance(
          current.values[channel],
          dot(features({ older, previous, current }, channel), weights),
          dt,
          channel,
        ) - current.values[channel]
      : 0,
  );
}
