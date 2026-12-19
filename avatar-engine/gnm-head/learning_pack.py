"""Export only the nine read-only Studio v2 learning inputs and their GNM state."""

import argparse
import hashlib
import json
import re
import subprocess
from fractions import Fraction
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile

import numpy as np
from safetensors import safe_open

ROOT = Path("/")
VIDEOS = ("speech", "turns", "idle_expr")
PHOTOS = ("front", "left45", "right45", "portrait_34", "smile_teeth", "frown")
RVM = "88d4531297118f595bf2fd60f6f566aec2e559393802d1f436c380f0cbbd2828"


def _input(name):
    path = ROOT / name
    if path.resolve(strict=True) != path.absolute() or not path.is_file():
        raise ValueError(f"Expected regular local file: {name}")
    return path


def _sha(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def _records():
    receipt = json.loads(_input("receipt.json").read_bytes())
    matte = json.loads(_input("masks/masks.json").read_bytes())
    src, masks = receipt["sources"], matte["masks"]
    clips, photos = src["clips"], src["photos"]
    names = {r + ".png" for r in PHOTOS} | {r + ".mp4" for r in VIDEOS}
    if (
        receipt["draft"] is not False
        or matte["draft"] is not False
        or src["version"] != 1
        or matte["version"] != 1
        or masks["version"] != 1
        or matte["modelSha256"] != RVM
        or masks["modelSha256"] != RVM
        or clips.keys() != {*VIDEOS, "holdout"}
        or masks["clips"].keys() != set(VIDEOS)
        or len(photos) != len(PHOTOS)
        or len(masks["photos"]) != len(photos)
        or {p["file"] for p in photos} != {r + ".png" for r in PHOTOS}
        or (ROOT / "capture").is_symlink()
        or {p.name for p in (ROOT / "capture").iterdir()} != names
    ):
        raise ValueError("Expected Studio v2 learning set and matching RVM masks")
    # worker.capture_digest includes the withheld checksum, never open that recording.
    hashes = {
        "clips": {r: c["sha256"] for r, c in clips.items()},
        "photos": [p["sha256"] for p in photos],
    }
    key = hashlib.sha256(
        json.dumps(hashes, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()
    if (
        key != receipt["captureSha256"]
        or key != matte["captureSha256"]
        or len(set(hashes["photos"] + list(hashes["clips"].values()))) != 10
        or len({c["videoSha256"] for c in clips.values()}) != 4
    ):
        raise ValueError("Mismatched or repeated capture")
    for i, photo in enumerate(photos):
        yield photo["file"][:-4], photo, masks["photos"][i], f"photo-{i}.png"
    for role in VIDEOS:
        yield role, clips[role], masks["clips"][role], role + ".mkv"


def _media(path, tool, *args):
    fmt = {".mp4": "mov", ".mkv": "matroska", ".png": "png_pipe"}[path.suffix]
    with path.open("rb") as src:
        return subprocess.check_output(
            [
                tool,
                "-v",
                "error",
                "-protocol_whitelist",
                "fd",
                "-f",
                fmt,
                "-i",
                "fd:",
                *args,
            ],
            stdin=src,
            timeout=180,
            text=True,
        )


def _png(path, target):
    # Preserve compressed pixels and transparency, drop text, EXIF and trailing data.
    data = path.read_bytes()
    with target.open("xb") as out:
        out.write(data[:8])
        pos = 8
        while pos + 12 <= len(data):
            tag = data[pos + 4 : pos + 8]
            end = pos + 12 + int.from_bytes(data[pos : pos + 4], "big")
            if tag in (b"IHDR", b"PLTE", b"tRNS", b"IDAT", b"IEND"):
                out.write(data[pos:end])
            if tag == b"IEND" and end <= len(data):
                return target
            pos = end
    raise ValueError("Incomplete PNG")


def _video(path, target, expected):
    _media(
        path,
        "ffmpeg",
        "-nostdin",
        "-n",
        "-map",
        "0:V:0",
        "-c:v",
        "copy",
        "-an",
        "-map_metadata",
        "-1",
        "-map_metadata:s:v",
        "-1",
        "-map_chapters",
        "-1",
        "-bitexact",
        str(target),
    )
    # Same decoded rawvideo SHA-256 as survey._fingerprints, independent of MP4 bytes.
    actual = _media(
        target,
        "ffmpeg",
        "-nostdin",
        "-map",
        "0:v",
        "-fps_mode",
        "passthrough",
        "-c:v",
        "rawvideo",
        "-f",
        "hash",
        "-hash",
        "sha256",
        "-",
    )
    if actual.strip() != "SHA256=" + expected:
        raise ValueError("Video pixel digest mismatch")
    return target


def _probe(path, size, frames, fps):
    info = json.loads(
        _media(
            path,
            "ffprobe",
            "-count_packets",
            "-show_streams",
            "-show_chapters",
            "-show_format",
            "-of",
            "json",
        )
    )
    (stream,) = info["streams"]
    if (
        info["chapters"]
        or stream["codec_type"] != "video"
        or [stream["width"], stream["height"]] != size
        or int(stream["nb_read_packets"]) != frames
        or (fps and abs(float(Fraction(stream["avg_frame_rate"])) - fps) > 0.001)
        or (path.suffix == ".mkv" and stream["codec_name"] != "ffv1")
    ):
        raise ValueError(f"Unexpected media: {path.name}")
    # Only muxer-generated tags may survive, including on the original RVM masks.
    allowed = {
        "major_brand": "isom",
        "minor_version": "[0-9]+",
        "compatible_brands": "[a-z0-9]+",
        "language": "und",
        "handler_name": "VideoHandler",
        "vendor_id": r"(\[0\]){4}",
        "encoder": r"Lav[fc][0-9.]+( ffv1)?",
        "duration": "[0-9:.]+",
    }
    for item in (stream, info["format"]):
        for key, value in item.get("tags", {}).items():
            if key.lower() not in allowed or not re.fullmatch(
                allowed[key.lower()], value
            ):
                raise ValueError("Unexpected media metadata")


def _seed(path):
    with safe_open(path, framework="numpy") as f:
        tags = f.metadata() or {}
        if tags and (
            tags.keys() != {"step"} or not re.fullmatch("[0-9]+", tags["step"])
        ):
            raise ValueError("Unexpected seed metadata")
        shapes = {
            "bary": (3,),
            "offsets": (3,),
            "scales": (3,),
            "rgb": (3,),
            "quats": (4,),
            "log_scale": (3,),
            "sh": (8, 3),
            "opacity_logits": (),
            "features": (32,),
        }
        if set(f.keys()) != {*shapes, "face_ids", "hair", "triangles", "regions"}:
            raise ValueError("Expected only TriangleSplats tensors")
        (n,) = f.get_slice("face_ids").get_shape()
        faces, regions = f.get_tensor("triangles"), f.get_tensor("regions")
        if (
            not n
            or faces.shape != (len(faces), 3)
            or faces.dtype not in (np.int32, np.int64)
            or faces.min() < 0
            or regions.shape != (len(faces),)
            or regions.dtype != np.uint8
            or regions.max() > 8
        ):
            raise ValueError("Invalid TriangleSplats state")
        ids, hair = f.get_tensor("face_ids"), f.get_tensor("hair")
        if (
            ids.dtype != np.int64
            or ids.min() < 0
            or ids.max() >= len(faces)
            or hair.dtype != np.bool_
            or hair.shape != (n,)
        ):
            raise ValueError("Invalid seed anchors")
        for name, shape in shapes.items():
            a = f.get_tensor(name)
            if (
                a.shape != (n, *shape)
                or a.dtype != np.float32
                or not np.isfinite(a).all()
            ):
                raise ValueError(f"Invalid seed attribute: {name}")
        return faces, regions


def _track(path, binding, topology, size, frames):
    with safe_open(path, framework="numpy") as f:
        if f.metadata() != binding or set(f.keys()) != {
            "triangles",
            "regions",
            "vertices",
            "seam",
            "frameIndex",
            "size",
            "K",
        }:
            raise ValueError("Unexpected GNM track or identity")
        index = f.get_tensor("frameIndex")
        cam = f.get_tensor("K")
        vertices = f.get_slice("vertices")
        t, count, xyz = vertices.get_shape()
        if (
            index.dtype.kind not in "iu"
            or not np.array_equal(index, np.arange(frames))
            or not np.array_equal(f.get_tensor("size"), size)
            or cam.shape != (frames, 3, 3)
            or not np.isfinite(cam).all()
            or (t, xyz) != (frames, 3)
            or vertices.get_dtype() != "F32"
            or count <= topology[0].max()
            or not np.array_equal(f.get_tensor("triangles"), topology[0])
            or not np.array_equal(f.get_tensor("regions"), topology[1])
        ):
            raise ValueError("Mismatched GNM frames or topology")
        seam = f.get_tensor("seam")
        if seam.ndim != 1 or seam.dtype.kind != "f" or not np.isfinite(seam).all():
            raise ValueError("Invalid seam")
        return count, seam


def pack(output: Path):
    records = list(_records())
    fixed = _sha(_input("fixed/identity.safetensors"))
    seed = _input("seed.safetensors")
    topology = _seed(seed)
    paths, sources = {"seed.safetensors": seed}, {}
    mesh = None
    with TemporaryDirectory() as tmp:
        for role, item, mask, mask_name in records:
            video = role in VIDEOS
            name = role + (".mp4" if video else ".png")
            media, matte = "capture/" + name, "masks/" + mask_name
            src, alpha = _input(media), _input(matte)
            size = [item["width"], item["height"]]
            fps = item["fps"] if video else None
            frames = round(item["durationSeconds"] * fps) if video else 1
            sha = item["sha256"]
            if (
                any(type(x) is not int or x <= 0 for x in size)
                or (video and (type(fps) not in (float, int) or fps <= 0))
                or item["file"] != name
                or _sha(src) != sha
                or mask["file"] != mask_name
                or mask["sourceSha256"] != sha
                or mask["maskSha256"] != _sha(alpha)
                or mask["frames"] != frames
                or not 1 <= frames <= 720
            ):
                raise ValueError(f"Mismatched source or mask: {role}")
            track = f"combined/{role}/tracks_gnm.safetensors"
            paths[track] = _input(track)
            binding = {"source": sha, "identity": fixed}
            current = _track(paths[track], binding, topology, size, frames)
            if mesh and (
                mesh[0] != current[0] or not np.array_equal(mesh[1], current[1])
            ):
                raise ValueError("Inconsistent vertex count or seam")
            mesh = current
            target = Path(tmp) / name
            paths[media] = (
                _video(src, target, item["videoSha256"]) if video else _png(src, target)
            )
            paths[matte] = alpha if video else _png(alpha, Path(tmp) / mask_name)
            _probe(paths[media], size, frames, fps)
            _probe(paths[matte], size, frames, fps)
            sources[role] = {
                "file": media,
                "mask": matte,
                "tracks": track,
                "width": size[0],
                "height": size[1],
                "frames": frames,
                "fps": fps,
                "sourceSha256": sha,
            }
            if video:
                sources[role]["videoSha256"] = item["videoSha256"]
        files = {}
        with ZipFile(
            output, "x", ZIP_DEFLATED, compresslevel=2, strict_timestamps=False
        ) as z:
            for name, path in paths.items():
                files[name] = _sha(path)
                z.write(path, name)
            manifest = {"version": 1, "sources": sources, "files": files}
            z.writestr("manifest.json", json.dumps(manifest, allow_nan=False))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    pack(parser.parse_args().output)
