"""Drive the whole enrolled GNM face, mouth, skull and torso with one motion clock."""

from hashlib import sha256
from itertools import islice, pairwise, tee

import cv2 as cv
import numpy as np
from scipy.interpolate import PchipInterpolator
from scipy.ndimage import gaussian_filter1d as gauss

import audio2face
from landmark_fit import marker_binding
from live_gnm import load_weights
from speech_motion import MANDIBLE, SHAPES, TONGUE

COUNT = 288


def binding(rig):
    if rig.jaw is None:
        raise ValueError("Missing GNM jaw calibration")
    digest = sha256(marker_binding(rig.codes).tobytes())
    for array in (rig.reference, rig.matrix, rig.alignment.indices, rig.jaw):
        digest.update(array.tobytes())
    return np.frombuffer(digest.digest(), np.uint8).copy()


def amplitude(pcm):
    samples = np.frombuffer(pcm, "<i2").astype("f") / 32768
    x = np.pad(samples, (0, (-len(samples)) % 1000)).reshape(-1, 1000)
    return np.sqrt((x * x).mean(1))


def closure(cues, pcm):
    # Gaps in aligned SAPI marks can land on voiced syllables. Keep M/B/P mandatory.
    db = 20 * np.log10(np.maximum(1e-6, amplitude(pcm)))
    voiced = np.clip((db + 44) / 20, 0, 1)
    return np.maximum(cues[:, 0] * (1 - 0.84 * voiced), cues[:, 10])


def rhythm(pcm):
    db = np.log(np.maximum(1e-5, amplitude(pcm)))
    top = np.percentile(db, 94)
    step = np.clip((db - top + 3.4) / 3.2, 0.0, 1.0)
    syllable = gauss(step, 1.55)
    breath = gauss(step, 4.2)
    return np.stack((0.70 * syllable, breath, 0.82 * (syllable - breath)), 1)


def match(a, lids, b):
    # Keep both ends away from incomplete blinks.
    n = len(b)
    indices = np.arange(5, 282)
    edges = np.rint(np.linspace(0, n - 1, max(2, round(n / 10) + 1))).astype(int)
    # A time warp moves the whole 3D performance at once. No cuts.
    score = np.where(
        (lids > 15.0) & (np.arange(288) < 271) & (np.arange(288) > 4), 0.0, np.inf
    )
    links = []
    for i, j in pairwise(edges):
        step = j - i
        costs = []
        options = np.arange(step - 2, step + 3)
        for k in options:
            x = indices[:, None] - np.arange(step, 0, -1)[None, :] * (k / step)
            coord = np.clip(x, 0, len(a) - 1)
            lower = coord.astype(int)
            upper = np.minimum(lower + 1, len(a) - 1)
            z = a[lower] + (a[upper] - a[lower]) * (coord - lower)[..., None]
            error = ((b[i:j] - z) ** 2).sum((1, 2))
            # Prioritise unmodified blinks, and never let a noise peak jump to a different motion.
            blink = (lids[lower] < 12).any(1)
            cost = error + 0.097 * (k - step) ** 2 + 0.12 * abs(k - step) * blink
            costs.append(cost + np.where(indices >= k, score[indices - k], np.inf))
        costs = np.stack(costs, axis=1)
        links.append(options[costs.argmin(1)])
        score[:] = np.inf
        score[indices] = costs.min(1)
    finish = np.arange(288)
    score[
        (lids < 15.2)
        | (finish >= 281)
        | (np.roll(lids, -1) < 14)
        | (np.roll(lids, -2) < 14)
    ] = np.inf
    idx = int(score.argmin())
    if not np.isfinite(score[idx]):
        raise ValueError("No complete motion path")
    p = [idx]
    for q in reversed(links):
        idx = idx - int(q[idx - 5])
        p.append(idx)
    z = PchipInterpolator(edges, p[::-1])(np.arange(n)).astype("f")
    if z.min() < 5 or z.max() >= 281 or np.diff(z).min() <= 0:
        raise ValueError("Invalid motion path")
    return z


def project(r, v):
    # The canonical GNM projection is the same fit used at inference.
    u = np.eye(3, 4, dtype="f")
    return np.stack([r.alignment.project(a, u) for a in v])


def desc(r, v, p):
    def m(idx):
        return p[:, idx].mean(1)

    def depth(idx):
        return v[:, r.alignment.indices[idx], 2].mean(1) * 1000

    def val(upper, lower):
        return (m(lower) - m(upper))[:, 1]

    gc = val([82, 13, 312], [87, 14, 317])
    go = val([80, 81, 311, 310], [88, 178, 402, 318])
    w = p[:, 291, 0] - p[:, 61, 0]
    hu = val([1], [0, 37, 267])
    hd = val([1], [17, 84, 314])
    lip_depth = depth([0, 13, 14, 17, 37, 267, 84, 314]) - depth([1])
    corner = val([61, 291], [13, 14])
    eye1 = val([158, 159, 160], [153, 145, 144])
    eye2 = val([385, 386, 387], [380, 374, 373])
    gaze = m([468, 473]) - m([33, 133, 362, 263])
    brow = val([63, 105, 66, 107, 336, 296, 334, 293], [33, 133, 362, 263])
    return np.stack(
        [gc, go, w, hu, hd, lip_depth, corner, eye1, eye2, *gaze.T, brow], 1
    )


def sample(data, z, blur):
    if blur:
        data = gauss(data, blur, axis=0, mode="nearest")
    a = z.astype(int)
    b = np.minimum(a + 1, len(data) - 1)
    return data[a] + (data[b] - data[a]) * (z - a).astype("f").reshape(
        [len(a)] + [1] * (data.ndim - 1)
    )


def frames(d, center):
    r = np.stack([cv.Rodrigues(np.deg2rad(v))[0] for v in d[:, :3]]).astype("f")
    t = center - (r @ center) + 0.001 * d[:, 3:]
    return np.concatenate([r, t[..., None]], 2).astype("f")


class Performance:
    """A timing path selects complete expressions. Correct the speech observations jointly."""

    driver = None

    def __init__(self, root, rig, lip_gap):
        pack = {k: v.numpy() for k, v in load_weights(root, "performance").items()}
        shapes = {
            "binding": (32,),
            "states": (COUNT, 17821, 3),
            "normal": (3,),
            "skull": (COUNT, 6),
            "thorax": (COUNT, 6),
            "lids": (COUNT,),
            "rhythm": (COUNT, 3),
        }
        if "audio2face" in pack:
            shapes["audio2face"] = (COUNT, audio2face.CHANNELS)
        if (
            set(pack) != set(shapes)
            or any(
                arr.shape != shapes[k]
                or arr.dtype != (np.uint8 if k == "binding" else np.float32)
                for k, arr in pack.items()
            )
            or not np.array_equal(pack["binding"], binding(rig))
        ):
            raise ValueError("Mismatched GNM motion bank")
        self.rig, self.lip_gap = rig, lip_gap
        self.lids, self.rhythm = pack["lids"], pack["rhythm"]
        self.pivots = (rig.pivot, rig.reference[rig.body].mean(0))
        self.axes = []
        for name, sigma in (("skull", 0.8), ("thorax", 1.65)):
            v = pack[name]
            self.axes.append(
                (gauss(v, sigma, axis=0, mode="nearest"), np.median(v, axis=0))
            )
        self.normal = pack["normal"]
        self.upper, self.lower = [np.unique(rig.tri[rig.labels == i]) for i in (3, 4)]
        self.travel = rig.jaw[self.lower - MANDIBLE.start] @ self.normal
        if not (self.travel > 1e-6).all():
            raise ValueError("Invalid GNM bite axis")
        self.rest = self.clearance(rig.reference[None])[0]
        self.basis = gauss(np.eye(COUNT, dtype="f"), 0.46, axis=0, mode="nearest")
        states = pack["states"]
        self.mean = states.mean(0)
        self.states = (states - self.mean).reshape(COUNT, -1)
        self.signals = desc(rig, states, project(rig, states)).astype("d")
        data = rig.reference[:17821] + rig.shape[:14].reshape(14, -1, 3)
        self.proto = desc(rig, data, project(rig, data))
        eye = np.eye(COUNT)
        delta = eye - 0.95 * gauss(eye, 3.8, axis=0)
        z0 = delta @ (self.signals - self.signals.mean(0))
        # Uncertainty of the twelve observations in Studio's 720 px calibration.
        noise = np.array(
            [0.42, 0.65, 2.4, 1.8, 4.0, 1.35, 2.1, 0.42, 0.42, 0.72, 0.44, 0.68]
        )
        self.gain = np.linalg.solve(z0.T @ z0 + COUNT * np.diag(noise**2), z0.T @ delta)
        self.previous = None
        if "audio2face" in pack and audio2face.NETWORK.is_file():
            track = pack["audio2face"]
            self.lips = audio2face.fit(track, self.signals)
            self.center = np.median(track, axis=0)
            self.driver = audio2face.Audio2Face()

    def clearance(self, vertices):
        top = (vertices[:, self.upper] @ self.normal).max(1, keepdims=True)
        bottom = vertices[:, self.lower] @ self.normal
        return ((0.00011 + top - bottom) / self.travel).max(1)

    def geometry(self, w):
        local = (w @ self.states).reshape(-1, 17821, 3) + self.mean
        amount = np.logaddexp(self.clearance(local) / 1.4, self.rest / 1.4) * 1.4
        local[:, MANDIBLE.start : TONGUE.stop] += amount[:, None, None] * self.rig.jaw
        if not np.isfinite(local).all():
            raise ValueError("Invalid face geometry")
        return local

    def retarget(self, y, old, motion, contact):
        # The speech solve can change expressions, never the Studio head or torso path.
        lip = motion[:, :7] @ self.lips[:-1] + self.lips[-1]
        free = np.clip((motion[:, 0] + 0.015) / 0.20, 0, 1)
        if contact is not None:
            free *= 1 - np.clip(contact / 0.93, 0, 1)
            lip = 0.77 * lip + 0.23 * y[:, :7]
        lip[:, :2] = np.clip(lip[:, :2], 0, [29, 21]) * free[:, None]
        if contact is not None:
            # Ease the release but never blur a lip contact into an adjacent vowel.
            mix = np.clip(1 - contact / 0.60, 0, 1)[:, None]
            smooth = gauss(lip[:, :2], 0.60, axis=0, mode="nearest")
            lip[:, :2] += (smooth - lip[:, :2]) * mix
        lip[:, :2] = np.maximum(lip[:, :2], [0.42, 0.37])
        y[:, :7] = lip
        # Keep the captured blinks. Add the network's brow, cheek and eye changes
        # relative to the neutral style of this voice, not Claire's absolute gaze.
        delta = motion - self.center
        brow, lid, cheek, yaw, pitch = gauss(
            delta[:, 7:12], 1.15, axis=0, mode="nearest"
        ).T
        smile = np.clip(cheek * 4.5, -0.22, 1)
        y[:, 2] += 6 * smile
        y[:, 6] += 14 * smile
        eyes = np.clip((old[:, 7:9].min(1) - 6) / 8, 0, 1)
        y[:, 7:9] += (eyes * np.clip(8 * lid - smile, -1.6, 1.1))[:, None]
        y[:, 9:11] += (
            np.clip(np.stack((yaw, pitch), 1) * 0.65, -1.6, 1.6) * eyes[:, None]
        )
        y[:, 11] += np.clip(23 * brow, -2.5, 4)

    def weights(self, u, cue, marked, motion=None, contact=None):
        old = u @ self.signals
        gap = cue @ self.lip_gap
        proto = self.proto
        given = cue[:, :14] @ proto
        y = old.copy()
        if not marked:
            gap = np.clip(gap * 1.23, 0, 22.0)
        y[:, 0] = np.maximum(0.42, gap * 1.28)
        y[:, 1] = np.maximum(0.37, gap * 0.84)
        y[:, 2] = gauss(old[:, 2], 5.0) + (given[:, 2] - proto[9, 2]) * 0.88
        y[:, 3] = given[:, 3] + gauss(old[:, 3], 5.0) - proto[9, 3]
        y[:, 4] = given[:, 4]
        y[:, 5] = given[:, 5]
        y[:, 6] = gauss(old[:, 6], 3.0)
        if motion is not None:
            self.retarget(y, old, motion, contact)
        w = u + (y - old) @ self.gain
        w -= ((w.sum(1) - 1) / COUNT)[:, None]
        return w.astype("f")

    def solve(
        self,
        z,
        cues,
        marked,
        *,
        idle=False,
        motion=None,
        contact=None,
        join=True,
        state=0,
    ):
        u = sample(self.basis, z, 0).astype("d")
        axes = [sample(v, z, 0) - median for v, median in self.axes]
        if idle:
            # A quiet natural blink. Meet the same resting pose at both ends.
            fade = np.minimum(
                1, np.minimum(np.arange(len(z)), np.arange(len(z))[::-1]) / 12
            )
            mix = (fade * fade * (3 - 2 * fade))[:, None]
            for values in axes:
                values *= mix * (0.24, 0.50, 0.40)[state]
        elif join and self.previous is not None:
            # Ease in skull space; leave the incoming phonemes on the audio clock.
            t = (np.arange(min(len(z), 9)) + 1) / 10
            mix = (t * t * (3 - 2 * t))[:, None]
            for values, last in zip((u, *axes), self.previous, strict=True):
                values[: len(t)] = last + (values[: len(t)] - last) * mix
        w = self.weights(u, cues, marked, motion, contact)
        if idle:
            # Fade after temporal smoothing so all three loops meet the same face.
            neutral = self.weights(self.basis[78:79], cues[:1], marked)
            w[:] = neutral + (w - neutral) * mix
        else:
            self.previous = [v[-1].copy() for v in (u, *axes)]
        face = self.geometry(w)
        if motion is not None:
            # NVIDIA gives tongue motion in jaw space. GNM already moves its floor.
            tip = (motion[:, 12:] - self.center[12:]) * np.float32([0.45, 0.68, 2.4])
            if marked:
                tip += cues[:, :14] @ self.rig.phones * 0.7
            tip = np.clip(tip, [-0.28, -0.20, -0.68], [0.22, 0.27, 1.2]).astype("f")
            tip *= np.clip(motion[:, :1] / 0.35, 0, 1)
            face[:, TONGUE] += np.einsum("ij,jkl->ikl", tip, self.rig.tongue)
        head, body = (
            frames(v, center) for v, center in zip(axes, self.pivots, strict=True)
        )
        return zip(face, head, body, strict=True)

    def plan(self, source, marked, expression=0):
        source = iter(source)
        stream = None
        if self.driver is not None:
            source, audio = tee(source)
            stream = self.driver.stream(
                (pcm for _, pcm in audio), marked=marked, expression=expression
            )
        while seq := list(islice(source, 310)):
            cues = np.stack([q for q, _ in seq])
            pcm = b"".join(chunk for _, chunk in seq)
            target = rhythm(pcm)
            if len(target) < 20:
                target = np.pad(target, ((0, 20 - len(target)), (0, 0)))
            z = match(self.rhythm, self.lids, target)[: len(seq)]
            if stream is None:
                for pose, (_, pcm) in zip(
                    self.solve(z, cues, marked), seq, strict=True
                ):
                    yield pose, pcm
                continue
            # Keep the long, uncut Studio path but start rendering after a short lead.
            contacts = closure(cues, pcm) if marked else None
            for start in range(0, len(seq), 36):
                block = slice(start, start + 36)
                motion = np.stack(list(islice(stream, len(seq[block]))))
                poses = self.solve(
                    z[block],
                    cues[block],
                    marked,
                    motion=motion,
                    contact=contacts[block] if marked else None,
                    join=start == 0,
                )
                for pose, (_, pcm) in zip(poses, seq[block], strict=True):
                    yield pose, pcm

    def idle(self, state=0):
        start = (16, 56, 156)[state]
        z = np.arange(start, start + 96, dtype="f")
        return self.solve(
            z, np.tile(SHAPES[0], (len(z), 1)), True, idle=True, state=state
        )

    def continuous(self, cue, i):
        # A microphone has no future samples. Follow the measured motion with
        # a short wrap instead of buffering a whole sentence.
        t = i % 264
        u = self.basis[t + 6 : t + 7].astype("d")
        axes = [v[t + 6 : t + 7] - median for v, median in self.axes]
        if self.previous is not None and t < 10:
            for values, last in zip((u, *axes), self.previous, strict=True):
                values[:] = last + (values - last) / (10 - t)
        self.previous = [v[0].copy() for v in (u, *axes)]
        local = self.geometry(self.weights(u, cue[None], False))[0]
        head, body = (
            frames(v, center)[0] for v, center in zip(axes, self.pivots, strict=True)
        )
        return local, head, body

    def track(self, pose):
        face, head, body = pose
        vertices = self.rig.reference.copy()
        vertices[:17821] = face
        vertices = vertices @ head[:, :3].T + head[:, 3]
        p = self.rig.alignment.project(vertices, head)
        if not np.isfinite(p).all():
            raise ValueError("Invalid GNM projection")
        return vertices, head, body, p
