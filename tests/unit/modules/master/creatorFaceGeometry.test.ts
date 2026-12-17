import { describe, expect, it } from 'vitest';
import {
  faceObj,
  facePositions,
  surfaceTriangles,
  surfaceVertices,
} from '@/modules/creator/faceGeometry';
import type { Frame } from '@/modules/creator/scan';

function sample(): Frame {
  // Synthetic landmarks, not a reconstruction of any person's face.
  const face = Array.from({ length: 478 }, (_, i) => ({
    x: 0.2 + ((i * 43) % 491) / 1000,
    y: 0.2 + ((i * 79) % 499) / 1000,
    z: Math.sin(i * 0.73) * 0.08,
  }));
  face[127] = { x: 0.3, y: 0.6, z: 0 };
  face[34] = { x: 0.4, y: 0.6, z: 0 };
  face[139] = { x: 0.3, y: 0.5, z: -0.02 };
  return { time: 0.5, face, body: [], extra: [], outline: [] };
}

describe('Creator reference surface', () => {
  it('exports the same complete, front-facing indexed geometry at non-metric units', async () => {
    const frame = sample();
    const aspect = 16 / 9;
    const positions = facePositions(frame, aspect);
    expect(positions).toBeInstanceOf(Float32Array);
    const obj = await faceObj(frame, aspect)?.text();
    expect(obj).toContain('# Creator | relative depth, not a metric scan');
    expect(obj).toContain('# Source time: 0.5 s');
    const lines = obj!.trimEnd().split('\n');
    const vertices = lines.filter((line) => line.startsWith('v '));
    const triangles = lines
      .filter((line) => line.startsWith('f '))
      .flatMap((line) => line.slice(2).split(' ').map(Number));
    expect(vertices).toHaveLength(468);
    expect(vertices.flatMap((line) => line.slice(2).split(' ').map(Number))).toEqual(
      Array.from(positions!, (n) => n || 0),
    );
    expect(triangles).toHaveLength(852 * 3);
    expect(Math.max(...triangles)).toBe(surfaceVertices);
    expect(Math.min(...triangles)).toBe(1);
    expect(new Set(triangles).size).toBe(surfaceVertices);
    expect(triangles).toEqual(surfaceTriangles.map((i) => i + 1));

    const v = (i: number) => positions!.slice(i * 3, i * 3 + 3);
    const [a, b, c] = surfaceTriangles.slice(0, 3).map(v);
    expect(a[0]).toBeCloseTo(-0.2);
    expect(a[1]).toBeCloseTo(-0.1 / aspect);
    expect(c[2]).toBeCloseTo(0.02);
    expect((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])).toBeGreaterThan(0);

    const incidence = new Map<string, number>();
    const direction = new Map<string, number>();
    for (let i = 0; i < triangles.length; i += 3) {
      expect(new Set(triangles.slice(i, i + 3)).size).toBe(3);
      for (let j = 0; j < 3; j++) {
        const a = triangles[i + j],
          b = triangles[i + ((j + 1) % 3)];
        const key = Math.min(a, b) + ':' + Math.max(a, b);
        incidence.set(key, (incidence.get(key) ?? 0) + 1);
        direction.set(key, (direction.get(key) ?? 0) + (a < b ? 1 : -1));
      }
    }
    for (const [edge, count] of incidence) {
      expect(count).toBeLessThanOrEqual(2);
      if (count === 2) expect(direction.get(edge)).toBe(0);
    }
    // A reference surface stays open instead of manufacturing a back of head.
    expect([...incidence.values()].some((n) => n === 1)).toBe(true);
  });

  it('never promotes detached iris points or proxy anchors to surfaces', async () => {
    const frame = sample();
    const withIris = await faceObj(frame, 1)?.text();
    frame.face = frame.face.slice(0, 468);
    frame.extra = [0.2, 0.4, 1];
    expect(await faceObj(frame, 1)?.text()).toBe(withIris);
    frame.face.push(...Array(11).fill({ x: 0.5, y: 0.5, z: 0 }));
    expect(faceObj(frame, 1)).toBeUndefined();
  });

  it('rejects local gaps, invalid depth, off-image, degenerate and non-finite projections', () => {
    const point = sample().face[0];
    const check = (changed: Frame['face'][number]) => {
      const fixture = sample();
      fixture.face[0] = changed;
      expect(facePositions(fixture, 4 / 3)).toBeUndefined();
      expect(faceObj(fixture, 4 / 3)).toBeUndefined();
    };
    check({ ...point, x: -0.001 });
    check({ ...point, x: NaN });
    check({ ...point, y: 1.001 });
    check({ ...point, y: Infinity });
    check({ ...point, z: undefined });
    check({ ...point, z: NaN });
    check({ ...point, z: Infinity });
    check({ ...point, z: Number.MAX_VALUE });

    const sparse = sample();
    delete sparse.face[3];
    expect(facePositions(sparse, 1)).toBeUndefined();
    const colliding = sample();
    colliding.face[34] = colliding.face[127];
    expect(facePositions(colliding, 1)).toBeUndefined();
    for (const aspect of [NaN, Infinity, -1, 0, Number.MIN_VALUE])
      expect(faceObj(sample(), aspect)).toBeUndefined();
  });
});
