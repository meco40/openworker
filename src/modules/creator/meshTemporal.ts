import mesh from '../master/training/faceTopology.json';
import { nativeCount as count, type Point } from '../master/training/surface';

export const meshHoldMs = 100;
const maxGapMs = 180;

// Outer/inner eye corners and the bridge provide a mostly rigid support set.
// Eyelids, iris centres, jaw and lips must not drive the global pose filter.
const eyeCorners = [33, 133, 362, 263] as const;
const anchors = [...eyeCorners, 168, 6, 197, 195, 4] as const;
const pairs = [
  [0, 3],
  [1, 2],
  [0, 2],
  [1, 3],
  [0, 4],
  [3, 4],
  [0, 8],
  [3, 8],
  [1, 8],
  [2, 8],
  [4, 8],
] as const;
// A blink or lip contact may only occupy one presented frame. Recover
// fast changes on those contours without raising the cutoff for the cheeks.
const timely = new Set([
  33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246, 263, 249, 390, 373,
  374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466, 61, 146, 91, 181, 84, 17, 314, 405,
  321, 375, 291, 185, 40, 39, 37, 0, 267, 269, 270, 409, 78, 95, 88, 178, 87, 14, 317, 402, 318,
  324, 308, 191, 80, 81, 82, 13, 312, 311, 310, 415,
]);
const neighbors = Array.from({ length: count }, () => new Set<number>());
function connect(a: number, b: number) {
  neighbors[a].add(b);
  neighbors[b].add(a);
}
for (let i = 0; i < mesh.tri.length; i += 3) {
  const [a, b, c] = mesh.tri.slice(i, i + 3);
  connect(a, b);
  connect(b, c);
  connect(c, a);
}
// The face index does not include the two five-point iris fans.
for (const center of [468, 473]) {
  for (let i = center + 1; i < center + 5; i++) {
    connect(center, i);
    connect(i, center + 1 + ((i - center) % 4));
  }
}

type Basis = {
  x: number;
  y: number;
  z: number;
  scale: number;
  angle: number;
};

type Status = 'tracking' | 'holding' | 'lost' | 'invalid';
export type MeshTracking = {
  status: Status;
  points?: Point[];
  rejected: number;
};

function aspectOf(width: number, height: number) {
  return Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0
    ? width / height
    : 0;
}

function eyeBasis(points: readonly Point[], aspect: number): Basis {
  const a = points[33];
  const b = points[263];
  const dx = (b.x - a.x) * aspect;
  const dy = b.y - a.y;
  return {
    x: ((a.x + b.x) * aspect) / 2,
    y: (a.y + b.y) / 2,
    z: (((a.z ?? 0) + (b.z ?? 0)) * aspect) / 2,
    scale: Math.hypot(dx, dy),
    angle: Math.atan2(dy, dx),
  };
}

// MediaPipe FaceLandmarker provides a frame-level result, not calibrated
// per-landmark confidence; visibility=0 is valid. These are geometry guards.
function observed(points: readonly Point[] | undefined): points is readonly Point[] {
  if (points?.length !== count) return false;
  for (const p of points) {
    if (
      !p ||
      !Number.isFinite(p.x) ||
      !Number.isFinite(p.y) ||
      p.x < -1 ||
      p.x > 2 ||
      p.y < -1 ||
      p.y > 2 ||
      (p.z !== undefined && (!Number.isFinite(p.z) || Math.abs(p.z) > 2))
    )
      return false;
  }
  // A coherent fit beyond the decoded raster is not an observable face.
  // Allow one clipped eye, but require a visible corner in either eye.
  return eyeCorners.some((i) => {
    const { x, y } = points[i];
    return x >= 0 && x <= 1 && y >= 0 && y <= 1;
  });
}

function geometry(points: readonly Point[], aspect: number, height: number) {
  const basis = eyeBasis(points, aspect);
  const { x, y, angle, scale } = basis;
  if (scale * height < 12 || x < -0.15 * aspect || x > 1.15 * aspect || y < -0.15 || y > 1.15)
    return;
  const sin = Math.sin(angle),
    cos = Math.cos(angle);
  const down = (i: number) => ((points[i].y - y) * cos - (points[i].x * aspect - x) * sin) / scale;
  const across = (a: number, b: number) =>
    ((points[b].x - points[a].x) * aspect * cos + (points[b].y - points[a].y) * sin) / scale;
  const forehead = down(10);
  const chin = down(152);
  const inner = across(133, 362);
  const cheeks = across(234, 454);
  if (
    forehead > -0.06 ||
    forehead < -2.35 ||
    chin < 0.19 ||
    chin > 3.2 ||
    inner < 0.05 ||
    inner > 0.86 ||
    cheeks < 0.57 ||
    cheeks > 2.8
  )
    return;
  return basis;
}

export function validMesh(
  points: readonly Point[] | undefined,
  width: number,
  height: number,
): points is readonly Point[] {
  const aspect = aspectOf(width, height);
  return !!aspect && observed(points) && !!geometry(points, aspect, height);
}

type Match = { x: number; y: number; z: number; u: number; v: number; w?: number };
function motionBasis(
  previous: Float32Array,
  points: readonly Point[],
  aspect: number,
  eyeScale: number,
  minimum = 6,
) {
  const matches: Match[] = anchors.map((id) => {
    const { x, y, z } = points[id];
    return {
      x: previous[3 * id],
      y: previous[3 * id + 1],
      z: previous[3 * id + 2],
      u: x * aspect,
      v: y,
      w: z === undefined ? undefined : z * aspect,
    };
  });
  const tolerance = (eyeScale * 0.12) ** 2;
  let best: Match[] = [];
  let loss = Infinity;
  // A fixed small consensus set is deterministic and prevents a single eye
  // spike from translating or rotating the whole 478-vertex overlay.
  for (const [i, j] of pairs) {
    const p = matches[i],
      q = matches[j];
    const x = q.x - p.x,
      y = q.y - p.y,
      u = q.u - p.u,
      v = q.v - p.v;
    const d = x * x + y * y;
    if (d < 0.06) continue;
    const a = (x * u + y * v) / d,
      b = (x * v - y * u) / d;
    const tx = p.u - a * p.x + b * p.y,
      ty = p.v - b * p.x - a * p.y;
    const inliers: Match[] = [];
    let error = 0;
    for (const m of matches) {
      const r = (tx + a * m.x - b * m.y - m.u) ** 2 + (ty + b * m.x + a * m.y - m.v) ** 2;
      if (r <= tolerance) {
        inliers.push(m);
        error += r;
      }
    }
    if (inliers.length > best.length || (inliers.length === best.length && error < loss)) {
      best = inliers;
      loss = error;
    }
  }
  if (best.length < minimum) return;
  let mx = 0,
    my = 0,
    mu = 0,
    mv = 0;
  for (const m of best) {
    mx += m.x;
    my += m.y;
    mu += m.u;
    mv += m.v;
  }
  mx /= best.length;
  my /= best.length;
  mu /= best.length;
  mv /= best.length;
  let a = 0,
    b = 0,
    norm = 0;
  for (const m of best) {
    const x = m.x - mx,
      y = m.y - my,
      u = m.u - mu,
      v = m.v - mv;
    a += x * u + y * v;
    b += x * v - y * u;
    norm += x * x + y * y;
  }
  a /= norm;
  b /= norm;
  const scale = Math.hypot(a, b);
  // The fit lives in the previous local coordinate system. Perspective
  // can shrink the current interocular distance without shrinking this fit.
  if (!Number.isFinite(scale) || scale <= 0) return;
  const depths = best
    .flatMap((m) => (m.w === undefined ? [] : [m.w - scale * m.z]))
    .sort((a, b) => a - b);
  return {
    x: mu - a * mx + b * my,
    y: mv - b * mx - a * my,
    z: depths[depths.length >> 1] ?? 0,
    scale,
    angle: Math.atan2(b, a),
  };
}

function localize(input: readonly Point[], aspect: number, basis: Basis) {
  const local = new Float32Array(count * 3);
  const a = Math.cos(basis.angle) / basis.scale;
  const b = Math.sin(basis.angle) / basis.scale;
  for (let i = 0; i < count; i++) {
    const p = input[i],
      x = p.x * aspect - basis.x,
      y = p.y - basis.y;
    local[3 * i] = a * x + b * y;
    local[3 * i + 1] = -b * x + a * y;
    local[3 * i + 2] = p.z === undefined ? 0 : (p.z * aspect - basis.z) / basis.scale;
  }
  return local;
}

function world(input: readonly Point[], aspect: number, basis: Basis, local: Float32Array) {
  const a = Math.cos(basis.angle) * basis.scale;
  const b = Math.sin(basis.angle) * basis.scale;
  return input.map((p, i) => ({
    ...p,
    x: (basis.x + a * local[3 * i] - b * local[3 * i + 1]) / aspect,
    y: basis.y + b * local[3 * i] + a * local[3 * i + 1],
    ...(p.z === undefined ? {} : { z: (basis.z + basis.scale * local[3 * i + 2]) / aspect }),
  }));
}

const angleDelta = (a: number, b: number) => {
  const d = a - b;
  return Math.atan2(Math.sin(d), Math.cos(d));
};

function smooth01(value: number) {
  const x = Math.max(0, Math.min(1, value));
  return x * x * (3 - 2 * x);
}

function blend(step: number, dt: number, support = 0, facialContact = false) {
  // Ignore tiny detector noise when raising the cutoff. The same motion in
  // face-relative units gets similar treatment on a 16 ms or 80 ms sample.
  const speed = Math.max(0, step - 0.008) / dt;
  const onset = facialContact ? 58 * smooth01((speed - 1.45) / 1.5) : 0;
  const fast = support * smooth01((speed - 0.8) / 1.7);
  return -Math.expm1(-(9 + 61 * smooth01(speed / 1.35) + Math.max(fast, onset)) * dt);
}

const mix = (a: number, b: number, weight: number) => a + weight * (b - a);
const square = (x: number, y: number, z: number) => x * x + y * y + 0.4 * z * z;

function agreement(changes: Float32Array, index: number, tolerance: number) {
  const j = 3 * index;
  let support = 0;
  for (const n of neighbors[index]) {
    const k = 3 * n;
    if (
      square(
        changes[j] - changes[k],
        changes[j + 1] - changes[k + 1],
        changes[j + 2] - changes[k + 2],
      ) < tolerance &&
      ++support >= 2
    )
      return true;
  }
  return false;
}

function stabilize(raw: Float32Array, old: Float32Array, filtered: Float32Array, dt: number) {
  const changes = raw.map((v, i) => v - old[i]);
  const limit = 0.18 + Math.min(0.13, 1.5 * dt);
  const next = new Float32Array(raw.length);
  let rejected = 0;
  for (let i = 0; i < count; i++) {
    const j = 3 * i;
    const dx = changes[j],
      dy = changes[j + 1],
      dz = changes[j + 2];
    let size = square(dx, dy, dz);
    if (size > limit * limit && !agreement(changes, i, Math.max(0.12 ** 2, 0.31 * size))) {
      // Isolated outliers must not feed velocity or the next correspondence.
      rejected++;
      size = 0;
      raw[j] = old[j];
      raw[j + 1] = old[j + 1];
      raw[j + 2] = old[j + 2];
    }
    const coherent =
      size > (0.008 + 0.8 * dt) ** 2 && agreement(changes, i, Math.max(0.014 ** 2, 0.24 * size));

    const error = square(
      raw[j] - filtered[j],
      raw[j + 1] - filtered[j + 1],
      raw[j + 2] - filtered[j + 2],
    );
    const alpha = blend(
      Math.sqrt(Math.max(size, 0.45 * error)),
      dt,
      coherent ? 94 : 0,
      timely.has(i),
    );
    next[j] = mix(filtered[j], raw[j], alpha);
    next[j + 1] = mix(filtered[j + 1], raw[j + 1], alpha);
    next[j + 2] = mix(filtered[j + 2], raw[j + 2], alpha);
  }
  return { next, rejected };
}

type State = {
  time: number;
  rawBasis: Basis;
  eyeScale: number;
  basis: Basis;
  raw: Float32Array;
  local: Float32Array;
  points: Point[];
};
const unavailable = (status: Status): MeshTracking => ({ status, rejected: 0 });

export function createMeshTemporal() {
  let state: State | undefined;
  let lastTime = -Infinity;
  let w = 0,
    h = 0;
  let interrupted = false;
  function reset() {
    state = undefined;
    lastTime = -Infinity;
    w = h = 0;
    interrupted = false;
  }
  function miss(time: number, status: 'invalid' | 'lost'): MeshTracking {
    interrupted = true;
    if (state && time - state.time <= meshHoldMs)
      return { status: 'holding', points: state.points, rejected: 0 };
    state = undefined;
    return unavailable(status);
  }

  return {
    reset,
    update(
      time: number,
      points: readonly Point[] | undefined,
      width: number,
      height: number,
    ): MeshTracking {
      if (!Number.isFinite(time) || time < 0 || !aspectOf(width, height)) {
        reset();
        return unavailable('invalid');
      }
      if (time <= lastTime || time - lastTime > maxGapMs || w !== width || h !== height) reset();
      lastTime = time;
      w = width;
      h = height;
      if (!points?.length) return miss(time, 'lost');
      if (!observed(points)) return miss(time, 'invalid');
      const aspect = width / height;
      const eyes = geometry(points, aspect, height);
      function acquire(input: readonly Point[], seed: Basis) {
        const raw = localize(input, aspect, seed);
        // Snapshot: callers may reuse detector storage on the next inference.
        const first = input.map((p) => ({ ...p }));
        state = {
          time,
          rawBasis: seed,
          eyeScale: seed.scale,
          basis: seed,
          raw,
          local: raw,
          points: first,
        };
        interrupted = false;
        return { status: 'tracking', points: first, rejected: 0 } satisfies MeshTracking;
      }
      if (!state || interrupted) return eyes ? acquire(points, eyes) : miss(time, 'invalid');
      const last = state;
      // Recover a small local occlusion only against a recent healthy mesh
      // with stronger support than a routine update. Never seed from this.
      const rawBasis = motionBasis(
        last.raw,
        points,
        aspect,
        eyes?.scale ?? last.eyeScale,
        eyes ? 6 : 7,
      );
      if (!rawBasis) return miss(time, 'invalid');
      const dt = (time - last.time) / 1000;
      const { x, y, z, scale, angle } = rawBasis;
      const former = last.rawBasis;
      const distance = Math.hypot(x - former.x, y - former.y) / former.scale;
      const turn = Math.abs(angleDelta(angle, former.angle));
      const zoom = Math.abs(Math.log(scale / former.scale));
      // Large coherent jumps get a fresh, unsmoothed anchor. Explicit
      // source/seek/cut resets are still the caller's responsibility.
      if (distance > Math.max(0.6, 5 * dt) || turn > 0.55 || zoom > 0.35)
        return eyes ? acquire(points, eyes) : miss(time, 'invalid');
      const old = last.basis;
      const lag = Math.max(
        Math.hypot(x - old.x, y - old.y) / former.scale,
        0.85 * Math.abs(angleDelta(angle, old.angle)),
        Math.abs(Math.log(scale / old.scale)),
      );
      // Coherent stable anchors may follow the current observation faster,
      // but never move beyond it. Low-motion filtering is unchanged.
      const anchorRate = blend(Math.max(distance, 0.85 * turn, zoom, 0.58 * lag), dt, 105);
      const basis = {
        x: mix(old.x, x, anchorRate),
        y: mix(old.y, y, anchorRate),
        z: mix(old.z, z, anchorRate),
        scale: mix(old.scale, scale, anchorRate),
        angle: old.angle + anchorRate * angleDelta(angle, old.angle),
      };
      const raw = localize(points, aspect, rawBasis);
      const { next, rejected } = stabilize(raw, last.raw, last.local, dt);
      if (rejected > count * 0.2) return miss(time, 'invalid');
      let eyeScale = eyes?.scale;
      if (!eyeScale) {
        if (!rejected || rejected > 12) return miss(time, 'invalid');
        const repaired = world(points, aspect, rawBasis, raw);
        if (!observed(repaired)) return miss(time, 'invalid');
        eyeScale = geometry(repaired, aspect, height)?.scale;
        if (!eyeScale) return miss(time, 'invalid');
      }
      const stabilized = world(points, aspect, basis, next);
      state = { time, rawBasis, eyeScale, basis, raw, local: next, points: stabilized };
      return { status: 'tracking', points: stabilized, rejected };
    },
  };
}
