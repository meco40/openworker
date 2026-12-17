import { describe, expect, it, vi } from 'vitest';
import { project, restore } from '@/modules/creator/project';
import {
  diagnosticFile,
  profileFile,
  readProfileFile,
  sameProfile,
} from '@/modules/creator/profileFiles';
import {
  defaultTrainingSettings,
  fit,
  inspectDataset,
  type Example,
  type TrainingSettings,
} from '@/modules/creator/training';
import { neutral } from '@/modules/master/avatar/corrections';
import { featureCount, outputs } from '@/modules/master/avatar/speechModel';

const settings: TrainingSettings = { regularization: 4, weighting: 'clips' };
const files = [
  new File([new Uint8Array([0, 254])], 'Bild.png', { type: 'image/png' }),
  new File([new Uint8Array([128, 255, 1])], 'Lächeln.mov', { type: 'video/quicktime' }),
];

// Recreate an archive from before settings existed without using the current writer.
function legacy(extra: object) {
  const payload = new TextEncoder().encode(
    JSON.stringify({
      files: files.map(({ name, type, size }) => ({ name, type, size })),
      profile: neutral,
      selected: 1,
      base: 0,
      ...extra,
      frame: 17,
    }),
  );
  const header = new DataView(new ArrayBuffer(8));
  header.setUint32(0, 0x42434131);
  header.setUint32(4, payload.length);
  return new Blob([header, payload, ...files]);
}

describe('Creator project settings', () => {
  it('preserves the old byte layout and default behavior with and without role slots', async () => {
    const old = legacy({ roles: [null, 'train'], segments: [null, [3, 67]] });
    const copy = project(files, neutral, 1, 17, 0, [undefined, 'train'], [undefined, [3, 67]]);
    expect(new Uint8Array(await copy.arrayBuffer())).toEqual(
      new Uint8Array(await old.arrayBuffer()),
    );
    expect(await restore(old)).toMatchObject({
      roles: [undefined, 'train'],
      segments: [undefined, [3, 67]],
      frame: 17,
      settings: defaultTrainingSettings,
    });
    expect(await restore(legacy({}))).toMatchObject({
      roles: [undefined, undefined],
      frame: 17,
      settings: defaultTrainingSettings,
    });
    await expect(restore(legacy({ roles: [null, null] }))).rejects.toThrow('Rolle');
  });

  it('persists chosen weighting and regularization without touching media or learning ranges', async () => {
    const data = project(
      files,
      neutral,
      1,
      17,
      0,
      [undefined, 'train'],
      [undefined, [3, 67]],
      settings,
    );
    const reopened = await restore(data);
    expect(reopened).toMatchObject({
      base: 0,
      selected: 1,
      frame: 17,
      roles: [undefined, 'train'],
      segments: [undefined, [3, 67]],
      settings,
    });
    for (const [i, file] of reopened.files.entries()) {
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(
        new Uint8Array(await files[i].arrayBuffer()),
      );
    }
  });

  it('fails closed on present but invalid or incompatible settings', async () => {
    for (const bad of [
      null,
      [],
      {},
      { ...settings, regularization: '4' },
      { ...settings, weighting: 'voice' },
      { ...settings, extra: true },
    ]) {
      await expect(restore(legacy({ settings: bad }))).rejects.toThrow('Trainingseinstellungen');
      expect(() =>
        project(files, neutral, 0, 0, -1, undefined, undefined, bad as TrainingSettings),
      ).toThrow('Trainingseinstellungen');
    }
  });
});

function fixture() {
  const rows: Example[] = Array.from({ length: 64 }, (_, i) => {
    const v = i % 2;
    const x = Array<number>(featureCount).fill(0);
    x[0] = 1;
    x[1] = v * 2;
    return {
      feature: { x, gate: 1 },
      target: [v * 0.7, v * 0.55, v * 0.72, 0.12, 0.1 + v * 0.45, 0],
      baseline: [v * 0.35, 0, 0, 0.12, 0, 0],
    };
  });
  const sources = (['train', 'train', 'test', 'off'] as const).map((role, i) => ({
    role,
    take: { hash: 'private-hash-' + i, rows, valid: rows.length },
    file: new File(['secret-bytes'], 'secret.mov'),
    url: 'blob:secret',
    segment: i === 0 || role === 'test' ? ([2, 61] as [number, number]) : undefined,
  }));
  const { batch } = inspectDataset(sources);
  return { sources, report: fit(batch, { regularization: 'auto', weighting: 'clips' }) };
}

describe('Creator speech profile and diagnostics', () => {
  it('round-trips a validated profile, not extra model keys or associated sources', async () => {
    const {
      report: { model },
    } = fixture();
    const extended = { ...model, metadata: 'secret' };
    const archived = profileFile(extended);
    expect(await archived.text()).not.toContain('secret');
    const opened = await readProfileFile(archived);
    expect(opened).toEqual(model);
    expect(
      sameProfile(opened, { enabled: model.enabled, weights: model.weights, version: 1 }),
    ).toBe(true);
    opened.weights[0][1] += 0.01;
    expect(sameProfile(opened, model)).toBe(false);
    expect(sameProfile()).toBe(false);
    expect(() => profileFile({ ...model, enabled: outputs.map(() => false) })).toThrow(
      'Sprachprofil',
    );
  });

  it('rejects invalid envelopes, unexpected fields, wrong dimensions and disabled or unstable models', async () => {
    const {
      report: { model },
    } = fixture();
    const valid = JSON.parse(await profileFile(model).text());
    for (const data of [
      null,
      model,
      { ...valid, format: 'betaclaw.creator.report' },
      { ...valid, version: 2 },
      { ...valid, scores: [] },
      ...[
        { version: 2 },
        { extra: 'smuggled' },
        { enabled: [false, false, false, false] },
        { enabled: [true, 1, false, false] },
        { weights: model.weights.slice(1) },
        { weights: model.weights.map((row) => row.slice(1)) },
        { weights: model.weights.map((row) => [100, ...row.slice(1)]) },
        { weights: model.weights.map((row) => [NaN, ...row.slice(1)]) },
      ].map((extra) => ({ ...valid, model: { ...model, ...extra } })),
    ]) {
      await expect(readProfileFile(new Blob([JSON.stringify(data)]))).rejects.toThrow(
        'Sprachprofil',
      );
    }
    await expect(readProfileFile(new Blob(['{']))).rejects.toThrow(SyntaxError);
    const large = new Blob([new Uint8Array(32769)]);
    const read = vi.spyOn(large, 'text');
    await expect(readProfileFile(large)).rejects.toThrow('Profilgröße');
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
  });

  it('reports absent closures as unavailable and still exports diagnostics after full rejection', async () => {
    const { sources } = fixture();
    for (const row of sources[0].take.rows) row.target = [0.2, 0.2, 0.2, 0, 0.2, 0];
    const report = fit(inspectDataset(sources).batch);
    expect(report.model.enabled.some(Boolean)).toBe(false);
    expect(() => profileFile(report.model)).toThrow('Sprachprofil');
    const data = JSON.parse(await diagnosticFile(report, sources).text());
    expect(data.test.closure).toEqual({ count: 0, standardMae: null, candidateMae: null });
    expect(data.test.clips[0].closure).toMatchObject(data.test.closure);
    expect(data.test.scores[0].reasons).toContain('Zu wenige Messungen mit geschlossenen Lippen.');
  });

  it('exports only aggregate metrics and exact run parameters without media, names, hashes or weights', async () => {
    const { sources, report } = fixture();
    const extended = { ...report, privateData: 'secret' };
    const archive = diagnosticFile(extended, sources);
    const text = await archive.text();
    expect(text).not.toMatch(
      /secret|private-hash|weights|feature|target|baseline|\.mov|blob:|fileName|audio/i,
    );
    const data = JSON.parse(text);
    expect(data).toMatchObject({
      format: 'betaclaw.creator.report',
      version: 1,
      settings: { regularization: 'auto', weighting: 'clips' },
      calibration: {
        tuning: 'clips',
        trials: report.trials,
        regularization: report.regularization,
      },
      train: {
        count: 124,
        clips: [
          { clip: 1, count: 60, share: 0.5, rangeInclusive: [3, 62] },
          { clip: 2, count: 64, share: 0.5, rangeInclusive: null },
        ],
      },
      test: { count: 64, clips: [{ clip: 1, count: 64, closure: { count: 32 } }] },
    });
    expect(data.test.scores).toHaveLength(outputs.length);
    expect(data.test.scores.map((entry: { enabled: boolean }) => entry.enabled)).toEqual(
      report.model.enabled,
    );
    expect(() => diagnosticFile(report, sources.slice(1))).toThrow('Material');
    await expect(readProfileFile(archive)).rejects.toThrow('Sprachprofil');
  });
});
