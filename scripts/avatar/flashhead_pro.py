"""Local FlashHead Pro inference. Run in the existing offline FlashHead environment."""

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np
import soundfile as sf
import torch

sys.path.insert(0, "/data/src")
from flash_head import inference as api
from flash_head.src.modules import flash_head_model
from flash_head.wan.modules.vae import CausalConv3d


class DenoisingGraph:
    def __init__(self, model):
        self.model = model
        self.graph = None

    def __call__(self, **inputs):
        if self.graph is None:
            self.buffers = {k: v.contiguous().clone() for k, v in inputs.items()}
            stream = torch.cuda.Stream()
            stream.wait_stream(torch.cuda.current_stream())
            with torch.cuda.stream(stream):
                for _ in range(3):
                    self.model(**self.buffers)
            torch.cuda.current_stream().wait_stream(stream)
            self.graph = torch.cuda.CUDAGraph()
            with torch.cuda.graph(self.graph):
                self.result = self.model(**self.buffers)
        for key, tensor in inputs.items():
            if self.buffers[key].shape != tensor.shape:
                raise ValueError(f"Unexpected shape change for {key}")
            self.buffers[key].copy_(tensor)
        self.graph.replay()
        return self.result


def configure(p):
    # Opt in only to fused RMSNorm + rotary embedding. Retain the original
    # BF16 model weights and all four steps. No vLLM or FP8 conversion.
    if not flash_head_model.FUSED_RMSNORM_ROPE_AVAILABLE:
        raise RuntimeError("Missing Triton RMSNorm + RoPE kernel")
    flash_head_model.USE_LOSSY_ACCEL = True
    p.model = DenoisingGraph(p.model)
    # Let cuDNN pad the spatial axes. Temporal padding must remain causal.
    torch.nn.utils.convert_conv3d_weight_memory_format(
        p.vae.model, torch.channels_last_3d
    )
    for layer in p.vae.model.modules():
        if isinstance(layer, CausalConv3d):
            w, _, h, _, past, future = layer._padding
            layer.padding = (0, h, w)
            layer._padding = (0, 0, 0, 0, past, future)
            layer.channels_last = True


@torch.no_grad()
def generate(p, audio_path, image_path, out, seed):
    audio, rate = sf.read(audio_path, dtype="float32")
    if (
        audio.ndim != 1
        or rate != 16000
        or not np.isfinite(audio).all()
        or len(audio) == 0
    ):
        raise ValueError("Expected finite 16 kHz mono audio")
    torch.manual_seed(seed)
    torch.cuda.reset_peak_memory_stats()
    api.get_base_data(p, str(image_path), seed, False)
    cfg = api.get_infer_params()
    size = cfg["frame_num"] - cfg["motion_frames_num"]
    if (size, cfg["sample_steps"], cfg["tgt_fps"]) != (28, 4, 25):
        raise ValueError("Expected the Pro four-step configuration")
    samples = size * 640
    cache = np.zeros(128000, dtype="float32")
    total = (len(audio) + 639) // 640
    padded = np.pad(audio, (0, (-len(audio)) % samples))
    times = []
    torch.cuda.synchronize()
    with out.with_suffix(".rgb").open("xb") as file:
        for i, chunk in enumerate(padded.reshape(-1, samples)):
            start = time.perf_counter()
            cache = np.concatenate([cache[samples:], chunk])
            emb = api.get_audio_embedding(p, cache, 200 - cfg["frame_num"], 200)
            result = api.run_pipeline(p, emb)[-size:].byte().cpu().numpy()
            times.append(time.perf_counter() - start)
            if (
                result.shape != (size, cfg["height"], cfg["width"], 3)
                or result.std() < 1
            ):
                raise RuntimeError("Invalid Pro output")
            result[: min(size, total - i * size)].tofile(file)
            print(out.name, i, round(times[-1], 3))
    stats = {
        "audio": audio_path.name,
        "source": image_path.name,
        "seed": seed,
        "width": cfg["width"],
        "height": cfg["height"],
        "frames": total,
        "fps": 25,
        "block": size,
        "times": times,
        "warmfps": size / np.mean(times[1:]) if len(times) > 1 else None,
        "peakMiB": round(torch.cuda.max_memory_allocated() / 2**20),
    }
    out.with_suffix(".json").write_text(json.dumps(stats, indent=2))
    print(stats)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--side", type=int, choices=[512, 640], default=512)
    parser.add_argument("audio", type=Path, nargs="+")
    args = parser.parse_args()
    args.out.mkdir(exist_ok=True, parents=True)
    api.infer_params.update(height=args.side, width=args.side)
    torch.set_num_threads(5)
    pipe = api.get_pipeline(
        1, "/data/models/SoulX-FlashHead-1_3B", "pro", "/data/models/wav2vec2-base-960h"
    )
    configure(pipe)
    for audio in args.audio:
        generate(pipe, audio, args.source, args.out / audio.stem, args.seed)
