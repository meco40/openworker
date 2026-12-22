"""Frame latency on the local GPU: render net (fp16, bf16, fp32), scaffold and live reference.

Only torch is used. The image has onnxruntime with CUDA, but neither onnx nor TensorRT,
so there is no ONNX or TensorRT export here. The net runs with the same inputs as in
operation: one 20-channel G-buffer crop plus the 5-channel previous frame.
"""

import argparse
import json
import time
from pathlib import Path

import numpy as np
import torch
from neural_core import (
    CROP_H,
    CROP_W,
    PREV,
    RenderNet,
    compose,
    gbuffer,
    live_frame,
    load_live,
    scaffold_frame,
)
from safetensors.torch import load_file
from train import Data

BUDGET_MS = 20.0


def timed(fn, warmup: int, iters: int):
    for _ in range(warmup):
        fn()
    torch.cuda.synchronize()
    samples = []
    for _ in range(iters):
        start = time.perf_counter()
        fn()
        torch.cuda.synchronize()
        samples.append((time.perf_counter() - start) * 1000)
    values = np.asarray(samples)
    return {
        "mean_ms": round(float(values.mean()), 2),
        "p95_ms": round(float(np.percentile(values, 95)), 2),
        "min_ms": round(float(values.min()), 2),
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", type=Path, required=True)
    parser.add_argument("--live", type=Path, required=True)
    parser.add_argument("--net", type=Path, help="Run folder; default is the untrained warm start")
    parser.add_argument("--output", type=Path, required=True, help="New JSON file")
    parser.add_argument("--warmup", type=int, default=30)
    parser.add_argument("--iters", type=int, default=200)
    args = parser.parse_args(argv)
    if args.output.exists():
        parser.error("--output must be a new file")
    torch.backends.cudnn.benchmark = True

    scaffold, detail_state, live, w_f = load_live(args.live)
    net = RenderNet(detail_state).cuda().eval()
    if args.net:
        net.load_state_dict(load_file(args.net / "model.safetensors"), strict=True)
    holdout = Data(args.dataset / "holdout")
    v, k = holdout.camera(0)
    with torch.inference_mode():
        rgb, alpha, feat = scaffold_frame(scaffold, v, k)
        G = gbuffer(rgb, alpha, feat, w_f)[None]
        prev = torch.ones(1, PREV, CROP_H, CROP_W, device="cuda") * 0.5

    def run_net(dtype):
        def step():
            with torch.inference_mode(), torch.autocast("cuda", dtype=dtype, enabled=dtype is not None):
                delta = net(G, prev)
            compose(G[:, 0:3], G[:, 3:4], delta)

        return step

    results = {
        "net_fp16": timed(run_net(torch.float16), args.warmup, args.iters),
        "net_bf16": timed(run_net(torch.bfloat16), args.warmup, args.iters),
        "net_fp32": timed(run_net(None), args.warmup, args.iters),
    }

    def scaffold_step():
        with torch.inference_mode():
            out = scaffold_frame(scaffold, v, k)
            gbuffer(out[0], out[1], out[2], w_f)

    results["scaffold_gbuffer"] = timed(scaffold_step, args.warmup, args.iters)
    results["live_full_frame"] = timed(
        lambda: live_frame(rgb, alpha, feat, live), args.warmup, args.iters
    )
    total = results["scaffold_gbuffer"]["mean_ms"] + results["net_fp16"]["mean_ms"]
    report = {
        "gpu": torch.cuda.get_device_name(0),
        "capability": list(torch.cuda.get_device_capability(0)),
        "torch": torch.__version__,
        "crop": [CROP_H, CROP_W],
        "net": str(args.net) if args.net else "untrained warm start",
        "ms": results,
        "frame_total_fp16_mean_ms": round(total, 2),
        "budget_ms": BUDGET_MS,
        "within_budget_fp16": total <= BUDGET_MS,
        "peak_mib": round(torch.cuda.max_memory_allocated() / 2**20),
        "tensorrt_onnx": "not available in betaclaw-gnm:live (no onnx, no tensorrt package)",
    }
    args.output.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps(report, indent=2), flush=True)
    return report


if __name__ == "__main__":
    main()
