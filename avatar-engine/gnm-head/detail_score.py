"""Native-pixel GNM Gate 1 crops from a single combined OpenCV track frame."""

import math
import sys
from pathlib import Path

import torch

sys.path.append(str(Path(__file__).resolve().parents[1] / "ehm-3dgs"))
from holdout_metrics import _ssim


def _eye_split(x):
    # Find the empty interval between whole triangles, before clipping or occlusion.
    low, order = x.amin(1).sort()
    high = x.amax(1)[order].cummax(0).values
    gaps = torch.where(low[1:] > high[:-1])[0]
    if len(gaps) != 1:
        return None
    i = gaps[0]
    return (low[i + 1] + high[i]) / 2


def _visible(uv, z, group, h, w):
    """As in seed_splats._depth, compare reciprocal depths at pixel centres."""
    limit = uv.new_tensor([w, h])
    detail = uv[group != 0].flatten(0, 1).clamp(min=uv.new_zeros(2), max=limit)
    lo = uv.amin(1).maximum(detail.amin(0)).minimum(limit).floor().long()
    hi = uv.amax(1).minimum(detail.amax(0)).clamp_min(0).ceil().long()
    width, height = (hi - lo).clamp_min(0).T
    a, b, c = uv.unbind(1)
    bx, by = (b - a).T
    cx, cy = (c - a).T
    det = bx * cy - by * cx
    sizes = width * height * (det.abs() > 1e-8)
    end = sizes.cumsum(0)
    start = end - sizes
    za, zb, zc = z.reciprocal().T
    depth = uv.new_zeros((3, h * w))
    count = int(end[-1])
    for first in range(0, count, 262144):
        j = torch.arange(first, min(first + 262144, count), device=uv.device)
        i = torch.searchsorted(end, j, right=True)
        x = lo[i, 0] + (j - start[i]) % width[i]
        y = lo[i, 1] + (j - start[i]) // width[i]
        dx, dy = x + 0.5 - a[i, 0], y + 0.5 - a[i, 1]
        u = (dx * cy[i] - dy * cx[i]) / det[i]
        v = (dy * bx[i] - dx * by[i]) / det[i]
        hit = (u >= 0) & (v >= 0) & (u + v <= 1)
        inv = (1 - u - v) * za[i] + u * zb[i] + v * zc[i]
        index = (group[i] * h + y) * w + x
        depth.view(-1).scatter_reduce_(0, index[hit], inv[hit], "amax")
    other, eye, mouth = depth.view(3, h, w)
    return eye > torch.maximum(other, mouth), mouth > torch.maximum(other, eye)


@torch.inference_mode()
def score_frame(pred, target, vertices, triangles, regions, K, lpips):
    """Anatomical sides (left is viewer right), half-open [x0,y0,x1,y1] boxes.

    Pass an initialized perceptual.LPIPS. Null metrics mean unmeasurable.
    """
    if (
        pred.ndim != 3
        or pred.shape[0] != 3
        or pred.shape != target.shape
        or not pred.is_floating_point()
        or not target.is_floating_point()
    ):
        raise ValueError("Expected matching float RGB [3,H,W]")
    h, w = pred.shape[1:]
    projected = vertices.float() @ K.float().T
    if (triangles < 0).any():
        raise ValueError("Negative triangle index")
    xy = projected[:, :2] / projected[:, 2:]
    valid = torch.isfinite(xy).all(1) & (projected[:, 2] > 0)
    keep = valid[triangles].all(1)
    faces, labels = triangles[keep], regions[keep]
    eyes = (labels == 1) | (labels == 2)
    mouth = (labels >= 3) & (labels <= 6)
    group = eyes.long() + 2 * mouth.long()
    result = {
        name: {"box": None, "ssim": None, "lpips": None, "reason": "not_visible"}
        for name in ("left_eye", "right_eye", "mouth")
    }
    if not group.any():
        return result
    uv = xy[faces]
    split = _eye_split(uv[eyes, :, 0])
    eye_mask, mouth_mask = _visible(uv, projected[faces, 2], group, h, w)

    def measure(name, mask):
        y, x = torch.where(mask)
        if not len(x):
            return
        x0, y0, x1, y1 = int(x.min()), int(y.min()), int(x.max()) + 1, int(y.max()) + 1
        entry = result[name]
        entry["box"] = [x0, y0, x1, y1]
        if min(x1 - x0, y1 - y0) < 16:
            entry["reason"] = "too_small"
            return
        a, b = (image[:, y0:y1, x0:x1].float() for image in (pred, target))
        if (b.amax((1, 2)) == b.amin((1, 2))).all():
            entry["reason"] = "flat_target"
            return
        ssim = _ssim(a, b, torch.ones_like(mask[y0:y1, x0:x1]))
        distance = float(lpips(a[None], b[None]))
        if not math.isfinite(ssim) or not math.isfinite(distance) or distance < 0:
            raise ValueError(f"Invalid detail metrics for {name}")
        result[name] = {"box": entry["box"], "ssim": ssim, "lpips": distance}

    if split is None:
        for name in ("left_eye", "right_eye"):
            result[name]["reason"] = "ambiguous_eyes"
    else:
        left = torch.arange(w, device=pred.device) + 0.5 >= split
        measure("left_eye", eye_mask & left)
        measure("right_eye", eye_mask & ~left)
    measure("mouth", mouth_mask)
    return result
