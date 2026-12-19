"""GNM teacher B. Only the splat features and the residual U-Net learn."""

import sys
from pathlib import Path

import numpy as np
import torch
from learning_pack import PHOTOS, VIDEOS
from teacher_data import training_view
from torch import nn
from torch.nn import functional as F

sys.path.append(str(Path(__file__).resolve().parents[1] / "ehm-3dgs"))
from patchgan import PatchGAN
from perceptual import training_lpips
from premium_fit import _adversarial
from temporal_loss import temporal_loss
from training import _detail_loss


class StyleUNet(nn.Module):
    """Modulate both decoder scales with a per-view style from the bottleneck."""

    def __init__(self):
        super().__init__()
        self.full_res = nn.Conv2d(36, 16, 1)
        self.half_res = nn.Conv2d(16, 32, 3, 2, 1)
        self.core = nn.Sequential(
            nn.Conv2d(32, 48, 3, 2, 1),
            nn.SiLU(),
            nn.Conv2d(48, 48, 3, padding=1),
            nn.SiLU(),
        )
        self.style = nn.Linear(48, 2 * (32 + 16))
        self.up1 = nn.Conv2d(48 + 32, 32, 3, padding=1)
        self.up2 = nn.Conv2d(32 + 16, 16, 3, padding=1)
        self.out = nn.Conv2d(16, 3, 1)
        nn.init.zeros_(self.out.weight)
        nn.init.zeros_(self.out.bias)

    def forward(self, x):
        full = F.silu(self.full_res(x))
        half = F.silu(self.half_res(full))
        x = self.core(half)
        styles = self.style(x.float().mean((2, 3))).split((64, 32), 1)
        for layer, skip, style in zip((self.up1, self.up2), (half, full), styles):
            gain, bias = style[:, :, None, None].chunk(2, 1)
            x = F.interpolate(x, skip.shape[-2:], mode="bilinear", align_corners=False)
            x = F.silu(layer(torch.cat((x, skip), 1)) * (1 + gain) + bias)
        return self.out(x)


def render_detail(refiner, rgb, alpha, features):
    """Return premultiplied CHW RGB from the three TriangleSplats outputs."""
    x = torch.cat((rgb, alpha, features), 0)[None]
    with torch.autocast(
        "cuda",
        dtype=torch.bfloat16,
        enabled=x.is_cuda and torch.cuda.is_bf16_supported(),
    ):
        delta = refiner(x)[0].float().tanh()
    return torch.minimum((rgb + 0.25 * alpha * delta).clamp_min(0), alpha)


def _probabilities(data, weights, examples):
    if type(examples) is not int or examples < 1:
        raise ValueError("Expected a positive example count")
    if set(data) != set(VIDEOS + PHOTOS) or set(weights) != set(data):
        raise ValueError("Expected exactly three learning clips and six photos")
    prob = {}
    for role, frames in data.items():
        p = np.asarray(weights[role], dtype=np.float64)
        if (
            not frames
            or (role in PHOTOS and len(frames) != 1)
            or p.shape != (len(frames),)
            or not np.isfinite(p).all()
            or p.min() <= 0
        ):
            raise ValueError(f"Invalid frame bank or weights for {role}")
        p = p / p.max()
        prob[role] = p / p.sum()
    return prob


def _batches(prob, examples):
    rng = np.random.default_rng(7)
    video = 0
    for start in range(0, examples, 4):
        batch = []
        count = min(4, examples - start)
        while len(batch) < count:
            i = start + len(batch)
            if i % 8 == 7:
                batch.append((PHOTOS[(i // 8) % len(PHOTOS)], 0, False))
                continue
            role = VIDEOS[video % len(VIDEOS)]
            video += 1
            p = prob[role]
            j = int(rng.choice(len(p), p=p))
            # learning_pack verifies complete, ordered frameIndex = arange(n).
            if not batch and count >= 2 and len(p) > 1:
                k = j + 1 if j == 0 or (j + 1 < len(p) and rng.integers(2)) else j - 1
                batch.extend(((role, min(j, k), False), (role, max(j, k), True)))
            else:
                batch.append((role, j, False))
        yield batch


def _regions(labels):
    return torch.stack(
        (
            (labels == 1) | (labels == 2),
            (labels == 3) | (labels == 4),
            labels == 6,
            labels == 7,
            labels == 0,
        ),
        1,
    ).float()


def _detail_maps(visible):
    eyes, teeth, lips, hair, skin = visible.detach()
    hairline = torch.minimum(hair, F.max_pool2d(skin[None], 9, 1, 4)[0])
    return torch.stack((eyes, teeth, lips, hairline))


def _render(model, refiner, frame, regions):
    colors, matte = training_view(frame)
    mask = matte[0].float() / 255
    target = colors.float() / 255 * mask
    h, w = mask.shape
    # Rasterize labels in the same pass for actual occlusion and coverage.
    attrs = torch.cat((model.features, regions), 1)
    rgb, alpha, channels = torch.func.functional_call(
        model, {"features": attrs}, (frame["vertices"], frame["K"], w, h)
    )
    pred = render_detail(refiner, rgb.detach(), alpha.detach(), channels[:32])
    if "face_mask" in frame:
        pred = pred * mask
        channels = channels * mask
    return pred, target, mask, _detail_maps(channels[32:])


def _patches(pred, target, maps, mask):
    h, w = mask.shape
    size = min(256, h, w)
    if size < 24:
        return None
    scores = F.avg_pool2d(maps, 16, 16, ceil_mode=True)
    peak, pos = scores.flatten(1).max(1)
    boxes = []
    for index in pos[peak > 0.01].tolist():
        y, x = divmod(index, scores.shape[2])
        y = min(h - size, max(0, y * 16 + 8 - size // 2))
        x = min(w - size, max(0, x * 16 + 8 - size // 2))
        boxes.append((slice(y, y + size), slice(x, x + size)))
    if not boxes:
        return None
    keep = torch.stack([mask[box].mean() for box in boxes]) > 0.5
    if not keep.any():
        return None
    return tuple(
        torch.stack([im[:, y, x] for y, x in boxes])[keep] for im in (pred, target)
    )


def fit_detail(
    model,
    data,
    weights,
    output: Path,
    examples=18000,
    device="cuda",
    snapshot=None,
    batches=None,
):
    """Fit in memory. The caller owns output and saves model.features and refiner."""
    if batches is None:
        batches = _batches(_probabilities(data, weights, examples), examples)
    perceptual = training_lpips(device)
    refiner = StyleUNet().to(device, memory_format=torch.channels_last)
    net = PatchGAN().to(device, memory_format=torch.channels_last)
    critic = torch.optim.Adam(net.parameters(), lr=1e-4, betas=(0.0, 0.99))
    model.requires_grad_(False)
    model.features.requires_grad_(True)
    opt = torch.optim.Adam(
        [
            {"params": [model.features], "lr": 2e-4},
            {"params": refiner.parameters(), "lr": 3.5e-4},
        ]
    )
    schedule = torch.optim.lr_scheduler.CosineAnnealingLR(
        opt, (examples + 3) // 4, eta_min=1e-6
    )
    regions = _regions(model.labels)
    matmul = torch.backends.cuda.matmul
    old = matmul.allow_tf32, torch.backends.cudnn.allow_tf32
    seen = 0
    gan_steps = 0
    try:
        matmul.allow_tf32 = torch.backends.cudnn.allow_tf32 = False
        for batch in batches:
            opt.zero_grad(set_to_none=True)
            critic.zero_grad(set_to_none=True)
            previous = None
            for role, index, paired in batch:
                pred, target, mask, maps = _render(
                    model, refiner, data[role][index], regions
                )
                weight = 1 + 4 * maps.sum(0) + 4 * maps[1]
                loss = _detail_loss(pred, target, weight, ssim=True)
                # Preserve colour transitions that disappear in channel-mean luminance.
                error = pred - target
                loss = loss + 0.08 * (
                    (error.diff(dim=1).abs() * weight[1:]).mean()
                    + (error.diff(dim=2).abs() * weight[:, 1:]).mean()
                )
                loss = loss + 0.25 * perceptual(pred[None], target[None])
                if paired:
                    if previous is None:
                        raise ValueError("Temporal pair without a preceding frame")
                    a, b, m = previous
                    loss = loss + 0.3 * temporal_loss(a, pred, b, target, m, mask)
                previous = pred.detach(), target, mask
                if seen >= examples * 2 // 3:
                    crops = _patches(pred, target, maps, mask)
                    if crops is not None:
                        loss = loss + 0.02 * _adversarial(net, *crops, len(batch))
                        gan_steps += 1
                (loss / len(batch)).backward()
                seen += 1
            nn.utils.clip_grad_norm_(
                [model.features, *refiner.parameters()], 1.0, error_if_nonfinite=True
            )
            opt.step()
            schedule.step()
            nn.utils.clip_grad_norm_(net.parameters(), 1.0, error_if_nonfinite=True)
            critic.step()  # Adam skips parameters with no gradient.
            if seen % 100 == 0 or seen == examples:
                print(
                    f"B {seen}/{examples} loss {loss.item():.6f} GAN {gan_steps}",
                    file=sys.stderr,
                    flush=True,
                )
            if (
                snapshot
                and seen in (1000, 4000, 8000, 12000, 15000)
                and seen < examples
            ):
                snapshot(refiner, output / f"step_{seen}")
    finally:
        matmul.allow_tf32, torch.backends.cudnn.allow_tf32 = old
    if seen != examples:
        raise RuntimeError("Incomplete detail training")
    return refiner.eval()
