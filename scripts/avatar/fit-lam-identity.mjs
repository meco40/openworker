// Calibrated for the frontal Master LAM-20K rig. Corrections in mm in
// bind space, before facial blendshapes or skeletal animation.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mediaInput, localPath } from './asset-safety.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

// Replay the local portrait calibration without publishing the portraits.
// dir contains per-splat bind centres, the camera, three registered portraits
// and the neutral observations from the three WebGL fitting passes.
const [dir, input, out, digest] = process.argv.slice(2);
if (!digest || !/^[a-f0-9]{64}$/i.test(digest))
  throw Error('fit-lam-identity.mjs <calibration> <original.ply> <output.ply> <original-sha256>');
const original = await readFile(localPath(input));
assert.equal(
  createHash('sha256').update(original).digest('hex'),
  digest.toLowerCase(),
  'Unexpected LAM export',
);
const { rows, cam: m, proj: p } = JSON.parse(await readFile(join(dir, 'base/splats.json')));
assert.equal(rows.length, 20018);
assert.ok([...m, ...p].length === 32 && [...m, ...p].every(Number.isFinite));
assert.ok(rows.every((row) => row.length === 4 && row.every(Number.isFinite)));
const header = original.indexOf('end_header\n') + 11;
assert.equal(original.length - header, 20018 * 68);
const gauss = (x, y) => Math.exp(-x * x - y * y);
const smooth = (a, b, t) => {
  const u = Math.max(0, Math.min(1, (t - a) / (b - a)));
  return u * u * (3 - 2 * u);
};
const raw = (f, size) => {
  const pixels = execFileSync(
    'ffmpeg',
    ['-loglevel', 'error', ...mediaInput(f), '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
    { maxBuffer: 4000000 },
  );
  assert.equal(pixels.length, size * 3);
  return pixels;
};
const aligned = [5, 10, 7].map((i) => raw(join(dir, 'aligned' + i + '.png'), 320 * 320));
// Head bone at rest in the pinned AvatarZ export.
const b = [
  1, 0, 0, 0, 0, 0.99882817, -0.0483899, 0, 0, 0.04838989, 0.998828, 0, 0, 0.00065854, 0.06010311,
];
function project(x, y, z) {
  const Y = y * b[5] + z * b[9] + b[13],
    Z = y * b[6] + z * b[10] + b[14];
  const w = -(m[6] * Y + m[10] * Z + m[14]);
  return [
    400 + (400 * x * p[0]) / w,
    450 - 450 * (((Y * m[5] + Z * m[9] + m[13]) * p[5]) / w - p[9]),
  ];
}
function sample(buf, w, u, v, k) {
  const x = Math.floor(u),
    y = Math.floor(v),
    fx = u - x,
    fy = v - y;
  const i = (x + y * w) * 3 + k;
  return (
    (buf[i] * (1 - fx) + buf[i + 3] * fx) * (1 - fy) +
    (buf[i + w * 3] * (1 - fx) + buf[i + w * 3 + 3] * fx) * fy
  );
}
let prev = original;
for (const stage of ['shape', 'tint', 'refine']) {
  const first = stage === 'shape',
    last = stage === 'refine';
  const render = raw(join(dir, stage, 'neutral.png'), 800 * 900);
  const ply = Buffer.from(original);
  for (const [i, [rgba, X, Y, Z]] of rows.entries()) {
    const off = header + 68 * i;
    assert.ok(Math.abs((rgba & 255) - ply.readFloatLE(off + 24) * 255) < 1.1);
    const x = X * 1000,
      y = 1692 - Y * 1000,
      z = Z * 1000;
    const a = Math.abs(x),
      s = Math.sign(x);
    const skin = (first ? smooth(30, 68, z) : smooth(12, 48, z)) * (1 - smooth(60, 79, a));
    const at = (u, v, w, h) => gauss((a - u) / w, (y - v) / h);
    // Lift the jaw into the cheeks while keeping the jaw hinge and neck fixed.
    const jaw =
      smooth(77, 102, y + Math.max(0, a - 18) * 0.65) *
      (1 - (first ? smooth(105, 143, y) : smooth(110, 166, y)));
    let dy = 6.6 * jaw;
    let dx = s * 1.35 * at(39, 81, 18, 19);
    // Widen the nasal base and bring the tip down over the nostrils.
    dx += first
      ? s * 1.75 * at(12, 40, 9, 10) - 1.45 * at(0, 33, 19, 23)
      : s * 1.9 * at(12, 40, 9, 10) - 2.1 * at(0, 33, 19, 23);
    dy += first
      ? at(11, 39, 7, 5) - 3.4 * at(0, 37, 8, 7)
      : 1.45 * at(10, 39, 7, 4) - 2.65 * at(0, 36, 9, 7);
    // Fuller vermilion and slightly wider corners. Keep the lip seal continuous.
    dx += s * 2.5 * at(22, 65, 16, 14) - 0.7 * at(0, 65, 18, 14);
    dy +=
      (first ? 2.3 - 2.25 * Math.tanh((y - 65) / 4) : 2.6 - 2.05 * Math.tanh((y - 65) / 4)) *
        at(0, 65, 31, 16) +
      1.2 * at(22, 64, 10, 9);
    // Relax the upper arches and lift the outer canthi around the pupil centres.
    dy -= 3.4 * at(24, -20, 26, 9);
    dy += 1.5 * at(44, 0, 9, 9) + 0.55 * at(32, 5, 11, 4) - 0.72 * at(32, -4, 12, 4);
    dx += s * 0.95 * at(17, 2, 7, 7);

    dx *= skin;
    dy *= skin;
    const pos = [X + dx / 1000, Y + dy / 1000, Z];
    ply.writeFloatLE(ply.readFloatLE(off) + pos[0] - X, off);
    ply.writeFloatLE(ply.readFloatLE(off + 4) + pos[1] - Y, off + 4);
    const [u, v] = project(...pos);
    const eye = at(32, 0, 16, 8),
      lip = at(0, 66, 33, 12);
    const mask =
      smooth(47, 76, z) * (1 - smooth(55, 72, a)) * smooth(-66, -36, y) * (1 - smooth(90, 105, y));
    if (mask > 0.001 && u > 256 && u < 544 && v > 170 && v < 441) {
      const tx = (u - 400.8) * 1.018 + 160,
        ty = (v - 259) * 1.018 + 108;
      for (let k = 0; k < 3; k++) {
        const target = aligned.reduce(
          (sum, img, j) => sum + [0.5, 0.36, 0.14][j] * sample(img, 320, tx, ty, k),
          0,
        );
        const detail = !last
          ? 0
          : sample(aligned[0], 320, tx, ty, k) -
            0.25 *
              [
                [-3, 0],
                [3, 0],
                [0, -3],
                [0, 3],
              ].reduce((sum, [du, dv]) => sum + sample(aligned[0], 320, tx + du, ty + dv, k), 0);
        const residual =
          target -
          sample(render, 800, u, v, k) +
          at(38, 28, 21, 18) * Math.max(-18, Math.min(18, detail)) * 2.2;
        const addr = off + 24 + k * 4,
          orig = ply.readFloatLE(addr) * 255;
        const limit =
          ((first ? 24 + eye * 16 : last ? 46 + eye * 13 : 38 + eye * 12) +
            at(10, 39, 11, 8) * 28 +
            lip * 9) *
          mask;
        const gain =
          mask * (first ? 0.84 - 0.35 * eye - 0.3 * lip : 0.75 - 0.39 * eye - 0.37 * lip);
        const delta = Math.min(
          limit,
          Math.max(-limit, prev.readFloatLE(addr) * 255 - orig + gain * residual),
        );
        ply.writeFloatLE(Math.max(0, Math.min(1, (orig + delta) / 255)), addr);
      }
    }
    // Suppress white matte fragments along the silhouette.
    const edge = smooth(92, 112, a) * (1 - smooth(5, 35, z)) * smooth(-70, -12, y);
    const light = Math.min(rgba & 255, (rgba >>> 8) & 255, (rgba >>> 16) & 255);
    if (last && edge > 0 && light > 95)
      for (let k = 0; k < 3; k++) {
        const addr = off + 24 + k * 4,
          value = ply.readFloatLE(addr);
        ply.writeFloatLE(value * (1 - 0.69 * smooth(95, 200, light) * edge), addr);
      }
  }
  prev = ply;
}
await writeFile(out, prev, { flag: 'wx' });
