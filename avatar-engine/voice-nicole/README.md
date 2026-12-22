# Nicole: Fine-Tuning von Qwen3-TTS 0.6B Base

Synthetische Persona "Nicole" (KI-generierte Figur, privater Gebrauch). Ziel: das Basismodell auf die Stimme aus den Clips feinabstimmen und gegen den heutigen Zero-Shot-Klon (`scripts/avatar/sarah.py`) prüfen.

## Recherche

**Ja, es gibt einen offiziellen Fine-Tuning-Pfad**, aber nur für Einzelsprecher:

- Ordner: https://github.com/QwenLM/Qwen3-TTS/tree/main/finetuning (README, `prepare_data.py`, `dataset.py`, `sft_12hz.py`)
- Lizenz: Apache-2.0 (https://github.com/QwenLM/Qwen3-TTS/blob/main/LICENSE)
- Datenformat: JSONL mit `audio`, `text`, `ref_audio`; `prepare_data.py` ergänzt `audio_codes` (12-Hz-Tokenizer).
- Export: Ordner mit `config.json` (`tts_model_type: custom_voice`, `talker_config.spk_id: {name: 3000}`) und `model.safetensors` ohne `speaker_encoder`.
- Laufzeit: faster-qwen3-tts 0.5.4 lädt das Ergebnis über `generate_custom_voice(text, speaker, language)`. Die Speaker-Suche läuft kleingeschrieben über `spk_id` (`faster_qwen3_tts/model.py`, ab Zeile 1146 und 625). Der Smoke-Test unten bestätigt das lokal.

Probleme im Upstream-Skript, die hier umgangen sind:

1. `sft_12hz.py` lädt mit `flash_attention_2` fest. Hier: `sdpa`.
2. Das Text-Embedding ist für 0.6B 2048-breit, das Codec-Embedding 1024. Upstream übergibt das Text-Embedding ohne `text_projection`, dadurch bricht der Lauf für 0.6B ab (`The size of tensor a (2048) must match ...`). Die Inferenz im Upstream-Code (`faster_qwen3_tts`) nutzt immer `text_projection`. Die Pipeline macht es genauso.
3. `qwen-tts` 0.1.1 pinnt `transformers==4.57.3`. faster-qwen3-tts 0.5.4 verlangt `transformers>=5.15.1` und `qwen-tts-hf`. Training nutzt deshalb dieselbe `qwen-tts-hf`-Portierung wie die Laufzeit.
4. Upstream lädt in bf16 und optimiert in reinem bf16. Bei lr 1e-5 gehen damit viele Updates durch Rundung verloren (Begründung, nicht empirisch geprüft). Hier: fp32-Masterge­wichte, bf16-Autocast.
5. Upstream hat kein Resume.

`vendor/dataset.py` ist unverändert aus dem Upstream (Blob `f7c1cbe7a79537c8ec5a3a91bdc725d59e253543`), Lizenz in `vendor/LICENSE-Apache-2.0`.

## Dateien

| Datei                | Zweck                                                                                                                                               |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prepare_data.py`    | Schneidet Clips an Segmentgrenzen (3–12 s), filtert, normalisiert, schreibt Datensatz, Held-out und Audio-Codes                                     |
| `finetune.py`        | Training (Upstream-Objective), Export pro Epoche, Resume aus `state/last.pt`                                                                        |
| `colab_fit_voice.py` | A100-Launcher nach dem Muster von `gnm-head/colab_fit_gnm.py`                                                                                       |
| `evaluate.py`        | Zero-Shot (Base + ref) gegen Fine-Tune: Speaker-Similarity und WER; `--smoke` lädt nur den Fine-Tune und synthetisiert einen Satz                   |
| `test_pipeline.py`   | Assert-Tests der Hilfsfunktionen                                                                                                                    |
| `Dockerfile`         | Basis `pytorch/pytorch:2.13.0-cuda13.0-cudnn9-runtime` plus `faster-qwen3-tts==0.5.4`, `transformers==5.15.1`, `soundfile`, `faster-whisper==1.2.1` |
| `run.ps1`            | Lokale Läufe im Container (`build`, `test`, `prepare`, `dryrun`, `smoke`, `evaluate`)                                                               |
| `vendor/`            | Upstream-`dataset.py` und Apache-Lizenz                                                                                                             |

Daten und Läufe liegen unter `.local/voice-nicole/` (nicht in git): `raw/`, `out/` (Transkripte), `dataset/`, `runs/`, `eval/`.

## Datensatz (Stand 2026-12-21)

- Rohclips: 12 Dateien, 233 s insgesamt. Sprache laut Transkript: 40 Segmente, 158.9 s.
- Training: **15 Äußerungen, 107.1 s**. Verworfen: 5× Länge (Segment allein über 12 s oder unter 3 s ohne Nachbarn), 1× Duplikat (`erinnerung_red` mit identischem Text), 1× kein Text, 1× Sprechrate.
- Held-out: `holdout.wav`, **4 Äußerungen, 10.9 s** (der Clip hat nur 4 Segmente, nicht 5).
- Referenz: `.local/lam-test/sarah/nicole/ref.wav` (6.98 s), normalisiert, für alle Zeilen gleich.
- Normalisierung: RMS auf −20 dBFS, Peak ≤ −1 dBFS. Das ist ein RMS-Ersatz für LUFS (kein `pyloudnorm` im Image).

**Achtung:** 107 s Training sind sehr wenig. Mit Batch 2 ergeben sich etwa 8 Optimizer-Schritte pro Epoche. Ob ein Fine-Tune den Zero-Shot-Klon schlägt, entscheidet nur die Auswertung auf den Held-out-Clips. Nach dem Loss auswählen ist nicht sinnvoll.

## Lokal ausführen (RTX 5060 Ti, Budget ≤ 5 GB, GPU wird geteilt)

```powershell
# aus E:\web\clawtest
pwsh -NoProfile -File avatar-engine\voice-nicole\run.ps1 build
pwsh -NoProfile -File avatar-engine\voice-nicole\run.ps1 test
pwsh -NoProfile -File avatar-engine\voice-nicole\run.ps1 prepare
pwsh -NoProfile -File avatar-engine\voice-nicole\run.ps1 dryrun
pwsh -NoProfile -File avatar-engine\voice-nicole\run.ps1 smoke -Run dryrun -Ckpt checkpoint-epoch-0
pwsh -NoProfile -File avatar-engine\voice-nicole\run.ps1 evaluate -Run <lauf> -Ckpt checkpoint-epoch-N
```

`dryrun` ist kein Qualitätslauf: 3 Optimizer-Schritte, Batch 2, Talker-Backbone eingefroren (`--freeze talker.model.layers`, `--freeze talker.model.text_embedding`), bf16. Trainierbar: 154.2 M von 914.6 M Parametern.

Die Quellen sind per Mount in den Container eingebunden. Änderungen wirken ohne Image-Neubau. Das Image enthält dieselben Dateien als Snapshot (für Colab).

`evaluate` braucht zusätzlich das Whisper-Modell `large-v3`. Das wird beim ersten Lauf aus dem Netz nach `.local/voice-nicole/hf-cache` geladen (`HF_HOME`). ASR läuft standardmäßig auf der CPU (`--asr_device cpu`, int8). Die CUDA-Variante ist nicht geprüft.

## A100 (Colab)

Einmalig die Pakete aus dem `Dockerfile` installieren (`faster-qwen3-tts==0.5.4`, `transformers==5.15.1`, `soundfile`, `faster-whisper==1.2.1`). Auf Colab ohne `--break-system-packages`. Basismodell als Ordner bereitstellen (`Qwen/Qwen3-TTS-12Hz-0.6B-Base`, Revision `5d83992436eae1d760afd27aff78a71d676296fc`) und den Datensatz hochladen.

```bash
python colab_fit_voice.py --init /content/qwen3-tts-0.6b-base --data /content/dataset --output /content/runs/nicole-a100 --epochs 10 --lr 1e-5
python evaluate.py --init /content/qwen3-tts-0.6b-base --ckpt /content/runs/nicole-a100/checkpoint-epoch-9 --dataset /content/dataset --out /content/eval/nicole-a100 --asr_device cuda
```

Der Launcher nutzt Vollfinetuning, fp32-Masterge­wichte, Batch 2 ohne Akkumulation. Wiederholen mit demselben `--output` setzt nach der letzten Epoche fort. Ein neuer Ordner startet frisch.

## Einbindung in sarah.py (nicht angewendet)

In `scripts/avatar/sarah.py`, Funktion `load_nicole()`:

- `synthesize` ruft statt `generate_voice_clone(...)` auf: `model.generate_custom_voice(text=part, speaker="nicole", language="German")`. Rückgabe `(wavs, rate)` bleibt gleich, die Auswertung ebenfalls.
- Die Zeilen mit `reference`, `reference_text` und `/voice/ref.*` entfallen.

In `docker-compose.sarah-gpu.yml`: Mount `./.local/lam-test/sarah/qwen3-tts-0.6b-base:/qwen:ro` auf den Checkpoint-Ordner `./.local/voice-nicole/runs/<lauf>/checkpoint-epoch-N:/qwen:ro` umstellen. Den `/voice`-Mount kann man entfernen. Das Image bleibt unverändert, `faster-qwen3-tts==0.5.4` und `transformers==5.15.1` sind dort schon installiert.

## Ergebnisse Dry-Run

- `prepare`: 15 Äußerungen, Codes mit 16 Quantisierern, Held-out 4.
- `dryrun`: 3 Schritte, Epoche 0 gespeichert. Checkpoint `checkpoint-epoch-0` (BF16, 1.81 GB `model.safetensors`, kein `speaker_encoder`, `custom_voice`, `spk_id {'nicole': 3000}`). Peak GPU allokiert **4.42 GiB** (knapp am Limit, plus CUDA-Context, nicht separat gemessen). Vor dem Lauf waren 6.5 GB durch andere Prozesse belegt (`nvidia-smi`).
- `smoke`: Laden mit faster-qwen3-tts, CUDA-Graphen erfasst, ein Satz synthetisiert: 3.20 s, 24 kHz, mono, PCM16 unter `.local/voice-nicole/eval/dryrun/smoke.wav`. Die Qualität ist nicht bewertet (Dry-Run).

Nicht ausgeführt: `evaluate` ohne `--smoke` (Whisper-Download und Metriken). Die Funktion ist nur syntaktisch und per Import geprüft.

## Offene Punkte

1. Die Datenmenge (107 s) ist klein. Ob der Fine-Tune besser ist als der Zero-Shot-Klon, ist ungeklärt. Erst `evaluate` auf dem A100 klärt das.
2. Die Defaults (Batch 2, 10 Epochen, lr 1e-5) sind nicht empirisch abgestimmt. Wegen der wenigen Schritte wäre eine höhere lr oder mehr Epochen zu prüfen.
3. Die Entscheidung fp32 statt reines bf16 ist nicht gemessen.
4. Dedupe entfernt einen Take mit identischem Text. Ob das die bessere Aufnahme war, ist offen.
5. Held-out umfasst nur 4 Äußerungen. Die WER-Schätzung ist entsprechend grob.
6. Der pip-Hinweis im Image (`spin` verlangt `click<8.4`) ist für die Pipeline ohne Wirkung.
