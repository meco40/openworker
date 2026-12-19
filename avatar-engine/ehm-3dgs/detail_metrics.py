"""Masked RGB and detail metrics for offline learning frames."""

import math

import torch


@torch.no_grad()
def measure_region(rgb: torch.Tensor, target: torch.Tensor, mask: torch.Tensor) -> dict:
    """Compare float32 RGB images in [0, 1]. Ignore values outside the mask.

    Empty masks return zeros. PSNR is capped at 120 dB. Gradient MAE compares
    signed differences over horizontal and vertical pairs inside the mask.
    The ratio compares mean absolute gradients (render / target). With no
    pairs or two flat regions it is 1. For a flat target alone use 1e-8.
    """
    if mask.ndim != 2 or rgb.shape != (3, *mask.shape) or target.shape != rgb.shape:
        raise ValueError("Expected two [3,H,W] images and an [H,W] mask")
    if (
        rgb.dtype != torch.float32
        or target.dtype != torch.float32
        or mask.dtype != torch.bool
    ):
        raise ValueError("Expected float32 images and a bool mask")
    if not rgb.device == target.device == mask.device:
        raise ValueError("Images and mask must share a device")

    rendered, reference = rgb[:, mask], target[:, mask]
    pixels = rendered.shape[1]
    if not pixels:
        return {
            "pixels": 0,
            "mae": 0.0,
            "psnrDb": 0.0,
            "gradientMae": 0.0,
            "gradientRatio": 0.0,
        }
    for values in (rendered, reference):
        if not ((values >= 0) & (values <= 1)).all():
            raise ValueError("Masked RGB values must be finite and in [0, 1]")

    horizontal = mask[:, :-1] & mask[:, 1:]
    vertical = mask[:-1, :] & mask[1:, :]

    def gradients(image):
        dx = image.diff(dim=2)[:, horizontal]
        dy = image.diff(dim=1)[:, vertical]
        return torch.cat((dx, dy), dim=1)

    actual, expected = gradients(rgb), gradients(target)
    gradient_mae, ratio = 0.0, 1.0
    if actual.numel():
        gradient_mae = (actual - expected).abs().mean().item()
        strength = actual.abs().mean().item()
        baseline = expected.abs().mean().item()
        if strength or baseline:
            ratio = strength / (baseline or 1e-8)

    error = rendered - reference
    return {
        "pixels": pixels,
        "mae": error.abs().mean().item(),
        "psnrDb": -10 * math.log10(max(error.square().mean().item(), 1e-12)),
        "gradientMae": gradient_mae,
        "gradientRatio": ratio,
    }
