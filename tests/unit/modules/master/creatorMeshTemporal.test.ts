import { describe, expect, it } from 'vitest';
import { createMeshTemporal, meshHoldMs, validMesh } from '@/modules/creator/meshTemporal';
import mesh from '@/modules/master/avatar/portrait6Mesh.json';
import type { Point } from '@/modules/master/training/surface';

const width = 1280;
const height = 720;
const aspect = width / height;
// Use the app's fixed 478-point topology for synthetic geometry, not camera
// frames or snapshots from a live source. Keep MediaPipe x/z scale and Y-down.
const base: readonly Point[] = Array.from({ length: mesh.xyz.length / 3 }, (_, i) => ({
  x: 0.5 + (mesh.xyz[3 * i] - 510) / 1150,
  y: 0.48 + ((mesh.xyz[3 * i + 1] - 480) / 1150) * aspect,
  z: mesh.xyz[3 * i + 2] / 1150,
  visibility: 0,
}));
function move(dx = 0, dy = 0, angle = 0, scale = 1) {
  const c = Math.cos(angle) * scale,
    s = Math.sin(angle) * scale;
  return base.map(({ x, y, z, visibility }) => ({
    x: 0.5 + dx + c * (x - 0.5) - (s * (y - 0.48)) / aspect,
    y: 0.48 + dy + s * (x - 0.5) * aspect + c * (y - 0.48),
    z: (z ?? 0) * scale,
    visibility,
  }));
}
function replace(input: readonly Point[], id: number, patch: Partial<Point>) {
  return input.map((point, i) => (i === id ? { ...point, ...patch } : point));
}
function input(
  filter: ReturnType<typeof createMeshTemporal>,
  time: number,
  points?: readonly Point[],
) {
  return filter.update(time, points, width, height);
}
function point(
  filter: ReturnType<typeof createMeshTemporal>,
  time: number,
  mesh: readonly Point[],
  index: number,
) {
  const result = input(filter, time, mesh);
  expect(result.status).toBe('tracking');
  return result.points![index];
}

const aperture = (points: readonly Point[]) => points[14].y - points[13].y;
const gap = (p: readonly Point[], a: number, b: number) => Math.abs(p[a].y - p[b].y);

function atStep(step: number) {
  const filter = createMeshTemporal();
  const mesh = move(0.001);
  input(filter, 0, base);
  for (let t = step; t < 168; t += step) input(filter, t, mesh);
  return point(filter, 168, mesh, 168).x;
}

function rms(a: readonly Point[], b: readonly Point[]) {
  return Math.sqrt(
    a.reduce(
      (sum, p, i) => sum + ((p.x - b[i].x) * width) ** 2 + ((p.y - b[i].y) * height) ** 2,
      0,
    ) / a.length,
  );
}

function projectedYaw(yaw: number, step: number) {
  const rad = Math.PI / 180;
  const roll = 35 * Math.sin(step / 7);
  const pitch = 6 * Math.sin(step / 4) * rad;
  const cos = Math.cos(yaw * rad),
    sin = Math.sin(yaw * rad);
  const c = Math.cos(roll * rad),
    s = Math.sin(roll * rad);
  const eyeX = (base[33].x + base[263].x) / 2;
  const eyeY = (base[33].y + base[263].y) / 2 + 0.12;
  const eyeZ = (base[33].z! + base[263].z!) / 2;
  return base.map((p) => {
    const x = (p.x - eyeX) * aspect,
      y = p.y - eyeY,
      z = (p.z! - eyeZ) * aspect * 1.15;
    const px = x * cos + z * sin;
    const depth = z * cos - x * sin;
    const py = y * Math.cos(pitch) - depth * Math.sin(pitch);
    const pz = y * Math.sin(pitch) + depth * Math.cos(pitch);
    const projection = 1 / (1 + 0.65 * pz);
    return {
      ...p,
      x: 0.5 + 0.026 * Math.sin(step * 0.3) + (projection * (px * c - py * s)) / aspect,
      y: 0.52 + projection * (px * s + py * c),
      z: (projection * pz) / aspect,
    };
  });
}

describe('Creator preview mesh temporal stability', () => {
  it('distinguishes valid visible geometry from malformed, collapsed, or tiny detections', () => {
    expect(validMesh(base, width, height)).toBe(true);
    expect(validMesh(move(0.13, 0, 0.28, 1.1), width, height)).toBe(true);
    expect(validMesh(move(0, 0, Math.PI * 0.98, 0.95), width, height)).toBe(true);
    expect(
      validMesh(
        base.map(({ x, y }) => ({ x, y })),
        width,
        height,
      ),
    ).toBe(true);
    // A mathematically coherent mesh can still lie completely outside the video.
    expect(validMesh(move(-0.56, 0, 0.21, 0.12), width, height)).toBe(false);
    expect(validMesh(move(-0.45, 0, 0, 1), width, height)).toBe(true);
    expect(validMesh(base, 0, height)).toBe(false);
    expect(validMesh(base, width, NaN)).toBe(false);
    expect(validMesh(base, 32, 18)).toBe(false);
    expect(validMesh(base.slice(0, 477), width, height)).toBe(false);
    expect(validMesh(replace(base, 472, { z: NaN }), width, height)).toBe(false);
    expect(validMesh(replace(base, 472, { x: 42 }), width, height)).toBe(false);
    expect(validMesh(replace(base, 152, { ...base[10] }), width, height)).toBe(false);
    expect(
      validMesh(
        base.map(() => ({ x: 0.5, y: 0.5 })),
        width,
        height,
      ),
    ).toBe(false);
  });

  it('attenuates detector jitter without accumulating stationary drift or modifying source data', () => {
    const filter = createMeshTemporal();
    const before = input(filter, 0, base);
    expect(before.status).toBe('tracking');
    expect(before.points).toEqual(base);
    expect(before.points).not.toBe(base);
    let inputJitter = 0,
      outputJitter = 0;
    for (let i = 1; i <= 120; i++) {
      const shift = (i % 2 ? 1 : -1) * 0.0015;
      const frame = replace(move(shift, shift * 0.3), 14, { x: base[14].x + 2 * shift });
      const original = { ...frame[14] };
      const actual = point(filter, i * 42, frame, 14);
      expect(frame[14]).toEqual(original);
      if (i > 8) {
        inputJitter += (frame[14].x - base[14].x) ** 2;
        outputJitter += (actual.x - base[14].x) ** 2;
      }
    }
    expect(Math.sqrt(outputJitter / inputJitter)).toBeLessThan(0.42);
    expect(before.points![14]).toEqual(base[14]);
    const settling = point(filter, 121 * 42, base, 14);
    expect(Math.abs(settling.x - base[14].x)).toBeLessThan(0.001);
    for (let i = 122; i < 142; i++) input(filter, i * 42, base);
    expect(point(filter, 142 * 42, base, 14).x).toBeCloseTo(base[14].x, 5);
  });

  it('follows rapid translation, roll and mouth articulation on the first new frame', () => {
    const filter = createMeshTemporal();
    input(filter, 0, base);
    const pose = move(0.034, 0.014, 0.14, 1.055);
    const turned = point(filter, 42, pose, 263);
    expect(Math.abs(turned.x - pose[263].x)).toBeLessThan(0.006);
    expect(Math.abs(turned.y - pose[263].y)).toBeLessThan(0.009);
    const open = pose.map((p) => {
      const d = Math.hypot((p.x - pose[14].x) * aspect, p.y - pose[14].y);
      return p === pose[13] ? p : { ...p, y: p.y + 0.04 * Math.max(0, 1 - d / 0.09) };
    });
    const speaking = input(filter, 84, open);
    expect(speaking.status).toBe('tracking');
    expect(aperture(speaking.points!)).toBeGreaterThan(aperture(open) * 0.82);
    const closed = input(filter, 126, pose);
    expect(Math.abs(aperture(closed.points!) - aperture(pose))).toBeLessThan(0.009);
  });

  it('rejects isolated corrupt geometry without moving the attached mesh or corrupting later samples', () => {
    const filter = createMeshTemporal();
    input(filter, 0, base);
    const moved = move(0.018, 0.012, 0.02);
    const eye = replace(moved, 263, { x: moved[263].x + 0.07 });
    const spike = replace(eye, 13, { y: eye[13].y + 0.1, z: 0.2 });
    const output = input(filter, 42, spike);
    expect(output.status).toBe('tracking');
    expect(output.rejected).toBe(2);
    expect(output.points![263].x).toBeCloseTo(moved[263].x, 2);
    expect(output.points![13].y).toBeCloseTo(moved[13].y, 2);
    expect(output.points![234].x).toBeCloseTo(moved[234].x, 2);
    expect(spike[13].z).toBe(0.2);
    const recovered = input(filter, 84, moved);
    expect(recovered.rejected).toBe(0);
    expect(recovered.points![13].y).toBeCloseTo(moved[13].y, 2);
  });

  it('holds only the last observation briefly, never extrapolates, and reanchors after loss', () => {
    const filter = createMeshTemporal();
    const first = input(filter, 0, base);
    expect(input(filter, 42)).toMatchObject({ status: 'holding', points: first.points });
    const invalid = replace(base, 4, { x: Infinity });
    expect(input(filter, 84, invalid)).toMatchObject({ status: 'holding', points: first.points });
    expect(input(filter, meshHoldMs + 1)).toEqual({ status: 'lost', rejected: 0 });
    expect(input(filter, 150, invalid)).toEqual({ status: 'invalid', rejected: 0 });
    const moved = move(-0.15, 0.08, -0.23);
    expect(input(filter, 180, moved).points).toEqual(moved);
    expect(input(filter, 209).points).toEqual(moved);
    const back = move(0.03);
    expect(input(filter, 250, back).points).toEqual(back);
  });

  it('resets on source, timeline, dimension changes and large coherent jumps', () => {
    const filter = createMeshTemporal();
    input(filter, 0, base);
    const cut = move(0.21, 0.06, 0.36, 1.06);
    expect(input(filter, 42, cut).points).toEqual(cut);
    expect(input(filter, 42, base).points).toEqual(base);
    expect(input(filter, 12, cut).points).toEqual(cut);
    expect(input(filter, 250, base).points).toEqual(base);
    expect(filter.update(292, cut, width * 2, height * 2).points).toEqual(cut);
    expect(input(filter, NaN, cut).status).toBe('invalid');
    expect(input(filter, 293).status).toBe('lost');
    input(filter, 333, base);
    filter.reset();
    expect(input(filter, 0).status).toBe('lost');
    expect(input(filter, 41, cut).points).toEqual(cut);
  });

  it('uses elapsed time, not frame count, for low-motion smoothing', () => {
    expect(atStep(14)).toBeCloseTo(atStep(42), 5);
    expect(atStep(42)).toBeCloseTo(atStep(84), 5);
  });

  it('keeps a short unilateral blink visible at 60 Hz without closing the unaffected eye', () => {
    const filter = createMeshTemporal();
    const [upper, lower] = [159, 145];
    const y = (base[upper].y + base[lower].y) / 2;
    const blink = replace(replace(base, upper, { y }), lower, { y });
    input(filter, 0, base);
    const closed = input(filter, 1000 / 60, blink);
    expect(gap(closed.points!, upper, lower)).toBeLessThan(0.35 * gap(base, upper, lower));
    expect(gap(closed.points!, 386, 374)).toBeCloseTo(gap(base, 386, 374), 5);
    const opened = input(filter, 1000 / 30, base);
    expect(gap(opened.points!, upper, lower)).toBeGreaterThan(0.84 * gap(base, upper, lower));
  });

  it('keeps projected landmarks attached through a fast roll and reversal at 60 Hz input', () => {
    const filter = createMeshTemporal();
    const rolls = [0, 0, 4, 10, 22, 34, 41, 38, 25, 11, 0, -9, -18, -30, -41, -35, -16, 0, 5, 0];
    const eyeSpan = (base[263].x - base[33].x) * width;
    let worst = 0;
    for (const [i, roll] of rolls.entries()) {
      // The exact rigid transform, rather than a different filter, is the reference.
      const current = move(roll * 0.0016, 0.015 * Math.sin(i * 0.25), (roll * Math.PI) / 180);
      const result = input(filter, (1000 * i) / 60, current);
      expect(result.status).toBe('tracking');
      worst = Math.max(worst, rms(current, result.points!));
    }
    expect(worst / eyeSpan).toBeLessThan(0.04);
  });

  it('retains a valid face through perspective changes without treating fitted scale as an eye measurement', () => {
    const filter = createMeshTemporal();
    // Independently project the shipped 3D topology under known camera yaw.
    const angles = [
      0, 5, 12, 23, 36, 49, 59, 61, 57, 51, 43, 32, 20, 11, 0, -12, -25, -38, -50, -60, -65, -63,
      -52, -36, -20, 0,
    ];
    const candidates = Array.from({ length: 60 }, (_, i) =>
      projectedYaw(angles[i % angles.length], i),
    );
    const tracks = candidates.map((mesh, i) => ({
      valid: validMesh(mesh, width, height),
      state: input(filter, (1000 * i) / 60, mesh).status,
    }));
    expect(tracks.every((track) => track.valid)).toBe(true);
    expect(tracks.filter((track) => track.state !== 'tracking')).toEqual([]);
  });

  it('uses observed geometry to reject localized occlusion instead of losing the entire mesh', () => {
    const filter = createMeshTemporal();
    input(filter, 0, base);
    const truth = move(0.015, 0.004, 0.03);
    let occluded = replace(truth, 263, { x: truth[263].x - 0.165, y: truth[263].y + 0.04 });
    occluded = replace(occluded, 362, { x: truth[362].x - 0.095 });
    // The points form an impossible eye order, but the rest stays observed.
    expect(validMesh(occluded, width, height)).toBe(false);
    const frame = input(filter, 1000 / 60, occluded);
    expect(frame.status).toBe('tracking');
    expect(frame.rejected).toBeGreaterThanOrEqual(2);
    expect(rms(truth, frame.points!)).toBeLessThan(4);
    const allOffscreen = move(-0.63, 0, 0, 0.2);
    expect(input(filter, 1000 / 30, allOffscreen).status).toBe('holding');
    expect(input(filter, 1000 / 5, allOffscreen).points).toBeUndefined();
  });

  it('attenuates independent detector noise and coherent camera jitter even with the fast path available', () => {
    const filter = createMeshTemporal();
    let seed = 12345;
    function noise() {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 2147483648 - 1;
    }
    let raw = 0;
    let filtered = 0;
    for (let i = 0; i < 180; i++) {
      const dx = (noise() * 0.8) / width;
      const dy = (noise() * 0.8) / height;
      const noisy = base.map((p) => ({
        ...p,
        x: p.x + dx + (noise() * 0.45) / width,
        y: p.y + dy + (noise() * 0.45) / height,
        z: p.z! + (noise() * 0.35) / width,
      }));
      const result = input(filter, (i * 1000) / 60, noisy);
      expect(result.status).toBe('tracking');
      if (i > 10) {
        raw += rms(base, noisy) ** 2;
        filtered += rms(base, result.points!) ** 2;
      }
    }
    expect(Math.sqrt(filtered / raw)).toBeLessThan(0.53);
  });
});
