"""Offline measurements on learning frames only."""

from statistics import fmean

import torch
from capture import CHEST_UP
from detail_metrics import measure_region
from neural_detail import REGIONS
from worker import LEARNING


def _masks(avatar, transforms, camera, regions, foreground, *, hands=False):
    vertices = avatar.means[: avatar.vertex_count]
    rigid = transforms[: avatar.vertex_count]
    if hasattr(avatar, "anchors"):
        rigid = transforms.index_select(0, avatar.anchors[: avatar.vertex_count])
    xyz = (rigid[:, :, :3] @ vertices[:, :, None]).squeeze(-1) + rigid[:, :, 3]
    projected = xyz @ camera.T
    height, width = foreground.shape

    def box(ids, margin=0.0):
        points = projected[ids]
        points = points[points[:, 2] > 0]
        xy = points[:, :2] / points[:, 2:]
        xy = xy[torch.isfinite(xy).all(dim=1)]
        mask = torch.zeros_like(foreground)
        if len(xy):
            low, high = xy.amin(0), xy.amax(0)
            pad = ((high - low).amax().clamp_min(1) * margin).ceil()
            x0, y0 = (low - pad).floor().tolist()
            x1, y1 = (high + pad).floor().tolist()
            x0, x1 = max(0, int(x0)), min(width, int(x1) + 1)
            y0, y1 = max(0, int(y0)), min(height, int(y1) + 1)
            if x0 < x1 and y0 < y1:
                mask[y0:y1, x0:x1] = foreground[y0:y1, x0:x1]
        return mask

    mouth = torch.cat((regions["lips"], regions["teeth"]))
    result = {
        "foreground": foreground,
        "face": box(regions["face"]),
        "mouth": box(mouth, margin=0.15),
        "eyes": box(regions["leftEye"]) | box(regions["rightEye"]),
    }
    if hands:
        result["projectedHands"] = box(regions["leftHand"]) | box(regions["rightHand"])
    return result


def _summary(frames):
    result = {"frames": len(frames)}
    for name in frames[0]:
        rows = [frame[name] for frame in frames if frame[name]["pixels"]]
        result[name] = {"samples": len(rows)}
        if rows:
            result[name].update({k: fmean(row[k] for row in rows) for k in rows[0]})
    return result


def validate_regions(avatar, regions):
    if regions.keys() != REGIONS:
        raise ValueError("Expected GUAVA vertex groups")
    for name, ids in regions.items():
        if (
            ids.ndim != 1
            or ids.dtype != torch.long
            or not 1 <= ids.numel() <= avatar.vertex_count
            or ((ids < 0) | (ids >= avatar.vertex_count)).any()
        ):
            raise ValueError(f"Invalid vertex indices: {name}")


@torch.inference_mode()
def learning_report(avatar, banks, regions, *, per_role=8) -> dict:
    """Average each metric (including pixels) over nonempty frames per region."""
    if banks.keys() not in (set(LEARNING), set(CHEST_UP)) or not all(banks.values()):
        raise ValueError("Expected exactly the nonempty learning roles")
    if type(per_role) is not int or per_role < 1:
        raise ValueError("Expected a positive integer per_role")
    validate_regions(avatar, regions)
    avatar.eval()
    device = avatar.means.device
    regions = {name: ids.to(device) for name, ids in regions.items()}
    roles, overall = {}, []
    for role in banks:
        bank = banks[role]
        pick = torch.linspace(0, len(bank) - 1, min(per_role, len(bank)))
        frames = []
        for index in pick.round().long().tolist():
            inputs, pixels, alpha = bank[index]
            transforms, pose, camera = (value.to(device) for value in inputs)
            height, width = alpha.shape
            rgb, _ = avatar(transforms, pose, camera, width, height)
            target = pixels.to(device, dtype=torch.float32) / 255
            masks = _masks(avatar, transforms, camera, regions, alpha.to(device) >= 128)
            frames.append(
                {
                    name: measure_region(rgb, target, mask)
                    for name, mask in masks.items()
                }
            )
        roles[role] = _summary(frames)
        overall.extend(frames)
    return {"scope": "learning", "roles": roles, "overall": _summary(overall)}
