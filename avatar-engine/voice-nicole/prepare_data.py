"""Nicole: raw clips -> Qwen3-TTS training data (upstream finetuning/README.md, steps 1 and 2).

1. Group faster-whisper segments into utterances of 3-12 s. Groups only start and end on
   segment boundaries; a gap longer than --max_gap seconds splits them. A single segment
   longer than --max_sec is dropped: there is no word timing to cut it without losing text alignment.
2. Filter: empty or hallucinated text, speaking rate outside 1-6 words/s, level below -45 dBFS.
3. Keep one utterance per identical transcript (the same sentence appears in two takes).
4. Normalize: RMS to --target_db, peak capped at --peak_limit (RMS proxy for loudness, no LUFS).
5. Held-out: every segment of --holdout (never in training).
6. Extract audio_codes with the 12 Hz tokenizer of the base model (same as upstream prepare_data.py).
"""

import argparse
import json
import re
from pathlib import Path

import librosa
import numpy as np
import soundfile as sf

SR = 24000
HALLUCINATIONS = ("untertitel", "amara", "copyright", "zdf", "musik", "♪", "www.", "thanks for watching")


def words(text):
    return re.sub(r"[^\w\s]", " ", text.lower()).split()


def load_clip(path):
    audio, sr = sf.read(path, dtype="float32")
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    if sr != SR:
        audio = librosa.resample(audio, orig_sr=sr, target_sr=SR)
    return audio


def rms_db(x):
    return 20 * np.log10(max(float(np.sqrt(np.mean(np.square(x)))), 1e-9))


def normalize(x, target_db, peak_limit):
    gain = 10 ** ((target_db - rms_db(x)) / 20)
    gain = min(gain, peak_limit / max(float(np.max(np.abs(x))), 1e-9))
    return (x * gain).astype(np.float32)


def group_segments(segments, max_sec, max_gap):
    groups, current = [], []
    for seg in sorted(segments, key=lambda s: s["start"]):
        if current and (seg["start"] - current[-1]["end"] > max_gap or seg["end"] - current[0]["start"] > max_sec):
            groups.append(current)
            current = []
        current.append(seg)
    if current:
        groups.append(current)
    return groups


def cut(audio, start, end, pad):
    return audio[int(max(0.0, start - pad) * SR) : int(min(len(audio) / SR, end + pad) * SR)]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--raw", type=Path, required=True, help="folder with <clip>.wav (24 kHz mono)")
    ap.add_argument("--transcripts", type=Path, required=True, help="transcripts.json: {clip: [{start,end,text}]}")
    ap.add_argument("--ref_wav", type=Path, required=True, help="one reference clip, used for every row")
    ap.add_argument("--ref_text", type=Path, required=True, help="transcript of --ref_wav")
    ap.add_argument("--holdout", default="holdout", help="clip name excluded from training")
    ap.add_argument("--out", type=Path, required=True, help="new dataset folder")
    ap.add_argument("--tokenizer", type=Path, required=True, help="speech_tokenizer folder of the base model")
    ap.add_argument("--device", default="cuda:0")
    ap.add_argument("--no_codes", action="store_true", help="skip audio_codes extraction")
    ap.add_argument("--min_sec", type=float, default=3.0)
    ap.add_argument("--max_sec", type=float, default=12.0)
    ap.add_argument("--max_gap", type=float, default=1.0)
    ap.add_argument("--pad", type=float, default=0.08)
    ap.add_argument("--target_db", type=float, default=-20.0)
    ap.add_argument("--peak_limit", type=float, default=0.89, help="about -1 dBFS")
    args = ap.parse_args()
    if args.out.exists():
        ap.error(f"{args.out} exists; remove it by hand to rebuild")

    (args.out / "wavs").mkdir(parents=True)
    transcripts = json.loads(args.transcripts.read_text(encoding="utf-8"))
    dropped, seen, train = {}, set(), []

    def drop(reason):
        dropped[reason] = dropped.get(reason, 0) + 1

    for clip, segments in transcripts.items():
        if clip == args.holdout:
            continue
        audio = load_clip(args.raw / f"{clip}.wav")
        for group in group_segments(segments, args.max_sec, args.max_gap):
            start, end = group[0]["start"], group[-1]["end"]
            dur = end - start
            text = " ".join(s["text"].strip() for s in group).strip()
            n = len(words(text))
            if not args.min_sec <= dur <= args.max_sec:
                drop("laenge")
                continue
            if n < 2 or any(h in text.lower() for h in HALLUCINATIONS):
                drop("kein_text")
                continue
            if not 1.0 <= n / dur <= 6.0:
                drop("sprechrate")
                continue
            chunk = cut(audio, start, end, args.pad)
            if rms_db(chunk) < -45:
                drop("stille")
                continue
            key = " ".join(words(text))
            if key in seen:
                drop("duplikat")
                continue
            seen.add(key)
            train.append({"clip": clip, "start": start, "end": end, "text": text, "audio": normalize(chunk, args.target_db, args.peak_limit)})

    held = []
    hold_audio = load_clip(args.raw / f"{args.holdout}.wav")
    for seg in sorted(transcripts[args.holdout], key=lambda s: s["start"]):
        if seg["end"] - seg["start"] < 1.0:
            drop("holdout_kurz")
            continue
        chunk = cut(hold_audio, seg["start"], seg["end"], args.pad)
        held.append({"clip": args.holdout, "start": seg["start"], "end": seg["end"], "text": seg["text"].strip(), "audio": normalize(chunk, args.target_db, args.peak_limit)})

    rows = []
    for i, u in enumerate(train):
        name = f"wavs/train_{i:03d}.wav"
        sf.write(args.out / name, u["audio"], SR, subtype="PCM_16")
        rows.append({"audio": name, "text": u["text"], "ref_audio": "ref.wav", "clip": u["clip"], "start": u["start"], "end": u["end"]})
    with (args.out / "train_raw.jsonl").open("w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")

    held_rows = []
    for i, u in enumerate(held):
        name = f"wavs/heldout_{i:02d}.wav"
        sf.write(args.out / name, u["audio"], SR, subtype="PCM_16")
        held_rows.append({"audio": name, "text": u["text"], "clip": u["clip"], "start": u["start"], "end": u["end"]})
    with (args.out / "heldout.jsonl").open("w", encoding="utf-8") as f:
        for r in held_rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")

    ref_text = args.ref_text.read_text(encoding="utf-8").strip()
    sf.write(args.out / "ref.wav", normalize(load_clip(args.ref_wav), args.target_db, args.peak_limit), SR, subtype="PCM_16")
    (args.out / "ref.txt").write_text(ref_text + "\n", encoding="utf-8")

    if not args.no_codes:
        from qwen_tts import Qwen3TTSTokenizer

        tokenizer = Qwen3TTSTokenizer.from_pretrained(str(args.tokenizer), device_map=args.device)
        codes = []
        for i in range(0, len(rows), 32):
            batch = rows[i : i + 32]
            enc = tokenizer.encode([str(args.out / r["audio"]) for r in batch])
            codes += [c.cpu().tolist() for c in enc.audio_codes]
        with (args.out / "train_with_codes.jsonl").open("w", encoding="utf-8") as f:
            for r, c in zip(rows, codes):
                f.write(json.dumps({**r, "audio_codes": c}, ensure_ascii=False) + "\n")

    manifest = {
        "train_utterances": len(rows),
        "train_seconds": round(sum(u["end"] - u["start"] for u in train), 1),
        "heldout_utterances": len(held_rows),
        "heldout_seconds": round(sum(u["end"] - u["start"] for u in held), 1),
        "dropped": dropped,
        "ref_wav": "ref.wav",
        "ref_text": ref_text,
        "settings": {k: v for k, v in vars(args).items() if not isinstance(v, Path)},
    }
    (args.out / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({k: manifest[k] for k in ("train_utterances", "train_seconds", "heldout_utterances", "heldout_seconds", "dropped")}, ensure_ascii=False))


if __name__ == "__main__":
    main()
