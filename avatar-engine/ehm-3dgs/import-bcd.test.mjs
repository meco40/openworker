import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  clipFilename,
  datasetFormat,
  datasetMagic,
  datasetPhotoVersion,
  datasetTarget,
  photoFilename,
} from '../../src/modules/creator/avatarDatasetFormat.ts';
import { importBcd } from './import-bcd.mjs';

const order = ['clip-04.mp4', 'clip-01.mp4', 'clip-05.mp4', 'clip-03.mp4'];
const bytes = (file) => Buffer.from(('synthetic ' + file).repeat(file === order[0] ? 5000 : 1));

function media(file, mime, role) {
  const data = bytes(file);
  return {
    file,
    mime,
    role,
    bytes: data.length,
    sha256: createHash('sha256').update(data).digest('hex'),
  };
}

function pack({ targets = 4, photos = 4, edit } = {}) {
  const manifest = {
    format: datasetFormat,
    version: datasetPhotoVersion,
    targetId: datasetTarget,
    kind: 'appearance',
    clips: Array.from({ length: targets + 1 }, (_, i) => ({
      ...media(clipFilename(i, 'video/mp4'), 'video/mp4', i === 1 ? 'target-eval' : 'target'),
      relationship: 'target',
      audioSha256: null,
      evidence: null,
    })),
    photos: Array.from({ length: photos + 1 }, (_, i) => {
      const mime = i === 2 ? 'image/png' : 'image/jpeg';
      return media(photoFilename(i, mime), mime, i === 1 ? 'review' : 'train');
    }),
  };
  edit?.(manifest);
  const json = Buffer.from(JSON.stringify(manifest));
  const header = Buffer.alloc(8);
  header.writeUInt32BE(datasetMagic);
  header.writeUInt32BE(json.length, 4);
  return Buffer.concat([
    header,
    json,
    ...[...manifest.clips, ...manifest.photos].map((e) => bytes(e.file)),
  ]);
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'bcd import-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundle = join(root, 'test.bcdataset');
  await writeFile(bundle, pack());
  return { root, bundle, output: join(root, 'capture') };
}

test('Zuordnung, Prüfclip und Lernfotos entsprechen exakt den Originalen', async (t) => {
  const { bundle, output } = await fixture(t);
  const expected = {
    version: 1,
    clips: {
      speech: 'clip-04.mp4',
      turns: 'clip-01.mp4',
      gesturesA: 'clip-05.mp4',
      gesturesB: 'clip-03.mp4',
      holdout: 'clip-02.mp4',
    },
    photos: ['photo-01.jpg', 'photo-03.png', 'photo-04.jpg', 'photo-05.jpg'],
  };
  assert.deepEqual(await importBcd(bundle, output, order), expected);
  assert.deepEqual(JSON.parse(await readFile(join(output, 'capture.json'), 'utf8')), expected);
  const files = [...Object.values(expected.clips), ...expected.photos];
  assert.deepEqual((await readdir(output)).sort(), ['capture.json', ...files].sort());
  for (const file of files) assert.deepEqual(await readFile(join(output, file)), bytes(file));
  assert.deepEqual(await readFile(bundle), pack());
});

test('drei Lernclips ergeben Chest-Up mit separatem Prüfclip', async (t) => {
  const { bundle, output } = await fixture(t);
  await writeFile(bundle, pack({ targets: 3 }));
  const names = ['clip-04.mp4', 'clip-01.mp4', 'clip-03.mp4'];
  for (const file of ['clip-01.mp4', 'clip-02.mp4', 'clip-05.mp4'])
    await assert.rejects(importBcd(bundle, output, [...names.slice(0, 2), file]), /genau einmal/);
  const capture = await importBcd(bundle, output, names);
  assert.deepEqual(capture.clips, {
    speech: names[0],
    turns: names[1],
    idle_expr: names[2],
    holdout: 'clip-02.mp4',
  });
  assert.deepEqual(JSON.parse(await readFile(join(output, 'capture.json'), 'utf8')), capture);
  for (const file of Object.values(capture.clips))
    assert.deepEqual(await readFile(join(output, file)), bytes(file));
});

test('keine automatische Reihenfolge, Wiederholung, Fremddatei oder Prüfclip im Training', async (t) => {
  const { root, bundle, output } = await fixture(t);
  for (const invalid of [undefined, order.slice(1), [...order, 'clip-02.mp4']])
    await assert.rejects(importBcd(bundle, output, invalid), /speech turns gesturesA gesturesB/);
  for (const file of [order[1], '../clip-04.mp4', 'clip-02.mp4', 'photo-01.jpg'])
    await assert.rejects(importBcd(bundle, output, [file, ...order.slice(1)]), /genau einmal/);
  assert.deepEqual(await readdir(root), ['test.bcdataset']);
});

test('falsche Anzahl, Ausschlüsse und Leckage scheitern vor der Ausgabe', async (t) => {
  const { root, bundle, output } = await fixture(t);
  const exclusions = ({ clips }) => {
    clips[0].evidence = {
      width: 1920,
      height: 1080,
      durationUs: 20000000,
      timing: 'seek-request',
      samples: [{ index: 0, seekUs: 0, ptsUs: null, state: 'no-face' }],
    };
    clips[0].exclusions = { version: 1, ranges: [{ startUs: 0, endUs: 100000 }] };
  };
  const audio = ({ clips }) => {
    clips[0].audioSha256 = 'a'.repeat(64);
    clips[1].audioSha256 = clips[0].audioSha256;
  };
  for (const [options, reason] of [
    [{ targets: 3 }, /4 target/],
    [{ targets: 5 }, /4 target/],
    [{ photos: 3 }, /Lernfotos/],
    [{ photos: 7 }, /Lernfotos/],
    [{ edit: exclusions }, /unterstützt keine Lernausschlüsse/],
    [{ edit: audio }, /identische Tonspur/],
    [{ edit: ({ clips }) => (clips[1].sha256 = clips[0].sha256) }, /Doppelte Quelldatei/],
    [{ edit: ({ clips }) => (clips[1].role = 'target') }, /Prüfclip/],
    [{ edit: ({ clips }) => (clips[0].file = '../clip-01.mp4') }, /Ungültiger Clip/],
  ]) {
    await writeFile(bundle, pack(options));
    await assert.rejects(importBcd(bundle, output, order), reason);
    assert.deepEqual(await readdir(root), ['test.bcdataset']);
  }
});

test('auch übersprungene Review-Daten müssen intakt sein', async (t) => {
  const { root, bundle, output } = await fixture(t);
  const corrupt = pack();
  corrupt[corrupt.indexOf(bytes('photo-02.jpg'))] ^= 1;
  await writeFile(bundle, corrupt);
  await assert.rejects(importBcd(bundle, output, order), /Integritätsprüfung/);
  assert.deepEqual(await readdir(root), ['test.bcdataset']);
});

test('kein Überschreiben und keine Medien im Git-Arbeitsbaum', async (t) => {
  const { root, bundle, output } = await fixture(t);
  await mkdir(output);
  const existing = join(output, 'capture.json');
  await writeFile(existing, 'behalten');
  await assert.rejects(importBcd(bundle, output, order), { code: 'EEXIST' });
  assert.equal(await readFile(existing, 'utf8'), 'behalten');
  assert.deepEqual(await readdir(output), ['capture.json']);
  await mkdir(join(root, '.git'));
  await assert.rejects(importBcd(bundle, join(root, 'unsafe'), order), /Git/);
  assert.ok(!(await readdir(root)).includes('unsafe'));
});

test('sechs Lernfotos plus Review sind zulässig', async (t) => {
  const { bundle, output } = await fixture(t);
  await writeFile(bundle, pack({ photos: 6 }));
  const capture = await importBcd(bundle, output, order);
  assert.equal(capture.photos.length, 6);
  assert.ok(!capture.photos.includes('photo-02.jpg'));
});
