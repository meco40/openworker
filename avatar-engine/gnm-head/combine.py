"""Join a frozen GNM head and the matching tracked SMPL-X torso, per source."""

import argparse
import json
from pathlib import Path

import numpy as np
from fit_head import load_head
from mesh_overlay import render_overlay
from model_cache import GLR, HEAD, verify
from neck_bridge import bridge, neck_mask
from predict_head import LEARNING, MODELS, PHOTOS, sources
from safetensors import safe_open
from safetensors.numpy import load_file
from tracks import FIXED, OUT, digest, write

TOPOLOGY = {
    "smplx_faces.npy": "f41bf8209273e907d94417b6a5f3f726f0bd6c156700a09650bc38648d47fe11",
    "SMPL-X__FLAME_vertex_ids.npy": "7e70cdc3659aae699b9732e8dd4af49106310c69b90dc83d9f73e96dbf871e49",
}


def topology(folder):
    arrays = []
    for name, sha in TOPOLOGY.items():
        path = folder / name
        if digest(path) != sha:
            raise ValueError(f"{name}: mismatched SMPL-X topology")
        arrays.append(np.load(path, allow_pickle=False))
    return arrays


def body(root, meta, name, source, neutral, count):
    if name in PHOTOS:
        (slot,) = [
            i for i, p in enumerate(meta["photos"]) if p["sourceSha256"] == source
        ]
        rec = meta["photos"][slot]
        name = f"photo-{slot}"
    else:
        rec = meta["clips"][name]
    path = root / (name + ".safetensors")
    if rec["sourceSha256"] != source or digest(path) != rec["sha256"]:
        raise ValueError("Mismatched torso source")
    with safe_open(path, framework="numpy") as view:
        if not np.array_equal(view.get_tensor("frameIndex"), np.arange(count)):
            raise ValueError("Head and torso must cover the same original frames")
        transform = view.get_slice("transforms")
        if transform.get_shape() != [count, 10595, 3, 4]:
            raise ValueError("Expected complete EHM vertex transforms")
        xyz = np.empty((count, 10595, 3), dtype=np.float32)
        for start in range(0, count, 32):
            rows = slice(start, min(count, start + 32))
            matrix = transform[rows]
            xyz[rows] = (
                np.einsum("tvij,vj->tvi", matrix[..., :3], neutral) + matrix[..., 3]
            )
        return xyz, view.get_tensor("intrinsics")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("roles", nargs="+", choices=(*LEARNING, "holdout"))
    roles = parser.parse_args().roles
    receipt = Path("/receipt.json")
    root = Path("/torso")
    meta = json.loads((root / "tracks.json").read_text("utf-8"))
    capture = json.loads(receipt.read_text("utf-8"))
    prior = root / "prior.safetensors"
    if (
        meta["captureSha256"] != capture["captureSha256"]
        or not meta["quality"]
        or meta["draft"]
        or meta["synthetic"]
        or digest(prior) != meta["priorSha256"]
    ):
        raise ValueError("Expected the matching SMPL-X tracking run")
    with safe_open(prior, framework="numpy") as tensors:
        neutral = tensors.get_slice("means")[:10595]
    faces, removed = topology(Path("/assets"))
    # Keep a fixed chest-up SMPL-X topology. In the GNM close-up camera the
    # out-of-shot legs and distal arms can otherwise pass through the lens.
    chest = (neutral[:, 1] > -0.45) & (np.abs(neutral[:, 0]) < 0.34)
    faces = faces[chest[faces].all(axis=1)]
    for name in (HEAD, GLR + "/metadata.json"):
        verify(MODELS / name, name)
    neck = neck_mask(load_head(MODELS / HEAD))
    fixed = digest(FIXED)
    seam = None
    if roles[0] != "front":
        with safe_open("/seam.safetensors", framework="numpy") as front:
            if front.metadata() != {
                "identity": fixed,
                "source": capture["sources"]["photos"][0]["sha256"],
            }:
                raise ValueError("Mismatched seam source")
            seam = front.get_tensor("seam")
    for role, path, item in sources(receipt, roles):
        src = item["sha256"]
        binding = {"identity": fixed, "source": src}
        with safe_open(
            Path("/fits") / (role + ".safetensors"), framework="numpy"
        ) as fitted:
            if fitted.metadata() != binding:
                raise ValueError("Wrong head for torso")
            head = {
                key: fitted.get_tensor(key)
                for key in ("vertices", "triangles", "regions", "K", "size", "identity")
            }
        if not np.array_equal(head["identity"], load_file(FIXED)["identity"]):
            raise ValueError("Unfrozen head identity")
        vertices, intrinsics = body(
            root, meta, role, src, neutral, len(head["vertices"])
        )
        joined = bridge(
            head,
            vertices,
            faces,
            intrinsics,
            head["regions"],
            body_head_ids=removed,
            head_neck_mask=neck,
            seam=seam,
            collar_rows=16,
        )
        seam = joined["seam"]
        quality = joined.pop("quality")
        joined.update(
            K=head["K"], size=head["size"], frameIndex=np.arange(len(vertices))
        )
        print(role, quality, flush=True)
        dest = OUT / role
        dest.mkdir()
        write(dest / "tracks_gnm.safetensors", joined, binding)
        (dest / "quality.json").write_text(
            json.dumps(quality, allow_nan=False, indent=2)
        )
        if role in ("front", "turns"):
            render_overlay(path, joined, dest / path.name, joined["regions"])


if __name__ == "__main__":
    main()
