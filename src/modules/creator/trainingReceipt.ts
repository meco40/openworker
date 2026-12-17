import type { AvatarManifest } from './avatarDatasetFormat';

export type TrainingReceipt = {
  comparison?: { side: number; frames: ComparisonFrame[] };
  frames: number;
  mouth?: string;
  available: number;
  photos: number;
  checked: number;
  passed: boolean;
  deltas: (number | null)[];
};
type ComparisonFrame = { index: number; ptsUs: number; original: string; generated: string };

function readComparison(value: unknown, side: unknown, count: number) {
  if (value === undefined) return;
  if ((side !== 128 && side !== 256 && side !== 512) || !Array.isArray(value) || value.length !== 8)
    return fail();
  const validPixels = (v: unknown) =>
    typeof v === 'string' && v.length === side * side * 4 && !/[^A-Za-z0-9+/]/.test(v);
  let previous = -1;
  const frames = value.map((entry, i) => {
    if (
      !entry ||
      entry.index !== Math.floor(((2 * i + 1) * count) / 16) ||
      !Number.isSafeInteger(entry.ptsUs) ||
      entry.ptsUs <= previous ||
      entry.ptsUs > 180000000 ||
      !validPixels(entry.original) ||
      !validPixels(entry.generated)
    )
      return fail();
    previous = entry.ptsUs;
    return entry as ComparisonFrame;
  });
  return { side, frames };
}

const fail = () => {
  throw Error('Der Bericht passt nicht zu den Lernquellen und dem Prüfclip dieses Pakets.');
};

function matches(actual: unknown, expected: { sha256: string }[]) {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    expected.every((e, i) => e.sha256 === actual[i])
  );
}

function counts(value: unknown, length: number, limit: number) {
  if (
    !Array.isArray(value) ||
    value.length !== length ||
    !value.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= limit)
  )
    return fail();
  return value as number[];
}

// Compare roles and every original, not filenames. A report describes an earlier
// local run, never an authorization, a model file or an activation request.
export function trainingReceipt(raw: unknown, manifest: AvatarManifest): TrainingReceipt {
  if (!raw || typeof raw !== 'object' || manifest.kind !== 'appearance') return fail();
  const report = raw as Record<string, unknown>;
  const clips = manifest.clips.filter((c) => c.role === 'target');
  const exclusions = clips.map((c) => c.exclusions?.ranges.map((r) => [r.startUs, r.endUs]) ?? []);
  if (
    report.trainExclusionsUs === undefined
      ? exclusions.some((r) => r.length)
      : JSON.stringify(report.trainExclusionsUs) !== JSON.stringify(exclusions)
  )
    return fail();
  const photos = manifest.photos?.filter((p) => p.role === 'train') ?? [];
  if (
    (report.format !== 'betaclaw.creator.target-rgb-v1' &&
      report.format !== 'betaclaw.creator.mouth-v1') ||
    report.heldoutUsedForFit !== false ||
    report.matchingEvaluationFrames !== 0 ||
    report.weightsChanged !== true ||
    typeof report.metricGate !== 'boolean' ||
    report.heldoutSha256 !== manifest.clips.find((c) => c.role === 'target-eval')?.sha256 ||
    !matches(report.trainClipSha256, clips) ||
    !matches(report.trainPhotoSha256, photos)
  )
    return fail();
  const digest = report.trainedWeightsSha256;
  if (
    report.format === 'betaclaw.creator.mouth-v1' &&
    (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest) || !photos.length)
  )
    return fail();
  const offered = counts(report.trainClipFrames, clips.length, 120);
  const used = counts(report.sampledTrainClipFrames, clips.length, 120);
  const draws = counts(report.trainPhotoDraws, photos.length, 3600);
  const [checked] = counts([report.heldoutFrames], 1, 120);
  if (!checked || used.some((n, i) => n > offered[i]) || offered.some((n) => !n)) return fail();
  const metrics = report.heldoutMetrics as Record<string, Record<string, unknown>> | undefined;
  const deltas = ['faceMae', 'mouthMae'].map((key) => {
    const ref = metrics?.warpOnly?.[key],
      fit = metrics?.trained?.[key];
    if (
      typeof ref !== 'number' ||
      typeof fit !== 'number' ||
      !(ref >= 0 && ref <= 1 && fit >= 0 && fit <= 1)
    )
      return fail();
    return ref > 0 ? (fit / ref - 1) * 100 : null;
  });
  return {
    ...(report.format === 'betaclaw.creator.mouth-v1' ? { mouth: digest as string } : {}),
    comparison: readComparison(report.comparison, report.side, checked),
    frames: used.reduce((a, b) => a + b, 0),
    available: offered.reduce((a, b) => a + b, 0),
    photos: draws.filter((n) => n > 0).length,
    checked,
    passed: report.metricGate,
    deltas,
  };
}

export async function readReceipt(file: File, manifest: AvatarManifest) {
  if (file.size > 17 * 1024 * 1024) throw Error('Der Prüfbericht ist zu groß.');
  return trainingReceipt(JSON.parse(await file.text()), manifest);
}
