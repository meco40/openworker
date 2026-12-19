"""Split or prune UV Gaussians between phases, before rebuilding the optimizer."""

import torch
from gaussian_model import PersonalAvatar, _multiply
from torch import nn
from torch.nn import functional as F

MIN_OPACITY = 0.01


def _select_uv(avatar, uv):
    """Keep the vertex prefix and apply the same UV row order to every point field."""
    n, k = len(avatar.means), avatar.vertex_count
    ids = torch.cat((torch.arange(k, device=uv.device), uv + k))
    for name in ("uvTriangles", "uvBary", "uvOrigin", "uvFrame", "uvSize"):
        setattr(avatar, name, getattr(avatar, name)[uv])
    fields = (
        "means",
        "quats",
        "scales",
        "opacities",
        "colors",
        "anchors",
        "offset",
        "rotation",
        "log_scale",
        "opacity_delta",
        "color_delta",
        "basis",
    )
    if avatar.neural:
        fields += ("regions", "features", "tint")
    if avatar.premium:
        fields += ("sh",)
    for name in fields:
        value = getattr(avatar, name)
        # basis and tint store three consecutive rows per Gaussian.
        rows = value.reshape(n, -1)[ids].reshape(-1, *value.shape[1:])
        if isinstance(value, nn.Parameter):
            rows = nn.Parameter(rows, requires_grad=value.requires_grad)
        setattr(avatar, name, rows)


@torch.no_grad()
def prune(avatar: PersonalAvatar) -> int:
    """Remove transparent UV points, preserving rig vertices and tooth surfaces."""
    k = avatar.vertex_count
    opacity = avatar.opacity_logits(slice(k, None)).sigmoid()
    remove = opacity < MIN_OPACITY
    if k == 10595 and remove.numel():
        # EHM stores both dental arches in the last 120 rig vertices.
        remove &= ~(avatar.uvTriangles >= k - 120).all(dim=1)
    count = int(remove.sum())
    if count:
        _select_uv(avatar, torch.where(~remove)[0])
    return count


@torch.no_grad()
def densify(avatar: PersonalAvatar, saliency: torch.Tensor, budget: int) -> int:
    """Split up to budget UV points in place by per-point error/gradient magnitude [N]."""
    n, k = len(avatar.means), avatar.vertex_count
    if saliency.shape != (n,) or not torch.isfinite(saliency).all():
        raise ValueError("Expected finite scores [N]")
    if type(budget) is not int or budget < 0:
        raise ValueError("Expected a nonnegative split count")
    # Keep both the point count and the flattened RGB bases within reload limits.
    count = min(budget, n - k, 1_000_000 - n)
    if count <= 0:
        return 0
    priority = saliency[k:].to(avatar.means).abs()
    if avatar.neural:
        regions = avatar.regions[k:]
        if avatar.premium:
            # Eye/lip points also belong to the face. Avoid counting them twice.
            weights = regions * priority.new_tensor([0.75, 0.5, 1.25])
            priority = priority * (1 + weights.amax(dim=1))
        else:
            priority = priority * (1 + regions @ priority.new_tensor([0.75, 1.5, 6.0]))
        if avatar.premium:
            # Both children must survive the immediately following prune.
            parent = avatar.opacity_logits(slice(k, None)).sigmoid()
            priority.masked_fill_(parent <= 1 - (1 - MIN_OPACITY) ** 2, 0)
        if avatar.premium and not avatar.with_hands:
            priority.masked_fill_(avatar.regions[k:, 0] > 0, 0)
    values, uv = priority.topk(count)
    uv = uv[values > 0]
    if not len(uv):
        return 0
    ids = k + uv

    # Split along the trained longest axis. 0.6² + 0.8² preserves its variance.
    scales = avatar.trained_scales(ids)
    length, axis = scales.max(1, keepdim=True)
    unit = torch.zeros_like(scales).scatter_(1, axis, 1)
    delta = F.pad(avatar.rotation[ids], (1, 0), value=1)
    quat = F.normalize(_multiply(avatar.quats[ids], delta), dim=1)
    w, v = quat.split((1, 3), dim=1)
    direction = unit + 2 * torch.linalg.cross(v, torch.linalg.cross(v, unit) + w * unit)
    shift = 0.6 * length * direction

    # Match the trained transmittance (1 - child_alpha)^2 = 1 - parent_alpha.
    logits = avatar.opacities[ids].logit()
    correction = F.softplus(0.5 * F.softplus(avatar.opacity_logits(ids)))
    opacity = (logits - correction).sigmoid().clamp_min(torch.finfo(logits.dtype).tiny)

    _select_uv(avatar, torch.cat((torch.arange(n - k, device=uv.device), uv)))
    avatar.means[ids] -= shift
    avatar.means[n:] += shift
    avatar.scales[ids] *= 1 - 0.2 * unit
    avatar.scales[n:] = avatar.scales[ids]
    avatar.opacities[ids] = opacity
    avatar.opacities[n:] = opacity
    return len(ids)
