"""Offline GNM holdout. Only the frozen track drives the renderer."""

import argparse
import hashlib
import json
import subprocess
from contextlib import closing, contextmanager, nullcontext
from fractions import Fraction
from pathlib import Path
from statistics import fmean
from tempfile import TemporaryDirectory

import torch
from capture import _open_file
from detail_score import score_frame
from matting import _MODEL_SHA256, _ffmpeg, _runtime, _stream
from perceptual import LPIPS
from safetensors.torch import load_file
from track_inputs import _read_frames
from triangle_splats import TriangleSplats

WIDTH, HEIGHT, FPS = 720, 1280, 24
STUDIO_FRAMES = 408


def _splats(state):
    # Fitted SH base colours can leave [0,1]. Clamp only the constructor seed.
    model = TriangleSplats(
        state["triangles"],
        state["regions"],
        state["face_ids"],
        state["bary"],
        state["offsets"],
        state["scales"],
        state["rgb"].clamp(0, 1),
        state["hair"],
    )
    model.load_state_dict(state, strict=True)
    if any(not torch.isfinite(p).all() for p in model.parameters()):
        raise ValueError("Nonfinite splats")
    return model.eval()


def _motion(path, video, model, n):
    from learning_pack import _sha, _track
    from safetensors import safe_open

    with safe_open(path, framework="pt") as f:
        if tuple(f.get_slice("frameIndex").get_shape()) != (n,):
            raise ValueError(f"Expected {n} holdout track frames")
        binding = {"source": _sha(video), "identity": f.metadata()["identity"]}
        _track(
            path,
            binding,
            (model.triangles.numpy(), model.regions.numpy()),
            [WIDTH, HEIGHT],
            n,
        )
        vertices, cameras = f.get_tensor("vertices"), f.get_tensor("K")
        if (
            cameras.dtype != torch.float32
            or (cameras[:, (0, 1), (0, 1)] <= 0).any()
            or cameras[:, 1, 0].any()
            or (cameras[:, 2] != cameras.new_tensor([0, 0, 1])).any()
            or not torch.isfinite(vertices).all()
            or (vertices[..., 2] <= 0).any()
        ):
            raise ValueError("Invalid OpenCV motion")
        return vertices, cameras


def _check_media(path, n, *, mask):
    from learning_pack import _media

    if not 16 * FPS <= n <= 22 * FPS:
        raise ValueError("Expected 16–22 seconds at 24 fps")
    data = json.loads(
        _media(
            path,
            "ffprobe",
            "-show_entries",
            "frame=media_type,pts:stream=codec_type,codec_name,width,height,"
            "avg_frame_rate,time_base,pix_fmt,duration",
            "-of",
            "json",
        )
    )
    streams = data["streams"]
    (video,) = [s for s in streams if s["codec_type"] == "video"]
    audio = next((s for s in streams if s["codec_type"] == "audio"), {})
    if (
        (video["width"], video["height"]) != (WIDTH, HEIGHT)
        or Fraction(video["avg_frame_rate"]) != FPS
        or (mask and video["pix_fmt"] != "gray")
        or (not mask and audio.get("codec_name") != "aac")
    ):
        raise ValueError(
            f"Expected native 720x1280 at 24 fps, gray mask and original AAC: {path}"
        )
    pts = [f["pts"] for f in data["frames"] if f["media_type"] == "video"]
    tick = Fraction(video["time_base"])
    duration = Fraction(video.get("duration", Fraction(n, FPS)))
    # Matroska rounds 24 fps timestamps to milliseconds.
    if (
        len(pts) != n
        or not 0 < tick <= Fraction(1, FPS)
        or any(
            abs((p - pts[0]) - Fraction(i, FPS) / tick) > Fraction(1, 2)
            for i, p in enumerate(pts)
        )
        or not 16 <= duration <= 22
        or abs(duration - Fraction(n, FPS)) > tick / 2
    ):
        raise ValueError(f"Expected {n} decoded frames at 24 fps: {path}")


def _rvm_mask(video, rvm, dest, n):
    if (
        rvm.absolute().drive.startswith("\\\\")
        or rvm.resolve(strict=True) != rvm.absolute()
    ):
        raise ValueError("Expected a local RVM model")
    with _open_file(rvm.parent, rvm.name) as src:
        weights = src.read(16 << 20)
        if src.read(1) or hashlib.sha256(weights).hexdigest() != _MODEL_SHA256:
            raise ValueError("RVM model SHA-256 mismatch")
    np, session = _runtime(weights)
    with video.open("rb") as source, dest.open("xb") as target:
        info = {"width": WIDTH, "height": HEIGHT, "fps": FPS}
        if _stream(np, session, source, target, info, photo=False) != n:
            raise ValueError(f"Expected {n} RVM frames")


def _frames(path, n, *, mask):
    fmt, channels = ("gray", 1) if mask else ("rgb24", 3)
    args = [
        "-protocol_whitelist",
        "fd",
        "-noautorotate",
        "-i",
        "fd:",
        "-map",
        "0:V:0",
        "-fps_mode",
        "passthrough",
        "-pix_fmt",
        fmt,
        "-f",
        "rawvideo",
    ]
    with path.open("rb") as src, _ffmpeg(args, src, subprocess.PIPE) as reader:
        for data in _read_frames(reader.stdout, WIDTH * HEIGHT * channels, n):
            image = torch.frombuffer(bytearray(data), dtype=torch.uint8)
            yield image.view(HEIGHT, WIDTH, channels).permute(2, 0, 1)


@contextmanager
def _encoder(video, dest):
    codec = (
        [
            "-c:v",
            "libx264",
            "-crf",
            "18",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
        ]
        if dest.suffix == ".mp4"
        else ["-c:v", "ffv1", "-pix_fmt", "bgr0"]
    )
    args = [
        "ffmpeg",
        "-nostdin",
        "-v",
        "error",
        "-xerror",
        "-n",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        f"{WIDTH}x{HEIGHT}",
        "-framerate",
        str(FPS),
        "-i",
        "pipe:0",
        "-protocol_whitelist",
        "file",
        "-f",
        "mov",
        "-i",
        str(video.resolve()),
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        *codec,
        "-c:a",
        "copy",
        str(dest.resolve()),
    ]
    with subprocess.Popen(args, stdin=subprocess.PIPE) as proc:
        try:
            yield proc.stdin
            proc.stdin.close()
            if proc.wait(timeout=120):
                raise RuntimeError(f"Holdout encoding failed: {dest}")
        except BaseException:
            proc.kill()
            raise


def _summary(frames):
    result = {}
    for region in ("left_eye", "right_eye", "mouth"):
        valid = [f[region] for f in frames if f[region]["ssim"] is not None]
        result[region] = {"valid": len(valid), "missing": len(frames) - len(valid)}
        for key in ("ssim", "lpips"):
            result[region][key] = fmean(row[key] for row in valid) if valid else None
    return result


def _preview(rgb, alpha):
    # Both splats and render_detail already return premultiplied RGB.
    return rgb + (1 - alpha) * (128 / 255)


def _pixels(rgb):
    return rgb.clamp(0, 1).mul_(255).round_().byte()


@torch.inference_mode()
def run(
    video,
    mask,
    tracks,
    splats,
    checkpoints,
    output,
    detail=None,
    *,
    rvm=None,
    expected_frames=STUDIO_FRAMES,
):
    if (mask is None) == (rvm is None):
        raise ValueError("Expected exactly one of --mask or --rvm")
    _check_media(video, expected_frames, mask=False)
    model = _splats(load_file(splats))
    vertices, cameras = _motion(tracks, video, model, expected_frames)
    with TemporaryDirectory() if rvm is not None else nullcontext() as tmp:
        if rvm is not None:
            mask = Path(tmp) / "holdout-mask.mkv"
            _rvm_mask(video, rvm, mask, expected_frames)
        _check_media(mask, expected_frames, mask=True)
        _render(video, mask, model, vertices, cameras, checkpoints, output, detail)


def _render(video, mask, model, vertices, cameras, checkpoints, output, detail):
    model.cuda()
    refiner = None
    if detail is not None:
        from teacher_detail import StyleUNet, render_detail

        refiner = StyleUNet()
        refiner.load_state_dict(load_file(detail), strict=True)
        refiner.cuda().eval()
    metric = LPIPS(checkpoints).cuda().eval()
    n = len(vertices)
    output.mkdir(parents=True)
    frames = []
    with (
        closing(_frames(video, n, mask=False)) as originals,
        closing(_frames(mask, n, mask=True)) as mattes,
        _encoder(video, output / "holdout.mkv") as writer,
        _encoder(video, output / "holdout.mp4") as preview,
    ):
        for i, (v, k, original, matte) in enumerate(
            zip(vertices, cameras, originals, mattes, strict=True)
        ):
            v, k = v.cuda(), k.cuda()
            rgb, alpha, features = model(
                v, k, WIDTH, HEIGHT, features=refiner is not None
            )
            if refiner is not None:
                rgb = render_detail(refiner, rgb, alpha, features)
            if not torch.isfinite(rgb).all() or not torch.isfinite(alpha).all():
                raise ValueError(f"Nonfinite render at frame {i}")
            pixels = _pixels(rgb)
            writer.write(pixels.permute(1, 2, 0).contiguous().cpu().numpy())
            display = _pixels(_preview(rgb, alpha))
            preview.write(display.permute(1, 2, 0).contiguous().cpu().numpy())
            target = original.cuda().float().div_(255) * (matte.cuda().float() / 255)
            scores = score_frame(
                pixels.float() / 255,
                target,
                v,
                model.triangles,
                model.regions,
                k,
                metric,
            )
            frames.append({"frameIndex": i, **scores})
    report = {
        "width": WIDTH,
        "height": HEIGHT,
        "fps": FPS,
        "frameCount": n,
        "summary": _summary(frames),
        "frames": frames,
    }
    with (output / "metrics.json").open("x", encoding="utf-8") as file:
        json.dump(report, file, indent=2, allow_nan=False)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("video", "tracks", "splats", "checkpoints", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--mask", type=Path)
    source.add_argument("--rvm", type=Path, help="Local RVM MobileNetV3 FP32 ONNX file")
    parser.add_argument(
        "--expected-frames",
        type=int,
        default=STUDIO_FRAMES,
        help="Exact decoded frame count (Studio: 408, allowed: 384–528)",
    )
    parser.add_argument("--detail", type=Path)
    run(**vars(parser.parse_args()))
