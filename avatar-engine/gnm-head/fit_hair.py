"""Reconstruct hair from calibrated Studio v2 turn views and their local motion."""

import argparse
from pathlib import Path

import cv2 as cv
import numpy as np
import torch
from safetensors.torch import save
from torch.nn import functional as F

from learning_pack import _sha
from live_gnm import load_weights
from live_shell import avg, ease, tensor
from strand_gnm import chart_id
from turn_gnm import TurnRig, bracket, motion_track, upscale


def hair_mask(rgb, face):
    """Dark locks with warm highlights, cool black shirt, grey studio backdrop."""
    x = torch.arange(180, device=rgb.device) * 4 + 1.5
    y = torch.arange(320, device=rgb.device)[:, None] * 4 + 1.5
    r, g, b = F.avg_pool2d(rgb.permute(2, 0, 1) * 255, 4)
    dark = ease((109 - g) / 38) * ease((21 - r + g) / 13)
    warm = ease((avg((r - b)[None], 5)[0] + 3) / 6)
    neck = ease((y - 540) / 120)
    side = torch.maximum(ease((x - 470) / 75), ease((319 - x) / 64))
    tips = ease((1040 - y) / 110) * ease((265 - x) / 68)
    cover = torch.maximum(ease((755 - y) / 98) * side, tips)
    raw = dark * (1 - neck + neck * cover * warm) * (1 - face)
    return avg(F.max_pool2d(avg(raw[None], 3), 5, 1, 2), 5)[0].clamp(0, 1)


def depth_fit(points, poses, weight, k, residual):
    """One regularized Gauss-Newton step on depth along each camera ray."""
    rot, trans = poses[..., :3], poses[..., 3]
    rays = points[..., :3] / points[..., 2:3]
    moved = rays.reshape(-1, 3) @ rot.transpose(-1, -2)
    q = moved.view(2, -1, *rays.shape) * points[..., 2:3] + trans[:, :, None, None]
    q = q[1].lerp(q[0], weight)
    t = trans[1, :, None, None].lerp(trans[0, :, None, None], weight)
    # d(project(R * ray * z + t))/dz. Pure rotation supplies no depth evidence.
    jac = (q[..., :2] / q[..., 2:] * t[..., 2:] - t[..., :2]) * k[0, 0]
    jac = jac / (points[..., 2:3] * q[..., 2:])
    delta = residual.float().permute(0, 2, 3, 1)
    confidence = 1 / (1 + delta.square().sum(-1) / 64)
    num = (confidence * (delta * jac).sum(-1)).sum(0)
    den = (confidence * jac.square().sum(-1)).sum(0)
    num, den = avg(torch.stack([num, den]), 7)
    return (num / (den + 40000)).clamp(-0.026, 0.026)


def views(rig, reference, track, indices):
    vertices, _ = motion_track(
        track,
        (rig.tri, rig.labels),
        rig.matrix,
        rig.identity,
        rig.seam,
        _sha(reference),
    )
    if len(vertices) != 432 or not np.array_equal(vertices[rig.samples], rig.path):
        raise ValueError("Mismatched GNM training views")
    if rig.markers is None:
        raise ValueError("Missing GNM calibration markers")
    cap = cv.VideoCapture(str(reference))
    try:
        if not cap.isOpened() or abs(cap.get(cv.CAP_PROP_FPS) - 24) > 0.001:
            raise ValueError("Expected 24 fps video")
        previous = -1
        for c in indices:
            # Never decode withheld frames between the measured GNM poses.
            frame = rig.samples[c]
            for _ in range(previous + 1, frame):
                if not cap.grab():
                    raise ValueError("Truncated recording")
            previous = frame
            ok, image = cap.read()
            if not ok or image.shape != (1280, 720, 3):
                raise ValueError("Invalid training view")
            yield c, image
    finally:
        cap.release()


def cells(image):
    h, w = image.shape
    return image.view(h // 4, 4, w // 4, 4).transpose(1, 2).reshape(h // 4, w // 4, 16)


def outside_face(points):
    # Keep an eight-pixel guard around the projected head, then taper over 24 px.
    outside = np.ones((320, 180), np.uint8)
    cv.fillConvexPoly(outside, cv.convexHull((points / 4).astype("i")), 0)
    distance = cv.distanceTransform(outside, cv.DIST_L2, 5)
    return ((distance - 2) / 6).clip(0, 1)


def transfer(rig, error, i, j):
    """Sample the measured view back on the two contributing hair lattices."""
    rig.bind(rig.fields, i)
    rig.idx = i
    k = j - np.clip(rig.centers[i] - 3, 0, rig.n - 7)
    if not 0 <= k < 7:
        raise ValueError("View outside the calibrated hair interval")
    head, body = tensor(rig.transform[i][:, k])
    flow = rig.project(head, body).permute(2, 0, 1) + rig.hair.residual[k]
    xy = rig.pixels + 0.5 + upscale(flow, (1280, 720))
    delta = F.grid_sample(
        error[None, None],
        (xy / tensor([360, 640]) - 1)[None],
        padding_mode="border",
        align_corners=False,
    )[0, 0]
    matte = F.interpolate(
        rig.hair.strength[None, None],
        scale_factor=4,
        mode="bilinear",
        align_corners=False,
    )[0, 0]
    return cells(delta.clamp(-20, 20) * matte * 4)


@torch.inference_mode()
def refit(model, reference, track, output):
    if output.exists():
        raise FileExistsError(output)
    rig = TurnRig(model)
    if rig.hair is None:
        raise ValueError("Missing GNM hair calibration")
    update = torch.zeros_like(rig.hair.detail, dtype=torch.float16)
    weight = torch.zeros(len(rig.centers), device="cuda")
    for j, image in views(rig, reference, track, range(rig.n)):
        rendered = rig.layer(rig.pose(j))
        target = tensor(cv.cvtColor(image, cv.COLOR_BGR2RGB))
        error = (target - rendered * 255) @ rig.luma
        first, second, mix = bracket(rig.centers, j)
        for i, w in ((first, 1 - mix), (second, mix)):
            if w > 0 and i != 0:  # Preserve the frontal speech anchor.
                update[i].add_(transfer(rig, error, i, j), alpha=w)
                weight[i] += w
    update.div_(weight.clamp_min(1)[:, None, None, None])
    state = load_weights(model, "turn_hair")
    points = rig.markers[rig.centers, :956].reshape(-1, 478, 2)
    guard = tensor(np.stack([outside_face(p) for p in points]))
    update.mul_(guard[..., None])
    detail = rig.hair.detail + 0.48 * update
    state["detail"] = (
        detail[rig.hair.mask > 0].round().clamp(-127, 127).to(torch.int8).cpu()
    )
    with output.open("xb") as f:
        f.write(save(state))


@torch.inference_mode()
def fit(model, reference, track, output):
    if output.exists():
        raise FileExistsError(output)
    rig = TurnRig(model, use_hair=False)
    masks, depths, details = [], [], []
    for i, (c, image) in enumerate(views(rig, reference, track, rig.centers)):
        face = np.zeros((320, 180), "f")
        points = rig.markers[c, :956].reshape(-1, 2)
        cv.fillConvexPoly(face, cv.convexHull((points / 4).astype("i")), 1)
        face = cv.erode(face, np.ones((13, 13), "uint8"))
        rendered = rig.layer(rig.pose(c))
        mask = hair_mask(rig.color.view_as(rendered), tensor(face))
        depth = depth_fit(
            rig.points,
            tensor(rig.transform[i]),
            rig.weight,
            rig.k,
            rig.fields["res"][i],
        )
        depth = (depth * mask * 4000).round().to(torch.int8)
        target = tensor(cv.cvtColor(image, cv.COLOR_BGR2RGB))
        error = (target - rendered * 255) @ rig.luma
        matte = F.interpolate(
            mask[None, None], scale_factor=4, mode="bilinear", align_corners=False
        )[0, 0]
        # Fit one signed luminance residual per hair Gaussian, no second RGB plate.
        detail = (error * matte * (4 * 0.68)).round().clamp(-127, 127).to(torch.int8)
        mask = (mask * 255).round().byte()
        details.append(cells(detail)[mask > 0])
        masks.append(mask)
        depths.append(depth)
    data = {
        "anchors": torch.from_numpy(np.stack(list(map(chart_id, rig.base)))),
        "mask": torch.stack(masks).cpu(),
        "depth": torch.stack(depths).cpu(),
        "detail": torch.cat(details).cpu(),
    }
    blob = save(data)
    with output.open("xb") as f:
        f.write(blob)
    print(
        len(masks),
        "views,",
        data["detail"].numel(),
        "hair samples,",
        len(blob),
        "bytes",
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("model", "reference", "track", "output"):
        parser.add_argument(name, type=Path)
    cv.setNumThreads(3)
    fit(**vars(parser.parse_args()))
