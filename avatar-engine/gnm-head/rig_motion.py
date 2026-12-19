"""Independent GNM skull and SMPL-X torso motion in OpenCV camera space."""

import numpy as np
from plate_motion import _rotation

_HEAD = 17821


def _poses(vertices, ids):
    if len(ids) < 3:
        raise ValueError("Missing rigid anchors")
    points = vertices[:, ids].astype(np.float64)
    centers = points.mean(axis=1)
    points -= centers[:, None]
    rotation = _rotation(points[:1], points).transpose(0, 2, 1)
    poses = np.empty((len(vertices), 3, 4), np.float32)
    poses[:, :, :3] = rotation
    poses[:, :, 3] = centers - rotation @ centers[0]
    poses[0] = np.eye(3, 4)
    return poses


def rig_motion(vertices, triangles, regions):
    """Return head and shoulder [R|t] tracks mapping frame 0 to each frame, R @ x + t."""
    if (
        vertices.ndim != 3
        or not len(vertices)
        or vertices.shape[1] <= _HEAD
        or vertices.shape[2] != 3
        or vertices.dtype.kind not in "fiu"
        or not np.isfinite(vertices).all()
        or triangles.ndim != 2
        or triangles.shape[1] != 3
        or not len(triangles)
        or triangles.dtype.kind not in "iu"
        or triangles.min() < 0
        or triangles.max() >= vertices.shape[1]
        or regions.shape != (len(triangles),)
        or regions.dtype.kind not in "iu"
        or regions.min() < 0
        or regions.max() > 8
    ):
        raise ValueError("Expected finite combined XYZ tracks and labeled triangles")

    skin = np.setdiff1d(triangles[regions == 0], triangles[regions != 0])
    skin = skin[skin < _HEAD]
    if not len(skin):
        raise ValueError("Missing GNM skin")
    # OpenCV y increases downwards. Keep the cap above the unlabeled brows.
    y = vertices[0, skin, 1].astype(np.float64)
    limit = y.min() + 0.30 * np.ptp(y)
    eyes = np.unique(triangles[(regions == 1) | (regions == 2)])
    if len(eyes):
        limit = min(limit, y.min() + 0.65 * (np.median(vertices[0, eyes, 1]) - y.min()))

    # Region 8 includes the bridge. Drop even the torso vertices shared with it.
    body = triangles[regions == 8]
    pure = (body >= _HEAD).all(axis=1)
    shoulders = np.setdiff1d(body[pure], body[~pure])
    return _poses(vertices, skin[y <= limit]), _poses(vertices, shoulders)
