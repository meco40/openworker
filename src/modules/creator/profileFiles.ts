import { validModel, type SpeechModel } from '../master/avatar/speechModel';
import { matchesCohort } from './trainingCohort';
import {
  inspectDataset,
  labels,
  maximumRegression,
  minimumClosures,
  minimumCorrelation,
  minimumGain,
  minimumRows,
  minimumSpread,
  type Report,
  type Source,
} from './training';

const profileFormat = 'betaclaw.creator.voice';
const maxProfileBytes = 32 * 1024;

function json(data: unknown) {
  return new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
}

export function profileFile(model: SpeechModel) {
  if (!validModel(model)) throw Error('Kein freigegebenes Sprachprofil.');
  const { version, weights, enabled } = model;
  return json({ format: profileFormat, version: 1, model: { version, weights, enabled } });
}

export function sameProfile(a?: SpeechModel, b?: SpeechModel): boolean {
  return (
    !!a &&
    !!b &&
    a.version === b.version &&
    a.enabled.length === b.enabled.length &&
    a.enabled.every((v, i) => v === b.enabled[i]) &&
    a.weights.length === b.weights.length &&
    a.weights.every(
      (row, i) => row.length === b.weights[i].length && row.every((v, j) => v === b.weights[i][j]),
    )
  );
}

function hasFields(value: unknown, fields: string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((key) => Object.hasOwn(value, key))
  );
}

// Import is deliberately separate from activation. A file cannot supply extra
// settings, pretend to be a fresh report or silently overwrite the Master model.
export async function readProfileFile(file: Blob): Promise<SpeechModel> {
  if (!file.size || file.size > maxProfileBytes) throw Error('Ungültige Profilgröße.');
  const data: unknown = JSON.parse(await file.text());
  if (
    !hasFields(data, ['format', 'version', 'model']) ||
    data.format !== profileFormat ||
    data.version !== 1 ||
    !hasFields(data.model, ['version', 'weights', 'enabled']) ||
    !validModel(data.model)
  )
    throw Error('Ungültiges Sprachprofil.');
  const { version, weights, enabled } = data.model;
  return { version, weights, enabled };
}

type Closure = Pick<Report['closure'], 'count' | 'before' | 'after'>;
function closureSummary({ count, before, after }: Closure) {
  return { count, standardMae: count ? before : null, candidateMae: count ? after : null };
}

// This is an analysis artifact, not a backup. Explicitly allowlist fields so
// later additions to a report cannot leak filenames, PCM, hashes or weights.
export function diagnosticFile(report: Report, sources: Source[]) {
  const { batch } = inspectDataset(sources);
  if (!matchesCohort(report.scores, batch))
    throw Error('Das Material hat sich geändert. Bitte erneut trainieren.');
  const training = sources
    .filter(({ role }) => role === 'train')
    .map((source, i) => ({
      clip: i + 1,
      count: batch.trainEnds[i] - (batch.trainEnds[i - 1] ?? 0),
      rangeInclusive: source.segment ? [source.segment[0] + 1, source.segment[1] + 1] : null,
      share: report.trainShares[i],
    }));
  if (
    batch.trainEnds.length !== report.trainClips ||
    batch.train.length !== report.trainCount ||
    batch.testEnds.length !== report.testClips ||
    batch.test.length !== report.count
  ) {
    throw Error('Das Material hat sich geändert. Bitte erneut trainieren.');
  }
  return json({
    format: 'betaclaw.creator.report',
    version: 1,
    settings: {
      regularization: report.settings.regularization,
      weighting: report.settings.weighting,
    },
    calibration: {
      tuning: report.tuning,
      regularization: report.regularization,
      trials: report.trials.map(({ regularization, rmse }) => ({ regularization, rmse })),
    },
    limits: {
      minimumRows,
      minimumClosures,
      minimumCorrelation,
      minimumGainPercent: minimumGain,
      minimumSpread,
      maximumRegression,
    },
    train: { count: report.trainCount, clips: training },
    test: {
      count: report.count,
      scores: report.scores.map(({ before, after, spread, gain, correlation, reasons }, i) => ({
        channel: labels[i],
        enabled: report.model.enabled[i],
        standardRmse: before,
        candidateRmse: after,
        gainPercent: before ? gain : null,
        spread,
        correlation,
        reasons,
      })),
      closure: closureSummary(report.closure),
      clips: report.clipScores.map(({ count, closure, scores }, i) => ({
        clip: i + 1,
        count,
        scores: scores.map(({ before, after, regression }, j) => ({
          channel: labels[j],
          standardRmse: before,
          candidateRmse: after,
          regression,
        })),
        closure: { ...closureSummary(closure), regression: closure.regression },
      })),
    },
  });
}
