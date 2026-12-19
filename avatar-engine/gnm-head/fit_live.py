"""Adapt a frontal Studio v2 GNM to live turns, expressions and speech."""

import argparse
import time
from pathlib import Path
from shutil import copyfile

import cv2 as cv
import numpy as np
import torch
from safetensors import safe_open
from safetensors.torch import load_file, save_file
from torch.nn import functional as F

from blind_gate import _splats
from calibrate_live import calibrate, portrait_view, read_frames
from front_studio import _box, _crop, _projection
from learning_pack import _seed, _sha, _track
from live_gnm import Studio, shade, shader
from teacher_detail import StyleUNet, _detail_loss, render_detail


def training_set(capture, tracks, topology, turn_step=4):
    result = {}
    k = identity = seam = None
    for role, frames, stop, step in (
        ("speech", 500, 288, 1),
        ("turns", 432, 432, turn_step),
        ("idle_expr", 472, 472, 2),
    ):
        path = tracks / role / "tracks_gnm.safetensors"
        video = capture / (role + ".mp4")
        with safe_open(path, framework="numpy") as src:
            if identity is None:
                identity = src.metadata()["identity"]
                k = src.get_tensor("K")[0].copy()
            count, bridge = _track(
                path,
                {"source": _sha(video), "identity": identity},
                topology,
                [720, 1280],
                frames,
            )
            if count != 19680 or (
                seam is not None and not np.array_equal(seam, bridge)
            ):
                raise ValueError(f"{role}: mismatched topology or seam")
            seam = bridge
            v = src.get_tensor("vertices")[:stop:step].copy()
            if (
                not np.all(src.get_tensor("K") == k)
                or not np.isfinite(v).all()
                or v[:, :, 2].min() <= 0
            ):
                raise ValueError(f"{role}: inconsistent intrinsics or invalid vertices")
            result[role] = (read_frames(video, stop, step), v)
    photos = []
    for role in ("left45", "right45", "portrait_34", "front"):
        image = capture / (role + ".png")
        if not image.exists():
            continue
        path = tracks / role / "tracks_gnm.safetensors"
        bgr = cv.imread(str(image))
        if bgr is None:
            raise ValueError(f"{role}: invalid photo")
        h, w = bgr.shape[:2]
        count, bridge = _track(
            path, {"source": _sha(image), "identity": identity}, topology, [w, h], 1
        )
        if count != 19680 or not np.array_equal(seam, bridge):
            raise ValueError(f"{role}: mismatched topology or seam")
        with safe_open(path, framework="numpy") as src:
            photos.append(
                portrait_view(
                    bgr, src.get_tensor("vertices")[0].copy(), src.get_tensor("K")[0], k
                )
            )
    return result, k, photos


def views(clips):
    for role in ("turns", "speech", "idle_expr"):
        frames, verts = clips[role]
        step = 1 if role == "turns" else 2
        yield from zip(frames[::step], verts[::step], strict=True)


def samples(clips, k, skin):
    data = []
    for bgr, v in views(clips):
        rgb = torch.as_tensor(
            cv.cvtColor(bgr, cv.COLOR_BGR2RGB), device="cuda"
        ).permute(2, 0, 1)
        frame = {"vertices": torch.as_tensor(v, device="cuda"), "K": k, "rgb": rgb}
        points = _projection(frame, skin)
        view = _crop(frame, points, _box(points))
        view["alpha"] = F.avg_pool2d(view["alpha"].float() / 255, 19, 1, 9).pow(2)
        view["rgb"] = view["rgb"].float() / 255
        data.append(view)
    return data


def fit_face(root, out, clips, k, skin):
    torch.manual_seed(733)
    rng = np.random.default_rng(42)
    model = _splats(load_file(root / "splats.safetensors")).cuda().train()
    detail = StyleUNet().cuda().to(memory_format=torch.channels_last)
    detail.load_state_dict(load_file(root / "detail.safetensors"))
    data = samples(
        clips, torch.as_tensor(k, device="cuda"), torch.as_tensor(skin, device="cuda")
    )
    labels = model.labels
    focus = ((labels >= 1) & (labels <= 6)).float()[:, None]
    t = time.perf_counter()
    print("views", len(data))
    for stage, total in enumerate((3200, 4600)):
        if stage == 0:
            model.features.requires_grad_(False)
            groups = model.optimizer_groups()
            for group in groups:
                p = group["params"][0]
                if p is model.rgb:
                    group["lr"] = 0.0025
                if p is model.sh:
                    group["lr"] = 0.0014
                if p is model.opacity_logits:
                    group["lr"] = 0.006
                if p is model.offsets:
                    group["lr"] = 0.000004
        else:
            model.requires_grad_(False)
            model.features.requires_grad_(True)
            groups = [
                {"params": detail.parameters(), "lr": 0.00025},
                {"params": [model.features], "lr": 0.003},
            ]
        opt = torch.optim.Adam(groups, fused=True)
        decay = torch.optim.lr_scheduler.CosineAnnealingLR(opt, total, eta_min=1e-6)
        total_loss = 0
        for i, j in enumerate(rng.integers(len(data), size=total), 1):
            view = data[j]
            mask = view["alpha"]
            target = view["rgb"]
            _, h, w = target.shape
            args = (view["vertices"], view["K"], w, h)
            opt.zero_grad(set_to_none=True)
            if stage == 0:
                rgb, a, maps = torch.func.functional_call(
                    model, {"features": focus}, args
                )
                emphasis = 1 + 4 * maps[0].detach()
                loss = (
                    _detail_loss(rgb * mask, target * mask, emphasis, ssim=True)
                    + 0.2 * ((1 - a) * mask).mean()
                )
            else:
                rgb, a, maps = model(*args)
                pred = render_detail(detail, rgb, a, maps)
                loss = _detail_loss(pred * mask, target * mask, mask[0], ssim=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(
                list(model.parameters()) + list(detail.parameters()), 1.0
            )
            opt.step()
            with torch.no_grad():
                model.rgb.clamp_(0, 1)
            decay.step()
            total_loss += loss.detach()
            if i % 100 == 0 or i == total:
                if not total_loss.isfinite():
                    raise ValueError("nonfinite")
                print(
                    stage,
                    i,
                    round(time.perf_counter() - t, 1),
                    round(total_loss.item() / 100, 6),
                )
                total_loss = 0
    save_file(model.state_dict(), out / "splats.safetensors")
    save_file(
        {k: v.contiguous() for k, v in detail.state_dict().items()},
        out / "detail.safetensors",
    )


def shader_samples(out, clips):
    renderer = Studio(out, learning=True)
    records = []
    rng = np.random.default_rng(42)
    try:
        for bgr, _ in views(clips):
            tracked = renderer.track(cv.cvtColor(bgr, cv.COLOR_BGR2GRAY))
            if rng.random() < 0.54:
                # Learn to correct small misalignments near eyebrows, lips and the nose.
                v = tracked[0].copy()
                v[:, :2] += rng.normal(0, 4, (1, 2)) * v[:, 2:] / 1280
                tracked = (v, *tracked[1:])
            attr = renderer.render(tracked)
            target = torch.as_tensor(
                cv.cvtColor(bgr[renderer.viewrect], cv.COLOR_BGR2RGB), device="cuda"
            ).permute(2, 0, 1)
            records.append(
                torch.cat(((attr * 255).round().byte(), target))
                .permute(1, 2, 0)
                .contiguous()
            )
    finally:
        renderer.track.close()
    return torch.stack(records)


def camera_patches(data, frame, i, row, col, size):
    n = len(frame)
    u = torch.randint(18, 432 - size - 18, (n, 1, 1), device="cuda")
    v = torch.randint(52, 512 - size - 30, (n, 1, 1), device="cuda")
    patch = data[frame, v + row, u + col].float().permute(0, 3, 1, 2) / 255
    x, y = patch[:, :-3], patch[:, -3:]
    if i % 2:
        x, y = x.flip(3), y.flip(3)
    if i % 4 != 0:
        # Perturb colour independently from the observed lighting.
        mask = torch.zeros(1, 13, 1, 1, device="cuda")
        mask[:, 0:3] = 1
        mask[:, 4:10] = 1
        noise = (
            F.interpolate(
                torch.randn(n, 3, 4, 4, device="cuda"),
                (size, size),
                mode="bilinear",
            )
            * 0.054
        )
        noise = noise.repeat(1, 5, 1, 1)[:, :13]
        x = (x + mask * noise).clamp(0, 1)
    if i % 3 == 0:
        x[:, 4:] = x[:, 4:].roll((int(i % 11) - 5, int(i % 7) - 3), dims=(2, 3))
    return x, y, 1.0, 2.2, 0.32


def contrast_loss(rgb, ref):
    # Local band energy retains lashes and specular highlights through small alignment errors.
    def contrast(x):
        y = x.mean(1, keepdim=True)
        a = y - F.avg_pool2d(y, 3, 1, 1, count_include_pad=False)
        b = y - F.avg_pool2d(y, 7, 1, 3, count_include_pad=False)
        detail = torch.cat([a, b * 0.6], 1)[:, :, 6:-6, 6:-6]
        return (F.avg_pool2d(detail.square(), 10) + 2e-6).sqrt()

    return (contrast(rgb) - contrast(ref)).abs().mean()


def train_shader(data, dest, patches, steps, lr, factory=shader, contrast=0.0):
    net = factory()
    opt = torch.optim.AdamW(net.parameters(), lr=lr, fused=True)
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(opt, steps, eta_min=1e-5)
    n = 12
    size = 112
    row = torch.arange(size, device="cuda")[None, :, None]
    col = torch.arange(size, device="cuda")[None, None]
    denom = time.perf_counter()
    for i in range(steps):
        frame = torch.randint(len(data), (n, 1, 1), device="cuda")
        x, y, weight, chroma_gain, gradient_gain = patches(
            data, frame, i, row, col, size
        )
        opt.zero_grad(set_to_none=True)
        rgb = shade(net, x)
        delta = (rgb - y)[:, :, 6:-6, 6:-6]
        chroma = delta - delta.mean(1, keepdim=True)
        loss = (
            (delta.abs() * weight).mean()
            + (chroma.abs() * weight).mean() * chroma_gain
            + gradient_gain
            * (
                torch.diff(delta, dim=2).abs().mean()
                + torch.diff(delta, dim=3).abs().mean()
            )
        )
        if contrast:
            loss = loss + contrast * contrast_loss(rgb, y)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(net.parameters(), 0.5)
        opt.step()
        scheduler.step()
        if (i + 1) % 500 == 0 or i == 0 or i == steps - 1:
            print(i, round(loss.item(), 6), round(time.perf_counter() - denom, 1))
            if not loss.isfinite():
                raise ValueError("Nonfinite lighting fit")
    if dest is not None:
        save_file(
            {n: t.contiguous() for n, t in net.state_dict().items()},
            dest,
        )
    return net


def fit_shader(out, clips):
    torch.manual_seed(710)
    train_shader(
        shader_samples(out, clips),
        out / "shader.safetensors",
        camera_patches,
        7000,
        0.0017,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("model", "capture", "tracks", "hair", "mask", "landmarker", "output"):
        parser.add_argument(name, type=Path)
    p = parser.parse_args()
    cv.setNumThreads(5)
    if p.output.exists():
        raise FileExistsError(p.output)
    skin = np.load(p.model / "hockey.npy", allow_pickle=False)
    if (
        skin.ndim != 1
        or not len(skin)
        or skin.dtype.kind != "i"
        or skin.min() < 0
        or skin.max() >= 17821
    ):
        raise ValueError("Invalid GNM skin mask")
    topology = _seed(p.model / "splats.safetensors")
    clips, k, photos = training_set(p.capture, p.tracks, topology)
    p.output.mkdir()
    copyfile(p.landmarker, p.output / "face_landmarker.task")
    calibrate(p.output, clips, topology, k, skin, p.hair, p.mask, photos)
    fit_face(p.model, p.output, clips, k, skin)
    fit_shader(p.output, clips)
    print("Model ready", p.output)


if __name__ == "__main__":
    main()
