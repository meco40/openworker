import { faceCount, nativeCount, neckSide, patches, total, forehead } from './surface';
import mesh from './faceTopology.json';

// One connected topology for the tracker, review and portrait. Subdivide
// each sampled triangle with three spokes to its tracked interior point.
function edges() {
  const list: number[] = [];
  const seen = new Set<number>();
  function join(a: number, b: number) {
    const key = Math.min(a, b) * total + Math.max(a, b);
    if (!seen.has(key)) {
      seen.add(key);
      list.push(a, b);
    }
  }
  for (let i = 0; i < mesh.tri.length; i += 3) {
    const [a, b, c] = mesh.tri.slice(i, i + 3);
    join(a, b);
    join(b, c);
    join(c, a);
  }
  for (const center of [468, 473]) {
    for (let i = 0; i < 4; i++) {
      join(center, center + 1 + i);
      join(center + 1 + i, center + 1 + ((i + 1) % 4));
    }
    join(center, center === 468 ? 33 : 263);
  }
  patches.forEach((tri, i) => tri.forEach((v) => join(v, nativeCount + i)));
  const start = nativeCount + patches.length;
  for (let i = start; i < faceCount; i++) {
    const col = (i - start) % forehead.length;
    const below = i < start + forehead.length ? forehead[col] : i - forehead.length;
    join(i, below);
    if (col) {
      join(i, i - 1);
      join(i - 1, below);
    }
  }
  const jaw = [150, 149, 176, 148, 152, 377, 400, 378, 379];
  for (let i = faceCount; i < total; i++) {
    const col = (i - faceCount) % neckSide;
    if (col) join(i - 1, i);
    if (i < faceCount + neckSide) {
      join(jaw[col], i);
      join(jaw[col + 1], i);
    } else {
      join(i - neckSide, i);
      if (col) join(i - neckSide - 1, i);
    }
  }
  return list;
}
export const surfaceEdges = edges();
