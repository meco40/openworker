"""Transfer camera landmarks to the subject's calibrated GNM, without image input to the renderer."""

from copy import copy
from hashlib import sha256
from typing import NamedTuple

import cv2 as cv
import numpy as np
import torch
from gsplat import rasterization
from torch.nn import functional as F

from camera_rig import INNER_LIP, features, predict
from landmark_fit import OUTER_LIP, Alignment, marker_binding
from live_gnm import load_weights, shade, shader
from live_shell import Graph, avg, ease, project_points, tensor
from rig_motion import _poses
from teacher_detail import render_detail
from turn_gnm import (
    LiveControl,
    MotionGuide,
    TurnRig,
    bracket,
    eye_mask,
    follow_yaw,
    rgb8,
    sample_index,
    sample_phase,
    smooth,
    sparse_control,
    yaw_signal,
)


def pitch_angles(reference, vertices, skin):
    h = _poses(np.concatenate([reference[None], vertices]), skin[::4])[1:]
    return np.rad2deg(np.array([cv.Rodrigues(z[:, :3])[0][0, 0] for z in h]))


def aperture(p):
    gaps = (
        p[..., [80, 81, 82, 13, 312, 311, 310], :]
        - p[..., [88, 178, 87, 14, 317, 402, 318], :]
    )
    return np.linalg.norm(gaps, axis=-1)


def expression_features(points):
    face, center, scale = features(points)
    p = (points - center) / scale

    def length(a, b):
        return np.linalg.norm(p[:, a] - p[:, b], axis=-1)

    def gaze(a, b, k):
        line = p[:, b] - p[:, a]
        x = p[:, k] - (p[:, a] + p[:, b]) * 0.5
        denom = (line * line).sum(1).clip(225)
        return (x * line).sum(1) / denom, (x * line[:, ::-1] * [1, -1]).sum(1) / denom

    lids = length([158, 159, 160, 385, 386, 387], [153, 145, 144, 380, 374, 373])
    brow = length([70, 105, 107, 300, 334, 336], [33, 159, 133, 263, 386, 362])
    iris = np.column_stack((*gaze(33, 133, 468), *gaze(362, 263, 473)))
    lip = aperture(p)
    thick = length([0, 14, 37, 267, 40, 270], [13, 17, 84, 314, 91, 321])
    height = length([0, 13, 14, 17, 61, 291], [152, 152, 152, 152, 1, 1])
    width = length([61, 78, 185, 146], [291, 308, 409, 375])
    corners = p[:, [61, 291], 1] - p[:, [13, 14], 1].mean(1, keepdims=True)
    mouth = np.c_[lip, thick, width * 0.5, corners * 0.65, height * 0.4]
    eye = np.c_[lids, brow * 0.35, length([33, 362], [133, 263]) * 0.4, iris * 36]
    span = width.mean(1) / np.clip(np.cos(yaw_signal(p)), 0.65, 1)
    # Weight independent speech, gaze and blink motion above the overall face shape.
    cues = np.c_[
        lip.mean(1) * 3,
        span * 0.6,
        thick.sum(1) * 0.33,
        lids.reshape(len(p), 2, 3).mean(2) * 3,
    ]
    return np.c_[face / 36, cues * 3, eye, mouth]


def expression_kernel(x, y):
    q = x @ y.T
    dist = (x * x).sum(1, keepdims=True) + (y * y).sum(1)[None] - 2 * q
    return 0.5 * q + 1296 * np.exp(-dist.clip(min=0) / 2592)


def expression_code(model, points):
    x = expression_features(points).astype("f") - model["center"]
    return expression_kernel(x, model["samples"]) @ model["weights"]


def canonical_face(model, points):
    code = expression_code(model, points)
    return (model["mean"] + code @ model["basis"]).reshape(len(points), 17821, 3)


MOUTH_H, MOUTH_W = 160, 240
_ROW, _COL = np.mgrid[:MOUTH_H, :MOUTH_W].astype("f")
_MOUTH_EDGE = (
    np.minimum(
        np.minimum(_ROW, MOUTH_H - 1 - _ROW), np.minimum(_COL, MOUTH_W - 1 - _COL)
    )
    / 12
)


def mouth_guide(p, roi):
    H, W = MOUTH_H, MOUTH_W
    x, y = _COL, _ROW
    off = np.array([roi[1].start, roi[0].start])
    center = p[[61, 291, 13, 14]].mean(0)
    origin = (
        (center - off - [W / 2, H / 2]).round().clip(0, [432 - W, 512 - H]).astype(int)
    )
    uv = p - (origin + off)
    area = np.s_[origin[1] : origin[1] + H, origin[0] : origin[0] + W]
    # In profile the far corner folds back across the opening. Its projected
    # contour would paint a strip of lip over the teeth.
    axis = uv[308] - uv[78]
    middle = (uv[13] + uv[14]) * 0.5
    fold = max((uv[78] - middle) @ axis, (middle - uv[308]) @ axis)
    gap = aperture(p).mean()
    # Keep closed lips sealed even when the two projected halves overlap.
    visible = 0.0
    if fold > 0 and gap > 2:
        visible = smooth(fold / (7 * max(np.linalg.norm(axis), 1))) * smooth(
            (gap - 2) / 4
        )
    regions = []
    for group in [INNER_LIP, OUTER_LIP]:
        s = np.zeros((H, W), np.uint8)
        contour = np.rint(uv[group] * 16).astype("i")
        cv.fillPoly(s, [contour], 255, cv.LINE_AA, shift=4)
        mask = cv.GaussianBlur(s, (5, 5), 0.85).astype("f") / 255
        if visible:
            s.fill(0)
            cv.fillConvexPoly(s, cv.convexHull(contour), 255, cv.LINE_AA, shift=4)
            envelope = cv.GaussianBlur(s, (5, 5), 0.85).astype("f") / 255
            mask += visible * (envelope - mask)
        regions.append(mask)
    mid = uv[[61, 291]].mean(0)
    e = uv[291] - uv[61]
    width_px = np.linalg.norm(e)
    scale = width_px.clip(60, 200)
    u, v = e / scale
    a = (x - mid[0]) * u + (y - mid[1]) * v
    b = (y - mid[1]) * u - (x - mid[0]) * v
    du, dv = a / scale + 0.5, b / 100 + 0.5
    width = np.linalg.norm(p[263] - p[33])
    span = scale / max(70, width)
    curve = (center - (p[61] + p[291]) * 0.5) @ np.array([-v, u])
    fields = [
        np.full_like(du, t) for t in (gap / 38, (span - 0.45) * 2.1, curve / 18 + 0.38)
    ]
    dist = np.sqrt((a / (scale * 0.51 + 17)) ** 2 + (b / 47) ** 2)
    # Keep the trained feature scale, but normalize the blend axis even in profile.
    dist *= scale / max(width_px, 1)
    alpha = np.clip(
        np.minimum(_MOUTH_EDGE, (1.26 - dist) * 2.8), 0, min(width_px / 12, 1)
    )
    alpha = alpha * alpha * (3 - 2 * alpha)
    return area, np.stack([*regions, du, dv, *fields, alpha]).clip(0, 1).astype("f")


EYE_H, EYE_W = 128, 144
EYELIDS = (
    (33, 246, 161, 160, 159, 158, 157, 173, 133, 155, 154, 153, 145, 144, 163, 7),
    (362, 398, 384, 385, 386, 387, 388, 466, 263, 249, 390, 373, 374, 380, 381, 382),
)


def eye_guide(p, roi):
    """Two bounded crops with subpixel lid masks and iris-relative coordinates."""
    off = np.array([roi[1].start, roi[0].start])
    areas = []
    guides = []
    for j, ids in enumerate(EYELIDS):
        a, b = p[ids[0]], p[ids[8]]
        lid = p[list(ids)]
        center = lid.mean(0)
        origin = (
            (center - off - [EYE_W / 2, EYE_H / 2])
            .round()
            .clip(0, [432 - EYE_W, 512 - EYE_H])
            .astype(int)
        )
        x0, y0 = origin
        areas.append(np.s_[y0 : y0 + EYE_H, x0 : x0 + EYE_W])
        xy = origin + off
        curve = np.rint((lid - xy) * 16).astype("i")
        mask = np.zeros((EYE_H, EYE_W), np.uint8)
        cv.fillPoly(mask, [curve], 255, cv.LINE_AA, shift=4)
        mask = cv.GaussianBlur(mask, (3, 3), 0.65).astype("f") / 255
        k = 468 + 5 * j
        x = _COL[:EYE_H, :EYE_W] + np.float32(xy[0])
        y = _ROW[:EYE_H, :EYE_W] + np.float32(xy[1])
        rx = np.linalg.norm(p[k + 1] - p[k + 3]).clip(13, 38) * 0.5
        ry = np.linalg.norm(p[k + 2] - p[k + 4]).clip(15, 35) * 0.5
        ix = (x - p[k, 0]) / rx
        iy = (y - p[k, 1]) / ry
        r = np.sqrt(ix * ix + iy * iy)
        width = np.linalg.norm(b - a)
        mid = (a + b) * 0.5
        axis = (b - a) / max(width, 1)
        u = (x - mid[0]) * axis[0] + (y - mid[1]) * axis[1]
        v = (y - mid[1]) * axis[0] - (x - mid[0]) * axis[1]
        gap = np.linalg.norm(lid[3:6] - lid[13:10:-1], axis=1).mean()
        span = width.clip(21, 83)
        eye = np.clip((1.12 - r) * 6, 0, 1)
        pupil = np.clip((0.49 - r) * 8, 0, 1)
        strength = np.sqrt((u / (span * 0.58 + 8)) ** 2 + (v / 35) ** 2)
        alpha = np.clip((1.24 - strength) * 2.65, 0, 1) * np.clip(
            (width - 14) / 15, 0, 1
        )
        alpha = alpha * alpha * (3 - 2 * alpha)
        guides.append(
            np.stack(
                [
                    mask,
                    eye,
                    pupil,
                    ix * 0.22 + 0.5,
                    iy * 0.22 + 0.5,
                    u / (1.6 * span) + 0.5,
                    v / 64 + 0.5,
                    np.full_like(u, gap / 27),
                    np.full_like(u, width / 76),
                    np.full_like(u, (p[k, 1] - mid[1]) / 32 + 0.5),
                    alpha,
                ]
            )
        )
    return areas, np.stack(guides).clip(0, 1).astype("f")


def eye_pair(x, areas):
    return torch.stack([x[:, r, c] for r, c in areas])


def actor_shader(channels=18):
    net = shader(channels)
    net.core = torch.nn.Sequential(
        *net.core, torch.nn.Conv2d(48, 48, 3, padding=2, dilation=2), torch.nn.SiLU()
    ).cuda()
    return net.to(memory_format=torch.channels_last)


def mouth_shader(channels=29):
    net = actor_shader(channels)
    net.core = torch.nn.Sequential(
        *net.core, torch.nn.Conv2d(48, 48, 3, padding=3, dilation=3), torch.nn.SiLU()
    ).cuda()
    return net.to(memory_format=torch.channels_last)


def oral_shader(channels=16, *, width=24, dilations=(1, 1, 2, 4, 2, 1)):
    layers = []
    for d in dilations:
        layers.extend(
            (
                torch.nn.Conv2d(
                    width if layers else channels, width, 3, padding=d, dilation=d
                ),
                torch.nn.SiLU(),
            )
        )
    layers.append(torch.nn.Conv2d(width, 3, 3, padding=1))
    return torch.nn.Sequential(*layers).to(memory_format=torch.channels_last)


def surface_shader():
    return oral_shader(16, width=16, dilations=(1, 2, 3, 1))


def surface_features(mouth, values, features):
    # Raw Gaussian colour, neutral UVs and the current face normal.
    return torch.cat((mouth, values[:6], features[:3], features[12:16]))


def surface_mask(guide):
    # Exclude even antialiased pixels of the visible tongue, teeth and mouth cavity.
    blocked = F.max_pool2d((guide[:, :1] > 0).float(), 7, 1, 3)
    return guide[:, 2:3] * (1 - avg(blocked, 7))


def luminance(rgb):
    return 0.299 * rgb[:, :1] + 0.587 * rgb[:, 1:2] + 0.114 * rgb[:, 2:3]


def oral_surface(net, x):
    rgb, base, guide, raw, uv, normal = x.split((3, 3, 3, 3, 2, 2), 1)
    inp = torch.cat(
        (
            (rgb - 0.5) * 4,
            (rgb - base) * 18,
            (guide - 0.45) * 2,
            (raw - rgb) * 6,
            (uv - 0.5) * 3,
            (normal - 0.5) * 4,
        ),
        1,
    )
    with torch.autocast("cuda", dtype=torch.bfloat16, enabled=x.is_cuda):
        residual = net(inp)
    mask = surface_mask(guide)
    z = (rgb + 0.073 * residual.float().tanh() * mask).clamp(0, 1)
    if net.training:
        return z

    # Recover the studio exposure from local splat contrast. The oblique views
    # already have bright highlights, so taper the frontal lift with the normals.
    lip = guide[:, 1:2]
    skin = (1 - F.max_pool2d(lip, 11, 1, 5)) * guide[:, 2:] * mask

    def mean(value, weight):
        return (value * weight).sum((2, 3), True) / weight.sum((2, 3), True).clamp_min(
            1
        )

    side = ease(((mean(normal[:, :1], lip) - 0.51).abs() - 0.015) / 0.08)
    raw_y = luminance(raw)
    light = ease((255 * mean((raw_y - avg(raw_y, 3)).abs(), skin) - 0.83) / 0.22)
    lift = (2.4 * light * (1 - side) - 0.82) * (1 - 0.75 * avg(lip, 9)) - 1.6 * side
    y = luminance(z)
    detail = (avg(y, 3) - avg(y, 9)).clamp(-0.022, 0.022)
    return (z + mask * (lift / 255 + 0.16 * detail)).clamp(0, 1)


def oral_features(mouth, features, guide, teeth):
    # Face.inputs channels 8:12 are the visible GNM upper/lower teeth,
    # tongue and lips. The separate dental raster supplies depth and normals.
    fields = [mouth, guide[:2], guide[-1:], features[8:12], teeth[:5], guide[4:5]]
    if len(teeth) == 8:
        # Only the part between open lips can receive direct tongue light.
        fields.append(teeth[5:] * guide[:1] * ease((guide[4] - 0.06) / 0.14))
        # Midline distance, height and lip shape remain meaningful under mirroring.
        fields.extend(((guide[2:3] - 0.5).abs() * 2, guide[3:4], guide[5:7]))
    return torch.cat(fields)


def oral_detail(net, x):
    with torch.autocast("cuda", dtype=torch.bfloat16, enabled=x.is_cuda):
        residual = net((x - 0.3) * 3)
    if x.shape[1] == 23:
        # Include the lip outline and a narrow transition into surrounding skin.
        mask = F.avg_pool2d(F.max_pool2d(x[:, 4:5], 21, 1, 10), 15, 1, 7)
    else:
        mask = F.avg_pool2d(x[:, 4:5], 13, 1, 6)
    strength = x[:, 5:6] * mask
    if not net.training:
        # A narrow profile hides the far teeth. Training patches omit the lip corners.
        width = x[:, 4:5].amax(2, keepdim=True).sum(3, keepdim=True)
        strength = strength * ease((width - 70) / 45)
    return (x[:, :3] + 0.19 * residual.float().tanh() * strength).clamp(0, 1)


def tongue_light(mouth, x):
    # A raised blade catches light just behind the incisors. Reject isolated pixels.
    tongue = x[16:17]
    surface, front, depth = avg(x[16:19], 5).split(1)
    tip = ease((depth - 0.147 * surface) / 0.092) * ease(
        (0.66 * surface - front) / 0.32
    )
    sheen = tip * ease((0.46 - x[19:20]) / 0.38) * ease((avg(tongue, 9) - 0.22) / 0.42)
    rgb = torch.cat((0.36 + 0.19 * sheen, 0.204 + 0.12 * sheen, 0.162 + 0.105 * sheen))
    return mouth.lerp(rgb, 0.68 * avg(sheen, 3) * tongue)


def dental_base(layer, guide, teeth):
    # Keep enamel behind the lip contour, fading it out for small openings.
    active = guide[0] * ease((guide[4] - 0.025) / 0.16)
    value = teeth[2] * 0.74 + 0.13 * teeth[1] + 0.067
    red = value * 1.049 + (1 - teeth[0] - teeth[1]) * 0.102
    return layer.lerp(torch.stack((red, value, value * 0.876)), 0.78 * active)


def open_lips(face, guide, coverage, teeth):
    # Facial splats leave a gap between the lips. The neutral mouth must not show through.
    active = ease((guide[4:5] - 0.03) / 0.168)
    inside = avg(guide[:1], 3)
    mouth = ease((avg(inside, 9) - 0.025) / 0.38)
    edge = ease((avg(guide[1:2], 5) - 0.04) / 0.73)
    alpha = coverage + (1 - coverage) * active * (0.64 * mouth + 0.36 * edge)
    if teeth is not None:
        enamel = inside * teeth[:1]
        luma = (enamel * face[1:2]).sum() / enamel.sum().clamp_min(1)
        dark = ease((0.55 - luma) / 0.225)
        value = teeth[2:3] * 0.87 + 0.05
        warm = torch.cat((value * 1.03 + 0.032, value, value * 0.897))
        face = face + 0.65 * dark * enamel * active * (warm - face).clamp(0, 0.52)
    return face, alpha


class Teeth:
    """Depth-sort the displaced GNM teeth and optional tongue in one splat pass."""

    def __init__(self, rig, *, tongue=False):
        select = np.isin(rig.labels, (3, 4, 5) if tongue else (3, 4))
        self.tri = torch.as_tensor(rig.tri[select], dtype=torch.long, device="cuda")
        self.upper = tensor(rig.labels[select] == 3)
        self.lower = tensor(rig.labels[select] == 4)
        self.tongue = tensor(rig.labels[select] == 5) if tongue else None
        # One splat per corner and edge, plus the centre.
        self.bary = tensor(
            [
                [0.8, 0.1, 0.1],
                [0.1, 0.8, 0.1],
                [0.1, 0.1, 0.8],
                [0.08, 0.46, 0.46],
                [0.46, 0.08, 0.46],
                [0.46, 0.46, 0.08],
                [1 / 3] * 3,
            ]
        )
        n = len(self.tri) * len(self.bary)
        self.alpha = torch.full((n,), 0.94, device="cuda")
        self.quat = F.pad(torch.zeros((n, 3), device="cuda"), (1, 0), value=1)

    def __call__(self, rig, vertices, area):
        tri = tensor(vertices)[self.tri]
        x, y, z = tri.unbind(1)
        normal = torch.linalg.cross(y - x, z - x)
        size = normal.norm(dim=1)
        front = normal[:, 2].abs() / size.clamp_min(1e-10)
        xyz = (self.bary @ tri).reshape(-1, 3)
        radius = (size.sqrt() * 0.165).clamp(0.00016, 0.00050)
        scale = (
            radius[:, None, None]
            .expand(-1, len(self.bary), 3)
            .reshape(-1, 3)
            .contiguous()
        )
        depth = tri[:, :, 2].mean(1)
        depth = depth - depth.amin()
        lower = self.lower
        luma = (0.47 + 0.53 * front) * (1 - 0.32 * lower) * torch.exp(-depth * 23)
        fields = torch.stack(
            [self.upper, lower, luma, front, (depth * 40).clamp(0, 1)], 1
        )
        if self.tongue is not None:
            t = self.tongue
            tissue = torch.stack((t, t * front, t * torch.exp(-depth * 55)), 1)
            fields = torch.cat((fields * (1 - t[:, None]), tissue), 1)
        k = rig.crop.clone()
        k[:2, 2] -= tensor([area[1].start, area[0].start])
        result, _, _ = rasterization(
            xyz.contiguous(),
            self.quat,
            scale,
            self.alpha,
            fields.repeat_interleave(len(self.bary), dim=0),
            viewmats=rig.model.view,
            Ks=k[None],
            width=MOUTH_W,
            height=MOUTH_H,
            packed=False,
            eps2d=0.16,
        )
        return result[0].permute(2, 0, 1)


def face_weights(rig):
    front = rig.reference

    def region(ids, low, high):
        d = np.linalg.norm(front[:, None] - front[ids], axis=2).min(1)
        u = np.clip((high - d) / (high - low), 0, 1)
        return u * u * (3 - 2 * u)

    eyes = region(
        [7426, 7288, 7404, 11027, 6739, 7307, 4899, 1276, 1160, 1298, 1179, 611],
        0.008,
        0.022,
    )
    lips = region([10683, 10732, 12276, 4544, 4525, 4685, 12270, 10727], 0.012, 0.035)
    upper = front[[10805, 12285, 4673]].mean(0)
    lower = front[[10815, 12271, 4689]].mean(0)
    axis = (lower - upper) / max(1e-6, np.linalg.norm(lower - upper))
    pos = (front - (lower + upper) * 0.5) @ axis
    jaw = region([10805, 12285, 4673, 10815, 12271, 4689], 0.005, 0.020) * (
        np.clip((pos + 0.002) / 0.004, 0, 1) - 0.24
    )
    jaw[np.unique(rig.tri[rig.labels == 3])] = 0
    jaw[np.unique(rig.tri[(rig.labels == 4) | (rig.labels == 5)])] = 0.64
    movable = np.maximum(eyes, lips)
    movable[np.unique(rig.tri[(rig.labels > 0) & (rig.labels <= 6)])] = 1
    movable[movable < 0.02] = 0
    return movable[:, None], jaw[:, None]


class FaceMotion:
    """Transport the neutral shell with the visible moving GNM surface."""

    def __init__(self, rig):
        ids = np.unique(rig.tri[np.isin(rig.labels, (0, 1, 2, 6))])
        self.ids = torch.as_tensor(ids, device="cuda", dtype=torch.long)
        self.alpha = torch.full((len(ids),), 0.62, device="cuda")
        self.quat = F.pad(torch.zeros((len(ids), 3), device="cuda"), (1, 0), value=1)
        self.k = rig.k.clone()
        self.k[:2] *= 0.25
        self.view = rig.model.view

    def __call__(self, rest, target):
        p = tensor(rest)[self.ids]
        q = tensor(target)[self.ids]
        delta = project_points(q, self.k) - project_points(p, self.k)
        sigma = (p[:, 2:] * (6 / 1280)).expand(-1, 3).contiguous()
        layer, alpha, _ = rasterization(
            p,
            self.quat,
            sigma,
            self.alpha,
            delta * 4,
            viewmats=self.view,
            Ks=self.k[None],
            width=180,
            height=180,
            packed=False,
            eps2d=0.16,
        )
        return avg(torch.cat((layer, alpha), -1)[0].permute(2, 0, 1), 5)


def follow_face(motion, shift, coords, field):
    # The field is premultiplied. Fade out at the boundary, before division becomes unstable.
    sample = F.grid_sample(
        field[None], (coords[:360] / 360 - 1)[None], align_corners=False
    )[0].permute(1, 2, 0)
    alpha = sample[:, :, 2:]
    delta = sample[:, :, :2] / alpha.clamp_min(0.08)
    # Fade in both coordinate systems so a large tilt cannot cut the neck at the crop edge.
    y = coords[:360, :, 1:]
    neck = ease((690 - y) / 144) * ease((690 - y + motion[:360, :, 1:]) / 144)
    rigid = shift[:360]
    rigid.add_((delta - rigid).clamp(-24, 24) * neck * ease((alpha - 0.025) / 0.42))
    return motion + shift


CORNERS = [10683, 4525]


def smile_binding(model):
    h = sha256(model.face_ids.cpu().numpy().tobytes())
    h.update(model.bary.cpu().numpy().tobytes())
    return np.frombuffer(h.digest(), np.uint8).copy()


class Smile:
    def __init__(self, data, rig):
        if (
            set(data) != {"binding", "rest", "direction", "shading"}
            or any(t.dtype != torch.float32 for k, t in data.items() if k != "binding")
            or data["rest"].shape != (2, 3)
            or data["direction"].shape != (2, 3)
            or data["shading"].shape != (len(rig.face.attr),)
            or data["binding"].dtype != torch.uint8
            or not np.array_equal(data["binding"], smile_binding(rig.model))
            or data["shading"].abs().max() > 0.27
        ):
            raise ValueError("Invalid GNM cheek calibration")
        self.rest = data["rest"].numpy()
        self.direction = data["direction"].numpy()
        # The free face shader does not use the camera renderer's vitality channel (20).
        rig.face.attr[:, 17] = data["shading"].cuda()

    def strength(self, rig, vertices):
        pose = _poses(np.stack([rig.reference, vertices]), rig.head)[1]
        local = (vertices[CORNERS] - pose[:, 3]) @ pose[:, :3]
        value = ((local - self.rest) * self.direction).sum()
        return float(np.clip((value - 0.12) / 0.88, 0, 1))


class Face:
    @torch.inference_mode()
    def __init__(self, rig):
        self.movable, self.jaw = face_weights(rig)
        model = rig.model
        labels = F.one_hot(model.labels.long().clamp(0, 8), 9).float()[:, 1:7]
        faces = model.triangles[model.face_ids]
        mid = tensor(rig.frontal)[faces].mean(1)
        coords = (project_points(mid, rig.k) - tensor([142, 100])) / tensor([432, 512])
        warp = tensor(self.movable)[faces].mean(1)
        self.attr = torch.cat((rig.features, labels, coords.clamp(0, 1), warp), 1)
        self.detail = rig.net

    def deform(self, neutral, target, points, angle, k, aligned):
        delta = target - neutral[: len(target)]
        delta *= np.minimum(
            1, 0.024 / np.linalg.norm(delta, axis=1, keepdims=True).clip(1e-6)
        )
        v = neutral.copy()
        v[: len(target)] += delta if aligned else self.movable * delta
        # The inner GNM lip landmarks include tissue, the camera aperture does not.
        uv = v[[10815, 12271, 4689, 10805, 12285, 4673]] @ k.T
        uv = uv[:, :2] / uv[:, 2:]
        span = np.linalg.norm(uv[:3] - uv[3:], axis=-1).mean()
        current = 1.19 * span - 16.2 - 3 * np.sin(angle) ** 2
        gap = aperture(points).mean()
        movement = np.clip(0.75 * (gap - current) + 0.09 * gap, -3.3, 7.3)
        u = points[263] - points[33]
        down = np.array([-u[1], u[0]], "f") / max(np.linalg.norm(u), 1)
        v[:, :2] += movement * self.jaw * down * v[:, 2:] / k[0, 0]
        return v

    @torch.inference_mode()
    def raster(self, rig, vertices):
        roi = rig.region(vertices)
        model = rig.model
        v = tensor(vertices)
        m, q, sc, a, c = model._geometry(v)
        tri = v[model.triangles]
        normal = F.normalize(
            torch.linalg.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]), dim=-1
        )
        xy = normal[model.face_ids, :2] * 0.5 + 0.5
        # Re-anchor stretched offsets on the deformed lip and eyelid triangles.
        center = (model.bary[..., None] * tri[model.face_ids]).sum(1)
        out, mask, _ = rasterization(
            m.lerp(center, 0.56),
            q,
            sc.clamp(0.00016, 0.00145) * 1.12,
            a,
            torch.cat((c.lerp(model.rgb, 0.24), self.attr, xy), 1),
            viewmats=model.view,
            Ks=rig.crop[None],
            width=432,
            height=512,
            packed=False,
        )
        return roi, out, mask

    def inputs(self, out, mask):
        ch = out[0].permute(2, 0, 1)
        a = mask[0].permute(2, 0, 1)
        rgb = render_detail(self.detail, ch[:3], a, ch[3:19])
        alpha = a.clamp_min(1e-5)
        core = avg(ease((ch[19] / alpha - 0.46) / 0.51) * ease((a - 0.41) / 0.46), 19)
        inputs = torch.cat(
            (rgb / alpha, ch[:3] / alpha, ch[21:29] / alpha, ch[30:32] / alpha, core, a)
        ).clamp(0, 1)
        warp = (ch[29] / alpha).clamp(0, 1)
        coverage = avg(
            avg(warp, 9) * ease((core - 0.22) / 0.57) * ease((a - 0.08) / 0.65), 5
        )
        return inputs, coverage


def steer(angle, center, rx, ry):
    # The two surfaces share the same rest chart. Approach it continuously from either side.
    vertical = 0.54 * abs(rx) - abs(ry)
    if vertical > 0:
        return True, rx * smooth((abs(rx) - 11) / 11) * smooth(vertical / 10)
    delta = angle - center
    return False, center + delta * smooth((abs(delta) - 0.016) / 0.194) * smooth(
        -vertical / 9
    )


def frame_landmarks(points):
    if (
        points.shape != (478, 2)
        or points.dtype != np.float32
        or not np.isfinite(points).all()
        or np.abs(points).max() > 1440
    ):
        return None
    center = points[:468].mean(0)
    size = np.linalg.norm(points[:468] - center, axis=1).mean() / 100
    if not 0.25 < size < 2.1:
        return None
    # Limit changes of camera distance outside the calibrated portrait volume.
    if 0.78 <= size <= 1.05 and 210 <= center[0] <= 495 and 300 <= center[1] <= 515:
        return points
    blend = np.clip((abs(size - 0.915) - 0.135) / 0.16, 0, 1)
    target = (
        center.clip([210, 300], [495, 515]) * (1 - blend) + np.array([360, 400]) * blend
    )
    return (
        (points - center)
        * ((np.clip(size, 0.78, 1.05) * (1 - blend) + 0.93 * blend) / size)
        + target
    ).astype("f")


def expression_data(root):
    data = load_weights(root, "expression")
    shapes = {
        "samples": (740, 1006),
        "center": (1006,),
        "weights": (740, 40),
        "basis": (40, 53463),
        "mean": (53463,),
    }
    if set(data) != set(shapes) or any(
        t.shape != shapes[k] or t.dtype != torch.float32 for k, t in data.items()
    ):
        raise ValueError("Invalid GNM expression calibration")
    return {k: v.numpy() for k, v in data.items()}


def guide_binding(markers, samples):
    digest = sha256(markers.astype("f", copy=False).tobytes())
    digest.update(samples.astype("i8").tobytes())
    return np.frombuffer(digest.digest(), np.uint8).copy()


def expression_change(points, base):
    p = np.stack((points, base))

    def distance(a, b):
        return np.linalg.norm(p[:, a] - p[:, b], axis=-1)

    lids = distance([158, 159, 160, 385, 386, 387], [153, 145, 144, 380, 374, 373])
    eyes = abs(np.diff(lids.reshape(2, 2, 3).mean(-1), axis=0)).mean()
    lips = np.stack(
        (
            aperture(p).mean(-1) * 1.5,
            distance(61, 291) * 0.55,
            distance(0, 17),
            distance(0, 152) * 0.7,
        )
    )
    return float(eyes), float(abs(lips[:, 1] - lips[:, 0]).max())


class PoseHistory:
    """Track competing directions through similar profiles, including pauses and reversals."""

    def __init__(self, samples):
        self.samples = samples
        times = np.arange(samples[-1] + 2)
        self.positions = np.array([sample_index(samples, t) for t in times])
        speed = np.arange(-4, 5)[:, None]
        prev = times[None] - speed
        self.invalid = (prev < 0) | (prev >= len(times))
        self.sources = prev.clip(0, len(times) - 1)
        self.initial = 0.27 * (abs(speed) - 1) ** 2

    def advance(self, err, shift=None):
        if self.cost is None:
            score = err + self.initial
        else:
            change, jump = (7.0, 13.0) if shift is not None else (1.8, 4.2)
            cost = np.minimum(self.cost, self.cost.min(0)[None] + change)
            if shift is None:
                # A speaking head can start moving again after a pause.
                cost = np.minimum(cost, self.cost[4] + 0.08)
            carry = np.take_along_axis(cost, self.sources, axis=1) * 0.98
            if shift is not None:
                move = shift - self.shift[self.sources]
                carry += 0.01 * np.minimum((move * move).sum(2), 10)
            carry[self.invalid] = jump
            score = np.minimum(carry, jump) + err
        self.cost = score - score.min()
        self.shift = shift
        return score.argmin() % len(err)


class ExpressionGuide(PoseHistory):
    """Recognize the same skull motion with independently moving eyelids or lips."""

    def __init__(self, markers, samples, alignment):
        super().__init__(samples)
        # Remove the projected span of the calibrated GNM expression modes from both axes.
        modes = alignment.basis.reshape(40, 478, 3).transpose(0, 2, 1).reshape(120, 478)
        # Speech can move the lower face independently of the eyes.
        y = alignment.mean[:, 1]
        a = np.clip((y - y[1] + 14) / 23, 0, 1)
        modes = np.concatenate([modes, modes[-33:] * (a * a * (3 - 2 * a))])
        _, _, q = np.linalg.svd(modes.astype("d"), full_matrices=False)
        self.fixed = (np.eye(478) - q.T @ q).astype("f")
        self.markers = markers[:, :956].copy()
        keys = self.fixed @ self.markers.reshape(-1, 478, 2)
        self.motion = MotionGuide(keys.reshape(-1, 956) * 1.7, samples, limit=2.1)
        self.keys = (
            np.stack([self.motion.reference(z) for z in self.positions]).astype("d")
            / 1.7
        )
        self.norm = (self.keys * self.keys).sum(1)
        self.initial *= 0.001
        self.reset()

    def reset(self):
        self.motion.reset()
        self.cost = self.error = None
        self.fraction = 0.9
        self.active = False

    def stabilize(self, z, fixed, residual):
        x = fixed.ravel().astype("d")
        dist = np.maximum(0, (self.norm + x @ x - 2 * (self.keys @ x)) / len(x))
        k = self.advance(np.log1p(dist / 0.014))
        # Prefer continuous motion if the camera regularly falls between samples.
        ratio = dist[k] / (np.mean(residual**2) + 0.0006)
        self.fraction += 0.06 * (np.clip(ratio - 1.15, 0, 1) - self.fraction)
        phase = sample_phase(self.samples, z)
        if abs(phase - k) > 2.8 or ratio > 8:
            return z
        return sample_index(
            self.samples, phase + (k - phase) * smooth((0.36 - self.fraction) / 0.12)
        )

    def locate(self, points):
        fixed = self.fixed @ points
        z, fit = self.motion.locate(fixed * 1.7)
        base = self.motion.reference(z, self.markers).reshape(478, 2)
        residual = self.fixed @ (points - base)
        error = np.std(residual)
        if self.error is None:
            self.error = error
        self.error += 0.22 * (error - self.error)
        if not fit or self.error >= (0.41 if self.active else 0.245):
            self.active = False
            self.cost = None
            self.fraction = 0.9
            return None
        position = self.stabilize(z, fixed, residual)
        # A camera translation or zoom alone must not trigger the expression pass.
        p = points - points.mean(0)
        ref = base - base.mean(0)
        delta = p - ref * ((p * ref).sum() / max((ref * ref).sum(), 1e-6))
        ratio = (error + 0.01) / (np.sqrt(np.mean(delta**2)) + 0.01)
        eyes, lips = expression_change(points, base)
        acquire = ratio < 0.115 and error < 0.225 and (eyes > 0.6 or lips > 1.3)
        self.active = acquire or self.active and (ratio < 0.25 or error < 0.06)
        if not self.active:
            return None
        if position != z:
            eyes, lips = expression_change(
                points, self.motion.reference(position, self.markers).reshape(478, 2)
            )
        return position, *expression_blend(eyes, lips)


def expression_blend(eyes, lips):
    return smooth((eyes - 0.5) / 3.8), smooth((lips - 1) / 6)


class ExpressionPose(NamedTuple):
    vertices: np.ndarray
    eyes: float
    lips: float
    fallback: tuple | None = None


class StabilizedGuide(PoseHistory):
    """Track small changes in camera position without mixing up the two turn directions."""

    def __init__(self, markers, samples, metric=None):
        super().__init__(samples)
        self.raw = MotionGuide(markers, samples)
        keys = np.stack([self.reference(z) for z in self.positions])
        self.shapes, self.scales, self.centers = self.descriptor(keys)
        self.projection = None
        if metric is not None:
            if (
                set(metric) != {"centers", "projection", "binding"}
                or metric["projection"].dtype != torch.float32
                or metric["centers"].dtype != torch.float32
                or metric["projection"].shape != (956, 24)
                or metric["centers"].shape != (len(samples), 24)
                or not np.array_equal(
                    metric["binding"], guide_binding(markers, samples)
                )
            ):
                raise ValueError("Mismatched landmark calibration")
            self.projection = metric["projection"].numpy().astype("d")
            centers = metric["centers"].numpy().astype("d")
            self.codes = np.stack([self.reference(z, centers) for z in self.positions])
        # At acquisition prefer the shared rest pose when several face shapes are indistinguishable.
        rest = np.sqrt(((keys - keys[:1]) ** 2).mean((1, 2)))
        self.initial = 0.75 * np.minimum(rest, 1.2) + self.initial
        # The local difference separates uncorrelated detector noise from a change of expression.
        d = np.linalg.norm(keys[0, :, None] - keys[0], axis=2)
        np.fill_diagonal(d, np.inf)
        self.near = d.argmin(1)
        self.reset()

    def reference(self, z, values=None):
        result = self.raw.reference(z, values)
        return result.reshape(478, 2) if values is None else result

    @staticmethod
    def descriptor(p):
        p = p.astype("d")
        center = p.mean(-2)
        x = p - center[..., None, :]
        scale = np.linalg.norm(x, axis=(-1, -2)) / np.sqrt(956)
        if np.any(scale < 1e-4):
            raise ValueError("Degenerate camera landmarks")
        return (x / scale[..., None, None]).reshape(*scale.shape, 956), scale, center

    def reset(self):
        self.raw.reset()
        self.mismatch = 0.0
        self.shift = self.cost = self.last = self.quality = self.previous = None

    def locate(self, pts):
        f, s, c = self.descriptor(pts)
        if self.previous is not None and np.max(np.abs(f - self.previous)) < 1e-4:
            if self.cost is not None:
                self.cost[:] = self.cost.min(0)
            return self.last
        z, trust = self.raw.locate(pts)
        k, gap, loss = self.match(f, s, c)
        if self.quality is None:
            self.quality = loss
        self.quality += 0.16 * (loss - self.quality)
        level = max(self.quality, 0.5 * loss)
        t = smooth((2.72 - level) / 0.40)
        fit = np.mean((self.reference(z) - pts) ** 2) ** 0.5
        if self.last is None:
            self.mismatch = min(5, fit)
        else:
            self.mismatch = 0.855 * self.mismatch + 0.145 * min(5, fit)
        # Reacquire conservatively so an unrelated smile can't start a turn.
        if (self.last is None or self.last[1] == 0) and loss > 1.75 and gap > 0.45:
            t = 0.0
        if t and (
            trust < 1
            or z < 0
            or self.mismatch > 0.76
            or fit > max(0.7, 3 * gap)
            and gap < 0.15
        ):
            z = self.positions[k]
            trust = max(trust, t)
        self.previous = f
        self.last = z, trust
        return self.last

    def match(self, f, s, c):
        d2 = np.maximum(0, (2 - 2 / 956 * (self.shapes @ f)) * s**2)
        ratio = s / self.scales
        xy = c - (self.centers - [360, 400]) * ratio[:, None] - [360, 400]
        shift = np.column_stack([xy, (ratio - 1) * 95])
        err = 0.70 * np.log1p(d2 / 0.70) + 0.0002 * np.minimum((shift**2).sum(1), 225)
        if self.projection is not None:
            # Only challenge temporal continuity for a clear disagreement in reliable features.
            dist = np.mean((self.codes - f @ self.projection) ** 2, axis=1)
            err += 4 * np.maximum(0, np.log((dist + 0.13) / (dist.min() + 0.13)) - 0.4)
        k = self.advance(err, shift)
        r = ((self.shapes[k] - f) * s).reshape(478, 2)
        noise = 0.47 * np.mean((r - r[self.near]) ** 2)
        gap = max(d2[k] * 0.12, d2[k] - noise) ** 0.5
        pos = np.linalg.norm(shift[k, :2])
        loss = max(gap, max(0, pos - 24) * 0.29, abs(shift[k, 2]) / 2.3)
        return k, gap, loss


def hair_depth(grid, z, front):
    # Backdrop depth folds the hairline over the forehead when looking up.
    x, y = grid.unbind(-1)
    side = ease(((x - 360).abs() - 105) / 205)
    crown = ease((212 - y) / 220)
    cap = front + 0.045 * crown + 0.058 * side
    hair = torch.maximum(side, ease((240 - y) / 187))
    return z.lerp(cap, hair)


def head_shift(rig, grid, p, depth, change):
    x, y = grid.unbind(-1)
    rays = F.pad(p, (0, 1), value=1) @ rig.inv
    xyz = (rays * depth[..., None]) @ change[:, :3].T + change[:, 3]
    dx, dy = (project_points(xyz, rig.k) - p).unbind(-1)
    tx = ease(torch.where(dx < 0, 720 - x, x) / (dx.abs() * 1.25 + 24))
    # Preserve the full projected vertical displacement at the crown so lower
    # framings never leave the top hair stretched upward.
    gain = (0.9 * ease((790 - y) / 335) + 0.1 * ease((1200 - y) / 500))[..., None]
    return gain * torch.stack((dx * tx, dy), -1)


class Outline:
    """Correct projected silhouette widths without transferring any colours."""

    def __init__(self, rig):
        self.grid = rig.sampling
        self.low = rig.pixels[:848:4, ::4] + 1.5
        self.norm = tensor([360, 640])
        self.weights = tensor([0.299, 0.587, 0.114])
        self.sign = tensor([[1], [-1]])
        self.border = rig.border
        x, y = self.grid.unbind(-1)
        visible = self.border[440:555, [0, -1]].mean(0) > 0.5
        self.sleeve = (
            ease((y - 565) / 178)
            * ease(((x - 360).abs() - 177) / 105)
            * torch.where(x < 360, visible[0], visible[1])
        )
        self.light = 1 - 0.95 * F.interpolate(
            self.sleeve[None, None],
            scale_factor=2,
            mode="bilinear",
            align_corners=False,
        ).reshape(-1, 1)

    @staticmethod
    def smooth(x):
        z = F.avg_pool1d(x[None], 5, 1, 2, count_include_pad=False)
        return z.lerp(F.avg_pool1d(z, 9, 1, 4, count_include_pad=False), 0.3).clamp(
            -64, 64
        )

    def __call__(self, color, light, motion, outline, sleeve, follow):
        # Invert the projected displacements at quarter resolution.
        lum = ((color + light) @ self.weights).reshape(1280, 720)
        field = torch.cat(
            (F.avg_pool2d(lum[None], 4) * 255, F.avg_pool2d(motion.permute(2, 0, 1), 2))
        )
        p = self.low
        for _ in range(3):
            sample = F.grid_sample(
                field[None],
                (p / self.norm - 1)[None],
                padding_mode="border",
                align_corners=False,
            )[0]
            p = self.low - sample[1:].permute(1, 2, 0)
        matte = ((125 - sample[0]) / 91).clamp(0, 1)
        widths = (
            torch.stack([matte[12:, :40], matte[12:, -40:]]).reshape(2, 50, -1).sum(-1)
        )
        heights = matte[:36, 22:158].reshape(36, 34, 4).sum((0, 2))
        target = outline[:100].reshape(2, 50)
        dx = self.smooth((widths - target) * self.sign)
        dy = self.smooth((heights - outline[100:134])[None])
        x, y = (self.grid + motion).unbind(-1)
        side = (x - 360).abs()
        vx = (
            ease((side - 112 - 35 * ease((615 - y) / 140)) / 161)
            * ease((y - 69) / 124)
            * ease((1275 - y) / 265)
        )
        vy = ease((223 - y) / 132) * ease((251 - side) / 71)

        def spread(values, t):
            coords = torch.stack([t, torch.zeros_like(t)], -1)
            return F.grid_sample(
                values[:, :, None],
                coords[None],
                align_corners=False,
                padding_mode="border",
            )[0]

        left, right = spread(dx, (y - 48) / 400 - 1)
        top = spread(dy, (x - 88) / 272 - 1)[0]
        corr = torch.stack((torch.where(x < 360, left, right) * vx, 0.92 * top * vy), 2)
        # Allow previously cropped sleeves to expose the background.
        open_edge = F.interpolate(
            ease((159 - target) / 14)[None], 400, mode="linear", align_corners=False
        )
        left, right = F.pad(open_edge, (24, 216), mode="replicate")[0]
        amount = torch.where(self.grid[..., 0] < 360, left[:, None], right[:, None])
        border = self.border + (1 - self.border) * amount
        # Both views must place a partially cropped sleeve on the same contour.
        side = torch.cat((target, outline[134:].reshape(2, 16)), 1)
        full = F.interpolate(side[None], 528, mode="linear", align_corners=False)
        widths = F.pad(full, (24, 88), mode="replicate")
        delta = F.avg_pool1d(sleeve[None] - widths, 35, 1, 17, count_include_pad=False)[
            0
        ]
        x, y = self.grid.unbind(-1)
        edge = torch.where(x < 360, delta[0, :, None], -delta[1, :, None])
        dx, dy = F.interpolate(
            follow[None], (640, 360), mode="bilinear", align_corners=False
        )[0]
        dx = edge.clamp(-108, 108).lerp(dx.clamp(-100, 100), ease((y - 1104) / 315))
        flow = (motion + corr).lerp(
            torch.stack((dx, dy.clamp(-65, 65)), 2), self.sleeve[..., None]
        )
        return flow, border, light * self.light


class ExpressionRenderer:
    def load_face(self, root):
        self.face = Face(self)
        self.mesh_flow = FaceMotion(self)
        self.smile = (
            Smile(load_weights(root, "smile"), self)
            if (root / "smile.safetensors").is_file()
            else None
        )
        self.codes = expression_data(root)
        self.alignment = (
            Alignment(load_weights(root, "alignment"), self.codes, self.matrix)
            if (root / "alignment.safetensors").is_file()
            else None
        )
        self.shader = actor_shader().eval()
        self.shader.load_state_dict(load_weights(root, "actor_shader"))
        self.finish = Graph(self._finish_face)
        self.eyelids = None
        if (root / "eyelids.safetensors").is_file():
            self.eyelids = mouth_shader(32).eval()
            self.eyelids.load_state_dict(load_weights(root, "eyelids"))
            self.refine_eyes = Graph(self._refine_eyes)
        self.mouth = self.teeth = self.oral = self.lip_surface = None
        if (root / "mouth.safetensors").is_file():
            self.mouth = mouth_shader().eval()
            self.mouth.load_state_dict(load_weights(root, "mouth"))
            if (root / "enamel.safetensors").is_file():
                channels = 16
                self.enamel = mouth_shader(34).eval()
                self.enamel.load_state_dict(load_weights(root, "enamel"))
                if (root / "oral.safetensors").is_file():
                    state = load_weights(root, "oral")
                    if not np.array_equal(
                        state.pop("binding"), marker_binding(self.codes)
                    ):
                        raise ValueError("Mismatched GNM oral calibration")
                    channels = state["0.weight"].shape[1]
                    if channels not in (16, 23):
                        raise ValueError("Invalid GNM oral channels")
                    # A refit must get the same initial weights with or without a prior fit.
                    with torch.random.fork_rng(devices=[]):
                        self.oral = oral_shader(channels).cuda().eval()
                        if channels == 23 and "surface.0.weight" in state:
                            self.lip_surface = surface_shader().cuda().eval()
                            self.lip_surface.load_state_dict(
                                {
                                    k.removeprefix("surface."): state.pop(k)
                                    for k in list(state)
                                    if k.startswith("surface.")
                                }
                            )
                    self.oral.load_state_dict(state)
                self.teeth = Teeth(self, tongue=channels == 23)
            self.refine = Graph(self._refine_lips)
        self.sampling = self.pixels[::2, ::2] + 0.5
        self.jaw_motion = Graph(self._jaw_motion)

    def _finish_face(self, out, mask):
        features, coverage = self.face.inputs(out, mask)
        face = shade(self.shader, features[None])[0]
        return face, features, coverage

    def _refine_eyes(self, values):
        return (shade(self.eyelids, values) - values[:, :3]) * values[:, 31:]

    def _refine_lips(self, layer, features, guide, coverage, teeth=None):
        x = torch.cat((layer, features, guide))
        face = shade(self.mouth, x[None])[0]
        if teeth is not None:
            base = dental_base(layer, guide, teeth)
            values = torch.cat((base, features, guide, teeth[:5]))
            enamel = shade(self.enamel, values[None])[0]
            seam = avg(teeth[2:3], 3) - avg(teeth[2:3], 9)
            visible = avg(guide[:1], 5) * ease((guide[4] - 0.03) / 0.14)
            face = face.lerp(enamel, 0.35 + 0.53 * avg(guide[:1], 7))
            face = (face + 0.22 * seam * visible).clamp(0, 1)
        mouth, alpha = open_lips(layer.lerp(face, guide[-1:]), guide, coverage, teeth)
        if self.oral is not None and teeth is not None:
            values = oral_features(mouth, features, guide, teeth)
            mouth = oral_detail(self.oral, values[None])[0]
            if len(teeth) == 8:
                mouth = tongue_light(mouth, values)
                if self.lip_surface is not None:
                    patch = surface_features(mouth, values, features)
                    mouth = oral_surface(self.lip_surface, patch[None])[0]
        return mouth, alpha

    def paint(self, image, express, points, eyes=1.0, lips=1.0, *, blink_only=False):
        roi, out, mask = self.face.raster(self, express)
        layer, features, coverage = self.finish(out, mask)
        if self.eyelids is not None and points is not None and eyes:
            areas, guides = eye_guide(points, roi)
            values = torch.cat(
                (eye_pair(layer, areas), eye_pair(features, areas), tensor(guides)), 1
            )
            # Apply residuals only. At profile the two eye crops can overlap.
            for patch, (r, c) in zip(self.refine_eyes(values), areas, strict=True):
                layer[:, r, c].add_(patch)
        if self.mouth is not None and points is not None and lips:
            area, guide = mouth_guide(points, roi)
            crop = (slice(None), *area)
            dental = (self.teeth(self, express, area),) if self.teeth else ()
            mouth, alpha = self.refine(
                layer[crop], features[crop], tensor(guide), coverage[crop], *dental
            )
            layer[crop].copy_(mouth)
            coverage[crop].copy_(alpha)
        alpha = coverage.permute(1, 2, 0)
        if blink_only or eyes != 1.0 or lips != 1.0:
            mid = points[[33, 263, 61, 291], 1].mean()
            blend = ease((self.pixels[roi][..., 1:] - mid + 32) / 64)
            if blink_only and eyes:
                # The speech driver moves only the lids. Keep the brow texture stable.
                uv = points[[33, 133, 362, 263]].reshape(2, 2, 2).mean(1)
                eyes = eyes * eye_mask(tensor(uv), self.pixels[roi])[..., None]
            alpha = alpha * (eyes + (lips - eyes) * blend)
        image[roi].lerp_(layer.permute(1, 2, 0), alpha)
        if self.smile and lips:
            amount = self.smile.strength(self, express)
            if amount:
                shading = out[0, ..., 20].unsqueeze(0)
                relief = shading.lerp(avg(shading, 7), 0.65) * (1 - 0.5 * coverage)
                image[roi].add_(relief.permute(1, 2, 0), alpha=0.55 * amount * lips)

    def _jaw_motion(self, motion, field):
        return follow_face(
            motion, torch.zeros_like(motion), self.sampling + motion, field
        )

    def jaw_field(self, base, expr, points):
        field = self.mesh_flow(base, expr.vertices)
        # Transport the lips and chin before rasterization. Keep the hair and skull on the turn.
        y = self.pixels[:720:4, ::4, 1]
        field[:2].mul_(1.22 * expr.lips * ease((y - float(points[1, 1]) + 34) / 52))
        return field

    def speaking(self, rig, guided, expr, points):
        field = self.jaw_field(guided[0], expr, points)
        image = rig.layer(guided, lambda m: self.jaw_motion(m, field))
        self.paint(image, expr.vertices, points, expr.eyes, expr.lips)
        return image


class Avatar(LiveControl, ExpressionRenderer):
    @torch.inference_mode()
    def __init__(self, root, contour=False, *, camera=True):
        super().__init__(root, True, camera=camera)
        try:
            self.load_face(root)
            self.bottom = ease((1280 - self.sampling[..., 1]) / 75)
            self.move = Graph(self._reproject)
            self.outline = Graph(Outline(self)) if contour else None
            self.tilt = copy(self)
            self.tilt.load(root, "pitch")
            # Both axes meet at the same pose, including at a cropped sleeve.
            self.tilt.border = self.border
            self.tilt_values = pitch_angles(self.reference, self.tilt.path, self.skin)
            self.center = self.keys[np.argmin(abs(self.keys))]
            if (
                self.tilt.markers is None
                or self.identity != self.tilt.identity
                or not np.array_equal(self.seam, self.tilt.seam)
                or not np.all(np.diff(self.tilt_values) > 0)
                or not np.array_equal(
                    self.path[np.argmin(abs(self.keys))], self.reference
                )
                or not np.array_equal(
                    self.tilt.path[np.argmin(abs(self.tilt_values))], self.reference
                )
            ):
                raise ValueError("Mismatched GNM pitch and yaw anchors")
            self.coarse = self.shoulders.coarse
            for rig in (self, self.tilt):
                z = rig.fields["xyz"][..., 2]
                depth = hair_depth(
                    self.coarse,
                    F.avg_pool2d(z, 4),
                    z[:, 49:110, 65:114].mean((1, 2), keepdim=True),
                )
                rig.displacements = torch.cat((rig.displacements, depth[:, None]), 1)
            self.drift = Graph(self._drift)
            self.turn = TurnRig(root)
            if (
                self.turn.markers is None
                or self.turn.identity != self.identity
                or not np.array_equal(self.turn.seam, self.seam)
            ):
                raise ValueError("Mismatched GNM turn anchors")
            if not camera:
                return
            if contour:
                self.guide = MotionGuide(
                    self.turn.markers, self.turn.samples, limit=8.0
                )
            else:
                metric = (
                    load_weights(root, "guide")
                    if (root / "guide.safetensors").is_file()
                    else None
                )
                self.guide = StabilizedGuide(
                    self.turn.markers[:, :956], self.turn.samples, metric
                )
            self.expression = (
                ExpressionGuide(self.turn.markers, self.turn.samples, self.alignment)
                if self.alignment is not None
                else None
            )
            self.last_pose = None
        except Exception:
            if self.landmarks is not None:
                self.landmarks.detector.close()
            raise

    def warmup(self):
        self.turn.warmup()
        # The independent expression and guided paths use separate CUDA graphs.
        i = int(np.argmin(abs(self.keys)))
        v, pose = self.pose(i)
        points = (
            self.markers[i] if self.outline else self.markers[i, :956].reshape(478, 2)
        )
        self.render(((False, v, pose, v, np.eye(3, 4, dtype="f")), None, 0.0, points))
        if self.expression:
            self.render(
                (
                    ExpressionPose(v, 1.0, 1.0),
                    self.turn.pose(0),
                    1.0,
                    self.markers[i, :956].reshape(478, 2),
                )
            )
        self.shoulders.state = None

    def track(self, gray):
        points = self.detect(gray)
        if points is not None:
            current = self.control(
                sparse_control(gray, points, sleeves=True) if self.outline else points
            )
            if current is None:
                self.unsupported += 1
            else:
                self.last_pose = current
        elif self.expression is not None:
            self.expression.reset()
        if self.last_pose is None:
            v, pose = self.pose(int(np.argmin(abs(self.keys))))
            self.last_pose = (
                (False, v, pose, v, np.eye(3, 4, dtype="f")),
                None,
                0.0,
                None,
            )
        return self.last_pose

    def control(self, points):
        if self.outline:
            if (
                points.shape not in ((1090,), (1122,))
                or points.dtype != np.float32
                or not np.isfinite(points).all()
                or points[956:].min() < 0
                or points[956:].max() > 3200
            ):
                return None
            raw = points[:956].reshape(478, 2)
        else:
            raw = points
        p = frame_landmarks(raw)
        if p is None:
            return None
        position, trust = self.guide.locate(points[:1090] if self.outline else p)
        # At a profile turn, recentering a speaking face would move it away from the skull.
        cue = self.expression.locate(raw) if self.expression else None
        if cue is not None:
            p = raw
            position, eyes, lips = cue
            trust = 1.0
        guided = self.turn.pose(position) if trust > 0 else None
        free = None
        if trust < 1 or (cue is not None and (eyes or lips)):
            free = self.drive(p)
            if free is None:
                return None
            if cue is not None:
                # Keep the new expression in the same camera pose as the guided hair.
                v = free[3]
                m = _poses(np.stack([v, guided[0]]), self.head)[1]
                v += 0.7 * (v @ m[:, :3].T + m[:, 3] - v)
                return ExpressionPose(v, eyes, lips), guided, trust, p
        else:
            self.angle = yaw_signal(p)
        return free, guided, trust, points if self.outline else p

    def anchor(self, p, transform):
        rx, ry, _ = np.rad2deg(cv.Rodrigues(transform[:, :3])[0][:, 0])
        angle = follow_yaw(yaw_signal(p), self.angle)
        vertical, value = steer(angle, self.center, rx, ry)
        if vertical:
            v, pose = self.tilt.pose(
                np.interp(value, self.tilt_values, self.tilt.centers)
            )
        else:
            v, pose = self.pose(np.interp(value, self.keys, self.centers))
        return vertical, v, pose, angle

    def drive(self, p):
        raw = predict(self.regression, p)
        if (
            not np.isfinite(raw).all()
            or raw[:, 2].min() < 0.20
            or not 0.36 < raw[self.skin, 2].mean() < 0.72
        ):
            return None
        skin = self.skin[::4]
        transform = _poses(np.stack([self.reference, raw]), skin)[1]
        vertical, v, pose, angle = self.anchor(p, transform)
        if self.alignment is not None:
            result = self.alignment.solve(
                p, transform, expression_code(self.codes, p[None])[0]
            )
            if result is None:
                return None
            rotation, translation, code = result
            base = _poses(np.stack([self.reference, v]), self.head)[1]
            rel = rotation @ base[:, :3].T
            change = np.column_stack((rel, translation - rel @ base[:, 3]))
            local = (self.codes["mean"] + code @ self.codes["basis"]).reshape(-1, 3)
            target = local @ rotation.T + translation
        else:
            change = _poses(np.stack([v, raw]), skin)[1]
            local = canonical_face(self.codes, p[None])[0]
            target = raw.copy()
            target[: len(local)] += 0.61 * (
                local @ transform[:, :3].T + transform[:, 3] - raw[: len(local)]
            )
        neutral = v @ change[:, :3].T + change[:, 3]
        express = self.face.deform(
            neutral, target, p, angle, self.matrix, self.alignment is not None
        )
        if not np.isfinite(express).all() or express[:, 2].min() < 0.15:
            return None
        self.angle = angle
        return vertical, v, pose, express, change

    def _reproject(self, points, head, motion, change, field):
        depth = (points @ head.T)[:, :, 2]
        z = F.interpolate(
            avg(depth[None], 19)[None],
            scale_factor=2,
            mode="bilinear",
            align_corners=False,
        )[0, 0]
        depth = hair_depth(self.sampling, z, depth[49:110, 65:114].mean())
        coords = self.sampling + motion
        shift = head_shift(self, self.sampling, coords, depth, change)
        return follow_face(motion, shift, coords, field)

    def _drift(self, field, change):
        delta = head_shift(self, self.coarse, self.coarse, field[2], change)
        return field[:2] + delta.permute(2, 0, 1)

    def shell(self, head, body, motion, light):
        motion = self.move(self.points, head, motion, self.change, self.field)
        if self.outline and self.widths is not None:
            follow = self.shoulders.state[1] - self.displacements[self.idx, :2]
            motion, self.border, light = self.outline(
                self.color, light, motion, self.widths, self.sleeves[self.idx], follow
            )
        rgb, z = super().shell(head, body, motion, light)
        top = self.color.view(1280, 720, 3)[:6]
        plate = F.avg_pool1d(top.mean(0).T[None], 25, 1, 12, count_include_pad=False)[
            0
        ].T
        fg = ease((avg((z[:250] > 0.35).float()[None], 17)[0] - 0.61) / 0.34)
        rgb[:250].lerp_(plate[None], 1 - fg[..., None])
        return rgb, z

    @torch.inference_mode()
    def render(self, tracked):
        free, guided, trust, points = tracked
        speaker = None
        if isinstance(free, ExpressionPose):
            speaker = self.speaking(self.turn, guided, free, points)
            free = free.fallback
        if free is None:
            self.shoulders.state = None
            image = speaker if speaker is not None else self.turn.layer(guided)
            return rgb8(image, yuv=self.yuv)
        vertical, v, pose, express, change = free
        rig = self.tilt if vertical else self
        rig.change = tensor(change)
        rig.field = self.mesh_flow(v, express)
        if rig.outline:
            rig.widths = None
            if points is not None:
                widths = points[956:]
                if len(widths) == 134:
                    widths = np.r_[widths, widths[[49, 99]].repeat(16)]
                rig.widths = tensor(widths / 20)
                points = frame_landmarks(points[:956].reshape(478, 2))
        self.shoulders.advance(self.drift(rig.motion_field(pose), rig.change))
        i, other, mix = bracket(rig.centers, pose[0] + pose[1])
        image, _ = rig.surface(v, pose, i, pose[1], None)
        if mix > 0:
            image.lerp_(rig.surface(v, pose, other, pose[1], None)[0], mix)
        self.paint(image, express, points)
        if guided is not None:
            image.lerp_(
                speaker if speaker is not None else self.turn.layer(guided), trust
            )
        return rgb8(image, yuv=self.yuv)


class GeometryAvatar(Avatar):
    """Render a combined GNM and SMPL-X track without running the camera detector."""

    def __init__(self, root):
        super().__init__(root, camera=False)
        self.skull = MotionGuide(
            self.motion(self.turn.path), self.turn.samples, limit=1.63
        )

    def motion(self, vertices):
        # A rigid copy of the face separates head rotation from jaw and lid motion.
        transforms = _poses(
            np.concatenate([self.reference[None], vertices]), self.head
        )[1:]
        head = self.reference[self.skin[::120]] @ transforms[:, :, :3].transpose(
            0, 2, 1
        )
        p = project_points(head + transforms[:, None, :, 3], self.matrix)
        b = project_points(vertices[:, self.body[::7]], self.matrix)
        return np.concatenate([p, 0.12 * b], 1).reshape(len(vertices), -1)

    def track(self, vertices):
        guided = self.turn.track(vertices)
        error = guided[1][2]
        trust = smooth((4.0 - error) / 3.75)
        if trust == 1:
            self.skull.reset()
            self.angle = None
            return None, guided, trust, None
        transform = _poses(np.stack([self.reference, vertices]), self.head)[1]
        points = self.alignment.project(vertices, transform)
        if frame_landmarks(points) is None or vertices[:, 2].min() < 0.15:
            raise ValueError("GNM track outside portrait volume")
        z, fit = self.skull.locate(self.motion(vertices[None])[0])
        self.outside += int(error > 4 and not fit)
        free = None
        if fit == 1:
            self.angle = None
        else:
            vertical, base, pose, self.angle = self.anchor(points, transform)
            change = _poses(np.stack([base, vertices]), self.head)[1]
            free = vertical, base, pose, vertices, change
        if fit > trust:
            guided = self.turn.pose(z)
            raw = self.skull.reference(z, self.turn.markers[:, :956]).reshape(478, 2)
            uv = project_points(
                np.stack([guided[0], vertices])[:, self.alignment.indices], self.matrix
            )
            p = raw + (uv[1] - uv[0])
            strength = expression_blend(*expression_change(p, raw))
            free = ExpressionPose(vertices, *strength, free)
            points += fit * (p - points)
            trust = fit
        return free, guided if trust else None, trust, points
