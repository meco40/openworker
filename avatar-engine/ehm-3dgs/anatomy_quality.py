"""One private training cache. Compare a single detail branch to the frozen teacher."""

import argparse
import subprocess
from pathlib import Path

import torch
from anatomy import AnatomyDetail
from anatomy_fit import BASE, cached_examples, guided_examples, optimize
from perceptual import training_lpips
from safetensors import safe_open
from safetensors.torch import save_file
from worker import digest


def pack(persona, checkpoint, output):
    if output.exists():
        raise FileExistsError(output)
    model = AnatomyDetail()
    examples = cached_examples(model, persona, checkpoint.parent)
    with safe_open(checkpoint, framework="pt") as src:
        meta = src.metadata()
        if meta["teacher"] != digest(BASE / "manifest.json") or meta["stage"] != "eyes":
            raise ValueError("Unmatched teacher checkpoint")
        keys = src.keys()
        model.load_state_dict({k: src.get_tensor(k) for k in keys})
    examples.update(
        {k: v for k, v in model.state_dict().items() if not k.startswith("projection.")}
    )
    save_file(
        examples,
        output,
        metadata={"teacher": meta["teacher"], "baseline": digest(checkpoint)},
    )
    print(len(examples["pose"]), "training frames", digest(output))


def split(bank, frames):
    # Both eyes from one frame stay together. The original teacher saw these frames.
    if frames < 50 or len(bank[0]) not in (frames, frames * 2):
        raise ValueError("Unexpected patch count")
    compare = torch.arange(len(bank[0]), device=bank[0].device) % frames % 10 == 0
    return tuple(x[~compare] for x in bank), tuple(x[compare] for x in bank)


@torch.no_grad()
def predict(branch, rgb, guides):
    return (rgb + branch(rgb, guides)).clamp(0, 1)


def tune(name, steps, expected, output):
    source = Path("quality.safetensors")
    if digest(source) != expected or "A100" not in torch.cuda.get_device_name():
        raise ValueError("Expected verified training cache and A100")
    model = AnatomyDetail(fuse_lips=True).cuda()
    with safe_open(source, framework="pt", device="cuda:0") as src:
        for part in ("calibration", "eyes", "mouth"):
            module = getattr(model, part)
            module.load_state_dict(
                {k: src.get_tensor(f"{part}.{k}") for k in module.state_dict()}
            )
        data = {
            k: src.get_tensor(k)
            for k in ("left", "right", "mouth", "pose", "projected", "target", "globes")
        }
    eyes, mouth = guided_examples(model, data)
    train, check = split(eyes if name == "eyes" else mouth, len(data["pose"]))
    del eyes, mouth, data
    branch = getattr(model, name).to(memory_format=torch.channels_last)
    pairs, guides = (x.float() for x in check)
    rgb, ref = pairs.chunk(2, 1)
    before = predict(branch, rgb, guides)
    lpips = training_lpips("cuda")
    output.mkdir()
    optimize(branch, train, name, steps, lpips, lr=0.00015)
    after = predict(branch, rgb, guides)
    save_file(
        {k: v.contiguous() for k, v in branch.state_dict().items()},
        output / f"{name}.safetensors",
        metadata={"source": expected, "branch": name, "steps": str(steps)},
    )
    area = guides[:, 3:4] if name == "mouth" else guides[:, 2:3]
    for label, image in (("baseline", before), ("candidate", after)):
        error = (image - ref).abs().mean(1, keepdim=True)
        mae = (error * area).sum() / area.sum().clamp_min(1)
        print(label, "regional MAE (0-255)", round(float(mae) * 255, 3))
    # Pick the same range of openings regardless of the candidate's score.
    order = area.sum((1, 2, 3)).argsort()
    ids = order[torch.linspace(0, len(order) - 1, 9, device=order.device).long()]
    rows = torch.cat((ref[ids], before[ids], after[ids]), 3)
    panel = rows.permute(0, 2, 3, 1).flatten(0, 1).mul(255).round().byte().cpu().numpy()
    size = f"{panel.shape[1]}x{panel.shape[0]}"
    command = [
        "ffmpeg",
        "-v",
        "error",
        "-n",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
    ]
    subprocess.run(
        command + [size, "-i", "-", "-frames:v", "1", str(output / f"{name}.png")],
        input=panel.tobytes(),
        check=True,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="action", required=True)
    local = modes.add_parser("pack")
    local.add_argument("checkpoint", type=Path)
    local.add_argument("output", type=Path)
    local.add_argument("--persona", required=True)
    cloud = modes.add_parser("tune")
    cloud.add_argument("branch", choices=("eyes", "mouth"))
    cloud.add_argument("sha256")
    cloud.add_argument("output", type=Path)
    cloud.add_argument("--steps", type=int, default=400)
    args = parser.parse_args()
    if args.action == "pack":
        pack(args.persona, args.checkpoint, args.output)
    elif 1 <= args.steps <= 100000:
        tune(args.branch, args.steps, args.sha256, args.output)
    else:
        parser.error("Expected 1..100000 updates")
