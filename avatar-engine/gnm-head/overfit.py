"""Local photo gate with six studio photos and no motion clips."""

import json
from pathlib import Path

import numpy as np
from learning_pack import PHOTOS, RVM, _input, _sha, _track
from photo_fit import fit_photos
from PIL import Image
from safetensors import safe_open
from seed_splats import seed_splats


def load_photos():
    receipt = json.loads(_input("receipt.json").read_bytes())
    masks = json.loads(_input("masks/masks.json").read_bytes())
    stills = receipt["sources"]["photos"]
    if (
        receipt["draft"]
        or masks["draft"]
        or masks["modelSha256"] != RVM
        or masks["captureSha256"] != receipt["captureSha256"]
        or len(stills) != len(PHOTOS)
        or {s["file"] for s in stills} != {p + ".png" for p in PHOTOS}
    ):
        raise ValueError("Expected the six verified studio photos")
    identity = _sha(_input("fixed/identity.safetensors"))
    photos = {}
    n = fixed = None
    for i, (src, matte) in enumerate(
        zip(stills, masks["masks"]["photos"], strict=True)
    ):
        name = Path(src["file"]).stem
        rgb = _input(f"capture/{name}.png")
        alpha = _input(f"masks/photo-{i}.png")
        if (
            _sha(rgb) != src["sha256"]
            or matte["sourceSha256"] != src["sha256"]
            or matte["file"] != alpha.name
            or _sha(alpha) != matte["maskSha256"]
        ):
            raise ValueError(f"{name}: mismatched photo or alpha")
        path = _input(f"combined/{name}/tracks_gnm.safetensors")
        size = (src["width"], src["height"])
        with safe_open(path, framework="numpy") as track:
            if not photos:
                topology = (track.get_tensor("triangles"), track.get_tensor("regions"))
            binding = {"source": src["sha256"], "identity": identity}
            count, seam = _track(path, binding, topology, size, 1)
            if photos and (n != count or not np.array_equal(fixed, seam)):
                raise ValueError("Different neck seams in photo inputs")
            n, fixed = count, seam
            with (
                Image.open(rgb, formats=["PNG"]) as pic,
                Image.open(alpha, formats=["PNG"]) as mask,
            ):
                if pic.size != size or mask.size != size:
                    raise ValueError(f"{name}: resolution mismatch")
                photos[name] = {
                    "rgb": np.asarray(pic.convert("RGB")).copy(),
                    "alpha": np.asarray(mask.convert("L")).copy(),
                    "vertices": track.get_tensor("vertices")[0],
                    "K": track.get_tensor("K")[0],
                }
    return photos, *topology


if __name__ == "__main__":
    photos, faces, labels = load_photos()
    seed = seed_splats(photos, faces, labels)
    counts = np.bincount(
        np.where(seed["hair"], 7, labels[seed["face_ids"]]), minlength=9
    )
    print("Splat counts by region", counts.tolist(), flush=True)
    if not counts.all():
        raise ValueError("Photo gate missing a required surface")
    fit_photos(photos, faces, labels, seed, Path("/output"))
