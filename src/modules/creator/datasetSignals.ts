import type { Point } from '../master/training/surface';
import type { SourceTime } from './sourceTiming';

type CameraInput = { face: readonly Point[]; faceCount?: number; yaw?: number };
type Scope = 'face' | 'frame';
export type SourcePixels = {
  scope: Scope;
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
};
export type PortraitFrame = CameraInput & {
  time: SourceTime;
  width: number;
  height: number;
  sceneReset?: boolean;
  pixels?: SourcePixels;
};

const critical = [33, 263, 13, 14, 61, 291] as const;
const contour = [10, 152, 234, 454, 33, 263, 61, 291] as const;
const clamp = (v: number) => Math.min(1, Math.max(0, v));
const inView = (point: Point) => point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1;
const usable = (point: Point | undefined): point is Point =>
  !!point && Number.isFinite(point.x) && Number.isFinite(point.y);
const raster = (width: number, height: number) =>
  Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0;

export function faceRegion({ face, faceCount }: CameraInput) {
  if (
    (faceCount !== undefined && faceCount !== 1) ||
    face.length < 468 ||
    !contour.every((i) => usable(face[i]))
  )
    return;
  const x = contour.map((i) => face[i].x);
  const y = contour.map((i) => face[i].y);
  const l = Math.min(...x),
    r = Math.max(...x),
    t = Math.min(...y),
    b = Math.max(...y);
  // Crop the central face, not the background surrounding the head.
  const padX = (r - l) * 0.1;
  const padY = (b - t) * 0.1;
  const left = clamp(l + padX),
    right = clamp(r - padX);
  const top = clamp(t + padY),
    bottom = clamp(b - padY);
  if (right <= left || bottom <= top) return;
  return { left, right, top, bottom };
}

export function paintEvidence({ scope, width: w, height: h, rgba }: SourcePixels) {
  if (!raster(w, h) || w * h > 1024 * 1024 || rgba.length !== 4 * w * h) return;
  const luma = new Uint8Array(w * h);
  const hist = new Uint32Array(256);
  let dark = 0,
    bright = 0;
  for (let i = 0, p = 0; i < rgba.length; i += 4, p++) {
    // Rec. 709 luma on decoded 8-bit RGB codes; not scene exposure in stops.
    const value = Math.round(rgba[i] * 0.2126 + rgba[i + 1] * 0.7152 + rgba[i + 2] * 0.0722);
    luma[p] = value;
    hist[value]++;
    if (value <= 8) dark++;
    if (value >= 247) bright++;
  }
  const percentile = (q: number) => {
    const index = Math.floor(q * (luma.length - 1));
    let seen = 0;
    for (let i = 0; i < hist.length; i++) {
      seen += hist[i];
      if (seen > index) return i;
    }
    return 255;
  };
  let fine = 0,
    coarse = 0,
    samples = 0;
  for (let y = 3; y < h - 3; y++)
    for (let x = 3; x < w - 3; x++) {
      const i = y * w + x;
      fine += (luma[i + 1] - luma[i - 1]) ** 2 + (luma[i + w] - luma[i - w]) ** 2;
      coarse += (luma[i + 3] - luma[i - 3]) ** 2 + (luma[i + 3 * w] - luma[i - 3 * w]) ** 2;
      samples++;
    }
  const texture = samples ? Math.sqrt(coarse / (2 * samples)) : undefined;
  // Only like-sized face crops and enough contrast give a useful detail
  // comparison. Sensor noise and compression can also raise this ratio.
  const relativeDetail =
    scope === 'face' && w >= 32 && h >= 32 && texture !== undefined && texture >= 4
      ? Math.sqrt(fine / coarse)
      : undefined;
  return {
    scope,
    width: w,
    height: h,
    luma: {
      p05: percentile(0.05),
      median: percentile(0.5),
      p95: percentile(0.95),
      nearBlack: dark / luma.length,
      nearWhite: bright / luma.length,
    },
    texture,
    relativeDetail,
  };
}

export function sampleSourceFrame(input: PortraitFrame) {
  const { face, faceCount, time, yaw, width, height, sceneReset = false, pixels } = input;
  const area = faceRegion(input);
  const faceState =
    (faceCount ?? 0) > 1
      ? ('ambiguous' as const)
      : !area
        ? ('not-observed' as const)
        : critical.some((i) => !usable(face[i]) || !inView(face[i]))
          ? ('critical-crop' as const)
          : ('observed' as const);
  const view =
    (faceState === 'critical-crop' || faceState === 'observed') &&
    yaw !== undefined &&
    Number.isFinite(yaw)
      ? yaw < -18
        ? ('left' as const)
        : yaw > 18
          ? ('right' as const)
          : ('center' as const)
      : undefined;
  const mouth =
    raster(width, height) && faceState === 'observed'
      ? Math.hypot((face[61].x - face[291].x) * width, (face[61].y - face[291].y) * height)
      : undefined;
  return {
    time,
    face: faceState,
    view,
    mouthWidthPx: mouth,
    sceneReset,
    photometry: pixels && paintEvidence(pixels),
  };
}

export type SourceFrameSignals = ReturnType<typeof sampleSourceFrame>;

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const n = values.length >> 1;
  return !values.length
    ? undefined
    : values.length % 2
      ? values[n]
      : (values[n - 1] + values[n]) / 2;
}

export function summarizeSourceSamples(samples: readonly SourceFrameSignals[]) {
  let observed = 0,
    planned = 0,
    same = 0,
    ambiguous = 0,
    crop = 0,
    missing = 0,
    resets = 0;
  const view = { left: 0, center: 0, right: 0 };
  const last = new Map<SourceTime['basis'], number>();
  const widths: number[] = [];
  const faceLight: number[] = [];
  const detail: number[] = [];
  let shadow = 0,
    highlight = 0;
  for (const sample of samples) {
    const { basis, seconds } = sample.time;
    if (basis === 'requested') planned++;
    else {
      observed++;
      if (last.get(basis) === seconds) same++;
      last.set(basis, seconds);
    }
    if (sample.face === 'ambiguous') ambiguous++;
    if (sample.face === 'critical-crop') crop++;
    if (sample.face === 'not-observed') missing++;
    if (sample.sceneReset) resets++;
    if (sample.view) view[sample.view]++;
    if (sample.mouthWidthPx !== undefined) widths.push(sample.mouthWidthPx);
    const p = sample.photometry;
    if (p?.scope === 'face') {
      faceLight.push(p.luma.median);
      if (p.luma.nearBlack >= 0.15) shadow++;
      if (p.luma.nearWhite >= 0.15) highlight++;
      if (p.relativeDetail !== undefined) detail.push(p.relativeDetail);
    }
  }
  return {
    samples: samples.length,
    timing: { observed, requested: planned, duplicateTimestamps: same },
    coverage: {
      ...view,
      ambiguous,
      criticalCrop: crop,
      faceNotObserved: missing,
      sceneResets: resets,
      medianMouthWidthPx: median(widths),
    },
    faceLuma: {
      samples: faceLight.length,
      median: median(faceLight),
      shadowedSamples: shadow,
      highlightedSamples: highlight,
    },
    detail: { samples: detail.length, median: median(detail) },
  };
}
export type SourceSignals = ReturnType<typeof summarizeSourceSamples>;
