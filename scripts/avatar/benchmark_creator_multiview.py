"""Local multi-view reference benchmark. No output media or production updates."""
import argparse
import hashlib
import json
import math
import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import torch

from creator_neural_renderer import Renderer, content_masks, error, media_tensor, reference
from creator_renderer_data import (appearance, frame_digest, json_out, require,
                                   valid_subject, validate_holdout)


def profile(xy):
    """Geometry only; coordinates relative to the line between outer eyes."""
    eyes = xy[:, 3] - xy[:, 0]
    span = np.linalg.norm(eyes, axis=1)
    x = eyes / span[:, None]
    y = np.stack((-x[:, 1], x[:, 0]), axis=-1)
    mid = (xy[:, 0] + xy[:, 3]) / 2
    nose = xy[:, 8] - mid
    jaw = xy[:, 17] - xy[:, 16]
    left = np.linalg.norm(xy[:, 1] - xy[:, 0], axis=1)
    right = np.linalg.norm(xy[:, 3] - xy[:, 2], axis=1)
    camera_scale = np.log(span)
    return np.stack(((nose * x).sum(axis=1) / span,
                     (nose * y).sum(axis=1) / span,
                     (left - right) / np.maximum(left + right, 1e-4),
                     np.log(np.maximum(0.01, np.abs((jaw * y).sum(axis=1) / span))),
                     camera_scale), axis=1)


def distances(rows, centers):
    return ((rows[:, None] - np.asarray(centers)[None]) ** 2).sum(axis=2)


def anchors(fitting, fixed, count):
    """Select farthest useful views after including the declared fixed views."""
    extended = [row for row in fixed]
    indices = []
    remaining = np.ones(len(fitting), dtype=bool)
    while len(extended) < count:
        distance_to_bank = distances(fitting, extended).min(axis=1)
        index = int(np.argmax(np.where(remaining, distance_to_bank, -1)))
        if not remaining[index] or distance_to_bank[index] < 0.35 ** 2:
            break
        remaining[index] = False
        extended.append(fitting[index])
        indices.append(index)
    return indices


def blend_weights(distance, times, stabilize=True):
    score = np.exp(-(distance - distance.min(axis=1, keepdims=True)) / (2 * 0.65 ** 2))
    if score.shape[1] > 2:
        # Simple soft top-two choice. Do not mix every texture at every frame.
        selected = np.argsort(-score, axis=1, kind="stable")[:, :2]
        keep = np.zeros_like(score, dtype=bool)
        np.put_along_axis(keep, selected, True, axis=1)
        score = np.where(keep, score, 0)
    score /= score.sum(axis=1, keepdims=True)
    if stabilize:
        for i in range(1, len(times)):
            gap = times[i] - times[i-1]
            if 0 < gap <= 250_000:
                alpha = -math.expm1(-gap / 110_000)
                score[i] = score[i-1] * (1 - alpha) + score[i] * alpha
    return score.astype(np.float32)


def frame_anchors(train, args, data, manual=()):
    inputs = [clip.pixels() for clip in train]
    first = (inputs[0], train[0].xy)
    image, control, _, _ = reference(args, data.side, data.subject, first)
    bank = [(image, control)]
    source_clip = ["fit-01-neutral"]
    neutral_index = int(np.argmin(np.abs(train[0].xy - control.cpu().numpy()).max(axis=(1, 2))))
    references = [{"source": "fitting", "clip": 1, "frame": neutral_index}]
    photo_fingerprints = set()
    photos = []
    for i, (raw, registered) in enumerate(manual):
        ref_args = SimpleNamespace(device=args.device, reference_rgb=raw, reference_poses=registered)
        image, control, _, _ = reference(ref_args, data.side, data.subject)
        signature = hashlib.sha256(raw.read_bytes()).hexdigest()
        if signature not in photo_fingerprints:
            photo_fingerprints.add(signature)
            photos.append((i, image, control))
    # Explicit prepared photos may be pinned in a private bench, but the
    # renderer never promotes the plan to a live project reference.
    pinned = set(getattr(args, "pin_photo", ()))
    require(pinned.issubset({i+1 for i, _, _ in photos}),
            "Pinned photo missing from unique validated candidates")
    require(len(pinned) < args.views, "Not enough bank slots after pinning")
    available = []
    for i, image, pose in photos:
        if i+1 in pinned:
            bank.append((image, pose))
            source_clip.append(f"manual-{i+1:02}")
            references.append({"source": "manual", "order": i+1, "pinned": True})
        else:
            available.append((i, image, pose))
    fit_controls = np.concatenate([clip.xy for clip in train])
    views = profile(fit_controls)
    # Camera distance matters only modestly after geometric registration.
    spread = np.maximum(np.percentile(views, 90, axis=0) - np.percentile(views, 10, axis=0),
                        [0.09, 0.12, 0.25, 1.0, 0.30])
    scale = np.asarray([1.00, 0.7, 0.50, 0.13, 0.24]) / spread
    bias = np.median(views, axis=0)
    fixed = (profile(np.stack([pose.cpu().numpy() for _, pose in bank])) - bias) * scale
    lookup = [(clip, frame) for clip, ids in enumerate(inputs) for frame in range(len(ids))]
    candidates = np.concatenate([fit_controls] + [pose.cpu().numpy()[None] for _, _, pose in available])
    normalized = (profile(candidates) - bias) * scale
    indices = anchors(normalized, fixed, args.views)
    for index in indices:
        if index < len(lookup):
            clip, frame = lookup[index]
            bank.append((media_tensor(inputs[clip][frame:frame+1], args.device),
                         torch.as_tensor(train[clip].xy[frame], device=args.device)))
            source_clip.append(f"fit-{clip+1:02}")
            references.append({"source": "fitting", "clip": clip+1, "frame": frame})
        else:
            i, image, pose = available[index - len(lookup)]
            bank.append((image, pose))
            source_clip.append(f"manual-{i+1:02}")
            references.append({"source": "manual", "order": i+1})
    centers = (profile(np.stack([pose.cpu().numpy() for _, pose in bank])) - bias) * scale
    return bank, centers, bias, scale, inputs, source_clip, photo_fingerprints, references


def predict(renderer, xy, bank, weights):
    output = None
    single = None
    for i, (image, control) in enumerate(bank):
        grid, _ = renderer.geometry(xy, control)
        frames = renderer.sample(image, grid)
        if i == 0:
            single = frames
        part = frames * weights[:, i, None, None, None]
        output = part if output is None else output + part
    return single, output


@torch.inference_mode()
def benchmark(data, args, inner_index, manual=()):
    outer = data.train
    learning = [clip for i, clip in enumerate(outer) if i != inner_index]
    inner = outer[inner_index]
    # The bank is fixed before the inner-check pose/pixels are consumed. The
    # original dataset test slot is never included in either role.
    bank, centers, bias, scale, inputs, origin, bank_rgb, _ = frame_anchors(learning, args, data, manual)
    truth_pixels = inner.pixels()
    validate_holdout(inputs, truth_pixels)
    require(not bank_rgb or all(frame_digest(frame) not in bank_rgb for frame in truth_pixels),
            "An explicit reference duplicates an inner-check frame")
    distance = distances((profile(inner.xy) - bias) * scale, centers)
    raw = blend_weights(distance, inner.times, stabilize=False)
    weights = blend_weights(distance, inner.times)
    renderer = Renderer(data.side).to(args.device).eval()
    scores = [{"face": [], "mouth": [], "temporal": []} for _ in range(2)]
    previous = [None, None]
    for start in range(0, len(inner.times), 4):
        subset = slice(start, start + 4)
        xy = torch.as_tensor(inner.xy[subset], device=args.device)
        truth = media_tensor(truth_pixels[subset], args.device)
        face, mouth = content_masks(xy, data.side)
        w = torch.as_tensor(weights[subset], device=args.device)
        for i, result in enumerate(predict(renderer, xy, bank, w)):
            scores[i]["face"].extend(error(result, truth, face).tolist())
            scores[i]["mouth"].extend(error(result, truth, mouth).tolist())
            residual = result - truth
            times = inner.times[subset]
            masks = face
            if previous[i] is not None:
                last, previous_mask, before = previous[i]
                residual = torch.cat((last, residual))
                masks = torch.cat((previous_mask, masks))
                times = (before, *times)
            previous[i] = residual[-1:], masks[-1:], times[-1]
            use = torch.as_tensor(np.diff(times) <= 250_000, device=args.device)
            keep = torch.minimum(masks[:-1], masks[1:])
            delta = error(residual[1:], residual[:-1], keep)
            scores[i]["temporal"].extend(delta[use].tolist())
    single, multi = [{key: float(np.mean(value)) if value else None
                      for key, value in score.items()} for score in scores]
    variation = lambda w: float(np.abs(np.diff(w, axis=0)).sum(axis=1).mean())
    return {
        "innerFitClip": inner_index + 1, "frames": len(inner.times),
        "bankViews": len(bank), "referenceOrigins": origin,
        "single": single, "multiview": multi, "hardSwitchesWithoutSmoothing":
        int(np.count_nonzero(np.diff(raw.argmax(axis=1)))),
        "hardSwitchesWithSmoothing": int(np.count_nonzero(np.diff(weights.argmax(axis=1)))),
        "rawWeightVariation": variation(raw), "smoothedWeightVariation": variation(weights),
        "wins": (multi["face"] < single["face"] and multi["mouth"] < single["mouth"] and
                 multi["temporal"] is not None and
                 multi["temporal"] <= single["temporal"] * 1.15 + 0.0002),
        "meaningfulWin": (multi["face"] <= 0.99 * single["face"] and
                          multi["mouth"] <= 0.99 * single["mouth"] and
                          multi["temporal"] is not None and
                          multi["temporal"] <= single["temporal"] * 1.15 + 0.0002),
    }


def summarize(folds):
    ratios = [100 * (f["multiview"]["temporal"] / f["single"]["temporal"] - 1)
              for f in folds if f["single"]["temporal"] and f["multiview"]["temporal"] is not None]
    return {"allFoldsMetInternalGate": all(f["meaningfulWin"] for f in folds),
            "meaningfulWinningFolds": sum(f["meaningfulWin"] for f in folds),
            "worstTemporalChangePct": max(ratios) if len(ratios) == len(folds) else None,
            "singleAverageFace": float(np.mean([f["single"]["face"] for f in folds])),
            "multiAverageFace": float(np.mean([f["multiview"]["face"] for f in folds])),
            "singleAverageMouth": float(np.mean([f["single"]["mouth"] for f in folds])),
            "multiAverageMouth": float(np.mean([f["multiview"]["mouth"] for f in folds]))}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--subject", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--views", type=int, choices=range(2, 6), default=4)
    parser.add_argument("--select-only", action="store_true",
                        help="Output reference selections from all fitting inputs, not an evaluation")
    parser.add_argument("--device", choices=("cpu", "cuda"), default="cpu")
    parser.add_argument("--pin-photo", type=int, action="append", default=[],
                        help="Pin a 1-based declared photo in the exploratory bank (at most two)")
    parser.add_argument("--manual-reference", type=Path, nargs=2, action="append", default=[],
                        metavar=("RGB24", "POSE_JSON"),
                        help="Same target only; repeat for additional registered pictures")
    args = parser.parse_args()
    args.reference_rgb = args.reference_poses = None
    try:
        require(valid_subject(args.subject), "Explicit target required")
        require(args.device != "cuda" or torch.cuda.is_available(), "CUDA unavailable")
        require(len(args.manual_reference) <= 8, "At most eight explicitly authorized stills")
        require(len(args.pin_photo) <= 2 and len(set(args.pin_photo)) == len(args.pin_photo),
                "Pin at most two distinct preflighted photos")
        torch.set_num_threads(4)
        data = appearance(args.manifest, args.subject, fit_only=True)
        require(len(data.train) >= 2, "Need at least two fitting clips for inner evaluation")
        report = {"sameTargetOnly": True, "manualPhotosAreExploratory": bool(args.manual_reference),
                  "finalHoldoutOpened": False, "released": False, "trained": False}
        if args.select_only:
            bank, _, _, _, _, _, photo_hashes, selected = frame_anchors(
                data.train, args, data, args.manual_reference)
            report.update(format="betaclaw.creator.multiview-bank-plan-v1", subject=data.subject,
                          bankViews=len(bank), uniquePhotoCandidates=len(photo_hashes),
                          references=selected)
        else:
            folds = [benchmark(data, args, i, args.manual_reference) for i in range(len(data.train))]
            report.update(format="betaclaw.creator.multiview-bench-v1", folds=folds,
                          summary=summarize(folds))
        json_out(args.output, report)
        print(json.dumps(report, allow_nan=False))
    except (ValueError, OSError, RuntimeError) as error_value:
        print(f"Creator multi-view refused: {error_value}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
