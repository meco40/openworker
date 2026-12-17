import { expect, it } from 'vitest';
import { scanVertex } from '@/modules/master/avatar/lamScan';
import { sampleSmile, smileDurationMs } from '@/modules/master/avatar/lamSmile';
import { sampleFrames, sampleKeys } from '@/modules/master/avatar/lamScanSample';
import { retargetFace } from '@/modules/master/avatar/lamRetarget';

it('applies the field in local space and refuses an unknown rig', () => {
  const marker = 'vec3 transformed = vec3(splatCenter.xyz);';
  expect(() => scanVertex(marker)).toThrow('Unsupported');
  const shader = scanVertex('uvec3 sampledCenter = textureValue;\n' + marker);
  expect(shader.match(/shift \+=/g)).toHaveLength(9);
  expect(shader.indexOf('splatCenter +=')).toBeLessThan(shader.indexOf(marker));
  expect(shader).not.toMatch(/undefined|NaN|Infinity/);
});

it('samples measured times with a linear transition and restores the underlying rig', () => {
  expect(sampleFrames).toHaveLength(44);
  for (const [i, row] of sampleFrames.entries()) {
    expect(row.length).toBe(sampleKeys.length + 4);
    expect(row.every(Number.isFinite)).toBe(true);
    if (i) expect(row[0]).toBeGreaterThan(sampleFrames[i - 1][0]);
  }
  const w: Record<string, number> = { jawOpen: 0.17, eyeLookInLeft: 0.22, mouthSmileLeft: 0.09 };
  const a = sampleFrames[20],
    b = sampleFrames[21];
  const shot = sampleSmile((a[0] + b[0]) / 2000, w)!;
  expect(shot.drive.mouthSmileLeft).toBeCloseTo((a[1] + b[1]) / 20000, 6);
  expect(w.jawOpen).toBeCloseTo((a[4] + b[4]) / 20000, 6);
  expect(w.mouthSmileLeft).toBeGreaterThan(1);
  expect(w.eyeLookInLeft).toBe(0.22);
  shot.restore();
  expect(w.jawOpen).toBe(0.17);
  expect(w.mouthSmileLeft).toBe(0.09);
  expect(sampleSmile(smileDurationMs, w)).toBeNull();
  expect(sampleSmile(-1, w)).toBeNull();
});

it('preserves bilabial closure when compensating the scan during a smile', () => {
  const w = {
    mouthSmileLeft: 0.9,
    mouthSmileRight: 0.95,
    mouthUpperUpLeft: 0.8,
    mouthUpperUpRight: 0.9,
    jawOpen: 0,
  };
  expect(retargetFace(w, 0, 0.9, 0, 0, true).jawOpen).toBe(0);
  expect(retargetFace(w, 15, 1, 0, 0, true).jawOpen).toBeGreaterThan(
    retargetFace(w, 15, 1).jawOpen,
  );
});
