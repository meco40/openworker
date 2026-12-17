"""One-identity decoder and isolated motion-only replay. See personal-renderer.ps1."""

import json
import sys
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F
import yaml
from PIL import Image
from torch import nn

sys.path.insert(0, "/LP")
from src.modules.appearance_feature_extractor import AppearanceFeatureExtractor
from src.modules.motion_extractor import MotionExtractor
from src.modules.spade_generator import SPADEDecoder
from src.modules.warping_network import WarpingNetwork
from src.utils.camera import get_rotation_matrix, headpose_pred_to_degree

OUT = Path("/out")
CONFIG = yaml.safe_load(Path("/LP/src/config/models.yaml").read_text())["model_params"]
torch.manual_seed(321)
torch.set_num_threads(4)
torch.backends.cudnn.allow_tf32 = True


def model(name, cls):
    net = cls(**CONFIG[name + "_params"])
    net.load_state_dict(
        torch.load(f"/models/{name}.pth", map_location="cpu", weights_only=True)
    )
    return net.requires_grad_(False).eval().cuda()


def read_frames(path, count):
    arr = np.fromfile(path, dtype=np.uint8).reshape(count, 512, 512, 3)
    return torch.from_numpy(arr).cuda().permute(0, 3, 1, 2)


def encode(net, rgb):
    x = F.avg_pool2d(rgb.float() / 255, 2)
    raw = net(x)
    angles = [headpose_pred_to_degree(raw[k]) for k in ("pitch", "yaw", "roll")]
    control = torch.cat(
        [
            raw["exp"].flatten(1),
            torch.stack(angles, 1),
            raw["scale"].reshape(len(x), 1),
            raw["t"][:, :2],
        ],
        1,
    )
    return raw["kp"].reshape(-1, 21, 3), control


def series(net, frames):
    return torch.cat([encode(net, chunk)[1] for chunk in frames.split(12)])


def keypoints(shape, control):
    rotation = get_rotation_matrix(*control[:, 63:66].unbind(1))
    exp = control[:, :63].reshape(-1, 21, 3)
    return (shape @ rotation + exp) * control[:, 66:67, None] + F.pad(
        control[:, None, 67:], (0, 1)
    )


def extract():
    frames = read_frames("/held/4.rgb", 336)
    motion = series(model("motion_extractor", MotionExtractor), frames)
    assert motion.shape == (336, 69) and torch.isfinite(motion).all()
    print("angles, scale, translation", motion[[0, 36, 72, 160, 295], 63:])
    np.save(OUT / "motion.npy", motion.cpu().numpy(), allow_pickle=False)


class PersonalHead(nn.Module):
    """Residual branch inside the SPADE decoder. Zero initialization preserves the base."""

    def __init__(self):
        super().__init__()
        self.net = nn.Sequential(
            nn.Conv2d(64, 32, 1),
            nn.SiLU(),
            nn.Conv2d(32, 32, 3, padding=1),
            nn.SiLU(),
            nn.Conv2d(32, 32, 3, padding=1),
            nn.SiLU(),
            nn.Conv2d(32, 4, 3, padding=1),
            nn.PixelShuffle(2),
        )
        nn.init.zeros_(self.net[-2].weight)
        nn.init.zeros_(self.net[-2].bias)

    def forward(self, hidden, base):
        # A local, bounded luminance correction. Never transfer illuminant or
        # large gradients from the training rooms to the reference portrait.
        luma = torch.tanh(self.net(hidden)).float()
        smooth = F.avg_pool2d(luma, 7, stride=1, padding=3, count_include_pad=False)
        return base.float() + 0.044 * (luma - smooth)


class Portrait:
    def __init__(self):
        self.encoder = model("motion_extractor", MotionExtractor)
        self.volume = model("appearance_feature_extractor", AppearanceFeatureExtractor)
        self.warp = model("warping_module", WarpingNetwork)
        self.decoder = model("spade_generator", SPADEDecoder)
        self.decoder.conv_img.register_forward_pre_hook(self.cache)

    def cache(self, module, args):
        self.hidden = args[0]

    def source(self, frame):
        self.shape, self.initial = encode(self.encoder, frame)
        self.points = keypoints(self.shape, self.initial)
        self.feature = self.volume(F.avg_pool2d(frame.float() / 255, 2))

    def predict(self, control):
        target = keypoints(self.shape, control)
        batch = len(target)
        with torch.autocast("cuda", dtype=torch.float16):
            warped = self.warp(
                self.feature.expand(batch, -1, -1, -1, -1),
                target,
                self.points.expand(batch, -1, -1),
            )["out"]
            base = self.decoder(warped)
        return self.hidden, base


def regions(i, n):
    # Transform iris and lip locations from the existing 288 px tracking crops.
    row = json.loads(Path("/train/split.json").read_text())[i - 1]
    size, left, top = map(int, row["crop"].split(":"))
    tracked, tx, ty = map(int, row["trackCrop"].split(":"))
    if row["id"] != i or min(size, tracked) <= 0:
        raise ValueError("Invalid training crop")
    scale, x, y = tracked / 288, tx - left, ty - top
    track = json.loads(Path(f"/train/{i}.json").read_text())
    assert len(track) == n

    def coords(r):
        return [*r["eyes"], np.mean(r["mouth"], axis=0).tolist()]

    points = torch.tensor([coords(r) for r in track], device="cuda")
    return (points * scale + points.new_tensor([x, y])) * (512 / size)


def mask_for(points, side):
    axis = torch.arange(side, device="cuda", dtype=torch.float32)
    dx = axis[None, None, None, :] - points[:, :, 0, None, None]
    dy = axis[None, None, :, None] - points[:, :, 1, None, None]
    spread = points.new_tensor([[35, 23], [35, 23], [62, 38]])
    roi = torch.exp(
        -0.5
        * (
            (dx / spread[None, :, 0, None, None]) ** 2
            + (dy / spread[None, :, 1, None, None]) ** 2
        )
    )
    return 0.3 + roi[:, :2].sum(1, keepdim=True) * 4 + roi[:, 2:] * 6


def training_cache(portrait):
    # Train against real targets of each source clip under its own lighting.
    # Cache only the central face, never decoder activations from the held-out clip.
    cache = torch.empty(668, 64, 160, 160, device="cuda", dtype=torch.float16)
    originals = torch.empty(668, 3, 320, 320, device="cuda", dtype=torch.uint8)
    base = torch.empty_like(originals, dtype=torch.float16)
    centers = []
    cursor = 0
    for i, n in enumerate([96, 240, 332], 1):
        rgb = read_frames(f"/train/{i}.rgb", n)
        motion = series(portrait.encoder, rgb)
        centers.append(regions(i, n) - 96)
        # Nearby references constrain misalignment of the labels. The last
        # ten validation frames always use a reference from the training split.
        for offset, ctrl in enumerate(motion.split(3)):
            if offset % 4 == 0:
                ref = min(offset * 3, n - 11)
                portrait.source(rgb[ref : ref + 1])
            hidden, raw = portrait.predict(ctrl)
            dest = slice(cursor, cursor + len(ctrl))
            cache[dest] = hidden[:, :, 48:208, 48:208]
            base[dest] = raw[:, :, 96:416, 96:416]
            cursor += len(ctrl)
        originals[cursor - n : cursor] = rgb[:, :, 96:416, 96:416]
        print(
            "cached",
            i,
            cursor,
            "peak MiB",
            round(torch.cuda.max_memory_allocated() / 2**20),
        )
    return cache, base, originals, torch.cat(centers)


def train():
    assert not Path("/held").exists() and not Path("/controls").exists()
    with torch.no_grad():
        hidden, base, targets, centers = training_cache(Portrait())
    head = PersonalHead().cuda().to(memory_format=torch.channels_last)
    opt = torch.optim.AdamW(head.parameters(), lr=0.0015, fused=True)
    steps = 1350
    schedule = torch.optim.lr_scheduler.CosineAnnealingLR(opt, steps, eta_min=0.00008)
    # Pairs never cross a clip boundary. Final frames of each clip for validation only.
    valid = torch.cat([torch.arange(a - 10, a) for a in (96, 336, 668)]).cuda()
    pool = torch.cat(
        [torch.arange(a + 1, b - 10) for a, b in [(0, 96), (96, 336), (336, 668)]]
    ).cuda()
    best = float("inf")
    for step in range(steps):
        ids = pool[torch.randint(len(pool), (5,), device="cuda")]
        idx = torch.stack((ids - 1, ids), dim=1).flatten()
        weight = mask_for(centers[idx], 320)
        y = targets[idx].float() / 255
        opt.zero_grad(set_to_none=True)
        with torch.autocast("cuda", dtype=torch.bfloat16):
            pred = head(
                hidden[idx].bfloat16().contiguous(memory_format=torch.channels_last),
                base[idx].float(),
            )
        err = pred - y
        temporal = (err[1::2] - err[::2]).abs()
        edges = err.diff(dim=2).abs().mean() + err.diff(dim=3).abs().mean()
        loss = (
            (err.abs() * weight).mean()
            + 0.35 * (temporal * weight[1::2]).mean()
            + 0.55 * edges
            + 0.08 * (pred - base[idx]).abs().mean()
        )
        loss.backward()
        opt.step()
        schedule.step()
        if (step + 1) % 150 == 0:
            with torch.no_grad():
                w = mask_for(centers[valid], 320)
                b = base[valid].float()
                truth = targets[valid].float() / 255
                output = head(hidden[valid].float(), b)
                value = ((output - truth).abs() * w).mean().item()
                orig = ((b - truth).abs() * w).mean().item()
                print(
                    step + 1,
                    "loss",
                    round(loss.item(), 6),
                    "validation",
                    value,
                    "base",
                    orig,
                )
                if value < best:
                    best = value
                    torch.save(head.state_dict(), OUT / "head.pt")
                    stats = {
                        "step": step + 1,
                        "validation": value,
                        "base": orig,
                        "train": 638,
                        "validation_count": 30,
                        "parameters": sum(p.numel() for p in head.parameters()),
                    }
                    (OUT / "training.json").write_text(json.dumps(stats, indent=2))
    if not best < orig:
        raise RuntimeError("Personal head failed validation")


def retarget(motion, source):
    # Apply absolute mouth expression and relative eye and head motion. Dampen translation
    # because the external driver moves closer to the lens than the studio subject.
    previous = motion[:1]
    result = []
    for frame in motion.split(1):
        previous = previous.lerp(frame, 0.84)
        ctrl = previous.clone()
        for point in (11, 13, 15, 16, 18):
            part = slice(3 * point, 3 * point + 3)
            ctrl[:, part] = source[:, part] + previous[:, part] - motion[:1, part]
        ctrl[:, 63:66] = source[:, 63:66] + previous[:, 63:66] - motion[:1, 63:66]
        ctrl[:, 66] = source[:, 66] * (previous[:, 66] / motion[0, 66]).clamp(
            0.96, 1.05
        )
        ctrl[:, 67:] = source[:, 67:] + 0.36 * (previous[:, 67:] - motion[:1, 67:])
        result.append(ctrl)
    return torch.cat(result)


@torch.no_grad()
def render():
    assert not Path("/held").exists() and not Path("/train").exists()
    motion = np.load("/controls/motion.npy", allow_pickle=False)
    assert motion.shape == (336, 69) and np.isfinite(motion).all()
    portrait = Portrait()
    src = np.array(Image.open("/models/portrait.png").convert("RGB"))
    portrait.source(torch.from_numpy(src).cuda().permute(2, 0, 1)[None])
    print("source", portrait.initial[:, 63:])
    controls = retarget(torch.from_numpy(motion).cuda(), portrait.initial)
    head = PersonalHead()
    head.load_state_dict(
        torch.load("/fit/head.pt", map_location="cpu", weights_only=True)
    )
    head.eval().cuda().half().to(memory_format=torch.channels_last)
    nn.utils.convert_conv3d_weight_memory_format(portrait.warp, torch.channels_last_3d)
    # LivePortrait flattens the 3D hourglass result with view() for its 2D branch.
    portrait.warp.dense_motion_network.hourglass.register_forward_hook(
        lambda module, args, result: result.contiguous()
    )
    portrait.decoder.to(memory_format=torch.channels_last)
    position = controls[:1].clone()

    def step():
        hidden, base = portrait.predict(position)
        adapted = head(hidden.half(), base)
        return (
            torch.cat([base, adapted], 0)
            .clamp(0, 1)
            .mul(255)
            .round()
            .byte()
            .permute(0, 2, 3, 1)
            .contiguous()
        )

    stream = torch.cuda.Stream()
    stream.wait_stream(torch.cuda.current_stream())
    with torch.cuda.stream(stream), torch.device("cuda"):
        for _ in range(5):
            direct = step()
        graph = torch.cuda.CUDAGraph()
        with torch.cuda.graph(graph, stream=stream):
            pair = step()
        graph.replay()
        assert torch.equal(direct, pair)
    torch.cuda.current_stream().wait_stream(stream)
    frames = torch.empty(
        (len(controls), 2, 512, 512, 3), dtype=torch.uint8, pin_memory=True
    )
    latency = []
    for i, ctrl in enumerate(controls.split(1)):
        start = time.perf_counter()
        position.copy_(ctrl)
        graph.replay()
        frames[i].copy_(pair, non_blocking=True)
        torch.cuda.synchronize()
        latency.append(time.perf_counter() - start)
        if i in (0, 72, 148, 290, 300, 314):
            Image.fromarray(np.hstack(frames[i].numpy())).save(OUT / f"frame{i}.png")
            print("frame", i, "ms", round(latency[-1] * 1000, 1))
    elapsed = np.array(latency)
    for i, name in enumerate(("base", "personal")):
        data = frames[:, i].numpy()
        assert np.all(np.any(data[1:] != data[:-1], axis=(1, 2, 3)))
        np.ascontiguousarray(data).tofile(OUT / (name + ".rgb"))
    stats = {
        "gpu": torch.cuda.get_device_name(),
        "frames": len(elapsed),
        "fps": 1 / elapsed.mean(),
        "p50_ms": 1000 * np.median(elapsed),
        "p95_ms": 1000 * np.percentile(elapsed, 95),
        "peak_mib": torch.cuda.max_memory_allocated() / 2**20,
        "seconds": elapsed.sum(),
    }
    print(stats)
    (OUT / "timing.json").write_text(json.dumps(stats, indent=2))


if __name__ == "__main__":
    {"train": train, "extract": extract, "render": render}[sys.argv[1]]()
