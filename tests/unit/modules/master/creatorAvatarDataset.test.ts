import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  avatarEvidenceFor,
  createAvatarDataset,
  readAvatarDataset,
  inspectAvatarDataset,
  type AvatarDatasetInput,
} from '@/modules/creator/avatarDataset';
import {
  assertCompatibleAvatarSplits,
  avatarManifest,
  datasetMagic,
  type AvatarManifest,
} from '@/modules/creator/avatarDatasetFormat';
import type { Frame } from '@/modules/creator/scan';
import { trainingReceipt } from '@/modules/creator/trainingReceipt';
import { inspectBundle } from '../../../../scripts/avatar/creator-dataset.mjs';

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const clip = (
  i: number,
  role: AvatarDatasetInput['role'],
  relationship?: AvatarDatasetInput['relationship'],
): AvatarDatasetInput => ({
  file: new File([new Uint8Array([0, i, 255])], 'private-source-' + i + '.webm', {
    type: 'video/webm',
  }),
  role,
  relationship,
});
const motion = { kind: 'motion', rights: true, separateRecordings: true } as const;
const appearance = { ...motion, kind: 'appearance', sameTarget: true } as const;

function still(seed: number) {
  const b = new Uint8Array(48);
  b.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  new DataView(b.buffer).setUint32(16, 512);
  new DataView(b.buffer).setUint32(20, 512);
  b.set([73, 68, 65, 84], 37);
  b[47] = seed;
  return new File([b], 'privat.png', { type: 'image/png' });
}

it('round-trips five learners, a fixed holdout and two separate photo roles with integrity checks', async () => {
  const inputs = Array.from({ length: 6 }, (_, i) =>
    clip(i, i === 4 ? 'target-eval' : 'target', 'target'),
  );
  inputs[0].audioSha256 = 'a'.repeat(64);
  const photos = [
    { file: still(1), role: 'train' },
    { file: still(2), role: 'review' },
  ] as const;
  const data = await createAvatarDataset(inputs, { ...appearance, photos });
  const controller = new AbortController();
  const read = (file: Blob) => readAvatarDataset(file, controller.signal);
  const next = await read(data);
  expect(next.manifest.version).toBe(3);
  expect(next.clips[4].role).toBe('target-eval');
  expect(next.photos.map((p) => p.role)).toEqual(['train', 'review']);
  const again = await createAvatarDataset(next.clips, { ...appearance, photos: next.photos });
  expect(await again.arrayBuffer()).toEqual(await data.arrayBuffer());
  await expect(read(new Blob([data.slice(0, -1), new Uint8Array([9])]))).rejects.toThrow(
    /Beschädigte/,
  );
  await expect(read(new Blob([data, 'x']))).rejects.toThrow(/Ende/);
  await expect(
    createAvatarDataset(inputs, { ...appearance, photos: [photos[0], photos[0]] }),
  ).rejects.toThrow(/doppeltes Foto/);
  await expect(
    createAvatarDataset([clip(0, 'motion-train'), clip(1, 'motion-eval')], { ...motion, photos }),
  ).rejects.toThrow(/Zielaufnahmen/);
  await expect(
    createAvatarDataset([...inputs, clip(9, 'target', 'target')], appearance),
  ).rejects.toThrow(/6 Clips/);
  expect(() =>
    avatarManifest({
      ...next.manifest,
      photos: [{ ...next.manifest.photos![0], file: '../secret.png' }],
    }),
  ).toThrow(/Foto/);
  const clips = next.manifest.clips;
  const report = {
    format: 'betaclaw.creator.target-rgb-v1',
    heldoutUsedForFit: false,
    matchingEvaluationFrames: 0,
    weightsChanged: true,
    metricGate: false,
    heldoutSha256: clips[4].sha256,
    trainClipSha256: clips.filter((c) => c.role === 'target').map((c) => c.sha256),
    trainPhotoSha256: [next.manifest.photos![0].sha256],
    trainClipFrames: [16, 16, 16, 16, 16],
    sampledTrainClipFrames: [16, 16, 16, 16, 16],
    trainPhotoDraws: [2],
    heldoutFrames: 17,
    heldoutMetrics: {
      warpOnly: { faceMae: 0.1, mouthMae: 0.15 },
      trained: { faceMae: 0.2, mouthMae: 0.15 },
    },
  };
  const excluded = {
    ...next.manifest,
    clips: clips.map((c, i) =>
      i === 0
        ? { ...c, exclusions: { version: 1 as const, ranges: [{ startUs: 0, endUs: 100000 }] } }
        : c,
    ),
  };
  const digest = 'a'.repeat(64);
  const proof = {
    ...report,
    format: 'betaclaw.creator.mouth-v1',
    trainedWeightsSha256: digest,
    trainExclusionsUs: [[[0, 100000]], [], [], [], []],
  };
  expect(() => trainingReceipt(report, excluded)).toThrow(/Bericht/);
  expect(() => trainingReceipt(proof, next.manifest)).toThrow(/Bericht/);
  expect(trainingReceipt(proof, excluded).mouth).toBe(digest);
  expect(trainingReceipt(report, next.manifest)).toMatchObject({
    frames: 80,
    photos: 1,
    checked: 17,
    passed: false,
    deltas: [100, 0],
  });
  for (const change of [
    { trainPhotoSha256: [] },
    { heldoutUsedForFit: true },
    { heldoutSha256: clips[0].sha256 },
    { sampledTrainClipFrames: [17, 16, 16, 16, 16] },
  ]) {
    expect(() => trainingReceipt({ ...report, ...change }, next.manifest)).toThrow(/Bericht/);
  }
});

const unpack = async (blob: Blob) => {
  const header = new DataView(await blob.slice(0, 8).arrayBuffer());
  expect(header.getUint32(0)).toBe(datasetMagic);
  const offset = header.getUint32(4) + 8;
  const json = await blob.slice(8, offset).text();
  return { manifest: avatarManifest(JSON.parse(json)), offset, json };
};
const pack = (manifest: unknown, payload: Blob) => {
  const bytes = new TextEncoder().encode(JSON.stringify(manifest));
  const header = new DataView(new ArrayBuffer(8));
  header.setUint32(0, datasetMagic);
  header.setUint32(4, bytes.length);
  return new Blob([header, bytes, payload]);
};

it('allows a shared frozen holdout but rejects an evaluation clip used by the other model', async () => {
  const { manifest: look } = await unpack(
    await createAvatarDataset(
      [clip(1, 'target', 'target'), clip(2, 'target-eval', 'target')],
      appearance,
    ),
  );
  const { manifest: consistent } = await unpack(
    await createAvatarDataset([clip(1, 'motion-train'), clip(2, 'motion-eval')], motion),
  );
  expect(() => assertCompatibleAvatarSplits(look, consistent)).not.toThrow();
  const { manifest: overlap } = await unpack(
    await createAvatarDataset([clip(2, 'motion-train'), clip(1, 'motion-eval')], motion),
  );
  expect(() => assertCompatibleAvatarSplits(look, overlap)).toThrow('zugleich');
  const duplicatePcm = 'a'.repeat(64);
  const lookEvidence = avatarManifest({
    ...look,
    clips: [look.clips[0], { ...look.clips[1], audioSha256: duplicatePcm }],
  });
  const voiceLeak = avatarManifest({
    ...consistent,
    clips: [{ ...consistent.clips[0], audioSha256: duplicatePcm }, consistent.clips[1]],
  });
  expect(() => assertCompatibleAvatarSplits(lookEvidence, voiceLeak)).toThrow('zugleich');
});

it('exports 4+1 private whole motion sources only, deterministically and with SHA-256 per original', async () => {
  const donors = [
    clip(1, 'motion-train', 'other'),
    clip(2, 'motion-train'),
    clip(3, 'motion-train'),
    clip(4, 'motion-train'),
    clip(5, 'motion-eval', 'other'),
  ];
  const inputs = [...donors, clip(6, 'target', 'target'), clip(7, 'target-eval', 'target')];
  expect(inspectAvatarDataset(inputs, 'motion')).toEqual({
    train: 4,
    test: 1,
    excluded: 2,
    issue: undefined,
  });
  const onProgress = vi.fn<(done: number, total: number) => void>();
  const blob = await createAvatarDataset(inputs, { ...motion, onProgress });
  expect(onProgress.mock.calls).toEqual([
    [0, 5],
    [1, 5],
    [2, 5],
    [3, 5],
    [4, 5],
    [5, 5],
  ]);
  const { manifest, offset, json } = await unpack(blob);
  expect(manifest.targetId).toBe('project-target');
  expect(manifest.kind).toBe('motion');
  expect(json).not.toContain('private-source');
  expect(json).not.toContain('"weights"');
  let position = offset;
  for (const [i, record] of manifest.clips.entries()) {
    const bytes = new Uint8Array(await donors[i].file.arrayBuffer());
    expect(
      new Uint8Array(await blob.slice(position, position + record.bytes).arrayBuffer()),
    ).toEqual(bytes);
    expect(record).toMatchObject({
      file: 'clip-0' + (i + 1) + '.webm',
      role: donors[i].role,
      relationship: donors[i].relationship ?? 'unassigned',
      sha256: hash(bytes),
      audioSha256: null,
      evidence: null,
    });
    position += record.bytes;
  }
  expect(position).toBe(blob.size);
  expect(new Uint8Array(await (await createAvatarDataset(inputs, motion)).arrayBuffer())).toEqual(
    new Uint8Array(await blob.arrayBuffer()),
  );
});

it('requires explicit target provenance and an independent held-out role without admitting motion sources into appearance', async () => {
  const target = clip(1, 'target', 'target');
  const evaluation = clip(2, 'target-eval', 'target');
  const donor = clip(3, 'motion-train', 'other');
  await expect(
    createAvatarDataset([target, evaluation], { ...appearance, sameTarget: false }),
  ).rejects.toThrow('Zielperson');
  await expect(
    createAvatarDataset([target, evaluation], { ...appearance, rights: false }),
  ).rejects.toThrow('Rechte');
  await expect(
    createAvatarDataset([target, evaluation], { ...appearance, separateRecordings: false }),
  ).rejects.toThrow('Originalaufnahmen');
  await expect(
    createAvatarDataset([target, { ...evaluation, relationship: 'other' }], appearance),
  ).rejects.toThrow('Zielperson');
  await expect(
    createAvatarDataset([target, { ...evaluation, relationship: 'unassigned' }], appearance),
  ).rejects.toThrow('Zielperson');
  await expect(
    createAvatarDataset([target, { ...evaluation, role: 'target' }], appearance),
  ).rejects.toThrow('genau einen');
  const { manifest } = await unpack(
    await createAvatarDataset([target, donor, evaluation], appearance),
  );
  expect(manifest.kind).toBe('appearance');
  expect(manifest.clips.map(({ role, relationship }) => ({ role, relationship }))).toEqual([
    { role: 'target', relationship: 'target' },
    { role: 'target-eval', relationship: 'target' },
  ]);
  const five = [
    target,
    clip(8, 'target', 'target'),
    clip(9, 'target', 'target'),
    clip(10, 'target', 'target'),
    evaluation,
  ];
  expect((await unpack(await createAvatarDataset(five, appearance))).manifest.clips).toHaveLength(
    5,
  );
});

it('round-trips bounded manual segment cues without changing which whole clip is held out', async () => {
  const frame: Frame = { time: 0.001, face: [], body: [], outline: [], extra: [] };
  const evidence = avatarEvidenceFor({ width: 720, height: 1280, duration: 1.5, frames: [frame] })!;
  const cues = [
    { category: 'expression', cue: 'sad-look', startUs: 150_000, endUs: 390_000 },
    { category: 'eyes', cue: 'blink', startUs: 0, endUs: 90_000 },
    { category: 'expression', cue: 'laugh', startUs: 900_000, endUs: 1_500_000 },
    { category: 'head', cue: 'nod', startUs: 450_000, endUs: 900_000 },
  ] as const;
  const learn = clip(1, 'motion-train');
  const check = { ...clip(2, 'motion-eval'), avatarEvidence: evidence, annotations: cues };
  const { manifest } = await unpack(await createAvatarDataset([learn, check], motion));
  expect(manifest.clips[0].annotations).toBeUndefined();
  expect(manifest.clips[1].role).toBe('motion-eval');
  expect(manifest.clips[1].annotations).toEqual({
    version: 1,
    cues: [cues[1], cues[0], cues[3], cues[2]],
  });
  await expect(
    createAvatarDataset([learn, { ...check, avatarEvidence: undefined }], motion),
  ).rejects.toThrow('Markierungen');
  await expect(
    createAvatarDataset([learn, { ...check, annotations: [cues[0], cues[0]] }], motion),
  ).rejects.toThrow('Markierungen');
  await expect(
    createAvatarDataset(
      [learn, { ...check, annotations: [{ ...cues[0], endUs: 1_500_001 }] }],
      motion,
    ),
  ).rejects.toThrow('Markierungen');
  const invalid = { ...manifest.clips[1], annotations: { version: 2, cues } };
  expect(() => avatarManifest({ ...manifest, clips: [manifest.clips[0], invalid] })).toThrow(
    'Markierungen',
  );
});

it('rejects byte duplicates, the same decoded audible PCM, unbounded sizes and invalid provenance before export', async () => {
  const train = clip(1, 'motion-train');
  const test = clip(2, 'motion-eval');
  await expect(createAvatarDataset([train, { ...test, file: train.file }], motion)).rejects.toThrow(
    'Doppelte',
  );
  const take = { hash: '0'.repeat(64), rows: [{ feature: { x: [], gate: 0.8 }, baseline: [] }] };
  await expect(
    createAvatarDataset(
      [
        { ...train, take },
        { ...test, take },
      ],
      motion,
    ),
  ).rejects.toThrow('Identische Tonspur');
  await expect(
    createAvatarDataset([{ ...train, take: { ...take, hash: 'not-a-digest' } }, test], motion),
  ).rejects.toThrow('Prüfwert');
  const bad = {
    ...train,
    avatarEvidence: { samples: [] } as unknown as NonNullable<AvatarDatasetInput['avatarEvidence']>,
  };
  await expect(createAvatarDataset([bad, test], motion)).rejects.toThrow('Messdaten');
  const file = new File(['mock'], 'large.webm', { type: 'video/webm' });
  Object.defineProperty(file, 'size', { value: 150_000_001 });
  const read = vi.spyOn(file, 'arrayBuffer');
  await expect(createAvatarDataset([{ ...train, file }, test], motion)).rejects.toThrow('150 MB');
  expect(read).not.toHaveBeenCalled();
});

it('preserves actual PTS nullability and every analyzed sample outcome without pretending a clip is fully tracked', () => {
  const points = Array.from({ length: 478 }, (_, i) => ({
    x: 0.25 + (i % 20) / 50,
    y: 0.25 + Math.floor(i / 20) / 50,
  }));
  const frame: Frame = {
    time: 0.004,
    tracking: 'acquired',
    face: points,
    body: [],
    outline: [],
    extra: [],
  };
  const frames = [
    frame,
    { ...frame, time: 0.045, mediaTime: 0.041667, tracking: 'missing' as const },
    { ...frame, time: 0.086, face: [{ x: -0.02, y: 0.5 }, ...points.slice(1)] },
    { ...frame, time: 0.126, face: points.slice(1) },
  ];
  const evidence = avatarEvidenceFor({ width: 720, height: 1280, duration: 1, frames });
  expect(evidence?.timing).toBe('seek-request');
  expect(evidence?.samples.map(({ state, ptsUs }) => [state, ptsUs])).toEqual([
    ['observed', null],
    ['no-face', 41667],
    ['partial-face', null],
    ['invalid-face', null],
  ]);
  expect(evidence?.samples[0]).toMatchObject({
    index: 0,
    seekUs: 4000,
    box: [0.25, 0.25, 0.63, 0.71],
  });
  const presented = avatarEvidenceFor({
    width: 720,
    height: 1280,
    duration: 1,
    frames: [{ ...frame, mediaTime: 0 }],
  });
  expect(presented?.timing).toBe('presented-pts');
  expect(
    avatarEvidenceFor({ width: 720, height: 1280, duration: 1, frames: [frame, frame] }),
  ).toBeUndefined();
});

it('honors cancellation before reading another source and never exposes a partially built archive', async () => {
  const abort = new AbortController();
  const a = clip(1, 'motion-train');
  const b = clip(2, 'motion-eval');
  const read = vi.spyOn(b.file, 'arrayBuffer');
  await expect(
    createAvatarDataset([a, b], {
      ...motion,
      signal: abort.signal,
      onProgress: (done) => {
        if (done === 1) abort.abort();
      },
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(read).not.toHaveBeenCalled();
});

it('streams verified original bytes out locally and rejects tampering/role mixtures/traversal before writing', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'creator-dataset-test-'));
  const bundle = join(parent, 'valid.bcdataset');
  const invalid = join(parent, 'invalid.bcdataset');
  const out = join(parent, 'extract');
  const rejected = join(parent, 'never-created');
  const a = clip(1, 'motion-train');
  const b = clip(2, 'motion-eval');
  try {
    const blob = await createAvatarDataset([a, b], motion);
    const { manifest, offset } = await unpack(blob);
    await writeFile(bundle, new Uint8Array(await blob.arrayBuffer()));
    expect(await inspectBundle(bundle)).toEqual(manifest);
    expect(await inspectBundle(bundle, out)).toEqual(manifest);
    expect(new Uint8Array(await readFile(join(out, 'clip-02.webm')))).toEqual(
      new Uint8Array(await b.file.arrayBuffer()),
    );
    expect(JSON.parse(await readFile(join(out, 'avatar-dataset.json'), 'utf8'))).toEqual(manifest);
    await expect(inspectBundle(bundle, out)).rejects.toThrow(/EEXIST/);

    const edited = (edit: Partial<AvatarManifest['clips'][number]>) => ({
      ...manifest,
      clips: [{ ...manifest.clips[0], ...edit }, manifest.clips[1]],
    });
    for (const [bad, reason] of [
      [{ ...manifest, targetId: 'unknown' }, 'Datensatzformat'],
      [{ ...manifest, version: 1 }, 'Datensatzformat'],
      [edited({ role: 'target' }), 'Ungültiger Clip'],
      [edited({ file: '../clip-01.webm' }), 'Ungültiger Clip'],
      [edited({ sha256: 'bad' }), 'Ungültiger Clip'],
      [edited({ bytes: 99999999 }), 'Gesamtgröße'],
    ] as const) {
      await writeFile(invalid, new Uint8Array(await pack(bad, blob.slice(offset)).arrayBuffer()));
      await expect(inspectBundle(invalid, rejected)).rejects.toThrow(reason);
    }
    const corrupt = new Uint8Array(await blob.arrayBuffer());
    corrupt[corrupt.length - 1] ^= 0xff;
    await writeFile(invalid, corrupt);
    await expect(inspectBundle(invalid, rejected)).rejects.toThrow('Integritätsprüfung');
    expect(await readdir(parent)).not.toContain('never-created');
  } finally {
    for (const name of ['avatar-dataset.json', 'clip-01.webm', 'clip-02.webm'])
      await unlink(join(out, name)).catch(() => {});
    await rmdir(out).catch(() => {});
    for (const file of [bundle, invalid]) await unlink(file).catch(() => {});
    await rmdir(parent);
  }
});

it.each([appearance, motion])(
  'stores canonical non-overlapping learning masks for $kind without trimming media',
  async (options) => {
    const roles =
      options.kind === 'appearance'
        ? (['target', 'target-eval'] as const)
        : (['motion-train', 'motion-eval'] as const);
    const evidence = avatarEvidenceFor({
      width: 720,
      height: 1280,
      duration: 1.5,
      frames: [{ time: 0, face: [], body: [], outline: [], extra: [] }],
    })!;
    const a = { ...clip(1, roles[0], 'target'), avatarEvidence: evidence };
    const b = { ...clip(2, roles[1], 'target'), avatarEvidence: evidence };
    const ranges = [
      { startUs: 200_000, endUs: 400_000 },
      { startUs: 400_000, endUs: 450_000 },
    ];
    const annotations = [
      { category: 'head', cue: 'turn-left', startUs: 350_000, endUs: 1_500_000 },
    ] as const;
    const original = await unpack(await createAvatarDataset([a, b], options));
    const blob = await createAvatarDataset(
      [{ ...a, exclusions: [...ranges].reverse(), annotations }, b],
      options,
    );
    const { manifest, offset } = await unpack(blob);
    expect(manifest.version).toBe(original.manifest.version);
    expect(manifest.clips[0].exclusions).toEqual({ version: 1, ranges });
    expect(manifest.clips[0].annotations).toEqual({ version: 1, cues: annotations });
    expect(manifest.clips[0].sha256).toBe(original.manifest.clips[0].sha256);
    expect(await blob.slice(offset).arrayBuffer()).toEqual(
      await new Blob([a.file, b.file]).arrayBuffer(),
    );
    expect(manifest.clips[1]).toEqual(original.manifest.clips[1]);
    await expect(createAvatarDataset([a, { ...b, exclusions: ranges }], options)).rejects.toThrow(
      'Prüfclip',
    );
    await expect(
      createAvatarDataset([{ ...a, exclusions: ranges, avatarEvidence: undefined }, b], options),
    ).rejects.toThrow('Lernausschlüsse');
    const alteredCheck = { ...manifest.clips[1], exclusions: { version: 1, ranges } };
    expect(() => avatarManifest({ ...manifest, clips: [manifest.clips[0], alteredCheck] })).toThrow(
      'Prüfclips',
    );
    for (const exclusions of [
      { version: 2, ranges },
      { version: 1, ranges: [] },
      { version: 1, ranges: [...ranges].reverse() },
    ]) {
      expect(() =>
        avatarManifest({
          ...manifest,
          clips: [{ ...manifest.clips[0], exclusions }, manifest.clips[1]],
        }),
      ).toThrow('Lernausschlüsse');
    }
    const off = { ...clip(5, 'off', 'target'), exclusions: ranges, avatarEvidence: evidence };
    const archived = await unpack(await createAvatarDataset([a, b, off], options));
    expect(archived.manifest.clips.every((clip) => !clip.exclusions)).toBe(true);
  },
);

it('rejects full, overlapping, fractional, reversed, oversized, unknown or out-of-source exclusions', async () => {
  const evidence = avatarEvidenceFor({
    width: 720,
    height: 1280,
    duration: 1.5,
    frames: [{ time: 0, face: [], body: [], outline: [], extra: [] }],
  })!;
  const a = { ...clip(1, 'motion-train'), avatarEvidence: evidence };
  const b = clip(2, 'motion-eval');
  const forbidden = [
    [{ startUs: 0, endUs: 1_500_000 }],
    [
      { startUs: 0, endUs: 500_000 },
      { startUs: 500_000, endUs: 1_500_000 },
    ],
    [
      { startUs: 0, endUs: 200 },
      { startUs: 199, endUs: 300 },
    ],
    [{ startUs: -1, endUs: 10 }],
    [{ startUs: 0.5, endUs: 10 }],
    [{ startUs: 10, endUs: 10 }],
    [{ startUs: 10, endUs: 3 }],
    [{ startUs: 10, endUs: 1_500_001 }],
    [{ startUs: 10, endUs: 11, cue: 'blink' }],
    Array.from({ length: 129 }, (_, i) => ({ startUs: 2 * i, endUs: 2 * i + 1 })),
  ];
  for (const exclusions of forbidden) {
    expect(inspectAvatarDataset([{ ...a, exclusions }, b], 'motion').issue).toContain(
      'Lernausschlüsse',
    );
    await expect(createAvatarDataset([{ ...a, exclusions }, b], motion)).rejects.toThrow(
      'Lernausschlüsse',
    );
  }
});
