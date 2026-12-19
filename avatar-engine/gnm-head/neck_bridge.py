"""Join a fitted Google GNM head to posed EHM geometry, in memory on CPU."""

import numpy as np
from scipy import sparse
from scipy.sparse import csgraph
from scipy.sparse.linalg import splu


def neck_mask(gnm) -> np.ndarray:
    """Candidate vertices only. Follow Google's gnm_studio lower-neck fade."""
    return gnm.vertex_group_mask("skin") & (
        gnm.skinning_weights[1:].sum(axis=0) <= 0.28
    )


def _faces(faces, count):
    if (
        faces.ndim != 2
        or faces.shape[1] != 3
        or not len(faces)
        or faces.dtype.kind not in "iu"
        or faces.min() < 0
        or faces.max() >= count
        or (faces == np.roll(faces, 1, axis=1)).any()
    ):
        raise ValueError("Invalid triangle indices")
    return faces.astype(np.int32, copy=False)


def _edges(faces):
    return np.concatenate([faces[:, [i, (i + 1) % 3]] for i in range(3)])


def _boundary(faces):
    edges = _edges(faces)
    key = edges.min(axis=1).astype(np.int64) * (int(faces.max()) + 1) + edges.max(
        axis=1
    )
    order = np.argsort(key)
    paired = np.diff(key[order]) == 0
    starts = edges[order, 0]
    if (paired[:-1] & paired[1:]).any() or (paired & (np.diff(starts) == 0)).any():
        raise ValueError("Non-manifold or inconsistently wound mesh")
    single = order[~(np.r_[False, paired] | np.r_[paired, False])]
    return edges[single], single % len(faces)


def _loop(edges):
    successor = dict(edges.tolist())
    if (
        len(edges) < 3
        or len(successor) != len(edges)
        or set(successor.values()) != successor.keys()
    ):
        raise ValueError("Expected one simple neck boundary")
    ids = [min(successor)]
    while successor[ids[-1]] != ids[0]:
        ids.append(successor[ids[-1]])
    if len(ids) != len(edges):
        raise ValueError("Ambiguous neck boundaries")
    return np.asarray(ids, dtype=np.int32)


def _arc(points):
    step = np.linalg.norm(np.roll(points, -1, axis=0) - points, axis=1)
    if step.min() <= 1e-7:
        raise ValueError("Collapsed neck edge")
    return np.r_[0.0, step.cumsum()] / step.sum()


def _match(h, b):
    # Both loops run in the same direction. Fit one cyclic offset in arc length.
    ha, ba = _arc(h), _arc(b)
    grid = np.arange(256) / 256

    def sample(points, arc):
        return np.stack(
            [np.interp(grid, arc, np.r_[x, x[0]]) for x in points.T], axis=1
        )

    x, y = sample(h, ha), sample(b, ba)
    scores = np.fft.irfft(
        (np.fft.rfft(x, axis=0) * np.fft.rfft(y, axis=0).conj()).sum(axis=1)
    )
    return np.interp((ba[:-1] + grid[np.argmax(scores)]) % 1, ha, np.arange(len(ha)))


def _strip(h, b, seam):
    # Advance the side whose next edge midpoint comes first around the circle.
    n = len(h)
    if (
        seam.shape != b.shape
        or seam.dtype.kind != "f"
        or not np.isfinite(seam).all()
        or seam.min() < 0
        or seam.max() >= n
    ):
        raise ValueError("Invalid seam coordinates")
    steps = (np.roll(seam, -1) - seam) % n
    if steps.min() <= 0 or not np.isclose(steps.sum(), n):
        raise ValueError("Seam must wind exactly once")
    mid = (seam + steps / 2) % n
    j = int(mid.argmin())
    i = 0
    faces = []
    for k in np.argsort(np.r_[np.arange(n) + 0.5, mid], kind="stable"):
        if k < n:
            faces.append((h[(i + 1) % n], h[i], b[j]))
            i = (i + 1) % n
        else:
            faces.append((h[i], b[j], b[(j + 1) % len(b)]))
            j = (j + 1) % len(b)
    return np.asarray(faces, dtype=np.int32)


def _collar(faces, rim, count):
    # Harmonic displacement with the neck pinned and the sixth ring fixed.
    a, b = _edges(faces).T
    graph = sparse.csr_matrix((np.ones(len(a)), (a, b)), shape=(count, count))
    graph = graph.maximum(graph.T)
    distance = csgraph.dijkstra(graph, indices=rim, min_only=True, unweighted=True)
    if not np.isfinite(distance).all():
        raise ValueError("Disconnected EHM geometry remains after head removal")
    free = np.flatnonzero((distance > 0) & (distance < 6))
    lap = csgraph.laplacian(graph).tocsc()
    solve = splu(lap[free][:, free]).solve if len(free) else None
    return free, solve, graph[free][:, rim]


def _camera(k, frames):
    if (
        k.shape != (frames, 3, 3)
        or k.dtype != np.float32
        or not np.isfinite(k).all()
        or (k[:, (0, 1), (0, 1)] <= 0).any()
        or (k[:, 2] != [0, 0, 1]).any()
        or k[:, 1, 0].any()
    ):
        raise ValueError("Expected positive OpenCV intrinsics in original pixels")
    return k.astype(np.float64)


def _axis(points):
    centered = points - points.mean(axis=0)
    normal = np.cross(centered, np.roll(centered, -1, axis=0)).sum(axis=0)
    length = np.linalg.norm(normal)
    if length <= 1e-9:
        raise ValueError("Collapsed neck ring")
    return normal / length


def _normals(points, faces):
    a, b, c = points[faces.T]
    return np.cross(b - a, c - a)


def _neck_rows(faces, outer, depth):
    """Rebuild the flared bottom of the GNM neck as regular transition rings."""
    a, b = _edges(faces).T
    graph = sparse.csr_matrix((np.ones(len(a)), (a, b)))
    distance = csgraph.dijkstra(
        graph, directed=False, indices=outer, min_only=True, unweighted=True
    )
    keep = (distance[faces] >= depth).all(axis=1)
    edges, _ = _boundary(faces[keep])
    top = _loop(edges[(distance[edges] == depth).all(axis=1)])
    rows = np.stack(
        [top] + [np.flatnonzero(distance == i) for i in reversed(range(depth))]
    )
    a, b = rows[:-1], rows[1:]
    c, d = np.roll(a, -1, axis=1), np.roll(b, -1, axis=1)
    band = np.stack((c, a, b, c, b, d), axis=-1).reshape(-1, 3).astype(np.int32)
    return keep, rows, band


def bridge(
    head: dict,
    body_vertices: np.ndarray,
    body_faces: np.ndarray,
    body_K: np.ndarray,
    head_regions: np.ndarray,
    *,
    body_head_ids: np.ndarray,
    head_neck_mask: np.ndarray | None = None,
    seam: np.ndarray | None = None,
    collar_rows=0,
) -> dict:
    """Use matched frames of the same original image, OpenCV metres, positive z.

    body_head_ids [M] = ubody.ehm.smplx.smplx2flame_ind after align_teeth,
    including the cut rim. Remove triangles entirely within these IDs.
    Use ubody.smplx.faces_tensor and transforms @ homogeneous prior.means[:10595].
    head_neck_mask [V] bool = neck_mask(gnm) if skin has other openings.
    Reuse result['seam'] [body rim length] on identical topologies across clips.
    Head vertices/faces stay first, then compact torso, then seam faces (8).
    """
    hv = head["vertices"]
    t = len(hv)
    if (
        not t
        or hv.ndim != 3
        or hv.shape[2] != 3
        or body_vertices.shape != (t, 10595, 3)
        or any(
            v.dtype != np.float32 or not np.isfinite(v).all() or (v[..., 2] <= 0).any()
            for v in (hv, body_vertices)
        )
    ):
        raise ValueError("Expected finite float32 camera vertices with positive depth")
    k, bk = _camera(head["K"], t), _camera(body_K, t)
    n = hv.shape[1]
    hf = _faces(head["triangles"], n)
    bf = _faces(body_faces, 10595)
    if (
        head_regions.shape != (len(hf),)
        or head_regions.dtype.kind not in "iu"
        or head_regions.min() < 0
        or head_regions.max() > 7
    ):
        raise ValueError("Expected one head region 0..7 per face")
    edges, owners = _boundary(hf)
    neck = head_regions[owners] == 0
    if head_neck_mask is not None:
        if head_neck_mask.shape != (n,) or head_neck_mask.dtype != bool:
            raise ValueError("Invalid GNM neck mask")
        neck &= head_neck_mask[edges].all(axis=1)
    h = _loop(edges[neck])
    if collar_rows:
        keep, rows, band = _neck_rows(hf, h, collar_rows)
        if (head_regions[~keep] != 0).any():
            raise ValueError("Neck cut would affect facial anatomy")
        h = rows[0]
        hf = np.vstack((hf[keep], band))
        head_regions = np.r_[head_regions[keep], np.zeros(len(band), np.uint8)]

    if (
        body_head_ids.ndim != 1
        or body_head_ids.dtype.kind not in "iu"
        or not len(body_head_ids)
        or body_head_ids.min() < 0
        or body_head_ids.max() >= 10595
        or len(np.unique(body_head_ids)) != len(body_head_ids)
    ):
        raise ValueError("Invalid EHM head IDs")
    remove = np.isin(bf, body_head_ids).all(axis=1)
    if not remove.any() or remove.all():
        raise ValueError("Expected an EHM head and torso")
    # Only stitch shared cut edges. Never cap other anatomical openings.
    _boundary(bf)
    removed, _ = _boundary(bf[remove])
    kept, _ = _boundary(bf[~remove])
    cut = set(map(tuple, removed[:, ::-1]))
    rim = _loop(np.asarray([edge for edge in kept if tuple(edge) in cut]))[::-1]
    ids, inverse = np.unique(bf[~remove], return_inverse=True)
    torso = inverse.reshape(-1, 3).astype(np.int32)
    b = np.searchsorted(ids, rim)
    if not collar_rows:
        free, solve, weights = _collar(torso, b, len(ids))
        changed = torso[np.isin(torso, np.r_[free, b]).any(axis=1)]

    vertices = np.empty((t, n + len(ids), 3), np.float32)
    vertices[:, :n] = hv
    max_correction = 0.0
    min_cosine = 1.0
    for frame in range(t):
        ring = hv[frame, h].astype(np.float64)
        points = body_vertices[frame, ids].astype(np.float64)
        # Keep projected pixels and depth differences; intrinsics alone give no extrinsics.
        depth = points[:, 2] + (ring[:, 2].mean() - points[b, 2].mean())
        if depth.min() <= 0:
            raise ValueError("Torso behind GNM camera")
        rays = points @ np.linalg.solve(k[frame], bk[frame]).T
        points = rays * (depth / rays[:, 2])[:, None]
        axis = _axis(ring)
        min_cosine = min(min_cosine, axis @ _axis(points[b]))
        if min_cosine <= 0:
            raise ValueError("Incompatible neck orientation")
        if frame == 0:
            if seam is None:
                seam = _match(ring, points[b])
            strip = _strip(rows[-1] if collar_rows else h, b + n, seam)
            triangles = np.vstack((hf, torso + n, strip))
            remaining, _ = _boundary(triangles)
            if np.isin(remaining, np.r_[h, b + n]).any():
                raise ValueError("Open neck seam")
            left = seam.astype(np.int32)
            alpha = (seam - left)[:, None]
            gap = np.median(np.linalg.norm(ring - np.roll(ring, 1, axis=0), axis=1))
            if collar_rows:
                # The seam phase stays fixed for every frame and every view.
                order = np.argsort(seam)
                j = np.searchsorted(seam[order], np.arange(len(h))) % len(b)
                before_id, after_id = order[j - 1], order[j]
                frac = (
                    ((np.arange(len(h)) - seam[before_id]) % len(h))
                    / ((seam[after_id] - seam[before_id]) % len(h))
                )[:, None]
                mix = np.arange(1, collar_rows + 1)[:, None, None] / (collar_rows + 1)

        if collar_rows:
            base = points[b]
            lower = base[before_id] * (1 - frac) + base[after_id] * frac
            span = lower - ring
            normal = _axis(base)
            axial = (span @ normal)[:, None] * normal
            # Keep shoulders in the torso camera. Flare outward near the base.
            curve = ring + mix * axial + mix**2 * (span - axial)
            vertices[frame, rows[1:]] = curve
            vertices[frame, n:] = points
            across = np.linalg.norm(span, axis=1)
            if across.max() > np.linalg.norm(np.ptp(ring, axis=0)):
                raise ValueError(
                    "Excessive collar span, check cameras and frame pairing"
                )
            normals = _normals(vertices[frame], band).reshape(-1, 2, 3)
            if ((normals[:, 0] * normals[:, 1]).sum(1) <= 0).any():
                raise ValueError(f"Folded GNM collar at frame {frame}")
            if np.linalg.norm(_normals(vertices[frame], strip), axis=1).min() <= 1e-12:
                raise ValueError("Collapsed neck seam")
            max_correction = max(
                max_correction,
                np.linalg.norm(curve - hv[frame, rows[1:]], axis=2).max(),
            )
            gap = max(gap, float(np.max(np.linalg.norm(curve[-1] - lower, axis=1))))
            continue

        target = (
            ring[left] * (1 - alpha) + ring[(left + 1) % len(h)] * alpha - gap * axis
        )
        delta = target - points[b]
        correction = np.linalg.norm(delta, axis=1).max()
        max_correction = max(max_correction, correction)
        if correction > np.linalg.norm(np.ptp(ring, axis=0)) / 2:
            raise ValueError(
                "Excessive neck correction, check cameras and frame pairing"
            )
        before = _normals(points, changed)
        points[b] = target
        if solve is not None:
            points[free] += solve(weights @ delta)
        vertices[frame, n:] = points
        out = vertices[frame]
        if (
            not np.isfinite(out).all()
            or out[:, 2].min() <= 0
            or (np.sum(before * _normals(out[n:], changed), axis=1) <= 0).any()
            or np.linalg.norm(_normals(out, strip), axis=1).min() <= 1e-12
        ):
            raise ValueError("Invalid or folded neck geometry")

    return {
        "vertices": vertices,
        "triangles": triangles,
        "regions": np.r_[
            head_regions.astype(np.uint8), np.full(len(torso) + len(strip), 8, np.uint8)
        ],
        "seam": seam,
        "quality": {
            "seam_faces": len(strip),
            "removed_faces": int(remove.sum()),
            "strip_width_m": float(gap),
            "max_correction_m": float(max_correction),
            "max_axis_angle_deg": float(np.degrees(np.arccos(min_cosine))),
        },
    }
