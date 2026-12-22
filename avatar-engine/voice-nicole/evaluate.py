"""Compare the Nicole fine-tune with the zero-shot clone of the base model.

Both systems speak the same fixed German sentences (none of them is in the training data):
- zeroshot: Qwen3-TTS-12Hz-0.6B-Base + dataset/ref.wav (what sarah.py does today)
- finetune: the custom_voice checkpoint, speaker --speaker
Metrics:
- similarity: cosine of the base model's speaker-encoder embeddings, generated vs. held-out real
  clips (mean over pairs). The ceiling is held-out vs. held-out.
- WER: faster-whisper transcript vs. the target sentence. Held-out real clips give the ASR floor.
--smoke loads only the fine-tune and synthesizes the first sentence (load check, no metrics).
"""

import argparse
import gc
import json
import re
from pathlib import Path

import librosa
import numpy as np
import soundfile as sf
import torch

SR = 24000
TEST_SENTENCES = [
    "Guten Morgen, ich hoffe, du hast gut geschlafen.",
    "Am Wochenende fahren wir an den See, wenn das Wetter mitspielt.",
    "Kannst du mir bitte kurz sagen, wo der Bahnhof ist?",
    "Das klingt nach einer richtig guten Idee.",
    "Ich erinnere mich noch genau an den Sommer am alten Apfelbaum.",
]


def words(text):
    return re.sub(r"[^\w\s]", " ", text.lower()).split()


def wer(ref, hyp):
    r, h = words(ref), words(hyp)
    prev = list(range(len(h) + 1))
    for i, rw in enumerate(r, 1):
        cur = [i]
        for j, hw in enumerate(h, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (rw != hw)))
        prev = cur
    return prev[-1] / max(len(r), 1)


def read_mono(path):
    audio, sr = sf.read(path, dtype="float32")
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    if sr != SR:
        audio = librosa.resample(audio, orig_sr=sr, target_sr=SR)
    return audio


def cosine(a, b):
    return float(np.dot(a, b) / (np.linalg.norm(a) * np.linalg.norm(b)))


def free_gpu():
    gc.collect()
    torch.cuda.empty_cache()


def synth(result):
    wavs, sr = result
    assert sr == SR, sr
    return np.asarray(wavs[0], dtype=np.float32)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--init", type=Path, required=True, help="base model folder")
    ap.add_argument("--ckpt", type=Path, required=True, help="fine-tuned checkpoint-epoch-N folder")
    ap.add_argument("--dataset", type=Path, required=True, help="dataset folder: ref.wav, ref.txt, heldout.jsonl")
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--speaker", default="nicole")
    ap.add_argument("--asr_model", default="large-v3")
    ap.add_argument("--asr_device", default="cpu", choices=["cpu", "cuda"], help="cpu avoids CUDA 12 libs in ctranslate2")
    ap.add_argument("--asr_compute", default="int8")
    ap.add_argument("--smoke", action="store_true")
    args = ap.parse_args(argv)
    if not torch.cuda.is_available():
        ap.error("CUDA required")
    args.out.mkdir(parents=True, exist_ok=True)

    from faster_qwen3_tts import FasterQwen3TTS

    if args.smoke:
        tts = FasterQwen3TTS.from_pretrained(str(args.ckpt), device="cuda", local_files_only=True)
        audio = synth(tts.generate_custom_voice(text=TEST_SENTENCES[0], speaker=args.speaker, language="German"))
        sf.write(args.out / "smoke.wav", audio, SR, subtype="PCM_16")
        print(f"smoke ok: {args.out / 'smoke.wav'} {len(audio) / SR:.2f}s", flush=True)
        return

    sentences = TEST_SENTENCES
    ref_text = (args.dataset / "ref.txt").read_text(encoding="utf-8").strip()
    held = [json.loads(line) for line in (args.dataset / "heldout.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
    held_paths = [args.dataset / r["audio"] for r in held]

    generated = {}
    tts = FasterQwen3TTS.from_pretrained(str(args.init), device="cuda", local_files_only=True)
    generated["zeroshot"] = [
        synth(tts.generate_voice_clone(text=t, language="German", ref_audio=str(args.dataset / "ref.wav"), ref_text=ref_text))
        for t in sentences
    ]
    del tts
    free_gpu()
    tts = FasterQwen3TTS.from_pretrained(str(args.ckpt), device="cuda", local_files_only=True)
    generated["finetune"] = [
        synth(tts.generate_custom_voice(text=t, speaker=args.speaker, language="German")) for t in sentences
    ]
    del tts
    free_gpu()
    for name, audios in generated.items():
        (args.out / name).mkdir(exist_ok=True)
        for i, a in enumerate(audios):
            sf.write(args.out / name / f"{i:02d}.wav", a, SR, subtype="PCM_16")

    from qwen_tts import Qwen3TTSModel

    speaker_model = Qwen3TTSModel.from_pretrained(str(args.init), device_map="cuda:0", dtype=torch.bfloat16, attn_implementation="sdpa").model

    def embed(audio):
        with torch.inference_mode():
            return speaker_model.extract_speaker_embedding(audio, SR).float().cpu().numpy()

    real_emb = [embed(read_mono(p)) for p in held_paths]
    gen_emb = {name: [embed(a) for a in audios] for name, audios in generated.items()}
    ceiling = [cosine(real_emb[i], real_emb[j]) for i in range(len(real_emb)) for j in range(len(real_emb)) if i != j]
    del speaker_model
    free_gpu()

    from faster_whisper import WhisperModel

    asr = WhisperModel(args.asr_model, device=args.asr_device, compute_type=args.asr_compute)

    def transcribe(audio_path):
        segments, _ = asr.transcribe(str(audio_path), language="de", beam_size=5)
        return " ".join(s.text.strip() for s in segments)

    report = {"ckpt": str(args.ckpt), "speaker": args.speaker, "asr_model": args.asr_model, "systems": {}}
    for name, audios in generated.items():
        items = []
        for i, text in enumerate(sentences):
            path = args.out / name / f"{i:02d}.wav"
            sims = [cosine(gen_emb[name][i], r) for r in real_emb]
            items.append({"text": text, "similarity": float(np.mean(sims)), "wer": wer(text, transcribe(path))})
        report["systems"][name] = {
            "similarity": float(np.mean([x["similarity"] for x in items])),
            "wer": float(np.mean([x["wer"] for x in items])),
            "items": items,
        }
    report["real_heldout"] = {
        "similarity_ceiling": float(np.mean(ceiling)),
        "wer_floor": float(np.mean([wer(r["text"], transcribe(p)) for r, p in zip(held, held_paths)])),
        "n": len(held),
    }
    (args.out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    for name, s in report["systems"].items():
        print(f"{name:9s} similarity {s['similarity']:.3f}  WER {s['wer']:.3f}", flush=True)
    print(f"real      similarity {report['real_heldout']['similarity_ceiling']:.3f}  WER {report['real_heldout']['wer_floor']:.3f}", flush=True)


if __name__ == "__main__":
    main()
