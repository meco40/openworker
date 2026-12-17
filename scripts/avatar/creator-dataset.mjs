#!/usr/bin/env node
// Offline Creator dataset integrity gate. Node >=22, no downloads or deps.
import { createHash } from 'node:crypto';
import { mkdir, open, rmdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertCompatibleAvatarSplits,
  avatarManifest,
  datasetHeaderLimit,
  datasetMagic,
} from '../../src/modules/creator/avatarDatasetFormat.ts';

async function fixed(file, length, position) {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(buffer, offset, length - offset, position + offset);
    if (!bytesRead) throw Error('Datensatz endet unerwartet.');
    offset += bytesRead;
  }
  return buffer;
}

async function range(input, start, entry, output) {
  const digest = createHash('sha256');
  const buffer = Buffer.alloc(Math.min(1024 * 1024, entry.bytes));
  let offset = 0;
  while (offset < entry.bytes) {
    const { bytesRead } = await input.read(
      buffer,
      0,
      Math.min(buffer.length, entry.bytes - offset),
      start + offset,
    );
    if (!bytesRead) throw Error('Originalclip im Datensatz ist abgeschnitten.');
    const chunk = buffer.subarray(0, bytesRead);
    digest.update(chunk);
    if (output) {
      let written = 0;
      while (written < bytesRead) {
        const { bytesWritten } = await output.write(chunk, written, bytesRead - written);
        if (!bytesWritten) throw Error('Clip konnte nicht vollständig geschrieben werden.');
        written += bytesWritten;
      }
    }
    offset += bytesRead;
  }
  if (digest.digest('hex') !== entry.sha256)
    throw Error('Integritätsprüfung fehlgeschlagen: ' + entry.file);
}

export async function inspectBundle(bundle, destination) {
  const output = destination ? resolve(destination) : undefined;
  const input = await open(bundle, 'r');
  try {
    const info = await input.stat();
    if (!info.isFile() || info.size < 8) throw Error('Kein Avatar-Datensatz.');
    const header = await fixed(input, 8, 0);
    const length = header.readUInt32BE(4);
    if (
      header.readUInt32BE(0) !== datasetMagic ||
      !length ||
      length > datasetHeaderLimit ||
      8 + length >= info.size
    )
      throw Error('Ungültiger Avatar-Datensatzkopf.');
    const json = new TextDecoder('utf-8', { fatal: true }).decode(await fixed(input, length, 8));
    const manifest = avatarManifest(JSON.parse(json));
    const sources = [...manifest.clips, ...(manifest.photos ?? [])];
    if (8 + length + sources.reduce((sum, entry) => sum + entry.bytes, 0) !== info.size)
      throw Error('Ungültige Gesamtgröße des Datensatzes.');
    let offset = 8 + length;
    for (const entry of sources) {
      await range(input, offset, entry);
      offset += entry.bytes;
    }
    if ((await input.stat()).size !== info.size)
      throw Error('Datensatz hat sich während der Prüfung geändert.');
    if (!output) return manifest;

    // Never overwrite an existing folder. Verify again while extracting;
    // write the complete manifest only after every original is verified.
    await mkdir(output, { mode: 0o700 });
    const created = [];
    try {
      offset = 8 + length;
      for (const entry of sources) {
        const path = join(output, entry.file); // parser requires exact generated child filenames
        const dest = await open(path, 'wx', 0o600);
        created.push(path);
        try {
          await range(input, offset, entry, dest);
        } finally {
          await dest.close();
        }
        offset += entry.bytes;
      }
      const path = join(output, 'avatar-dataset.json');
      const sidecar = await open(path, 'wx', 0o600);
      created.push(path);
      try {
        await sidecar.writeFile(json + '\n', 'utf8');
      } finally {
        await sidecar.close();
      }
      return manifest;
    } catch (error) {
      // Only remove files we created, never recurse into an arbitrary path.
      for (const file of created) await unlink(file).catch(() => {});
      await rmdir(output).catch(() => {});
      throw error;
    }
  } finally {
    await input.close();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [, , action, bundle, output, unexpected] = process.argv;
  try {
    if (action === 'check-pair' && bundle && output && !unexpected) {
      const appearance = await inspectBundle(bundle);
      const motion = await inspectBundle(output);
      assertCompatibleAvatarSplits(appearance, motion);
      console.log(
        JSON.stringify({
          kind: 'pair',
          appearance: appearance.clips.length,
          motion: motion.clips.length,
          integrity: 'sha256-ok',
          split: 'consistent',
        }),
      );
    } else {
      if (
        !bundle ||
        unexpected ||
        (action === 'check' ? output !== undefined : action !== 'extract' || !output)
      )
        throw Error(
          'node scripts/avatar/creator-dataset.mjs check DATEI, check-pair AUSSEHEN BEWEGUNG oder extract DATEI NEUER_ORDNER',
        );
      const manifest = await inspectBundle(bundle, output);
      console.log(
        JSON.stringify({
          kind: manifest.kind,
          clips: manifest.clips.length,
          trainingPhotos: manifest.photos?.filter((p) => p.role === 'train').length ?? 0,
          reviewPhotos: manifest.photos?.filter((p) => p.role === 'review').length ?? 0,
          integrity: 'sha256-ok',
        }),
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Datensatzprüfung fehlgeschlagen.');
    process.exitCode = 1;
  }
}
