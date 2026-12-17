import { describe, expect, it, vi } from 'vitest';
import { project, restore } from '@/modules/creator/project';
import { diagnosticFile } from '@/modules/creator/profileFiles';
import {
  measuredReference,
  nameLimit,
  replayReference,
  saveReference,
  type ReferenceRecipe,
} from '@/modules/creator/referenceRun';
import {
  defaultTrainingSettings,
  fit,
  inspectDataset,
  type Example,
  type TrainingSettings,
} from '@/modules/creator/training';
import { neutral } from '@/modules/master/avatar/corrections';
import { featureCount } from '@/modules/master/avatar/speechModel';

const settings: TrainingSettings = { regularization: 4, weighting: 'clips' };
const recipe: ReferenceRecipe = { name: 'Kontrolle', settings: defaultTrainingSettings };
const files = ['A', 'B'].map((name) => new File([name], name + '.webm', { type: 'video/webm' }));

function fixture() {
  const sources = (['train', 'test'] as const).map((role, i) => {
    const rows: Example[] = Array.from({ length: 64 }, (_, j) => {
      const v = j % 2;
      const x = Array<number>(featureCount).fill(0);
      x[0] = 1;
      x[1] = v * 2;
      return {
        feature: { x, gate: 1 },
        baseline: [0.35 * v, 0, 0, 0, 0, 0],
        target: [0.7 * v, 0.6 * v, 0.4 * v, 0, 0.3 * v, 0],
      };
    });
    return { role, take: { hash: 'private-' + i, rows, valid: rows.length } };
  });
  const { batch } = inspectDataset(sources);
  return { batch, sources };
}

function archive(reference?: ReferenceRecipe) {
  return project(files, neutral, 0, 1, -1, ['train', 'test'], undefined, settings, reference);
}

async function header(blob: Blob) {
  const length = new DataView(await blob.slice(0, 8).arrayBuffer()).getUint32(4);
  return JSON.parse(await blob.slice(8, length + 8).text());
}

describe('Creator reference recipes', () => {
  it('stores only bounded name and settings, never score, model, approval or row data', async () => {
    const { batch } = fixture();
    const reference = measuredReference('  Kon\u202etrolle\n ', fit(batch));
    const saved = archive(reference);
    expect((await header(saved)).reference).toEqual({ version: 1, ...recipe });
    const restored = await restore(saved);
    expect(restored.reference).toEqual(recipe);
    expect(restored.settings).toEqual(settings);
    expect((await restore(archive())).reference).toBeUndefined();
    expect((await header(archive(restored.reference))).reference).toEqual({
      version: 1,
      ...recipe,
    });
    expect(measuredReference(' ', fit(batch)).name).toBe('Vergleich A');
    expect(() => saveReference({ ...recipe, name: 'x'.repeat(nameLimit + 1) })).toThrow('Referenz');
  });

  it('rejects malformed or forged reference recipes before using the archive', async () => {
    const data = await header(archive(recipe));
    for (const reference of [
      null,
      [],
      {},
      recipe,
      { ...data.reference, version: 2 },
      { ...data.reference, enabled: [true, true, true, true] },
      { ...data.reference, scores: [] },
      { ...data.reference, settings: { ...settings, regularization: -1 } },
      ...['', ' ', 'A\u202eB', 'X\nY', 'a'.repeat(nameLimit + 1), 2].map((name) => ({
        ...data.reference,
        name,
      })),
    ]) {
      const payload = new TextEncoder().encode(JSON.stringify({ ...data, reference }));
      const bytes = new DataView(new ArrayBuffer(8));
      bytes.setUint32(0, 0x42434131);
      bytes.setUint32(4, payload.length);
      await expect(restore(new Blob([bytes, payload, ...files]))).rejects.toThrow('Referenz');
    }
  });

  it('uses the same report once for identical settings, otherwise measures the saved preset', () => {
    const { batch } = fixture();
    const first = fit(batch);
    const repeat = vi.fn<() => typeof first>(() => first);
    const identical = replayReference(recipe, first, repeat);
    expect(identical.scores).toBe(first.scores);
    expect(repeat).not.toHaveBeenCalled();
    for (const chosen of [
      { ...defaultTrainingSettings, weighting: 'clips' },
      { ...defaultTrainingSettings, regularization: 4 },
    ] as const) {
      const replay = replayReference(recipe, fit(batch, chosen), repeat);
      expect(replay.scores).toBe(first.scores);
      expect(replay).toMatchObject({ replayed: true, settings: recipe.settings });
    }
    expect(repeat).toHaveBeenCalledTimes(2);
  });

  it('isolates a failed reference fit without substituting candidate scores', () => {
    const { batch } = fixture();
    const result = replayReference(recipe, fit(batch, settings), () => {
      throw Error('unstable');
    });
    expect(result).toEqual({ ...recipe, failed: true });
    expect(saveReference(result)).toEqual({ version: 1, ...recipe });
  });
});

describe('Creator export provenance', () => {
  it('accepts presentation-only changes, rejects different clips, roles and same-size ranges', () => {
    const { sources } = fixture();
    const [learn, check] = sources;
    const train = { ...learn, segment: [0, 55] as [number, number] };
    const report = fit(inspectDataset([train, check]).batch);
    expect(diagnosticFile(report, [{ ...train }, { ...check }])).toBeInstanceOf(Blob);
    expect(() => diagnosticFile(report, [{ ...train, segment: [1, 56] }, check])).toThrow(
      'Material',
    );
    expect(() => diagnosticFile(report, [train, { ...check, take: { ...check.take } }])).toThrow(
      'Material',
    );
    expect(() => diagnosticFile(report, [{ ...train, error: 'Fehler' }, check])).toThrow(
      'Material',
    );
    const full = fit(inspectDataset(sources).batch);
    expect(() =>
      diagnosticFile(full, [
        { ...train, role: 'test' },
        { ...check, role: 'train' },
      ]),
    ).toThrow('Material');
    check.take.rows.reverse();
    expect(() => diagnosticFile(full, sources)).toThrow('Material');
  });

  it('requires original source proof and exact clip boundaries, not only identical totals', () => {
    const { sources, batch } = fixture();
    const reconstructed = fit({ ...batch });
    expect(() => diagnosticFile(reconstructed, sources)).toThrow('Material');
    const report = fit(batch);
    expect(() =>
      diagnosticFile({ ...report, scores: structuredClone(report.scores) }, sources),
    ).toThrow('Material');
    expect(() => diagnosticFile({ ...report, count: report.count - 1 }, sources)).toThrow(
      'Material',
    );
    batch.testEnds = [31, 64];
    const edited = fit(batch);
    expect(() => diagnosticFile(edited, sources)).toThrow('Material');
  });
});
