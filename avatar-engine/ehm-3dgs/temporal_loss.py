"""Temporal supervision for consecutive frames of the same clip."""

import torch
from torch.nn import functional as F


def temporal_loss(pred_a, pred_b, target_a, target_b, mask_a, mask_b):
    """Compare signed changes in premultiplied CHW RGB using shared HW coverage."""
    weight = torch.minimum(mask_a, mask_b).float()
    error = ((pred_b - pred_a) - (target_b - target_a)) * weight
    # Sum before taking L1 so partial edge blocks retain their actual weight.
    loss = error.abs().sum()
    for size in (2, 4):
        blocks = F.avg_pool2d(error, size, ceil_mode=True, divisor_override=1)
        loss = loss + blocks.abs().sum()
    return loss / (3 * error.shape[0] * weight.sum().clamp_min(1e-8))
