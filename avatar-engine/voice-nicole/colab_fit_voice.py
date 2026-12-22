"""Fit the Nicole voice on one A100 (Colab pattern of gnm-head/colab_fit_gnm.py).

    python colab_fit_voice.py --init <base model> --data <dataset folder> --output <folder>

--output may be new or an earlier run folder: a run with state/last.pt resumes after its last epoch.
Defaults for the A100 (40 or 80 GB): full fine-tuning, fp32 master weights, batch 2, no accumulation.
With ~15 training utterances this gives about 8 optimizer steps per epoch; larger batches would leave
only a handful of updates in total.
"""

import argparse
import sys
from pathlib import Path

import torch

import finetune


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--init", type=Path, required=True, help="Qwen3-TTS-12Hz-0.6B-Base folder")
    parser.add_argument("--data", type=Path, required=True, help="dataset folder with train_with_codes.jsonl")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--epochs", type=int, default=10)
    parser.add_argument("--lr", type=float, default=1e-5)
    args = parser.parse_args(argv)
    if not torch.cuda.is_available():
        parser.error("CUDA required")
    name = torch.cuda.get_device_name(0)
    if "A100" not in name:
        print(f"warning: GPU is {name}; the defaults target an A100", file=sys.stderr)
    finetune.main(
        [
            "--init", str(args.init),
            "--train_jsonl", str(args.data / "train_with_codes.jsonl"),
            "--output", str(args.output),
            "--epochs", str(args.epochs),
            "--lr", str(args.lr),
            "--batch_size", "2",
            "--grad_accum", "1",
            "--dtype", "fp32",
        ]
    )


if __name__ == "__main__":
    main()
