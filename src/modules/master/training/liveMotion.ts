import type { FaceDetail } from './pairedCapture';

import type { Point } from './surface';
import { deformation, localFace } from './surfaceMotion';
export type LivePose = {
  surface: Float32Array;
  time: number;
  angles: number[];
  lips: number[];
  gaze: number[];
  expression: number[];
  lids: number[];
  asymmetry: number[];
  offset: number[];
  mouth: number[];
};

const limit = (x: number, max = 1) => Math.max(-max, Math.min(max, x));
const unit = (x: number) => Math.max(0, limit(x));
const angles = (m: number[]) => [
  Math.atan2(m[8], m[10]),
  -Math.atan2(m[9], Math.hypot(m[8], m[10])),
  Math.atan2(m[1], m[0]),
];

// Coordinates are unmirrored, like the video. Anatomical right is on screen left.
export type Calibration = {
  neutral: Record<string, number>;
  aperture: number[];
  origin: number[];
  center: number[];
  restWidth: number;
  rest?: number[];
};
function measurements(points: readonly Point[], aspect: number) {
  const distance = (a: number, b: number) =>
    Math.hypot((points[a].x - points[b].x) * aspect, points[a].y - points[b].y);
  const span = Math.max(0.001, distance(33, 263));
  return {
    span,
    gap: distance(13, 14) / span,
    width: distance(61, 291) / span,
    eyes: [
      distance(159, 145) / Math.max(0.001, distance(33, 133)),
      distance(386, 374) / Math.max(0.001, distance(362, 263)),
    ],
  };
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  return (values[(values.length - 1) >> 1] + values[values.length >> 1]) / 2;
}

// An indexed clip may start mid-word. Select rest samples from the entire
// continuous track, then replay every frame, including the calibration samples.
export function scanCalibration(
  samples: readonly { face: readonly Point[]; detail: FaceDetail }[],
  aspect: number,
): Calibration {
  const candidates = samples.flatMap(({ face, detail: { scores, matrix } }) => {
    const { gap, eyes, width } = measurements(face, aspect);
    const rotation = angles(matrix);
    const blink = Math.max(scores.eyeBlinkLeft ?? 0, scores.eyeBlinkRight ?? 0);
    const jaw = scores.jawOpen ?? 0;
    const mouth = Math.max(
      scores.mouthPucker ?? 0,
      scores.mouthFunnel ?? 0,
      scores.mouthSmileLeft ?? 0,
      scores.mouthSmileRight ?? 0,
    );
    if (
      matrix.length !== 16 ||
      !matrix.every(Number.isFinite) ||
      !Object.values(scores).every(Number.isFinite) ||
      !face.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z ?? 0))
    )
      return [];
    const neutral =
      blink <= 0.4 &&
      jaw <= 0.18 &&
      mouth <= 0.25 &&
      gap <= 0.04 &&
      Math.min(...eyes) > 0.05 &&
      width > 0 &&
      Math.abs(rotation[0]) < 0.6 &&
      [33, 263, 13, 14, 61, 291].every((i) => {
        const { x, y } = face[i];
        return x > 0 && x < 1 && y > 0 && y < 1;
      });
    return [
      {
        face,
        scores,
        matrix,
        eyes,
        width,
        rotation,
        neutral,
        activity: jaw + blink + mouth + gap * 5,
      },
    ];
  });
  candidates.sort((a, b) => a.activity - b.activity);
  const neutral = candidates.filter((s) => s.neutral).slice(0, 12);
  // With no visible rest, estimate only geometry and keep absolute expressions.
  const calibrated = neutral.length > 0 && samples.length > 1;
  const quiet = calibrated ? neutral : candidates.slice(0, 12);
  const rest = quiet.map((s) => localFace(s.face, s.matrix, aspect));
  const keys = new Set(calibrated ? quiet.flatMap((s) => Object.keys(s.scores)) : []);
  return {
    neutral: Object.fromEntries(
      [...keys].map((key) => [key, median(quiet.map((s) => s.scores[key] ?? 0))]),
    ),
    aperture: calibrated ? [0, 1].map((i) => median(quiet.map((s) => s.eyes[i]))) : [0.3, 0.3],
    origin: calibrated ? [0, 1, 2].map((i) => median(quiet.map((s) => s.rotation[i]))) : [0, 0, 0],
    center: quiet.length
      ? [12, 13, 14].map((i) => median(quiet.map((s) => s.matrix[i])))
      : [0, 0, 0],
    restWidth: calibrated ? median(quiet.map((s) => s.width)) : 0.58,
    rest: rest.length ? Array.from(rest[0], (_, i) => median(rest.map((s) => s[i]))) : undefined,
  };
}

export function liveMotion(
  calibrated?: (value: Calibration) => void,
  baseline?: Calibration,
  mode: 'live' | 'raw' = 'live',
) {
  const neutral: Record<string, number> = {};
  const aperture = [0, 0];
  const center = [0, 0, 0];
  let restWidth = 0;
  let origin = [0, 0, 0];
  let count = 0;
  let rest = baseline?.rest;
  if (baseline) {
    Object.assign(neutral, baseline.neutral);
    aperture.splice(0, 2, ...baseline.aperture);
    center.splice(0, 3, ...baseline.center);
    origin = baseline.origin;
    restWidth = baseline.restWidth;
    count = 12;
  }
  let previous: LivePose | undefined;
  return (
    time: number,
    detail: FaceDetail,
    points: readonly Point[],
    aspect: number,
  ): LivePose | undefined => {
    const { scores, matrix } = detail;
    const rotation = angles(matrix);
    const { eyes, span, width, gap } = measurements(points, aspect);
    const face = localFace(points, matrix, aspect);
    if (count < 12) {
      if (scores.eyeBlinkRight > 0.4 || scores.eyeBlinkLeft > 0.4 || scores.jawOpen > 0.18) return;
      count++;
      rest ??= Array.from({ length: face.length }, () => 0);
      for (let i = 0; i < face.length; i++) rest[i] += face[i] / 12;
      restWidth += width / 12;
      center.forEach((v, i) => {
        center[i] = v + matrix[12 + i] / 12;
      });
      eyes.forEach((value, i) => {
        aperture[i] += value / 12;
      });
      for (const [key, value] of Object.entries(scores))
        neutral[key] = (neutral[key] ?? 0) + value / 12;
      origin = origin.map((v, i) => v + rotation[i] / 12);
      if (count < 12) return;
      calibrated?.({ neutral, aperture, origin, center, restWidth, rest });
    }
    rest ??= Array.from(face);
    // Don't bake a glance at the controls or a smile during startup into the face.
    const delta = (key: string) => {
      const base = neutral[key] ?? 0;
      const bias = key.startsWith('eyeLook')
        ? Math.min(0.09, base) * 0.45
        : key.startsWith('mouthSmile')
          ? Math.min(0.045, base)
          : base;
      return (scores[key] ?? 0) - bias;
    };
    const mean = (key: string) => (delta(key + 'Left') + delta(key + 'Right')) * 0.5;
    const side = (name: string, direction: number) => {
      const d = (key: string) => delta(key + name);
      const i = direction === 1 ? 0 : 1;
      // Short blinks can peak between two smoothed blendshape samples.
      const ratio = eyes[i] / Math.max(0.05, aperture[i]);
      const closure = aperture[i] > 0.05 ? unit((0.9 - ratio) * 1.23) : 0;
      const blink = Math.max(closure, unit((d('eyeBlink') - 0.07) * 1.22));
      return {
        blink,
        x: direction * (d('eyeLookIn') - d('eyeLookOut')),
        y: d('eyeLookDown') - d('eyeLookUp'),
        brow: limit(21 * d('browOuterUp') + 13 * delta('browInnerUp') - 15 * d('browDown'), 14),
        cheek: limit(9 * d('cheekSquint') + 5 * d('mouthSmile') + 4 * d('eyeSquint'), 8),
        smile: unit(d('mouthSmile') * 1.1),
      };
    };
    const r = side('Right', 1),
      l = side('Left', -1);
    // Keep conjugate gaze when one eye is partially occluded. Preserve
    // unilateral closure only when the two apertures clearly disagree.
    const blinkMean = (r.blink + l.blink) * 0.5;
    const difference = Math.abs(r.blink - l.blink);
    const unilateral = unit((difference - 0.16) / 0.38);
    const lids = [r, l].map((side) => blinkMean + (side.blink - blinkMean) * unilateral);
    const rightWeight = (1.05 - r.blink) / (2.1 - r.blink - l.blink);
    const lookX = 8.6 * Math.tanh((r.x * rightWeight + l.x * (1 - rightWeight)) * 1.65);
    // Closed lips override jawOpen even when the subject is smiling.
    const seal = unit((gap - 0.009) * 55);
    const jaw = unit(delta('jawOpen') * 1.8);
    const open = seal * unit(gap * 4.6 + 0.38 * jaw - 0.18 * unit(delta('mouthClose')));
    const round = unit(
      1.35 * delta('mouthPucker') +
        delta('mouthFunnel') +
        Math.max(0, restWidth - width - 0.035) * 2.5,
    );
    // The corner-to-seam distance is independent of head roll. It captures
    // closed smiles that have a moderate smile score but a pronounced arc.
    const dx = (points[291].x - points[61].x) * aspect;
    const dy = points[291].y - points[61].y;
    const cx = (points[13].x + points[14].x - points[61].x - points[291].x) * aspect * 0.5;
    const cy = (points[13].y + points[14].y - points[61].y - points[291].y) * 0.5;
    const curvature = (cy * dx - cx * dy) / Math.max(0.00001, dx * dx + dy * dy);
    const arc = unit((curvature - 0.032 - gap * 0.22) * 7.5);
    const score = (r.smile + l.smile) * 0.5;
    const smile = score + (1 - score) * arc * unit(score * 3.2);
    const lookY = 4.7 * Math.tanh((r.y * rightWeight + l.y * (1 - rightWeight) - smile * 0.19) * 2);
    const upper = unit(mean('mouthUpperUp') * 1.25) * seal;
    const spread = unit(mean('mouthStretch') * 2 + smile * 0.7);
    const teeth = seal * unit(upper + spread * 0.65 + smile * 0.4 + open * 0.28) * (1 - round);
    const dt = previous ? Math.max(0, (time - previous.time) / 1000) : 1;
    const smooth = (
      key: Exclude<keyof LivePose, 'time' | 'surface'>,
      values: number[],
      speed: number,
    ) =>
      previous ? values.map((v, i) => v + (previous![key][i] - v) * Math.exp(-speed * dt)) : values;
    const pose: LivePose = {
      surface: deformation(face, rest, points, aspect, span, detail.surface, previous?.surface, dt),
      time,
      offset: smooth(
        'offset',
        [
          limit((matrix[12] - center[0]) * 8, 34),
          limit((matrix[13] - center[1]) * 7, 30),
          limit((matrix[14] - center[2]) * 0.009, 0.065),
        ],
        14,
      ),
      mouth: smooth(
        'mouth',
        [
          limit((width - restWidth) * 42 + smile * 3, 13),
          unit(mean('mouthPress') * 1.6 + delta('mouthRollLower') * 0.6),
          unit(mean('mouthFrown') * 4),
          limit((delta('mouthLeft') - delta('mouthRight')) * 28, 6),
        ],
        25,
      ),
      angles: smooth(
        'angles',
        rotation.map((v, i) => {
          const max = [0.225, 0.17, 0.22][i];
          return max * Math.tanh(((v - origin[i]) * 0.82) / max);
        }),
        24,
      ),
      lips: smooth('lips', [open, round, teeth, smile, spread, upper], seal === 0 ? 75 : 32),
      lids: smooth('lids', lids, 75),
      gaze: smooth(
        'gaze',
        lids.flatMap((lid) => [lookX * (1 - lid ** 4), lookY * (1 - lid ** 4)]),
        39,
      ),
      expression: smooth(
        'expression',
        [
          r.brow,
          l.brow,
          limit(
            24 * mean('eyeWide') - 9 * mean('eyeSquint') + Math.max(0, 1.5 - lookY) * 0.45 - 0.7,
            6,
          ),
          (r.cheek + l.cheek) * 0.5,
        ],
        21,
      ),
      asymmetry: smooth('asymmetry', [(l.cheek - r.cheek) * 0.5, (l.smile - r.smile) * 4], 23),
    };
    if (mode === 'live') previous = pose;
    return pose;
  };
}
