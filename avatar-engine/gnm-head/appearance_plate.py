"""Preserve training footage outside the driven GNM face. No holdout RGB input."""

import argparse
import hashlib
import json
import subprocess
from pathlib import Path

import cv2
import numpy as np
from plate_motion import select_motion
from safetensors import safe_open

SIZE = (720, 1280)


def _track(path):
    with safe_open(path, framework="numpy") as f:
        names = ("vertices", "triangles", "regions", "K", "frameIndex", "size")
        track = {k: f.get_tensor(k) for k in names}
        track.update(f.metadata())
    n = len(track["vertices"])
    if (
        not 1 <= n <= 720
        or not np.array_equal(track["frameIndex"], np.arange(n))
        or not np.array_equal(track["size"], SIZE)
        or not np.isfinite(track["vertices"]).all()
        or (track["vertices"][:, :, 2] <= 0).any()
        or not np.isfinite(track["K"]).all()
    ):
        raise ValueError("Invalid GNM motion")
    return track


def _project(xyz, k):
    uv = xyz @ k.T
    return uv[:, :2] / uv[:, 2:]


def _similarity(target, source):
    a, b = target.mean(0), source.mean(0)
    x, y = (target - a).T
    u, v = (source - b).T
    norm = (x * x + y * y).sum()
    c = (x * u + y * v).sum() / norm
    s = (x * v - y * u).sum() / norm
    rotation = np.float32([[c, -s], [s, c]])
    if not 0.6 < np.linalg.det(rotation) < 1.7:
        raise ValueError("Incompatible framing")
    return np.column_stack((rotation, b - rotation @ a))


def _plate(image, matrix, start, grid):
    # Fade the displacement at the shoulders before sampling outside the frame.
    x, y = grid
    a, b = matrix
    width = image.shape[1]
    edge = np.minimum(x, width - 1 - x)
    side = np.clip((edge - 0.08 * width) / (0.18 * width), 0, 1)
    end = min(len(image) - 1, start + 200)
    t = np.clip((end - y[:end]) / max(1, end - start), 0, 1)
    t = t * t * (3 - 2 * t) * (side * side * (3 - 2 * side))
    xx = x + t * ((a[0] - 1) * x + a[1] * y[:end] + a[2])
    yy = y[:end] + t * (b[0] * x + (b[1] - 1) * y[:end] + b[2])
    plate = image.copy()
    plate[:end] = cv2.remap(
        image, xx, yy, cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE
    )
    return plate


def _compose(plate, face, points, *, keep_hair=False):
    hull = cv2.convexHull(np.rint(points).astype(np.int32))
    x, y, w, h = cv2.boundingRect(hull)
    if w < 40 or h < 40:
        raise ValueError("Face too small")
    x, y = max(x - 2, 0), max(y - 2, 0)
    roi = np.s_[y : y + h + 4, x : x + w + 4]
    bg = plate[roi]
    mask = np.zeros(bg.shape[:2], np.uint8)
    cv2.fillConvexPoly(mask, hull - np.int32([x, y]), 1)
    distance = cv2.distanceTransform(mask, cv2.DIST_L2, 5)
    width = max(10, 0.09 * w)
    amt = np.clip(distance / width, 0, 1)[:, :, None]
    amt = amt * amt * (3 - 2 * amt)
    if keep_hair:
        # A turned temple can expose bright decoder pixels behind dark curls.
        # Only protect the outer band. Eyes, eyebrows and mouth stay with GNM.
        light = cv2.GaussianBlur(bg.max(axis=2), (9, 9), 2)
        hair = np.clip((95.0 - light) / 42, 0, 1)
        rim = np.clip((1.65 * width - distance) / (0.55 * width), 0, 1)
        amt *= (1 - hair * rim)[:, :, None]
    # No plate colour is sampled inside the expression region.
    bg[:] = np.rint(face[roi] * amt + bg * (1 - amt)).astype(np.uint8)


def _read(path):
    cap = cv2.VideoCapture(str(path))
    if not cap.isOpened() or abs(cap.get(cv2.CAP_PROP_FPS) - 24) > 1e-4:
        raise ValueError("Expected 24 fps video")
    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                return
            if frame.shape != (SIZE[1], SIZE[0], 3):
                raise ValueError("Expected native studio dimensions")
            yield frame
    finally:
        cap.release()


def render(clip, learning, motion, rendered, head_model, output):
    from gnm.shape import gnm_numpy

    cv2.setNumThreads(3)
    source, target = _track(learning), _track(motion)
    with clip.open("rb") as f:
        digest = hashlib.file_digest(f, "sha256").hexdigest()
    if (
        clip.name != "turns.mp4"
        or digest != source["source"]
        or digest == target["source"]
        or source["identity"] != target["identity"]
        or not all(
            np.array_equal(source[k], target[k]) for k in ("triangles", "regions")
        )
    ):
        raise ValueError(
            "Expected independent training turns and matching frozen GNM topology"
        )
    model = gnm_numpy.GNM.from_custom_file(head_model)
    face = np.flatnonzero(model.vertex_group_mask("hockey_mask"))
    stable = np.flatnonzero(
        model.vertex_group_mask("nose_region")
        | model.vertex_group_mask("left_orbital_region")
        | model.vertex_group_mask("right_orbital_region")
    )
    ids, _, errors = select_motion(
        source["vertices"], target["vertices"], source["triangles"], source["regions"]
    )
    keep = set(ids)
    bank = {i: im for i, im in enumerate(_read(clip)) if i in keep}
    if set(bank) != keep:
        raise ValueError("Short training video")
    output.mkdir(parents=True)
    grid = (
        np.arange(SIZE[0], dtype=np.float32)[None, :],
        np.arange(SIZE[1], dtype=np.float32)[:, None],
    )
    cmd = [
        "ffmpeg",
        "-v",
        "error",
        "-n",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "bgr24",
        "-s",
        "720x1280",
        "-r",
        "24",
        "-i",
        "-",
        "-protocol_whitelist",
        "file",
        "-i",
        str(rendered),
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c:v",
        "libx264",
        "-preset",
        "fast",
        "-crf",
        "13",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        "-c:a",
        "copy",
        str(output / "hybrid.mp4"),
    ]
    with subprocess.Popen(cmd, stdin=subprocess.PIPE) as encoder:
        with encoder.stdin:
            for i, (src, image) in enumerate(zip(ids, _read(rendered), strict=True)):
                a = _project(source["vertices"][src], source["K"][src])
                b = _project(target["vertices"][i], target["K"][i])
                transform = _similarity(b[stable], a[stable])
                points = b[face]
                plate = _plate(bank[src], transform, int(points[:, 1].max()), grid)
                _compose(plate, image, points)
                encoder.stdin.write(plate.tobytes())
        if encoder.wait():
            raise RuntimeError("Hybrid encode failed")
    report = {
        "frames": len(ids),
        "source": clip.name,
        "indices": ids.tolist(),
        "medianFitMm": float(1000 * np.median(errors)),
        "maxFitMm": float(1000 * errors.max()),
    }
    (output / "motion.json").write_text(json.dumps(report, allow_nan=False))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("clip", "learning", "motion", "rendered", "head_model", "output"):
        parser.add_argument("--" + key, type=Path, required=True)
    render(**vars(parser.parse_args()))
