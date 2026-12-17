// Fit the inverse of the visible response of this rig, one monotone spline
// per control. Entire expression combinations stay outside the fit.
import { readFile, writeFile } from 'node:fs/promises';
import { format } from 'prettier';
const rows = JSON.parse(await readFile('assets/avatar/portrait-scores.json', 'utf8'));
const model = {};
for (const [channel, series] of Object.entries(rows)) {
  const train = [],
    test = [];
  for (const [index, scores] of series.entries()) {
    const first = scores[0],
      span = scores.at(-1) - first;
    if (!(span > 0)) throw Error('Missing expression range: ' + channel);
    const normalized = scores.map((s) => Math.min(1, Math.max(0, (s - first) / span)));
    (index % 3 === 1 ? test : train).push(normalized);
  }
  // Pool adjacent violators to fit a nondecreasing response by least squares.
  const blocks = [];
  for (let i = 0; i < train[0].length; i++) {
    blocks.push({ mean: train.reduce((s, r) => s + r[i], 0) / train.length, n: 1 });
    while (blocks.length > 1 && blocks.at(-2).mean >= blocks.at(-1).mean) {
      const b = blocks.pop(),
        a = blocks.pop();
      blocks.push({ mean: (a.mean * a.n + b.mean * b.n) / (a.n + b.n), n: a.n + b.n });
    }
  }
  const knots = blocks.flatMap((b) => Array(b.n).fill(+b.mean.toFixed(6)));
  if (knots.some((k, i) => i > 0 && k <= knots[i - 1]))
    throw Error('Ambiguous response: ' + channel);
  let before = 0,
    after = 0,
    count = 0;
  for (const row of test) {
    for (let i = 1; i < row.length - 1; i++) {
      const x = row[i],
        target = i / (row.length - 1);
      const j = knots.findIndex((v, k) => k > 0 && v >= x);
      const prediction =
        (j - 1 + (x - knots[j - 1]) / (knots[j] - knots[j - 1])) / (knots.length - 1);
      before += Math.abs(x - target);
      after += Math.abs(prediction - target);
      count++;
    }
  }
  console.log(
    channel,
    'inverse MAE',
    before / count,
    '=>',
    after / count,
    'held-out values',
    count,
  );
  if (!(after < before)) throw Error('No validation gain: ' + channel);
  model[channel] = knots;
}
await writeFile(
  'src/modules/master/components/master-face-three/portrait-response.json',
  await format(JSON.stringify(model), { parser: 'json', printWidth: 100 }),
);
