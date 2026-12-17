import {
  BufferAttribute,
  BufferGeometry,
  LineSegments,
  ShaderMaterial,
  type PlaneGeometry,
} from 'three';
import {
  faceCount,
  nativeCount,
  neckSide,
  patches,
  total,
  foreheadPositions,
} from '../training/surface';
import { surfaceEdges } from '../training/surfaceEdges';
export { surfaceEdges };
import mesh from './portrait6Mesh.json';
import weights from './speechSurface.json';

// Coefficients in hundredths of a portrait pixel. Keep the primary lip
// texture and blink drivers independent, with no motion at silence.
export function speechSurface(pose?: number[]) {
  if (!pose || pose.length < 6) return;
  const [jaw, round, , smile, spread] = pose;
  if (!(jaw || round || smile || spread)) return;
  const out = new Float32Array(total * 2);
  for (let i = 0; i < out.length; i++) {
    const value =
      (jaw * weights[0][i] +
        round * weights[1][i] +
        smile * weights[2][i] +
        spread * weights[3][i]) /
      100;
    out[i] = Math.max(-3, Math.min(3, value));
  }
  return out;
}

export function portraitAnchors() {
  const positions = Array.from({ length: nativeCount }, (_, i) => mesh.xyz.slice(i * 3, i * 3 + 2));
  for (const tri of patches)
    positions.push([0, 1].map((d) => tri.reduce((sum, k) => sum + positions[k][d] / 3, 0)));
  positions.push(
    ...foreheadPositions(
      positions.map(([x, y]) => ({ x, y })),
      1,
      1,
    ),
  );
  for (let i = 0; i < neckSide; i++) {
    const t = (i + 1) / neckSide;
    for (let j = 0; j < neckSide; j++)
      positions.push([512 + (j / (neckSide - 1) - 0.5) * (142 + 50 * t), 655 + 150 * t]);
  }
  return positions;
}

// Scatter all control offsets onto the continuous skin and hair surface.
// The sparse weights are built once. Fade the boundary into the rigid head.
export function bindSurface(grid: PlaneGeometry, wide: boolean, material: ShaderMaterial) {
  const height = wide ? 1344 : 1024,
    top = wide ? 54 : 0;
  const { widthSegments: n } = grid.parameters;
  const motion = new BufferAttribute(new Float32Array((n + 1) ** 2 * 2), 2);
  grid.setAttribute('micro', motion);
  const anchors = portraitAnchors();
  const weights: number[] = [],
    targets: number[] = [],
    nodes: number[] = [];
  const sums = new Float32Array(motion.count);
  anchors.forEach(([x, y], node) => {
    const radius = node < faceCount ? 20 : 39;
    const x0 = Math.max(0, Math.floor(((x - radius) * n) / 1024)),
      x1 = Math.min(n, Math.ceil(((x + radius) * n) / 1024));
    const y0 = Math.max(0, Math.floor(((y - top - radius) * n) / height)),
      y1 = Math.min(n, Math.ceil(((y - top + radius) * n) / height));
    for (let row = y0; row <= y1; row++)
      for (let col = x0; col <= x1; col++) {
        const r2 =
          (((col * 1024) / n - x) ** 2 + (top + (row * height) / n - y) ** 2) / radius ** 2;
        if (r2 >= 1) continue;
        const target = row * (n + 1) + col;
        const weight = (1 - r2) ** 3;
        weights.push(weight);
        targets.push(target);
        nodes.push(node);
        sums[target] += weight;
      }
  });
  for (let i = 0; i < weights.length; i++) weights[i] /= Math.max(0.85, sums[targets[i]]);
  const lines = new BufferGeometry();
  lines.setAttribute('position', new BufferAttribute(new Float32Array(total * 3), 3));
  lines.setAttribute(
    'uv',
    new BufferAttribute(
      Float32Array.from(anchors.flatMap(([x, y]) => [x / 1024, 1 - (y - top) / height])),
      2,
    ),
  );
  const micro = new BufferAttribute(new Float32Array(total * 2), 2);
  // Inner lip vertices coincide on the neutral portrait. Their topology
  // determines which side of the opening they follow in the overlay.
  const feature = new BufferAttribute(new Float32Array(total * 2), 2);
  for (const i of [191, 80, 81, 82, 13, 312, 311, 310, 415]) feature.setX(i, -1);
  for (const i of [95, 88, 178, 87, 14, 317, 402, 318, 324]) feature.setX(i, 1);
  for (let i = 468; i < nativeCount; i++) feature.setY(i, 1);
  patches.forEach((tri, i) => {
    feature.setX(i + nativeCount, Math.sign(tri.reduce((sum, j) => sum + feature.getX(j), 0)));
  });
  lines.setAttribute('feature', feature);
  lines.setAttribute('micro', micro);
  lines.setIndex(surfaceEdges);
  const wire = new LineSegments(
    lines,
    new ShaderMaterial({
      uniforms: material.uniforms,
      vertexShader: material.vertexShader,
      defines: { ...material.defines, WIRE: 1 },
      fragmentShader: 'void main(){gl_FragColor=vec4(.34,1.,.85,.56);}',
      transparent: true,
      depthTest: false,
      depthWrite: false,
    }),
  );
  wire.visible = false;
  wire.frustumCulled = false;
  wire.renderOrder = 2;
  let last: Float32Array | undefined;
  return {
    wire,
    update(offsets?: Float32Array, visible = false) {
      wire.visible = visible;
      if (last === offsets) return;
      last = offsets;
      const attr = motion.array;
      attr.fill(0);
      micro.array.fill(0);
      if (offsets) {
        micro.array.set(offsets);
        for (let i = 0; i < weights.length; i++) {
          const target = targets[i] * 2,
            source = nodes[i] * 2,
            w = weights[i];
          attr[target] += w * offsets[source];
          attr[target + 1] += w * offsets[source + 1];
        }
      }
      micro.needsUpdate = motion.needsUpdate = true;
    },
    dispose() {
      lines.dispose();
      wire.material.dispose();
    },
  };
}
