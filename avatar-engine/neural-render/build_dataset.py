"""Build the Phase-1 dataset: real crops, mattes, region maps and geometry.

The scaffold G-buffer is not cached. It is a deterministic render of the live splats
(neural_core.scaffold_frame), which train.py and evaluate.py run on the GPU. The
cache would take about 9 MB per frame on a drive with 23 GB free. This script renders
the G-buffer once per split as a check and records the time.

Learning clips come from the extracted learning pack (teacher_data._manifest checks
SHA-256). The holdout clip is read only by blind_gate and is kept in its own split.
Photos are not included: their sizes differ from the 720x1280 clips.
"""

import argparse
import hashlib
import json
import subprocess
import time
from pathlib import Path

import learning_pack
import numpy as np
import teacher_data
import torch
from blind_gate import STUDIO_FRAMES, _check_media, _frames, _motion, _rvm_mask, _splats
from learning_pack import _track
from neural_core import (
    CROP_H,
    CROP_W,
    crop,
    face_masks,
    load_live,
    region_map,
    scaffold_frame,
)
from safetensors import safe_open
from safetensors.torch import load_file

LEARN_ROLES = ("speech", "turns", "idle_expr")
VERTICES = 19680


def _sha(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as file:
        for block in iter(lambda: file.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def _stream(path: Path, size, n: int, channels: int):
    """Yield the first n decoded frames as CHW uint8 tensors, one frame in memory at a time.

    teacher_data._decode keeps a whole clip in RAM (1.4 GB for 500 RGB frames), which
    ran out of memory here. The same ffmpeg call is used, read in blocks.
    """
    w, h = size
    fmt = {".mp4": "mov", ".mkv": "matroska"}[path.suffix]
    args = [
        "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "fd",
        "-max_pixels", "100000000", "-noautorotate", "-f", fmt, "-i", "fd:",
        "-map", "0:V:0", "-fps_mode", "passthrough",
        "-pix_fmt", "rgb24" if channels == 3 else "gray", "-f", "rawvideo", "pipe:1",
    ]  # fmt: skip
    step = w * h * channels
    with path.open("rb") as src, subprocess.Popen(args, stdin=src, stdout=subprocess.PIPE) as proc:
        try:
            for _ in range(n):
                block = proc.stdout.read(step)
                if len(block) != step:
                    raise ValueError(f"Short decode: {path.name}")
                yield torch.frombuffer(bytearray(block), dtype=torch.uint8).view(h, w, channels).permute(2, 0, 1)
        finally:
            proc.kill()


class Split:
    """Writes one split as .npy memmaps: targets, matte, region, vertices, K."""

    def __init__(self, folder: Path, n: int):
        folder.mkdir(parents=True)
        self.folder, self.n, self.i = folder, n, 0
        self.targets = np.lib.format.open_memmap(
            folder / "targets.npy", "w+", np.uint8, (n, 3, CROP_H, CROP_W)
        )
        self.matte = np.lib.format.open_memmap(
            folder / "matte.npy", "w+", np.uint8, (n, 1, CROP_H, CROP_W)
        )
        self.region = np.lib.format.open_memmap(
            folder / "region.npy", "w+", np.uint8, (n, CROP_H, CROP_W)
        )
        self.vertices = np.lib.format.open_memmap(
            folder / "vertices.npy", "w+", np.float32, (n, VERTICES, 3)
        )
        self.K = np.zeros((n, 3, 3), np.float32)
        self.index = []

    def add(self, role, frame, rgb, matte, vertices, K, scaffold, prev):
        """rgb [3,H,W] and matte [1,H,W] are uint8 CPU tensors of the full frame."""
        i = self.i
        self.targets[i] = crop(rgb).numpy()
        self.matte[i] = crop(matte).numpy()
        v_cuda, k_cuda = vertices.cuda(), K.cuda()
        eye, mouth = face_masks(v_cuda, k_cuda, scaffold.triangles, scaffold.regions)
        region = region_map(eye, mouth, matte[0].cuda())
        self.region[i] = region.cpu().numpy()
        self.vertices[i] = vertices.numpy()
        self.K[i] = K.numpy()
        self.index.append({"role": role, "frame": frame, "prev": prev})
        self.i += 1

    def close(self, weights):
        if self.i != self.n:
            raise ValueError(f"Expected {self.n} frames, wrote {self.i}")
        for array in (self.targets, self.matte, self.region, self.vertices):
            array.flush()
        np.save(self.folder / "K.npy", self.K)
        np.save(self.folder / "weight.npy", np.asarray(weights, np.float32))
        (self.folder / "index.json").write_text(json.dumps(self.index), encoding="utf-8")


def _learning(args, pack, topology, scaffold_cpu, scaffold_gpu, out):
    sources = teacher_data._manifest(pack)
    roles = [r for r in LEARN_ROLES if r in sources]
    counts = {r: min(sources[r]["frames"], args.max_frames or sources[r]["frames"]) for r in roles}
    split = Split(out / "learn", sum(counts.values()))
    frames_by_role, identity = {}, None
    for role in roles:
        item, n = sources[role], counts[role]
        size, fps = [item["width"], item["height"]], item["fps"]
        path = pack / item["tracks"]
        with safe_open(path, framework="pt") as track:
            identity = (track.metadata() or {}).get("identity", identity)
            binding = {"source": item["sourceSha256"], "identity": identity}
            _track(path, binding, topology, size, item["frames"])
            vertices = track.get_tensor("vertices")[:n]
            cameras = track.get_tensor("K")[:n]
        learning_pack._probe(pack / item["file"], size, item["frames"], fps)
        learning_pack._probe(pack / item["mask"], size, item["frames"], fps)
        frames_by_role[role] = [{"vertices": v, "K": k} for v, k in zip(vertices, cameras)]
        rgb = _stream(pack / item["file"], size, n, 3)
        matte = _stream(pack / item["mask"], size, n, 1)
        for f, (color, mask) in enumerate(zip(rgb, matte, strict=True)):
            prev = split.i - 1 if f > 0 else -1
            split.add(role, f, color, mask, vertices[f], cameras[f], scaffold_gpu, prev)
        print(f"learn {role}: {n} frames", flush=True)
    # Favour open mouths, possible tongue contact and blinks, as in the teacher fit.
    weights = teacher_data.sampling_weights(frames_by_role, scaffold_cpu)
    split.close(np.concatenate([weights[r] for r in roles]))
    return split, roles, identity


def _holdout(args, live_cpu, scaffold_gpu, out):
    n = STUDIO_FRAMES
    _check_media(args.holdout_video, n, mask=False)
    vertices, cameras = _motion(args.holdout_tracks, args.holdout_video, live_cpu, n)
    matte_path = out / "holdout-matte.mkv"
    _rvm_mask(args.holdout_video, args.rvm, matte_path, n)
    _check_media(matte_path, n, mask=True)
    split = Split(out / "holdout", n)
    frames = _frames(args.holdout_video, n, mask=False)
    mattes = _frames(matte_path, n, mask=True)
    try:
        for f, (rgb, matte) in enumerate(zip(frames, mattes, strict=True)):
            split.add("holdout", f, rgb, matte, vertices[f].cpu(), cameras[f].cpu(), scaffold_gpu, f - 1)
    finally:
        frames.close()
        mattes.close()
    split.close(np.ones(n, np.float32))
    matte_path.unlink()
    return split


def _check_render(scaffold, split):
    """Render the scaffold for the first frames of a split and time it."""
    times = []
    for i in range(min(3, split.n)):
        v = torch.from_numpy(np.asarray(split.vertices[i])).cuda()
        k = torch.from_numpy(split.K[i]).cuda()
        torch.cuda.synchronize()
        start = time.perf_counter()
        rgb, alpha, feat = scaffold_frame(scaffold, v, k)
        torch.cuda.synchronize()
        times.append((time.perf_counter() - start) * 1000)
        if not (torch.isfinite(rgb).all() and torch.isfinite(feat).all()):
            raise ValueError(f"Nonfinite scaffold render at frame {i}")
    return {"frames": len(times), "scaffold_ms": [round(t, 1) for t in times]}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pack", type=Path, required=True, help="Extracted gnm-01.zip")
    parser.add_argument("--live", type=Path, required=True, help="StudioKopf directory")
    parser.add_argument("--holdout-video", type=Path, required=True)
    parser.add_argument("--holdout-tracks", type=Path, required=True)
    parser.add_argument("--rvm", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True, help="New directory")
    parser.add_argument("--max-frames", type=int, default=0, help="Smoke subset per role")
    args = parser.parse_args(argv)
    if args.output.exists():
        parser.error("--output must be a new directory")
    if not torch.cuda.is_available():
        parser.error("CUDA required")

    args.output.mkdir(parents=True)
    t0 = time.perf_counter()
    scaffold_cpu = _splats(load_file(args.live / "splats.safetensors"))
    topology = (scaffold_cpu.triangles.numpy(), scaffold_cpu.regions.numpy())
    seed_topology = teacher_data._seed(args.pack / "seed.safetensors")
    if not (
        np.array_equal(topology[0], seed_topology[0])
        and np.array_equal(topology[1], seed_topology[1])
    ):
        raise ValueError("StudioKopf topology differs from the learning seed")
    scaffold, _, _, _ = load_live(args.live)
    learn, roles, identity = _learning(args, args.pack, topology, scaffold_cpu, scaffold, args.output)
    holdout = _holdout(args, scaffold_cpu, scaffold, args.output)
    check = {"learn": _check_render(scaffold, learn), "holdout": _check_render(scaffold, holdout)}
    meta = {
        "crop": {"y": 48, "x": 120, "h": CROP_H, "w": CROP_W},
        "roles": roles,
        "learn_frames": learn.n,
        "holdout_frames": holdout.n,
        "identity": identity,
        "live_splats_sha256": _sha(args.live / "splats.safetensors"),
        "live_detail_sha256": _sha(args.live / "detail.safetensors"),
        "gbuffer_check": check,
        "build_seconds": round(time.perf_counter() - t0, 1),
    }
    (args.output / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    print(json.dumps(meta, indent=2), flush=True)


if __name__ == "__main__":
    main()
