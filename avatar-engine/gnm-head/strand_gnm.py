"""View-local hair Gaussians for the dark-haired Studio v2 portrait."""

from hashlib import sha256

import numpy as np
import torch
from safetensors import safe_open
from torch.nn import functional as F

from live_shell import avg, ease, project_points


def chart_id(vertices):
    return np.frombuffer(sha256(vertices.tobytes()).digest(), np.uint8)


def lift(points, depth):
    """Displace the hair along camera rays, keeping its rest projection fixed."""
    xyz = points[..., :3]
    return torch.cat(
        (xyz + xyz * (depth / xyz[..., 2])[..., None], points[..., 3:]), -1
    )


def projected(points, poses, weight, k):
    q = points.view(-1, 4) @ poses.transpose(-1, -2)
    head, body = q.view(2, -1, *points.shape[:2], 3)
    return project_points(body.lerp(head, weight), k)


def orientation(luma, strength):
    # Principal tangent of the local structure tensor. A quaternion uses half the angle.
    dy, dx = torch.gradient(luma)
    a, b = avg(torch.stack([dy.square() - dx.square(), -2 * dx * dy]), 3)
    angle = 0.25 * torch.atan2(b, a) * strength
    zero = torch.zeros_like(angle)
    return torch.stack((angle.cos(), zero, zero, angle.sin()), -1)


def settle(target, previous, velocity):
    """Damped follow-through at 24 Hz, in camera-space metres."""
    speed = velocity * 0.47 + (target - previous) * 0.22
    return previous + speed, speed


class HairCloud:
    """Disjoint hair and shell samples share one depth-sorted gsplat launch."""

    support = None

    def __init__(self, path, anchors, *, first=False):
        with safe_open(path, framework="pt") as f:
            n = len(anchors)
            shape = f.get_slice("anchors").get_shape()
            if len(shape) != 2 or not 1 <= shape[0] <= 216 or shape[1] != 32:
                raise ValueError("Invalid GNM hair anchors")
            ids = f.get_tensor("anchors")
            if (
                ids.dtype != torch.uint8
                or (not first and len(ids) != n)
                or not np.array_equal(ids[:n], np.stack(list(map(chart_id, anchors))))
            ):
                raise ValueError("Mismatched GNM hair anchors")
            if any(
                f.get_slice(key).get_shape() != [len(ids), 320, 180]
                for key in ("mask", "depth")
            ):
                raise ValueError("Invalid hair calibration")
            mask = f.get_slice("mask")[:n]
            depth = f.get_slice("depth")[:n]
            if (
                mask.dtype != torch.uint8
                or depth.dtype != torch.int8
                or ((mask == 0) & (depth != 0)).any()
                or depth.min() < -104
                or depth.max() > 104
            ):
                raise ValueError("Invalid hair calibration")
            counts = torch.count_nonzero(mask, dim=(1, 2)).tolist()
            shape = f.get_slice("detail").get_shape()
            if (
                min(counts) == 0
                or len(shape) != 2
                or shape[1] != 16
                or not sum(counts) <= shape[0] <= len(ids) * 320 * 180
                or (not first and shape[0] != sum(counts))
            ):
                raise ValueError("Invalid hair colours")
            blocks = f.get_slice("detail")[: sum(counts)]
            if blocks.dtype != torch.int8:
                raise ValueError("Invalid hair colours")
        # Expand once. Material and body partition the original lattice, so a lock
        # moved by the skull cannot leave a second copy attached to the shirt.
        self.mask = mask.cuda()
        self.depth = depth.cuda()
        self.detail = torch.zeros((*mask.shape, 16), device="cuda", dtype=torch.int8)
        self.detail[self.mask > 0] = blocks.cuda()
        self.free = first
        self.state = None

    def bind(self, rig, i):
        strength = self.mask[i].float() / 255
        hair = lift(rig.points, self.depth[i].float() * 0.00025)
        if not self.free:
            # Preserve measured endpoints after changing depth. Between them,
            # parallax is evaluated at the current GNM pose.
            poses = torch.as_tensor(rig.transform[i], device="cuda")
            delta = projected(rig.points, poses, rig.weight, rig.k) - projected(
                hair, poses, rig.weight, rig.k
            )
            self.residual = rig.fields["res"][i].float() + delta.permute(0, 3, 1, 2)
        self.points = hair
        self.strength = strength
        self.loose = strength[..., None] * rig.lag
        detail = self.detail[i].view(320, 180, 4, 4).transpose(1, 2).reshape(-1, 1)
        rig.color.add_(detail.float(), alpha=1 / 1020)
        self.material = F.interpolate(
            strength[None, None], scale_factor=2, mode="bilinear", align_corners=False
        )[0, 0, ..., None]
        m = F.interpolate(
            strength[None, None], scale_factor=4, mode="bilinear", align_corners=False
        )[0, 0]
        self.quat = orientation((rig.color @ rig.luma).view_as(m), m).view(-1, 4)
        self.radii = torch.stack((0.368 + 0.018 * m, 0.368 - 0.063 * m), -1)

    def prepare_speech(self, rig):
        """Regularize a free view once. Recorded turns retain their measured depth."""

        def smooth(x, size):
            return avg(avg(x[None], size), size)[0]

        zone = F.max_pool2d(self.strength[None], 17, 1, 8)
        support = ease(avg(zone, 17)[0] * 1.3)
        # Inverse depth controls parallax. Move along rays so the rest image
        # stays registered even at the sharp depth discontinuity by the temples.
        z = self.points[..., 2]
        depth = smooth(z.reciprocal(), 19).reciprocal()
        surface = z.lerp(depth, support)
        self.loose = smooth(self.loose[..., 0], 9)[..., None]
        rig.weight = rig.weight.lerp(
            smooth(rig.weight[..., 0], 9)[..., None], support[..., None]
        )
        self.support = F.interpolate(
            support[None, None], scale_factor=2, mode="bilinear", align_corners=False
        )[0, 0, ..., None]

        # Studio v2 has a calibrated grey wall behind dark hair. Keep fine
        # strands and skin opaque. Only distant samples matching the wall fade.
        plate = rig.shoulders.plate
        delta = ((rig.color + rig.light).view_as(plate) - plate).abs().amax(2)
        background = ease((22 - 255 * delta) / 12) * ease(
            (740 - rig.pixels[..., 1]) / 122
        )
        wall_depth = F.interpolate(
            surface[None, None],
            scale_factor=4,
            mode="bilinear",
            align_corners=False,
        )[0, 0]
        rig.foreground = (1 - background * ease((wall_depth - 0.531) / 0.039)).reshape(
            -1, 1
        )

        # At the crown the original depth tends to that of the wall. Limit
        # recession to 20 mm from the nearby scalp before averaging, after
        # classifying the wall. Fade out above the loose strands.
        scalp = -F.max_pool2d(-z[None], 47, 1, 23)[0]
        crown = smooth(torch.minimum(z, scalp + 0.020).reciprocal(), 19).reciprocal()
        upper = ease((360 - rig.pixels[::4, ::4, 1]) / 130)
        # The nearer roots sit in front of the forehead. Taper their offset
        # at the outer silhouette and keep uncovered skin on its original rays.
        layer = depth.lerp(crown, upper)
        hair = ease(avg(self.strength[None], 17)[0] * 1.3)
        attached = 1 - (1 - hair) * ease((0.556 - z) / 0.040)
        roots = hair * upper * ease((0.505 - layer) / 0.025)
        self.points = lift(self.points, attached * (layer - z - 0.022 * roots))

    def deform(self, head, body, weight, turned=None, turn_weight=None):
        skull = self.points @ head.T
        self.bound = (self.points @ body.T).lerp(skull, weight)
        if turned is not None:
            # Rigid extension beyond the calibrated sweep: skull-attached hair follows it, the backdrop
            # (turn_weight 0) and the shoulders (weight 0) keep the calibrated pose.
            self.bound.addcmul_(self.points @ turned.T - skull, weight * turn_weight)
        if self.free:
            # Recorded turns already contain strand lag. During free speech the
            # tips instead trail the moving skull, independent of the jaw.
            if self.state is None:
                self.state = skull, torch.zeros_like(skull)
            self.state = settle(skull, *self.state)
            self.bound.addcmul_(
                self.loose, (self.state[0] - skull).clamp(-0.006, 0.006)
            )
        return self.bound

    def protect(self, motion, moved):
        flow = moved.lerp(motion, self.material)
        if self.support is None:
            return flow
        # Average skull displacement, never RGB or the moving expression.
        coarse = F.avg_pool2d(motion.permute(2, 0, 1)[None], 8)
        # Extend the slope above the frame. A truncated 9-row average pulls
        # the crown down when the head tilts close to the top edge.
        top = 2 * coarse[:, :, :1] - coarse[:, :, 1:5].flip(2)
        stable = avg(torch.cat((top, coarse), 2), 9)[:, :, 4:]
        stable = F.interpolate(
            stable, size=flow.shape[:2], mode="bilinear", align_corners=False
        )[0].permute(1, 2, 0)
        return flow.lerp(stable, self.support)

    def interpolate(self, flow, t):
        # Dampen isolated flow errors between observations, keeping measured endpoints.
        return flow.lerp(avg(flow, 3), self.strength * (2.8 * t * (1 - t)))
