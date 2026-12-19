"""Measure 24 fps Studio v2 renders against synchronized RGB, mattes and GNM tracks."""

import argparse
import json
from contextlib import ExitStack
from pathlib import Path

import cv2 as cv
import numpy as np
import torch
from perceptual import LPIPS
from safetensors import safe_open
from safetensors.torch import load_file

from blind_gate import _motion, _splats
from detail_score import score_frame
from turn_gnm import training_indices

FRAMES = {"speech": 500, "turns": 432, "idle_expr": 472, "holdout": 408}


def evaluation_frame(role, i, turn_stride=4):
    if role == "speech":
        return i >= 288
    if role == "turns":
        return i % turn_stride != 0
    if role == "idle_expr":
        return i % 2 != 0
    return role == "holdout"


def ssim(a, b):
    def blur(x):
        return cv.GaussianBlur(x, (11, 11), 1.5)

    x, y = blur(a), blur(b)
    v = blur(a * a + b * b) - x * x - y * y
    c = blur(a * b) - x * y
    return (
        (2 * x * y + 6.5025)
        * (2 * c + 58.5225)
        / ((x * x + y * y + 6.5025) * (v + 58.5225))
    )


def velocity(a, b, grid):
    opts = {"winSize": (21, 21), "maxLevel": 2, "minEigThreshold": 0.00005}
    q, v, e = cv.calcOpticalFlowPyrLK(a, b, grid, None, **opts)
    r, w, _ = cv.calcOpticalFlowPyrLK(b, a, q, None, **opts)
    valid = (
        (v[:, 0] > 0)
        & (w[:, 0] > 0)
        & (e[:, 0] < 15)
        & (np.linalg.norm(r - grid, axis=1) < 0.9)
    )

    return q - grid, valid


def motion(a, b, masks):
    grid = np.mgrid[4:1024:8, 4:720:8][::-1].reshape(2, -1).T.astype("f")
    selected = masks["foreground"][4:1024:8, 4:720:8].ravel()
    grid = grid[selected]
    if len(grid) < 6:
        return {}
    u, m = velocity(a[0], b[0], grid)
    v, n = velocity(a[1], b[1], grid)
    rows = {}
    for name, mask in masks.items():
        valid = m & n & mask[4:1024:8, 4:720:8].ravel()[selected]
        if valid.sum() >= 6:
            rows[name] = np.stack([np.median(w[valid], 0) for w in (u, v)])
    return rows


def regions(fg, face):
    y, x = np.ogrid[:1280, :720]
    hull = np.zeros_like(fg, np.uint8)
    cv.fillConvexPoly(hull, cv.convexHull(face), 1)
    side = fg & (y >= 190) & (y < 610) & (hull == 0)
    edge = cv.morphologyEx(
        fg.astype(np.uint8), cv.MORPH_GRADIENT, np.ones((13, 13), np.uint8)
    )
    return {
        "foreground": fg,
        "face": hull > 0,
        "silhouette": edge > 0,
        "crown": fg & (y < 190),
        "sides": side,
        "tips": fg & (y >= 660) & (y < 950) & (x < 240),
        "tipsR": fg & (y >= 540) & (y < 760) & (x >= 510),
        "collar": fg & (y >= 620) & (y < 795) & (x >= 215) & (x < 540),
        "shoulderL": fg & (y >= 600) & (y < 840) & (x < 110),
        "shoulderR": fg & (y >= 600) & (y < 840) & (x >= 595),
    }


def motion_stats(motions, name):
    result = {}
    pairs = [m[name] for m in motions if name in m]
    if pairs:
        a, b = np.stack(pairs, 1)
        den = np.linalg.norm(a) * np.linalg.norm(b)
        result.update(
            valid_pairs=len(pairs),
            velocity_cosine=float((a * b).sum() / den) if den else None,
            p95_error_px_per_frame=float(
                np.percentile(np.linalg.norm(a - b, axis=1), 95)
            ),
        )

    return result


def summarize(rows, motions):
    summary = {}
    for name in sorted({k for row in rows.values() for k in row}):
        scored = {
            i: r[name]
            for i, r in rows.items()
            if name in r and r[name]["ssim"] is not None
        }
        result = {"measured": len(scored), "missing": len(rows) - len(scored)}
        summary[name] = result
        if not scored:
            continue
        scores = np.array([r["ssim"] for r in scored.values()])
        result.update(
            ssim=float(scores.mean()),
            p05=float(np.percentile(scores, 5)),
            minimum=float(scores.min()),
            worst_frame=list(scored)[scores.argmin()],
            below_090=int((scores < 0.9).sum()),
        )
        for key in ["lpips", "luma_ssim", "mae", "temporal_mae"]:
            values = [r[key] for r in scored.values() if key in r]
            if values:
                result[key] = float(np.mean(values))
        result.update(motion_stats(motions, name))
    return summary


@torch.inference_mode()
def compare(reference, video, tracks, mask, model, checkpoints, turn_stride=4):
    role = reference.stem
    n = FRAMES[role]
    trained = set()
    if role == "turns" and turn_stride == 2:
        with safe_open(model / "turn.safetensors", framework="numpy") as fields:
            names = fields.keys()
            if "samples" in names:
                trained = set(training_indices(fields.get_tensor("samples")).tolist())
    head = _splats(load_file(model / "splats.safetensors"))
    v, k = _motion(tracks, reference, head, n)
    skin = load_file(model / "live.safetensors")["skin"]
    tri, labels = head.triangles.cuda(), head.regions.cuda()
    xy = v[:, skin] @ k.transpose(1, 2)
    projected = (xy[:, :, :2] / xy[:, :, 2:]).round().int().numpy()
    lpips = LPIPS(checkpoints).cuda().eval()
    rows = {}
    motions = []
    timeline = []
    changes = []
    prev = None
    with ExitStack() as stack:
        sources = [cv.VideoCapture(str(p)) for p in (reference, video, mask)]
        for cap in sources:
            stack.callback(cap.release)
            if not cap.isOpened() or abs(cap.get(cv.CAP_PROP_FPS) - 24) > 0.001:
                raise ValueError("Expected 24 fps video")
        for i in range(n):
            images = [cap.read()[1] for cap in sources]
            if any(f is None or f.shape != (1280, 720, 3) for f in images):
                raise ValueError(f"Missing or wrong-sized frame {i}")
            frames = images[:2]
            gray = [cv.cvtColor(f, cv.COLOR_BGR2GRAY) for f in frames]
            masks = regions(images[2][:, :, 0] > 127, projected[i])
            rgb = [f.astype("f") for f in frames]
            error = rgb[1] - rgb[0]
            if prev is not None:
                last, old, prior = prev
                # Include view changes on calibration boundaries in a separate continuity test.
                timeline.append(motion(last, gray, prior))
                temp = abs(error - old).mean(2)
                patch = cv.boxFilter(temp, -1, (20, 20))
                _, peak, _, (x, y) = cv.minMaxLoc(
                    patch, mask=masks["foreground"].astype(np.uint8)
                )
                changes.append({"frame": i, "x": x, "y": y, "mae": peak})
            prev = gray, error, masks
            if i in trained or not evaluation_frame(role, i, turn_stride):
                continue
            target, pred = [
                torch.as_tensor(
                    cv.cvtColor(f, cv.COLOR_BGR2RGB), device="cuda"
                ).permute(2, 0, 1)
                / 255
                for f in frames
            ]
            row = score_frame(
                pred, target, v[i].cuda(), tri, labels, k[i].cuda(), lpips
            )
            luma_ssim = ssim(*(g.astype("f") for g in gray))
            sim = ssim(*rgb).mean(2)
            mae = np.abs(error).mean(2)
            if i - 1 in rows:
                motions.append(timeline[-1])
            for name, m in masks.items():
                if not m.any():
                    row[name] = {"ssim": None}
                    continue
                row[name] = {
                    "ssim": float(sim[m].mean()),
                    "luma_ssim": float(luma_ssim[m].mean()),
                    "mae": float(mae[m].mean()),
                }
                if i - 1 in rows:
                    row[name]["temporal_mae"] = float(temp[m].mean())
            rows[i] = row
        if any(cap.read()[0] for cap in sources):
            raise ValueError("Unexpected trailing frames")
    return {
        "role": role,
        "frames": n,
        "evaluated": len(rows),
        "turn_stride": turn_stride if role == "turns" else None,
        "training_indices": sorted(trained) if trained else None,
        "regions": summarize(rows, motions),
        "all_transitions": {
            "motion": {name: motion_stats(timeline, name) for name in masks},
            "worst_temporal_patch_20px": max(changes, key=lambda row: row["mae"]),
            "p95_temporal_patch_20px": float(
                np.percentile([row["mae"] for row in changes], 95)
            ),
        },
        "per_frame": rows,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("reference", "video", "tracks", "mask", "model", "checkpoints"):
        parser.add_argument(name, type=Path)
    parser.add_argument(
        "--turn-stride",
        type=int,
        choices=(2, 4),
        default=4,
        help="Use 2 for the turn rig (including adaptive samples), 4 for Studio camera",
    )
    cv.setNumThreads(5)
    print(json.dumps(compare(**vars(parser.parse_args())), allow_nan=False))
