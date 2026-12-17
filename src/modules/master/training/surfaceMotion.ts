import {
  faceCount,
  forehead,
  nativeCount,
  neckSide,
  patches,
  seeds,
  total,
  type Point,
  type Surface,
} from './surface';

// Invert the rotation of the head before measuring local expression. The
// face matrix uses Y up, Z forward. MediaPipe z uses the same units as x.
export function localFace(points: readonly Point[], matrix: number[], aspect: number) {
  const center = points[168],
    a = points[33],
    b = points[263];
  const scale =
    200 /
    Math.max(
      0.001,
      Math.hypot((a.x - b.x) * aspect, a.y - b.y, ((a.z ?? 0) - (b.z ?? 0)) * aspect),
    );
  const face = new Float32Array(nativeCount * 2);
  for (let i = 0; i < nativeCount; i++) {
    const p = points[i],
      x = (p.x - center.x) * aspect,
      y = center.y - p.y,
      z = ((center.z ?? 0) - (p.z ?? 0)) * aspect;
    face[2 * i] = (x * matrix[0] + y * matrix[1] + z * matrix[2]) * scale;
    face[2 * i + 1] = -(x * matrix[4] + y * matrix[5] + z * matrix[6]) * scale;
  }
  return face;
}

export function deformation(
  face: Float32Array,
  rest: number[],
  points: readonly Point[],
  aspect: number,
  span: number,
  surface: Surface | undefined,
  previous: Float32Array | undefined,
  dt: number,
) {
  const out = new Float32Array(2 * total);
  const smooth = (i: number, v: number, rate: number) => {
    out[i] = previous ? v + (previous[i] - v) * Math.exp(-dt * rate) : v;
  };
  for (let i = 0; i < face.length; i++) {
    // The large eyelid, jaw and lip movements already have dedicated drivers.
    smooth(i, 3 * Math.tanh((face[i] - rest[i]) * 0.095), 32);
  }
  const base = surface ? seeds(points, aspect, 1, span, surface.shoulders) : undefined;
  for (let i = nativeCount; i < total; i++) {
    const j = i - nativeCount;
    const confidence = surface?.xyc[3 * j + 2] ?? 0;
    for (let d = 0; d < 2; d++) {
      const k = 2 * i + d;
      const residual =
        surface && base
          ? ((surface.xyc[3 * j + d] * (d ? 1 : aspect) - base[2 * j + d]) * 200) / span
          : 0;
      if (i < faceCount) {
        const predicted =
          j < patches.length
            ? patches[j].reduce((s, v) => s + out[2 * v + d] / 3, 0)
            : out[2 * forehead[(j - patches.length) % forehead.length] + d];
        smooth(k, predicted + confidence * 2 * Math.tanh(residual * 0.38), 48);
      } else {
        const t = (Math.floor((i - faceCount) / neckSide) + 1) / neckSide;
        const chin = out[2 * 152 + d];
        smooth(k, (1 - t) * chin + confidence * 5 * Math.tanh(residual * 0.2), 22);
      }
    }
  }
  return out;
}
