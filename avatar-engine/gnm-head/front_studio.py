"""Frontal speech experiment. Train face colours on 0–12 s and drive 0–20 s."""

import argparse
import json
from pathlib import Path

import cv2
import numpy as np
import torch
from appearance_plate import _compose, _plate, _project, _similarity
from colab_fit_gnm import _save
from learning_pack import _sha
from safetensors.torch import load_file
from teacher_data import _decode, sampling_weights
from teacher_detail import StyleUNet, _detail_loss, fit_detail, render_detail

TRAIN, TOTAL = 288, 480
SIZE = 720, 1280


def load_speech(root):
    doc = json.loads((root / "manifest.json").read_bytes())
    name = "capture/speech.mp4"
    track = "combined/speech/tracks_gnm.safetensors"
    for file in name, track:
        if _sha(root / file) != doc["files"][file]:
            raise ValueError(f"Hash mismatch for {file}")
    motion = load_file(root / track)
    if (
        not torch.equal(motion["frameIndex"], torch.arange(500))
        or len(motion["K"]) != 500
        or len(motion["vertices"]) != 500
        or list(motion["size"]) != list(SIZE)
    ):
        raise ValueError("Expected complete Studio v2 speech track")
    # Keep only the geometry of the test portion. No later RGB enters the GPU bank.
    rgb = _decode(root / name, list(SIZE), 500, 24, 3, "cpu")[:TRAIN].clone()
    frames = [
        {"K": k.cuda(), "vertices": v.cuda()}
        for k, v in zip(motion["K"][:TOTAL], motion["vertices"][:TOTAL], strict=True)
    ]
    for frame, pixels in zip(frames[:TRAIN], rgb, strict=True):
        frame["rgb"] = pixels.cuda()
        frame["alpha"] = torch.full(
            (1, *pixels.shape[1:]), 255, dtype=torch.uint8, device="cuda"
        )
    return frames, motion["triangles"], motion["regions"]


def _projection(frame, face_ids):
    p = frame["vertices"][face_ids] @ frame["K"].T
    return (p[:, :2] / p[:, 2:]).cpu().numpy()


def _box(points):
    x, y, w, h = cv2.boundingRect(np.rint(points).astype(np.int32))
    w, h = (w + 47) // 16 * 16, (h + 47) // 16 * 16
    x, y = max(0, min(x - 16, SIZE[0] - w)), max(0, min(y - 16, SIZE[1] - h))
    if not (64 <= w <= SIZE[0] and 64 <= h <= SIZE[1]):
        raise ValueError("Invalid projected face crop")
    return x, y, w, h


def _crop(frame, points, box):
    v = frame["vertices"]
    k = frame["K"]
    hull = cv2.convexHull(np.rint(points).astype(np.int32))
    x, y, w, h = box
    if (hull < [x, y]).any() or (hull >= [x + w, y + h]).any():
        raise ValueError("Face outside frontal crop")
    result = {"vertices": v, "K": k.clone(), "box": (x, y, w, h), "points": points}
    result["K"][:2, 2] -= k.new_tensor([x, y])
    if "rgb" in frame:
        mask = np.zeros((h, w), np.uint8)
        cv2.fillConvexPoly(mask, hull - np.int32([x, y]), 255)
        result["alpha"] = torch.from_numpy(mask).to(v.device)[None]
        result["face_mask"] = True
        result["rgb"] = frame["rgb"][:, y : y + h, x : x + w].contiguous()
    return result


def _pairs(weights, examples):
    rng = np.random.default_rng(42)
    if len(weights) != TRAIN or examples % 4:
        raise ValueError("Expected the frontal training split and batches of four")
    p = weights[:-1] + weights[1:]
    for i, j in rng.choice(TRAIN - 1, (examples // 4, 2), p=p / p.sum()):
        yield [
            ("speech", k, paired)
            for start in (i, j)
            for k, paired in ((start, False), (start + 1, True))
        ]


def fit_face(model, data, weights, steps):
    model.features.requires_grad_(False)
    opt = torch.optim.Adam(model.optimizer_groups(), fused=True)
    for group in opt.param_groups:
        param = group["params"][0]
        if param is model.rgb:
            group["lr"] = 0.004
        elif param is model.opacity_logits:
            group["lr"] = 0.012
    decay = torch.optim.lr_scheduler.CosineAnnealingLR(opt, steps, eta_min=1e-6)
    labels = model.labels
    focus = ((labels >= 1) & (labels <= 6)).float()[:, None]
    count = 0
    for batch in _pairs(weights, steps):
        for role, index, _ in batch:
            view = data[role][index]
            mask = view["alpha"].float() / 255
            target = view["rgb"].float() / 255 * mask
            _, h, w = target.shape
            opt.zero_grad(set_to_none=True)
            rgb, alpha, maps = torch.func.functional_call(
                model, {"features": focus}, (view["vertices"], view["K"], w, h)
            )
            attention = 1 + 6 * maps[0].detach()
            loss = _detail_loss(rgb * mask, target, attention, ssim=True)
            loss += 0.3 * ((1 - alpha) * mask).mean()
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            opt.step()
            with torch.no_grad():
                model.rgb.clamp_(0, 1)
            decay.step()
            count += 1
            if count % 250 == 0:
                if not loss.isfinite():
                    raise FloatingPointError("Nonfinite frontal loss")
                print(f"face {count}/{steps} {loss.item():.6f}", flush=True)


@torch.no_grad()
def render(model, frames, crops, folder, net=None):
    import subprocess

    folder.mkdir(exist_ok=True)
    base = frames[0]["rgb"].permute(1, 2, 0).cpu().numpy()
    ids = model.triangles[model.regions == 2].unique()
    eyes = [
        _project(f["vertices"][ids].cpu().numpy(), f["K"].cpu().numpy()) for f in frames
    ]
    grid = (
        np.arange(720, dtype=np.float32)[None, :],
        np.arange(1280, dtype=np.float32)[:, None],
    )
    command = [
        "ffmpeg",
        "-v",
        "error",
        "-n",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        "720x1280",
        "-r",
        "24",
        "-i",
        "-",
        "-an",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "12",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        str(folder / "silent.mp4"),
    ]
    with subprocess.Popen(command, stdin=subprocess.PIPE) as encoder:
        with encoder.stdin:
            for i, view in enumerate(crops):
                x, y, w, h = view["box"]
                rgb, alpha, features = model(
                    view["vertices"], view["K"], w, h, features=net is not None
                )
                if net is not None:
                    rgb = render_detail(net, rgb, alpha, features)
                if not torch.isfinite(rgb).all():
                    raise FloatingPointError("Nonfinite face")
                face = (
                    rgb.clamp(0, 1)
                    .mul(255)
                    .round()
                    .byte()
                    .permute(1, 2, 0)
                    .cpu()
                    .numpy()
                )
                plate = _plate(base, _similarity(eyes[i], eyes[0]), y + h, grid)
                _compose(plate[y : y + h, x : x + w], face, view["points"] - [x, y])
                encoder.stdin.write(plate.tobytes())
        if encoder.wait():
            raise RuntimeError("Frontal encoding failed")


def _close_lips(vertices, cameras, ids, source, prior):
    """Correct a residual gap on the two lip meshes without moving the teeth."""
    if (
        ids.shape != (2, 145)
        or ids.dtype != torch.long
        or ids.unique().numel() != 290
        or ids.min() < 0
        or ids.max() >= 17821
        or source.shape != (len(vertices), 4, 2)
        or prior.shape != source.shape
        or not source.isfinite().all()
        or not prior.isfinite().all()
    ):
        raise ValueError("Invalid lip motion track")
    axis = source[:, 1] - source[:, 0]
    width = axis.norm(dim=1, keepdim=True)
    if not ((width >= 65) & (width <= 215)).all():
        raise ValueError("Unexpected mouth width")
    along = axis / width
    normal = torch.stack((-along[:, 1], along[:, 0]), 1)
    gap = ((source[:, 3] - source[:, 2]) * normal).sum(1).clamp_min(0)
    measured = ((prior[:, 3] - prior[:, 2]) * normal).sum(1).clamp_min(0)
    # Native 720px studio footage. Suppress subpixel noise and taper off for smiles.
    closing = (1.65 * (measured - gap - 0.65).clamp_min(0)).clamp_max(6.0)
    near_close = (2.0 - gap / (0.06 * width[:, 0])).clamp(0, 1)
    error = -torch.minimum(closing, 0.85 * measured) * near_close
    p = vertices[:, ids]
    projected = p.flatten(1, 2) @ cameras.transpose(1, 2)
    uv = (projected[:, :, :2] / projected[:, :, 2:]).reshape(*p.shape[:3], 2)
    rel = uv - prior[:, 2:, None]
    x = (rel * along[:, None, None]).sum(-1) / (width[:, None] * 0.44)
    y = (rel * normal[:, None, None]).sum(-1)
    weight = (1 - x.square()).clamp_min(0).square() * torch.exp(-y.square() / 170.0)
    half = error[:, None, None] * error.new_tensor([-0.5, 0.5])[None, :, None]
    delta = normal[:, None, None] * ((half * weight)[..., None])
    vertices[:, ids, :2] += p[..., 2:] * delta / cameras[:, None, None, (0, 1), (0, 1)]
    return int(error.count_nonzero())


def _restore(model, path):
    state = load_file(path, device=str(model.rgb.device))
    for key in model.state_dict().keys() - dict(model.named_parameters()).keys():
        if not torch.equal(getattr(model, key), state[key]):
            raise ValueError(f"Different frontal seed: {key}")
    model.load_state_dict(state, strict=True)


def main():
    from front_seed import make_seed

    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("root", "mask", "output"):
        parser.add_argument("--" + key, type=Path, required=True)
    parser.add_argument("--resume-face", type=Path)
    parser.add_argument("--render-detail", type=Path)
    parser.add_argument("--lip-track", type=Path)
    args = parser.parse_args()
    if args.render_detail and not args.resume_face:
        parser.error("--render-detail requires matching --resume-face")
    if args.lip_track and not args.render_detail:
        parser.error("--lip-track is only for rendering a saved teacher")
    args.output.mkdir()
    torch.manual_seed(42)
    cv2.setNumThreads(2)
    frames, triangles, regions = load_speech(args.root)
    ids = torch.from_numpy(
        np.load(args.mask, allow_pickle=False).astype(np.int64)
    ).cuda()
    if ids.shape != (4592,) or ids.min() < 0 or ids.max() >= 17821:
        raise ValueError("Expected GNM v4 facial surface")
    model = make_seed(frames[:TRAIN], triangles, regions)
    print("seed", torch.bincount(model.labels.long()).tolist(), flush=True)
    points = [_projection(f, ids) for f in frames]
    # A shared camera window keeps adjacent frames in the same pixel coordinates.
    box = _box(np.concatenate(points))
    crops = [_crop(f, p, box) for f, p in zip(frames, points, strict=True)]
    if args.resume_face:
        _restore(model, args.resume_face)
    if args.render_detail:
        net = StyleUNet().cuda().eval()
        net.load_state_dict(load_file(args.render_detail), strict=True)
        if args.lip_track:
            vertices = torch.stack([f["vertices"] for f in frames])
            cameras = torch.stack([f["K"] for f in frames])
            with np.load(args.lip_track, allow_pickle=False) as motion:
                lip_ids = torch.as_tensor(motion["ids"], device=vertices.device)
                source, prior = (
                    torch.as_tensor(
                        motion[key], device=vertices.device, dtype=vertices.dtype
                    )
                    for key in ("source", "prior")
                )
            count = _close_lips(vertices, cameras, lip_ids, source, prior)
            print(f"Lip correction in {count}/{TOTAL} frames", flush=True)
            for crop, v in zip(crops, vertices, strict=True):
                crop["vertices"] = v
        render(model, frames, crops, args.output, net)
        return
    data = {"speech": crops[:TRAIN]}
    weights = sampling_weights(data, model)
    if not args.resume_face:
        fit_face(model, data, weights["speech"], 5000)
        folder = args.output / "A"
        folder.mkdir()
        _save(model, folder / "splats.safetensors")
        render(model, frames, crops, folder)
        print("Saved A", flush=True)

    def snapshot(net, path):
        path.mkdir()
        _save(model, path / "splats.safetensors")
        _save(net, path / "detail.safetensors")
        render(model, frames, crops, path, net)

    steps = 8000
    net = fit_detail(
        model,
        data,
        weights,
        args.output,
        examples=steps,
        snapshot=snapshot,
        batches=_pairs(weights["speech"], steps),
    )
    if not (args.output / f"step_{steps}").exists():
        snapshot(net, args.output / "B")


if __name__ == "__main__":
    main()
