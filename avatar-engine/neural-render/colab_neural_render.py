"""A100 launcher for the render net, in the style of colab_fit_gnm.py.

Upload once to Colab (or a mounted Drive folder):
  dataset/     folder written by build_dataset.py (learn/ and holdout/)
  live/        StudioKopf splats.safetensors and detail.safetensors
  checkpoints/ vgg16-397923af.pth and lpips-vgg-v0.1.pth
  engine/      avatar-engine/gnm-head, ehm-3dgs and neural-render (this file's folder)

Train (new output folder each time):
  python engine/neural-render/colab_neural_render.py --dataset dataset --live live \
      --checkpoints checkpoints --output runs/a100-01 --steps 60000 --pairs 8
Continue from the checkpoint of an earlier run (weights, optimizer and step):
  python engine/neural-render/colab_neural_render.py ... --output runs/a100-02 \
      --resume runs/a100-01/latest.pt --steps 120000
Add --evaluate to run the holdout comparison and the benchmark afterwards. The result
folder is zipped to <output>.zip, which Colab offers for download.
"""

import argparse
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "gnm-head"), str(HERE.parent / "ehm-3dgs")]


def main(argv=None):
    import torch

    import benchmark
    import evaluate
    import train

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", type=Path, required=True)
    parser.add_argument("--live", type=Path, required=True)
    parser.add_argument("--checkpoints", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True, help="New directory")
    parser.add_argument("--resume", type=Path)
    parser.add_argument("--steps", type=int, default=60000)
    parser.add_argument("--pairs", type=int, default=8)
    parser.add_argument("--save-every", type=int, default=1000)
    parser.add_argument("--evaluate", action="store_true")
    args = parser.parse_args(argv)
    if args.output.exists():
        parser.error("--output must be a new directory")
    if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported():
        parser.error("CUDA with bf16 required (A100 or newer)")
    print("GPU:", torch.cuda.get_device_name(0), flush=True)

    train_args = [
        "--dataset", str(args.dataset), "--live", str(args.live),
        "--checkpoints", str(args.checkpoints), "--output", str(args.output / "train"),
        "--steps", str(args.steps), "--pairs", str(args.pairs),
        "--save-every", str(args.save_every), "--log-every", "50",
    ]  # fmt: skip
    if args.resume:
        train_args += ["--resume", str(args.resume)]
    run = train.main(train_args)

    if args.evaluate:
        evaluate.main([
            "--dataset", str(args.dataset), "--live", str(args.live),
            "--checkpoints", str(args.checkpoints), "--net", str(run),
            "--output", str(args.output / "eval"),
        ])  # fmt: skip
        benchmark.main([
            "--dataset", str(args.dataset), "--live", str(args.live),
            "--net", str(run), "--output", str(args.output / "benchmark.json"),
        ])  # fmt: skip

    archive = shutil.make_archive(str(args.output), "zip", args.output)
    print("Archive:", archive, flush=True)
    try:
        from google.colab import files  # only available inside Colab

        files.download(archive)
    except ImportError:
        pass


if __name__ == "__main__":
    main()
