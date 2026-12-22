"""Train the person-specific render net on the learning clips.

Each step samples a pair (a, b = a + 1) from one clip, plus the frame before a. The
scaffold G-buffer is rendered live from the StudioKopf splats. The previous frame is the
real frame with noise and random dropout (teacher forcing). The net starts as the live
detail net, so step 0 equals the live output.

Loss: region-weighted L1 on premultiplied RGB, alpha L1, LPIPS and a temporal term
(change of the output between a and b against the change of the real frames).
"""

import argparse
import json
import time
from pathlib import Path

import numpy as np
import torch
from neural_core import (
    RenderNet,
    compose,
    gbuffer,
    load_live,
    prev_input,
    region_weight,
    scaffold_frame,
)
from perceptual import LPIPS
from safetensors.torch import save_file


class Data:
    """Memory-mapped learning split written by build_dataset.py."""

    def __init__(self, folder: Path):
        self.targets = np.load(folder / "targets.npy", mmap_mode="r")
        self.matte = np.load(folder / "matte.npy", mmap_mode="r")
        self.region = np.load(folder / "region.npy", mmap_mode="r")
        self.vertices = np.load(folder / "vertices.npy", mmap_mode="r")
        self.K = np.load(folder / "K.npy")
        self.weight = np.load(folder / "weight.npy")
        index = json.loads((folder / "index.json").read_text(encoding="utf-8"))
        self.prev = np.array([row["prev"] for row in index])
        self.n = len(index)

    def gt(self, ids):
        """Premultiplied target [B,3,H,W], matte [B,1,H,W] and region [B,H,W] on the GPU."""
        ids = np.asarray(ids)
        rgb = torch.from_numpy(np.ascontiguousarray(self.targets[ids])).cuda().float() / 255
        matte = torch.from_numpy(np.ascontiguousarray(self.matte[ids])).cuda().float() / 255
        region = torch.from_numpy(np.ascontiguousarray(self.region[ids])).cuda()
        return rgb * matte, matte, region

    def camera(self, i):
        # A copy: a read-only memmap view would give torch an unwritable tensor.
        vertices = torch.from_numpy(np.array(self.vertices[i])).cuda()
        return vertices, torch.from_numpy(self.K[i]).cuda()


def parse(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", type=Path, required=True, help="Folder from build_dataset.py")
    parser.add_argument("--live", type=Path, required=True, help="StudioKopf directory")
    parser.add_argument("--checkpoints", type=Path, required=True, help="VGG16 and LPIPS files")
    parser.add_argument("--output", type=Path, required=True, help="New directory")
    parser.add_argument("--resume", type=Path, help="latest.pt of an earlier run")
    parser.add_argument("--steps", type=int, default=300, help="Total steps including resumed ones")
    parser.add_argument("--pairs", type=int, default=2, help="Frame pairs per step")
    parser.add_argument("--lr", type=float, default=1e-4)
    parser.add_argument("--drop", type=float, default=0.1, help="Previous-frame dropout")
    parser.add_argument("--noise", type=float, default=0.02, help="Previous-frame noise")
    parser.add_argument("--save-every", type=int, default=100)
    parser.add_argument("--log-every", type=int, default=10)
    parser.add_argument("--seed", type=int, default=0)
    return parser.parse_args(argv)


def save_checkpoint(path: Path, net, opt, step, args):
    temp = path.with_suffix(".tmp")
    settings = {k: str(v) for k, v in vars(args).items()}
    torch.save({"net": net.state_dict(), "opt": opt.state_dict(), "step": step, "args": settings}, temp)
    temp.replace(path)


def main(argv=None):
    args = parse(argv)
    if args.output.exists():
        raise SystemExit("--output must be a new directory")
    if not torch.cuda.is_available():
        raise SystemExit("CUDA required")
    args.output.mkdir(parents=True)
    data = Data(args.dataset / "learn")
    scaffold, detail_state, _, w_f = load_live(args.live)
    net = RenderNet(detail_state).cuda().train()
    opt = torch.optim.AdamW(net.parameters(), lr=args.lr, weight_decay=0.0)
    lpips = LPIPS(args.checkpoints).cuda().eval().requires_grad_(False)
    start = 0
    if args.resume:
        ckpt = torch.load(args.resume, map_location="cuda", weights_only=True)
        net.load_state_dict(ckpt["net"])
        opt.load_state_dict(ckpt["opt"])
        start = int(ckpt["step"])

    # Sample pairs with a proper previous frame, favouring open mouths and blinks.
    candidates = np.flatnonzero(data.prev >= 0)
    prob = np.maximum(data.weight[candidates], 1e-3)
    prob = prob / prob.sum()
    rng = np.random.default_rng(args.seed + start)
    B = args.pairs
    log = (args.output / "log.jsonl").open("x", encoding="utf-8")
    torch.cuda.reset_peak_memory_stats()
    t_last = time.perf_counter()
    for step in range(start + 1, args.steps + 1):
        b = rng.choice(candidates, size=B, p=prob)
        a = data.prev[b]
        p0 = data.prev[a]
        has0 = torch.tensor(p0 >= 0, dtype=torch.float32, device="cuda").view(B, 1, 1, 1)
        p0 = np.where(p0 >= 0, p0, a)

        with torch.no_grad():
            pm_p0, a_p0, _ = data.gt(p0)
            pm_a, matte_a, reg_a = data.gt(a)
            pm_b, matte_b, reg_b = data.gt(b)
            gbuf = []
            for i in np.concatenate((a, b)):
                rgb, alpha, feat = scaffold_frame(scaffold, *data.camera(i))
                gbuf.append(gbuffer(rgb, alpha, feat, w_f))
            G = torch.stack(gbuf)

            def teacher(pm, matte, valid):
                keep = (torch.rand(B, 1, 1, 1, device="cuda") > args.drop).float() * valid
                noisy = (pm + args.noise * torch.randn_like(pm)).clamp(0, 1)
                return prev_input(noisy, matte, keep)

            prev = torch.cat((teacher(pm_p0, a_p0, has0), teacher(pm_a, matte_a, torch.ones_like(has0))))

        with torch.autocast("cuda", dtype=torch.bfloat16):
            delta = net(G, prev)
        pm, alpha = compose(G[:, 0:3], G[:, 3:4], delta)
        gt_pm = torch.cat((pm_a, pm_b))
        gt_a = torch.cat((matte_a, matte_b))
        weight = region_weight(torch.cat((reg_a, reg_b)))[:, None]

        l_rgb = (weight * (pm - gt_pm).abs()).sum() / (weight.sum() * 3)
        l_alpha = (alpha - gt_a).abs().mean()
        l_lpips = lpips(pm, gt_pm)
        l_temp = ((pm[B:] - pm[:B]) - (gt_pm[B:] - gt_pm[:B])).abs().mean()
        loss = l_rgb + 0.5 * l_alpha + 0.5 * l_lpips + 0.5 * l_temp
        if not torch.isfinite(loss):
            raise FloatingPointError(f"Nonfinite loss at step {step}")

        opt.zero_grad(set_to_none=True)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(net.parameters(), 1.0)
        opt.step()

        if step % args.log_every == 0 or step == args.steps:
            now = time.perf_counter()
            row = {
                "step": step,
                "loss": float(loss),
                "rgb": float(l_rgb),
                "alpha": float(l_alpha),
                "lpips": float(l_lpips),
                "temporal": float(l_temp),
                "ms_per_step": round((now - t_last) * 1000 / args.log_every, 1),
                "peak_mib": round(torch.cuda.max_memory_allocated() / 2**20),
            }
            t_last = now
            log.write(json.dumps(row) + "\n")
            log.flush()
            print(json.dumps(row), flush=True)
        if step % args.save_every == 0 or step == args.steps:
            save_checkpoint(args.output / "latest.pt", net, opt, step, args)
    log.close()
    state = {k: v.detach().contiguous().cpu() for k, v in net.state_dict().items()}
    save_file(state, args.output / "model.safetensors", metadata={"step": str(args.steps)})
    return args.output


if __name__ == "__main__":
    main()
