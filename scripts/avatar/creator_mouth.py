"""Learn an opt-in, local mouth atlas. The evaluation clip never enters fitting."""
import argparse
import base64
import hashlib
from pathlib import Path

import numpy as np
import torch
from torch.nn import functional as F

from creator_comparison import export_comparison
from creator_mouth_fit import fit_mouth
from creator_neural_renderer import Renderer, evaluate, media_tensor
from creator_renderer_data import (appearance, json_out, local_file, new_directory, read_json,
                                   require, validate_holdout)

FORMAT = "betaclaw.creator.mouth"


def smooth(x):
    t = x.clamp(0, 1)
    return t.square() * (3 - 2 * t)


class Mouth:
    """Compare only the effect of replacing the mouth on the same reference warp."""

    def __init__(self, fit, side, device):
        self.base = Renderer(side).to(device)
        self.atlas = media_tensor(fit["textures"], device)
        self.anchors = torch.as_tensor(fit["anchors"], device=device)
        self.scale = torch.as_tensor(fit["scale"], device=device)
        axis = (torch.arange(side, device=device) + .5) / side
        self.y, self.x = torch.meshgrid(axis, axis, indexing="ij")

    def __call__(self, pose, ref, image, baselines):
        grid, _ = self.base.geometry(pose, ref)
        base = self.base.sample(image, grid)
        left = pose[:, 14]
        d = pose[:, 15] - left
        w2 = d.square().sum(-1).clamp(min=1e-8)
        aspect = w2.sqrt() / (pose[:, 3] - pose[:, 0]).norm(dim=1)
        n = torch.stack((-d[:, 1], d[:, 0]), 1)
        offsets = ((pose[:, 16:20] - left[:, None]) * n[:, None]).sum(-1) / w2[:, None]
        features = torch.cat((offsets, aspect[:, None]), 1)
        dist = ((features[:, None] - self.anchors) / self.scale).square().sum(-1)
        gap = (offsets[:, 1] - offsets[:, 0]).clamp(min=0)
        source_gap = self.anchors[:, 1] - self.anchors[:, 0]
        dist += ((gap[:, None] - source_gap) / .04).square()
        best, indices = dist.topk(min(2, len(self.anchors)), largest=False)
        weights = (-best).softmax(1)
        dx, dy = self.x - left[:, 0, None, None], self.y - left[:, 1, None, None]
        x = (dx * d[:, 0, None, None] + dy * d[:, 1, None, None]) / w2[:, None, None] - .5
        y = (dy * d[:, 0, None, None] - dx * d[:, 1, None, None]) / w2[:, None, None]
        curve = 1 - smooth((x.abs() - .08) / .42)
        top = offsets[:, 0, None, None] * curve
        bottom = top + gap[:, None, None] * curve
        progress = ((y - top) / (bottom - top).clamp(min=.008)).clamp(0, 1)
        color = torch.zeros_like(base)
        for k, index in enumerate(indices.unbind(1)):
            delta = self.anchors[index, :2] - offsets[:, :2]
            shifted = y + curve * torch.lerp(delta[:, 0, None, None], delta[:, 1, None, None], progress)
            coords = torch.stack(((48 + x * 60) / 95, (32 + shifted * 60) / 63), -1)
            patch = F.grid_sample(self.atlas[index], 2 * coords - 1,
                                  padding_mode="border", align_corners=True)
            color += weights[:, k, None, None, None] * patch
        # Identical local support in the WebGL renderer. Outside it the baseline
        # is bit-for-bit unchanged, including the eyes and face contour.
        radius = torch.sqrt((x / .69).square() +
                            ((y - (top + bottom) * .5) / (.30 + (bottom - top) * .5)).square())
        rim = torch.maximum((top - y) / .175, (y - bottom) / .225)
        alpha = (1 - smooth((radius - .69) / .31)) * (1 - smooth((rim - .42) / .58))
        valid = (d[:, 0] > 0) & (aspect >= .18) & (aspect <= 1.4) & (offsets.abs().amax(1) < .52)
        alpha = alpha * valid[:, None, None]
        return {"static": image.expand_as(base), "warpOnly": base,
                "trained": torch.lerp(base, color, alpha[:, None])}


def detail_for(clip):
    require(clip.role == "train", "Only training clips may provide detail")
    meta = read_json(clip.rgb.with_suffix(".mouth.json"))
    path = local_file(clip.rgb.with_suffix(".mouth.rgb"))
    require(path.stat().st_size == len(clip.times) * 64 * 96 * 3, "Incomplete mouth detail")
    raw = path.read_bytes()
    require(meta == {"sourceSha256": clip.source_hash, "ptsUs": list(clip.times),
                     "sha256": hashlib.sha256(raw).hexdigest()},
            "Mouth detail does not match the clip, timestamps or patch checksum")
    return np.frombuffer(raw, np.uint8).reshape(-1, 64, 96, 3)


def train(manifest, subject, destination, device, compare=False, detail=False):
    data = appearance(manifest, subject)
    require(data.photos, "Select a frontal training photo as the first reference")
    details = [detail_for(c) for c in data.train] if detail else None
    fit = fit_mouth(data.train, data.photos, device, details=details)
    n = len(data.train)
    counts, photos = fit["counts"][:n], fit["counts"][n:]
    require(photos[0] and all(counts), "The first photo and each training clip need a visible mouth")
    held = data.heldout
    reference = data.photos[0]
    target = media_tensor(reference.pixels(), device)
    pose = torch.as_tensor(reference.xy[0], device=device)
    duplicate = validate_holdout([c.pixels() for c in data.train + data.photos], held.pixels())
    output = new_directory(destination)
    model = Mouth(fit, data.side, device)
    if compare:
        with (output / "holdout-generated.rgb").open("xb") as file:
            scores, seconds = evaluate(model, held, pose, target, 4, file)
        json_out(output / "holdout-render.json", {"width": data.side, "height": data.side,
                 "layout": "rgb24-packed", "ptsUs": held.times})
    else:
        scores, seconds = evaluate(model, held, pose, target, 4, None)
    weights = output / "Mundmodell.bcmouth"
    json_out(weights, {"format": FORMAT, "version": 1, "width": 96, "height": 64,
                       "subject": subject, "reference": reference.source_hash,
                       "frames": sum(counts), "photos": sum(photos),
                       "anchors": fit["anchors"].tolist(), "scale": fit["scale"].tolist(),
                       "rgb": base64.b64encode(fit["textures"].tobytes()).decode("ascii")})
    digest = hashlib.sha256(weights.read_bytes()).hexdigest()
    json_out(output / "renderer.json", {"subject": subject, "format": FORMAT,
             "weightsSha256": digest, "reference": reference.source_hash})
    pairs = int((np.diff(held.times) <= 200_000).sum())
    trained = scores["trained"]
    def baseline(key):
        return min(scores[name][key] for name in ("static", "warpOnly"))

    passed = (pairs >= max(3, len(held.times) // 5) and
              trained["temporalResidualMae"] <= baseline("temporalResidualMae") * 1.15 + .0002 and
              all(trained[key] <= baseline(key) * .99 for key in ("mouthMae", "faceMae")))
    report = {"format": FORMAT + "-v1", "side": data.side, "device": str(device), "mouthDetail": detail,
              "prototypes": len(fit["anchors"]), "trainClipSha256": [c.source_hash for c in data.train],
              "trainPhotoSha256": [c.source_hash for c in data.photos], "trainPhotoDraws": photos,
              "trainExclusionsUs": [c.excluded_us for c in data.train],
              "trainClipFrames": [len(c.times) for c in data.train], "sampledTrainClipFrames": counts,
              "heldoutSha256": held.source_hash, "heldoutFrames": len(held.times),
              "heldoutUsedForFit": False, "matchingEvaluationFrames": duplicate,
              "weightsChanged": True, "trainedWeightsSha256": digest, "masterActivation": False,
              "temporalEvaluationPairs": pairs, "heldoutMetrics": scores, "metricGate": passed,
              "evaluationSeconds": seconds, "visualReviewRequired": True}
    json_out(output / "report.json", report)
    if compare:
        export_comparison(manifest, output, output / "Bildvergleich.json")
    print(f"{sum(counts)} frames, {sum(photos)} photos, {len(fit['anchors'])} prototypes. Gate: {passed}")
    print(scores)
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--subject", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--device", choices=["cpu", "cuda"], default="cuda")
    parser.add_argument("--compare", action="store_true", help="Write private comparison pixels")
    parser.add_argument("--mouth-detail", action="store_true")
    args = parser.parse_args()
    train(args.manifest, args.subject, args.output, torch.device(args.device), args.compare, args.mouth_detail)
