import { isTrainingSettings, type TrainingSettings } from './speechCalibration';
import type { Report } from './training';

// Only the label and settings leave the session. A loaded project is never
// evidence for a score, a release decision or an active speech model.
export type ReferenceRecipe = { name: string; settings: TrainingSettings };
export type ReferenceRun = ReferenceRecipe &
  (
    | { scores?: undefined; failed?: true }
    | (Pick<Report, 'regularization' | 'scores'> & { enabled: boolean[]; replayed: boolean })
  );

export const nameLimit = 48;

export function referenceName(value: string) {
  return value.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, '').trim() || 'Vergleich A';
}

export function readReference(data: unknown): ReferenceRecipe {
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    Object.keys(data).length !== 3 ||
    !('version' in data) ||
    data.version !== 1 ||
    !('name' in data) ||
    typeof data.name !== 'string' ||
    data.name.length > nameLimit ||
    referenceName(data.name) !== data.name ||
    !('settings' in data) ||
    !isTrainingSettings(data.settings)
  )
    throw Error('Ungültige Referenzvorgabe.');
  return { name: data.name, settings: { ...data.settings } };
}

export function saveReference({ name, settings }: ReferenceRecipe) {
  const recipe = readReference({ version: 1, name, settings });
  return { version: 1, ...recipe };
}

export function sameSettings(a: TrainingSettings, b: TrainingSettings) {
  return a.regularization === b.regularization && a.weighting === b.weighting;
}

export function measuredReference(name: string, report: Report, replayed = false): ReferenceRun {
  const { settings, regularization, scores, model } = report;
  return {
    name: referenceName(name),
    settings,
    regularization,
    scores,
    enabled: model.enabled,
    replayed,
  };
}

export function replayReference(
  recipe: ReferenceRecipe,
  candidate: Report,
  repeat: () => Report,
): ReferenceRun {
  try {
    const report = sameSettings(recipe.settings, candidate.settings) ? candidate : repeat();
    return measuredReference(recipe.name, report, true);
  } catch {
    // Never discard a successful primary fit or substitute stale scores.
    return { name: recipe.name, settings: recipe.settings, failed: true };
  }
}
