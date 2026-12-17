"""Stabilize visible iris detail for a calibrated Pro portrait."""

import argparse
import json
from pathlib import Path

import cv2 as cv
import numpy as np

# Camera-left and camera-right iris centers in the original 1536 portrait crop.
EYES = [
    (
        468,
        (33, 246, 161, 160, 159, 158, 157, 173, 133, 155, 154, 153, 145, 144, 163, 7),
        159,
        145,
    ),
    (
        473,
        (
            362,
            398,
            384,
            385,
            386,
            387,
            388,
            466,
            263,
            249,
            390,
            373,
            374,
            380,
            381,
            382,
        ),
        386,
        374,
    ),
]
Y, X = np.mgrid[-24:24, -24:24].astype(np.float32)


def limit(t):
    x = np.clip(t, 0, 1)
    return x * x * (3 - 2 * x)


def refine(frame, ref, points, eye, template):
    center, outline, top, bottom = eye
    gap = np.linalg.norm(points[bottom] - points[top])
    inner, outer = points[center + 1], points[center + 3]
    radius = np.linalg.norm(inner - outer) * 0.5
    openness = limit((gap - 11) / 10)
    if openness <= 0 or not 13 < radius < 23:
        return 0.0
    px, py = points[center]
    i, j = round(float(px)), round(float(py))
    if not (24 <= i <= 1000 and 24 <= j <= 1000):
        return 0.0
    crop = frame[j - 24 : j + 24, i - 24 : i + 24]
    luminance = cv.cvtColor(crop, cv.COLOR_RGB2GRAY).astype(np.float32)
    border = points[list(outline)] - [i - 24, j - 24]
    mask = np.zeros((48, 48), np.uint8)
    cv.fillPoly(mask, [np.rint(border * 16).astype(np.int32)], 1, shift=4)
    safe = limit((cv.distanceTransform(mask, cv.DIST_L2, 5) - 1.5) / 4.0)
    # Refine the measured center from the current pupil. Never predict the gaze
    # from the source image, never move the limbus or change a lid contour.
    search = ((X + i - px) ** 2 + (Y + j - py) ** 2) < (radius * 0.41) ** 2
    darkness = np.maximum(108 - luminance, 0) ** 2 * safe * search
    mass = darkness.sum()
    if mass < 2000:
        return 0.0
    cx = (darkness * X).sum() / mass
    cy = (darkness * Y).sum() / mass
    confidence = limit((mass - 2000) / 50000) * openness
    dx = (X - cx) / radius
    dy = (Y - cy) / radius
    # Fade out before either the iris edge or the upper lashes of the reference.
    blend = limit((0.87 - np.hypot(dx, dy)) / 0.27) * safe * limit((dy + 0.42) / 0.24)
    sample = cv.remap(ref, template[0] + dx * 25, template[1] + dy * 25, cv.INTER_CUBIC)
    local = sample.astype(np.float32)
    # Preserve the local lighting. Limit the change even at the catchlight.
    target = local + cv.GaussianBlur(luminance - local, (0, 0), 6)
    change = np.clip(target - luminance, -60, 60) * blend * confidence * 0.48
    crop[:] = np.clip(
        crop.astype(np.float32) + np.rint(change[:, :, None]), 0, 255
    ).astype(np.uint8)
    return float(np.abs(change).max())


def run():
    parser = argparse.ArgumentParser()
    parser.add_argument("raw", type=Path)
    parser.add_argument("marks", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--ref", required=True)
    parser.add_argument("--eyes", required=True, help="x1:y1:x2:y2 in the reference")
    args = parser.parse_args()
    centers = np.array(args.eyes.split(":"), dtype=float).reshape(2, 2)
    if not ((centers >= 25) & (centers < 1511)).all():
        raise ValueError("Invalid iris centers")
    ref = cv.imread(args.ref, cv.IMREAD_GRAYSCALE)
    if ref is None or ref.shape != (1536, 1536):
        raise ValueError("Requires a 1536 px square reference")
    tracks = json.loads(args.marks.read_text())
    if not tracks or args.raw.stat().st_size != len(tracks) * 1024 * 1024 * 3:
        raise ValueError("Unexpected video size")
    if args.out.exists():
        raise FileExistsError(args.out)
    frames = np.memmap(args.raw, "uint8", "r", shape=(len(tracks), 1024, 1024, 3))
    changed = []
    for i, (frame, row) in enumerate(zip(frames, tracks, strict=True)):
        if abs(row["ptsUs"] - 40000 * i) > 100 or row["i"] != i:
            raise ValueError("Tracking time mismatch")
        points = np.asarray(row["xyz"], np.float32).reshape(478, 3)[:, :2] * 576 + [
            224,
            216,
        ]
        if not np.isfinite(points).all():
            raise ValueError("Invalid tracking")
        edited = frame.copy()
        changed.append(
            [refine(edited, ref, points.astype(np.float32), eye, center)
             for eye, center in zip(EYES, centers, strict=True)]
        )
        if i == 0:
            output = np.memmap(args.out, "uint8", "w+", shape=frames.shape)
        output[i] = edited
    output.flush()
    info = {
        "frames": len(changed),
        "changed": (np.array(changed) > 0.5).sum(axis=0).tolist(),
        "peak": float(np.max(changed)),
        "unchanged": [i for i, s in enumerate(changed) if max(s) < 0.5],
    }
    print(info)
    args.out.with_suffix(".json").write_text(json.dumps(info, indent=2))


if __name__ == "__main__":
    run()
