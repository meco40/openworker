"""Single-speaker SFT for the Qwen3-TTS Base models (voice "nicole").

Same objective and export format as upstream finetuning/sft_12hz.py (vendor/dataset.py is the
unchanged upstream dataset class). Deliberate differences:
- --dtype fp32 (default): fp32 master weights, bf16 autocast. Pure bf16 AdamW at lr 1e-5 rounds
  most updates away. --dtype bf16 matches the upstream loading; use it on small GPUs only.
- --freeze PREFIX: parameters without gradients (dry runs on 16 GB with a shared GPU only).
- --attn sdpa instead of flash_attention_2.
- Plain torch loop instead of accelerate. Each epoch writes checkpoint-epoch-N (custom_voice
  format, bf16) and output/state/last.pt; rerunning with the same --output resumes after the last epoch.
"""

import argparse
import json
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / "vendor"))

import torch  # noqa: E402
from dataset import TTSDataset  # noqa: E402  (upstream, unchanged)
from qwen_tts import Qwen3TTSModel  # noqa: E402
from safetensors.torch import save_file  # noqa: E402
from torch.utils.data import DataLoader  # noqa: E402
from transformers import AutoConfig  # noqa: E402

SPK_SLOT = 3000  # upstream: codec_embedding row that holds the speaker vector


def load_rows(path):
    rows = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
    for row in rows:
        for key in ("audio", "ref_audio"):
            if key in row:
                row[key] = str((path.parent / row[key]).resolve())
    return rows


def compute_loss(model, batch):
    # Body of upstream sft_12hz.py train loop.
    input_ids, codec_ids = batch["input_ids"], batch["codec_ids"]
    speaker_embedding = model.speaker_encoder(batch["ref_mels"].to(torch.float32)).detach()
    # text_embedding is 2048-wide for 0.6B; inference always passes it through text_projection
    # (-> 1024). Upstream sft_12hz.py skips this, which only matches when both widths are equal (1.7B).
    input_text_embedding = model.talker.text_projection(model.talker.model.text_embedding(input_ids[:, :, 0])) * batch["text_embedding_mask"]
    input_codec_embedding = model.talker.model.codec_embedding(input_ids[:, :, 1]) * batch["codec_embedding_mask"]
    input_codec_embedding[:, 6, :] = speaker_embedding
    input_embeddings = input_text_embedding + input_codec_embedding
    for i in range(1, 16):
        code_i = model.talker.code_predictor.get_input_embeddings()[i - 1](codec_ids[:, :, i])
        input_embeddings = input_embeddings + code_i * batch["codec_mask"].unsqueeze(-1)
    outputs = model.talker(
        inputs_embeds=input_embeddings[:, :-1, :],
        attention_mask=batch["attention_mask"][:, :-1],
        labels=batch["codec_0_labels"][:, 1:],
        output_hidden_states=True,
    )
    hidden = outputs.hidden_states[0][-1][batch["codec_mask"][:, :-1]]
    _, sub_talker_loss = model.talker.forward_sub_talker_finetune(codec_ids[batch["codec_mask"]], hidden)
    return outputs.loss + 0.3 * sub_talker_loss


def export(model, init, folder, speaker, speaker_vec):
    folder.mkdir(parents=True)
    for src in init.iterdir():
        if src.name in ("model.safetensors", "config.json"):
            continue
        if src.is_dir():
            shutil.copytree(src, folder / src.name)
        else:
            shutil.copy2(src, folder / src.name)
    config = json.loads((init / "config.json").read_text(encoding="utf-8"))
    config["tts_model_type"] = "custom_voice"
    talker = config.setdefault("talker_config", {})
    talker["spk_id"] = {speaker: SPK_SLOT}
    talker["spk_is_dialect"] = {speaker: False}
    (folder / "config.json").write_text(json.dumps(config, indent=2, ensure_ascii=False), encoding="utf-8")
    tensors = {
        k: v.detach().to("cpu", torch.bfloat16).contiguous()
        for k, v in model.state_dict().items()
        if not k.startswith("speaker_encoder")
    }
    tensors["talker.model.codec_embedding.weight"][SPK_SLOT] = speaker_vec.to(torch.bfloat16)
    save_file(tensors, folder / "model.safetensors")


def save_state(path, model, opt, epoch, step, dtype):
    path.parent.mkdir(parents=True, exist_ok=True)
    trainable = {n: p.detach().cpu() for n, p in model.named_parameters() if p.requires_grad}
    tmp = path.with_suffix(".tmp")
    torch.save({"trainable": trainable, "optimizer": opt.state_dict(), "epoch": epoch, "step": step, "dtype": str(dtype)}, tmp)
    tmp.replace(path)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--init", type=Path, required=True, help="base model folder (Qwen3-TTS-12Hz-0.6B-Base)")
    ap.add_argument("--train_jsonl", type=Path, required=True, help="train_with_codes.jsonl from prepare_data.py")
    ap.add_argument("--output", type=Path, required=True)
    ap.add_argument("--speaker_name", default="nicole")
    ap.add_argument("--epochs", type=int, default=8)
    ap.add_argument("--batch_size", type=int, default=2)
    ap.add_argument("--grad_accum", type=int, default=2)
    ap.add_argument("--lr", type=float, default=1e-5)
    ap.add_argument("--dtype", choices=["fp32", "bf16"], default="fp32")
    ap.add_argument("--attn", default="sdpa")
    ap.add_argument("--freeze", action="append", default=[], help="parameter name prefix, repeatable")
    ap.add_argument("--max_steps", type=int, default=0, help="optimizer steps, 0 = no limit (dry runs)")
    ap.add_argument("--seed", type=int, default=1234)
    args = ap.parse_args(argv)
    if not torch.cuda.is_available():
        ap.error("CUDA required")

    speaker = args.speaker_name.lower()  # faster-qwen3-tts looks speakers up in lowercase
    rows = load_rows(args.train_jsonl)
    if len({r["ref_audio"] for r in rows}) != 1:
        ap.error("all rows need the same ref_audio (upstream recommendation)")
    if any("audio_codes" not in r for r in rows):
        ap.error("audio_codes missing: run prepare_data.py without --no_codes")

    state_file = args.output / "state" / "last.pt"
    if args.output.exists() and any(args.output.iterdir()) and not state_file.exists():
        ap.error(f"{args.output} has no state/last.pt; choose a new folder")
    state = torch.load(state_file, map_location="cpu", weights_only=True) if state_file.exists() else None

    torch.manual_seed(args.seed)
    dtype = torch.float32 if args.dtype == "fp32" else torch.bfloat16
    qwen = Qwen3TTSModel.from_pretrained(str(args.init), dtype=dtype, attn_implementation=args.attn)
    model = qwen.model.cuda().train()
    for name, p in model.named_parameters():
        if name.startswith("speaker_encoder") or any(name.startswith(f) for f in args.freeze):
            p.requires_grad_(False)
    params = [p for p in model.parameters() if p.requires_grad]
    print(f"trainable {sum(p.numel() for p in params) / 1e6:.1f}M of {sum(p.numel() for p in model.parameters()) / 1e6:.1f}M", flush=True)

    config = AutoConfig.from_pretrained(str(args.init))
    dataset = TTSDataset(rows, qwen.processor, config)
    loader = DataLoader(dataset, batch_size=args.batch_size, shuffle=True, collate_fn=dataset.collate_fn)

    wav, sr = dataset._load_audio_to_np(rows[0]["ref_audio"])
    with torch.no_grad(), torch.autocast("cuda", dtype=torch.bfloat16):
        speaker_vec = model.extract_speaker_embedding(wav, sr).float().cpu()

    opt = torch.optim.AdamW(params, lr=args.lr, weight_decay=0.01)
    start_epoch, step = 0, 0
    if state is not None:
        if state["dtype"] != str(dtype):
            ap.error(f"state was written with {state['dtype']}, run with the same --dtype")
        named = dict(model.named_parameters())
        with torch.no_grad():
            for name, value in state["trainable"].items():
                named[name].copy_(value)
        opt.load_state_dict(state["optimizer"])
        start_epoch, step = state["epoch"] + 1, state["step"]
        print(f"resume after epoch {state['epoch']} at step {step}", flush=True)

    def update():
        nonlocal step
        torch.nn.utils.clip_grad_norm_(params, 1.0)
        opt.step()
        opt.zero_grad(set_to_none=True)
        step += 1

    done = False
    for epoch in range(start_epoch, args.epochs):
        micro = 0
        for batch in loader:
            batch = {k: (v.cuda() if torch.is_tensor(v) else v) for k, v in batch.items()}
            with torch.autocast("cuda", dtype=torch.bfloat16):
                loss = compute_loss(model, batch)
            (loss / args.grad_accum).backward()
            micro += 1
            if micro % args.grad_accum == 0:
                update()
                if step % 10 == 0:
                    print(f"epoch {epoch} step {step} loss {loss.item():.4f}", flush=True)
                if args.max_steps and step >= args.max_steps:
                    done = True
                    break
        if not done and micro % args.grad_accum:
            update()
        export(model, args.init, args.output / f"checkpoint-epoch-{epoch}", speaker, speaker_vec)
        save_state(state_file, model, opt, epoch, step, dtype)
        print(f"epoch {epoch} saved, steps {step}, peak GPU {torch.cuda.max_memory_allocated() / 2**30:.2f} GiB", flush=True)
        if done:
            break


if __name__ == "__main__":
    main()
