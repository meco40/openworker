"""Head yaw for the Master preview: calibrated sweep map, bounded follower, turn schedules.

Pure numpy. The GPU worker maps the yaw onto the calibrated turn with YawMap and
drives it with YawFollower, so the head moves like a person's, never by a jump.
"""

import numpy as np
from scipy.interpolate import PchipInterpolator

RATE = 24.0  # preview frames per second
FRAME = 1000  # PCM16 samples per frame at 24 kHz
LOOP = 96  # frames in one resting loop
SWEEP = 216  # last frame of the left/right part of turns.mp4, before the up/down tilt
VMAX = 80.0  # deg/s, peak head speed
AMAX = 1000.0  # deg/s^2, peak head acceleration
OMEGA = 3.5  # 1/s, critically damped: a 45 deg error settles in about one second
MAX_TURN = 45.0  # deg, the wanted range on each side
MARGIN = 0.9  # keep schedules inside the calibrated reach, not on its edge
CENTRE = 3.0  # deg, how close the centre sample must pass to zero yaw
CHAIN = 2.6  # deg, outward step of the calibration chain; a yaw must be reached within one step
EXTEND_LIMIT = 16.5  # deg, most a calibrated edge is extended by the rigid turn (opt-in, reach(extend=True))
# 16.3 deg reaches 45 on StudioKopf45-candidate (weak edge 28.725); the same value is valid for any model because reach() caps it at MAX_TURN.
NECK = 0.035  # m, height of the neck taper above the lowest head vertex (the turn fades out there)
BLEND = 4.0  # deg, past a calibrated edge the extra turn reaches the requested slope within this range
SATURATE = 2.0  # index units, past a calibrated edge the pose index settles smoothly (C1) by at most this much


def smoothstep(x):
    u = np.clip(x, 0.0, 1.0)
    return u * u * (3 - 2 * u)


def _profile(n, start, ramp, hold, amp):
    """Out and back to amp: ramp at start, hold, ramp home. Zero speed at both ends."""
    t = np.arange(n, dtype=np.float64)
    up = smoothstep((t - start) / ramp)
    down = smoothstep((t - start - ramp - hold) / ramp)
    return amp * (up - down)


def _chain(angle, c, end, step=CHAIN):
    """Greedy chain in capture order from the centre c out to the extreme end, outward by step degrees."""
    sign = 1.0 if angle[end] > 0 else -1.0
    walk = range(c + 1, end) if end > c else range(c - 1, end, -1)
    ids = [c]
    for i in walk:
        if sign * (angle[i] - angle[ids[-1]]) >= step:
            ids.append(i)
    if sign * (angle[end] - angle[ids[-1]]) > 0:
        ids.append(end)
    return ids


class YawMap:
    """Turn yaw in degrees to the fractional pose index. Zero is the centre sample c, the frontal rest.

    Both sides are one capture-order chain through c, so neighbouring yaws map to neighbouring
    samples. Two chains that both started at frame 0 put yaw -1 deg on a strong-side pose.
    """

    def __init__(self, yaw, samples):
        yaw = np.asarray(yaw, np.float64)
        frames = np.asarray(samples, np.float64)
        if (
            yaw.ndim != 1
            or yaw.shape != frames.shape
            or len(yaw) < 3
            or not np.isfinite(yaw).all()
            or frames[0] != 0
            or np.any(np.diff(frames) <= 0)
        ):
            raise ValueError("Invalid turn yaw calibration")
        part = frames <= SWEEP
        sweep, frame = yaw[part], frames[part]
        strong, weak = int(np.argmax(sweep)), int(np.argmin(sweep))
        if not sweep[strong] > 0 > sweep[weak]:
            raise ValueError("Turn calibration has no outward sweep")
        # Centre: between the two extremes, the sample whose yaw is closest to zero.
        lo, hi = sorted((strong, weak))
        c = lo + int(np.argmin(np.abs(sweep[lo : hi + 1])))
        if abs(sweep[c]) > CENTRE:
            raise ValueError("Turn calibration has no centre crossing")
        angle = sweep - sweep[c]
        left, right = _chain(angle, c, weak), _chain(angle, c, strong)
        if len(left) < 2 or len(right) < 2:
            raise ValueError("Turn calibration has no outward sweep")
        xs = np.r_[angle[left][::-1], angle[right][1:]]
        fs = np.r_[frame[left][::-1], frame[right][1:]]
        self.span = (float(xs[0]), float(xs[-1]))
        self.grid = np.r_[np.linspace(xs[0], 0.0, 513), np.linspace(0.0, xs[-1], 513)[1:]]
        self.frames = PchipInterpolator(xs, fs)(self.grid)
        self.table = np.interp(self.frames, frames, np.arange(len(frames)))
        # Guard: the sample a yaw maps to must show that yaw (within one chain step), and the index must
        # move one way only. Flat extremes may need many samples per degree, so no per-step limit.
        reached = np.interp(self.table, np.arange(len(frames)), yaw - yaw[c])
        step = np.diff(self.table)
        if np.abs(reached - self.grid).max() > CHAIN or not (
            np.all(step >= -1e-9) or np.all(step <= 1e-9)
        ):
            raise ValueError("Turn calibration yaw map misses the yaw it is asked for")
        # Rendered yaw per requested degree just inside each edge; the extra turn starts from it.
        near = self.grid - self.grid[0] >= 1.0
        k = int(np.argmax(near))
        far = self.grid[-1] - self.grid >= 1.0
        j = int(np.flatnonzero(far)[-1])
        self.slopes = (
            float((reached[k] - reached[0]) / (self.grid[k] - self.grid[0])),
            float((reached[-1] - reached[j]) / (self.grid[-1] - self.grid[j])),
        )
        # Rendered yaw per sample (centre-relative) and the index rate per degree just outside each edge.
        self.rendered = yaw - yaw[c]
        self.rate = (
            float(-(self.table[1] - self.table[0]) / (self.grid[1] - self.grid[0])),
            float((self.table[-1] - self.table[-2]) / (self.grid[-1] - self.grid[-2])),
        )

    def frame(self, yaw):
        return np.interp(np.clip(yaw, *self.span), self.grid, self.frames)

    def index(self, yaw):
        """Fractional pose index for a yaw. Inside the sweep it is the calibrated map.

        Past an edge it settles with the same slope (C1) and saturates SATURATE index units further out,
        instead of holding at the edge: a hard hold made the calibrated pose jump by a few samples in one frame.
        """
        yaw = np.asarray(yaw, np.float64)
        lo, hi = self.span
        inside = np.interp(np.clip(yaw, lo, hi), self.grid, self.table)
        below = _settle(lo - yaw, self.table[0], self.rate[0])
        above = _settle(yaw - hi, self.table[-1], self.rate[1])
        out = np.where(yaw < lo, below, np.where(yaw > hi, above, inside))
        return float(out) if out.ndim == 0 else out

    def extra(self, yaw):
        """Rigid turn in degrees beyond the calibrated sweep, signed; zero inside it.

        The rendered yaw past an edge is the calibrated edge yaw plus past_edge(), whose slope starts at the
        calibrated slope (C1). The settling pose already covers part of that, so the extra turn is the rest:
        target minus the calibrated yaw at the index actually used.
        """
        lo, hi = self.span
        if yaw < lo:
            target = self._rendered(self.table[0]) - past_edge(lo - yaw, self.slopes[0])
            return target - self._rendered(self.index(yaw))
        if yaw > hi:
            target = self._rendered(self.table[-1]) + past_edge(yaw - hi, self.slopes[1])
            return target - self._rendered(self.index(yaw))
        return 0.0

    def _rendered(self, index):
        return float(np.interp(index, np.arange(len(self.rendered)), self.rendered))


def _settle(u, edge, rate):
    """Index u degrees past an edge: slope rate at the edge (either sign), saturating at SATURATE index units."""
    return edge + np.sign(rate) * SATURATE * (1.0 - np.exp(-abs(rate) * np.maximum(u, 0.0) / SATURATE))


def unturn(turn):
    """Inverse of a rigid [R | t] from head_turn(): undoes the turn about its pivot."""
    rot = np.asarray(turn, np.float64)[:, :3]
    return np.c_[rot.T, -rot.T @ np.asarray(turn, np.float64)[:, 3]].astype(np.float32)


def past_edge(u, slope):
    """Extra turn in degrees, u degrees past a calibrated edge whose rendered yaw slope is slope.

    At u = 0 the slope equals the calibrated one, and after BLEND degrees it is the requested 1 deg per
    deg, so the rendered yaw has no kink. The far end is short by about (1 - slope) * BLEND / 2 degrees.
    """
    k = 1.0 - slope
    x = min(u / BLEND, 1.0)
    return u - k * BLEND * (x - x**3 + x**4 / 2)


class YawFollower:
    """Critically damped follower with feed-forward. Speed and acceleration stay within limits."""

    def __init__(self, yaw=0.0, speed=0.0, *, rate=RATE, omega=OMEGA, vmax=VMAX, amax=AMAX):
        self.yaw = float(yaw)
        self.speed = float(speed)
        self.dt = 1.0 / rate
        self.omega, self.vmax, self.amax = omega, vmax, amax

    def step(self, ref, ref_speed, ref_accel):
        """Advance one frame. ref and ref_speed are the reference one frame back; ref_accel is this frame's."""
        e = self.yaw - ref
        de = self.speed - ref_speed
        accel = ref_accel - self.omega * self.omega * e - 2 * self.omega * de
        accel = min(max(accel, -self.amax), self.amax)
        # The speed changes by at most amax * dt per frame. A clamp never creates a jump.
        self.speed = min(max(self.speed + accel * self.dt, -self.vmax), self.vmax)
        self.yaw += self.speed * self.dt
        return self.yaw


def follow(yaw, speed, schedule, rate=RATE):
    """Followed yaw for each frame of a target schedule, starting from a moving origin.

    The reference speed is the difference the position update really adds, so a
    schedule that starts on track is reproduced exactly.
    """
    target = np.asarray(schedule, np.float64)
    if target.ndim != 1:
        raise ValueError("Turn schedule must be one-dimensional")
    ref = np.r_[target[:1], target[:-1]]
    step_speed = np.r_[0.0, np.diff(target)] * rate
    ref_speed = np.r_[0.0, step_speed[:-1]]
    ref_accel = np.r_[0.0, np.diff(step_speed)] * rate
    follower = YawFollower(yaw, speed, rate=rate)
    return np.array(
        [
            follower.step(r, rs, ra)
            for r, rs, ra in zip(ref, ref_speed, ref_accel, strict=True)
        ]
    )


def reach(span, sign, *, extend=False):
    """Usable turn in degrees on one side. The calibration stops short of 45 deg on the left.

    extend=True adds the opt-in rigid turn beyond the calibrated sweep, at most EXTEND_LIMIT degrees
    past the calibrated edge and never past MAX_TURN.
    """
    side = span[1] if sign > 0 else -span[0]
    if extend:
        return min(MAX_TURN, side + EXTEND_LIMIT)
    return min(MAX_TURN, MARGIN * side)


def head_turn(degrees, pivot):
    """Rigid turn of the head about the vertical axis through pivot, as [R | t] with x -> R x + t.

    Same convention as the calibrated yaw: arctan2(R[0, 2], R[2, 2]) equals the angle.
    """
    theta = np.deg2rad(degrees)
    c, s = np.cos(theta), np.sin(theta)
    rot = np.array([[c, 0.0, s], [0.0, 1.0, 0.0], [-s, 0.0, c]])
    pivot = np.asarray(pivot, np.float64)
    return np.c_[rot, pivot - rot @ pivot].astype(np.float32)


def compose(outer, inner):
    """[R | t] for applying inner first, then outer."""
    out = np.empty((3, 4), np.float32)
    out[:, :3] = outer[:, :3] @ inner[:, :3]
    out[:, 3] = outer[:, :3] @ inner[:, 3] + outer[:, 3]
    return out


def neck_fade(y, bottom):
    """Share of the head turn per vertex height: 1 on the skull, 0 at the lowest vertex, the neck."""
    return 1 - smoothstep((y - (bottom - NECK)) / NECK)


def extend_head(vertices, turn, weight):
    """Apply the head turn to the first len(weight) vertices, each scaled by its weight. Other rows stay."""
    out = vertices.copy()
    n = len(weight)
    moved = vertices[:n] @ turn[:, :3].T + turn[:, 3]
    out[:n] += weight[:, None] * (moved - vertices[:n])
    return out


def loop_turn(state, span, *, extend=False):
    """Yaw in degrees of one resting loop: a look aside while thinking, small drift otherwise."""
    if not 0 <= state < 7:
        raise ValueError("Unknown resting state")
    if state == 1:
        # Look aside to the side with more calibrated reach, and back.
        # Peak speed 1.5 * 32 / (20 / 24) = 58 deg/s.
        side = 1.0 if reach(span, 1.0, extend=extend) >= reach(span, -1.0, extend=extend) else -1.0
        return _profile(LOOP, start=12, ramp=20, hold=36, amp=side * min(32.0, reach(span, side, extend=extend)))
    k = np.arange(LOOP)
    drift = 3.0 if state == 2 else 2.0
    return drift * np.sin(2 * np.pi * k / LOOP)


def loop_speed(yaw):
    """Speed in deg/s of a periodic loop, central difference across the seam."""
    return (np.roll(yaw, -1) - np.roll(yaw, 1)) * RATE / 2


def frame_rms(pcm):
    samples = np.frombuffer(bytes(pcm[: len(pcm) - len(pcm) % 2]), "<i2")
    if not len(samples):
        return np.zeros(0)
    x = np.pad(samples.astype(np.float64) / 32768, (0, -len(samples) % FRAME))
    return np.sqrt((x.reshape(-1, FRAME) ** 2).mean(1))


def _runs(mask, min_len):
    edges = np.flatnonzero(np.diff(np.r_[0, mask.astype(np.int8), 0]))
    return [int(s) for s, e in zip(edges[::2], edges[1::2], strict=True) if e - s >= min_len]


def speech_turn(pcm, span, *, extend=False):
    """Yaw in degrees per frame: occasional out-and-back turns at pauses, frontal at both ends."""
    level = frame_rms(pcm)
    count = len(level)
    out = np.zeros(count)
    if count < 2 * RATE or max(reach(span, 1.0, extend=extend), reach(span, -1.0, extend=extend)) < 12:
        return out
    db = 20 * np.log10(np.maximum(level, 1e-6))
    quiet = db < np.percentile(db, 95) - 30
    rng = np.random.default_rng(count)
    sign = 1.0 if rng.random() < 0.5 else -1.0
    free = int(RATE)  # no turn in the first second
    for start in _runs(quiet, min_len=6):
        if start < free:
            continue
        if reach(span, sign, extend=extend) < 12:
            sign = -sign
        amp = sign * min(rng.uniform(15.0, 45.0), reach(span, sign, extend=extend))
        sign = -sign
        # A ramp of at least |amp| / 36 s keeps the peak speed near 54 deg/s.
        ramp = max(14, int(np.ceil(abs(amp) / 36 * RATE)))
        hold = round(rng.uniform(2.0, 3.0) * RATE)
        end = start + 2 * ramp + hold
        if end > count - 12:
            break
        out += _profile(count, start, ramp, hold, amp)
        free = end + 3 * int(RATE)
    return out
