"""Read-only post-training measurements of the two encoded holdout streams."""

import hashlib
import math
from contextlib import closing, contextmanager
from pathlib import Path
from statistics import fmean

import numpy as np
import torch
from capture import _open_file, _probe
from detail_metrics import measure_region
from learning_report import _masks, _summary, validate_regions
from matting import _MODEL_SHA256, _runtime
from playback import load_motion
from quality_gate import report_digest
from torch.nn import functional as F
from track_inputs import decode_frames
from worker import read_object


@contextmanager
def _video(root, name, sha, report, source_size=None):
    with _open_file(root, name) as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != sha:
            raise ValueError("Unexpected holdout file")
        source.seek(0)
        metadata = _probe(source, "holdout", draft=True)
        expected = source_size or (report["width"], report["height"])
        if (metadata["width"], metadata["height"]) != expected:
            raise ValueError("Unexpected holdout resolution")
        source.seek(0)
        output = report if source_size is not None else metadata
        with closing(decode_frames(source, output, False, np)) as frames:
            yield frames


def _rvm(models, report):
    """One recurrent state per original clip, using the same inputs as matting."""
    with _open_file(models, "rvm_mobilenetv3_fp32.onnx") as source:
        weights = source.read(16 << 20)
        if source.read(1) or hashlib.sha256(weights).hexdigest() != _MODEL_SHA256:
            raise ValueError("RVM model SHA-256 mismatch")
    _, session = _runtime(weights)
    feed = {f"r{i}i": np.zeros((1, 1, 1, 1), np.float32) for i in range(1, 5)}
    edge = max(report["width"], report["height"])
    feed["downsample_ratio"] = np.array([min(1.0, 512 / edge)], np.float32)

    def foreground(rgb):
        feed["src"] = np.ascontiguousarray(rgb.transpose(2, 0, 1)[None], np.float32)
        feed["src"] /= 255
        alpha, *state = session.run(["pha", "r1o", "r2o", "r3o", "r4o"], feed)
        if alpha.shape != (1, 1, *rgb.shape[:2]) or not np.isfinite(alpha).all():
            raise ValueError("Invalid RVM alpha")
        for i, value in enumerate(state, 1):
            feed[f"r{i}i"] = value
        return torch.from_numpy(alpha[0, 0] >= 0.5)

    return foreground


def _ssim(a, b, mask):
    """Local RGB SSIM. Only foreground pixels contribute to each 11x11 window."""

    def pool(x):
        return F.avg_pool2d(x, 11, stride=1, padding=5)

    weight = pool(mask[None].float()).clamp_min(1 / 121)
    x, y, xx, yy, dd = (
        pool(torch.cat((a, b, a * a, b * b, (a - b).square()))) / weight
    ).chunk(5)
    luminance = (2 * x * y + 0.01**2) / (x * x + y * y + 0.01**2)
    variance = (xx - x * x).clamp_min(0) + (yy - y * y).clamp_min(0)
    # var(a-b) = var(a) + var(b) - 2*cov(a,b), stable for identical flat patches.
    structure = 1 - (dd - (x - y).square()).clamp_min(0) / (variance + 0.03**2)
    return (luminance * structure).clamp(-1, 1)[:, mask].mean().item()


def _scores(render, target, mask, lpips=None):
    # Limit float conversion and gradient work to the projected region.
    rows, cols = torch.where(mask)
    if not len(rows):
        return {"pixels": 0}
    box = (
        slice(int(rows.min()), int(rows.max()) + 1),
        slice(int(cols.min()), int(cols.max()) + 1),
    )
    a, b = (image[:, *box].float() / 255 for image in (render, target))
    mask = mask[box]
    scores = measure_region(a, b, mask)
    if lpips is not None:
        a, b = a * mask, b * mask
        scores["ssim"] = _ssim(a, b, mask)
        # Preserve native pixels even for boxes smaller than VGG's pooling stages.
        h, w = mask.shape
        if min(h, w) < 16:
            pad = (0, max(0, 16 - w), 0, max(0, 16 - h))
            a, b = F.pad(a, pad), F.pad(b, pad)
        distance = float(lpips(a[None], b[None]))
        if not math.isfinite(distance) or distance < 0:
            raise ValueError("Invalid LPIPS distance")
        scores["lpips"] = distance
    return scores


@torch.inference_mode()
def _compare(
    avatar,
    motion,
    regions,
    original,
    rendered,
    report,
    *,
    foreground=None,
    lpips=None,
    device="cpu",
):
    validate_regions(avatar, regions)
    masked = report.get("version", 1) == 2
    if masked and (
        foreground is None or lpips is None or type(report.get("withHands")) is not bool
    ):
        raise ValueError("Version 2 requires RVM and LPIPS")
    visible = torch.ones((report["height"], report["width"]), dtype=torch.bool)
    frames = []
    temporal = {}
    previous = None
    for i, (ref, pred) in enumerate(zip(original, rendered, strict=True)):
        if (
            i >= report["frames"]
            or ref.shape != pred.shape
            or ref.shape != (*visible.shape, 3)
        ):
            raise ValueError("Unexpected holdout frame")
        target, render = (
            torch.from_numpy(a.copy()).permute(2, 0, 1).to(device) for a in (ref, pred)
        )
        masks = _masks(
            avatar,
            motion["transforms"][i],
            motion["intrinsics"][i],
            regions,
            foreground(ref) if masked else visible,
            hands=not masked or report["withHands"],
        )
        if not masked:
            del masks["foreground"]
        masks = {name: mask.to(device) for name, mask in masks.items()}
        frames.append(
            {k: _scores(render, target, mask, lpips) for k, mask in masks.items()}
        )
        # Same screen coordinates in adjacent masks. Includes motion
        # and illumination differences and cannot certify flicker-free output.
        error = render.to(torch.int16) - target
        if previous is not None:
            last, old_masks = previous
            delta = (error - last).abs()
            for name in masks if masked else ("face",):
                common = old_masks[name] & masks[name]
                if common.any():
                    temporal.setdefault(name, []).append(
                        delta[:, common].float().mean().item() / 255
                    )
        previous = error, masks
    if len(frames) != report["frames"] or not frames:
        raise ValueError("Incomplete holdout streams")
    overall = _summary(frames)
    result = {
        "scope": "maskedHoldout" if masked else "encodedHoldout",
        "reportSha256": report_digest(report),
        "overall": overall,
    }
    if masked:
        result["rvmSha256"] = _MODEL_SHA256
        for name in frames[0]:
            pairs = temporal.get(name, [])
            overall[name].update(
                temporalPairs=len(pairs), temporalMae=fmean(pairs) if pairs else None
            )
    else:
        pairs = temporal.get("face", [])
        result.update(
            faceTemporalPairs=len(pairs),
            faceTemporalMae=fmean(pairs) if pairs else None,
        )
    return result


def measure_holdout(
    root,
    tracks,
    capture,
    persona,
    *,
    models=Path("/models"),
    checkpoints=Path("/checkpoints"),
):
    """No training data, optimization, or writes. Uses projected boxes, not identity scores."""
    from training import _detail_file

    avatar, motion, config, report, info = load_motion(root, tracks, persona)
    if type(report.get("version")) is not int or report["version"] not in (1, 2):
        raise ValueError("Unsupported holdout report")
    if not avatar.neural or "detailSha256" not in info:
        raise ValueError("This rig lacks facial and hand groups")
    regions = _detail_file(tracks, "detail.safetensors", info["detailSha256"])
    regions.pop("extra")
    clip = read_object(capture / "capture.json")["clips"]["holdout"]
    source_size = None
    if "sourceWidth" in config:
        source_size = config["sourceWidth"], config["sourceHeight"]
    with (
        _video(capture, clip, report["holdoutSha256"], report, source_size) as source,
        _video(root, "holdout.mp4", report["renderSha256"], report) as rendered,
    ):
        args = avatar, motion, regions, source, rendered, report
        if report["version"] == 1:
            return _compare(*args)
        from perceptual import LPIPS

        device = torch.device("cuda")
        return _compare(
            *args,
            foreground=_rvm(models, report),
            lpips=LPIPS(checkpoints).to(device),
            device=device,
        )
