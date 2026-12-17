"""Fit sharp, illumination-matched mouth exemplars from private training frames."""

import numpy as np
import torch
import torch.nn.functional as F


_Y, _X = np.mgrid[:64, :96].astype(np.float32)
_UV = np.stack(((_X - 18) / 60, (_Y - 32) / 60), axis=-1)
_SKIN = ((_X < 12) | (_X >= 84)) & (_Y >= 14) & (_Y < 50)
# The left and right cheeks can be in shade while the philtrum is in sunlight.
# Estimate a smooth illumination field from skin, never from lips or teeth.
_SKIN_ZONES = [(_SKIN & (_X < 12)), (_SKIN & (_X >= 84)),
               ((_X >= 27) & (_X < 47) & (_Y >= 16) & (_Y < 22)),
               ((_X >= 49) & (_X < 69) & (_Y >= 16) & (_Y < 22))]
_FIELD = np.stack([np.exp(-.5 * (((_X - _X[m].mean()) / 15) ** 2 +
                                  ((_Y - _Y[m].mean()) / 18) ** 2)) for m in _SKIN_ZONES])
_FIELD /= _FIELD.sum(axis=0)


def _geometry(xy, side):
    a = xy[:, 14]
    d = xy[:, 15] - a
    w2 = (d * d).sum(axis=1)
    eyes = np.linalg.norm(xy[:, 3] - xy[:, 0], axis=1)
    p = xy[:, 16:20] - a[:, None]
    offsets = (d[:, None, 0] * p[:, :, 1] - d[:, None, 1] * p[:, :, 0])
    offsets /= np.maximum(w2[:, None], 1e-12)
    width = np.sqrt(w2) / np.maximum(eyes, 1e-6)
    features = np.column_stack((offsets, width)).astype(np.float32)
    top, bottom, outer_top, outer_bottom = offsets.T
    valid = (np.isfinite(features).all(axis=1) & (eyes >= .05) & (d[:, 0] > 0)
             & (np.sqrt(w2) * (side - 1) >= 8) & (width >= .18) & (width <= 1.4)
             & (bottom >= top - .025) & (top >= outer_top - .035)
             & (outer_bottom >= bottom - .035) & (outer_bottom > outer_top)
             & (np.abs(offsets).max(axis=1) < .52))
    basis = np.stack((d, np.column_stack((-d[:, 1], d[:, 0]))), axis=1)
    corners = _UV[[0, 0, -1, -1], [0, -1, 0, -1]]
    bounds = a[:, None] + corners @ basis
    valid &= ((bounds >= 0) & (bounds <= 1)).all(axis=(1, 2))
    return np.flatnonzero(valid), features, a, basis


def _extract(source, device, detail=None):
    ids, features, origin, basis = _geometry(source.xy, source.side)
    if not len(ids):
        return features[ids], []
    if detail is not None:
        return features[ids], list(detail[ids].astype(np.float32))
    pixels = source.pixels()
    patches = []
    for start in range(0, len(ids), 24):
        batch = ids[start:start + 24]
        grid = origin[batch, None, None] + _UV.reshape(-1, 2).dot(
            basis[batch]).transpose(1, 0, 2).reshape(len(batch), 64, 96, 2)
        frames = torch.from_numpy(pixels[batch]).to(device=device, dtype=torch.float32)
        coords = torch.from_numpy(grid * 2 - 1).to(device)
        rgb = F.grid_sample(frames.permute(0, 3, 1, 2), coords, mode="bilinear",
                            padding_mode="border", align_corners=True)
        patches.extend(rgb.permute(0, 2, 3, 1).cpu().numpy())
    return features[ids], patches


def _calibrate(patches, reference):
    skin = np.stack([np.median(patches[:, zone], axis=1) for zone in _SKIN_ZONES], axis=1)
    target = skin[reference] if reference is not None else np.median(skin, axis=0)
    gain = np.clip((target + 16) / (skin + 16), .72, 1.32)
    shift = np.clip(target - skin * gain, -24, 24)
    for start in range(0, len(patches), 32):
        batch = slice(start, start + 32)
        patches[batch] *= np.einsum("nkc,kij->nijc", gain[batch], _FIELD)
        patches[batch] += np.einsum("nkc,kij->nijc", shift[batch], _FIELD)
    np.clip(patches, 0, 255, out=patches)


def _quality(patches):
    # Measure fine detail inside the lips, independently of surrounding skin.
    gray = patches[:, 13:52, 19:78] @ np.array([.299, .587, .114], np.float32)
    center = gray[:, 1:-1, 1:-1]
    lap = (4 * center - gray[:, :-2, 1:-1] - gray[:, 2:, 1:-1]
           - gray[:, 1:-1, :-2] - gray[:, 1:-1, 2:])
    detail = np.sqrt(np.mean(np.minimum(lap * lap, 6400), axis=(1, 2)))
    contrast = np.std(gray, axis=(1, 2))
    return np.log1p(detail) + .25 * np.log1p(contrast)


def _medoids(features, quality, seed):
    # Robust subject-specific bandwidths with floors for nearly static clips.
    lo, hi = np.percentile(features, [10, 90], axis=0)
    floor = np.array([.018, .025, .022, .028, .035], np.float32)
    scale = np.clip((hi - lo) * .32, floor, floor * 2.5).astype(np.float32)
    delta = (features[:, None] - features[None]) / scale
    dist = np.sum(delta * delta, axis=2)
    aperture = features[:, 1] - features[:, 0]
    opening = np.searchsorted([.015, .055, .12, .22, .34], aperture)
    smile = features[:, 4] > np.percentile(features[:, 4], 75)
    strata = opening * 2 + smile
    # Seed each opening/width stratum before filling uncovered regions.
    rng = np.random.default_rng(seed)
    penalty = .32 * (quality.max() - quality) + rng.random(len(features)) * 1e-7
    chosen = []
    nearest = np.full(len(features), np.inf)

    def seed_group(group, reserve=False):
        cost = dist[np.ix_(group, group)].mean(axis=1) + penalty[group]
        pick = group[cost.argmin()]
        if reserve or nearest[pick] >= .36:
            chosen.append(pick)
            np.minimum(nearest, dist[pick], out=nearest)

    # Reserve both ends before an adjacent stratum can suppress either seed.
    low, high = opening.min(), opening.max()
    if low != high:
        for level in (low, high):
            seed_group(np.flatnonzero(opening == level), reserve=True)
    reserved = len(chosen)
    for label in np.unique(strata):
        seed_group(np.flatnonzero(strata == label))
    while len(chosen) < 32 and nearest.max() >= .64:
        pick = np.argmax(np.where(nearest >= .64, nearest / (1 + penalty), -1))
        chosen.append(pick)
        nearest = np.minimum(nearest, dist[pick])
    # Update to real frames only. Averaging teeth across frames creates ghosts.
    selected = np.asarray(chosen)
    for _ in range(5):
        labels = dist[:, selected].argmin(axis=1)
        updated = selected.copy()
        for i in range(len(selected)):
            group = np.flatnonzero(labels == i)
            # Each medoid owns its own frame. Restricting candidates within
            # that cluster keeps the endpoint available and assignments unique.
            candidates = group
            if i < reserved:
                candidates = group[opening[group] == opening[selected[i]]]
            cost = dist[np.ix_(candidates, group)].mean(axis=1) + penalty[candidates]
            updated[i] = candidates[cost.argmin()]
        if np.array_equal(updated, selected):
            break
        selected = updated
    return selected, scale


@torch.inference_mode()
def fit_mouth(clips, photos, device, seed=321, details=None):
    """Return canonical RGB textures and five-dimensional RBF parameters."""
    clips, photos = list(clips), list(photos)
    sources = clips + photos
    if any(source.role != "train" for source in sources):
        raise ValueError("Mouth fitting accepts training sources only")
    if any(photo.times != (0,) for photo in photos):
        raise ValueError("Expected registered single-frame training photos")
    counts, features, patches = [], [], []
    reference = None
    for i, source in enumerate(sources):
        detail = details[i] if details is not None and i < len(clips) else None
        values, crops = _extract(source, device, detail)
        if i == len(clips) and crops:
            reference = len(patches)
        counts.append(len(crops))
        features.append(values)
        patches.extend(crops)
    if not patches:
        raise ValueError("No valid training mouth samples")
    features = np.concatenate(features)
    patches = np.stack(patches)
    _calibrate(patches, reference)
    selected, scale = _medoids(features, _quality(patches), seed)
    return {
        "textures": np.rint(patches[selected]).astype(np.uint8),
        "anchors": features[selected].copy(),
        "scale": scale,
        "counts": counts,
    }
