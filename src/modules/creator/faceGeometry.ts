import mesh from '../master/training/faceTopology.json';
import type { Frame } from './scan';

// MediaPipe Face Mesh has 468 surface vertices. The optional ten iris
// landmarks sit on a separate overlay and do not belong to these triangles.
export const surfaceVertices = 468;
export const surfaceTriangles = Object.freeze([...mesh.tri]);

const validTopology =
  surfaceTriangles.length > 0 &&
  surfaceTriangles.length % 3 === 0 &&
  surfaceTriangles.every((i) => Number.isInteger(i) && i >= 0 && i < surfaceVertices);

export function facePositions(frame: Frame, aspect: number) {
  if (
    !validTopology ||
    !Number.isFinite(aspect) ||
    aspect <= 0 ||
    ![surfaceVertices, surfaceVertices + 10].includes(frame.face.length)
  )
    return;

  const xyz = new Float32Array(surfaceVertices * 3);
  for (let i = 0; i < surfaceVertices; i++) {
    const point = frame.face[i];
    if (
      !point ||
      !Number.isFinite(point.x) ||
      !Number.isFinite(point.y) ||
      !Number.isFinite(point.z) ||
      point.x < 0 ||
      point.x > 1 ||
      point.y < 0 ||
      point.y > 1
    )
      return;

    // MediaPipe z is relative and scaled like x. Use image widths as
    // the common unit and convert to a y-up, z-towards-viewer convention.
    const y = Math.fround((0.5 - point.y) / aspect);
    const z = Math.fround(-point.z!);
    if (!Number.isFinite(y) || !Number.isFinite(z)) return;
    xyz[3 * i] = point.x - 0.5;
    xyz[3 * i + 1] = y;
    xyz[3 * i + 2] = z;
  }

  for (let i = 0; i < surfaceTriangles.length; i += 3) {
    const a = 3 * surfaceTriangles[i];
    const b = 3 * surfaceTriangles[i + 1];
    const c = 3 * surfaceTriangles[i + 2];
    const ux = xyz[b] - xyz[a];
    const uy = xyz[b + 1] - xyz[a + 1];
    const uz = xyz[b + 2] - xyz[a + 2];
    const vx = xyz[c] - xyz[a];
    const vy = xyz[c + 1] - xyz[a + 1];
    const vz = xyz[c + 2] - xyz[a + 2];
    if (uy * vz === uz * vy && uz * vx === ux * vz && ux * vy === uy * vx) return;
  }
  return xyz;
}

export function faceObj(frame: Frame, aspect: number) {
  const positions = facePositions(frame, aspect);
  if (!positions) return;
  const rows = ['# Creator | relative depth, not a metric scan', 'o face'];
  if (Number.isFinite(frame.time) && frame.time >= 0)
    rows.splice(1, 0, '# Source time: ' + frame.time + ' s');
  for (let i = 0; i < positions.length; i += 3)
    rows.push('v ' + positions[i] + ' ' + positions[i + 1] + ' ' + positions[i + 2]);
  rows.push('s 1');
  for (let i = 0; i < surfaceTriangles.length; i += 3)
    rows.push(
      'f ' +
        (surfaceTriangles[i] + 1) +
        ' ' +
        (surfaceTriangles[i + 1] + 1) +
        ' ' +
        (surfaceTriangles[i + 2] + 1),
    );
  return new Blob([rows.join('\n') + '\n'], { type: 'text/plain' });
}
