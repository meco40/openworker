"""Train an experimental, target-only 2D neural renderer locally.

No audio model, donor pixels, pretrained weights or network access. The model
generates RGB for supplied target landmarks; it is not a Master release model.
"""

import argparse
import hashlib
import json
import sys
import time
import zipfile
from pathlib import Path

import numpy as np
import torch
from creator_renderer_data import (
    LANDMARKS,
    SIZES,
    appearance,
    json_out,
    local_file,
    matches,
    new_directory,
    poses,
    read_json,
    require,
    same_fields,
    valid_subject,
    validate_holdout,
)
from torch import nn
from torch.nn import functional as F

BACKEND = "betaclaw.creator.target-rgb-v1"


class Renderer(nn.Module):
    """Landmark-aligned reference, learned residual flow, and bounded RGB."""

    def __init__(self, side):
        super().__init__()
        self.side = side
        self.resolution = min(128, side)
        axis = (torch.arange(self.resolution) + 0.5) / self.resolution
        y, x = torch.meshgrid(axis, axis, indexing="ij")
        self.register_buffer("grid", torch.stack((x, y), -1)[None], persistent=False)
        self.register_buffer(
            "sigma",
            torch.tensor([.045] * 8 + [.07] * 6 + [.055] * 6 + [.028] * 2),
            persistent=False,
        )
        self.pose = nn.Sequential(nn.Linear(len(LANDMARKS) * 2, 48), nn.SiLU(),
                                  nn.Linear(48, 16), nn.SiLU())
        self.flow = nn.Linear(16, 2 * 16 * 16)
        self.rgb = nn.Sequential(nn.Conv2d(23, 24, 3, padding=1), nn.SiLU(),
                                 nn.Conv2d(24, 24, 3, padding=1), nn.SiLU(),
                                 nn.Conv2d(24, 3, 3, padding=1))
        for layer in (self.flow, self.rgb[-1]):
            nn.init.zeros_(layer.weight)
            nn.init.zeros_(layer.bias)

    def geometry(self, controls, ref):
        left, right = controls[:, 0], controls[:, 3]
        diff = right - left
        source = ref[3] - ref[0]
        d = diff.square().sum(-1)
        a = (source * diff).sum(-1) / d
        b = (source[1] * diff[:, 0] - source[0] * diff[:, 1]) / d
        mid = (right + left) / 2
        src_mid = (ref[0] + ref[3]) / 2

        def align(coordinates):
            p = coordinates - mid[:, None, None]
            x, y = p.unbind(-1)
            return torch.stack((a[:, None, None] * x - b[:, None, None] * y,
                                b[:, None, None] * x + a[:, None, None] * y), -1) + src_mid

        offset = ref - align(controls[:, None])[:, 0]
        distance = (self.grid[:, None] - controls[:, :, None, None]).square().sum(-1)
        weight = torch.exp(-distance / (2 * self.sigma[None, :, None, None].square()))
        deform = torch.einsum("blhw,blc->bhwc", weight, offset) / (
            weight.sum(1)[..., None] + 0.4)
        head_center = (controls.amin(1) + controls.amax(1)) / 2
        half = ((controls.amax(1) - controls.amin(1)) * 0.72).clamp(min=0.07)
        radius = ((self.grid - head_center[:, None, None]) / half[:, None, None]).square().sum(-1).sqrt()
        alpha = (1.35 - radius).div(0.35).clamp(0, 1)
        # Approaching an edge only extends the same local reference texture.
        return self.grid + (align(self.grid) + deform - self.grid) * alpha[..., None], alpha

    def resize(self, value, side):
        return value if value.shape[-1] == side else F.interpolate(
            value, size=(side, side), mode="bilinear", align_corners=False)

    def sample(self, ref_rgb, grid):
        query = self.resize(grid.permute(0, 3, 1, 2), self.side).permute(0, 2, 3, 1)
        return F.grid_sample(ref_rgb.expand(len(grid), -1, -1, -1), 2 * query - 1,
                             padding_mode="border", align_corners=False)

    def forward(self, control, ref, ref_rgb, baselines=False):
        affine, mask = self.geometry(control, ref)
        code = self.pose((control - ref).flatten(1) * 4)
        flow = 0.055 * self.resize(self.flow(code).view(-1, 2, 16, 16).tanh(), self.resolution)
        grid = affine + flow.permute(0, 2, 3, 1) * mask[..., None]
        warped = self.sample(ref_rgb, grid)
        raster = self.resize(warped, self.resolution)
        xy = self.grid.permute(0, 3, 1, 2).expand(len(control), -1, -1, -1)
        shape = (grid - self.grid).permute(0, 3, 1, 2)
        hidden = code[:, :, None, None].expand(-1, -1, self.resolution, self.resolution)
        color = self.rgb(torch.cat((raster, shape, xy, hidden), dim=1))
        color = 0.20 * self.resize(color.tanh() * mask[:, None], self.side)
        generated = (warped + color).clamp(0, 1)
        if baselines:
            return {"static": ref_rgb.expand_as(generated),
                    "warpOnly": self.sample(ref_rgb, affine), "trained": generated}
        return generated


def content_masks(control, side):
    axis = (torch.arange(side, device=control.device) + 0.5) / side
    y, x = torch.meshgrid(axis, axis, indexing="ij")
    uv = torch.stack((x, y), -1)[None]
    low, high = control.amin(1), control.amax(1)
    middle, scale = (high + low) / 2, ((high - low) * 0.52).clamp(min=0.04)
    face = (-0.5 * ((uv - middle[:, None, None]) / scale[:, None, None]).square().sum(-1)).exp()
    middle = control[:, 14:18].mean(1)
    width = (control[:, 14] - control[:, 15]).norm(dim=1).clamp(0.035, 0.40)
    scale = width[:, None] * control.new_tensor([0.60, 0.44])
    mouth = (-0.5 * ((uv - middle[:, None, None]) / scale[:, None, None]).square().sum(-1)).exp()
    return face[:, None], mouth[:, None]


def error(image, target, mask):
    return ((image - target).abs() * mask).mean((1, 2, 3)) / mask.mean((1, 2, 3))


def media_tensor(raw, device):
    return torch.as_tensor(np.array(raw), device=device).permute(0, 3, 1, 2).float() / 255


def bytes_rgb(rgb):
    return rgb.mul(255).round().byte().permute(0, 2, 3, 1).cpu().numpy().tobytes()


def state_digest(model):
    digest = hashlib.sha256()
    for key, tensor in model.state_dict().items():
        digest.update(key.encode("ascii"))
        digest.update(tensor.detach().cpu().contiguous().numpy().tobytes())
    return digest.hexdigest()


def write_weights(model, path):
    with path.open("xb") as file:
        np.savez(file, **{key: value.detach().cpu().numpy()
                          for key, value in model.state_dict().items()})


def load_weights(model, path):
    path = local_file(path)
    require(0 < path.stat().st_size < 1_000_000, "Unsupported weights size")
    expected = model.state_dict()
    with zipfile.ZipFile(path) as file:
        entries = file.infolist()
        require(len(entries) == len(expected) and
                {v.filename for v in entries} == {key + ".npy" for key in expected} and
                all(v.file_size == v.compress_size and v.file_size < 1_000_000 for v in entries),
                "Unsupported or compressed weights")
        parameters = {}
        for key, old in expected.items():
            # Read the NPY header before trusting any shape. Only the exact
            # expected float32 bytes can be allocated; no pickle is involved.
            with file.open(key + ".npy") as entry:
                require(np.lib.format.read_magic(entry) == (1, 0), "Unsupported tensor header")
                shape, fortran_order, dtype = np.lib.format.read_array_header_1_0(entry)
                require(not fortran_order and tuple(old.shape) == shape and dtype.str == "<f4",
                        "Malformed weights tensor")
                count = old.numel() * 4
                encoded = entry.read(count + 1)
                require(len(encoded) == count, "Malformed weights payload")
                value = np.frombuffer(encoded, dtype="<f4").astype(np.float32, copy=True).reshape(shape)
                require(np.isfinite(value).all(), "Weights must be finite")
                parameters[key] = torch.from_numpy(value)
    model.load_state_dict(parameters, strict=True)


def reference(args, side, subject, fitting=None):
    if args.reference_rgb or args.reference_poses:
        require(args.reference_rgb and args.reference_poses, "Provide both explicit target reference inputs")
        file = local_file(args.reference_rgb)
        require(file.stat().st_size == side * side * 3, "Reference must be one RGB24 frame")
        raw = np.frombuffer(file.read_bytes(), np.uint8).reshape(side, side, 3)
        times, xy = poses(args.reference_poses, subject)
        require(len(times) == 1, "Reference expects one target pose")
        control = xy[0]
        origin = "explicit-still"
    else:
        require(fitting is not None, "Provide one explicitly selected reference RGB and pose")
        # A registered source never comes from held-out material. Choose a
        # neutral, near-frontal frame from the explicitly ordered first clip.
        pixels, xy = fitting
        eye_axis = xy[:, 3] - xy[:, 0]
        span = np.linalg.norm(eye_axis, axis=1)
        midpoint = (xy[:, 3] + xy[:, 0]) / 2
        nose_skew = np.abs(((xy[:, 8] - midpoint) * eye_axis).sum(axis=1)) / span**2
        left = np.linalg.norm(xy[:, 1] - xy[:, 0], axis=1)
        right = np.linalg.norm(xy[:, 3] - xy[:, 2], axis=1)
        asymmetry = np.abs(left - right) / np.maximum(left + right, 1e-4)
        roll = np.abs(eye_axis[:, 1]) / span
        gap = np.linalg.norm(xy[:, 16] - xy[:, 17], axis=1) / span
        eyes = (np.linalg.norm(xy[:, 4] - xy[:, 5], axis=1) +
                np.linalg.norm(xy[:, 6] - xy[:, 7], axis=1)) / span
        index = int(np.argmin(gap - 0.28 * eyes + 0.35 * nose_skew + 0.12 * roll +
                              0.09 * asymmetry - 0.08 * span))
        raw, control = pixels[index], xy[index]
        origin = "fitting-clip"
    fingerprint = hashlib.sha256(raw.tobytes() + control.astype("<f4").tobytes()).hexdigest()
    return (media_tensor(raw[None], args.device),
            torch.as_tensor(control, device=args.device), fingerprint, origin)


def accumulate(store, key, scores):
    store.setdefault(key, []).extend(scores.detach().cpu().tolist())


@torch.inference_mode()
def evaluate(model, held, ref, image, batch_size, preview):
    values = {}
    target_pixels = held.pixels()
    previous = {}
    elapsed = time.perf_counter()
    for start in range(0, len(held.times), batch_size):
        subset = slice(start, start + batch_size)
        pose = torch.as_tensor(held.xy[subset], device=image.device)
        truth = media_tensor(target_pixels[subset], image.device)
        face, mouth = content_masks(pose, held.side)
        outputs = model(pose, ref, image, baselines=True)
        for key, rgb in outputs.items():
            metrics = values.setdefault(key, {})
            accumulate(metrics, "rgbMae", (rgb - truth).abs().mean((1, 2, 3)))
            accumulate(metrics, "faceMae", error(rgb, truth, face))
            accumulate(metrics, "mouthMae", error(rgb, truth, mouth))
            residual = rgb - truth
            combined = residual
            mask = face
            pts = held.times[subset]
            if key in previous:
                prior, prior_mask, last = previous[key]
                combined = torch.cat((prior, combined))
                mask = torch.cat((prior_mask, mask))
                pts = (last, *pts)
            previous[key] = residual[-1:], face[-1:], pts[-1]
            pairs = np.diff(pts) <= 200_000
            if pairs.any():
                delta = combined.diff(dim=0).abs()
                mask = torch.minimum(mask[:-1], mask[1:])
                indices = torch.as_tensor(pairs, device=mask.device)
                accumulate(metrics, "temporalResidualMae",
                           (delta * mask).mean((1, 2, 3))[indices] / mask.mean((1, 2, 3))[indices])
        if preview is not None:
            preview.write(bytes_rgb(outputs["trained"]))
    means = {k: {metric: float(np.mean(samples)) for metric, samples in metrics.items()}
             for k, metrics in values.items()}
    for stats in means.values():
        stats.setdefault("temporalResidualMae", None)
    if image.is_cuda:
        torch.cuda.synchronize()
    return means, time.perf_counter() - elapsed


def training_batches(clips, *, batch_size, seed, steps=None, epochs=None):
    """Plan a bounded update sequence from fitting rows alone, without touching pixels."""
    require(clips and all(c.role == "train" and len(c.times) for c in clips),
            "The sampler accepts nonempty training clips only")
    require(type(batch_size) is int and 1 <= batch_size <= 8 and
            type(seed) is int and 0 <= seed <= 2**31 - 1, "Invalid sampling settings")
    require(steps is None or epochs is None, "Select either steps or epochs")
    samples = [(i, f) for i, clip in enumerate(clips) for f in range(len(clip.times))]
    rng = np.random.default_rng(seed)
    if epochs is None:
        # Preserve the original sampler, including its default draw count and seed stream.
        steps = 200 if steps is None else steps
        require(type(steps) is int and 1 <= steps <= 3600, "Expected 1 to 3600 steps")
        return [[samples[i] for i in rng.integers(len(samples), size=batch_size)]
                for _ in range(steps)]

    per_epoch = (len(samples) + batch_size - 1) // batch_size
    require(type(epochs) is int and 1 <= epochs <= 3600 // per_epoch,
            "Epochs must be positive and fit within 3600 updates")
    batches = []
    for _ in range(epochs):
        order = rng.permutation(len(samples))
        # A partial last batch stays short: no duplicates or cross-epoch padding.
        for start in range(0, len(samples), batch_size):
            batches.append([samples[i] for i in order[start:start + batch_size]])
    return batches


def train(args):
    data = appearance(args.manifest, args.subject)
    epochs = getattr(args, "epochs", None)
    # Each approved photo supplies its own RGB target at its own pose. It is
    # never spliced into a video or used for temporal evaluation.
    fitting = [*data.train, *data.photos]
    if data.photos:
        require(args.steps is None, "Use --epochs for mixed training to include every photo")
        epochs = 1 if epochs is None else epochs
    batches = training_batches(fitting, batch_size=args.batch_size, seed=args.seed,
                               steps=args.steps, epochs=epochs)
    steps = len(batches)
    sampling = "shuffled-epochs" if epochs is not None else "random-with-replacement"
    output = new_directory(args.output)
    training = [clip.pixels() for clip in fitting]
    image, ref, reference_hash, origin = reference(
        args, data.side, data.subject, (training[0], data.train[0].xy))
    model = Renderer(data.side).to(args.device)
    before = state_digest(model)
    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr)
    frames = sum(len(clip) for clip in training)
    sampled = [set() for _ in training]
    draws = [0 for _ in training]
    print(json.dumps({"stage": "fitting-target-rgb", "frames": frames, "sampling": sampling,
                      "steps": steps, "side": data.side, "device": args.device}), flush=True)
    for step, batch in enumerate(batches):
        for clip, frame in batch:
            sampled[clip].add(frame)
            draws[clip] += 1
        pose = torch.as_tensor(np.stack([fitting[i].xy[f] for i, f in batch]), device=args.device)
        truth = media_tensor(np.stack([training[i][f] for i, f in batch]), args.device)
        face, mouth = content_masks(pose, data.side)
        rgb = model(pose, ref, image)
        loss = (0.25 * (rgb - truth).abs().mean() + error(rgb, truth, face).mean() +
                1.15 * error(rgb, truth, mouth).mean() +
                0.08 * (rgb.diff(dim=2) - truth.diff(dim=2)).abs().mean())
        require(torch.isfinite(loss).item(), "Training diverged")
        optimizer.zero_grad(set_to_none=True)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0, error_if_nonfinite=True)
        optimizer.step()
        if step + 1 in (1, steps) or (step + 1) % max(1, steps // 4) == 0:
            print(json.dumps({"step": step + 1, "loss": float(loss.detach())}), flush=True)
    after = state_digest(model)
    require(after != before, "Weights did not change")
    # Only now open the pixels from the disjoint evaluation clip. No early
    # stopping, learning rate, reference selection or checkpoint picking from it.
    learned = list(training)
    if origin == "explicit-still":
        learned.append(np.fromfile(args.reference_rgb, dtype=np.uint8).reshape(1, data.side, data.side, 3))
    duplicate_frames = validate_holdout(learned, data.heldout.pixels())
    model.eval()
    if args.render_holdout:
        with (output / "holdout-generated.rgb").open("xb") as rendered:
            metrics, seconds = evaluate(model, data.heldout, ref, image, args.batch_size, rendered)
        json_out(output / "holdout-render.json",
                 {"width": data.side, "height": data.side, "layout": "rgb24-packed",
                  "ptsUs": data.heldout.times})
    else:
        metrics, seconds = evaluate(model, data.heldout, ref, image, args.batch_size, None)
    fit = metrics["trained"]
    baselines = [metrics["static"], metrics["warpOnly"]]
    gaps = np.diff(data.heldout.times)
    pairs = int((gaps <= 200_000).sum())
    temporal_ok = (pairs >= max(3, len(data.heldout.times) // 5) and
                   fit["temporalResidualMae"] is not None and
                   fit["temporalResidualMae"] <= min(
                       score["temporalResidualMae"] for score in baselines
                   ) * 1.15 + 0.0002)
    # A numerical milestone threshold, not a release or identity guarantee.
    improves = all(fit[key] <= 0.99 * min(score[key] for score in baselines)
                   for key in ("faceMae", "mouthMae"))
    write_weights(model, output / "renderer.npz")
    json_out(output / "renderer.json",
             {"format": BACKEND, "side": data.side, "subject": data.subject,
              "reference": reference_hash, "referenceOrigin": origin, "weightsSha256": after})
    n = len(data.train)
    summary = {"format": BACKEND, "side": data.side, "steps": steps, "seed": args.seed,
               "device": args.device, "parameters": sum(p.numel() for p in model.parameters()),
               "sampling": sampling, "epochs": epochs, "batchSize": args.batch_size,
               "trainClipDraws": draws[:n], "allTrainFramesUsed": sum(map(len, sampled)) == frames,
               "trainFrames": frames, "trainClipFrames": [len(clip) for clip in training[:n]],
               "sampledTrainClipFrames": [len(used) for used in sampled[:n]],
               "trainClipSha256": [clip.source_hash for clip in data.train],
               "trainPhotoSha256": [clip.source_hash for clip in data.photos],
               "trainExclusionsUs": [c.excluded_us for c in data.train],
               "trainPhotoDraws": draws[n:], "referenceOrigin": origin,
               "heldoutSha256": data.heldout.source_hash,
               "heldoutFrames": len(data.heldout.times), "heldoutMedianGapMs": float(np.median(gaps) / 1000),
               "heldoutCoverage": data.heldout.evaluation_coverage(),
               "temporalEvaluationPairs": pairs, "matchingEvaluationFrames": duplicate_frames,
               "evaluationSeconds": seconds,
               "weightsChanged": True, "initialWeightsSha256": before, "trainedWeightsSha256": after,
               "donorPixelsUsed": False, "heldoutUsedForFit": False, "heldoutMetrics": metrics,
               "metricGate": improves and temporal_ok and all(sampled),
               "visualReviewRequired": True, "masterActivation": False}
    if image.is_cuda:
        summary["peakGpuMiB"] = torch.cuda.max_memory_allocated() / 2**20
    json_out(output / "report.json", summary)
    print(json.dumps(summary, allow_nan=False), flush=True)


@torch.inference_mode()
def render(args):
    require(bool(args.model) != args.geometry_only,
            "Select a trained model OR explicit geometry-only preview")
    fitting = None
    if args.geometry_only:
        require(args.side is not None and args.manifest is None,
                "Geometry preview accepts one explicit reference with --side, not an appearance dataset")
        side = args.side
    else:
        require(args.side is None, "The trained renderer declares its raster size")
        metadata = read_json(args.model / "renderer.json", 10_000)
        require(same_fields(metadata, "format side subject reference referenceOrigin weightsSha256") and
                metadata["format"] == BACKEND and type(metadata["side"]) is int and
                metadata["side"] in SIZES and metadata["subject"] == args.subject and
                matches(metadata["weightsSha256"]), "Wrong renderer or target subject")
        side = metadata["side"]
        if metadata["referenceOrigin"] == "fitting-clip":
            require(args.manifest is not None and not (args.reference_rgb or args.reference_poses),
                    "This model requires the original target-only appearance manifest")
            data = appearance(args.manifest, args.subject)
            require(data.side == side, "Source and renderer raster size differ")
            fitting = data.train[0].pixels(), data.train[0].xy
        else:
            require(args.manifest is None, "An explicit-reference model does not need a dataset")
    image, ref, reference_hash, origin = reference(args, side, args.subject, fitting)
    if not args.geometry_only:
        require(reference_hash == metadata["reference"] and origin == metadata["referenceOrigin"],
                "Reference differs from the one used for training")
    times, controls = poses(args.poses, args.subject)
    model = Renderer(side).to(args.device).eval()
    if not args.geometry_only:
        load_weights(model, args.model / "renderer.npz")
        require(state_digest(model) == metadata["weightsSha256"], "Weights identity mismatch")
    output = new_directory(args.output)
    with (output / "generated.rgb").open("xb") as file:
        for batch in torch.as_tensor(controls, device=args.device).split(args.batch_size):
            if args.geometry_only:
                grid, _ = model.geometry(batch, ref)
                result = model.sample(image, grid)
            else:
                result = model(batch, ref, image)
            file.write(bytes_rgb(result))
    json_out(output / "render.json", {"format": BACKEND, "layout": "rgb24-packed",
                                      "generator": "geometry-only" if args.geometry_only else "learned-rgb",
                                      "subject": args.subject, "width": side, "height": side, "ptsUs": times})

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    commands = {mode: modes.add_parser(mode) for mode in ("train", "render")}
    for command in commands.values():
        command.add_argument("--subject", required=True)
        command.add_argument("--output", type=Path, required=True)
        command.add_argument("--device", choices=("cpu", "cuda"), default="cuda")
        command.add_argument("--batch-size", type=int, default=4, choices=range(1, 9))
        command.add_argument("--reference-rgb", type=Path)
        command.add_argument("--reference-poses", type=Path)
    commands["train"].add_argument("--manifest", type=Path, required=True)
    schedule = commands["train"].add_mutually_exclusive_group()
    schedule.add_argument("--steps", type=int,
                          help="Updates drawing with replacement (default: 200)")
    schedule.add_argument("--epochs", type=int,
                          help="Shuffled passes over each fitting frame once (max 3600 updates)")
    commands["train"].add_argument("--seed", type=int, default=321)
    commands["train"].add_argument("--lr", type=float, default=0.002)
    commands["train"].add_argument("--render-holdout", action="store_true")
    commands["render"].add_argument("--model", type=Path)
    commands["render"].add_argument("--manifest", type=Path)
    commands["render"].add_argument("--geometry-only", action="store_true")
    commands["render"].add_argument("--side", type=int, choices=SIZES)
    commands["render"].add_argument("--poses", type=Path, required=True)
    args = parser.parse_args()
    try:
        # Docker/CPU processes use a bounded number of threads. Never select
        # an implicit CPU fallback or switch to a remote service.
        torch.set_num_threads(4)
        require(valid_subject(args.subject), "Select an explicit local target subject")
        require(args.device != "cuda" or torch.cuda.is_available(),
                "CUDA unavailable; choose --device cpu for a small local check")
        if args.mode == "train":
            require(0 <= args.seed <= 2**31 - 1 and 1e-5 <= args.lr <= 0.01,
                    "Training settings outside supported bounds")
            torch.manual_seed(args.seed)
            if args.device == "cuda":
                torch.cuda.reset_peak_memory_stats()
            train(args)
        else:
            render(args)
    except (ValueError, OSError, RuntimeError, EOFError, zipfile.BadZipFile) as error:
        print(f"Creator RGB run refused: {error}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
