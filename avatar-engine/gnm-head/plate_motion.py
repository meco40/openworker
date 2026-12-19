"""Time-coherent source plate selection in OpenCV camera coordinates."""

import numpy as np


def _rotation(a, b):
    """Proper Kabsch rotations for centered row vectors, a @ R = b."""
    u, s, vt = np.linalg.svd(a.swapaxes(-1, -2) @ b)
    if np.any(s[:, 1] <= s[:, 0] * 1e-8):
        raise ValueError("Degenerate head anchors")
    u[:, :, -1] *= np.sign(np.linalg.det(u @ vt))[:, None]
    return u @ vt


def _path(cost):
    # Allow pauses and both directions. Cap the seek penalty so a new turn
    # can switch to a distant segment instead of dragging through wrong views.
    frames = np.arange(cost.shape[1])
    step = np.abs(frames[:, None] - frames)
    penalty = np.minimum(0.06, 0.0001 * step + 0.0006 * np.maximum(step - 1, 0) ** 2)
    back = np.empty(cost.shape, dtype=np.int32)
    score = cost[0]
    for i in range(1, len(cost)):
        candidates = penalty + score
        back[i] = candidates.argmin(axis=1)
        score = cost[i] + candidates[frames, back[i]]
    indices = np.empty(len(cost), dtype=np.int32)
    indices[-1] = score.argmin()
    for i in range(len(cost) - 1, 0, -1):
        indices[i - 1] = back[i, indices[i]]
    return indices


def select_motion(source, target, triangles, regions):
    """Return source indices, [R|t] mapping source XYZ to target XYZ, and
    per-frame upper-head RMS distance in the input units (GNM meters).
    """
    if (
        source.ndim != 3
        or target.ndim != 3
        or source.shape[2] != 3
        or source.shape[1:] != target.shape[1:]
        or not len(source)
        or not len(target)
        or triangles.ndim != 2
        or triangles.shape[1] != 3
        or not len(triangles)
        or triangles.dtype.kind not in "iu"
        or triangles.min() < 0
        or triangles.max() >= source.shape[1]
        or regions.shape != (len(triangles),)
        or regions.dtype.kind not in "iu"
        or regions.min() < 0
        or regions.max() > 8
    ):
        raise ValueError("Expected matching XYZ tracks and labeled triangles")

    skin = np.setdiff1d(triangles[regions == 0], triangles[regions != 0])
    if len(skin) < 3:
        raise ValueError("Missing head anchors")
    # OpenCV y points down. Freeze the same upper skull vertices for both clips.
    y = np.median(source[:: max(1, len(source) // 32), skin, 1], axis=0)
    ids = skin[y <= y.min() + 0.42 * np.ptp(y)]
    if len(ids) < 3:
        ids = skin[np.argsort(y)[:3]]
    points = np.concatenate((source[:, ids], target[:, ids]), dtype=np.float64)
    if not np.isfinite(points).all():
        raise ValueError("Non-finite head anchors")
    centers = points.mean(axis=1)
    points -= centers[:, None]
    poses = _rotation(points[:1], points)
    n = len(source)
    # Half the squared chord distance approximates squared radians. Give
    # camera translation a smaller weight, normalized by head size.
    radius = np.sqrt(np.mean(np.sum(points[0] ** 2, axis=1)))
    cost = 0.5 * np.sum((poses[n:, None] - poses[:n]) ** 2, axis=(2, 3))
    cost += (
        np.sum((centers[n:, None] - centers[:n]) ** 2, axis=2) * (0.25 / radius) ** 2
    )
    indices = _path(cost)

    a, b = points[indices], points[n:]
    rotation = _rotation(a, b)
    offset = centers[n:] - np.einsum("ti,tij->tj", centers[indices], rotation)
    transforms = np.concatenate((rotation.swapaxes(1, 2), offset[:, :, None]), axis=2)
    errors = np.sqrt(np.mean(np.sum((a @ rotation - b) ** 2, axis=2), axis=1))
    return indices, transforms.astype(np.float32), errors.astype(np.float32)
