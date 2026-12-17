// Compare two measure-lam-contacts runs. Acoustic peaks are a diagnostic:
// consonants can be loud with a closed mouth, and a vowel can span several peaks.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';

const [before, after] = process.argv.slice(2);
if (!before || !after) throw new Error('Zwei Aufnahmeordner angeben.');
const json = async (file) => JSON.parse(await readFile(file, 'utf8'));
const percentile = (values, q) =>
  values.length ? values.toSorted((a, b) => a - b)[Math.ceil(q * values.length) - 1] : null;

// 25 ms RMS on a 5 ms grid. Use the same audio in both runs and the measured
// recording offset, without using the animation's phoneme times for pairing.
function audioPeaks(data) {
  const start = 4 + 4 * data.readUInt32LE(0);
  const envelope = [];
  for (let i = start; i + 1200 <= data.length; i += 240) {
    let sum = 0;
    for (let j = i; j < i + 1200; j += 2) sum += data.readInt16LE(j) ** 2;
    envelope.push(Math.sqrt(sum / 600));
  }
  const floor = percentile(envelope, 0.95) * 0.12;
  const peaks = [];
  for (let i = 14; i < envelope.length - 14; i++) {
    if (envelope[i] > floor && envelope[i] === Math.max(...envelope.slice(i - 14, i + 15)))
      peaks.push(i * 5 + 12.5);
  }
  return peaks;
}

function measure(run, peaks) {
  const { rows, offset } = run;
  const candidates = rows.filter(
    (r, i) =>
      i > 0 &&
      i < rows.length - 1 &&
      r.gap >= 1 &&
      r.gap > rows[i - 1].gap &&
      r.gap >= rows[i + 1].gap,
  );
  const events = peaks.map((ms) => {
    const distance = (r) => Math.abs(r.ms - offset - ms);
    const closest = candidates.toSorted((a, b) => distance(a) - distance(b))[0];
    if (!closest || distance(closest) > 140) return { ms, delta: null };
    candidates.splice(candidates.indexOf(closest), 1);
    return { ms, delta: closest.ms - offset - ms };
  });
  const paired = events.filter((e) => e.delta !== null);
  const changes = rows.slice(1).map((r, i) => Math.abs(r.gap - rows[i].gap));
  return {
    contacts: run.closed,
    total: run.contacts.length,
    maxGap: Math.max(...rows.map((r) => r.gap)),
    maxChange: Math.max(...changes),
    matched: paired.length,
    peaks: events.length,
    p95Ms: percentile(
      paired.map((e) => Math.abs(e.delta)),
      0.95,
    ),
    events,
  };
}
async function track(root, clip) {
  const { runs } = await json(join(root, dirname(clip), 'gpu.json'));
  const result = runs.find((r) => r.scene === basename(clip));
  assert.ok(result?.trackHash && result.blocks.length);
  return result.trackHash;
}
const baseline = await json(join(before, 'contacts.json'));
const candidate = await json(join(after, 'contacts.json'));
const results = [];
for (const a of baseline) {
  const b = candidate.find((r) => r.clip === a.clip);
  const data = await readFile(join(before, a.clip + '.bin'));
  assert.ok(data.equals(await readFile(join(after, a.clip + '.bin'))), 'Different voice input');
  const hash = await track(before, a.clip);
  assert.equal(await track(after, a.clip), hash, 'Different Wav2ARKit output');
  const peaks = audioPeaks(data);
  const result = { clip: a.clip, hash, before: measure(a, peaks), after: measure(b, peaks) };
  results.push(result);
  for (const key of ['before', 'after']) {
    const r = result[key];
    console.log(
      a.clip,
      key,
      'contacts',
      r.contacts + '/' + r.total,
      'max gap / change (px)',
      r.maxGap.toFixed(2),
      r.maxChange.toFixed(2),
      'peak matches',
      r.matched + '/' + r.peaks,
      'p95 (ms)',
      r.p95Ms,
    );
  }
}
await writeFile(join(after, 'comparison.json'), JSON.stringify(results, null, 2));
