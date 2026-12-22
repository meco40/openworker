"""Compare the render net with the live StudioKopf render and the real holdout frames.

The holdout clip is never used for training. The live baseline is the exact render of
the same scaffold and the live detail net (blind_gate path). The network runs
autoregressively on its own previous output, as in operation.

Metrics on the crop, premultiplied on black like blind_gate.score_frame:
- LPIPS overall and per region (mouth, eyes, upper head) on the region's box.
- L1 inside each region.
- flicker: mean |(frame_t - frame_t-1) - (real_t - real_t-1)|, lower is better. It
  measures change that does not match the real change, so real motion does not count.

Side-by-side video, left to right: real frame, live render, network.
"""

import argparse
import json
import subprocess
from pathlib import Path

import numpy as np
import torch
from neural_core import (
    CROP_H,
    CROP_W,
    RenderNet,
    compose,
    crop,
    gbuffer,
    live_frame,
    load_live,
    prev_input,
    scaffold_frame,
)
from perceptual import LPIPS
from safetensors import safe_open
from safetensors.torch import load_file
from train import Data

REGIONS = {2: "mouth", 1: "eyes", 3: "upper_head"}


def _box(mask):
    ys, xs = torch.where(mask)
    if not len(xs):
        return None
    return int(ys.min()), int(ys.max()) + 1, int(xs.min()), int(xs.max()) + 1


def _lpips_box(metric, a, b, box):
    if box is None:
        return None
    y0, y1, x0, x1 = box
    if min(y1 - y0, x1 - x0) < 16:
        return None
    return float(metric(a[..., y0:y1, x0:x1], b[..., y0:y1, x0:x1]))


def _display(pm, alpha):
    """Premultiplied RGB over a mid-grey backdrop, as blind_gate previews it."""
    return (pm + (1 - alpha) * (128 / 255)).clamp(0, 1)


def _encoder(path: Path, width: int, height: int):
    args = [
        "ffmpeg", "-nostdin", "-v", "error", "-n",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{width}x{height}", "-r", "24",
        "-i", "pipe:0", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
        "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(path),
    ]
    return subprocess.Popen(args, stdin=subprocess.PIPE)


def _mean(rows, key):
    values = [row[key] for row in rows if row.get(key) is not None]
    return float(np.mean(values)) if values else None


def _better(net, live):
    return None if net is None or live is None else net < live


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", type=Path, required=True)
    parser.add_argument("--live", type=Path, required=True)
    parser.add_argument("--checkpoints", type=Path, required=True)
    parser.add_argument("--net", type=Path, required=True, help="Run folder with model.safetensors")
    parser.add_argument("--output", type=Path, required=True, help="New directory")
    parser.add_argument("--frames", type=int, default=0, help="Limit for a quick check")
    args = parser.parse_args(argv)
    if args.output.exists():
        parser.error("--output must be a new directory")
    args.output.mkdir(parents=True)

    holdout = Data(args.dataset / "holdout")
    count = args.frames or holdout.n
    scaffold, detail_state, live, w_f = load_live(args.live)
    net = RenderNet(detail_state).cuda().eval()
    weights = args.net / "model.safetensors"
    net.load_state_dict(load_file(weights), strict=True)
    with safe_open(weights, framework="pt") as f:
        step = (f.metadata() or {}).get("step")
    metric = LPIPS(args.checkpoints).cuda().eval()

    video = _encoder(args.output / "side_by_side.mp4", 3 * CROP_W, CROP_H)
    rows = []
    last = None  # previous (net, live, real) crops for the flicker term
    prev_pm = torch.zeros(1, 3, CROP_H, CROP_W, device="cuda")
    prev_a = torch.zeros(1, 1, CROP_H, CROP_W, device="cuda")
    valid = torch.zeros(1, 1, 1, 1, device="cuda")
    with torch.no_grad():
        for i in range(count):
            v, k = holdout.camera(i)
            rgb, alpha, feat = scaffold_frame(scaffold, v, k)
            live_pm = crop(live_frame(rgb, alpha, feat, live))[None]
            live_a = crop(alpha)[None]
            G = gbuffer(rgb, alpha, feat, w_f)[None]
            with torch.autocast("cuda", dtype=torch.bfloat16):
                delta = net(G, prev_input(prev_pm, prev_a, valid))
            pm, a = compose(G[:, 0:3], G[:, 3:4], delta)
            gt, matte, region = holdout.gt([i])
            region = region[0]

            row = {
                "frame": i,
                "lpips_net": float(metric(pm, gt)),
                "lpips_live": float(metric(live_pm, gt)),
            }
            for rid, name in REGIONS.items():
                mask = region == rid
                box = _box(mask)
                row[f"lpips_net_{name}"] = _lpips_box(metric, pm, gt, box)
                row[f"lpips_live_{name}"] = _lpips_box(metric, live_pm, gt, box)
                if box is None:
                    row[f"l1_net_{name}"] = row[f"l1_live_{name}"] = None
                    continue
                m = mask[None, None]
                norm = 3 * m.sum()
                row[f"l1_net_{name}"] = float(((pm - gt).abs() * m).sum() / norm)
                row[f"l1_live_{name}"] = float(((live_pm - gt).abs() * m).sum() / norm)
            if last is not None:
                real = gt - last[2]
                row["flicker_net"] = float(((pm - last[0]) - real).abs().mean())
                row["flicker_live"] = float(((live_pm - last[1]) - real).abs().mean())
            rows.append(row)
            last = (pm, live_pm, gt)

            panels = torch.cat(
                (_display(gt, matte), _display(live_pm, live_a), _display(pm, a)), 3
            )
            frame = (panels[0].permute(1, 2, 0) * 255).round().byte().contiguous().cpu()
            video.stdin.write(frame.numpy().tobytes())

            prev_pm, prev_a = pm, a
            valid = torch.ones(1, 1, 1, 1, device="cuda")
    video.stdin.close()
    if video.wait():
        raise RuntimeError("Video encoding failed")

    # Flicker keys exist only from the second frame on, so take the union of all rows.
    keys = sorted({key for row in rows for key in row} - {"frame"})
    summary = {key: _mean(rows, key) for key in keys}
    gate = {
        f"{name}_lpips_better": _better(summary[f"lpips_net_{name}"], summary[f"lpips_live_{name}"])
        for name in REGIONS.values()
    }
    gate["flicker_better"] = _better(summary.get("flicker_net"), summary.get("flicker_live"))
    report = {
        "smoke_test_not_a_quality_verdict": True,
        "net": str(args.net),
        "training_step": step,
        "frames": count,
        "summary": summary,
        "gate": gate,
        "rows": rows,
    }
    (args.output / "metrics.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({k: report[k] for k in ("frames", "training_step", "summary", "gate")}, indent=2), flush=True)
    return report


if __name__ == "__main__":
    main()
