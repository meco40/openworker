"""CPU visual hull for fitted, identically indexed GNM heads with a torso."""

import numpy as np

_VIEWS = ("front", "left45", "right45", "portrait_34", "smile_teeth", "frown")
_STEP = 0.004


def _validate(photos, triangles, regions, budget):
    if (
        set(photos) != set(_VIEWS)
        or isinstance(budget, bool)
        or not isinstance(budget, (int, np.integer))
        or budget < 0
    ):
        raise ValueError("Expected six named views and a nonnegative integer budget")
    count = len(photos["front"]["vertices"])
    if (
        triangles.dtype != np.int32
        or triangles.ndim != 2
        or triangles.shape[1] != 3
        or not triangles.size
        or triangles.min() < 0
        or triangles.max() >= count
        or regions.dtype != np.uint8
        or regions.shape != (len(triangles),)
        or regions.max() > 8
        or not (regions == 0).any()
    ):
        raise ValueError("Expected valid combined mesh indices and per-face regions")
    for photo in photos.values():
        v, k = photo["vertices"], photo["K"]
        rgb, alpha = photo["rgb"], photo["alpha"]
        if (
            v.dtype != np.float32
            or v.shape != (count, 3)
            or not np.isfinite(v).all()
            or (v[:, 2] <= 0).any()
            or k.dtype != np.float32
            or k.shape != (3, 3)
            or not np.isfinite(k).all()
            or min(k[0, 0], k[1, 1]) <= 0
            or k[1, 0] != 0
            or (k[2] != [0, 0, 1]).any()
            or alpha.dtype != np.uint8
            or alpha.ndim != 2
            or not alpha.size
            or rgb.dtype != np.uint8
            or rgb.shape != (*alpha.shape, 3)
        ):
            raise ValueError(
                "Expected camera-space vertices, OpenCV K and matching RGB/alpha"
            )


def _silhouette(uv, faces, height):
    """Conservative horizontal mesh span per pixel row, including thin triangles."""
    left = np.full(height, np.inf)
    right = -left
    x, y = uv.T
    row = np.floor(y).clip(0, height - 1).astype(int)
    a, b = faces.flatten(), np.roll(faces, -1, axis=1).ravel()
    np.minimum.at(left, row[a], x[a])
    np.maximum.at(right, row[a], x[a])
    # Each edge also crosses all integer scanlines between its endpoints.
    swap = y[a] > y[b]
    a[swap], b[swap] = b[swap], a[swap]
    n = row[b] - row[a]
    i = np.repeat(np.arange(len(a)), n)
    r = row[a[i]] + np.arange(len(i)) - np.repeat(n.cumsum() - n, n) + 1
    a, b = a[i], b[i]
    u = x[a] + (r - y[a]) * (x[b] - x[a]) / (y[b] - y[a])
    for j in (r - 1, r):
        np.minimum.at(left, j, u)
        np.maximum.at(right, j, u)
    return left, right


def _geometry(vertices, faces):
    a, b, c = vertices[faces.T]
    normal = np.cross(b - a, c - a)
    area = np.linalg.norm(normal, axis=1)
    return area, normal / np.maximum(area[:, None], 1e-12)


def _anchors(front, faces, regions, budget):
    skin = front[faces[regions == 0].ravel()]
    lo, hi = skin.min(axis=0), skin.max(axis=0)
    center = (lo + hi) / 2
    radius = (hi[0] - lo[0]) / 2
    area, normals = _geometry(front, faces)
    torso = regions == 8
    top = front[faces, 1].min(axis=1)
    area[~((regions == 0) | (torso & (top < hi[1] + radius)))] = 0
    rng = np.random.default_rng(0)
    count = max(2048, 4 * budget) if budget else 0
    cdf = np.cumsum(area, dtype=np.float64)
    ids = np.searchsorted(cdf, rng.random(count) * cdf[-1], side="right")
    ids = ids[ids < len(faces)]
    bary = rng.dirichlet(np.ones(3), len(ids)).astype(np.float32)
    p = np.einsum("ni,nij->nj", bary, front[faces[ids]])
    radial = p - center
    x, _, z = radial.T
    shoulder = torso[ids]
    # Orient either winding away from the head axis, upwards on the shoulders.
    radial[:, 1] = np.where(shoulder, -radius, np.minimum(p[:, 1] - lo[1] - radius, 0))
    sign = np.sign((radial * normals[ids]).sum(axis=1))
    nx, ny, nz = (normals[ids] * sign[:, None]).T
    crown = (p[:, 1] < lo[1] + 0.7 * radius) & (ny < 0)
    side = (np.abs(x) > 0.5 * radius) & (x * nx > 0)
    rear = (z > 0) & (nz > 0)
    keep = (crown | side | rear | (shoulder & (ny < -0.5))) & (nz > -0.45)
    keep &= (np.abs(x) < 1.8 * radius) & (p[:, 1] < hi[1] + radius)
    keep &= (z > -0.45 * radius) | crown
    # Track central, anterior skin samples by triangle ID across all poses.
    mid = front[faces].mean(axis=1)
    cheek = (
        (regions == 0)
        & (mid[:, 2] < center[2] - 0.5 * radius)
        & (np.abs(mid[:, 0] - center[0]) < 0.6 * radius)
        & (np.abs(mid[:, 1] - lo[1] - 1.25 * radius) < 0.55 * radius)
    )
    return ids[keep], bary[keep], sign[keep], faces[cheek]


def _project(xyz, k):
    uvz = xyz @ k.T
    return uvz[:, :2] / uvz[:, 2:]


def _skin_color(photo, cheeks):
    h, w = photo["alpha"].shape
    u, y = _project(photo["vertices"][cheeks].mean(axis=1), photo["K"]).T
    ok = (u >= 0) & (u < w) & (y >= 0) & (y < h)
    pixels = y[ok].astype(int), u[ok].astype(int)
    samples = photo["rgb"][pixels][photo["alpha"][pixels] >= 230]
    return np.median(samples, axis=0) if len(samples) else None


def _boundary(photos, triangles, regions, budget):
    ids, bary, sign, cheeks = _anchors(
        photos["front"]["vertices"], triangles, regions, budget
    )
    faces = triangles[ids]
    # Carve the connected foreground along each normal in all six deformed meshes.
    steps = 24
    limit = np.full(len(ids), steps, np.int32)
    views = []
    for name in _VIEWS:
        if not limit.any():
            break
        photo = photos[name]
        v, k, alpha = photo["vertices"], photo["K"], photo["alpha"]
        h, w = alpha.shape
        area, normal = _geometry(v, faces)
        base = np.einsum("ni,nij->nj", bary, v[faces])
        delta = normal * (sign * _STEP)[:, None]
        limit[area < 1e-10] = 0
        clean = alpha >= 230
        clean[:, 1:-1] &= clean[:, :-2] & clean[:, 2:]
        clean[1:-1] &= clean[:-2] & clean[2:]
        for step in range(steps + 1):
            i = np.flatnonzero(limit >= max(1, step))
            if not len(i):
                break
            xyz = base[i] + delta[i] * step
            if (xyz[:, 2] <= 0).any():
                valid = xyz[:, 2] > 0
                limit[i[~valid]] = 0
                i, xyz = i[valid], xyz[valid]
            u, y = _project(xyz, k).T
            inside = (u >= 0) & (u < w) & (y >= 0) & (y < h)
            fg = clean[y[inside].astype(int), u[inside].astype(int)]
            limit[i[inside][~fg]] = max(0, step - 1)
        views.append((photo, base, delta))

    # A cropped view supplies no colour. Never sample through the projected mesh.
    i = np.flatnonzero((limit > 0) & (limit < steps))
    colors = np.zeros((len(i), 3), np.float32)
    votes = np.zeros(len(i), np.int32)
    blocked = np.zeros(len(i), bool)
    for photo, base, delta in views:
        if not len(i):
            break
        k, v = photo["K"], photo["vertices"]
        h, w = photo["alpha"].shape
        left, right = _silhouette(_project(v, k), triangles, h)
        xyz = base[i] + delta[i] * limit[i, None].astype(np.float32)
        u, y = _project(xyz, k).T
        j = np.flatnonzero((u >= 0) & (u < w) & (y >= 0) & (y < h))
        row = y[j].astype(int)
        outside = (u[j] < left[row] - 1) | (u[j] > right[row] + 1)
        # A rear point may be occluded. Never put a foreground point over the face.
        depth = v[triangles[regions == 0], 2]
        blocked[j] |= ~outside & (xyz[j, 2] < (depth.min() + depth.max()) / 2)
        j = j[outside]
        pixels = y[j].astype(int), u[j].astype(int)
        samples = photo["rgb"][pixels]
        blocked[j] |= photo["alpha"][pixels] < 230
        skin = _skin_color(photo, cheeks)
        if skin is not None:
            blocked[j] |= np.linalg.norm(samples - skin, axis=1) <= 35
        colors[j] += samples
        votes[j] += 1

    selected = np.flatnonzero((votes >= 2) & ~blocked)[:budget]
    rgb = colors[selected] / (255 * votes[selected, None])
    i = i[selected]
    offsets = np.zeros((len(i), 3), np.float32)
    offsets[:, 2] = sign[i] * limit[i] * _STEP
    scales = np.full_like(
        offsets, np.clip(0.15 / np.sqrt(max(1, len(i))), 0.001, 0.006)
    )
    scales[:, 2] = np.minimum(scales[:, 2] / 2, np.abs(offsets[:, 2]) / 3)
    return {
        "face_ids": ids[i].astype(np.int64),
        "bary": bary[i],
        "offsets": offsets,
        "scales": scales,
        "rgb": rgb.astype(np.float32),
    }


def _frame(v, faces):
    a, b, c = v[faces.T]
    tangent = b - a
    length = np.linalg.norm(tangent, axis=1)
    tangent /= np.maximum(length[:, None], 1e-7)
    normal = np.cross(tangent, c - a)
    height = np.linalg.norm(normal, axis=1)
    normal /= np.maximum(height[:, None], 1e-7)
    axes = np.stack((tangent, np.cross(normal, tangent), normal), axis=1)
    return axes, (length > 1e-7) & (height > 1e-7)


def _nearest(points, mid, pool):
    """Share a nearest triangle centroid per centimetre cell, in bounded batches."""
    cells, inverse = np.unique(np.floor(points * 100), axis=0, return_inverse=True)
    centers = (cells + 0.5) * 0.01
    anchors = mid[pool]
    norm = (anchors * anchors).sum(1)
    nearest = np.empty(len(cells), np.int64)
    for start in range(0, len(cells), 256):
        block = slice(start, start + 256)
        dist = norm - 2 * centers[block] @ anchors.T
        nearest[block] = pool[dist.argmin(1)]
    return nearest, inverse.ravel()


def _volume(photos, triangles, regions, count):
    """Lift dark exterior pixels into the space behind the temples and ears."""
    front = photos["front"]
    v, k = front["vertices"], front["K"]
    skin = v[triangles[regions == 0].ravel()]
    lo, hi = skin.min(0), skin.max(0)
    center = (lo + hi) / 2
    radius = (hi[1] - lo[1]) / 3.5
    if radius <= 0 or front["alpha"].min() >= 230:
        return
    left, right = _silhouette(_project(v, k), triangles, len(front["alpha"]))
    x = np.arange(front["alpha"].shape[1])
    outside = (x < left[:, None] - 2) | (x > right[:, None] + 1)
    rows, cols = np.nonzero(
        outside
        & np.isfinite(left[:, None])
        & (front["alpha"] >= 230)
        & (front["rgb"].max(2) < 100)
    )
    if not len(rows):
        return
    rng = np.random.default_rng(1)
    pick = rng.integers(len(rows), size=max(2048, 3 * count))
    rays = np.column_stack((cols[pick], rows[pick], np.ones(len(pick)))).astype(
        np.float32
    )
    rays[:, :2] += rng.uniform(0.05, 0.95, (len(pick), 2))
    depth = center[2] + radius * rng.uniform(-0.35, 1.4, len(pick)).astype(np.float32)
    points = (rays @ np.linalg.inv(k).T) * depth[:, None]
    x, y, _ = points.T
    side = (
        (abs(x - center[0]) < 1.95 * radius)
        & (y > lo[1] + 0.35 * radius)
        & (y < hi[1] + 0.5 * radius)
    )
    points, pick = points[side], pick[side]
    if not len(points):
        return

    # Keep the full displacement in TriangleSplats' tangent/bitangent/normal frame.
    mid = v[triangles].mean(1)
    pool = np.flatnonzero(
        ((regions == 0) | (regions == 8))
        & (mid[:, 1] < hi[1] + radius)
        & (mid[:, 2] > center[2] - 0.55 * radius)
    )
    if not len(pool):
        return
    nearest, cell = _nearest(points, mid, pool)
    ids = nearest[cell]
    frames, valid = _frame(v, triangles[nearest])
    offsets = np.einsum("nij,nj->ni", frames[cell], points - mid[ids])
    colors = front["rgb"][rows[pick], cols[pick]].astype(np.float32)
    votes = np.ones(len(ids), np.int32)
    keep = valid[cell]
    for name in _VIEWS[1:]:
        photo = photos[name]
        verts = photo["vertices"]
        h, w = photo["alpha"].shape
        left, right = _silhouette(_project(verts, photo["K"]), triangles, h)
        depth = verts[triangles[regions == 0], 2]
        middle = (depth.min() + depth.max()) / 2
        frames, valid = _frame(verts, triangles[nearest])
        keep &= valid[cell]
        i = np.flatnonzero(keep)
        xyz = verts[triangles[nearest]].mean(1)[cell[i]]
        xyz += np.einsum("nji,nj->ni", frames[cell[i]], offsets[i])
        positive = xyz[:, 2] > 0
        keep[i] = positive
        i, xyz = i[positive], xyz[positive]
        u, y = _project(xyz, photo["K"]).T
        j = np.flatnonzero((u >= 0) & (u < w) & (y >= 0) & (y < h))
        row, col = y[j].astype(int), u[j].astype(int)
        exterior = (u[j] < left[row] - 1) | (u[j] > right[row] + 1)
        samples = photo["rgb"][row, col]
        keep[i[j]] = (photo["alpha"][row, col] >= 230) & (
            exterior | (xyz[j, 2] >= middle)
        )
        dark = exterior & (samples.max(1) < 100)
        colors[i[j[dark]]] += samples[dark]
        votes[i[j[dark]]] += 1
    i = np.flatnonzero(keep & (votes >= 2))[:count]
    rgb = colors[i] / (255 * votes[i, None])
    return {
        "face_ids": ids[i],
        "bary": np.full_like(offsets[i], 1 / 3),
        "offsets": offsets[i],
        "scales": np.full_like(offsets[i], 0.0012),
        "rgb": rgb.astype(np.float32),
    }


def hair_shell(photos, triangles, regions, budget):
    """Return triangle-local shell and volume splats on original region 0/8 IDs."""
    _validate(photos, triangles, regions, budget)
    budget = int(budget)
    shell = _boundary(photos, triangles, regions, min(45000, (budget + 2) // 3))
    count = min(140000, budget - len(shell["face_ids"]))
    fill = count and _volume(photos, triangles, regions, count)
    if not fill:
        return shell
    return {key: np.concatenate((value, fill[key])) for key, value in shell.items()}
