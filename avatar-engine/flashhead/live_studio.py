"""Paced 20 s studio replay, including 50% detail and H.264 packet delivery."""

import argparse
import itertools
import json
import os
import subprocess as sp
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from queue import Queue

import run

FPS = 24
IMAGE, AUDIO, SECONDS = run.FULL
TOTAL = SECONDS * FPS


def boundaries(step=40):
    return [round(i * run.RATE / FPS) for i in range(0, TOTAL + 1, step)]


def capture(pipe, queue, start, step=40):
    limits = boundaries(step)
    try:
        for lo, hi in itertools.pairwise(limits):
            data = pipe.read((hi - lo) * 2)
            if len(data) != (hi - lo) * 2:
                raise ValueError("Short PCM stream")
            # FFmpeg may prebuffer part of a chunk. Never expose future samples.
            time.sleep(max(0, start + hi / run.RATE - time.perf_counter()))
            queue.put((time.perf_counter() - start, data))
        if pipe.read(1):
            raise ValueError("Long PCM stream")
    finally:
        queue.put(None)


def packets(pipe, start):
    return [time.perf_counter() - start for line in pipe if line.startswith(b"0,")]


def summary(times):
    if len(times) != TOTAL or any(a > b for a, b in itertools.pairwise(times)):
        raise ValueError("Missing or unordered encoded video packets")
    last = times[0]
    stalls = []
    for t in times[1:]:
        gap = t - last - 1 / FPS
        if gap > 0.001:
            stalls.append(gap)
        last = max(t, last + 1 / FPS)
    return {
        "first_packet_s": times[0],
        "last_packet_s": times[-1],
        "delivered_fps": len(times) / times[-1],
        "audio_backlog_s": times[-1] - SECONDS,
        "stalls_s": stalls,
        "playback_end_s": last + 1 / FPS,
    }


def install_codec(pipeline, kind, weights):
    import torch

    if kind == "wan":
        return
    if kind == "lightvae":
        from flash_head.wan.modules.vae import WanVAE_
        from safetensors.torch import load_file

        # The Wan 2.1 LightVAE checkpoint uses 1/4 of the original base channels.
        model = WanVAE_(dim=24, z_dim=16, temperal_downsample=[False, True, True])
        model.load_state_dict(
            load_file(str(weights / "lightvaew2_1.safetensors")), strict=True
        )
        pipeline.vae.model = (
            model.eval().requires_grad_(False).to("cuda", dtype=torch.bfloat16)
        )
        torch.cuda.empty_cache()
        return
    if kind != "lighttae":
        raise ValueError(f"Unknown codec {kind}")
    from tae import TAEHV

    decoder = (
        TAEHV(str(weights / "lighttaew2_1.safetensors"))
        .to("cuda", dtype=torch.bfloat16)
        .eval()
    )
    vae = pipeline.vae

    def decode(z):
        # TAEHV expects unnormalized Wan latents in BTCHW order.
        z = (
            z.to(torch.bfloat16) / vae.inv_std[:, None, None, None]
            + vae.mean[:, None, None, None]
        )
        video = decoder.decode_video(
            z.permute(1, 0, 2, 3)[None], parallel=True, show_progress_bar=False
        )
        return video.transpose(1, 2).mul(2).sub(1)

    vae.decode = decode


def upscale(raw, sr):
    import torch

    # The 644k checkpoint predicts 4x. Reduce to 2x, then remove studio padding.
    clips = []
    for clip in raw.split(4):
        hi = sr(clip.permute(0, 3, 1, 2).half()[None] / 255)[0]
        hi = torch.nn.functional.avg_pool2d(hi, 2, 2)
        clips.append(
            hi[:, :, :, 24:744]
            .permute(0, 2, 3, 1)
            .mul(255)
            .round()
            .clamp(0, 255)
            .byte()
        )
    return torch.cat(clips)


def profile(block):
    overlap = {25: 5, 33: 9, 49: 9}[block]
    return block - overlap, overlap


def main(args):
    out = args.output
    step, overlap = profile(args.block)
    width, height = (384, 640) if args.compact else (720, 1280)
    start_load = time.perf_counter()
    sys.path.insert(0, str(Path.cwd()))
    import cv2
    import numpy as np
    import skin_detail as skin
    import torch
    from flash_head import inference as api
    from flash_head.src.modules import flash_head_model as fm
    from flash_head.src.pipeline import flash_head_pipeline as core
    from pro_accel import enable_fp8_gemm
    from torchvision.models.optical_flow import Raft_Large_Weights, raft_large

    # Use explicit backends. vLLM quantization cannot run on the A100.
    core.USE_FP8_GEMM = False
    core.COMPILE_MODEL = core.COMPILE_VAE = False
    if args.compile and os.environ.get("TORCH_COMPILE_DISABLE") == "1":
        raise RuntimeError("Unset TORCH_COMPILE_DISABLE to use --compile")
    if args.attention == "sage" and not fm.SAGE_ATTN_AVAILABLE:
        raise RuntimeError("SageAttention was requested but is unavailable")
    if args.attention == "sdpa":
        fm.SAGE_ATTN_AVAILABLE = fm.FLASH_ATTN_2_AVAILABLE = (
            fm.FLASH_ATTN_3_AVAILABLE
        ) = False
    out.mkdir()
    cv2.setNumThreads(1)
    cfg = api.infer_params
    cfg.update(
        tgt_fps=FPS,
        frame_num=args.block,
        motion_frames_latent_num=(overlap - 1) // 4 + 1,
        color_correction_strength=1.0,
    )
    pipeline = api.get_pipeline(
        world_size=1,
        model_type="pro",
        ckpt_dir="models/SoulX-FlashHead-1_3B",
        wav2vec_dir="models/wav2vec2-base-960h",
    )
    cfg.update(width=width, height=height, sample_steps=4)
    install_codec(pipeline, args.codec, args.weights)
    projections = enable_fp8_gemm(pipeline.model) if args.fp8 else 0
    if args.fp8 and not projections:
        raise RuntimeError("No compatible FP8 projections")
    if args.compile:
        pipeline.model = torch.compile(pipeline.model, dynamic=False)
    photo = cv2.imread(IMAGE)
    if photo is None or photo.shape != (1280, 720, 3):
        raise ValueError("Invalid studio portrait")
    reference = IMAGE
    if args.compact:
        from nanovsr import NanoVSR

        sr = NanoVSR(num_feat=48, num_blocks=12)
        sd = torch.load(
            args.weights / "nanovsr_644k.pth", weights_only=True, map_location="cpu"
        )
        sr.load_state_dict(sd, strict=True)
        sr.eval().switch_to_deploy()
        sr.cuda().half().to(memory_format=torch.channels_last)
        reference = str(out / "padded.png")
        if not cv2.imwrite(
            reference, cv2.copyMakeBorder(photo, 0, 0, 24, 24, cv2.BORDER_REPLICATE)
        ):
            raise OSError("Failed to prepare padded studio portrait")
        torch.backends.cuda.matmul.allow_tf32 = True
    api.get_base_data(pipeline, reference, base_seed=42, use_face_crop=False)
    if (cfg["motion_frames_num"], cfg["sample_rate"], cfg["tgt_fps"]) != (
        overlap,
        run.RATE,
        FPS,
    ):
        raise ValueError("Unexpected FlashHead timing")
    poses = torch.tensor(
        json.loads(Path("pose.json").read_text()), device="cuda", dtype=torch.float32
    )
    if (
        poses.shape != (TOTAL, 3)
        or not poses.isfinite().all()
        or poses[:, 2].abs().max() > 180
        or not (
            (poses[:, :2] >= 0) & (poses[:, :2] < poses.new_tensor([720, 896]))
        ).all()
    ):
        raise ValueError("Invalid pose track")
    net = raft_large()
    net.load_state_dict(
        Raft_Large_Weights.C_T_SKHT_V2.get_state_dict(progress=False, check_hash=True)
    )
    net.cuda().eval()
    capacity = cfg["cached_audio_duration"]
    history = np.zeros(capacity * run.RATE, dtype=np.float32)
    end = capacity * FPS
    feed = [
        "ffmpeg",
        "-v",
        "error",
        "-re",
        "-i",
        AUDIO,
        "-ac",
        "1",
        "-ar",
        str(run.RATE),
        "-f",
        "s16le",
        "pipe:1",
    ]
    encode = [
        "ffmpeg",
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
        str(FPS),
        "-i",
        "pipe:0",
        "-map",
        "0:v",
        "-an",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-tune",
        "zerolatency",
        "-crf",
        "12",
        "-pix_fmt",
        "yuv420p",
        "-f",
        "tee",
        f"[f=framecrc:flush_packets=1]pipe:1|[f=h264]{out}/stream.h264",
    ]
    queue = Queue()
    blocks = []
    torch.cuda.synchronize()
    with (
        torch.inference_mode(),
        ThreadPoolExecutor(2) as pool,
        sp.Popen(encode, stdin=sp.PIPE, stdout=sp.PIPE) as enc,
    ):
        start = time.perf_counter()
        output = pool.submit(packets, enc.stdout, start)
        with sp.Popen(feed, stdout=sp.PIPE) as pcm:
            reader = pool.submit(capture, pcm.stdout, queue, start, step)
            with enc.stdin:
                for count in range(0, TOTAL, step):
                    item = queue.get()
                    if item is None:
                        reader.result()
                        raise RuntimeError("Missing PCM block")
                    arrived, data = item
                    begin = time.perf_counter()
                    chunk = np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768
                    history = np.concatenate((history[len(chunk) :], chunk))
                    emb = api.get_audio_embedding(
                        pipeline, history, end - args.block, end
                    )
                    ref = run._head_reference(
                        pipeline.original_color_reference,
                        poses,
                        count - overlap,
                        args.block,
                        FPS,
                    )
                    pipeline.ref_img_latent = pipeline.vae.encode(ref)
                    del ref
                    if count:
                        pipeline.latent_motion_frames = run._anchor(
                            pipeline.latent_motion_frames, pipeline.ref_img_latent
                        )
                    raw = api.run_pipeline(pipeline, emb)[-step:]
                    torch.cuda.synchronize()
                    done = time.perf_counter()
                    video = (
                        (upscale(raw, sr) if args.compact else raw.byte()).cpu().numpy()
                    )
                    scalable = time.perf_counter()
                    del raw
                    if video.shape != (step, 1280, 720, 3):
                        raise RuntimeError("Unexpected frame block")
                    group = 4 if args.compact else 8
                    batch = (
                        video[i : i + group, :, :, ::-1].copy()
                        for i in range(0, step, group)
                    )
                    for frames, fine in skin._details(
                        photo[: skin.h], net, batch, compact=args.compact
                    ):
                        enc.stdin.write(
                            skin._apply(frames, fine, 0.5).cpu().numpy().tobytes()
                        )
                        del frames, fine
                    row = {
                        "first": count,
                        "audio_s": arrived,
                        "begin_s": begin - start,
                        "raw_s": done - begin,
                        "upscale_s": scalable - done,
                        "submitted_s": time.perf_counter() - start,
                    }
                    blocks.append(row)
                    print("LIVE", json.dumps(row), flush=True)
            reader.result()
            if pcm.wait() or enc.wait():
                raise RuntimeError("Audio replay or H.264 encoder failed")
            times = output.result()
    report = dict(
        gpu=torch.cuda.get_device_name(),
        frames=TOTAL,
        fps=FPS,
        block=args.block,
        overlap=overlap,
        steps=4,
        detail=50,
        decoder=args.codec,
        internal=[width, height],
        compiled=args.compile,
        fp8_layers=projections,
        lossy_accel=fm.USE_LOSSY_ACCEL,
        sage=fm.SAGE_ATTN_AVAILABLE,
        super_resolution="NanoVSR 2x" if args.compact else None,
        model="SoulX-FlashHead-Pro",
        size=[720, 1280],
        load_s=start - start_load,
        peak_allocated_bytes=torch.cuda.max_memory_allocated(),
        peak_reserved_bytes=torch.cuda.max_memory_reserved(),
        raw_fps=TOTAL / sum(b["raw_s"] for b in blocks),
        **summary(times),
    )
    (out / "live.json").write_text(
        json.dumps({**report, "blocks": blocks, "packets_s": times}, indent=2)
    )
    print(json.dumps(report), flush=True)
    sp.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-n",
            "-r",
            str(FPS),
            "-i",
            out / "stream.h264",
            "-i",
            AUDIO,
            "-c:v",
            "copy",
            "-c:a",
            "aac",
            "-b:a",
            "160k",
            "-movflags",
            "+faststart",
            out / "live.mp4",
        ],
        check=True,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--weights", type=Path, default=Path("../rate9"))
    parser.add_argument("--block", type=int, choices=(25, 33, 49), default=49)
    parser.add_argument(
        "--codec", choices=("wan", "lightvae", "lighttae"), default="wan"
    )
    parser.add_argument("--compact", action="store_true")
    parser.add_argument("--attention", choices=("sdpa", "sage"), default="sdpa")
    parser.add_argument("--compile", action="store_true")
    parser.add_argument("--fp8", action="store_true")
    main(parser.parse_args())
