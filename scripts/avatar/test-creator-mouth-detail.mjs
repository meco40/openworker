import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { extractMouthDetail, mouthCommand, readMouthDetail } from './creator-mouth-detail.mjs';

const clip = { role: 'target', sha256: 'a'.repeat(64) };
const side = 1536;
const frameBytes = side * side * 3;
const patchBytes = 96 * 64 * 3;
const candidates = [2, 5, 9, 17].map((frameIndex) => ({ frameIndex, ptsUs: frameIndex * 33000 }));
const point = (x, y) => [x / (side - 1), y / (side - 1)];
const final = [
  { index: 1, ptsUs: 165000, xy: { 14: point(100.25, 200.5), 15: point(160.25, 260.5) } },
  { index: 3, ptsUs: 561000, xy: { 14: point(20, 20), 15: point(1520, 20) } },
];

test('selects original decoder indices after sampling and detection', () => {
  const command = mouthCommand(['-i', 'synthetic'], candidates, final);
  assert.equal(
    command[command.indexOf('-vf') + 1],
    'select=(eq(n\\,5)+eq(n\\,17)),' +
      'scale=1536:1536:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,' +
      'pad=1536:1536:(ow-iw)/2:(oh-ih)/2,setsar=1,format=rgb24',
  );
  assert.throws(() => mouthCommand([], candidates, final.toReversed()), /timestamps/);
  assert.throws(() => mouthCommand([], candidates, [{ ...final[0], ptsUs: 0 }]), /timestamps/);
});

test('rejects evaluation and non-target roles before starting FFmpeg', async () => {
  for (const role of ['target-eval', 'motion-train', 'motion-eval', 'train', 'review'])
    await assert.rejects(extractMouthDetail({ role }, [], candidates, final), /target clip/);
});

test('streams split RGB frames, rotates, interpolates, clamps and preserves row order', async () => {
  const first = Buffer.alloc(frameBytes);
  const second = Buffer.alloc(frameBytes);
  const set = (frame, x, y, rgb) => frame.set(rgb, (y * side + x) * 3);
  set(first, 100, 200, [80, 0, 0]);
  set(first, 101, 200, [0, 80, 0]);
  set(first, 100, 201, [0, 0, 80]);
  set(first, 101, 201, [80, 80, 80]);
  set(first, 160, 260, [240, 160, 80]);
  set(first, 90, 210, [16, 32, 48]);
  set(second, 0, 0, [1, 2, 3]);
  set(second, side - 1, 0, [4, 5, 6]);
  const { rgb, metadata } = await readMouthDetail(
    [
      first.subarray(0, 7),
      first.subarray(7, -1),
      Buffer.concat([first.subarray(-1), second.subarray(0, 11)]),
      second.subarray(11),
    ],
    clip,
    final,
  );
  const pixel = (i, x, y) => {
    const offset = i * patchBytes + (y * 96 + x) * 3;
    return [...rgb.subarray(offset, offset + 3)];
  };
  assert.equal(rgb.length, 2 * patchBytes);
  assert.deepEqual(pixel(0, 18, 32), [40, 20, 40]);
  assert.deepEqual(pixel(0, 78, 32), [90, 60, 30]);
  assert.deepEqual(pixel(0, 18, 42), [6, 12, 18]);
  assert.deepEqual(pixel(1, 0, 0), [1, 2, 3]);
  assert.deepEqual(pixel(1, 95, 0), [4, 5, 6]);
  assert.deepEqual(metadata, {
    sourceSha256: clip.sha256,
    ptsUs: [165000, 561000],
    sha256: createHash('sha256').update(rgb).digest('hex'),
  });
});

test('rejects truncated or surplus bytes and oversized batches', async () => {
  const row = [final[0]];
  await assert.rejects(readMouthDetail([Buffer.alloc(frameBytes - 1)], clip, row), /Incomplete/);
  await assert.rejects(readMouthDetail([Buffer.alloc(frameBytes + 1)], clip, row), /extra/);
  await assert.rejects(readMouthDetail([], clip, Array(121).fill(row[0])), /120/);
});
