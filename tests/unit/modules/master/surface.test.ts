import { describe, expect, it, vi } from 'vitest';
import { PlaneGeometry, ShaderMaterial } from 'three';
import {
  bindSurface,
  portraitAnchors,
  surfaceEdges,
  speechSurface,
} from '@/modules/master/avatar/surfaceRig';
import {
  patchFlow,
  nativeCount,
  faceCount,
  patches,
  total,
  seeds,
  surfaceTracker,
} from '@/modules/master/training/surface';
import { deformation, localFace } from '@/modules/master/training/surfaceMotion';
import { motionReplay } from '@/modules/master/training/motionReplay';

const points = portraitAnchors()
  .slice(0, nativeCount)
  .map(([x, y]) => ({ x: x / 1024, y: y / 1024, z: 0 }));
const matrix = Array.from({ length: 16 }, (_, i) => Number(i % 5 === 0));
const span = Math.hypot(points[33].x - points[263].x, points[33].y - points[263].y);
function image(dx = 0, dy = 0) {
  const gray = Uint8Array.from({ length: 64 * 64 }, (_, i) => {
    const x = (i % 64) - dx,
      y = Math.floor(i / 64) - dy;
    return Math.round(
      120 + 40 * Math.sin(x * 0.45) + 40 * Math.cos(y * 0.55) + 20 * Math.sin(0.3 * x + 0.38 * y),
    );
  });
  return { gray, width: 64, height: 64 };
}

describe('Hybrid surface', () => {
  it('tracks a rounded 120 s / 720 grid and rejects irregular jumps, loss and rewinds', () => {
    const data = image().gray;
    const rgba = new Uint8ClampedArray(64 * 64 * 4);
    data.forEach((v, i) => rgba.fill(v, 4 * i, 4 * i + 3));
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          return { canvas: this, drawImage() {}, getImageData: () => ({ data: rgba }) };
        }
      },
    );
    try {
      const track = surfaceTracker();
      const frame = { width: 64, height: 64 } as ImageBitmap;
      const measured = (ms: number) =>
        track(frame, ms, points)!.xyc.some((v, i) => i % 3 === 2 && v > 0);
      expect(measured(5)).toBe(false);
      measured(172);
      expect(measured(338)).toBe(true);
      expect(measured(505)).toBe(true);
      expect(measured(900)).toBe(false);
      expect(measured(100)).toBe(false);
      track(frame, 110);
      expect(measured(120)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('registers 956 distinct face controls and connects all 64 neck controls', () => {
    expect(faceCount).toBe(956);
    expect(new Set(patches.map((p) => p.join(','))).size).toBe(451);
    expect(new Set(portraitAnchors().map((p) => p.join(','))).size).toBe(1020);
    expect(new Set(surfaceEdges).size).toBe(total);
    expect(Math.max(...surfaceEdges)).toBe(total - 1);
  });
  it('measures a subpixel translation and rejects flat or clipped windows', () => {
    const a = image(),
      b = image(0.65, -0.45);
    const flow = patchFlow(a, b, 30, 30, 30, 30)!;
    expect(Math.abs(flow.dx - 0.65)).toBeLessThan(0.12);
    expect(Math.abs(flow.dy + 0.45)).toBeLessThan(0.12);
    expect(patchFlow(a, b, 0, 0, 0, 0)).toBeUndefined();
    b.gray.fill(100);
    expect(patchFlow(a, b, 30, 30, 30, 30)).toBeUndefined();
  });
  it('cancels scale and translation, then transfers only confirmed optical residuals', () => {
    const face = localFace(points, matrix, 1);
    const shifted = localFace(
      points.map((p) => ({ ...p, x: p.x * 0.85 + 0.02, y: p.y * 0.85 + 0.1 })),
      matrix,
      1,
    );
    expect(Math.max(...shifted.map((v, i) => Math.abs(v - face[i])))).toBeLessThan(0.001);
    const seed = seeds(points, 1, 1, span);
    const xyc = Array.from({ length: seed.length / 2 }, (_, i) => [
      seed[i * 2] + 0.002,
      seed[i * 2 + 1],
      0,
    ]).flat();
    const apply = () => deformation(face, Array.from(face), points, 1, span, { xyc }, undefined, 1);
    expect(apply().every((v) => v === 0)).toBe(true);
    xyc[2] = 1;
    xyc[478 * 3 + 2] = 1;
    const result = apply();
    expect(result[2 * nativeCount]).toBeGreaterThan(0.1);
    expect(result[2 * faceCount]).toBeGreaterThan(0.1);
    expect(result[2 * faceCount + 2]).toBe(0);
  });
  it('drives skin vertices from individual face and neck offsets, resets on silence', () => {
    const plane = new PlaneGeometry(2, 2, 160, 160),
      material = new ShaderMaterial();
    const rig = bindSurface(plane, true, material);
    const attr = plane.getAttribute('micro');
    for (const i of [0, 33, 468, 478, 955, 956, 1019]) {
      const offsets = new Float32Array(2 * total);
      offsets[i * 2] = 1;
      rig.update(offsets, true);
      expect(Math.max(...attr.array)).toBeGreaterThan(0);
    }
    const speech = speechSurface([0.5, 0.1, 0, 0.2, 0.1, 0])!;
    expect(Math.max(...speech)).toBeGreaterThan(0);
    expect(speech.slice(faceCount * 2).every((v) => v === 0)).toBe(true);
    rig.update(speechSurface([0, 0, 0, 0, 0, 0]));
    expect(Math.max(...attr.array)).toBe(0);
    expect(rig.wire.visible).toBe(false);
    rig.dispose();
    material.dispose();
    plane.dispose();
  });
  it('preserves initial frames on replay and rejects invalid confidence or incomplete grids', async () => {
    const xyc = Array.from({ length: 1626 }, () => 0);
    const scores = Object.fromEntries(Array.from({ length: 52 }, (_, i) => ['test' + i, 0]));
    const frames = Array.from({ length: 15 }, (_, i) => ({
      sample: i * 600,
      xyz: points.flatMap(({ x, y, z }) => [x, y, z]),
      detail: { matrix, scores, surface: { xyc } },
    }));
    const open = () =>
      motionReplay(
        new Blob([
          JSON.stringify({
            version: 2,
            sampleRate: 16000,
            camera: { width: 720, height: 720 },
            frames,
          }),
        ]),
      );
    expect((await open()).frames).toHaveLength(15);
    xyc[2] = 1.01;
    await expect(open()).rejects.toThrow('Kein gültiger Datensatz');
    xyc[2] = 1;
    xyc.pop();
    await expect(open()).rejects.toThrow('Kein gültiger Datensatz');
  });
});
