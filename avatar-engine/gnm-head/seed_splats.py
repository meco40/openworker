"""Deterministic CPU initialization of triangle-bound splats in metres."""

import numpy as np
from hair_shell import _VIEWS, _geometry, _project, _validate, hair_shell


def _depth(photo, triangles):
    """Rasterize both windings at pixel centres, interpolating reciprocal z."""
    h, w = photo["alpha"].shape
    v = photo["vertices"]
    uv = _project(v, photo["K"])[triangles]
    lo = np.floor(uv.min(1).clip(0, (w, h))).astype(int)
    hi = np.ceil(uv.max(1).clip(0, (w, h))).astype(int)
    width, height = (hi - lo).T
    a, b, c = uv.transpose(1, 0, 2)
    bx, by = (b - a).T
    cx, cy = (c - a).T
    det = bx * cy - by * cx
    za, zb, zc = 1 / v[triangles.T, 2]
    end = np.cumsum(width * height * (abs(det) > 1e-8))
    start = np.r_[0, end[:-1]]
    buf = np.zeros((h, w), np.float32)
    # Bound temporary storage even for large, cropped torso triangles.
    for first in range(0, end[-1], 262144):
        j = np.arange(first, min(first + 262144, end[-1]))
        i = np.searchsorted(end, j, side="right")
        y, x = np.divmod(j - start[i], width[i])
        x += lo[i, 0]
        y += lo[i, 1]
        dx, dy = x + 0.5 - a[i, 0], y + 0.5 - a[i, 1]
        u = (dx * cy[i] - dy * cx[i]) / det[i]
        t = (dy * bx[i] - dx * by[i]) / det[i]
        hit = (u >= 0) & (t >= 0) & (u + t <= 1)
        z = (1 - u - t) * za[i] + u * zb[i] + t * zc[i]
        np.maximum.at(buf, (y[hit], x[hit]), z[hit])
    return 1 / np.maximum(buf, 1e-12)


def _observe(views, faces, bary, colors=None):
    seen = np.zeros(len(faces), bool)
    for j, (photo, depth) in enumerate(views):
        p = np.einsum("ni,nij->nj", bary, photo["vertices"][faces])
        x, y = _project(p, photo["K"]).T
        h, w = depth.shape
        i = np.flatnonzero((x >= 0) & (x < w) & (y >= 0) & (y < h))
        px = y[i].astype(int), x[i].astype(int)
        # Allow a pixel of depth variation on tilted surfaces.
        tol = np.minimum(0.002, p[i, 2] / min(photo["K"][0, 0], photo["K"][1, 1]))
        ok = (photo["alpha"][px] >= 230) & (p[i, 2] <= depth[px] + tol)
        seen[i[ok]] = True
        if colors is not None:
            colors[j, i[ok]] = photo["rgb"][px][ok]
    return seen


def _skin_samples(colors):
    # RVM includes occluding hair and clothing. Retain the actually seen skin
    # colour when another view exposes the same triangle under the occluder.
    r, g, b = colors.transpose(2, 0, 1)
    exposed = (r - b > 24) & (r > g) & (g > b) & (g > 72)
    covered = (r < 90) & ~exposed & exposed.any(axis=0)
    colors[covered] = np.nan


def seed_splats(photos, triangles, regions, budget=340000, hair_budget=170000):
    """Reserve up to hair_budget (at most half the total) for the visual hull."""
    _validate(photos, triangles, regions, budget)
    if (
        not budget
        or isinstance(hair_budget, bool)
        or not isinstance(hair_budget, (int, np.integer))
        or hair_budget < 0
    ):
        raise ValueError("Expected positive budget and nonnegative hair_budget")
    shell = hair_shell(
        photos, triangles, regions, min(int(hair_budget), int(budget) // 2)
    )
    n = int(budget) - len(shell["face_ids"])
    rng = np.random.default_rng(0)
    views = [(photos[k], _depth(photos[k], triangles)) for k in _VIEWS]
    area = _geometry(photos["front"]["vertices"], triangles)[0] * 0.5
    area[(area < 1e-12) | (regions == 7)] = 0

    # Estimate visible area, including partially cropped faces. Keep a small
    # reserve for both eye layers and mouth anatomy even behind closed lids/lips.
    probes = np.repeat(triangles, 8, axis=0)
    points = rng.dirichlet(np.ones(3), len(probes)).astype(np.float32)
    hits = _observe(views, probes, points).reshape(-1, 8)
    visible = hits.mean(1)
    protected = np.isin(regions, [1, 3, 4, 5])
    coverage = np.where(protected, np.maximum(visible, 0.08), visible)
    surface = np.bincount(regions, area * coverage, minlength=9)
    if not surface.any():
        raise ValueError("No usable mesh surface")
    # Region 1 includes the irises. Reserve density independently of torso size.
    share = np.array([0.48, 0.09, 0.04, 0.035, 0.035, 0.02, 0.06, 0, 0.05]) * (
        surface > 0
    )
    share += (1 - share.sum()) * surface / surface.sum()
    counts = (surface > 0).astype(int)
    if n < counts.sum():
        counts[np.argsort(-share)[n:]] = 0
    else:
        counts += np.diff(
            np.rint(np.r_[0, share.cumsum()] * (n - counts.sum())).astype(int)
        )
    ids = np.empty(n, np.int64)
    bary = rng.dirichlet(np.ones(3), n).astype(np.float32)
    rgb = np.full_like(bary, np.nan)
    scales = np.empty_like(bary)
    pos = 0
    for label in np.flatnonzero(counts):
        pool = np.flatnonzero((regions == label) & (area > 0) & (coverage > 0))
        weights = area[pool].astype(float)
        if label == 1:  # Give small iris triangles a share by face count too.
            weights += 0.25 * weights.mean()
        weights *= coverage[pool]
        stop = pos + counts[label]
        block = slice(pos, stop)
        radius = np.clip(np.sqrt(surface[label] / counts[label]), 0.00008, 0.004)
        scales[block] = (radius, radius, radius * 0.25)
        ids[block] = rng.choice(pool, counts[label], p=weights / weights.sum())
        pending = np.arange(pos, stop)
        for attempt in range(17):
            faces = ids[pending]
            if attempt == 16:  # Thin clipped slivers always have a known visible probe.
                bary[pending] = points[8 * faces + hits[faces].argmax(1)]
            colors = np.full((len(views), len(pending), 3), np.nan, np.float32)
            seen = _observe(views, triangles[faces], bary[pending], colors)
            if label == 0:
                _skin_samples(colors)
            rgb[pending[seen]] = np.nanmedian(colors[:, seen], axis=0)
            pending = pending[~seen & (visible[faces] > 0)]
            if not len(pending):
                break
            bary[pending] = rng.dirichlet(np.ones(3), len(pending))
        pos = stop
        sample = rgb[block]
        known = np.isfinite(sample[:, 0])
        if not known.all():
            fallback = {
                1: (95, 78, 64),
                3: (150, 140, 128),
                4: (150, 140, 128),
                5: (120, 55, 60),
            }
            sample[~known] = (
                np.median(sample[known], axis=0) if known.any() else fallback[label]
            )
        if label in (3, 4):
            sample *= np.minimum(1, 215 / np.maximum(sample.max(1, keepdims=True), 1))

    result = {
        "face_ids": ids,
        "bary": bary,
        "offsets": np.zeros_like(bary),
        "scales": scales,
        "rgb": rgb / 255,
    }
    result = {k: np.concatenate((v, shell[k])) for k, v in result.items()}
    result["hair"] = np.arange(int(budget)) >= n
    return result
