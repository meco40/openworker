import { surfaceEdges } from '../master/training/surfaceEdges';
import { faceCount, nativeCount, total, type Point } from '../master/training/surface';
import { inFrame, visible, type Frame } from './scan';

export type FaceLayer = 'contour' | 'mesh' | 'points';
export type ReferenceLayers = {
  face: FaceLayer;
  extras: boolean;
  neck: boolean;
  body: boolean;
  opacity: number;
  mirror: boolean;
};

export const defaultLayers: ReferenceLayers = {
  face: 'mesh',
  extras: true,
  neck: true,
  body: true,
  opacity: 75,
  mirror: false,
};

type Edge = readonly [number, number];
const bodyEdges: readonly Edge[] = [
  [11, 12],
  [11, 13],
  [13, 15],
  [15, 17],
  [15, 19],
  [15, 21],
  [12, 14],
  [14, 16],
  [16, 18],
  [16, 20],
  [16, 22],
  [11, 23],
  [12, 24],
  [23, 24],
  [23, 25],
  [24, 26],
  [25, 27],
  [26, 28],
  [27, 29],
  [29, 31],
  [28, 30],
  [30, 32],
];

// Ordered contours of the local MediaPipe FaceLandmarker 478-point layout.
// Apache-2.0 MediaPipe Tasks Vision; see THIRD_PARTY_NOTICES.md.
const outlines = [
  [
    10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152,
    148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109, 10,
  ],
  [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0, 37, 39, 40, 185, 61],
  [78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308, 415, 310, 311, 312, 13, 82, 81, 80, 191, 78],
  [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466, 263],
  [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246, 33],
  [276, 283, 282, 295, 285],
  [300, 293, 334, 296, 336],
  [46, 53, 52, 65, 55],
  [70, 63, 105, 66, 107],
  [474, 475, 476, 477, 474],
  [469, 470, 471, 472, 469],
] as const;
const contourEdges: readonly Edge[] = outlines.flatMap((path) =>
  path.slice(1).map((vertex, i) => [path[i], vertex] as const),
);

const topology = { face: [] as Edge[], extras: [] as Edge[], neck: [] as Edge[] };
for (let i = 0; i < surfaceEdges.length; i += 2) {
  const edge: Edge = [surfaceEdges[i], surfaceEdges[i + 1]];
  const end = Math.max(...edge);
  topology[end < nativeCount ? 'face' : end < faceCount ? 'extras' : 'neck'].push(edge);
}

const marks = [10, 33, 133, 362, 263, 468, 473, 1, 61, 291, 13, 14, 152, 234, 454];

export function referenceRaster(width: number, height: number) {
  const scale = Math.min(1, 1800 / Math.max(width, height));
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))] as const;
}

export function referenceX(x: number, mirror: boolean) {
  return mirror ? 1 - x : x;
}

export function faceAvailability(frame?: Frame) {
  const count =
    frame?.face.length === nativeCount
      ? frame.face.reduce((n, p) => n + (p && inFrame(p) ? 1 : 0), 0)
      : 0;
  return count === nativeCount ? 'inside' : count ? 'partial' : 'empty';
}

type XY = readonly [number, number];
const known = (p?: Point): XY | undefined => (p && inFrame(p) ? [p.x, p.y] : undefined);
type Group = {
  edges: readonly Edge[];
  points: (XY | undefined)[];
  color: string;
  strength: number;
  guide?: boolean;
};

function drawGroup(
  ctx: CanvasRenderingContext2D,
  { edges, points, color, strength, guide }: Group,
  width: number,
  height: number,
  weight: number,
  opacity: number,
) {
  ctx.setLineDash(guide ? [3 * weight, 3 * weight] : []);
  ctx.globalAlpha = opacity * strength;
  ctx.lineWidth = weight * (guide ? 1.15 : 1);
  ctx.strokeStyle = color;
  ctx.beginPath();
  for (const [a, b] of edges) {
    const from = points[a];
    const to = points[b];
    if (!from || !to) continue;
    ctx.moveTo(from[0] * width, from[1] * height);
    ctx.lineTo(to[0] * width, to[1] * height);
  }
  ctx.stroke();
}

export function drawReference(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  frame: Frame | undefined,
  prefs: ReferenceLayers,
  live: boolean,
) {
  ctx.clearRect(0, 0, width, height);
  if (!frame) return;
  const opacity = prefs.opacity / 100;
  const weight = Math.max(0.7, Math.max(width, height) / 760);
  const full = frame.face.length === nativeCount;
  const points = Array.from({ length: nativeCount }, (_, i) =>
    full ? known(frame.face[i]) : undefined,
  );
  const faceColor = '#91dbff';
  const measured = '#84ffca';
  ctx.save();
  if (!live && prefs.body) {
    const body = frame.body.map((p) => (visible(p) ? known(p) : undefined));
    drawGroup(
      ctx,
      { edges: bodyEdges, points: body, color: measured, strength: 1 },
      width,
      height,
      1.8 * weight,
      opacity,
    );
    ctx.setLineDash([]);
    ctx.strokeStyle = measured;
    ctx.globalAlpha = opacity * 0.75;
    ctx.lineWidth = 1.5 * weight;
    ctx.beginPath();
    for (const side of [0, 2]) {
      let last: number | undefined;
      for (const row of frame.outline) {
        const [x, y] = [row[side], row[1]];
        if (!known({ x, y })) {
          last = undefined;
          continue;
        }
        if (last === undefined || y - last > 0.025 || y <= last) ctx.moveTo(x * width, y * height);
        else ctx.lineTo(x * width, y * height);
        last = y;
      }
    }
    ctx.stroke();
  }
  if (!live && (prefs.extras || prefs.neck)) {
    const measuredPoints = points.slice();
    const neckGuidePoints = frame.neckGuide ? points.slice() : undefined;
    for (let i = nativeCount; i < total; i++) {
      const row = 3 * (i - nativeCount);
      const p = known({ x: frame.extra[row], y: frame.extra[row + 1] });
      if (frame.extra[row + 2] > 0) measuredPoints[i] = p;
      if (i >= faceCount && neckGuidePoints) neckGuidePoints[i] = p;
    }
    if (prefs.extras)
      drawGroup(
        ctx,
        { edges: topology.extras, points: measuredPoints, color: measured, strength: 0.48 },
        width,
        height,
        weight,
        opacity,
      );
    if (prefs.neck)
      drawGroup(
        ctx,
        {
          edges: topology.neck,
          points: neckGuidePoints ?? measuredPoints,
          color: neckGuidePoints ? '#ffde98' : measured,
          strength: neckGuidePoints ? 1 : 0.8,
          guide: !!neckGuidePoints,
        },
        width,
        height,
        weight,
        opacity,
      );
  }
  if (prefs.face !== 'points') {
    const contour = prefs.face === 'contour';
    drawGroup(
      ctx,
      {
        edges: contour ? contourEdges : topology.face,
        points,
        color: faceColor,
        strength: contour ? 1 : 0.72,
      },
      width,
      height,
      weight * (contour ? 1.65 : 1),
      opacity,
    );
  }
  const dot = (p: XY, selected: boolean) => {
    const radius = (selected ? 2.45 : 1.15) * weight;
    const x = p[0] * width;
    const y = p[1] * height;
    ctx.moveTo(x + radius, y);
    ctx.arc(x, y, radius, 0, Math.PI * 2);
  };
  ctx.globalAlpha = opacity;
  ctx.fillStyle = faceColor;
  if (prefs.face === 'points') {
    ctx.beginPath();
    for (const p of points) if (p) dot(p, false);
    ctx.fill();
  }
  ctx.beginPath();
  for (const i of marks) {
    const p = points[i];
    if (p) dot(p, true);
  }
  ctx.fill();
  ctx.restore();
}
