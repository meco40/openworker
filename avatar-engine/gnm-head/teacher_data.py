"""Preload a safely extracted GNM learning pack in native OpenCV coordinates."""

import json
import math
import re
import subprocess
from pathlib import Path

import numpy as np
import torch
from learning_pack import PHOTOS, VIDEOS, _media, _probe, _seed, _sha, _track
from safetensors import safe_open


def _unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("Duplicate manifest key")
    return obj


def _manifest(root):
    def local(name):
        path = root / name
        if path.resolve(strict=True) != path.absolute() or not path.is_file():
            raise ValueError("Expected regular learning file")
        return path

    doc = json.loads(local("manifest.json").read_bytes(), object_pairs_hook=_unique)
    if (
        not isinstance(doc, dict)
        or doc.keys() != {"version", "sources", "files"}
        or type(doc["version"]) is not int
        or doc["version"] != 1
        or not isinstance(doc["sources"], dict)
        or not isinstance(doc["files"], dict)
        or doc["sources"].keys() != {*VIDEOS, *PHOTOS}
    ):
        raise ValueError("Expected exactly nine learning roles")
    sources, files = doc["sources"], doc["files"]
    names = {"seed.safetensors"}
    # learning_pack writes photos in receipt order, which determines the mask slots.
    photos = [role for role in sources if role in PHOTOS]
    for role, item in sources.items():
        video = role in VIDEOS
        media = f"capture/{role}" + (".mp4" if video else ".png")
        mask = f"masks/{role}.mkv" if video else f"masks/photo-{photos.index(role)}.png"
        track = f"combined/{role}/tracks_gnm.safetensors"
        fields = {
            "file",
            "mask",
            "tracks",
            "width",
            "height",
            "frames",
            "fps",
            "sourceSha256",
        }
        if video:
            fields.add("videoSha256")
        if (
            not isinstance(item, dict)
            or item.keys() != fields
            or (item["file"], item["mask"], item["tracks"]) != (media, mask, track)
            or any(
                type(item[k]) is not int or item[k] <= 0
                for k in ("width", "height", "frames")
            )
            or item["width"] * item["height"] > 100_000_000
            or item["frames"] > 720
        ):
            raise ValueError(f"Invalid learning entry: {role}")
        fps = item["fps"]
        if video:
            if type(fps) not in (int, float) or not math.isfinite(fps) or fps <= 0:
                raise ValueError("Invalid clip rate")
        elif fps is not None or item["frames"] != 1:
            raise ValueError("Expected a single photo")
        names.update((media, mask, track))
    for key, roles in (("sourceSha256", sources), ("videoSha256", VIDEOS)):
        hashes = [sources[r][key] for r in roles]
        if not all(
            isinstance(s, str) and re.fullmatch("[0-9a-f]{64}", s) for s in hashes
        ) or len(set(hashes)) != len(roles):
            raise ValueError("Invalid or repeated source")
    if files.keys() != names or any(_sha(local(name)) != files[name] for name in names):
        raise ValueError("Learning file inventory or SHA-256 mismatch")
    return sources


def _decode(path, size, frames, fps, channels, device):
    _probe(path, size, frames, fps)
    fmt = {".mp4": "mov", ".mkv": "matroska", ".png": "png_pipe"}[path.suffix]
    args = ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "fd"]
    args += ["-max_pixels", "100000000", "-noautorotate"]
    args += ["-f", fmt, "-i", "fd:", "-map", "0:V:0", "-fps_mode", "passthrough"]
    args += ["-pix_fmt", "rgb24" if channels == 3 else "gray"]
    args += ["-f", "rawvideo", "pipe:1"]
    w, h = size
    result = torch.empty((frames, channels, h, w), dtype=torch.uint8, device=device)
    chunk = min(16, frames, max(1, (64 << 20) // (h * w * channels)))
    block = torch.empty((chunk, h, w, channels), dtype=torch.uint8, device="cpu")
    with (
        path.open("rb") as src,
        subprocess.Popen(args, stdin=src, stdout=subprocess.PIPE) as proc,
    ):
        try:
            for dest in result.split(len(block)):
                batch = block[: len(dest)]
                if proc.stdout.readinto(batch.numpy()) != batch.numel():
                    raise ValueError(f"Short decode: {path.name}")
                dest.copy_(batch.to(device).permute(0, 3, 1, 2))
            if proc.stdout.read(1) or proc.wait(timeout=60):
                raise ValueError(f"Unexpected frames or decode failure: {path.name}")
        except BaseException:
            proc.kill()
            raise
    return result


def load_data(root: Path, model, device="cuda") -> dict[str, list[dict]]:
    sources = _manifest(root)
    topology = _seed(root / "seed.safetensors")
    if not np.array_equal(
        model.triangles.cpu().numpy(), topology[0]
    ) or not np.array_equal(model.regions.cpu().numpy(), topology[1]):
        raise ValueError("Model topology differs from seed")
    identity = mesh = None
    data = {}
    total = 0
    for role, item in sources.items():
        path = root / item["tracks"]
        size, n = [item["width"], item["height"]], item["frames"]
        with safe_open(path, framework="pt") as track:
            if identity is None:
                identity = (track.metadata() or {}).get("identity", "")
                if not re.fullmatch("[0-9a-f]{64}", identity):
                    raise ValueError("Invalid GNM identity")
            binding = {"source": item["sourceSha256"], "identity": identity}
            count, seam = _track(path, binding, topology, size, n)
            if mesh and (mesh[0] != count or not np.array_equal(mesh[1], seam)):
                raise ValueError("Inconsistent GNM mesh or seam")
            mesh = count, seam
            total += n * (4 * math.prod(size) + 12 * count + 36)
            if total > 32_000_000_000:
                raise ValueError("Learning data exceeds A100 preload budget")
            v, k = track.get_tensor("vertices"), track.get_tensor("K")
            if (
                k.dtype != torch.float32
                or (k[:, (0, 1), (0, 1)] <= 0).any()
                or k[:, 1, 0].any()
                or (k[:, 2] != k.new_tensor([0, 0, 1])).any()
                or not torch.isfinite(v).all()
                or (v[..., 2] <= 0).any()
            ):
                raise ValueError("Invalid OpenCV camera or vertices")
            data[role] = [
                {"vertices": xyz, "K": cam}
                for xyz, cam in zip(v.to(device), k.to(device), strict=True)
            ]

    for role, item in sources.items():
        size, n, fps = [item["width"], item["height"]], item["frames"], item["fps"]
        media = root / item["file"]
        if role in VIDEOS:
            args = ["-nostdin", "-map", "0:v", "-fps_mode", "passthrough"]
            args += ["-c:v", "rawvideo", "-f", "hash", "-hash", "sha256", "-"]
            digest = _media(media, "ffmpeg", *args)
            if digest.strip() != "SHA256=" + item["videoSha256"]:
                raise ValueError("Video pixel digest mismatch")
        rgb = _decode(media, size, n, fps, 3, device)
        alpha = _decode(root / item["mask"], size, n, fps, 1, device)
        for frame, color, matte in zip(data[role], rgb, alpha, strict=True):
            frame.update(rgb=color, alpha=matte)
            if role in PHOTOS:
                # The portraits have different necklines. Learn the chest from the clips.
                eyes = model.triangles[model.regions == 2].flatten()
                lips = model.triangles[model.regions == 6].flatten()
                if len(eyes) and len(lips):
                    projected = frame["vertices"] @ frame["K"].T
                    y = projected[:, 1] / projected[:, 2]
                    jaw = y[lips].max() + y[lips].mean() - y[eyes].mean()
                    frame["fit_height"] = int(jaw.ceil().clamp(64, size[1]))
    return data


def training_view(frame):
    """Top-aligned crop leaves intrinsics and full-size previews unchanged."""
    end = frame.get("fit_height")
    return frame["rgb"][:, :end], frame["alpha"][:, :end]


def _intervals(uv, x):
    """Vertical spans of projected triangles intersecting a column per frame."""
    dx, y = uv.unbind(-1)
    dx = dx - x[:, None, None]
    other = dx.roll(1, -1)
    hit = (dx < 0) != (other < 0)
    cut = y + (y.roll(1, -1) - y) * dx / torch.where(hit, dx - other, 1)
    return cut.masked_fill(~hit, torch.inf).amin(-1), cut.masked_fill(
        ~hit, -torch.inf
    ).amax(-1)


def _gap(uv, x):
    # Largest uncovered interval between surfaces, excluding the exterior.
    lo, hi = _intervals(uv, x)
    lo, order = lo.sort(1)
    end = hi.gather(1, order).cummax(1).values
    gap = (lo[:, 1:] - end[:, :-1]).masked_fill(~lo[:, 1:].isfinite(), 0)
    height, index = gap.max(1)
    return end.gather(1, index[:, None]), height.clamp_min(0)


@torch.no_grad()
def sampling_weights(data, model) -> dict[str, np.ndarray]:
    """Favor open mouths, possible tongue exposure and blinks, relative to feature width."""
    lids, tongue, lips = (model.triangles[model.regions == i] for i in (2, 5, 6))

    def measure(frames):
        vertices = torch.stack([f["vertices"] for f in frames])
        k = torch.stack([f["K"] for f in frames])
        p = vertices @ k.transpose(1, 2)
        uv = p[..., :2] / p[..., 2:]
        weight = uv.new_ones(len(frames))
        if len(lips) >= 2:
            mouth = uv[:, lips]
            x = mouth[..., 0].flatten(1)
            left, right = x.amin(1), x.amax(1)
            center = (left + right) / 2
            top, opening = _gap(mouth, center)
            lo, hi = _intervals(uv[:, tongue], center)
            visible = ((hi > top) & (lo < top + opening[:, None])).any(1)
            ratio = opening / (right - left).clamp_min(1)
            weight += 4 * ratio.clamp_max(1) + (visible & (ratio > 0.02))
        if len(lids) >= 2:
            eyes = uv[:, lids]
            x = eyes[..., 0].flatten(1)
            mid = (x.amin(1) + x.amax(1)) / 2
            for side in (x < mid[:, None], x >= mid[:, None]):
                left = x.masked_fill(~side, torch.inf).amin(1)
                right = x.masked_fill(~side, -torch.inf).amax(1)
                _, opening = _gap(eyes, (left + right) / 2)
                weight += 0.5 * (1 - 4 * opening / (right - left).clamp_min(1)).clamp(
                    0, 1
                )
        return weight

    return {
        role: torch.cat(
            [measure(frames[i : i + 64]) for i in range(0, len(frames), 64)]
        )
        .cpu()
        .numpy()
        for role, frames in data.items()
    }
