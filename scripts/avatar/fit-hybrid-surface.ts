import { readFileSync, writeFileSync } from 'node:fs';
import { motionReplay, type MotionReplay } from '../../src/modules/master/training/motionReplay';
import { faceCount, total } from '../../src/modules/master/training/surface';

// Fit changes over short windows to suppress camera drift and neutral-pose
// bias. Only the four speech channels shared by the two drivers are inputs.
function differences({ frames }: MotionReplay) {
  const samples = [];
  for (let i = 3; i < frames.length; i++) {
    const a = frames[i - 3],
      b = frames[i];
    if (b.time - a.time > 180) continue;
    samples.push({
      x: [0, 1, 3, 4].map((j) => b.pose.lips[j] - a.pose.lips[j]),
      y: b.pose.surface.map((v, k) => v - a.pose.surface[k]),
    });
  }
  return samples;
}
type Samples = ReturnType<typeof differences>;
function fit(samples: Samples) {
  const rows = Array.from({ length: 4 }, (_, j) => {
    const row = new Float64Array(4 + total * 2);
    row[j] = 2;
    for (const { x, y } of samples) {
      for (let k = 0; k < 4; k++) row[k] += x[k] * x[j];
      for (let k = 0; k < y.length; k++) row[k + 4] += y[k] * x[j];
    }
    return row;
  });
  // X'X + 2I is positive definite.
  for (let i = 0; i < 4; i++) {
    const pivot = rows[i][i];
    for (let k = i; k < rows[i].length; k++) rows[i][k] /= pivot;
    for (let j = 0; j < 4; j++)
      if (i !== j) {
        const factor = rows[j][i];
        for (let k = i; k < rows[j].length; k++) rows[j][k] -= factor * rows[i][k];
      }
  }
  return rows.map((row) => Array.from(row.slice(4), (v) => Math.round(v * 100)));
}
function evaluate(model: number[][], samples: Samples) {
  const baseline = [0, 0],
    loss = [0, 0];
  for (const { x, y } of samples)
    for (let k = 0; k < y.length; k++) {
      const region = k < faceCount * 2 ? 0 : 1;
      const pred = x.reduce((s, v, i) => s + (model[i][k] * v) / 100, 0);
      baseline[region] += y[k] ** 2;
      loss[region] += (y[k] - pred) ** 2;
    }
  return loss.map((value, i) => 1 - value / baseline[i]);
}
async function main() {
  const [first, second, output] = process.argv.slice(2);
  if (!output) throw new Error('Expected two scans and output.json');
  const [a, b] = await Promise.all(
    [first, second].map(async (path) =>
      differences(await motionReplay(new Blob([readFileSync(path)]))),
    ),
  );
  const scores = [evaluate(fit(a), b), evaluate(fit(b), a)];
  console.log('Held-out reduction in squared displacement error [face, neck]', scores);
  if (!scores.every(([face]) => face > 0)) throw new Error('No consistent face improvement');
  const model = fit([...a, ...b]);
  if (!scores.every(([, neck]) => neck > 0)) for (const row of model) row.fill(0, faceCount * 2);
  writeFileSync(output, JSON.stringify(model));
}
void main();
