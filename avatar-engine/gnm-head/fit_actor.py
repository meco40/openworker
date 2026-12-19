"""Calibrate free GNM expression and pitch control for a Studio v2 turn model."""

import argparse
from functools import partial
from pathlib import Path
from shutil import copyfile

import cv2 as cv
import numpy as np
import torch
from safetensors.numpy import save_file
from torch.nn import functional as F

from actor_gnm import (
    CORNERS,
    EYE_H,
    EYE_W,
    MOUTH_H,
    MOUTH_W,
    OUTER_LIP,
    Avatar,
    Face,
    StabilizedGuide,
    Teeth,
    actor_shader,
    canonical_face,
    dental_base,
    expression_features,
    expression_kernel,
    eye_guide,
    eye_pair,
    guide_binding,
    mouth_guide,
    mouth_shader,
    pitch_angles,
    smile_binding,
)
from calibrate_live import portrait_crop
from camera_rig import Landmarks
from fit_live import train_shader, training_set
from fit_turn import bake, capture_controls, load_raft
from landmark_fit import Alignment, fit_alignment
from learning_pack import _sha, _track
from live_shell import ease, project_points, tensor
from rig_motion import _poses
from turn_gnm import TurnRig, yaw_signal


def vertical(reference, v, skin):
    angles = pitch_angles(reference, v, skin)
    start = int(np.argmin(angles))
    stop = int(start + np.argmax(angles[start:]))
    if angles[start] > -20 or angles[stop] < 12:
        raise ValueError("Limited tilt range")
    ids = []
    for i in range(start, stop + 1):
        if abs(angles[i]) < 6:
            continue
        if not ids or angles[i] - angles[ids[-1]] >= 3.9:
            ids.append(i)
    ids = np.array(ids + [0, stop])
    order = np.unique(ids)
    order = order[np.argsort(angles[order])]
    if angles[order[-1]] - angles[order[-2]] < 2.8:
        order = np.delete(order, -2)
    if len(order) < 7:
        raise ValueError("Insufficient tilt anchors")
    print("Pitch centres", order, angles[order])
    return order


def fit_guide(video, task, samples):
    """Estimate detector noise only on the training views of the calibrated sweep."""
    rng = np.random.default_rng(5918)

    def observe(detector, gray, points):
        views = [points]
        for i in range(14):
            z = np.exp(rng.uniform(-0.041, 0.041))
            offset = rng.uniform(-16, 16, 2) + np.array([360.0, 400.0]) * (1 - z)
            matrix = np.float32([[z, 0, offset[0]], [0, z, offset[1]]])
            image = cv.warpAffine(
                gray, matrix, (720, 720), borderMode=cv.BORDER_REFLECT
            )
            if i % 4 == 0:
                x = (
                    image.astype("f") * rng.uniform(0.88, 1.10)
                    + rng.normal(0, 2, image.shape)
                    + rng.uniform(-8, 8)
                )
                image = x.clip(0, 255).astype(np.uint8)
            q = detector.detect(image)
            views.append((q - offset) / z if q is not None else points)
        return np.asarray(views, "f")

    observations = capture_controls(video, task, samples, sample=observe)
    x = StabilizedGuide.descriptor(observations)[0] * 70
    mu = x[:, 1:].mean(1)
    noise = (x[:, 1:] - mu[:, None]).reshape(-1, 956)
    # Whiten landmark errors, retaining the strongest changes between poses.
    cov = noise.T @ noise / len(noise) + 0.008 * np.eye(956)
    whiten = np.linalg.inv(np.linalg.cholesky(cov)).T
    _, _, axes = np.linalg.svd(np.diff(mu, axis=0) @ whiten, full_matrices=False)
    proj = whiten @ axes[:24].T
    return {
        "projection": (70 * proj).astype("f"),
        "centers": ((0.94 * mu + 0.06 * x[:, 0]) @ proj).astype("f"),
        "binding": guide_binding(observations[:, 0], samples),
    }


@torch.inference_mode()
def fit_smile(rig, frames, vertices, points, poses):
    """Measure changes of cheek illumination on corresponding Gaussians in idle_expr."""
    model = rig.model
    tri = model.triangles[model.face_ids]

    def project(i):
        centers = (tensor(vertices[i])[tri] * model.bary[..., None]).sum(1)
        return project_points(centers, rig.k)

    span = np.linalg.norm(vertices[:, CORNERS[1]] - vertices[:, CORNERS[0]], axis=-1)
    smile = np.argsort(span)[-8:]
    neutral = np.arange(8)
    local = (vertices[:, CORNERS] - poses[:, None, :, 3]) @ poses[:, :, :3]
    rest = local[neutral].mean(0)
    delta = local[smile].mean(0) - rest
    if np.linalg.norm(delta) < 0.005:
        raise ValueError("No visible smile in idle_expr")
    direction = delta / (delta**2).sum()

    def sample(i):
        img = cv.cvtColor(frames[i], cv.COLOR_BGR2GRAY).astype("f") / 255
        mask = np.ones_like(img, dtype=np.uint8)
        for group in (
            OUTER_LIP,
            [33, 160, 159, 158, 133, 153, 145, 144],
            [263, 387, 386, 385, 362, 380, 374, 373],
        ):
            cv.fillPoly(mask, [np.int32(points[i, group])], 0)
        cv.fillPoly(
            mask, [np.int32(cv.convexHull(points[i, [98, 97, 2, 326, 327, 1]]))], 0
        )
        distance = cv.distanceTransform(mask, cv.DIST_L2, 5)
        light = cv.GaussianBlur(img, (0, 0), 1.25)
        base = cv.GaussianBlur(img, (0, 0), 15)
        u, v = np.rint(project(i).cpu().numpy()).astype("i").T
        u, v = u.clip(0, 719), v.clip(0, 1279)
        return np.stack([light[v, u], base[v, u], distance[v, u]], -1)

    def group(indices):
        return tensor(np.stack([sample(i) for i in indices])).mean(0).T

    a, low_a, d0 = group(neutral)
    b, low_b, d1 = group(smile)
    uv = project(0) - tensor(points[0, [61, 291]].mean(0))
    x, y = uv[:, 0].abs(), uv[:, 1]
    weight = (
        ease((torch.minimum(d0, d1) - 1) / 8)
        * ease((x - 19) / 27)
        * ease((160 - x) / 42)
        * ease((y + 151) / 48)
        * ease((93 - y) / 44)
        * (model.labels == 0)
    )
    taper = torch.minimum(
        (136 - x) / 48, torch.minimum((48 - y) / 38, (y + 125) / 37)
    ).clamp(0, 1)
    direct = ((b - a) * weight).clamp(-0.26, 0.16)
    detail = ((b - a - (low_b - low_a)) * weight).clamp(-0.24, 0.14)
    return {
        "binding": smile_binding(model),
        "rest": rest,
        "direction": direction,
        "shading": (taper * direct.lerp(detail, 0.57)).cpu().numpy(),
    }


def fit_voice(points, vertices, poses, alignment, k):
    """Studio v2 GNM annotations in order of speech_motion.VISEMES, smile and blink."""
    # The neutral turn, 11 speech expressions and one blink from even idle frame 272.
    ids = np.r_[
        0,
        216 + np.array([277, 16, 32, 24, 129, 185, 36, 267, 46, 137, 204]),
        216 + 288 + 136,
    ]
    idx = alignment["indices"]
    v = vertices[ids, :17821]
    h = poses[ids]
    face = (v - h[:, None, :, 3]) @ h[:, :, :3]
    frontal = points[ids] + (
        project_points(face[:, idx], k) - project_points(v[:, idx], k)
    )
    # Separate the jaw from the eyelids, with a smooth transition at the nose.
    y = np.clip((face[0, :, 1] - face[0, idx[1], 1] + 0.026) / 0.037, 0, 1)
    w = (y * y * (3 - 2 * y))[:, None]
    data = {"binding": alignment["binding"]}
    for name, value, weight in (("shape", face, w), ("offset", frontal, w[idx])):
        x = value - value[:1]
        x[:-1] *= weight
        x[-1] *= 1 - weight
        # Coarticulation of vowels, rounded lips and labial consonants.
        for a, b, r in (
            (5, 7, 0.31),
            (6, 3, 0.18),
            (8, 9, 0.16),
            (2, 9, 0.32),
            (10, 0, 0.58),
            (9, 6, 0.58),
            (3, 8, 0.35),
            (6, 5, 0.16),
            (7, 5, 0.33),
        ):
            x[a] = (1 - r) * x[a] + r * x[b]
        data[name] = x.reshape(len(x), -1).astype("f")
    return data


def fit_expression(points, vertices, poses):
    local = (vertices - poses[:, None, :, 3]) @ poses[:, :, :3]
    flat = local[:, :17821].reshape(len(points), -1)
    mean = flat.mean(0)
    flat = (flat - mean) * 1000
    modes = np.linalg.eigh((flat @ flat.T).astype("d"))[1][:, -40:]
    basis = modes.T.astype("f") @ flat
    x = expression_features(points).astype("d")
    center = x.mean(0)
    x -= center
    weights = np.linalg.solve(expression_kernel(x, x) + 80 * np.eye(len(x)), modes)
    return {
        k: v.astype("f")
        for k, v in {
            "mean": mean,
            "basis": basis * 0.001,
            "samples": x,
            "center": center,
            "weights": weights,
        }.items()
    }


@torch.inference_mode()
def prepare(rig, frames, vertices, points, poses, code):
    face = Face(rig)
    data = torch.empty(len(frames), 512, 432, 21, device="cuda", dtype=torch.uint8)
    local = canonical_face(code, points)
    estimate = local @ poses[:, :, :3].transpose(0, 2, 1) + poses[:, None, :, 3]
    centers = []
    for n, (frame, gt) in enumerate(zip(frames, vertices, strict=True)):
        v = gt.copy()
        # Mix exact and transferred geometry so stretched eyelids and lips remain recoverable.
        if n % 4 != 3:
            v[:17821] += (estimate[n] - v[:17821]) * face.movable[:17821]
        roi, out, mask = face.raster(rig, v)
        aux, _ = face.inputs(out, mask)
        data[n, :, :, :18] = (aux.permute(1, 2, 0) * 255).round().byte()
        data[n, :, :, 18:] = torch.from_numpy(cv.cvtColor(frame[roi], cv.COLOR_BGR2RGB))
        uv = v[[7288, 1160, 12285, 12271]] @ rig.matrix.T
        uv = uv[:, :2] / uv[:, 2:] - np.array([roi[1].start, roi[0].start])
        centers.append(np.concatenate([uv[:2], uv[2:].mean(0, keepdims=True)], 0))
    return data, tensor(np.stack(centers)).long()


def crop(centers, data, frame, i, row, col, size):
    n = len(frame)
    if i % 5:
        key = 2 if i % 5 <= 2 else i % 5 - 3
        xy = (
            centers[frame, key]
            + torch.randint(-40, 41, (n, 1, 1, 2), device="cuda")
            - size // 2
        )
        u, v = xy[..., 0].clamp(0, 432 - size), xy[..., 1].clamp(0, 512 - size)
    else:
        u = torch.randint(18, 432 - size - 18, (n, 1, 1), device="cuda")
        v = torch.randint(32, 512 - size - 16, (n, 1, 1), device="cuda")
    patch = data[frame, v + row, u + col].float().permute(0, 3, 1, 2) / 255
    if i % 2:
        patch = patch.flip(3)
        patch[:, 14] = 1 - patch[:, 14]
    x, y = patch[:, :-3], patch[:, -3:]
    if i % 3:
        if i % 3 == 2:
            base = x[:, :6]
            iso = F.avg_pool2d(base, 5, 1, 2, count_include_pad=False)
            corrupt = F.interpolate(
                torch.randn(n, 1, 8, 8, device="cuda"),
                (size, size),
                mode="bilinear",
                align_corners=False,
            )
            factor = ((corrupt - 0.28) * 1.5).clamp(0, 1)
            grain = torch.randn_like(base[:, :1]) * 0.13
            gain = (
                F.interpolate(
                    torch.randn(n, 1, 4, 4, device="cuda"),
                    (size, size),
                    mode="bilinear",
                    align_corners=False,
                )
                * 0.18
            )
            x[:, :6] = (base.lerp(iso + grain + gain, factor)).clamp(0, 1)
        noisy = F.interpolate(
            torch.randn(n, 3, 6, 6, device="cuda"),
            (size, size),
            mode="bilinear",
            align_corners=False,
        )
        x[:, :6] = (x[:, :6] + noisy.repeat(1, 2, 1, 1) * 0.025).clamp(0, 1)
    w = (x[:, 16:17] * x[:, 17:18])[:, :, 6:-6, 6:-6]
    w = w * (1.0 + 3 * x[:, 6:12, 6:-6, 6:-6].sum(1, keepdim=True).clamp(0, 1))
    return x, y, w, 0.62, 0.65


def perturb_features(x, i, size, jitter):
    n = len(x)
    if i % 4 == 0:
        x[:, :21] = x[:, :21].roll((i % 7 - 3, i % 9 - 4), dims=(2, 3))
    noise = F.interpolate(
        torch.randn(n, 3, 5, 7, device="cuda"),
        (size, size),
        mode="bilinear",
        align_corners=False,
    )
    x[:, :9] = (x[:, :9] + noise.repeat(1, 3, 1, 1) * 0.025).clamp(0, 1)
    if i % 4 == 2:
        x[:, :9] = (x[:, :9] + torch.randn_like(x[:, :9]) * jitter).clamp(0, 1)


def eye_crop(data, frame, i, row, col, size):
    n = len(frame)
    if i % 2 == 0:
        frame[:4] = torch.randint(432, (4, 1, 1), device="cuda")
    u = torch.randint(3, EYE_W - size - 3, (n, 1, 1), device="cuda")
    v = torch.randint(2, EYE_H - size - 2, (n, 1, 1), device="cuda")
    patch = data[frame, v + row, u + col].float().permute(0, 3, 1, 2) / 255
    if i % 2:
        patch = patch.flip(3)
        patch[:, 17] = 1 - patch[:, 17]
        patch[:, 24] = 1 - patch[:, 24]
        patch[:, 26] = 1 - patch[:, 26]
    x, y = patch[:, :32], patch[:, -3:]
    if i % 5 != 4:
        perturb_features(x, i, size, 0.05)
    w = 0.12 + 1.6 * x[:, 31:32] + 1.8 * x[:, 21:22] + 0.9 * x[:, 22:23] * x[:, 21:22]
    return x, y, w[:, :, 6:-6, 6:-6], 0.42, 1.82


@torch.inference_mode()
def eye_data(rig, frames, markers):
    data = torch.empty(
        2 * len(frames), EYE_H, EYE_W, 35, device="cuda", dtype=torch.uint8
    )
    for i, (frame, p) in enumerate(zip(frames, markers, strict=True)):
        if i in (0, 216, 504):
            rig.angle = None
        state = rig.drive(p)
        if state is None:
            raise ValueError(f"No valid eye pose at sample {i}")
        roi, out, mask = rig.face.raster(rig, state[3])
        layer, features, _ = rig._finish_face(out, mask)
        areas, g = eye_guide(p, roi)
        target = (
            tensor(cv.cvtColor(frame[roi], cv.COLOR_BGR2RGB)).permute(2, 0, 1) / 255
        )
        batch = torch.cat(
            (
                eye_pair(layer, areas),
                eye_pair(features, areas),
                tensor(g),
                eye_pair(target, areas),
            ),
            1,
        )
        data[2 * i : 2 * i + 2] = (
            (batch.permute(0, 2, 3, 1) * 255).round().clamp(0, 255).byte()
        )
    return data


def fit_eyes(data, path):
    torch.manual_seed(716)
    net = train_shader(
        data, None, eye_crop, 10000, 0.00115, factory=partial(mouth_shader, 32)
    )
    torch.manual_seed(818)
    train_shader(data, path, eye_crop, 3700, 0.00048, factory=lambda: net, contrast=2.4)


def mouth_crop(repeats, dental, data, frame, i, row, col, size):
    n = len(frame)
    if i % 3 == 0 and repeats:
        frame[:3] = torch.randint(740, 740 + repeats, (3, 1, 1), device="cuda")
    u = torch.randint(5, MOUTH_W - size - 5, (n, 1, 1), device="cuda")
    v = torch.randint(5, MOUTH_H - size - 5, (n, 1, 1), device="cuda")
    patch = data[frame, v + row, u + col].float().permute(0, 3, 1, 2) / 255
    if i % 2:
        patch = patch.flip(3)
        patch[:, 17] = 1 - patch[:, 17]
        patch[:, 23] = 1 - patch[:, 23]
    x, y = patch[:, : 34 if dental else 29], patch[:, -3:]
    if dental:
        x[:, :3] = patch[:, 34:37]
    if i % 4 != 3:
        perturb_features(x, i, size, 0.08)
    w = (0.28 + 0.72 * x[:, 28:29] + 0.7 * x[:, 22:23] + 0.55 * x[:, 21:22])[
        :, :, 6:-6, 6:-6
    ]
    if dental:
        return x, y, w, 0.35, 1.30
    return x, y, w, 0.32, 1.05


@torch.inference_mode()
def mouth_data(avatar, frames, markers, capture, tracks):
    photos = []
    for role in ("smile_teeth", "frown", "front", "left45", "right45", "portrait_34"):
        image = capture / (role + ".png")
        if not image.exists():
            continue
        bgr = cv.imread(str(image))
        if bgr is None:
            raise ValueError(f"{role}: invalid photo")
        h, w = bgr.shape[:2]
        count, seam = _track(
            tracks / role / "tracks_gnm.safetensors",
            {"source": _sha(image), "identity": avatar.identity},
            (avatar.tri, avatar.labels),
            [w, h],
            1,
        )
        if count != 19680 or not np.array_equal(seam, avatar.seam):
            raise ValueError(f"{role}: different head or neck seam")
        crop, _ = portrait_crop(bgr)
        p = avatar.landmarks.detect(cv.cvtColor(crop, cv.COLOR_BGR2GRAY))
        if p is None:
            raise ValueError(f"{role}: no face")
        photos.append((crop, p))
    teeth = Teeth(avatar)
    data = torch.empty(
        len(frames) + len(photos),
        MOUTH_H,
        MOUTH_W,
        40,
        device="cuda",
        dtype=torch.uint8,
    )
    for n, (frame, p) in enumerate([*zip(frames, markers, strict=True), *photos]):
        if n in (0, 216, 504) or n >= len(frames):
            avatar.angle = None
        pose = avatar.drive(p)
        if pose is None:
            raise ValueError(f"Outside the calibrated camera at sample {n}")
        roi, out, mask = avatar.face.raster(avatar, pose[3])
        layer, features, _ = avatar._finish_face(out, mask)
        area, guide = mouth_guide(p, roi)
        target = tensor(cv.cvtColor(frame[roi][area], cv.COLOR_BGR2RGB)) / 255
        crop = (slice(None), *area)
        dental = teeth(avatar, pose[3], area)
        guide = tensor(guide)
        lit = dental_base(layer[crop], guide, dental)
        patches = torch.cat([layer[crop], features[crop], guide, dental, lit])
        data[n] = (
            torch.cat([patches.permute(1, 2, 0), target], 2)
            .mul(255)
            .clamp(0, 255)
            .round()
            .byte()
        )
    return data, min(3, len(photos))


def fit_features(root, frames, turns, capture, tracks, alignment):
    avatar = Avatar(root)
    marks = [turns]
    try:
        # Keep the contour cues in the same grey conversion as the live camera.
        for role, n, select in (
            ("speech", 500, range(288)),
            ("idle_expr", 472, range(0, 472, 2)),
        ):
            points = capture_controls(
                capture / (role + ".mp4"), root / "face_landmarker.task", select, n
            )
            marks.append(points[:, :956].reshape(-1, 478, 2))
        torch.manual_seed(715)
        marks = np.concatenate(marks)
        data, repeats = mouth_data(avatar, frames, marks, capture, tracks)
        avatar.alignment = Alignment(
            {k: torch.from_numpy(v) for k, v in alignment.items()},
            avatar.codes,
            avatar.matrix,
        )
        eyes = eye_data(avatar, frames, marks)
    finally:
        avatar.landmarks.detector.close()
    del avatar
    for name, channels in (("mouth", 29), ("enamel", 34)):
        torch.manual_seed(715)
        train_shader(
            data,
            root / f"{name}.safetensors",
            partial(mouth_crop, repeats, name == "enamel"),
            9400,
            0.00115,
            factory=partial(mouth_shader, channels),
        )
    del data
    fit_eyes(eyes, root / "eyelids.safetensors")


def fit(root, capture, tracks, hair, output, raft=None):
    if output.exists():
        raise FileExistsError(output)
    rig = TurnRig(root, learning=True)
    rig.load(root)
    clips, k, _ = training_set(capture, tracks, (rig.tri, rig.labels), turn_step=2)
    views, v = clips["turns"]
    even = rig.samples % 2 == 0
    if (
        rig.markers is None
        or not np.array_equal(v, rig.path[even])
        or not np.array_equal(k, rig.matrix)
    ):
        raise ValueError("Mismatched Studio v2 turns")
    hair = np.load(hair, allow_pickle=False)
    if hair.shape != (3, 320, 180) or not np.isfinite(hair).all():
        raise ValueError("Invalid hair calibration")
    chosen = vertical(rig.reference, v, rig.skin)
    samples = rig.samples
    markers = rig.markers[even]
    identity, seam = rig.identity, rig.seam
    rig.load(root, "yaw")
    neutral = np.argmin(abs(yaw_signal(rig.markers[:, :956].reshape(-1, 478, 2))))
    if (
        not np.array_equal(rig.path[neutral], rig.reference)
        or rig.identity != identity
        or not np.array_equal(rig.seam, seam)
    ):
        raise ValueError("Mismatched yaw calibration")
    raft = load_raft(raft) if raft else None
    detector = Landmarks(root / "face_landmarker.task")
    frames = list(views)
    landmarks = list(markers[:, :956].reshape(-1, 478, 2))
    try:
        for role in ("speech", "idle_expr"):
            for frame in clips[role][0]:
                p = detector.detect(cv.cvtColor(frame, cv.COLOR_BGR2GRAY))
                if p is None:
                    raise ValueError(f"No landmarks in {role} at sample {len(frames)}")
                frames.append(frame)
                landmarks.append(p)
    finally:
        detector.detector.close()
    points = np.stack(landmarks)
    vertices = np.concatenate(
        [clips[role][1] for role in ("turns", "speech", "idle_expr")]
    )
    poses = _poses(vertices, rig.head)
    code = fit_expression(points, vertices, poses)
    alignment = fit_alignment(points, vertices, poses, code, rig.tri, rig.labels, k)
    idle = slice(len(views) + len(clips["speech"][0]), None)
    smile = fit_smile(rig, frames[idle], vertices[idle], points[idle], poses[idle])
    output.mkdir()
    save_file(code, output / "expression.safetensors")
    save_file(
        fit_voice(points, vertices, poses, alignment, k), output / "voice.safetensors"
    )
    guide = fit_guide(capture / "turns.mp4", root / "face_landmarker.task", samples)
    save_file(guide, output / "guide.safetensors")
    bake(
        rig,
        [views[i] for i in chosen],
        v[chosen],
        hair,
        identity,
        seam,
        output / "pitch.safetensors",
        raft,
        markers[chosen],
        True,
        rig.fields["rgb"][neutral],
    )
    del raft
    torch.manual_seed(110)
    data, centers = prepare(rig, frames, vertices, points, poses, code)
    train_shader(
        data,
        output / "actor_shader.safetensors",
        partial(crop, centers),
        10500,
        0.00115,
        factory=actor_shader,
    )
    for name in (
        "face_landmarker.task",
        "live.safetensors",
        "detail.safetensors",
        "shader.safetensors",
        "splats.safetensors",
        "turn.safetensors",
        "turn_shader.safetensors",
        "yaw.safetensors",
    ):
        copyfile(root / name, output / name)
    del rig, data
    fit_features(output, frames, points[:216], capture, tracks, alignment)
    save_file(alignment, output / "alignment.safetensors")
    save_file(smile, output / "smile.safetensors")
    print("Model ready", output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("root", "capture", "tracks", "hair", "output"):
        parser.add_argument(name, type=Path)
    parser.add_argument("--raft", type=Path)
    cv.setNumThreads(5)
    fit(**vars(parser.parse_args()))
