#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, lstatSync } from 'node:fs';
import { mkdir, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { inspectBundle } from '../../scripts/avatar/creator-dataset.mjs';

const chestUp = ['speech', 'turns', 'idle_expr'];
const withHands = ['speech', 'turns', 'gesturesA', 'gesturesB'];
const usage = `import-bcd.mjs DATEI.bcdataset NEUER_ORDNER ${chestUp.join(' ')} oder ${withHands.join(' ')}`;
const repo = resolve(import.meta.dirname, '../..');

function checkLocal(path, output) {
  if (path.startsWith('\\\\')) throw Error('Nur lokale Pfade sind zulässig.');
  for (let child = path; child !== dirname(child); child = dirname(child)) {
    const dir = dirname(child);
    if (!lstatSync(dir).isDirectory()) throw Error('Keine verlinkten Ordner verwenden.');
    if (!output) continue;
    if (basename(child).toLowerCase() === '.git') throw Error('Ungültiger Git-Pfad.');
    if (dir === repo && ['.local', '.tmp'].includes(basename(child))) continue;
    if (dir === repo || lstatSync(join(dir, '.git'), { throwIfNoEntry: false }))
      throw Error('Capture außerhalb von Git oder unter .local ablegen.');
  }
}

/** The number of explicitly ordered target filenames selects the capture roles. */
export async function importBcd(bundle, destination, order) {
  const slots = order?.length === chestUp.length ? chestUp : withHands;
  if (!bundle || !destination || !Array.isArray(order) || order.length !== slots.length)
    throw Error(usage);
  const clips = Object.fromEntries(slots.map((slot, i) => [slot, order[i]]));
  const input = resolve(bundle);
  const output = resolve(destination);
  checkLocal(input, false);
  checkLocal(output, true);
  const info = lstatSync(input);
  if (!info.isFile()) throw Error('Lokale Datensatzdatei erwartet.');
  const manifest = await inspectBundle(input);
  const training = manifest.clips.filter((clip) => clip.role === 'target');
  const holdout = manifest.clips.find((clip) => clip.role === 'target-eval');
  if (manifest.kind !== 'appearance' || training.length !== slots.length || !holdout)
    throw Error(`Genau ${slots.length} target und ein target-eval erforderlich. ${usage}`);
  if (training.some((clip) => clip.exclusions))
    throw Error('capture.json v1 unterstützt keine Lernausschlüsse.');
  const names = new Set(Object.values(clips));
  if (!training.every((clip) => names.has(clip.file)))
    throw Error('Alle target-Dateinamen genau einmal angeben. ' + usage);
  clips.holdout = holdout.file;
  const photos = (manifest.photos ?? []).filter((p) => p.role === 'train').map((p) => p.file);
  if (photos.length < 4 || photos.length > 6) throw Error('4–6 Lernfotos erforderlich.');
  const capture = { version: 1, clips, photos };

  // BCD1 stores clips then photos contiguously at EOF. Never extract review images.
  const entries = [...manifest.clips, ...manifest.photos];
  let start = info.size - entries.reduce((sum, entry) => sum + entry.bytes, 0);
  const created = [];
  function writer(name) {
    const path = join(output, name);
    return createWriteStream(path, { flags: 'wx', mode: 0o600 }).once('open', () =>
      created.push(path),
    );
  }
  await mkdir(output, { mode: 0o700 });
  try {
    for (const entry of entries) {
      const end = start + entry.bytes - 1;
      if (entry.role !== 'review') {
        const digest = createHash('sha256');
        const source = createReadStream(input, { start, end });
        source.on('data', (chunk) => digest.update(chunk));
        await pipeline(source, writer(entry.file));
        if (digest.digest('hex') !== entry.sha256) throw Error('Datensatz beim Import verändert.');
      }
      start = end + 1;
    }
    await pipeline([JSON.stringify(capture, null, 2) + '\n'], writer('capture.json'));
    return capture;
  } catch (error) {
    for (const path of created) await unlink(path);
    await rmdir(output);
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [, , bundle, destination, ...order] = process.argv;
  try {
    const capture = await importBcd(bundle, destination, order);
    console.log(JSON.stringify(capture));
  } catch (error) {
    console.error(error.code ? 'Import fehlgeschlagen (' + error.code + ')' : error.message);
    process.exitCode = 1;
  }
}
