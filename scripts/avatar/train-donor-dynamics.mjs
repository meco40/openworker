#!/usr/bin/env node
import { readFile, open } from 'node:fs/promises';
import { donorFocus, trainDonorDynamics } from '../../src/modules/creator/donorDynamics.ts';

const [input, output, ...rest] = process.argv.slice(2);
const focus = rest.length === 2 && rest[0] === '--focus' ? rest[1] : 'all';
if (
  !input ||
  !output ||
  (rest.length && (rest.length !== 2 || rest[0] !== '--focus' || !donorFocus.includes(focus))) ||
  !input.toLowerCase().endsWith('.json') ||
  !output.toLowerCase().endsWith('.json')
) {
  console.error(
    'Nutzung: node --import tsx scripts/avatar/train-donor-dynamics.mjs motion.json dynamics.json',
  );
  process.exitCode = 2;
} else {
  try {
    const source = await open(input, 'r');
    let body;
    try {
      const MAX = 16 * 1024 * 1024;
      const { size } = await source.stat();
      if (!size || size > MAX) throw Error('Bewegungsdatei fehlt oder überschreitet 16 MiB.');
      body = await readFile(source, 'utf8');
      if (Buffer.byteLength(body) > MAX) throw Error('Bewegungsdatei überschreitet 16 MiB.');
    } finally {
      await source.close();
    }
    const model = trainDonorDynamics(JSON.parse(body), focus);
    const destination = await open(output, 'wx', 0o600);
    try {
      await destination.writeFile(JSON.stringify(model, null, 2) + '\n', 'utf8');
    } finally {
      await destination.close();
    }
    console.log(
      JSON.stringify({
        clips: model.clips,
        enabled: model.channels.filter((c) => c.accepted).map((c) => c.name),
      }),
    );
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : 'Bewegungsmodell konnte nicht erstellt werden.',
    );
    process.exitCode = 1;
  }
}
