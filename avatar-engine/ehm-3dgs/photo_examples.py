"""Calibrated single-frame targets for rigs with photo tracks."""

import hashlib
import struct

from capture import _open_file
from track_inputs import decode_frames


def _image(folder, name, sha, size, *, mask_size=None):
    import numpy as np
    import torch

    with _open_file(folder, name) as source:
        if mask_size:
            # RVM writes one 8-bit grayscale PNG at the original resolution.
            header = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + struct.pack(
                ">IIBB", *mask_size, 8, 0
            )
            if source.read(len(header)) != header:
                raise ValueError(f"{name}: incompatible PNG mask")
            source.seek(0)
        if hashlib.file_digest(source, "sha256").hexdigest() != sha:
            raise ValueError(f"{name}: SHA-256 mismatch")
        # Rewind after reading to EOF so FFmpeg inherits the descriptor at byte zero.
        source.seek(0)
        (rgb,) = decode_frames(source, size, True, np)
    pixels = rgb[:, :, 0] if mask_size else rgb.transpose(2, 0, 1)
    return torch.from_numpy(pixels.copy())


def load_photos(root, masks, tracks, capture, receipt, info, anchors, pose_dim):
    """Return one training bank in capture order, empty for legacy rigs."""
    if "photos" not in info:
        return []
    photos = capture["photos"]
    mattes = receipt["masks"]["photos"]
    records = info["photos"]
    if not (
        isinstance(records, list)
        and 4 <= len(records) <= 6
        and len(photos) == len(mattes) == len(records)
    ):
        raise ValueError("Expected 4–6 matching photo tracks and masks")

    import training

    bank = []
    for i, (photo, mask, record) in enumerate(
        zip(photos, mattes, records, strict=True)
    ):
        slot = f"photo-{i}"
        sha = photo["sha256"]
        if (
            not isinstance(record, dict)
            or record.keys() != {"sourceSha256", "sha256"}
            or record["sourceSha256"] != sha
            or mask["sourceSha256"] != sha
            or mask["file"] != f"{slot}.png"
            or type(mask["frames"]) is not int
            or mask["frames"] != 1
        ):
            raise ValueError(f"{slot}: mismatched photo track or mask")
        track = training._load(
            tracks / f"{slot}.safetensors", record["sha256"], training._TRACK
        )
        training.validate_track(track, 1, anchors, pose_dim, holdout=False, photo=True)

        width, height = photo["width"], photo["height"]
        ratio = min(1.0, 1280 / max(width, height))
        w, h = round(width * ratio), round(height * ratio)
        size = {"width": w, "height": h}
        rgb = _image(root, photo["file"], sha, size)
        alpha = _image(
            masks, mask["file"], mask["maskSha256"], size, mask_size=(width, height)
        )
        camera = track["intrinsics"][0].clone()
        camera[0] *= w / width
        camera[1] *= h / height
        inputs = (track["transforms"][0].clone(), track["pose"][0].clone(), camera)
        bank.append((inputs, rgb, alpha))
    return bank
