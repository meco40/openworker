"""Fit pose-conditioned Gaussian motion and local appearance from alternate turns frames."""

import argparse
import io
import subprocess as sp
from hashlib import sha256
from pathlib import Path
from shutil import copyfile

import cv2 as cv
import numpy as np
import torch
from gsplat import rasterization
from safetensors import safe_open
from safetensors.torch import save_file
from torch.nn import functional as F

from calibrate_live import atlas, read_frames, surface
from camera_rig import Landmarks, StudioMotion, descriptor
from fit_live import train_shader
from learning_pack import _sha
from live_gnm import read_raw
from live_shell import FastFit, Fitter, avg, ease, tensor
from rig_motion import _poses
from turn_gnm import TurnRig, lid_gap, motion_track, sparse_control, upscale, yaw_signal


def capture_controls(video, task, samples, length=432, sample=None):
    # Match the raw camera Y conversion, including the selected fast transitions.
    cmd = [
        "ffmpeg",
        "-v",
        "error",
        "-nostdin",
        "-noautorotate",
        "-i",
        str(video),
        "-an",
        "-pix_fmt",
        "gray",
        "-f",
        "rawvideo",
        "pipe:1",
    ]
    detector = Landmarks(task)
    out = []
    try:
        with sp.Popen(cmd, stdout=sp.PIPE) as cap, cap.stdout:
            for i in range(length):
                gray = read_raw(cap.stdout)
                if gray is None:
                    raise ValueError(f"Missing frame {i}")
                if i not in samples:
                    continue
                points = detector.detect(gray)
                if points is None:
                    raise ValueError(f"No landmarks in calibration view {len(out)}")
                out.append(
                    sparse_control(gray, points)
                    if sample is None
                    else sample(detector, gray, points)
                )
            if (
                read_raw(cap.stdout) is not None
                or cap.wait()
                or len(out) != len(samples)
            ):
                raise ValueError("Incomplete control calibration")
    finally:
        detector.detector.close()
    return np.stack(out)


def open_views(points, verts):
    # Take each outward sweep in capture order. Equal yaw on the way back can have
    # a different shoulder position and cause a visible jump in the free rig.
    angle = np.rad2deg(yaw_signal(points))
    stop = max(np.argmax(angle), np.argmin(angle)) + 1
    gap = lid_gap(verts)
    keep = np.flatnonzero(gap[:stop] >= 5.6)
    if not len(keep):
        raise ValueError("No neutral eyes")

    def outward(sign):
        ids = [keep[0]]
        for i in keep[1:]:
            if sign * (angle[i] - angle[ids[-1]]) >= 2.6:
                ids.append(i)
        return ids[1:]

    ids = [*reversed(outward(-1)), keep[0], *outward(1)]
    if len(ids) < 7 or angle[ids[-1]] - angle[ids[0]] < 50:
        raise ValueError("Insufficient yaw coverage")
    return np.asarray(ids)


def transition_samples(views, verts):
    """Subdivide rapid transitions using only the initial 12 Hz calibration."""
    if len(views) != 216 or len(verts) != 216:
        raise ValueError("Expected 216 calibration poses")

    def shoulder(frame):
        gray = cv.cvtColor(frame, cv.COLOR_BGR2GRAY)
        clip = np.concatenate([gray[520:910, :180], gray[520:910, -180:]], 1)
        return cv.resize(clip, (90, 98), interpolation=cv.INTER_AREA).astype("f")

    motion = transition_energy(list(map(shoulder, views)), 14)
    quick = (motion > np.quantile(motion, 0.88)) | (
        np.abs(np.diff(lid_gap(verts))) > 1.3
    )
    return np.unique(np.r_[np.arange(0, 432, 2), 2 * np.flatnonzero(quick) + 1])


def transition_energy(patches, size):
    energy = np.stack([cv.blur(d * d, (size, size)) for d in np.diff(patches, axis=0)])
    return np.quantile(energy, 0.98, axis=(1, 2))


def detail_centers(views):
    # Recover dark strand motion against a black shirt without adding training images.
    def edges(frame):
        gray = cv.cvtColor(frame, cv.COLOR_BGR2GRAY)
        clip = np.concatenate([gray[520:960, :240], gray[520:960, -240:]], 1)
        tone = np.log(
            cv.resize(clip, (240, 220), interpolation=cv.INTER_AREA).astype("f") + 12
        )
        return cv.GaussianBlur(tone, (0, 0), 1.0) - cv.GaussianBlur(tone, (0, 0), 5.0)

    change = transition_energy(list(map(edges, views)), 35)
    fast = np.flatnonzero(change > np.quantile(change, 0.9))
    return np.r_[fast, fast + 1]


def field_centers(x):
    if x.shape != (216, 3600):
        raise ValueError("Expected 216 calibration views")
    change = (np.diff(x, axis=0) ** 2).reshape(-1, 16, 5, 9, 5).mean((2, 4))
    delta = (
        0.4 * change.mean((1, 2)) + 0.6 * np.quantile(change, 0.96, axis=(1, 2))
    ) ** 0.5
    # Concentrate Gaussian fields at fast changes in the contours.
    edges = (
        np.maximum(change[:, :12, :2].max((1, 2)), change[:, :12, -2:].max((1, 2)))
        ** 0.5
    )
    energy = delta + 0.26 * edges
    # Both endpoints of a rapid contour change need a local field.
    rapid = np.flatnonzero(energy >= np.quantile(energy, 0.80))
    centers = np.unique(np.r_[0, rapid, rapid + 1, len(x) - 1]).tolist()
    cur = np.r_[0, np.cumsum(energy.clip(0.030, 0.82))]
    while True:
        gaps = np.diff(centers)
        score = np.where(
            gaps > 1, np.diff(cur[centers]) + np.maximum(0, gaps - 4) * 5, 0
        )
        i = int(score.argmax())
        if gaps.max() <= 4 and len(centers) >= 106:
            break
        a, b = centers[i : i + 2]
        ids = np.arange(a + 1, b)
        at = ids[np.argmin(abs(cur[ids] - 0.5 * (cur[a] + cur[b])))]
        centers.insert(i + 1, int(at))
    return np.array(centers)


def downsample(x, r):
    return F.avg_pool2d(x.permute(2, 0, 1), r, r).half()


def load_raft(path):
    raw = path.read_bytes()
    if (
        sha256(raw).hexdigest()
        != "ff5fadd56d26b40647388883af1547351ea17868b765c05b27231e72dd16a322"
    ):
        raise ValueError("Unexpected RAFT Large C_T_SKHT_V2 weights")
    from torchvision.models.optical_flow import raft_large

    model = raft_large(weights=None)
    model.load_state_dict(
        torch.load(io.BytesIO(raw), weights_only=True, map_location="cpu")
    )
    return model.cuda().eval()


def correction(rig, flow, sample, projected):
    residual = downsample(flow, 2).float() - projected
    uv = rig.pixels + 0.5 + upscale(flow.permute(2, 0, 1), (1280, 720))
    rgb_at = F.grid_sample(
        sample.permute(2, 0, 1)[None],
        (uv / tensor([360, 640]) - 1)[None],
        padding_mode="border",
        align_corners=False,
    )[0].permute(1, 2, 0)
    err = ((rgb_at - rig.color.view(1280, 720, 3)) * 255).clamp(-46, 46)
    light = (downsample(err, 4) * 2).round().to(torch.int8)
    return residual.half(), light


def hybrid(rig, first, second, poses, projected, sample):
    # Compare splatted predictions at the destination, then return confidence to material space.
    head, body = poses
    rig.last = head
    scores, grids = [], []
    for residual, light in (first, second):
        f = projected + residual
        color = upscale(light, (1280, 720)).reshape(-1, 3) / 510
        image, _ = rig.shell(head, body, upscale(f, (640, 360)), color)
        delta = (image - sample).abs().mean(2) * 255
        scores.append(F.avg_pool2d(delta.clamp_max(55)[None], 4, 4))
        uv = rig.pixels[::4, ::4] + 2 + f.permute(1, 2, 0)
        grids.append((uv / tensor([360, 640]) - 1)[None])
    diff = scores[0] - scores[1]
    advantage = 0.52 * avg(diff, 5) + 0.28 * avg(diff, 11) + 0.20 * avg(diff, 21)
    a, b = [
        F.grid_sample(
            advantage[None], grid, padding_mode="border", align_corners=False
        )[0]
        for grid in grids
    ]
    score = torch.minimum(a, b) * 0.58 + torch.maximum(a, b) * 0.42
    mix = avg(ease((score + 0.34) / 0.91), 5)
    flow, light = [
        x.float().lerp(y.float(), mix) for x, y in zip(first, second, strict=True)
    ]
    return flow.half(), light.round().to(torch.int8)


@torch.inference_mode()
def bake(
    rig,
    views,
    verts,
    hair,
    identity,
    seam,
    path,
    raft,
    markers,
    neutral=False,
    rest=None,
    samples=None,
):
    desc = np.stack([descriptor(cv.cvtColor(f, cv.COLOR_BGR2GRAY)) for f in views])
    if samples is None:
        centers = np.arange(len(views)) if neutral else field_centers(desc)
    else:
        even = np.flatnonzero(samples % 2 == 0)
        extra = np.flatnonzero(samples % 2 == 1)
        centers = np.unique(
            np.r_[
                even[field_centers(desc[even])],
                extra,
                extra - 1,
                extra + 1,
                detail_centers(views),
            ]
        )
    # Anchor both sides of each blink, including those with very little head motion.
    rapid = np.flatnonzero(abs(np.diff(lid_gap(verts))) > 0.7)
    centers = np.unique(np.r_[centers, rapid, rapid + 1])
    states = []
    fit = None
    for i, c in enumerate(centers):
        near = [c, c - 1 if c > 0 else c + 2, c + 1 if c + 1 < len(verts) else c - 2]
        xyz, weight, lag = surface(verts[c], rig.matrix, rig.tri, rig.labels, hair)
        if rest is not None and np.array_equal(verts[c], rig.reference):
            rgb = rest
        else:
            rgb = atlas([views[k] for k in near])
            center = tensor(cv.cvtColor(views[c], cv.COLOR_BGR2RGB)) / 255
            rgb = rgb.lerp(center, 0.7).mul_(255).round().byte()
        color = rgb.float().reshape(-1, 3) / 255
        if fit is None:
            fit = FastFit(color)
            wide = FastFit(color) if raft is not None else None
        else:
            spatial = Fitter(color)
            fit.select(spatial)
            if wide is not None:
                wide.select(spatial)
        rig.color = color
        rig.lag = tensor(lag)
        rig.points = tensor(xyz)
        rig.weight = tensor(weight)
        motion = StudioMotion(cv.cvtColor(rgb.cpu().numpy(), cv.COLOR_RGB2GRAY))
        start = np.clip(c - 3, 0, len(verts) - 7)
        ids = np.arange(start, start + 7)
        chunk = verts[np.r_[c, ids]]
        poses = np.stack([_poses(chunk, anchor)[1:] for anchor in (rig.head, rig.body)])
        rows = []
        for j, matrices in zip(ids, poses.transpose(1, 0, 2, 3), strict=True):
            gray = cv.cvtColor(views[j], cv.COLOR_BGR2GRAY)
            target = tensor(gray)
            flow, _ = fit(target, tensor(motion(gray)))
            # Keep only displacement left after rigid 3D projection.
            poses_at = tensor(matrices)
            projected = rig.project(*poses_at).permute(2, 0, 1)
            sample = tensor(cv.cvtColor(views[j], cv.COLOR_BGR2RGB)) / 255
            residual, light = correction(rig, flow, sample, projected)
            if (
                wide is not None
                and (
                    abs(c - j) <= 2 or np.diff(centers[max(i - 1, 0) : i + 2]).max() > 2
                )
                and np.mean((desc[j] - desc[c]) ** 2) >= 0.065**2
            ):
                a, b = [
                    (2 * z - 1).permute(2, 0, 1)[None].contiguous()
                    for z in (color.view_as(sample), sample)
                ]
                with torch.autocast("cuda", dtype=torch.bfloat16):
                    prior = raft(a, b, num_flow_updates=10)[-1][0].float()
                coarse = F.avg_pool2d(prior, 4, 4).permute(1, 2, 0)
                high, _ = wide(target, coarse)
                other = correction(rig, high, sample, projected)
                residual, light = hybrid(
                    rig, (residual, light), other, poses_at, projected, sample
                )
            roi = rig.region(verts[j])
            m, q, sc, a, col = rig.model._geometry(tensor(verts[j]))
            proxy, occ, _ = rasterization(
                m,
                q,
                sc,
                a,
                col,
                viewmats=rig.model.view,
                Ks=rig.crop[None],
                width=432,
                height=512,
                packed=False,
            )
            offset = rig.fit_shift(proxy, occ, target[roi])
            rows.append(
                {"res": residual.half(), "light": light, "offset": offset.half()}
            )
        state = {k: torch.stack([row[k] for row in rows]) for k in rows[0]}
        state.update(
            rgb=rgb,
            xyz=rig.points,
            weight=rig.weight,
            lag=rig.lag,
            poses=tensor(poses),
        )
        states.append(state)
        if i % 10 == 0:
            print("Field", i + 1, "/", len(centers))
    data = {
        k: torch.stack([row[k] for row in states]).contiguous().cpu() for k in states[0]
    }
    data.update(
        center=torch.from_numpy(centers),
        ctrl=torch.from_numpy(rig.controls(verts)).contiguous(),
        v=torch.from_numpy(verts),
        markers=torch.from_numpy(markers),
        identity=torch.tensor(list(bytes.fromhex(identity)), dtype=torch.uint8),
        seam=torch.from_numpy(seam.copy()),
    )
    if samples is not None:
        data["samples"] = torch.from_numpy(samples)
    save_file(data, path)


def turn_patches(data, frame, i, row, col, size):
    n = len(frame)
    u = torch.randint(5, 432 - size - 5, (n, 1, 1), device="cuda")
    v = torch.randint(20, 512 - size - 20, (n, 1, 1), device="cuda")
    if i % 2:
        v = 135 + v // 3
    patch = data[frame, v + row, u + col].float().permute(0, 3, 1, 2) / 255
    if i % 2:
        patch = patch.flip(3)
    x, y = patch[:, :-3], patch[:, -3:]
    if i % 5:
        noise = F.interpolate(
            torch.randn(n, 9, 7, 7, device="cuda"),
            (size, size),
            mode="bilinear",
            align_corners=False,
        )
        x[:, :9] += noise * 0.020
        x[:, :9].clamp_(0, 1)
    if i % 3 == 0:
        x[:, 3:6] = x[:, 3:6].roll((i % 5 - 2, i % 7 - 3), dims=(2, 3))
    return x, y, 1 + 1.6 * x[:, 10:11, 6:-6, 6:-6], 0.65, 0.41


def fit(root, video, track, hair, output, raft=None):
    if output.exists():
        raise FileExistsError(output)
    rig = TurnRig(root, learning=True)
    with safe_open(track, framework="numpy") as f:
        identity = f.metadata()["identity"]
    verts, bridge = motion_track(
        track, (rig.tri, rig.labels), rig.matrix, identity, source=_sha(video)
    )
    if len(verts) != 432 or not np.array_equal(verts[0], rig.reference):
        raise ValueError("Expected the turns performance used to fit this Studio model")
    frames = read_frames(video, 432, 1)
    samples = transition_samples(frames[::2], verts[::2])
    verts = verts[samples]
    if not np.isfinite(verts).all() or verts[:, :, 2].min() <= 0:
        raise ValueError("Invalid training vertices")
    views = [frames[i] for i in samples]
    del frames
    print("Training views", len(samples), "unseen", 432 - len(samples))
    hair = np.load(hair, allow_pickle=False)
    if hair.shape != (3, 320, 180) or not np.isfinite(hair).all():
        raise ValueError("Invalid hair calibration")
    raft = load_raft(raft) if raft else None
    output.mkdir()
    for name in (
        "live.safetensors",
        "detail.safetensors",
        "shader.safetensors",
        "splats.safetensors",
        "face_landmarker.task",
    ):
        copyfile(root / name, output / name)
    markers = capture_controls(video, root / "face_landmarker.task", samples)
    even = np.flatnonzero(samples % 2 == 0)
    chosen = even[open_views(markers[even, :956].reshape(-1, 478, 2), verts[even])]
    bake(
        rig,
        [views[i] for i in chosen],
        verts[chosen],
        hair,
        identity,
        bridge,
        output / "yaw.safetensors",
        raft,
        markers[chosen],
        True,
    )
    bake(
        rig,
        views,
        verts,
        hair,
        identity,
        bridge,
        output / "turn.safetensors",
        raft,
        markers,
        samples=samples,
    )
    del raft
    rig.load(output)
    torch.manual_seed(97)
    records = []
    for i in even:
        frame, v = views[i], verts[i]
        attr, roi = rig.render(rig.track(v))
        target = tensor(cv.cvtColor(frame[roi], cv.COLOR_BGR2RGB))
        records.append(torch.cat([attr * 255, target], 2).round().byte())
    train_shader(
        torch.stack(records),
        output / "turn_shader.safetensors",
        turn_patches,
        5400,
        0.00125,
    )
    print("Model ready", output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("root", "video", "track", "hair", "output"):
        parser.add_argument(name, type=Path)
    cv.setNumThreads(5)
    parser.add_argument("--raft", type=Path)
    fit(**vars(parser.parse_args()))
