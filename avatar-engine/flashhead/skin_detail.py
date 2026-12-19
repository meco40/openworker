"""Track the studio portrait's skin detail on the 24 Hz Pro render, without changing its motion."""

import argparse
import subprocess as sp
from contextlib import ExitStack
from pathlib import Path

import cv2
import numpy as np
import torch
import torch.nn.functional as F

# The conditioning image and both portrait sizes share the same upper crop.
w, h = 720, 896


def mask_detail(photo):
    light = cv2.cvtColor(photo, cv2.COLOR_BGR2GRAY).astype(np.float32)
    y, x = np.mgrid[:h, :w].astype(np.float32)

    def soft(x):
        t = np.clip(x, 0, 1)
        return t * t * (3 - 2 * t)

    def spot(px, py, rx, ry):
        return soft((1 - ((x - px) / rx) ** 2 - ((y - py) / ry) ** 2) * 2.1)

    zone = np.maximum.reduce(
        [
            spot(356, 273, 104, 57),
            spot(284, 442, 56, 55),
            spot(438, 436, 62, 50),
            spot(357, 406, 38, 42),
            spot(360, 550, 48, 20),
        ]
    )
    gradient = cv2.morphologyEx(
        cv2.GaussianBlur(light, (9, 9), 1.6),
        cv2.MORPH_GRADIENT,
        np.ones((7, 7), np.uint8),
    )
    gate = soft((33 - gradient) / 18) * soft((light - 75) / 38)
    zone = zone * cv2.GaussianBlur(gate, (9, 9), 1.8)
    fine = cv2.GaussianBlur(light, (3, 3), 0.45) - cv2.GaussianBlur(
        light, (21, 21), 3.7
    )
    return np.stack([np.clip(fine, -12, 10) * zone, zone])


def smooth(t):
    x = t.clamp(0, 1)
    return x * x * (3 - 2 * x)


def grid(dx):
    y, x = torch.meshgrid(
        torch.arange(dx.shape[-2], device="cuda"),
        torch.arange(dx.shape[-1], device="cuda"),
        indexing="ij",
    )
    return torch.stack(
        [
            2 * (x + 0.5) / dx.shape[-1] - 1 + 2 * dx[:, 0] / w,
            2 * (y + 0.5) / dx.shape[-2] - 1 + 2 * dx[:, 1] / h,
        ],
        -1,
    )


def blur(t):
    return F.avg_pool2d(t, 5, 1, 2, count_include_pad=False)


def restore(data, detail):
    fw, bw = data.chunk(2, dim=1)
    # Reject occluded skin with bidirectional consistency. Interpolate displacement, never RGB frames.
    field = blur(blur(bw))
    diff = field + F.grid_sample(
        blur(blur(fw)), grid(field), align_corners=False, padding_mode="border"
    )
    confidence = smooth((5.5 - diff.norm(dim=1, keepdim=True)) / 4)
    warp = grid(F.interpolate(field, size=(h, w), mode="bilinear", align_corners=False))
    ref = F.grid_sample(
        detail.expand(len(data), -1, -1, -1), warp, mode="bicubic", align_corners=False
    )
    return ref[:, :1] * F.interpolate(
        confidence, size=(h, w), mode="bilinear", align_corners=False
    )


def _rgb_tensor(batch):
    return torch.from_numpy(batch).cuda().permute(0, 3, 1, 2).float() / 127.5 - 1


def clean_crown(image):
    """Clean only the outside of the hair silhouette above the parting."""
    gray = cv2.cvtColor(image[:275], cv2.COLOR_BGR2GRAY)
    opaque = cv2.blur(gray, (5, 5)) < 50
    # Stay outside the first continuous hair surface, including shiny strands within it.
    edge = np.where(opaque.any(0), opaque.argmax(0), 275).astype(np.float32)
    edge = cv2.GaussianBlur(edge[None], (13, 1), 2.4)
    y, x = np.ogrid[:202, :720]
    weight = np.clip((edge - y - 1.2) / 7, 0, 1)
    weight *= np.clip((201 - y) / 43, 0, 1)
    weight *= np.maximum(
        np.clip((45 - y) / 21, 0, 1), np.clip((300 - np.abs(x - 360)) / 112, 0, 1)
    )
    fade = (weight * weight * (3 - 2 * weight)).astype(np.float32)[..., None]
    sides = [np.median(image[48:156, k : k + 68], axis=(0, 1)) for k in (24, 628)]
    wall = np.linspace(*sides, 720, dtype=np.float32)
    image[:202] = np.rint(image[:202] + fade * (wall - image[:202])).clip(0, 255)


def _details(photo, net, batches, *, compact=False):
    ref = _rgb_tensor(cv2.cvtColor(photo, cv2.COLOR_BGR2RGB)[None])
    detail = torch.from_numpy(mask_detail(photo)).cuda()[None]
    if compact:
        ref = F.avg_pool2d(ref, 2)
    for batch in batches:
        for image in batch:
            clean_crown(image)
        v = _rgb_tensor(batch[:, :h, :, ::-1].copy())
        if compact:
            v = F.avg_pool2d(v, 2)
        source = ref.expand_as(v).contiguous()
        fw = net(source, v.contiguous(), num_flow_updates=6 if compact else 16)[-1]
        bw = net(v.contiguous(), source, num_flow_updates=6 if compact else 16)[-1]
        flow = F.avg_pool2d(torch.cat([fw, bw], 1), 4)
        fine = restore(flow * 2 if compact else flow, detail).permute(0, 2, 3, 1)
        frames = torch.from_numpy(batch).cuda().float()
        fine *= smooth((frames[:, :h].mean(3, keepdim=True) - 77) / 45)
        if not torch.isfinite(fine).all():
            raise ValueError("Invalid skin correspondence")
        yield frames, fine


def _batches(cap, count):
    for i in range(0, count, 8):
        images = []
        for _ in range(min(count - i, 8)):
            ok, image = cap.read()
            if not ok or image.shape != (1280, 720, 3):
                raise ValueError(f"Missing studio portrait near frame {i}")
            images.append(image)
        if i % 80 == 0:
            print("skin", i, flush=True)
        yield np.stack(images)
    if cap.grab():
        raise ValueError("Too many frames")


def _encoder(src, path):
    return sp.Popen(
        [
            "ffmpeg",
            "-hide_banner",
            "-v",
            "error",
            "-n",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "bgr24",
            "-s",
            "720x1280",
            "-r",
            "24",
            "-i",
            "-",
            "-i",
            str(src),
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-c:a",
            "copy",
            "-vcodec",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "9",
            "-bf",
            "0",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            str(path),
        ],
        stdin=sp.PIPE,
    )


def _apply(frames, fine, gain):
    out = frames.byte()
    out[:, :h] = (frames[:, :h] + fine * gain).round().clamp(0, 255).byte()
    return out


@torch.inference_mode()
def export(src, reference, folder, levels):
    from torchvision.models.optical_flow import Raft_Large_Weights, raft_large

    if (
        not levels
        or len(set(levels)) != len(levels)
        or not all(0 <= n <= 100 for n in levels)
    ):
        raise ValueError("Expected distinct detail percentages from 0 to 100")
    cv2.setNumThreads(1)
    photo = cv2.imread(str(reference))
    if photo is None or photo.shape != (1280, 720, 3):
        raise ValueError("Expected the uncropped studio reference")
    torch.backends.cuda.matmul.allow_tf32 = True
    with ExitStack() as stack:
        cap = cv2.VideoCapture(str(src))
        stack.callback(cap.release)
        if (
            not cap.isOpened()
            or abs(cap.get(cv2.CAP_PROP_FPS) - 24) > 0.001
            or cap.get(cv2.CAP_PROP_FRAME_COUNT) != 480
        ):
            raise ValueError("Expected 480 frames at 24 fps")
        net = raft_large()
        net.load_state_dict(
            Raft_Large_Weights.C_T_SKHT_V2.get_state_dict(
                progress=False, check_hash=True
            )
        )
        net.cuda().eval()
        folder.mkdir()
        outputs = [
            stack.enter_context(_encoder(src, folder / f"detail-{level}.mp4"))
            for level in levels
        ]
        for frames, fine in _details(photo[:h], net, _batches(cap, 480)):
            for level, encoder in zip(levels, outputs, strict=True):
                out = _apply(frames, fine, level / 100)
                encoder.stdin.write(out.cpu().numpy().tobytes())
        for encoder in outputs:
            encoder.stdin.close()
        if any(encoder.wait() for encoder in outputs):
            raise RuntimeError("Failed to encode detail comparison")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("src", "reference", "folder"):
        parser.add_argument(key, type=Path)
    parser.add_argument("--levels", type=int, nargs="+", default=[50])
    export(**vars(parser.parse_args()))
