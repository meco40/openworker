"""Drive the Studio v2 turn model from GNM + SMPL-X vertices alone."""

import argparse
import json
import sys
from copy import copy
from pathlib import Path

import cv2 as cv
import numpy as np
import torch
from gsplat import rasterization
from safetensors import safe_open
from torch.nn import functional as F

from camera_rig import Landmarks, face_corner, rigid_anchors
from learning_pack import _track
from live_gnm import (
    GaussianPortrait,
    encode_file,
    input_frames,
    load_weights,
    pump,
    render_file,
    shade,
    shader,
    validate,
)
from live_shell import Graph, avg, ease, project_points, tensor
from rig_motion import _poses
from strand_gnm import HairCloud
from teacher_detail import render_detail
from turn_control import compose, unturn


def motion_track(path, topology, k, identity, seam=None, source=None):
    """Validate the existing combined-track contract before passing vertices to CUDA."""
    with safe_open(path, framework="numpy") as f:
        n = f.get_slice("vertices").get_shape()[0]
        if n < 1:
            raise ValueError("Empty performance")
        if source is None:
            source = f.metadata()["source"]
        count, bridge = _track(
            path, {"source": source, "identity": identity}, topology, [720, 1280], n
        )
        if count != 19680 or (seam is not None and not np.array_equal(seam, bridge)):
            raise ValueError("Mismatched GNM vertex count or neck seam")
        if not np.all(f.get_tensor("K") == k):
            raise ValueError("Mismatched portrait camera")
        return f.get_tensor("vertices"), bridge


def training_indices(samples):
    if (
        samples.ndim != 1
        or samples.dtype.kind != "i"
        or not np.array_equal(samples[samples % 2 == 0], np.arange(0, 432, 2))
        or samples[0] != 0
        or samples[-1] != 430
        or np.diff(samples).min() < 1
    ):
        raise ValueError("Invalid turn training split")
    return samples


class PoseCurve:
    """Find a position on the calibrated curve in projected pose space, independent of playback order."""

    def __init__(self, controls, samples=None):
        self.controls = controls
        self.dx = np.diff(controls, axis=0)
        self.squared = (self.dx * self.dx).sum(1).clip(min=1e-6)
        # Cubic tangents in the same time units for both fitting and rendering.
        dt = np.diff(samples) if samples is not None else np.ones(len(self.dx))
        pair = dt[:-1] + dt[1:]
        self.tangent = np.column_stack(
            (np.r_[1, dt[1:] / pair], np.r_[dt[:-1] / pair, 1])
        ).astype("f")

    def locate(self, feat, predicted=None):
        f = feat - self.controls[:-1]
        alpha = ((f * self.dx).sum(1) / self.squared).clip(0, 1)
        dist = ((f - alpha[:, None] * self.dx) ** 2).mean(1)
        if predicted is not None:
            # Break ties between similar profiles on the outbound and returning sweep.
            dist += min(1.0, 1.6 * dist.min() + 0.001) * np.minimum(
                2.5,
                (np.arange(len(alpha)) + alpha - predicted) ** 2 * 0.42,
            )
        j = int(dist.argmin())
        t = alpha[j]
        lo = max(0, j - 1)
        hi = min(len(self.controls) - 1, j + 2)
        d = self.dx[j]
        da = (self.controls[j + 1] - self.controls[lo]) * self.tangent[j, 0]
        db = (self.controls[hi] - self.controls[j]) * self.tangent[j, 1]
        a = 3 * d - 2 * da - db
        b = da + db - 2 * d
        # Three bounded Gauss-Newton steps remove timing errors on curved turns.
        for _ in range(3):
            residual = f[j] - t * (da + t * (a + t * b))
            grad = da + t * (2 * a + 3 * t * b)
            t = np.clip(t + residual @ grad / (grad @ grad + 0.001), 0, 1)
        error = np.mean((f[j] - t * (da + t * (a + t * b))) ** 2)
        if j == len(self.dx) - 1:
            t = max(t, min(1.85, f[j] @ d / self.squared[j]))
        if j == 0:
            t = min(t, max(-0.35, f[j] @ d / self.squared[j]))
        return j, float(t), float(error)


def lid_gap(verts):
    """Mean upper-to-lower lid separation in mm, GNM v4 sparse eye landmarks."""
    upper = verts[..., [7288, 7404, 1276, 1160], :]
    lower = verts[..., [7307, 6739, 611, 1179], :]
    return np.linalg.norm(upper - lower, axis=-1).mean(-1) * 1000


def blink_phase(t, gap, left, right, error):
    """On a rapid blink the lid motion is more informative than near-stationary head pose."""
    delta = right - left
    if abs(delta) <= 0.7 or not 0 < t < 1 or error >= 4:
        return t, 0.0
    strength = min(1.0, (abs(delta) - 0.7) / 1.3, t / 0.19, (1 - t) / 0.19)
    strength *= 1 - error / 4
    fraction = np.clip((gap - left) / delta, 0, 1)
    return float(t + 0.65 * strength * (fraction - t)), float(strength)


def eye_mask(uv, pixels):
    # Keep the blink phase local even when a fast head turn coincides with a closure.
    d = (pixels[:, :, None] - uv) / pixels.new_tensor([84, 48])
    return ease((1 - d.square().sum(-1).amin(-1)) * 1.85)


def yaw_signal(points):
    edge = points[..., 454, :] - points[..., 234, :]
    nose = points[..., 1, :] - 0.5 * (points[..., 454, :] + points[..., 234, :])
    return -np.arctan(
        1.35 * (nose * edge).sum(-1) / np.maximum(1, (edge * edge).sum(-1))
    )


def sparse_control(gray, points, *, sleeves=False):
    # Integrated silhouette widths distinguish similar poses with different hair momentum.
    rows = 276 if sleeves else 212
    matte = cv.resize(
        gray[: rows * 4], (180, rows), interpolation=cv.INTER_AREA
    ).astype("f")
    matte = np.clip((125 - matte) / 91, 0.0, 1.0)
    left = matte[12:, :40].reshape(-1, 4, 40).sum((1, 2))
    right = matte[12:, -40:].reshape(-1, 4, 40).sum((1, 2))
    top = matte[:36, 22:158].reshape(36, 34, 4).sum((0, 2))
    # The first 1090 entries are also the descriptors stored in previous calibrations.
    return np.r_[
        points.ravel(),
        20 * left[:50],
        20 * right[:50],
        20 * top,
        20 * left[50:],
        20 * right[50:],
    ]


def smooth(x):
    u = np.clip(x, 0, 1)
    return float(u * u * (3 - 2 * u))


def sample_index(samples, value):
    """Fractional pose index, retaining the endpoint extrapolation of PoseCurve."""
    j = min(max(int(np.searchsorted(samples, value)) - 1, 0), len(samples) - 2)
    return j + (value - samples[j]) / (samples[j + 1] - samples[j])


def sample_phase(samples, index):
    j = min(max(int(index), 0), len(samples) - 2)
    return float(samples[j] + (index - j) * (samples[j + 1] - samples[j]))


class MotionGuide:
    """Constrain nearly identical poses to measured shoulder and hair dynamics."""

    def __init__(self, markers, samples, limit=3.0):
        self.curve = PoseCurve(markers, samples)
        self.samples = samples
        self.limit = limit
        self.reset()

    def reset(self):
        self.sample = self.speed = self.last = None

    def reference(self, z, values=None):
        j = min(max(int(z), 0), len(self.samples) - 2)
        start = np.clip(j - 2, 0, len(self.samples) - 7)
        w = local_weights(j - start, z - j, self.curve.tangent[j])
        data = self.curve.controls if values is None else values
        return w @ data[start : start + 7]

    def locate(self, points):
        p = points.ravel()
        if self.sample is not None and np.array_equal(self.sample, p):
            self.speed = 0.0
            return self.last
        # The anchor spacing changes at fast turns. Estimate velocity in uniform units.
        previous = (
            None if self.last is None else sample_phase(self.samples, self.last[0])
        )
        prior = (
            None if self.speed is None else previous + np.clip(self.speed, -5.0, 5.0)
        )
        guess = None if prior is None else sample_index(self.samples, prior)
        j, t, error = self.curve.locate(p, guess)
        phase = sample_phase(self.samples, j + t)
        rms = float(np.sqrt(error))
        trust = smooth((self.limit - rms) / 1.05)
        speed = None
        if prior is not None and abs(phase - prior) < 1.15:
            change = np.linalg.norm(p - self.sample) / np.sqrt(len(p))
            weight = smooth((1.15 - abs(phase - prior)) / 0.6) * smooth(rms / 0.12)
            weight *= smooth((change - 0.025) / 0.17)
            offset = prior - phase
            phase += offset * weight * (0.85 if offset * self.speed <= 0 else 0.81)
            speed = phase - previous
            if speed * self.speed > 0:
                speed = 0.57 * self.speed + 0.43 * speed
        elif previous is not None and abs(phase - previous) < 5:
            speed = phase - previous
        if not trust:
            self.reset()
            return j + t, 0.0
        self.sample = p.copy()
        self.speed = speed
        self.last = sample_index(self.samples, phase), trust
        return self.last


def follow_yaw(target, previous):
    if previous is None:
        return target
    delta = target - previous
    gain = 0.23 + 0.71 * min(1, abs(delta) / 0.081)
    return previous + np.clip(delta * gain, -0.24, 0.24)


def local_weights(i, t, tangent=(0.5, 0.5)):
    if not 0 <= i < 6:
        raise ValueError("Pose outside local field")
    weights = np.zeros(7, np.float32)
    weights[i : i + 2] = [1 - t, t]
    if 0 < i < 5 and 0 < t < 1:
        left = t * (1 - t) ** 2 * tangent[0]
        right = t**2 * (1 - t) * tangent[1]
        u = t**2 * (3 - 2 * t)
        weights[i - 1 : i + 3] = [-left, 1 - u + right, u + left, -right]
    return weights


def bracket(centers, position):
    right = np.searchsorted(centers, position).clip(1, len(centers) - 1)
    left = right - 1
    t = (position - centers[left]) / (centers[right] - centers[left])
    if t > 0.5:
        left, right, t = right, left, 1 - t
    edge = max(0.14, 1 - 3 / abs(centers[right] - centers[left]))
    u = max(0.0, (t - edge) / (1 - 2 * edge))
    return int(left), int(right), float(u * u * (3 - 2 * u))


def upscale(x, shape):
    return F.interpolate(x.float()[None], shape, mode="bicubic", align_corners=False)[
        0
    ].permute(1, 2, 0)


def rgb8(image, *, yuv=False):
    image.mul_(255)
    if yuv:
        # Compensate for RGB/YUV truncation only on paths that use the encoder.
        image.add_(1.15)
    return image.round_().clamp_(0, 255).byte().contiguous().cpu().numpy()


def strand_lag(current, previous, lag, t):
    # During acceleration the loose ends trail the rigid shoulder. Keep both anchors fixed.
    power = (current * current).sum(0)
    turn = (previous * current).sum(0)
    energy, match = avg(torch.stack([power, turn]), 19)
    amount = ease((energy.sqrt() - 6) / 8) * ease((energy - match) * 2.7 / (energy + 3))
    return current * (lag * amount * (0.72 * t * (1 - t)))


class Shoulders:
    """Smooth calibrated strand and torso displacements before Gaussian projection."""

    def __init__(self, pixels, background):
        self.state = None
        self.grid = pixels[::2, ::2] + 0.5
        self.size = tensor([360, 640])
        self.coarse = F.avg_pool2d(pixels.permute(2, 0, 1), 16).permute(1, 2, 0)
        self.rate = (0.4 - 0.11 * ease((self.coarse[..., 1] - 600) / 170))[None]
        alpha = ease((pixels[:1, :, :1] - 210) / 300)
        self.plate = background[:, :1].lerp(background[:, 1:], alpha)
        self.warp = Graph(self._warp)
        self.fill = Graph(self._fill)

    def _fill(self, rgb, z):
        a = ease((z - 0.11) / 0.18)
        filled = self.plate.lerp(rgb, a[..., None])
        # Filter only the newly exposed cut edge. Preserve detail on covered strands.
        strength = 1 - ease((avg(a[None], 7)[0] - 0.93) / 0.07)
        soft = avg(filled.permute(2, 0, 1), 5).permute(1, 2, 0)
        return filled.lerp(soft, strength[..., None])

    def advance(self, field):
        if self.state is None:
            self.state = field.clone(), field.clone()
        lead, follow = self.state
        lead.lerp_(field, self.rate)
        follow.lerp_(lead, self.rate)
        self.delta = follow - field

    def _warp(self, motion, delta):
        coord = self.grid + motion
        x, y = coord.unbind(2)
        dx, dy = F.grid_sample(
            delta[None],
            (coord / self.size - 1)[None],
            padding_mode="border",
            align_corners=False,
        )[0]
        side = (x - 360).abs()
        hair = ease((y - 335) / 298) * ease((side - 92) / 150)
        body = torch.maximum(hair, ease((y - 558) / 145))
        cap = torch.maximum(
            ease((250 - y) / 134), ease((side - 128) / 130) * ease((610 - y) / 245)
        )
        return motion + torch.stack(
            (
                dx.clamp(-62, 62) * body + dx.clamp(-25, 25) * (0.33 * cap),
                dy.clamp(-62, 62) * (0.90 * body) + dy.clamp(-36, 36) * cap,
            ),
            2,
        )


# Backdrop colour distance (0..1 scale) below which a cell is backdrop: full below the first, none above the second.
TURN_WALL = (0.04, 0.086)  # the strict band: a wider one also turns the eyebrows and eye whites static


def wall_share(rgb, plate, y, mask=None):
    """Backdrop share per lattice cell (320x180, 1 = wall) from one chart's colours.

    A pixel is wall when its colour lies within TURN_WALL of the calibrated plate and above the shoulders
    (y < 740). Cells under calibrated hair (mask > 0) are never wall. Smoothed over 9 cells, so the
    boundary has no step that could stretch the splats along it.
    """
    delta = (rgb.float() / 255 - plate).abs().amax(2)
    lo, hi = TURN_WALL
    wall = ease((hi - delta) / (hi - lo)) * ease((740 - y) / 122)
    share = F.avg_pool2d(wall[None, None], 4)
    if mask is not None:
        share = share * (mask == 0)
    return avg(share, 9)[0, 0]


class TurnRig(GaussianPortrait):
    @torch.inference_mode()
    def __init__(self, root, learning=False, yaw=False, *, use_hair=True, backdrop=False):
        data = load_weights(root, "live")
        validate(data)
        super().__init__(root, data)
        x, y = self.pixels[::2, ::2].unbind(2)
        self.border = ease((360 - (x + 0.5 - 360).abs()) / 7)
        self.bottom = ease((640 - (y + 0.5 - 640).abs()) / 24)
        self.learning = learning
        self.yuv = False
        self.use_hair = use_hair
        self.shoulders = None
        # Static backdrop for turns: wall cells stay at rest, the calibrated plate fills what the head uncovers.
        self.backdrop = None
        self.turn_weight = None
        if yaw:
            self.shoulders = Shoulders(self.pixels, data["background"].cuda())
        elif backdrop:
            self.backdrop = Shoulders(self.pixels, data["background"].cuda())
        self.matrix = data["k"].numpy()
        self.regression = {
            k: v.numpy() for k, v in data.items() if k.startswith("map_") or k == "k"
        }
        self.frontal = data["anchors"][-1].numpy()
        self.skin = data["skin"].numpy()
        self.reference = data["anchors"][0].numpy()
        tri, r = self.tri, self.labels
        self.head, self.body = rigid_anchors(self.reference, tri, r)
        face = np.setdiff1d(tri[r == 0], tri[r != 0])[::54]
        expr = np.unique(tri[(r > 0) & (r < 7)])[::8]
        body = np.unique(tri[r == 8])
        body = body[body >= 17821][::18]
        self.ids = np.r_[face, expr, body]
        self.scale = np.repeat(
            [1.0, 0.4, 0.056], [len(face), len(expr), len(body)]
        ).astype("f")[:, None]
        if not learning:
            self.shader = shader().eval()
            self.shader.load_state_dict(load_weights(root, "turn_shader"))
            self.finish = Graph(self._finish)
            self.load(root, "yaw" if yaw else "turn")

    def warmup(self):
        # The first moving eyelid otherwise loads CUDA kernels mid-stream.
        steps = np.abs(np.diff(self.gaps)) * (np.diff(self.centers) == 1)
        self.render(self.pose(self.centers[np.argmax(steps)] + 0.5))
        if self.shoulders:
            self.shoulders.state = None

    def controls(self, verts):
        p = verts[:, self.ids] @ self.matrix.T
        uv = p[:, :, :2] / p[:, :, 2:]
        return (uv * self.scale).reshape(len(verts), -1)

    def region(self, verts):
        corner = face_corner(verts, self.skin, self.matrix)
        x, y = corner
        self.crop[:2, 2] = self.k[:2, 2] - tensor(corner)
        return slice(y, y + 512), slice(x, x + 432)

    def bind(self, values, i):
        self.points = values["xyz"][i]
        self.weight = values["weight"][i]
        self.lag = values["lag"][i]
        if self.wall is not None:
            # Wall cells take the rest chart's geometry, so no chart or pose moves them.
            share = self.wall[..., None]
            self.points = self.points.lerp(self.wall_xyz, share)
            self.turn_weight = 1 - share
        # A blended turn often alternates the same two views. Keep one previous
        # binding, sharing its read-only hair tensors. Free speech carries inertia.
        if self.hair is not None and not self.hair.free and self.idx >= 0:
            previous = self.previous_chart
            self.previous_chart = self.idx, self.hair, self.color
            if previous is not None and previous[0] == i:
                _, self.hair, self.color = previous
                return
            self.hair = copy(self.hair)
        self.color = values["rgb"][i].float().reshape(-1, 3) / 255
        if self.wall is not None:
            self.color = self.color.lerp(self.wall_rgb, self.wall_full.reshape(-1, 1))
        if self.hair is not None:
            self.hair.bind(self, i)

    def _static_wall(self):
        """Backdrop cells keep the rest chart's geometry, colour and light at every pose.

        The calibrated sweep, the rigid extension and the shoulders move only the head, hair and neck.
        Wall splats used to follow the head at weight ~1, which made them shimmer under subpixel motion,
        and the extension faded them, which left dashed contours. Cells that calibrated hair covers in any
        chart keep their measured motion. The plate fills what the moving head uncovers.
        """
        mask = self.hair.mask.amax(0) if self.hair is not None else None
        self.wall = wall_share(self.fields["rgb"][0], self.backdrop.plate, self.pixels[..., 1], mask)
        self.wall_full = F.interpolate(
            self.wall[None, None], (1280, 720), mode="bilinear", align_corners=False
        )[0, 0]
        self.wall_motion = F.interpolate(
            self.wall[None, None], (640, 360), mode="bilinear", align_corners=False
        )[0, 0]
        self.wall_xyz = self.fields["xyz"][0]
        self.wall_rgb = self.fields["rgb"][0].float().reshape(-1, 3) / 255
        self.wall_light = upscale(self.fields["light"][0][0], (1280, 720)).reshape(-1, 3) / 510

    def project(self, h, b, turned=None):
        """Flow of the lattice for head h and body b. turned, if given, is the head with the rigid extension."""
        if self.hair is not None:
            q = self.hair.deform(h, b, self.weight, turned, self.turn_weight if turned is not None else None)
            return project_points(q, self.k) - project_points(
                self.hair.points[..., :3], self.k
            )
        p = self.points
        q = (p @ b.T).lerp(p @ h.T, self.weight)
        if turned is not None:
            q = q + (p @ turned.T - p @ h.T) * (self.weight * self.turn_weight)
        return project_points(q, self.k) - project_points(p[:, :, :3], self.k)

    def load(self, root, bank="turn", *, pending=None):
        if bank not in ("turn", "yaw", "pitch"):
            raise ValueError("Invalid pose bank")
        data = load_weights(root, bank) if pending is None else pending.result()
        self.centers = data.pop("center").numpy()
        m = len(self.centers)
        self.samples = None
        if bank == "turn":
            self.samples = training_indices(
                data.pop("samples", torch.arange(0, 432, 2)).numpy()
            )
        self.n = len(self.samples) if bank == "turn" else m
        marked = "markers" in data
        shapes = {
            "v": (self.n if marked else m, 19680, 3),
            "ctrl": (self.n, 2 * len(self.ids)),
            "poses": (m, 2, 7, 3, 4),
            "rgb": (m, 1280, 720, 3),
            "xyz": (m, 320, 180, 4),
            "weight": (m, 320, 180, 1),
            "lag": (m, 320, 180, 1),
            "res": (m, 7, 2, 320, 180),
            "light": (m, 7, 3, 320, 180),
            "offset": (m, 7, 2, 128, 108),
            "identity": (32,),
        }
        if (
            not 2 <= m <= 216
            or self.n < 7
            or (marked and data["markers"].shape != (self.n, 1090))
            or self.centers.shape != (m,)
            or self.centers.dtype.kind != "i"
            or self.centers[0] != 0
            or self.centers[-1] != self.n - 1
            or not np.all((np.diff(self.centers) >= 1) & (np.diff(self.centers) <= 4))
            or any(data[k].shape != shape for k, shape in shapes.items())
            or data["v"][:, :, 2].min() <= 0
            or data["xyz"][..., 2].min() <= 0
            or data["identity"].dtype != torch.uint8
            or data["seam"].ndim != 1
        ):
            raise ValueError("Invalid turn calibration")
        self.curve = PoseCurve(data.pop("ctrl").numpy(), self.samples)
        self.path = data.pop("v").numpy()
        self.markers = data.pop("markers").numpy() if marked else None
        self.base = self.path[self.centers] if marked else self.path
        self.gaps = lid_gap(self.base)
        self.outside = 0
        expected = self.curve.controls if marked else self.curve.controls[self.centers]
        if not np.allclose(expected, self.controls(self.path)):
            raise ValueError("Mismatched GNM controls")
        self.seam = data.pop("seam").numpy()
        self.identity = bytes(data.pop("identity").tolist()).hex()
        self.transform = data.pop("poses").numpy()
        self.fields = {name: t.cuda() for name, t in data.items()}
        hair = root / "turn_hair.safetensors"
        self.hair = (
            HairCloud(hair, self.base)
            if bank == "turn" and self.use_hair and hair.is_file()
            else None
        )
        self.idx = -1
        self.previous_chart = None
        if self.backdrop is not None:
            self._static_wall()
        if self.shoulders:
            self._motion_fields()

    def _motion_fields(self):
        # Integrate symmetric optical flow along each pose axis, sharing the rest pose.
        if self.n != len(self.centers):
            raise ValueError("Missing movement anchors")
        poses = tensor(self.transform)

        def flow(i, j):
            k = j - np.clip(i - 3, 0, self.n - 7)
            f = self.project(*poses[i, :, k]).permute(2, 0, 1)
            return F.avg_pool2d(f + self.fields["res"][i, k].float(), 4)

        steps = []
        self.bind(self.fields, 0)
        mid = flow(0, 0)
        for i in range(1, self.n):
            forward = flow(i - 1, i) - mid
            self.bind(self.fields, i)
            mid = flow(i, i)
            steps.append(0.5 * (forward + mid - flow(i, i - 1)))
        steps = avg(avg(torch.stack(steps), 7), 7)
        field = F.pad(steps.cumsum(0), (0, 0, 0, 0, 0, 0, 1, 0))
        rest = np.argmin(((self.path - self.reference) ** 2).mean((1, 2)))
        self.displacements = field - field[rest]

        # On smooth cloth, silhouette widths are more reliable than optical flow.
        rgb = self.fields["rgb"]
        strips = torch.stack((rgb[:, :, :160, 1], rgb[:, :, -160:, 1]), 1)
        alpha = ((125 - strips.float()) / 91).clamp(0, 1)
        self.sleeves = alpha.reshape(self.n, 2, 640, -1).sum(3) / 2
        widths = alpha.reshape(self.n, 2, 80, -1).sum(3) / 16
        left, right = F.avg_pool1d(
            widths[rest] - widths, 7, 1, 3, count_include_pad=False
        ).unbind(1)
        x, y = self.shoulders.coarse.unbind(-1)
        edge = ease(((x - 360).abs() - 190) / 107) * ease((y - 725) / 122)
        dx = torch.where(x < 360, left[..., None], -right[..., None])
        self.displacements[:, 0].lerp_(dx, 0.8 * edge)

        # A sleeve that covers the frame boundary across the sweep must stay attached.
        edges = rgb[:, :, [0, -1]].float().mean(-1)
        cover = F.avg_pool1d(
            (edges < 63).float().mean(0).T[None], 71, 1, 35, count_include_pad=False
        )[0]
        x = self.shoulders.grid[..., 0]
        freq = torch.where(x < 360, cover[0, ::2, None], cover[1, ::2, None])
        self.border = 1 - ease((freq - 0.65) / 0.25) * (
            1 - ease((360 - (x - 360).abs()) / 68)
        )

    def motion_field(self, pose):
        j, t = pose[:2]
        start = np.clip(j - 2, 0, self.n - 7)
        w = tensor(local_weights(j - start, t))
        field = self.displacements[start : start + 7]
        return (w @ field.flatten(1)).reshape(field.shape[1:])

    def track(self, v):
        if (
            v.shape != (19680, 3)
            or v.dtype != np.float32
            or not np.isfinite(v).all()
            or v[:, 2].min() <= 0
        ):
            raise ValueError("Invalid GNM pose")
        return v, self.curve.locate(self.controls(v[None])[0])

    def pose(self, z):
        z = float(np.clip(z, -0.35, self.n - 0.15))
        j = np.clip(int(z), 0, self.n - 2)
        start = np.clip(j - 2, 0, self.n - 7)
        w = local_weights(j - start, z - j, self.curve.tangent[j])
        vertices = (w @ self.path[start : start + 7].reshape(7, -1)).reshape(-1, 3)
        return vertices, (j, z - j, 0.0)

    def surface(self, verts, pose, i, phase, mask, deform=None):
        j, t, error = pose[:3]
        # An optional fourth item is the rigid turn already applied to verts beyond the calibrated sweep.
        turn = pose[3] if len(pose) > 3 else None
        start = np.clip(self.centers[i] - 3, 0, self.n - 7)
        w = local_weights(j - start, t, self.curve.tangent[j])
        if i != self.idx:
            self.bind(self.fields, i)
            self.idx = i
        frames = np.stack((self.base[i], verts))
        confidence = 1 / (1 + error / 12)
        matrices, calibrated = [], None
        for ids, ref, gain in zip(
            (self.head, self.body), self.transform[i], (0.88, 1.0), strict=True
        ):
            current = _poses(frames, ids)[1]
            local = (w @ ref.reshape(7, 12)).reshape(3, 4)
            if turn is not None and ids is self.head:
                # Verts were turned as a whole, so the calibrated head transform turns the same way.
                local = compose(turn, local)
            pose = current + (local - current) * (gain * confidence)
            if turn is not None and ids is self.head:
                # The same head without the rigid extension: backdrop cells stay on it.
                calibrated = tensor(compose(unturn(turn), pose))
            matrices.append(tensor(pose))
        head, body = matrices
        self.last = head
        weights = tensor(w)
        if mask is not None:
            extra = tensor(local_weights(j - start, phase, self.curve.tangent[j]) - w)

        residual = (
            self.hair.residual if self.hair is not None else self.fields["res"][i]
        )

        def interpolate(key):
            x = residual if key == "res" else self.fields[key][i]
            field = x.flatten(1).float()
            normal = (weights @ field).view(x.shape[1:])
            if mask is not None and key != "offset":
                normal.addcmul_(mask, (extra @ field).view_as(normal))
            return normal

        observed = interpolate("res")
        if self.hair is not None and 0 < t < 1:
            observed = self.hair.interpolate(observed, t)
        if calibrated is None:
            flow = self.project(head, body).permute(2, 0, 1) + observed
        else:
            flow = self.project(calibrated, body, head).permute(2, 0, 1) + observed
        k = j - start
        if self.samples is not None and k > 0 and 0 < t < 1:
            before, here, after = residual[k - 1 : k + 2].float()
            ratio = (self.samples[j + 1] - self.samples[j]) / (
                self.samples[j] - self.samples[j - 1]
            )
            flow -= strand_lag(
                after - here, (here - before) * ratio, self.lag[..., 0], t
            )
        motion = upscale(flow, (640, 360))
        light = upscale(interpolate("light"), (1280, 720)).reshape(-1, 3) / 510
        if self.wall is not None:
            light = light.lerp(self.wall_light, self.wall_full.reshape(-1, 1))
        if deform is not None:
            moved = deform(motion)
            motion = (
                self.hair.protect(motion, moved) if self.hair is not None else moved
            )
        if self.shoulders:
            motion = self.shoulders.warp(motion, self.shoulders.delta)
        if self.wall is not None:
            # Wall cells stay put in the image plane: only the head, hair and neck move.
            motion = motion * (1 - self.wall_motion[..., None])
        rgb, z = self.shell(head, body, motion, light)
        if self.shoulders:
            rgb.copy_(self.shoulders.fill(rgb, z))
        elif self.backdrop is not None:
            rgb.copy_(self.backdrop.fill(rgb, z))
        return rgb, interpolate("offset") if deform is None else None

    @torch.inference_mode()
    def render(self, tracked):
        image = self.layer(tracked)
        return image if self.learning else rgb8(image, yuv=self.yuv)

    def layer(self, tracked, deform=None):
        verts, pose = tracked
        j, t, error = pose[:3]
        self.outside += int(error > 4)
        if self.shoulders:
            self.shoulders.advance(self.motion_field(pose))
        i, other, mix = bracket(self.centers, j + t)
        blink = 0.0
        phase, mask, eye_mix = t, None, mix
        roi = self.region(verts) if deform is None else None
        if abs(self.centers[i] - self.centers[other]) == 1:
            left, right = sorted((i, other))
            phase, blink = blink_phase(
                t, lid_gap(verts), self.gaps[left], self.gaps[right], error
            )
            if phase != t:
                k, _, weight = bracket(self.centers, j + phase)
                eye_mix = weight if k == i else 1 - weight
                proj = verts[[7288, 7404, 1276, 1160]] @ self.matrix.T
                uv = (proj[:, :2] / proj[:, 2:]).reshape(2, 2, 2).mean(1)
                mask = eye_mask(tensor(uv), self.pixels[::4, ::4] + 1.5)
        image, shift = self.surface(verts, pose, i, phase, mask, deform)
        if mix > 0 or eye_mix > 0:
            alt, offset = self.surface(verts, pose, other, phase, mask, deform)
            if mask is None:
                image.lerp_(alt, mix)
                if shift is not None:
                    shift.lerp_(offset, mix)
            else:
                amount = mix + mask * (eye_mix - mix)
                image.lerp_(alt, upscale(amount[None], (1280, 720)).clamp_(0, 1))
                if shift is not None:
                    y, x = (s.start // 4 for s in roi)
                    shift.lerp_(offset, amount[y : y + 128, x : x + 108])
        if deform is not None:
            # The expression pass supplies the moving face once, after blending the two surfaces.
            return image
        m, q, sc, a, c = self.model._geometry(tensor(verts))
        m[:, :2].copy_(self.apply_shift(m, shift))
        out, mask, _ = rasterization(
            m,
            q,
            sc,
            a,
            torch.cat((c, self.features), 1),
            viewmats=self.model.view,
            Ks=self.crop[None],
            width=432,
            height=512,
            packed=False,
        )
        blink = tensor([blink])
        if self.learning:
            return self._finish(out, mask, image[roi], blink), roi
        image[roi].copy_(self.finish(out, mask, image[roi], blink))
        return image

    def _finish(self, out, mask, region, blink):
        ch = out[0].permute(2, 0, 1)
        a = mask[0].permute(2, 0, 1)
        rgb = render_detail(self.net, ch[:3], a, ch[3:19])
        alpha = a.clamp_min(1e-5)
        member = ease((ch[19] / alpha - 0.46) / 0.51)
        core = avg(member * ease((a - 0.41) / 0.46), 19)
        outline = avg(ease((core - 0.75) / 0.22), 29)
        texture = (rgb / alpha).clamp(0, 1).permute(1, 2, 0)
        vital = ease(avg((ch[20] / alpha).clamp(0, 1), 15) / 0.15)
        weight = (
            ease((outline - 0.14) / 0.65)
            * ease((a - 0.34) / 0.5)
            * (0.40 + 0.40 * vital)
        )
        weight = (weight * (1 + 0.32 * blink)).clamp(0, 1)
        comp = region.lerp(texture, weight.permute(1, 2, 0))
        aux = torch.cat((core, vital, weight, a), 0).permute(1, 2, 0)
        channels = torch.cat([comp, region, texture, aux], 2).clamp(0, 1)
        if self.learning:
            return channels
        face = shade(self.shader, channels.permute(2, 0, 1)[None])[0].permute(1, 2, 0)
        # At intermediate closures the recorded eyelashes show shutter blur.
        soft = avg(face.permute(2, 0, 1), 3).permute(1, 2, 0)
        face = face.lerp(soft, 0.67 * blink * vital.permute(1, 2, 0))
        return comp.lerp(face, self.feather[..., None])


class LiveControl(TurnRig):
    """Camera tracker feeding only 3D geometry and a continuous pose to the renderer."""

    def __init__(self, root, yaw, *, camera=True):
        super().__init__(root, yaw=yaw)
        if self.markers is None:
            raise ValueError("This model has no landmark calibration")
        self.yaw = yaw
        self.guide = None
        if yaw:
            self.keys = yaw_signal(self.markers[:, :956].reshape(-1, 478, 2))
            if not np.all(np.diff(self.keys) > 0):
                raise ValueError("Unordered yaw keys")
        else:
            self.guide = MotionGuide(self.markers, self.samples, limit=8.0)
        self.landmarks = Landmarks(root / "face_landmarker.task") if camera else None
        self.missing = self.bridged = self.unsupported = 0
        self.position = int(np.argmin(abs(self.keys))) if yaw else 0
        self.angle = None

    def detect(self, gray):
        if gray.shape != (1280, 720) or gray.dtype != np.uint8:
            raise ValueError("Expected 720x1280 gray8 input")
        points = self.landmarks(gray)
        self.bridged += int(points is not None and self.landmarks.lost > 0)
        if points is None:
            self.missing += 1
            if self.guide is not None:
                self.guide.reset()
        return points

    def track(self, gray):
        points = self.detect(gray)
        if points is None:
            return self.pose(self.position)
        if self.yaw:
            self.angle = follow_yaw(yaw_signal(points), self.angle)
            self.position = np.interp(self.angle, self.keys, self.centers)
        else:
            position, trust = self.guide.locate(sparse_control(gray, points))
            if trust:
                self.position = position
            else:
                self.unsupported += 1
        return self.pose(self.position)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", type=Path)
    parser.add_argument("track", nargs="?", type=Path)
    parser.add_argument("--drive", choices=["Landmarks", "Yaw", "Avatar"])
    parser.add_argument("--video", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--realtime", action="store_true")
    args = parser.parse_args()
    if bool(args.track) == bool(args.drive) or args.track and args.video:
        parser.error("Choose either a track or --drive")
    if args.output and args.output.exists():
        raise FileExistsError(args.output)
    camera = input_frames(args, parser)
    if args.drive:
        if bool(args.video) != bool(args.output):
            parser.error("--video and --output belong together")
        cv.setNumThreads(5)
        contour = (
            args.drive == "Landmarks"
            and (args.model / "alignment.safetensors").is_file()
        )
        if args.drive == "Avatar" or contour:
            from actor_gnm import Avatar

            rig = Avatar(args.model, contour)
        else:
            rig = LiveControl(args.model, args.drive == "Yaw")
        try:
            if args.realtime:
                rig.warmup()
            if args.video:
                rig.yuv = True
                report = render_file(rig, args.video, args.output)
            else:
                report = pump(rig, camera, sys.stdout.buffer)
            report.update(
                drive=args.drive,
                missing=rig.missing,
                bridged=rig.bridged,
                recovered=rig.landmarks.recovered,
                unsupported=rig.unsupported,
            )
        finally:
            rig.landmarks.detector.close()
    else:
        if (args.model / "alignment.safetensors").is_file():
            from actor_gnm import GeometryAvatar

            rig = GeometryAvatar(args.model)
        else:
            rig = TurnRig(args.model)
        motion, _ = motion_track(
            args.track, (rig.tri, rig.labels), rig.matrix, rig.identity, rig.seam
        )
        frames = iter(motion)

        def read():
            return next(frames, None)

        if args.output:
            rig.yuv = True
            report = encode_file(rig, read, args.output, len(motion))
        else:
            report = pump(rig, read, sys.stdout.buffer)
        report["outside_calibration"] = rig.outside
    report["peak_reserved_mib"] = torch.cuda.max_memory_reserved() / 2**20
    print(json.dumps(report), file=sys.stderr)


if __name__ == "__main__":
    main()
