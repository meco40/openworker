import { articulationSampler } from '../master/avatar/speechArticulation';
import {
  acousticReader,
  driveSpeech,
  featureCount,
  outputs,
  validModel,
  type AcousticFrame,
  type SpeechModel,
} from '../master/avatar/speechModel';
import { OUTPUT_SAMPLE_RATE } from '../master/voice/pcm/output';
import { datasetClipLimit } from './avatarDatasetFormat';
import { inspectTrackTiming } from './sourceTiming';
import type { Frame } from './scan';
import { calibrate, defaultTrainingSettings, minimumRows } from './speechCalibration';
import { bindScores, bindSources } from './trainingCohort';

export { defaultTrainingSettings, minimumRows };
export { isTrainingSettings, tuningMode, type TrainingSettings } from './speechCalibration';
export const minimumClosures = 3;
export const minimumGain = 3;
export const minimumCorrelation = 0.2;
export const minimumSpread = 0.025;
export const maximumRegression = 0.02;

export type Role = 'train' | 'test' | 'off';
export type Example = {
  feature: AcousticFrame;
  target?: number[];
  baseline: number[];
  excluded?: string;
};
export type Take = {
  hash: string;
  rows: Example[];
  valid: number;
  reason?: string;
  excluded?: { label: string; count: number }[];
};
export type Segment = [number, number];
export type Source = {
  role?: Role;
  take?: Take;
  error?: string;
  segment?: Segment;
  coverage?: number[];
};
export const coverageLabels = [
  'Drehung nach links',
  'Drehung nach rechts',
  'Blinzeln',
  'Lächeln',
  'Beide Schultern',
  'Halsbewegung',
];
export function coverage(frames: Frame[]) {
  const counts = coverageLabels.map(() => 0);
  for (const { pose, yaw, shoulders, extra, neckGuide } of frames) {
    if (!pose) continue;
    const found = [
      (yaw ?? 0) < -18,
      (yaw ?? 0) > 18,
      pose.lids.every((v) => v > 0.6),
      pose.lips[3] > 0.45,
      !!shoulders,
      !neckGuide && extra.some((value, j) => j >= 478 * 3 && j % 3 === 2 && value > 0),
    ];
    found.forEach((v, i) => {
      if (v) counts[i]++;
    });
  }
  return counts;
}

// Defend the normal equations from a corrupt measurement. x[0] is the free
// intercept, and the remaining inputs are bounded log energies/envelopes.
function validExample(row: Example) {
  if (!row?.feature || row.excluded !== undefined) return false;
  const {
    feature: { x, gate },
    target,
    baseline,
  } = row;
  if (
    !Array.isArray(target) ||
    !Array.isArray(baseline) ||
    !Number.isFinite(gate) ||
    !(gate > 0.1 && gate <= 1) ||
    !Array.isArray(x) ||
    x.length !== featureCount ||
    x[0] !== 1
  )
    return false;
  for (const channel of outputs) {
    if (
      !Number.isFinite(target[channel]) ||
      target[channel] < 0 ||
      target[channel] > 1 ||
      !Number.isFinite(baseline[channel]) ||
      baseline[channel] < 0 ||
      baseline[channel] > 1.000001
    )
      return false;
  }
  for (const value of x) if (!Number.isFinite(value) || Math.abs(value) >= 100) return false;
  return true;
}

export function usableRows({ role, take, segment }: Source) {
  const rows = take?.rows ?? [];
  if (role !== 'train' || !segment) return rows.filter(validExample);
  const [start, end] = segment;
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end >= rows.length ||
    end < start
  )
    return [];
  return rows.slice(start, end + 1).filter(validExample);
}
export const labels = ['Kiefer', 'Rundung', 'Zähne¹', 'Breite'];

const skip = (reason: string): Take => ({ hash: '', rows: [], valid: 0, reason });

async function decodeVoice(file: File, duration: number, signal: AbortSignal) {
  // decodeAudioData needs the complete container. Release the decoded channels
  // before hashing PCM and processing the acoustic windows.
  const context = new OfflineAudioContext(1, 1, OUTPUT_SAMPLE_RATE);
  const encoded = await file.arrayBuffer();
  signal.throwIfAborted();
  const audio = await context.decodeAudioData(encoded);
  signal.throwIfAborted();
  if (!(Math.abs(audio.duration - duration) <= 0.25)) {
    const { durationDeltaMs } = inspectTrackTiming(
      { durationSeconds: duration },
      { durationSeconds: audio.duration },
    );
    return durationDeltaMs === undefined
      ? 'Die Länge der Tonspur ist ungültig.'
      : 'Die Länge der Tonspur weicht um ' +
          Math.abs(durationDeltaMs).toLocaleString('de-DE') +
          ' ms vom Video ab. Erlaubt sind 250 ms.';
  }
  const channels = Array.from({ length: audio.numberOfChannels }, (_, i) =>
    audio.getChannelData(i),
  );
  const pcm = new Int16Array(audio.length);
  for (let i = 0; i < pcm.length; i++) {
    let sample = 0;
    // Preserve Float32 downmix rounding (and existing audio hashes) without a mono buffer.
    for (let c = 0; c < channels.length; c++)
      sample = Math.fround(sample + channels[c][i] / channels.length);
    pcm[i] = Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
  }
  return { pcm, audioDuration: audio.duration };
}

export async function analyzeVoice(
  file: File,
  frames: Frame[],
  width: number,
  duration: number,
  signal: AbortSignal,
): Promise<Take> {
  signal.throwIfAborted();
  if (duration > 120 || file.size > datasetClipLimit)
    return skip('Für das Training auf 2 Minuten und 150 MB kürzen.');
  if (!globalThis.crypto?.subtle)
    return skip('Für das Training ist localhost oder HTTPS erforderlich.');
  let decoded;
  try {
    decoded = await decodeVoice(file, duration, signal);
  } catch {
    signal.throwIfAborted();
    return skip('Keine lesbare Tonspur. MP4 mit AAC oder WebM mit Opus wählen.');
  }
  signal.throwIfAborted();
  if (typeof decoded === 'string') return skip(decoded);
  const { pcm, audioDuration } = decoded;
  const digest = await crypto.subtle.digest('SHA-256', pcm);
  signal.throwIfAborted();
  const hash = Array.from(new Uint8Array(digest), (x) => x.toString(16).padStart(2, '0')).join('');
  const read = acousticReader(pcm),
    standard = articulationSampler({ pcm });
  const rows: Example[] = [];
  const rejected = new Map<string, number>();
  let valid = 0,
    voiced = 0;
  for (const { mediaTime, time: requested, face, yaw, pose } of frames) {
    // Sample sound at the presented image where the decoder confirmed it.
    const time = mediaTime ?? requested;
    // Let navigation and cancellation run between costly acoustic windows.
    if (rows.length && rows.length % 64 === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      signal.throwIfAborted();
    }
    const feature = read(time);
    const row: Example = { feature, target: pose?.lips, baseline: standard(time, 'neutral') };
    const audible = feature.gate > 0.1 && time + 0.012 < audioDuration;
    if (audible) voiced++;
    let reason: string | undefined;
    if (!audible) reason = 'Zu leise oder ohne Ton';
    else if (!pose || !pose.lips.every(Number.isFinite) || !validExample(row))
      reason = 'Keine stabile Gesichtsmessung';
    else if (!(Math.abs(yaw ?? 90) < 35)) reason = 'Kopf zu weit gedreht';
    else if (
      ![13, 14, 61, 291, 33, 263].every((i) => {
        const p = face[i];
        return p && p.x > 0 && p.x < 1 && p.y > 0 && p.y < 1;
      })
    )
      reason = 'Augen oder Lippen am Bildrand';
    else if (!(Math.abs(face[61].x - face[291].x) * width >= 38)) reason = 'Mund zu klein';
    if (reason) {
      rejected.set(reason, (rejected.get(reason) ?? 0) + 1);
      row.target = undefined;
      row.excluded = reason;
    } else valid++;
    rows.push(row);
  }
  return {
    hash,
    rows,
    valid,
    excluded: Array.from(rejected, ([label, count]) => ({ label, count })).sort(
      (a, b) => b.count - a.count,
    ),
    reason: !voiced
      ? 'Ton zu leise oder stumm.'
      : !valid
        ? 'Mund und Augen frontal und näher aufnehmen.'
        : undefined,
  };
}

type Batch = {
  train: Example[];
  test: Example[];
  // Exclusive clip boundaries in the filtered, concatenated groups.
  trainEnds?: number[];
  testEnds?: number[];
};

const isClosure = (row: Example) => row.target![0] <= 0.05;

export function inspectDataset(sources: Source[]) {
  const train: Example[] = [],
    test: Example[] = [];
  const trainEnds: number[] = [],
    testEnds: number[] = [],
    duplicates: number[] = [];
  const hashes = new Set<string>();
  let issue: string | undefined;
  sources.forEach((source, i) => {
    const { take, role, error } = source;
    if (!role || role === 'off') return;
    if (error) {
      issue ??= 'Fehlerhafte Aufnahme erneut laden oder ausschließen.';
    } else if (!take) {
      issue ??= 'Die Analyse läuft. Du kannst weitere Videos hinzufügen.';
    } else if (take.reason || !take.hash) {
      issue ??= 'Ungeeignete Aufnahme ersetzen oder ausschließen.';
    } else if (hashes.has(take.hash)) {
      duplicates.push(i);
      issue ??= 'Gleiche Tonspur erkannt. Bitte zwei verschiedene Sätze verwenden.';
    } else {
      const rows = usableRows(source);
      if (!rows.length) {
        issue ??=
          role === 'train' && source.segment
            ? 'Keine verwertbaren Messungen im Lernbereich. Bereich zurücksetzen oder erweitern.'
            : 'Aufnahme ohne verwertbare Messungen ersetzen oder ausschließen.';
        return;
      }
      hashes.add(take.hash);
      const group = role === 'train' ? train : test;
      group.push(...rows);
      (role === 'train' ? trainEnds : testEnds).push(group.length);
    }
  });
  if (train.length < minimumRows)
    issue ??=
      'Für das Training fehlen ' + (minimumRows - train.length) + ' verwertbare Messungen mit Ton.';
  if (test.length < minimumRows)
    issue ??=
      'Für die Prüfung fehlen ' +
      (minimumRows - test.length) +
      ' Messungen aus einem anderen Video.';
  const batch = { train, test, trainEnds, testEnds };
  if (!issue) bindSources(batch, sources);
  return {
    issue,
    batch,
    summary: {
      train: train.length,
      test: test.length,
      trainClips: trainEnds.length,
      testClips: testEnds.length,
      trainClosures: train.filter(isClosure).length,
      testClosures: test.filter(isClosure).length,
      duplicates,
    },
  };
}

export function datasetSummary(sources: Source[]) {
  return inspectDataset(sources).summary;
}

export function prepare(sources: Source[]) {
  const { issue, batch } = inspectDataset(sources);
  return issue ?? batch;
}

// A long, easy clip must not mask a serious regression on a shorter one.
// Only the test set is read here, after the final weights have been frozen.
function score(test: Example[], ends: number[], predictions: number[][], channel: number) {
  let totalBefore = 0,
    totalAfter = 0,
    xx = 0,
    yy = 0,
    xy = 0,
    sum = 0,
    total = 0;
  let start = 0;
  const clips = ends.map((end) => {
    let before = 0,
      after = 0;
    for (let i = start; i < end; i++) {
      const x = test[i].target![channel];
      const y = predictions[i][channel];
      before += (x - test[i].baseline[channel]) ** 2;
      after += (x - y) ** 2;
      xx += x * x;
      yy += y * y;
      xy += x * y;
      sum += x;
      total += y;
    }
    const size = end - start;
    totalBefore += before;
    totalAfter += after;
    start = end;
    const standard = Math.sqrt(before / size);
    const candidate = Math.sqrt(after / size);
    return {
      before: standard,
      after: candidate,
      regression: candidate > standard + maximumRegression,
    };
  });
  const n = test.length;
  const before = Math.sqrt(totalBefore / n);
  const after = Math.sqrt(totalAfter / n);
  const variance = Math.max(0, xx - (sum * sum) / n);
  const spread = Math.sqrt(variance / n);
  const correlation = Math.max(
    -1,
    Math.min(
      1,
      (xy - (sum * total) / n) / Math.sqrt(Math.max(1e-12, variance * (yy - (total * total) / n))),
    ),
  );
  const gain = before ? (1 - after / before) * 100 : 0;
  const reasons: string[] = [];
  if (spread <= minimumSpread) reasons.push('Zu wenig Bewegung im Prüfmaterial.');
  if (!before) reasons.push('Der Standard trifft die Messung bereits genau.');
  if (spread > minimumSpread && correlation < minimumCorrelation)
    reasons.push('Der zeitliche Verlauf passt nicht zur Aufnahme.');
  if (before && gain < minimumGain)
    reasons.push('Der Fehler sinkt um weniger als ' + minimumGain + ' %.');
  clips.forEach(({ regression }, i) => {
    if (regression)
      reasons.push('In Prüfclip ' + (i + 1) + ' steigt der Fehler um mehr als zwei Punkte.');
  });
  return { summary: { before, after, correlation, spread, gain, reasons }, clips };
}

function scoreClosures(test: Example[], ends: number[], predictions: number[][]) {
  let total = 0,
    totalBefore = 0,
    totalAfter = 0;
  let start = 0;
  const clips = ends.map((end) => {
    let count = 0,
      before = 0,
      after = 0;
    for (let i = start; i < end; i++) {
      if (!isClosure(test[i])) continue;
      count++;
      const x = test[i].target![0];
      before += Math.abs(x - test[i].baseline[0]);
      after += Math.abs(x - predictions[i][0]);
    }
    total += count;
    totalBefore += before;
    totalAfter += after;
    start = end;
    return {
      count,
      before: before / Math.max(1, count),
      after: after / Math.max(1, count),
      regression: count >= minimumClosures && after > before + count * maximumRegression,
    };
  });
  const first = clips.findIndex((clip) => clip.regression);
  const summary = {
    count: total,
    before: totalBefore / Math.max(1, total),
    after: totalAfter / Math.max(1, total),
    regression: first < 0 ? undefined : first + 1,
  };
  const reasons: string[] = [];
  if (total < minimumClosures) reasons.push('Zu wenige Messungen mit geschlossenen Lippen.');
  else if (summary.after > summary.before + maximumRegression)
    reasons.push('Der Lippenschluss verschlechtert sich um mehr als zwei Punkte.');
  clips.forEach(({ regression }, i) => {
    if (regression)
      reasons.push(
        'Der Lippenschluss verschlechtert sich in Prüfclip ' +
          (i + 1) +
          ' um mehr als zwei Punkte.',
      );
  });
  return { summary, clips, reasons };
}

function checkGroup(rows: Example[], ends: number[]) {
  const message = 'Unvollständige Trainings- oder Prüfdaten.';
  if (rows.length < minimumRows || ends.at(-1) !== rows.length) throw Error(message);
  let start = 0;
  for (const end of ends) {
    if (!Number.isInteger(end) || end <= start) throw Error(message);
    start = end;
  }
  for (const row of rows) if (!validExample(row)) throw Error(message);
}

export function fit(batch: Batch, settings = defaultTrainingSettings) {
  const { train, test, trainEnds = [train.length], testEnds = [test.length] } = batch;
  checkGroup(train, trainEnds);
  checkGroup(test, testEnds);
  const { weights, ...calibration } = calibrate(train, trainEnds, settings);
  const model: SpeechModel = {
    version: 1,
    weights,
    enabled: outputs.map(() => true),
  };
  if (!validModel(model)) throw Error('Kein stabiles Profil. Bitte andere Lernclips verwenden.');
  const predictions = test.map(({ baseline, feature }) =>
    driveSpeech(baseline, model, feature, false),
  );
  const closure = scoreClosures(test, testEnds, predictions);
  const channels = outputs.map((channel, k) => {
    // The teeth are limited by the actual jaw. Re-evaluate the candidate
    // with the standard jaw whenever the jaw did not qualify.
    if (channel === 2 && !model.enabled[0]) {
      test.forEach(({ baseline, feature }, i) => {
        predictions[i] = driveSpeech(baseline, model, feature, false);
      });
    }
    const { summary, clips } = score(test, testEnds, predictions, channel);
    const reasons = channel === 0 ? [...closure.reasons, ...summary.reasons] : summary.reasons;
    model.enabled[k] = reasons.length === 0;
    return { summary: { ...summary, reasons, reason: reasons.at(0) }, clips };
  });
  return {
    model,
    scores: bindScores(
      batch,
      channels.map((channel) => channel.summary),
    ),
    clipScores: testEnds.map((end, i) => ({
      count: end - (testEnds[i - 1] ?? 0),
      scores: channels.map((channel) => channel.clips[i]),
      closure: closure.clips[i],
    })),
    count: test.length,
    testClips: testEnds.length,
    trainCount: train.length,
    trainClips: trainEnds.length,
    ...calibration,
    closure: closure.summary,
  };
}
export type Report = ReturnType<typeof fit>;
