"""Synthetic CUDA smoke test. No input files, model weights or holdout metrics."""

import json
import math


def _render(centers):
    """Two fixed layers in camera space, near red over far blue on black."""
    import torch

    x, y, z = centers.unbind(1)
    u, v = x / z, y / z
    scale = 16 / z

    # Columns of R diag(sigma), rotated by opposite angles around camera Z.
    axes = centers.new_tensor(
        [
            [[0.24, -0.06, 0], [0.18, 0.08, 0], [0, 0, 0.20]],
            [[0.24, 0.06, 0], [-0.18, 0.08, 0], [0, 0, 0.20]],
        ]
    )
    # Apply the perspective Jacobian to each axis, then form J Sigma J^T.
    ax, ay, az = axes.unbind(1)
    px = scale[:, None] * (ax - u[:, None] * az)
    py = scale[:, None] * (ay - v[:, None] * az)
    xx = px.square().sum(1) + 0.25
    yy = py.square().sum(1) + 0.25
    xy = (px * py).sum(1)

    grid = torch.arange(-8, 9, device=centers.device, dtype=centers.dtype)
    dx = grid[None, :, None] - scale * x
    dy = grid[:, None, None] - scale * y
    distance2 = (yy * dx.square() - 2 * xy * dx * dy + xx * dy.square()) / (
        xx * yy - xy.square()
    )
    front, back = (0.8 * torch.exp(-0.5 * distance2)).unbind(-1)
    return torch.stack((front, torch.zeros_like(front), (1 - front) * back), dim=-1)


def probe() -> dict:
    result = {"synthetic": True, "ok": False}
    try:
        import torch
    except (ImportError, OSError):
        return {**result, "error": "PyTorch unavailable"}

    try:
        if not torch.cuda.is_available():
            return {**result, "error": "CUDA unavailable"}

        result["gpu"] = torch.cuda.get_device_name()
        torch.cuda.synchronize()
        torch.cuda.reset_peak_memory_stats()
        centers = torch.tensor(
            [[-0.1, 0.0, 2.0], [0.2, 0.1, 3.0]], device="cuda", requires_grad=True
        )
        target = _render(centers.new_tensor([[0.1, -0.1, 2.0], [0.0, 0.1, 3.0]]))
        before = (_render(centers) - target).square().mean()
        before.backward()
        with torch.no_grad():
            centers.sub_(centers.grad)
            after = (_render(centers) - target).square().mean()
        torch.cuda.synchronize()
        result["peakAllocatedBytes"] = torch.cuda.max_memory_allocated()
        initial, final = before.item(), after.item()
    except RuntimeError as exc:
        return {**result, "error": str(exc).split("\n", 1)[0]}

    if not (math.isfinite(initial) and 0 <= final < initial):
        return {**result, "error": "Expected a finite decrease in synthetic loss"}
    return {**result, "ok": True, "lossBefore": initial, "lossAfter": final}


if __name__ == "__main__":
    report = probe()
    print(json.dumps(report, allow_nan=False))
    raise SystemExit(0 if report["ok"] else 1)
