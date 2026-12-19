"""Visible GNM face anchors from the frontal speech training frames."""

import numpy as np
import torch
from hair_shell import _geometry, _project
from seed_splats import _depth, _observe, _skin_samples
from triangle_splats import TriangleSplats

_COUNTS = (117000, 15000, 11000, 8000, 7000, 6000, 16000)


def _indices(frames, faces, labels):
    # Dental arch separation is independent of head rotation and translation.
    arches = [np.unique(faces[labels == i]) for i in (3, 4)]
    if not all(map(len, arches)):
        return np.linspace(0, len(frames) - 1, min(6, len(frames)), dtype=int)
    upper, lower = [
        torch.as_tensor(a, device=frames[0]["vertices"].device) for a in arches
    ]
    gap = (
        torch.stack(
            [
                (v[upper].mean(0) - v[lower].mean(0)).norm()
                for v in (f["vertices"] for f in frames)
            ]
        )
        .cpu()
        .numpy()
    )
    result = []
    for i, block in enumerate(
        np.array_split(np.arange(len(frames)), min(6, len(frames)))
    ):
        rank = (1, 0, 0.5)[i % 3]
        if gap.argmax() in block:
            rank = 1
        elif gap.argmin() in block:
            rank = 0
        ordered = block[np.argsort(gap[block], kind="stable")]
        result.append(ordered[round(rank * (len(block) - 1))])
    return result


def _view(frame, faces, labels):
    photo = {
        k: frame[k].detach().cpu().numpy() for k in ("vertices", "K", "rgb", "alpha")
    }
    photo["rgb"] = photo["rgb"].transpose(1, 2, 0)
    photo["alpha"] = photo["alpha"][0]
    depth = _depth(photo, faces)
    alpha = np.where(depth < 1e10, photo["alpha"], 0)
    uv = _project(photo["vertices"], photo["K"])
    eyes = uv[np.unique(faces[(labels == 1) | (labels == 2)])]
    lips = uv[np.unique(faces[labels == 6])]
    if len(eyes) and len(lips):
        cx, cy = eyes.mean(0)
        span = lips[:, 1].mean() - cy
        if span > 0:
            y, x = np.ogrid[: alpha.shape[0], : alpha.shape[1]]
            x, y = abs(x - cx) / span, (y - cy) / span
            alpha[(x > 1.18) | (y < -1.35) | (y > 1.8)] = 0
            # The foreground matte also includes hair. Compare the forehead
            # and temples to the cheeks, leaving brows and facial hair intact.
            rgb = photo["rgb"]
            cheeks = rgb[
                (alpha >= 230) & (x > 0.3) & (x < 0.75) & (y > 0.25) & (y < 0.65)
            ]
            if len(cheeks):
                rim = (alpha >= 230) & ((y < -0.5) | ((x > 0.84) & (y < 0.6)))
                skin = np.median(cheeks, axis=0)
                alpha[rim] *= np.linalg.norm(rgb[rim] - skin, axis=1) < 90
    photo["alpha"] = alpha
    return photo, depth


@torch.no_grad()
def make_seed(frames, triangles, regions):
    """Keep the original combined topology but anchor only observed GNM points."""
    if not frames:
        raise ValueError("Expected frontal training frames")
    triangles = torch.as_tensor(triangles).cpu()
    regions = torch.as_tensor(regions).cpu()
    faces, labels = triangles.numpy(), regions.numpy()
    views = [_view(frames[i], faces, labels) for i in _indices(frames, faces, labels)]
    area = np.mean([_geometry(p["vertices"], faces)[0] for p, _ in views], axis=0) * 0.5
    rng = np.random.default_rng(0)
    pool = np.flatnonzero((labels <= 6) & (area > 1e-12))
    probes = np.repeat(faces[pool], 8, axis=0)
    bary = rng.dirichlet(np.ones(3), len(probes)).astype(np.float32)
    hits = _observe(views, probes, bary).reshape(-1, 8)
    pool = pool[hits.any(1)]
    parts = []
    for label, count in enumerate(_COUNTS):
        ids = pool[labels[pool] == label]
        if not len(ids):
            continue
        weights = area[ids].astype(float)
        surface = weights.sum()
        if label == 1:
            weights += 0.25 * weights.mean()  # Include small iris triangles.
        ids = rng.choice(ids, 2 * count, p=weights / weights.sum())
        bary = rng.dirichlet(np.ones(3), len(ids)).astype(np.float32)
        colors = np.full((len(views), len(ids), 3), np.nan, np.float32)
        seen = _observe(views, faces[ids], bary, colors)
        keep = np.flatnonzero(seen)[:count]
        if not len(keep):
            continue
        colors = colors[:, keep]
        if label == 0:
            _skin_samples(colors)
        rgb = np.nanmedian(colors, axis=0) / 255
        radius = np.clip(np.sqrt(surface * seen.mean() / len(keep)), 0.00008, 0.004)
        scales = np.full_like(rgb, radius)
        scales[:, 2] *= 0.25
        parts.append((ids[keep], bary[keep], scales, rgb))
    if not parts:
        raise ValueError("No visible GNM face")
    ids, bary, scales, rgb = [torch.from_numpy(np.concatenate(a)) for a in zip(*parts)]
    return TriangleSplats(
        triangles, regions, ids, bary, torch.zeros_like(bary), scales, rgb
    ).to(frames[0]["vertices"].device)
