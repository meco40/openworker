import mesh from './faceTopology.json';

export type Point = { x: number; y: number; z?: number; visibility?: number };
export type Surface = {
  // Normalized image x, y and confidence. Zero means prediction only.
  xyc: number[];
  shoulders?: number[];
};
export const nativeCount = 478;
export const forehead = mesh.forehead;
export const faceCount = nativeCount + mesh.patches.length + forehead.length * 3;
export const neckSide = 8;
export const total = faceCount + neckSide ** 2;
export const patches = mesh.patches.map((i) => mesh.tri.slice(i * 3, i * 3 + 3));

export function coverage(surface: Surface) {
  let face = 0,
    neck = 0;
  for (let i = 2; i < surface.xyc.length; i += 3) {
    if (surface.xyc[i] > 0) {
      if (i < 3 * (faceCount - nativeCount)) face++;
      else neck++;
    }
  }
  return '+' + face + '/478 · Hals ' + neck + '/64';
}

type ImagePlane = { gray: Uint8Array; width: number; height: number };
function pixel({ gray, width }: ImagePlane, x: number, y: number) {
  const i = Math.floor(x),
    j = Math.floor(y),
    k = i + j * width;
  const a = x - i,
    b = y - j;
  return (
    (gray[k] * (1 - a) + gray[k + 1] * a) * (1 - b) +
    (gray[k + width] * (1 - a) + gray[k + width + 1] * a) * b
  );
}

// Solve the local brightness constraint around a moving triangle. Subtract
// the mean change in exposure, reject the aperture problem and large errors.
export function patchFlow(
  a: ImagePlane,
  b: ImagePlane,
  x: number,
  y: number,
  u: number,
  v: number,
  scale = 1,
) {
  const inside = (p: number, q: number) =>
    p >= 5 * scale && p < a.width - 6 * scale && q >= 5 * scale && q < a.height - 6 * scale;
  if (!inside(x, y)) return;
  let dx = 0,
    dy = 0;
  for (let k = 0; k < 4; k++) {
    if (!inside(u + dx, v + dy)) return;
    let xx = 0,
      xy = 0,
      yy = 0,
      xt = 0,
      yt = 0,
      tt = 0,
      sx = 0,
      sy = 0,
      st = 0;
    for (let j = -3; j <= 3; j++)
      for (let i = -3; i <= 3; i++) {
        const r = u + dx + i * scale,
          s = v + dy + j * scale;
        const gx = (pixel(b, r + scale, s) - pixel(b, r - scale, s)) * 0.5,
          gy = (pixel(b, r, s + scale) - pixel(b, r, s - scale)) * 0.5;
        const t = pixel(a, x + i * scale, y + j * scale) - pixel(b, r, s);
        xx += gx * gx;
        xy += gx * gy;
        yy += gy * gy;
        xt += gx * t;
        yt += gy * t;
        tt += t * t;
        sx += gx;
        sy += gy;
        st += t;
      }
    xx -= (sx * sx) / 49;
    xy -= (sx * sy) / 49;
    yy -= (sy * sy) / 49;
    xt -= (sx * st) / 49;
    yt -= (sy * st) / 49;
    const det = xx * yy - xy * xy;
    const strength = det / Math.max(1, xx + yy) / 49;
    if (strength < 0.55) return;
    const stepX = (yy * xt - xy * yt) / det,
      stepY = (xx * yt - xy * xt) / det;
    const step = Math.hypot(stepX, stepY);
    if (step > 3) return;
    dx += stepX * scale;
    dy += stepY * scale;
    if (step < 0.06 || k === 3) {
      const error = Math.sqrt(Math.max(0, tt - (st * st) / 49) / 49);
      if (
        step > 0.55 ||
        error > 12 ||
        Math.abs(st) > 49 * 28 ||
        Math.hypot(dx, dy) > Math.max(4, scale * 2)
      )
        return;
      const confidence = Math.min(1, strength / 4) * Math.exp(-error / 12);
      if (confidence < 0.1) return;
      return { dx, dy, confidence };
    }
  }
}

function shouldersOf(
  body: readonly Point[] | undefined,
  chin: Point,
  width: number,
  height: number,
  span: number,
) {
  const a = body?.[11],
    b = body?.[12];
  if (
    !a ||
    !b ||
    [a, b].some((p) => (p.visibility ?? 0) < 0.6 || p.y <= chin.y || p.y > 1 || p.x < 0 || p.x > 1)
  )
    return;
  if (
    Math.abs(a.x - b.x) * width < span * 1.35 ||
    Math.abs((a.x + b.x) * 0.5 - chin.x) * width > span ||
    ((a.y + b.y) * 0.5 - chin.y) * height > span * 2
  )
    return;
  return [a.x, a.y, b.x, b.y];
}

// Extend the upper boundary along the head's vertical axis. These are
// search locations only, never independent hairline detections.
export function foreheadPositions(points: readonly Point[], width: number, height: number) {
  const dx = (points[263].x - points[33].x) * width;
  const dy = (points[263].y - points[33].y) * height;
  const rise = [0.07, 0.15, 0.22, 0.26, 0.28, 0.29, 0.26, 0.18, 0.08];
  const positions: number[][] = [];
  for (let row = 1; row <= 3; row++) {
    forehead.forEach((v, col) => {
      const t = row / 3,
        shift = (4 - col) * 0.012 * t;
      positions.push([
        points[v].x * width + dy * rise[col] * t + dx * shift,
        points[v].y * height - dx * rise[col] * t + dy * shift,
      ]);
    });
  }
  return positions;
}

export function seeds(
  points: readonly Point[],
  width: number,
  height: number,
  span: number,
  shoulders?: number[],
) {
  const base = new Float32Array((total - nativeCount) * 2);
  let n = 0;
  for (const [a, b, c] of patches) {
    base[n++] = ((points[a].x + points[b].x + points[c].x) * width) / 3;
    base[n++] = ((points[a].y + points[b].y + points[c].y) * height) / 3;
  }
  for (const [x, y] of foreheadPositions(points, width, height)) {
    base[n++] = x;
    base[n++] = y;
  }
  const chin = points[152];
  const x = chin.x * width,
    y = chin.y * height;
  const lowerX = shoulders ? (shoulders[0] + shoulders[2]) * width * 0.5 : x;
  const lowerY = shoulders ? (shoulders[1] + shoulders[3]) * height * 0.5 : y + span * 0.85;
  for (let row = 0; row < neckSide; row++) {
    const t = (row + 1) / neckSide;
    for (let col = 0; col < neckSide; col++) {
      base[n++] = x + (lowerX - x) * t + (col / (neckSide - 1) - 0.5) * span * (0.67 + 0.26 * t);
      base[n++] = y + Math.max(0.35 * span, Math.min(span, lowerY - y)) * t;
    }
  }
  return base;
}

export function surfaceTracker() {
  let ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null;
  let last:
    | {
        plane: ImagePlane;
        base: Float32Array;
        xyc: number[];
        time: number;
        span: number;
        step: number;
      }
    | undefined;
  return (
    image: HTMLVideoElement | ImageBitmap,
    time: number,
    points?: readonly Point[],
    body?: readonly Point[],
  ): Surface | undefined => {
    if (points?.length !== nativeCount) {
      last = undefined;
      return;
    }
    const width = 'videoWidth' in image ? image.videoWidth : image.width;
    const height = 'videoHeight' in image ? image.videoHeight : image.height;
    if (!ctx || ctx.canvas.width !== width || ctx.canvas.height !== height) {
      last = undefined;
      const canvas =
        typeof OffscreenCanvas !== 'undefined'
          ? new OffscreenCanvas(width, height)
          : document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      ctx = canvas.getContext('2d', { willReadFrequently: true }) as typeof ctx;
      if (!ctx) return;
    }
    ctx.drawImage(image, 0, 0, width, height);
    const pixels = ctx.getImageData(0, 0, width, height).data;
    const gray = new Uint8Array(width * height);
    for (let i = 0, k = 0; i < gray.length; i++, k += 4)
      gray[i] = (pixels[k] + 2 * pixels[k + 1] + pixels[k + 2]) >> 2;
    const plane = { gray, width, height };
    const span = Math.max(
      1,
      Math.hypot((points[33].x - points[263].x) * width, (points[33].y - points[263].y) * height),
    );
    const shoulders = shouldersOf(body, points[152], width, height, span);
    const base = seeds(points, width, height, span, shoulders);
    const xyc: number[] = [];
    const step = last ? time - last.time : 0;
    // Indexed scans round their regular grid to milliseconds. Require two
    // matching intervals before accepting sparse frames across the live gap.
    const sparse = last && Math.abs(step - last.step) <= 1;
    if (last && (step <= 0 || (step > 160 && !sparse) || Math.abs(last.span - span) > 0.2 * span))
      last = undefined;
    // Avoid treating hair, clothing and a stationary background as neck motion.
    const chroma = (x: number, y: number) => {
      const i = 4 * (Math.round(x) + Math.round(y) * width);
      return [
        (pixels[i] - pixels[i + 1]) / (gray[i / 4] + 20),
        (pixels[i + 2] - pixels[i + 1]) / (gray[i / 4] + 20),
      ];
    };
    const cheeks = [50, 280].map((i) => chroma(points[i].x * width, points[i].y * height));
    for (let k = 0; k < base.length; k += 2) {
      let u = base[k],
        v = base[k + 1],
        confidence = 0;
      const neck = k >= (faceCount - nativeCount) * 2;
      const j = (k / 2) * 3;
      const valid = last && Math.hypot(u - last.base[k], v - last.base[k + 1]) < span * 0.32;
      if (
        last &&
        valid &&
        (k < patches.length * 2 ||
          cheeks.some(([r, b]) => {
            const [x, y] = chroma(u, v);
            return Math.hypot(r - x, b - y) < 0.17;
          }))
      ) {
        const x = last.xyc[j] * width,
          y = last.xyc[j + 1] * height;
        const priorX = u + x - last.base[k],
          priorY = v + y - last.base[k + 1];
        for (const scale of neck ? [4, 2] : [1, 3]) {
          const flow = patchFlow(last.plane, plane, x, y, priorX, priorY, scale);
          if (flow) {
            const tx = priorX + flow.dx,
              ty = priorY + flow.dy;
            const reverse = patchFlow(plane, last.plane, tx, ty, x, y, scale);
            const error = reverse ? Math.hypot(reverse.dx, reverse.dy) : Infinity;
            if (
              error < 0.7 &&
              Math.hypot(tx - u, ty - v) < Math.max(2, span * (neck ? 0.055 : 0.023))
            ) {
              confidence = Math.round(100 * flow.confidence * (1 - error / 0.7)) / 100;
              if (confidence >= 0.1) {
                u = tx;
                v = ty;
                break;
              } else confidence = 0;
            }
          }
        }
      }
      xyc.push(
        Math.round((u / width) * 1e6) / 1e6,
        Math.round((v / height) * 1e6) / 1e6,
        confidence,
      );
    }
    last = { plane, base, xyc, time, span, step };
    return { xyc, shoulders };
  };
}
