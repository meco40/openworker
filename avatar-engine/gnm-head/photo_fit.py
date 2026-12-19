"""Local six-photo sanity fit on fixed GNM tracks in OpenCV camera space."""

import json
import subprocess
from pathlib import Path

import numpy as np
import torch
from hair_shell import _VIEWS, _project, _validate
from safetensors.torch import save
from triangle_splats import TriangleSplats


def _prepare(photo, triangles, regions, device):
    vertices, k = photo["vertices"], photo["K"]
    h, w = photo["alpha"].shape
    uv = _project(vertices, k)
    crops = {}
    for name, mask in (
        ("eyes", (regions == 1) | (regions == 2)),
        ("mouth", (regions >= 3) & (regions <= 6)),
    ):
        points = uv[triangles[mask].ravel()]
        if not len(points):
            continue
        lo, hi = points.min(0), points.max(0)
        pad = np.maximum(2, 0.1 * (hi - lo))
        x, y = np.floor(lo - pad).clip(0, [w, h]).astype(int)
        r, b = np.ceil(hi + pad).clip(0, [w, h]).astype(int)
        if r - x >= 2 and b - y >= 2:
            crops[name] = np.s_[:, y:b, x:r]

    alpha = torch.as_tensor(photo["alpha"], device=device)[None].float().div_(255)
    rgb = torch.as_tensor(photo["rgb"], device=device).permute(2, 0, 1).float()
    camera = (
        torch.as_tensor(vertices, device=device),
        torch.as_tensor(k, device=device),
        w,
        h,
    )
    return camera, rgb.div_(255).mul_(alpha), alpha, crops


def _render(model, view, *, head_only=False):
    camera, target, matte, crops = view
    rgb, alpha, _ = model(*camera, features=False)
    error = rgb - target
    metrics = {"rgb_mae": error.abs().mean(), "alpha_mae": (alpha - matte).abs().mean()}
    loss = metrics["rgb_mae"] + 0.5 * metrics["alpha_mae"]
    if head_only and "mouth" in crops and "eyes" in crops:
        # Side portraits have a different shirt and neckline. Keep their jaw.
        mouth = crops["mouth"][1].stop
        end = mouth + max(0, mouth - crops["eyes"][1].stop)
        # Retain silhouette supervision below the jaw even on different shirts.
        loss = (
            error[:, :end].abs().mean()
            + 0.12 * metrics["rgb_mae"]
            + 0.5 * metrics["alpha_mae"]
        )
    for name, crop in crops.items():
        # Match both colour and single-pixel transitions at lids, lips and teeth.
        patch = error[crop]
        mae = patch.abs().mean()
        metrics[name + "_mae"] = mae
        edges = patch.diff(dim=1).abs().mean() + patch.diff(dim=2).abs().mean()
        loss = loss + 0.25 * mae + 0.1 * edges
    metrics["loss"] = loss
    return rgb, metrics


@torch.no_grad()
def _snapshot(model, views, output, step):
    if not torch.stack([torch.isfinite(p).all() for p in model.parameters()]).all():
        raise FloatingPointError(f"Nonfinite splats at step {step}")
    folder = output / f"step_{step:04d}"
    folder.mkdir()
    report = {}
    for name, view in views.items():
        rgb, metrics = _render(model, view)
        values = torch.stack(list(metrics.values())).cpu()
        if not torch.isfinite(values).all():
            raise FloatingPointError(f"Nonfinite fit at step {step}, {name}")
        report[name] = dict(zip(metrics, values.tolist()))
        _, h, w = rgb.shape
        pixels = rgb.permute(1, 2, 0).clamp(0, 1).mul_(255).round_().byte().cpu()
        subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-n",
                "-f",
                "rawvideo",
                "-pix_fmt",
                "rgb24",
                "-s",
                f"{w}x{h}",
                "-i",
                "-",
                "-frames:v",
                "1",
                str(folder / f"{name}.png"),
            ],
            input=pixels.numpy().tobytes(),
            check=True,
        )
    with (folder / "metrics.json").open("x", encoding="utf-8") as file:
        json.dump(report, file, indent=2, allow_nan=False)
    with (folder / "splats.safetensors").open("xb") as file:
        file.write(
            save(
                {k: v.contiguous() for k, v in model.state_dict().items()},
                metadata={"step": str(step)},
            )
        )


def fit_photos(photos, triangles, regions, seed, output, steps=1000, device="cuda"):
    """Return the fitted TriangleSplats without splitting or pruning.

    Use hair_shell inputs and seed arrays plus a boolean hair mask. Each step
    fits one full-resolution view. Save black-premultiplied PNGs, errors in
    [0,1] units and model state at 0, 250, 1000 and the final step.
    """
    if type(steps) is not int or steps < 0:
        raise ValueError("Expected a nonnegative integer step count")
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    if any(output.iterdir()):
        raise FileExistsError(f"Expected empty output directory: {output}")
    _validate(photos, triangles, regions, 0)
    if "hair" not in seed:
        raise ValueError("Expected boolean hair mask in seed")
    model = TriangleSplats(
        torch.from_numpy(triangles),
        torch.from_numpy(regions),
        **{k: torch.from_numpy(v) for k, v in seed.items()},
    ).to(device)
    model.features.requires_grad_(False)
    views = {
        name: _prepare(photos[name], triangles, regions, device) for name in _VIEWS
    }

    # Keep metric offsets conservative while fitting appearance in only 1k steps.
    groups = model.optimizer_groups()
    rates = {
        model.rgb: 0.009,
        model.sh: 0.003,
        model.opacity_logits: 0.02,
        model.log_scale: 0.003,
        model.quats: 0.001,
    }
    for group in groups:
        group["lr"] = rates.get(group["params"][0], group["lr"])
    optimizer = torch.optim.Adam(groups, fused=model.rgb.is_cuda)
    schedule = torch.optim.lr_scheduler.CosineAnnealingLR(
        optimizer, max(1, steps), eta_min=1e-6
    )
    _snapshot(model, views, output, 0)
    for step in range(1, steps + 1):
        optimizer.zero_grad(set_to_none=True)
        name = _VIEWS[(step - 1) % len(_VIEWS)]
        loss = _render(model, views[name], head_only=name != "front")[1]["loss"]
        loss.backward()
        torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        optimizer.step()
        with torch.no_grad():
            model.rgb.clamp_(0, 1)
        schedule.step()
        if step in (250, 1000, steps):
            _snapshot(model, views, output, step)
    return model
