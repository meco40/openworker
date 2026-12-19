"""Distil the frozen chest-up teacher from native learning frames only."""

import random
import sys

import torch
from capture import CHEST_UP
from perceptual import training_lpips
from personal_detail import _apply_delta, _conv, texture_loss
from torch import nn
from torch.nn import functional as F


class StudentRefiner(nn.Module):
    """Keep subpixels on a short path and gather context at 1/8 resolution."""

    def __init__(self):
        super().__init__()
        self.personal = None
        self.stem = nn.Sequential(nn.Conv2d(128, 32, 1), nn.SiLU())
        self.down = _conv(32, 48, 2)
        self.context = nn.Sequential(
            _conv(48, 64, 2),
            _conv(64, 64),
            nn.Conv2d(64, 64, 3, padding=2, dilation=2),
            nn.SiLU(),
            nn.Conv2d(64, 64, 3, padding=4, dilation=4),
            nn.SiLU(),
            _conv(64, 64),
            nn.Conv2d(64, 48 * 4, 1),
            nn.PixelShuffle(2),
        )
        self.up = nn.Sequential(nn.Conv2d(48, 32 * 4, 3, padding=1), nn.PixelShuffle(2))
        self.out = nn.Conv2d(32, 12, 3, padding=1)
        nn.init.zeros_(self.out.weight)
        nn.init.zeros_(self.out.bias)

    def prepare_inference(self):
        self.eval().requires_grad_(False)
        bf16 = self.out.weight.is_cuda and torch.cuda.is_bf16_supported()
        # Keep projected vertex IDs, calibration and local face heads in FP32.
        for layer in (self.stem, self.down, self.context, self.up, self.out):
            layer.to(
                dtype=torch.bfloat16 if bf16 else torch.float32,
                memory_format=torch.channels_last,
            )

    def _batch(self, features, alpha):
        h, w = alpha.shape[-2:]
        x = features.to(dtype=self.out.weight.dtype)
        if h % 8 or w % 8:
            x = F.pad(x, (0, -w % 8, 0, -h % 8))
        x = F.pixel_unshuffle(x, 2).contiguous(memory_format=torch.channels_last)
        fine = self.stem(x)
        mid = self.down(fine)
        fine = fine + self.up(mid + self.context(mid))
        delta = F.pixel_shuffle(self.out(F.silu(fine)), 2)[:, :, :h, :w]
        # Raster RGB already contains opacity. Only the correction needs alpha.
        return _apply_delta(features[:, :3], delta.float(), alpha, alpha)

    def forward(self, features, alpha):
        if alpha.ndim != 2 or features.shape != (32, *alpha.shape):
            raise ValueError("Expected 32xHxW features and HxW alpha")
        return self._batch(features[None], alpha[None, None])[0]


def _patches(avatar, sample, rng):
    inputs, _, mask = sample
    h, w = mask.shape
    side = min(256, h, w) // 8 * 8
    if side < 48:
        raise ValueError("Student fitting requires at least 48 pixels")
    device = avatar.means.device
    # Allocate outside inference mode so autograd can save student inputs.
    patches = torch.empty(
        (4, 36, side, side),
        device=device,
        dtype=torch.float32,
        memory_format=torch.channels_last,
    )
    with torch.inference_mode():
        features, alpha = avatar.raster(
            *(t.to(device) for t in inputs), w, h, detail=True
        )
        target = avatar.refiner(features, alpha)
        cells = (F.avg_pool2d(alpha[None], 8)[0] > 0.05).nonzero()
        if not len(cells):
            raise ValueError("No visible teacher foreground")
        # Stratify from crown to shoulders and preserve the full-frame shuffle phase.
        indices = [int((i + rng.random()) * len(cells) / 4) for i in range(4)]
        rng.shuffle(indices)
        for patch, (row, col) in zip(patches, cells[indices].tolist(), strict=True):
            y = min(max(0, row - side // 16), (h - side) // 8) * 8
            x = min(max(0, col - side // 16), (w - side) // 8) * 8
            rows, cols = slice(y, y + side), slice(x, x + side)
            patch[:32].copy_(features[:, rows, cols])
            patch[32].copy_(alpha[rows, cols])
            patch[33:].copy_(target[:, rows, cols])
    return patches


def fit_student(avatar, banks, steps=4000):
    """Expect frozen premium inference weights and banks in CHEST_UP order."""
    if not avatar.premium or avatar.with_hands:
        raise ValueError("Student requires premium without hands")
    if avatar.training or any(p.requires_grad for p in avatar.parameters()):
        raise ValueError("Expected a frozen teacher in eval mode")
    if (
        len(banks) != len(CHEST_UP)
        or not all(banks)
        or type(steps) is not int
        or steps < 1
    ):
        raise ValueError("Expected three learning banks and positive steps")

    device = avatar.means.device
    bf16 = device.type == "cuda" and torch.cuda.is_bf16_supported()
    model = StudentRefiner().to(device, memory_format=torch.channels_last)
    lpips = training_lpips(device)
    opt = torch.optim.AdamW(model.parameters(), lr=0.0015, weight_decay=0.002)
    schedule = torch.optim.lr_scheduler.CosineAnnealingLR(opt, steps, eta_min=0.00008)
    rng = random.Random(7)
    samples = [(bank, i) for bank in banks for i in range(len(bank))]
    for step in range(steps):
        if step % 2 == 0:
            index = step // 2 % len(samples)
            if index == 0:
                rng.shuffle(samples)
            bank, row = samples[index]
            patches = _patches(avatar, bank[row], rng)
        batch = patches[2:] if step % 2 else patches[:2]
        opt.zero_grad(set_to_none=True)
        with torch.autocast("cuda", dtype=torch.bfloat16, enabled=bf16):
            rgb = model._batch(batch[:, :32], batch[:, 32:33])
        # Ignore artificial crop boundaries in the full-frame teacher comparison.
        margin = min(32, batch.shape[-1] // 8)
        inner = slice(margin, -margin)
        detail, reference = rgb[:, :, inner, inner], batch[:, 33:, inner, inner]
        distance = lpips(detail, reference)
        loss = texture_loss(detail, reference) + 0.15 * distance
        loss.backward()
        torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0, error_if_nonfinite=True)
        opt.step()
        schedule.step()
        if (step + 1) % 400 == 0 or step + 1 == steps:
            print(
                f"Student {step + 1}/{steps} teacher LPIPS {distance.item():.5f}",
                file=sys.stderr,
                flush=True,
            )
    model.zero_grad(set_to_none=True)
    return model.eval().requires_grad_(False)
