"""Differentiable scan conversion of the projected SMPL-X tooth fronts."""

import torch


def dental_maps(xy: torch.Tensor, height: int, width: int) -> torch.Tensor:
    """Rasterize [B,120,2] in patch coordinates (pixel centres at i + 0.5).

    Returns [B,3,H,W] coverage of upper front, lower front and open gap.
    """
    if xy.ndim != 3 or xy.shape[1:] != (120, 2):
        raise ValueError("Expected projected teeth [B,120,2]")
    # SMPLX.add_teeth: both roots, both edges, then four unused back rows.
    upper, lower, top, bottom = xy[:, :60].float().split(15, dim=1)
    start = torch.stack((upper, bottom, top), dim=1)
    end = torch.stack((top, lower, bottom), dim=1)
    polygon = torch.cat((start, end.flip(2)), dim=2)
    coverage = polygon_coverage(polygon, height, width)
    x, y = polygon.unbind(-1)
    x1, y1 = x.roll(-1, 2), y.roll(-1, 2)

    # A closed or crossed bite winds in the opposite direction in the gap.
    winding = (x * y1 - x1 * y)[:, :2].sum((1, 2)).sign()
    gap = coverage[:, 2] * winding[:, None, None]
    gap = torch.where(gap > 1e-5, gap, 0.0)
    return torch.cat((coverage[:, :2].abs(), gap[:, None]), dim=1).clamp(0, 1)


def polygon_coverage(polygon, height, width):
    """Signed antialiased coverage for batched contours [B, C, vertices, 2]."""
    x, y = polygon.unbind(-1)
    x1, y1 = x.roll(-1, 2), y.roll(-1, 2)

    # Signed horizontal span of each contour segment inside each pixel column.
    # Opposite crossings cancel, so there are no internal triangle seams.
    column = torch.arange(width, device=x.device, dtype=x.dtype)
    left = (x[..., None] - column).clamp(0, 1)
    right = (x1[..., None] - column).clamp(0, 1)
    span = right - left
    dx = x1 - x
    mid = column + (left + right) * 0.5
    # Centred interpolation gives identical crossings on retraced edges.
    offset = mid - ((x + x1) * 0.5)[..., None]
    t = offset / torch.where(dx.abs() < 1e-6, 1.0, dx)[..., None]
    crossing = ((y + y1) * 0.5)[..., None] + (y1 - y)[..., None] * t.clamp(-0.5, 0.5)

    # Split each crossing between adjacent scanlines, then integrate vertically.
    # Storage is O(B * W * (30 + H)), including for offline batches.
    crossing = crossing.clamp(0, height)
    row = crossing.long()
    fraction = crossing - row
    delta = x.new_zeros((*polygon.shape[:2], height + 2, width))
    a, b = span * (1 - fraction), span * fraction
    if x.is_cuda and not polygon.requires_grad:
        # Exact binary fractions make coincident CUDA sums independent of warp order.
        a = (a * 262144).round() / 262144
        b = (b * 262144).round() / 262144
    delta.scatter_add_(2, row, a)
    delta.scatter_add_(2, row + 1, b)
    return delta[:, :, :height].cumsum(2)
