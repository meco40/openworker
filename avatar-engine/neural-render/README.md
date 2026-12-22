# Rendernetz, Phase 1: Machbarkeitsbeweis

Phase 1 aus [`docs/avatar/lernendes-avatar-system.md`](../../docs/avatar/lernendes-avatar-system.md) (Abschnitt 7). Das
Gerüst (StudioKopf-Splats auf den GNM-Dreiecken) rendert ein G-Buffer. Ein personen-
spezifisches Netz macht daraus ein Bild mit Alpha. Es erhält das vorherige Bild als
Eingabe und arbeitet deterministisch.

Entscheidungskriterium (Phase 1): besser als `StudioKopf` bei LPIPS für Mund, Augen und
Haar auf dem Prüfclip, ohne Flackern, höchstens 20 ms pro Bild auf der RTX 5060 Ti.

## Dateien

| Datei                    | Zweck                                                           |
| ------------------------ | --------------------------------------------------------------- |
| `neural_core.py`         | Gerüst laden und rendern, Crop, Netz, Regionen                  |
| `build_dataset.py`       | Datensatz aus dem entpackten Lernpaket und dem Prüfclip         |
| `train.py`               | Training mit Teacher-Forcing, Checkpoint und `--resume`         |
| `evaluate.py`            | Prüfclip gegen StudioKopf und Ground Truth, Nebeneinander-Video |
| `benchmark.py`           | Latenz fp16, bf16, fp32 und Gerüst-Render                       |
| `colab_neural_render.py` | A100-Starter nach dem Muster von `colab_fit_gnm.py`             |
| `run.ps1`                | Einstieg in `betaclaw-gnm:live`, nur Lese-Mounts für Eingaben   |
| `test_neural_render.py`  | Prüft, dass das Netz beim Start exakt dem Live-Netz entspricht  |

Wiederverwendet werden `blind_gate` (Splat-Lader, Renderer, Holdout-Pfad),
`teacher_detail.StyleUNet`/`render_detail`, `detail_score` (Sichtbarkeit von Augen
und Mund), `perceptual.LPIPS`, `teacher_data` (Manifest, Dekodierung, Sampling-Gewichte)
und `learning_pack` (Track-Prüfung).

## Entscheidungen

- **Live-Modell und Gerüst:** `.local/creator20/10/StudioKopf` (nur lesend). Der Prüf-
  clip `holdout` wird nie trainiert.
- **Basislinie `StudioKopf`:** exakt derselbe Pfad wie `blind_gate.py` (Splats und
  Detailnetz, Dreiecks-Track). Die kameragestützte Klasse `Studio` mit Schulter- und
  Haarhülle ist nicht Teil des Vergleichs (siehe offene Punkte).
- **Crop:** fest 640 × 480 Pixel, y 48–688, x 120–600. Er umfasst den projizierten GNM-
  Kopf (x 170–611, y 65–735 bei 0,1/99,9 %). Das Kinn wird am unteren Rand leicht
  abgeschnitten.
- **G-Buffer:** RGB (3), Alpha (1) und 16 kompakte Merkmale. Die kompakten Merkmale
  sind die erste Schicht des Live-Netzes angewendet auf die 32 Splat-Merkmale. Damit
  ist die Eingabe exakt die, die das Live-Netz bereits nutzt.
- **G-Buffer nicht gecacht:** Pro Bild wären das etwa 9 MB, bei 23 GB freiem Platz
  auf E: zu viel. Stattdessen rendert `train.py` und `evaluate.py` den Gerüst-G-Buffer
  live aus den StudioKopf-Splats. Der Datensatz enthält nur Zielbilder, Mattes,
  Regionskarten und Geometrie.
- **Netz:** `StyleUNet` des Live-Detailnetzes mit zwei Erweiterungen. Die Vorgänger-
  bild-Eingabe (premultiplizierte RGB, Alpha, Gültigkeits-Flag) und ein viertes
  Ausgabe-Kanal für Alpha-Korrekturen. Beide Erweiterungen starten bei null, daher ist
  Schritt 0 gleich dem Live-Netz (siehe Test).
- **Warm Start** vom Live-Detailnetz. Das ist ein Feintuning auf den Lernclips und kein
  Training von Grund auf. Ein Training von Grund auf ist nicht umgesetzt.
- **Verluste:** regionsgewichtetes L1 (Augen ×3, Mund ×4, obere Kopfzone ×2) auf
  premultiplizierter RGB, Alpha-L1, LPIPS (VGG16) und ein zeitlicher Term (Änderung
  zwischen zwei Bildern gegen die Änderung des echten Materials). Gewichte 1 / 0,5 /
  0,5 / 0,5.
- **Teacher-Forcing:** Das Vorgängerbild ist das echte Bild, mit Gauß-Rauschen
  (σ = 0,02) und 10 % Ausfall (Flag 0). Die Auswertung läuft autoregressiv auf dem
  eigenen Vorgängerbild.
- **Präzision:** bf16-Autocast (Training und Auswertung). Benchmark zusätzlich fp16.
- **Keine Fotos:** die sechs Einzelbilder haben andere Größen (z. B. 824 × 1024) und
  nur je einen Frame. Phase 1 nutzt `speech`, `turns` und `idle_expr` (1404 Bilder).
- **Haarmaske (Näherung):** obere Kopfzone innerhalb der GT-Matte, oberhalb der
  mittleren Augenlinie minus 20 Pixel. Die echte Haarmaske aus dem `hair`-Flag der
  Splats ist nicht gerendert.

## Befehle

Alle Befehle aus dem Projektstamm in PowerShell 7 (`pwsh`). Die Ausgaben liegen unter
`.local/neural-render/`. Datensatz, Pack und Läufe bleiben außerhalb von Git.

```powershell
$nr = "avatar-engine/neural-render/run.ps1"
pwsh -NoProfile -File $nr extract                 # Lernpaket entpacken (einmal)
pwsh -NoProfile -File $nr test                    # Unit-Test (CPU)
pwsh -NoProfile -File $nr build                   # Datensatz -> .local/neural-render/dataset
pwsh -NoProfile -File $nr smoke -Run smoke -Steps 300   # Training, Auswertung, Benchmark
pwsh -NoProfile -File $nr train -Run full-01 -Steps 20000 -Pairs 4
pwsh -NoProfile -File $nr eval  -Run full-01
pwsh -NoProfile -File $nr bench -Run full-01
```

Fortsetzen lokal: `pwsh ... train -Run full-02 -Resume full-01 -Steps 40000`.

### A100 (Colab)

Hochladen: `dataset/` (aus `build`), `live/` (StudioKopf: `splats.safetensors`,
`detail.safetensors`), `checkpoints/` (`vgg16-397923af.pth`, `lpips-vgg-v0.1.pth`) und
`engine/` (der Ordner `avatar-engine`).

```bash
python engine/neural-render/colab_neural_render.py \
  --dataset dataset --live live --checkpoints checkpoints \
  --output runs/a100-01 --steps 60000 --pairs 8 --evaluate
# Weitertrainieren aus dem Checkpoint:
python engine/neural-render/colab_neural_render.py \
  --dataset dataset --live live --checkpoints checkpoints \
  --output runs/a100-02 --resume runs/a100-01/train/latest.pt --steps 120000 --pairs 8 --evaluate
```

Der Ausgabeordner ist neu. `latest.pt` enthält Netz, Optimierer und Schrittzahl.
`model.safetensors` sind nur die Gewichte.

## Ergebnisse

Stand: Smoke-Test, 300 Schritte. Die Zahlen belegen die Pipeline, kein Qualitätsurteil.

**Datensatz** (`.local/neural-render/dataset/`, 3,0 GB, Build 161 s): 1404 Lernframes (speech 500, turns 432, idle_expr 472), 408 Holdout-Frames.

**Training** (300 Schritte, pairs 2, Start vom Live-Detailnetz). Mittel über 5 Protokollzeilen:

| Größe    | Schritte 10–50 | Schritte 260–300 |
| -------- | -------------- | ---------------- |
| loss     | 0,5011         | 0,4901           |
| rgb      | 0,0700         | 0,0668           |
| alpha    | 0,4433         | 0,4227           |
| lpips    | 0,4086         | 0,4134           |
| temporal | 0,0101         | 0,0104           |

Kaum Bewegung. Rund 274 ms pro Schritt, Spitze 3,9 GB.

**Benchmark** (RTX 5060 Ti, torch 2.7.1+cu128, 640×480, `runs/smoke/benchmark.json`): Netz fp16 2,79 ms (p95 3,77), bf16 2,66 ms, fp32 2,97 ms. Scaffold-G-Buffer 11,06 ms, Live-Vollbild 11,19 ms. Gesamt fp16 13,85 ms, Budget 20 ms eingehalten. Keine TensorRT- oder ONNX-Messung.

**Auswertung** (Holdout, 408 Frames, Schritt 300, `runs/smoke/eval/metrics.json`):

| Metrik         | Netz    | Live (Blind-Gate) |
| -------------- | ------- | ----------------- |
| LPIPS gesamt   | 0,4828  | 0,4835            |
| LPIPS Mund     | 0,2993  | 0,2985            |
| LPIPS Augen    | 0,1910  | 0,1961            |
| LPIPS Oberkopf | 0,4894  | 0,4885            |
| L1 Mund        | 0,0473  | 0,0456            |
| L1 Augen       | 0,0483  | 0,0436            |
| L1 Oberkopf    | 0,0673  | 0,0687            |
| Flimmern       | 0,01589 | 0,01604           |

Gate: Augen besser ja, Flimmern besser ja, Mund nein, Oberkopf nein. Die Unterschiede sind klein und zählen nicht als Signal. Nebenclip: `runs/smoke/eval/side_by_side.mp4` (GT | Live | Netz).

**Alignment-Diagnose** (einmalig, Skript außerhalb des Repos): Das Gesicht der Skaffold-Silhouette liegt an der GT, kein Versatz sichtbar. Der hohe Alpha-Fehler kommt daher, dass die Matte Haar und Schultern umfasst (Mittel 0,78–0,94), die Skaffold-Silhouette nur Gesicht und Hals (Mittel 0,35–0,45). IoU bei 0,5: 0,45–0,51.

## Offene Punkte

- **Haar ist im Renderpfad nicht darstellbar.** `compose()` begrenzt die Alpha-Korrektur auf ±0,25 und multipliziert die RGB-Korrektur mit dem Skaffold-Alpha. Ein Pixel ohne Skaffold-Alpha erhält damit höchstens Alpha 0,25 und Farbe 0. Der Alpha-L1 um 0,44 ist zu einem großen Teil diese Grenze. Das Kriterium "Oberkopf besser als Basislinie" ist so nicht erreichbar.
- Die Live-Studio nutzt zusätzlich eine Haar-/Torso-Gaussian-Hülle (`gnm-head/live_gnm.py`, Attribut `self.hair`). Der Blind-Gate-Pfad enthält sie nicht, die Basislinie also auch nicht. Geprüft ist nur die Stelle im Code, nicht der Lader.
- Entscheidung nötig, vor dem A100-Lauf: (a) Komposition um zusätzliche, mit Null initialisierte Residual-Kanäle erweitern, die nicht mit dem Skaffold-Alpha gegated werden. Der Warmstart bleibt exakt, weil die neuen Kanäle bei Schritt 0 null sind. Oder (b) Phase 1 auf Augen und Mund begrenzen. Empfehlung: (a).
- Der Vergleich nutzt den Splat- und Detailpfad aus `blind_gate`. Die kamera-
  gestützte `Studio`-Klasse (Schulter- und Haarhülle, MediaPipe) hat keine Track-
  Eingabe. Die StudioKopf-Basislinie ist deshalb nicht die Vorschau aus dem Live-Worker.
- Haarmaske grob (siehe oben). Die Fotos sind nicht im Datensatz.
- Keine Normalen- oder Tiefenkanäle im G-Buffer. Nur die 16 kompakten Merkmale.
- Kein Training von Grund auf. Das Netz startet vom Live-Detailnetz.
- Keine ONNX- oder TensorRT-Messung: im Image fehlen `onnx` und `tensorrt`.
- Die Auswertung misst nur den Prüfclip ohne Ton. Die Latenz im Live-Betrieb ist nicht
  gemessen.
