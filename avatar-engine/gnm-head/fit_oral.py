"""Fit the camera-free GNM oral residual on the Studio v2 learning split."""

import argparse
from pathlib import Path

import cv2 as cv
import numpy as np
import torch
from perceptual import LPIPS
from safetensors.torch import save
from torch.nn import functional as F

from actor_gnm import (
    GeometryAvatar,
    Teeth,
    luminance,
    mouth_guide,
    oral_detail,
    oral_features,
    oral_shader,
    oral_surface,
    surface_features,
    surface_mask,
    surface_shader,
    tongue_light,
)
from landmark_fit import marker_binding
from learning_pack import _sha
from live_gnm import load_weights
from live_shell import avg, tensor
from rig_motion import _poses
from turn_gnm import motion_track


def oral_patch(rig, frame, vertices, pose, *, frozen=None):
    """Render the GNM mouth before compositing. The frame supplies only the target."""
    points = rig.alignment.project(vertices, pose)
    roi, out, mask = rig.face.raster(rig, vertices)
    layer, features, coverage = rig.finish(out, mask)
    area, guide = mouth_guide(points, roi)
    g = tensor(guide)
    patch = (slice(None), *area)
    teeth = rig.teeth(rig, vertices, area)
    mouth, _ = rig.refine(layer[patch], features[patch], g, coverage[patch], teeth)
    x = oral_features(mouth, features[patch], g, teeth)
    y = tensor(cv.cvtColor(frame[roi][area], cv.COLOR_BGR2RGB)) / 255
    if frozen is not None:
        # Fit skin only after freezing the jaw, teeth and visible tongue.
        rgb = tongue_light(oral_detail(frozen, x[None])[0], x)
        x = surface_features(rgb, x, features[patch])[:, 24:136, 32:208]
        y = y[24:136, 32:208]
    return x, y


@torch.inference_mode()
def crops(rig, clips, tracks, role, indices, frozen=None):
    clip = clips / (role + ".mp4")
    vertices, _ = motion_track(
        tracks / role / "tracks_gnm.safetensors",
        (rig.tri, rig.labels),
        rig.matrix,
        rig.identity,
        rig.seam,
        _sha(clip),
    )
    poses = _poses(np.concatenate([rig.reference[None], vertices]), rig.head)[1:]
    cap = cv.VideoCapture(str(clip))
    data = []
    try:
        if not cap.isOpened() or abs(cap.get(cv.CAP_PROP_FPS) - 24) > 0.001:
            raise ValueError("Expected 24 fps video")
        for i in range(indices[-1] + 1):
            if not cap.grab():
                raise ValueError(f"Truncated {role} at frame {i}")
            if i not in indices:
                continue
            ok, frame = cap.retrieve()
            if not ok or frame.shape != (1280, 720, 3):
                raise ValueError(f"Invalid frame in {role}")
            x, y = oral_patch(rig, frame, vertices[i], poses[i], frozen=frozen)
            data.append((torch.cat((x.permute(1, 2, 0), y), 2) * 255).round().byte())
    finally:
        cap.release()
    return torch.stack(data)


def training_set(rig, clips, tracks, frozen=None):
    return torch.cat(
        [
            crops(rig, clips, tracks, "speech", range(288), frozen),
            crops(rig, clips, tracks, "idle_expr", range(0, 472, 2), frozen),
            crops(rig, clips, tracks, "turns", range(0, 432, 8), frozen),
        ]
    )


def patches(data, count, batch, size, pad_x, pad_y):
    col = torch.arange(size, device="cuda")[None, None]
    row = col.transpose(1, 2)
    for step in range(count):
        frame = torch.randint(len(data), (batch, 1, 1), device="cuda")
        u = torch.randint(
            pad_x, data.shape[2] - size - pad_x, frame.shape, device="cuda"
        )
        v = torch.randint(
            pad_y, data.shape[1] - size - pad_y, frame.shape, device="cuda"
        )
        patch = data[frame, row + v, col + u].float().permute(0, 3, 1, 2) / 255
        if step % 2:
            patch = patch.flip(3)
        yield step, patch[:, :-3], patch[:, -3:]


def fit_surface(data, metric):
    torch.manual_seed(827)
    net = surface_shader().cuda()
    torch.manual_seed(3307)
    steps = 3300
    opt = torch.optim.AdamW(net.parameters(), lr=0.002, fused=True)
    schedule = torch.optim.lr_scheduler.CosineAnnealingLR(opt, steps, eta_min=4e-5)
    for step, x, target in patches(data, steps, 9, 80, 5, 4):
        pred = oral_surface(net, x)
        mask = surface_mask(x[:, 6:9])
        weight = (1 + 0.8 * x[:, 7:8]) * mask
        delta = pred - target
        loss = (delta.abs() * weight)[:, :, 7:-7, 7:-7].mean() + 0.17 * (
            delta.diff(dim=2).abs().mean() + delta.diff(dim=3).abs().mean()
        )
        if step % 2 == 0:
            loss += 0.44 * metric(pred[:4, :, 8:-8, 8:-8], target[:4, :, 8:-8, 8:-8])
        # Match local contrast separately from the mean skin exposure.
        y = luminance(torch.cat((pred, target)))
        h, k = avg((y - avg(y, 7)).abs(), 11).chunk(2)
        loss += 0.64 * ((h - k).abs() * weight)[:, :, 8:-8, 8:-8].mean()
        skin = mask * (1 - F.max_pool2d(x[:, 7:8], 7, 1, 3))
        signed = y[: len(x)] - y[len(x) :]
        loss += 0.46 * (signed * skin).mean((2, 3)).abs().mean()
        opt.zero_grad(set_to_none=True)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(net.parameters(), 0.5, error_if_nonfinite=True)
        opt.step()
        schedule.step()
    return net


def surface_loss(pred, target, previous, guide):
    """Retain the accepted exposure and close the local contrast gap per region."""
    mask = surface_mask(guide)
    lip = guide[:, 1:2]
    zones = torch.cat((mask * lip, mask * (1 - F.max_pool2d(lip, 7, 1, 3))), 1)

    def mean(value):
        return (value * zones).sum((2, 3)) / zones.sum((2, 3)).clamp_min(1)

    y = luminance(torch.cat((pred, target, previous)))
    detail, ref, old = avg((y - avg(y, 7)).abs(), 11).chunk(3)
    current_y, _, old_y = y.chunk(3)
    exposure = mean(current_y - old_y).abs()
    local = mean((detail - ref).abs())
    gap = mean(detail - ref).abs() - 0.78 * mean(old - ref).abs()
    delta = pred - target
    colour = (delta.abs() * zones.sum(1, keepdim=True))[:, :, 8:-8, 8:-8].mean()
    gradient = delta.diff(dim=2).abs().mean() + delta.diff(dim=3).abs().mean()
    return (
        0.55 * colour
        + 0.10 * gradient
        + 0.85 * exposure.mean()
        + 0.60 * local.mean()
        + 2.6 * gap.relu().mean()
    )


def refit_surface(model, clips, tracks, checkpoints, output, seed):
    """Keep the subject's calibrated mouth interior byte for byte."""
    state = load_weights(model, "oral")
    rig = GeometryAvatar(model)
    if rig.lip_surface is None:
        raise ValueError("Expected a calibrated 23-channel mouth with surface weights")
    frozen, rig.oral = rig.oral, None
    data = training_set(rig, clips, tracks, frozen)
    metric = LPIPS(checkpoints).cuda().eval()
    # Full frames in evaluation mode include the actual live lift and contrast.
    torch.manual_seed(seed)
    surface = surface_shader().cuda().eval()
    surface.load_state_dict(rig.lip_surface.state_dict())
    steps = 1200
    opt = torch.optim.AdamW(surface.parameters(), lr=0.00055, fused=True)
    schedule = torch.optim.lr_scheduler.CosineAnnealingLR(opt, steps, eta_min=3e-5)
    for step in range(steps):
        sample = data[torch.randint(len(data), (4,), device="cuda")]
        patch = sample.float().permute(0, 3, 1, 2) / 255
        if step % 2:
            patch = patch.flip(3)
        x, target = patch[:, :-3], patch[:, -3:]
        with torch.no_grad():
            previous = oral_surface(rig.lip_surface, x)
        pred = oral_surface(surface, x)
        loss = metric(pred[:, :, 8:-8, 8:-8], target[:, :, 8:-8, 8:-8])
        loss += surface_loss(pred, target, previous, x[:, 6:9])
        opt.zero_grad(set_to_none=True)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(
            surface.parameters(), 0.5, error_if_nonfinite=True
        )
        opt.step()
        schedule.step()
    # A full update can change landmark detection even with a fixed mouth cavity.
    with torch.no_grad():
        for value, previous in zip(
            surface.parameters(), rig.lip_surface.parameters(), strict=True
        ):
            value.lerp_(previous, 0.75)
    write_oral(state, surface, output)


def write_oral(state, surface, output):
    for name, value in surface.state_dict().items():
        state["surface." + name] = value.contiguous().cpu()
    with output.open("xb") as f:
        f.write(save(state))


def fit(model, clips, tracks, checkpoints, output):
    if output.exists():
        raise FileExistsError(output)
    torch.manual_seed(914)
    rig = GeometryAvatar(model)
    if rig.teeth is None or rig.alignment is None:
        raise ValueError("Expected calibrated teeth and GNM alignment")
    # Refit against the base mouth even if a previous correction is installed.
    rig.oral = None
    rig.teeth = Teeth(rig, tongue=True)
    binding = torch.from_numpy(marker_binding(rig.codes))
    data = training_set(rig, clips, tracks)
    net = oral_shader(23).cuda()
    metric = LPIPS(checkpoints).cuda().eval()
    steps = 6100
    opt = torch.optim.AdamW(net.parameters(), lr=0.0014, fused=True)
    schedule = torch.optim.lr_scheduler.CosineAnnealingLR(opt, steps, eta_min=1e-5)
    if not (data[..., 16].float().sum((1, 2)) > 255 * 40).any():
        raise ValueError("No visible tongue in calibration")
    for i, x, target in patches(data, steps, 10, 88, 18, 16):
        # Vary exposure and allow one pixel of dental tracking error.
        gain = 0.915 + 0.17 * torch.rand((len(x), 1, 1, 1), device="cuda")
        x[:, :3].mul_(gain).clamp_(0, 1)
        target.mul_(gain).clamp_(0, 1)
        if i % 4 == 1:
            x[:, 10:15] = x[:, 10:15].roll(-1 if i % 8 == 1 else 1, 2)
        shadow = x[:, 16:17] * (torch.rand((len(x), 1, 1, 1), device="cuda") - 0.55)
        x[:, :3].add_(shadow * 0.17).clamp_(0, 1)
        pred = oral_detail(net, x)
        diff = (pred - target)[:, :, 6:-6, 6:-6]
        weight = (0.45 + x[:, 4:5] + 1.3 * x[:, 3:4] + 2.3 * x[:, 16:17])[
            :, :, 6:-6, 6:-6
        ]
        loss = (diff.abs() * weight).mean() + 0.3 * (
            diff.diff(dim=2).abs().mean() + diff.diff(dim=3).abs().mean()
        )
        if i % 2 == 0:
            loss += 0.49 * metric(pred[:5, :, 6:-6, 6:-6], target[:5, :, 6:-6, 6:-6])
        # A visible tongue spans very few pixels even during speech.
        color = F.smooth_l1_loss(pred, target, reduction="none", beta=0.05)
        loss += 0.096 * (color * x[:, 16:17]).sum() / (x[:, 16:17].sum() + 360)
        opt.zero_grad(set_to_none=True)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(net.parameters(), 0.5, error_if_nonfinite=True)
        opt.step()
        schedule.step()
    state = {k: v.contiguous().cpu() for k, v in net.state_dict().items()}
    del data
    surface = fit_surface(training_set(rig, clips, tracks, net.eval()), metric)
    write_oral({**state, "binding": binding}, surface, output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("model", "clips", "tracks", "checkpoints", "output"):
        parser.add_argument(name, type=Path)
    cv.setNumThreads(3)
    fit(**vars(parser.parse_args()))
