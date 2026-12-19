"""CPU yaw for combined GNM v4 and SMPL-X tracks in OpenCV coordinates."""

import numpy as np

_HEAD = 17821


def _neck_rings(triangles, regions):
    # Region 8 includes the strip and the torso. Only the strip touches GNM.
    body = triangles[regions == 8]
    rim = np.unique(body[body < _HEAD])
    skin = triangles[regions == 0]
    if (
        len(rim) < 3
        or (body < _HEAD).all(axis=1).any()
        or (triangles[regions != 8] >= _HEAD).any()
    ):
        raise ValueError("Expected a bridged GNM neck")

    # The rebuilt collar continues into equal-size GNM rings up to the jaw.
    depth = np.full(_HEAD, -1, np.int32)
    depth[triangles[(regions > 0) & (regions < 8)]] = -2
    depth[rim] = 0
    rings = [rim]
    while True:
        neighbors = skin[(depth[skin] == len(rings) - 1).any(axis=1)]
        row = np.unique(neighbors[depth[neighbors] == -1])
        if len(row) != len(rim):
            break
        depth[row] = len(rings)
        rings.append(row)
    if len(rings) < 2:
        raise ValueError("Missing GNM neck rings")
    return np.stack(rings)


def turn_neck(vertices, triangles, regions, degrees):
    """Turn about +Y per frame, easing from a fixed seam to rigid jaw and skull."""
    if (
        vertices.ndim != 3
        or vertices.shape[1] <= _HEAD
        or vertices.shape[2] != 3
        or vertices.dtype != np.float32
        or not np.isfinite(vertices).all()
        or degrees.shape != (len(vertices),)
        or degrees.dtype.kind != "f"
        or not np.isfinite(degrees).all()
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
        raise ValueError(
            "Expected float32 XYZ tracks, labeled triangles and one angle per frame"
        )

    rings = _neck_rings(triangles, regions)
    weight = np.ones(_HEAD)
    # Keep the last three rings rigid with the jaw to avoid folding thin chin faces.
    blend = rings[: max(2, len(rings) - 2)]
    t = np.linspace(0, 1, len(blend))[:, None]
    weight[blend] = t * t * (3 - 2 * t)

    out = vertices.copy()
    for i in np.flatnonzero(degrees):
        head = vertices[i, :_HEAD]
        px, _, pz = head[rings[-1]].mean(axis=0, dtype=np.float64)
        angle = np.deg2rad(float(degrees[i])) * weight
        c, s = np.cos(angle), np.sin(angle)
        x, z = head[:, 0] - px, head[:, 2] - pz
        out[i, :_HEAD, 0] = px + c * x + s * z
        out[i, :_HEAD, 2] = pz - s * x + c * z
        out[i, rings[0]] = head[rings[0]]
    return out
