"""One GPU, SoulX-FlashHead-Pro, BF16 with a 24 or 25 Hz audio timeline."""

import time

START = time.perf_counter()

import json
import subprocess
import sys
from collections import deque
from fractions import Fraction
from pathlib import Path
from tempfile import TemporaryDirectory

IMAGE = "input/front.png"
AUDIO = "input/holdout.wav"
OUTPUT = Path("output/flash.mp4")
SECONDS, RATE, FPS = 17, 16000, 25
FRAMES = SECONDS * FPS
DEFAULT = (IMAGE, AUDIO, SECONDS)
FRONTAL = ("first20.png", "../profront/voice.wav", 20)
FULL = ("../profront/frame0.png", FRONTAL[1], FRONTAL[2])


def _head_reference(photo, poses, start, count, fps=FPS):
    """Move the photo used for conditioning. Never transform generated video."""
    import torch

    h, w = photo.shape[-2:]
    fade_y, fade_height, fade_width = 865, 250, 130
    if (w, h) == (384, 640):
        # The studio photo is padded by 24 pixels on each side before resizing.
        poses = poses.clone()
        poses[:, 0] = (poses[:, 0] + 24) / 2
        poses[:, 1] /= 2
        fade_y, fade_height, fade_width = 432.5, 125, 65
    # Keep the same timestamps across overlapping windows. Rounding repeats a pose every second.
    frames = torch.arange(
        start, start + count, device=photo.device, dtype=torch.float32
    )
    centers = frames * 24 / fps
    indices = centers.long()[:, None] + torch.arange(-4, 5, device=photo.device)
    smooth = poses[indices.clamp(0, len(poses) - 1)].mean(1)
    if fps != 24:
        hi = poses[(indices + 1).clamp(0, len(poses) - 1)].mean(1)
        smooth = torch.lerp(smooth, hi, centers.frac()[:, None])
    target = poses[0] + (smooth - poses[:5].mean(0)) * 0.94
    angle = torch.deg2rad(target[:, 2] - poses[0, 2])[:, None, None]
    x = torch.arange(w, device=photo.device)[None, None, :].float()
    y = torch.arange(h, device=photo.device)[None, :, None].float()
    u, v = x - target[:, 0, None, None], y - target[:, 1, None, None]
    dx = u * angle.cos() + v * angle.sin() + poses[0, 0] - x
    dy = -u * angle.sin() + v * angle.cos() + poses[0, 1] - y
    # Fade head movement at the shoulders and frame edges.
    t = ((fade_y - y) / fade_height).clamp(0, 1)
    s = (torch.minimum(x, w - x) / fade_width).clamp(0, 1)
    t = t * t * (3 - 2 * t) * s * s * (3 - 2 * s)
    grid = torch.stack(
        [(x + dx * t) * 2 / (w - 1) - 1, (y + dy * t) * 2 / (h - 1) - 1], -1
    )
    image = photo[0, :, 0].float()[None].expand(count, -1, -1, -1)
    frames = torch.nn.functional.grid_sample(
        image, grid, mode="bicubic", padding_mode="border", align_corners=True
    )
    return frames.clamp(-1, 1).permute(1, 0, 2, 3)[None].to(photo.dtype).contiguous()


def _anchor(history, reference):
    """Keep the studio wall and outfit stable across overlapping full-height blocks."""
    import torch

    context = reference[:, : history.shape[1]]
    if history.shape != context.shape:
        raise ValueError("Mismatched motion history")
    y = torch.linspace(0, 1280, history.shape[-2], device=history.device).view(
        1, 1, -1, 1
    )
    wall = ((78 - y) / 48).clamp(0, 1)
    shirt = ((y - 650) / 310).clamp(0, 1)
    return history.lerp(context, (0.055 + 0.84 * wall + 0.52 * shirt).to(history.dtype))


def stream(
    pipeline,
    started,
    keep,
    *,
    repeats=1,
    seed=42,
    audio_mode="stream",
    clip=DEFAULT,
    head_motion=None,
    fps=FPS,
):
    import librosa
    import numpy as np
    import torch
    from flash_head import inference as api

    # Reset the seed, reference and motion state even on the resident pipeline.
    image, audio_path, seconds = clip
    api.get_base_data(pipeline, image, base_seed=seed, use_face_crop=False)
    cfg = api.get_infer_params()
    if head_motion:
        poses = torch.tensor(
            json.loads(Path(head_motion).read_text("utf-8")),
            device=pipeline.device,
            dtype=torch.float32,
        )
        if (
            poses.shape != (480, 3)
            or not poses.isfinite().all()
            or not (
                (poses[:, :2] >= 0) & (poses[:, :2] < poses.new_tensor([720, 896]))
            ).all()
            or poses[:, 2].abs().max() > 180
        ):
            raise ValueError(
                "Expected 480 frontal eye centers and roll angles in degrees"
            )
    audio, rate = librosa.load(audio_path, sr=None, mono=False)
    if rate != RATE or audio.shape != (seconds * RATE,):
        raise ValueError(
            f"Expected {seconds} s mono at 16 kHz, got {audio.shape} at {rate} Hz"
        )
    if (cfg["sample_rate"], cfg["tgt_fps"]) != (RATE, fps):
        raise ValueError("Unexpected FlashHead sample rate or FPS")

    overlap = cfg["motion_frames_num"]
    window = cfg["frame_num"]
    step = window - overlap
    expected = seconds * fps * repeats
    audio = np.tile(audio, repeats)
    offline = audio_mode == "once"
    first_frames = window if offline else step
    if offline:
        # Round once for the complete track. 16000 / 24 is not an integer.
        padded_frames = expected + (window - expected) % step
        padding = (padded_frames * RATE + fps - 1) // fps - len(audio)
        audio = np.pad(audio, (0, padding))
    else:
        if fps != FPS:
            raise ValueError("Streaming needs 25 fps")
        samples = step * RATE // FPS
        chunks = np.pad(audio, (0, -len(audio) % samples)).reshape(-1, samples)
        capacity = cfg["cached_audio_duration"] * RATE
        history = deque([0.0] * capacity, maxlen=capacity)
        end = cfg["cached_audio_duration"] * FPS
    batches = []
    count = 0
    torch.cuda.synchronize()
    begin = time.perf_counter()
    if offline:
        full = api.get_audio_embedding(pipeline, audio)
        if full.shape[1] != padded_frames:
            raise ValueError("Unexpected number of audio frames")
    while count < expected:
        if offline:
            # The first window starts at frame zero, without stream pre-roll.
            start = max(0, count - overlap)
            embedding = full[:, start : start + window].contiguous()
        else:
            history.extend(chunks[count // step].tolist())
            embedding = api.get_audio_embedding(
                pipeline, np.array(history), end - window, end
            )
        new_frames = first_frames if count == 0 else step
        if head_motion:
            with torch.inference_mode():
                reference = _head_reference(
                    pipeline.original_color_reference, poses, start, window, fps
                )
                pipeline.ref_img_latent = pipeline.vae.encode(reference)
                if count and clip == FULL:
                    pipeline.latent_motion_frames = _anchor(
                        pipeline.latent_motion_frames, pipeline.ref_img_latent
                    )
                del reference
        video = api.run_pipeline(pipeline, embedding)[window - new_frames :]
        torch.cuda.synchronize()
        if count == 0:
            first = time.perf_counter()
        if len(video) != new_frames:
            raise RuntimeError(f"Expected {new_frames} new frames, got {len(video)}")
        n = min(new_frames, expected - count)
        rgb = video[:n].to(torch.uint8).contiguous().cpu().numpy()
        if keep:
            # One frame per second for the long run. Never reset the motion state.
            sample = rgb if repeats == 1 else rgb[-count % fps :: fps].copy()
            if len(sample):
                batches.append(sample)
        count += n
        if repeats > 1 and count % (50 * step) == 0:
            print("Generated", count, "of", expected, flush=True)
        del video, embedding
    elapsed = time.perf_counter() - begin
    if count != expected:
        raise RuntimeError(f"Expected {expected} frames, got {count}")
    return batches, {
        "ttff_s": first - started,
        "first_batch_s": first - begin,
        "first_batch_frames": first_frames,
        "stream_s": elapsed,
        "throughput_fps": count / elapsed,
        "run_s": begin - started + elapsed,
        "peak_allocated_bytes": torch.cuda.max_memory_allocated(),
        "peak_reserved_bytes": torch.cuda.max_memory_reserved(),
    }


def save(batches, output, *, repeats=1, clip=DEFAULT, fps=FPS):
    _, audio_path, seconds = clip
    _, height, width, _ = batches[0].shape
    rate = fps if repeats == 1 else 1
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as tmp:
        path = Path(tmp) / output.name
        cmd = [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-s",
            f"{width}x{height}",
            "-framerate",
            str(rate),
            "-i",
            "pipe:0",
            "-stream_loop",
            str(repeats - 1),
            "-i",
            audio_path,
            "-c:v",
            "libx264",
            "-crf",
            "12",
            "-bf",
            "0",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            path,
        ]
        with subprocess.Popen(cmd, stdin=subprocess.PIPE) as encoder:
            with encoder.stdin:
                for batch in batches:
                    encoder.stdin.write(memoryview(batch).cast("B"))
            if encoder.wait():
                raise subprocess.CalledProcessError(encoder.returncode, cmd)

        probe = subprocess.check_output(
            [
                "ffprobe",
                "-v",
                "error",
                "-count_frames",
                "-show_streams",
                "-of",
                "json",
                path,
            ]
        )
        tracks = {s["codec_type"]: s for s in json.loads(probe)["streams"]}
        video = tracks["video"]
        frames = int(video["nb_read_frames"])
        fps = Fraction(video["avg_frame_rate"])
        duration = float(video["duration"])
        audio_s = float(tracks["audio"]["duration"])
        length = seconds * repeats
        if (frames, fps, duration) != (rate * length, rate, length) or abs(
            audio_s - length
        ) > 1 / RATE:
            raise RuntimeError(
                f"Unexpected output: {frames} frames, {fps} fps, {duration}s, audio {audio_s}s"
            )
        path.replace(output)
    return {
        "frames": frames,
        "fps": float(fps),
        "duration_s": duration,
        "audio_s": audio_s,
    }


def main():
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--stability", action="store_true")
    mode.add_argument("--single", action="store_true")
    parser.add_argument("--frontal", action="store_true")
    parser.add_argument("--fps", type=int, choices=(24, 25), default=FPS)
    parser.add_argument(
        "--head-motion", help="480 rows of [x, y, roll] from the frontal GNM render"
    )
    parser.add_argument("--block-frames", type=int, choices=(33, 49))
    parser.add_argument("--width", type=int)
    parser.add_argument("--height", type=int)
    parser.add_argument("--steps", type=int)
    parser.add_argument("--motion-latents", type=int, choices=(2, 3), default=2)
    parser.add_argument("--color-strength", type=float, default=1.0)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--audio-mode", choices=("stream", "once"), default="stream")
    parser.add_argument("--output", type=Path, default=OUTPUT.parent)
    args = parser.parse_args()
    if args.fps == 24 and args.audio_mode != "once":
        parser.error("--fps 24 needs --audio-mode once")
    clip = FRONTAL if args.frontal else DEFAULT
    if args.frontal and (args.width, args.height) == (720, 1280):
        clip = FULL
    if args.head_motion and not (
        args.frontal
        and not args.stability
        and args.audio_mode == "once"
        and (args.width, args.height) in ((720, 896), (720, 1280))
    ):
        parser.error(
            "--head-motion needs --frontal --audio-mode once --width 720 --height 896 or 1280 without --stability"
        )
    for size in (args.width, args.height):
        if size is not None and (size <= 0 or size % 16):
            parser.error("--width and --height must be positive multiples of 16")
    if args.steps is not None and args.steps <= 0:
        parser.error("--steps must be positive")
    if not 0 <= args.color_strength <= 1:
        parser.error("--color-strength must be between 0 and 1")
    output = args.output / ("stability.mp4" if args.stability else OUTPUT.name)
    if output.exists() or output.with_suffix(".json").exists():
        raise FileExistsError(output)
    sys.path.insert(0, str(Path.cwd()))
    import torch
    from flash_head import inference as api

    cfg = api.infer_params
    cfg["tgt_fps"] = args.fps
    if args.block_frames:
        cfg["frame_num"] = args.block_frames
    cfg["motion_frames_latent_num"] = args.motion_latents
    cfg["color_correction_strength"] = args.color_strength
    pipeline = api.get_pipeline(
        world_size=1,
        model_type="pro",
        ckpt_dir="models/SoulX-FlashHead-1_3B",
        wav2vec_dir="models/wav2vec2-base-960h",
    )
    # get_pipeline sets sample_steps and get_infer_params returns a copy.
    cfg["width"] = args.width or cfg["width"]
    cfg["height"] = args.height or cfg["height"]
    cfg["sample_steps"] = args.steps or cfg["sample_steps"]
    options = {"seed": args.seed, "audio_mode": args.audio_mode, "fps": args.fps}
    if args.head_motion:
        options["head_motion"] = args.head_motion
    repeats = 36 if args.stability else 1
    started = START
    if not (args.single or args.stability):
        _, cold = stream(pipeline, START, keep=False, clip=clip, **options)
        torch.cuda.synchronize()
        torch.cuda.reset_peak_memory_stats()
        started = time.perf_counter()
    batches, metrics = stream(
        pipeline, started, keep=True, repeats=repeats, clip=clip, **options
    )
    if args.stability:
        measurements = {
            "continuous": metrics,
            "generated_frames": clip[2] * args.fps * repeats,
            "repeated_audio": repeats,
        }
    elif args.single:
        measurements = {"single": metrics}
    else:
        measurements = {"cold": cold, "warm": metrics}
    result = {
        "model": "SoulX-FlashHead-Pro",
        "gpu": torch.cuda.get_device_name(),
        "width": cfg["width"],
        "height": cfg["height"],
        "steps": cfg["sample_steps"],
        "block_frames": cfg["frame_num"],
        "motion_latents": cfg["motion_frames_latent_num"],
        "color_strength": cfg["color_correction_strength"],
        **options,
        **measurements,
        "video": save(batches, output, repeats=repeats, clip=clip, fps=args.fps),
    }
    result["total_s"] = time.perf_counter() - START
    report = json.dumps(result, indent=2)
    output.with_suffix(".json").write_text(report + "\n", encoding="utf-8")
    print(report, flush=True)


if __name__ == "__main__":
    main()
