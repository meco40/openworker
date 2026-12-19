# GNM für Brustporträts

## Modellquellen und Grenzen

- [GNM Prediction](https://github.com/google/GNM/tree/b475959770e04718e20ac921ddc32a434e017ba5/gnm/prediction) verarbeitet eine Person. [GLR Large](https://huggingface.co/google/glr-v4) schätzt 729 Bildpunkte samt Unsicherheit, [GMR](https://huggingface.co/google/gmr-v4) die Startwerte für den [GNM-Kopf](https://huggingface.co/google/gnm-v4). Die Kamera wird aus der Bildgröße geschätzt. [Dockerfile](Dockerfile.gnm-tracker) und [Modellcache](model_cache.py) legen Quellen und SHA-256 fest.
- GNM modelliert Haut, Augen, Lider, Lippen, beide Zahnreihen und Zunge. Von 383 Ausdruckskoeffizienten betreffen 32 die Zunge. Verdeckte Partien bleiben Schätzungen. Die vier Gelenke steuern Hals, Kopf und beide Augen.
- `bridge` ersetzt den Kopf des [SMPL-X](https://smpl-x.is.tue.mpg.de/download.php)-Meshes aus dem [EHM-Tracking](../ehm-3dgs/README.md). Es übernimmt den bewegten Oberkörper bis zur Brust und verbindet ihn über 16 Halsreihen mit GNM. Die Zuordnung der Halsnaht stammt aus `front`. Es entsteht kein Ganzkörpermodell.
- **GNM liefert keine Haar- oder Kleidertexturen.** Die 3D-Gaussians folgen den Dreiecken. Die Haarhülle wird aus Fotos und [RVM](https://github.com/PeterL1n/RobustVideoMatting)-Masken geschätzt. Haar- und Kleidungsfarben lernt das Modell aus den Aufnahmen. Einzelhaare und Stoffbewegung werden nicht separat simuliert.

## Tracking mit PowerShell 7

Vom Projektstamm aus arbeiten. Die Beispielpfade anpassen und für jeden Lauf ein neues `Run` verwenden. Aus demselben EHM-Lauf ohne `-Draft` stammen die unveränderte JSON-Ausgabe von `check` (`Receipt`), der Ordner von `matte` (`Masks`) und der Export von `track -Quality` (`Tracks`). Für `bridge` müssen `smplx_faces.npy` und `SMPL-X__FLAME_vertex_ids.npy` unter `.local/creator20/ready/guava/assets/SMPLX` liegen.

`build` und `cache` benötigen für Downloads Netz. `cache` nutzt lokales Python und prüft die Dateien in `.local/creator20/gnm-models`. Die übrigen Aktionen laufen in Docker ohne Netzwerk mit schreibgeschützten Eingaben. `test`, `overfit` und `pack` brauchen zusätzlich `betaclaw-ehm:local`. Ohne `-Cpu` verwenden `predict`, `calibrate` und `fit` CUDA.

```powershell
$base = ".local/creator20"
$engine = "avatar-engine/gnm-head"
$gnm = "$engine/run.ps1"
$run = "$base/gnm-01"
$p = @{ Capture="$base/aufnahme-studio-v2"; Run=$run; Receipt="$base/check.json" }
$tracks = "$base/rig-01"
$masks = "$base/masks-01"
& $gnm build
& $gnm cache
& $gnm test
& $gnm predict @p -Cpu
& $gnm calibrate @p -Cpu
& $gnm fit @p -Cpu
& $gnm overlay @p
& $gnm bridge @p -Tracks $tracks
```

`calibrate` nutzt sechs Fotos und bis zu 31 gleichmäßig verteilte Bilder je Lernclip (`speech`, `turns`, `idle_expr`). `fit` hält die 253 Identitätswerte aus `fixed/identity.safetensors` fest und verarbeitet jeden Clip separat. Unter `learning/overlay` die Projektion mit dem Original vergleichen. Die JSON-Fehler messen nur die Abweichung zu GLR. Unter `learning/combined/<Rolle>` liegen `tracks_gnm.safetensors` und `quality.json`. Halsnaht und Doppelkonturen in den Overlays von `front` und `turns` prüfen.

## 3DGS und Lernpaket

`overfit` benötigt CUDA und passt die Gaussians in 1.000 Schritten nur an die sechs Fotos an. `pack` läuft ohne GPU. Beide akzeptieren weder `-Cpu` noch `-Roles`.

```powershell
& $gnm overfit @p -Masks $masks
& $gnm pack @p -Masks $masks
Expand-Archive "$run/learning/package/gnm-01.zip" "$run/data"
```

Das ZIP enthält sechs PNGs, drei stumme Lernclips, ihre Masken und kombinierten Tracks, den Startzustand aus `overfit/step_1000` und ein SHA-256-Manifest. Prüfclip, Prüfbewegung und Ton bleiben draußen. Das Paket enthält personenbezogene Bilder. `pack` lädt nichts hoch.

## Training mit colab_fit_gnm.py

Die Python-Beispiele setzen eine CUDA-Umgebung mit PyTorch, gsplat, FFmpeg, ffprobe und den Modulen aus `../ehm-3dgs` voraus. Für Stufe B und die Prüfung müssen [VGG16 und LPIPS](../ehm-3dgs/fetch-vision.ps1) lokal vorliegen. `--rvm` benötigt ONNX Runtime mit CUDA. Jeweils einen neuen Ausgabeordner angeben.

Die direkten Python-Aufrufe erben keine Docker-Isolation von `run.ps1`. Für das Training nur das entpackte Lernpaket als Aufnahmedaten bereitstellen. Der Lader prüft Rollen, Prüfsummen, Identität und Naht und lädt alle Lernbilder samt Masken und Geometrie in den GPU-Speicher.

```powershell
$env:EHM_CHECKPOINTS = "$base/ready/hub/checkpoints"
python "$engine/colab_fit_gnm.py" --data "$run/data" --output "$run/A" --stage A --preview
python "$engine/colab_fit_gnm.py" --data "$run/data" --output "$run/B" --stage B --resume "$run/A/splats.safetensors" --preview
```

A optimiert Lage, Form, Farbe und Deckkraft der Gaussians (12.000 Beispiele). B hält diese Parameter fest und trainiert die Splat-Merkmale und ein StyleUNet für RGB-Korrekturen (18.000 Beispiele). `--examples` ändert die Anzahl. `--resume` lädt nur Splat-Gewichte, keinen Optimierer und kein Detailnetz. Für B gehören `splats.safetensors` und `detail.safetensors` zusammen.

## Frontalversuch mit front_studio.py

`front_studio.py` nutzt die ersten 20 Sekunden von `speech` aus Studio v2. `--root` verweist auf das entpackte Lernpaket, `--mask` auf eine NPY-Datei mit den Vertex-Indizes aus `np.flatnonzero(model.vertex_group_mask("hockey_mask"))` von GNM v4.

Nur RGB-Bilder aus 0–12 s fließen in den Fit ein. Für 12–20 s übernimmt der Renderer weiterhin die Originalbewegung aus dem Track. Dieser Abschnitt prüft die Gesichtsdarstellung im selben Clip. Neue Blickwinkel und die Steuerung per Ton bleiben ungeprüft.

Der Lauf benötigt das CUDA-Setup des Teachers, OpenCV und FFmpeg. Er verwendet 5.000 Gesichtsbeispiele und 8.000 Detailbeispiele. Haare und Kleidung stammen aus Bild 0. Die Haarbewegung folgt der Kopfposition und klingt zu den Schultern hin ab. Jede Ausgabe braucht einen neuen Ordner.

```sh
python front_studio.py --root learn --mask hockey.npy --output frontal
python front_studio.py --root learn --mask hockey.npy --output frontal-close \
  --resume-face frontal/B/splats.safetensors --render-detail frontal/B/detail.safetensors \
  --lip-track lip-motion.npz
```

`--resume-face` allein setzt bei Stufe A an. Mit `--render-detail` lädt der Renderer beide Dateien desselben Detailstands. Die optionale Lippenkorrektur verengt nur zu weit geöffnete Lippen nahe dem Schluss. Sie braucht zusätzliche Bewegungsdaten aus der Originalaufnahme sowie dem ersten Render und ist daher ein separater Vergleich.

Für `lip-motion.npz` die oberen und unteren GNM-Vertex-Indizes (`upper_lip`, `lower_lip`, jeweils `np.flatnonzero`) als `ids` mit Form `[2,145]` in int64 speichern. `source` und `prior` enthalten die MediaPipe-Punkte 61, 291, 13 und 14 aus Original und erstem Render als float32 mit Form `[480,4,2]`. Alle Koordinaten sind x und y in unverkleinerten 720 × 1280 Pixeln bei 24 Bildern/s.

## Separater Prüfclip mit blind_gate.py

`holdout` immer allein mit derselben Identität und Halsnaht verarbeiten. Das Original muss 720 × 1280 Pixel, 24 Bilder/s und AAC-Ton haben. Standard sind 408 Bilder. Für andere Längen die exakte Anzahl mit `--expected-frames` angeben (384 bis 528).

```powershell
& $gnm predict @p -Roles holdout -Cpu
& $gnm fit @p -Roles holdout -Cpu
& $gnm overlay @p -Roles holdout
& $gnm bridge @p -Roles holdout -Tracks $tracks
python "$engine/blind_gate.py" --video "$($p.Capture)/holdout.mp4" `
  --tracks "$run/holdout/combined/holdout/tracks_gnm.safetensors" `
  --splats "$run/B/splats.safetensors" --detail "$run/B/detail.safetensors" `
  --checkpoints $env:EHM_CHECKPOINTS --rvm "$base/models/rvm_mobilenetv3_fp32.onnx" --output "$run/blind"
```

Alternativ zu `--rvm` eine bildgenaue Graustufenmaske mit `--mask` angeben. Für A nur dessen Splats ohne `--detail` verwenden. Der CUDA-Renderer übernimmt Bewegung und Kamera aus dem Prüftrack. Originalbild und Maske dienen dem Vergleich. `holdout.mkv` und die Vorschau `holdout.mp4` übernehmen den Originalton. `metrics.json` meldet SSIM und LPIPS je Auge und für den Mund sowie fehlende Messungen. Es gibt keine automatische Freigabe.

## Lokale Live-Vorschau mit GNM und 3DGS

Für das kalibrierte Studio-v2-Porträt vom Projektstamm in PowerShell ab 7.4 starten. Docker Desktop mit NVIDIA-GPU, die lokalen EHM-Images `betaclaw-ehm:local` und `betaclaw-ehm:tracker` sowie FFmpeg und FFplay für die Vorschau werden vorausgesetzt. Das Modell liegt standardmäßig unter `.local/creator20/10/StudioKopf`. Die Gewichte und die Aufnahmen bleiben lokal.

```powershell
$base = '.local/creator20'
$engine = 'avatar-engine/gnm-head'
$live = "$engine/live.ps1"
$src = "$base/aufnahme-studio-v2"
docker build --network none --pull=false -t betaclaw-gnm:live -f "$engine/Dockerfile.live" $engine
& $live -Dialog
& $live -Text 'Hallo. Schön, dich zu sehen.' -Turn
& $live -Audio 'E:/Aufnahmen/sprecher.wav' -Output "$base/10/sprache.mp4"
& $live -Microphone 'DirectShow-Gerätename'
& $live -Video "$src/turns.mp4" -Drive Avatar
& $live -Camera 'DirectShow-Gerätename' -Drive Avatar
& $live -Video "$src/turns.mp4" -Drive Studio -Output "$base/10/meine-drehung.mp4"
& $live -Track "$base/gnm-01/dental/learning/combined/turns/tracks_gnm.safetensors"
```

### Sprechen ohne Kamera

`-Dialog` hält den Avatar zwischen den Eingaben in Bewegung. Im Terminal einen Satz eingeben und mit Enter absenden. Eine Leerzeile beendet die Vorschau. `-Text` spricht einmal. Beide verwenden Microsoft Hedda Desktop für die Lautzeiten und den lokalen Sarah-Container für die Stimme. Falls er gestoppt ist, zuerst `./scripts/avatar/start-sarah.ps1 -Gpu` ausführen. Pro Eingabe gelten maximal 4.000 Zeichen und 120 Sekunden Ton.

`-Audio` übernimmt ausschließlich die erste Tonspur. `-Microphone` öffnet nur das ausdrücklich genannte Audiogerät und zeigt das Bild ohne Tonrückgabe. Nach „GNM ready“ sprechen. Bei längerer Überlastung verwirft der Renderer ältere Tonproben und zählt sie unter `dropped_samples`. Die Tonsteuerung nutzt die lokalen Wav2Vec2-Gewichte unter `09/models/wav2vec2-base-960h` und den Lautklassifikator `phonemes.safetensors` aus dem Modellordner.

Alle vier Modi verformen die GNM-Geometrie mit `voice.safetensors`. Ohne `-Turn` folgt der Kopf dem Sprachrhythmus. Mit `-Turn` fährt er die kalibrierte Links-rechts-Bewegung vorwärts und rückwärts ab. Nur `-Text` und `-Audio` erlauben einen Sprachexport mit Ton über `-Output`. Für den Dialog und das Mikrofon bleiben die Daten im laufenden Prozess.

### Steuerung mit Bild oder Track

- **Avatar** übergibt dem Renderer nur 478 Gesichtspunkte. In der Nähe der Kalibrierung steuern sie die dichten Bewegungsfelder der Kopfdrehung. Für andere Posen kombiniert der Renderer Drehung und Neigung mit einem separaten Ausdrucksmodell für Augen und Mund. Die Frisur und das Oberteil stammen aus der Kalibrierung. Ein Gesicht mittig vor der Kamera halten.
- **Studio** ist der Standard für dieselbe Person bei gleicher Aufnahmegeometrie und Beleuchtung. Graustufenbilder steuern auch optischen Fluss, Umriss, lokale Helligkeit und Details. Die Messwerte beschreiben hier eine kameragestützte Rekonstruktion.
- **Landmarks** verwendet zusätzlich 134 Konturwerte und bei der erweiterten Kalibrierung 32 Ärmelwerte. Für neue Bewegungen korrigiert `StudioKopf` die projizierte Hülle an Scheitel und Schultern. Ältere Kalibrierungen ohne `alignment.safetensors` halten bei unbekannter Pose die letzte unterstützte Stellung. **Yaw** steuert nur die horizontale Drehung. **Track** benötigt die kombinierte GNM- und SMPL-X-Geometrie der passenden Identität, Naht und Kamera. Die Ausgangsbewegung wird auf die kalibrierte Kurve projiziert. `outside_calibration` zählt Abweichungen.
- Bei diesen vier Modi läuft die Vorschau ohne Ton. Die Kamera verwirft bei Rückstau ältere vollständige Bilder, auch während des Ladens. `dropped` zählt diese Bilder, `recovered` im zweiten Versuch erkannte Profile, `bridged` kurzzeitig überbrückte Erkennungsausfälle und `missing` fehlende Gesichter. Das Tracking läuft mit MediaPipe auf der CPU, das Rendering mit CUDA. Die Zeitmessung auf stderr lässt die ersten zehn Bilder aus und erfasst höchstens 10.000 weitere. Sie enthält Ein- und Ausgabe im Container, keine Bildschirm- oder Sensorlatenz.
- `-Output` verlangt eine neue MP4-Datei in einem bestehenden Ordner. Videodateien für den Export müssen 720 × 1280 bei 24 Bildern/s haben. Die erste Tonspur wird, falls vorhanden und MP4-kompatibel, übernommen. Tracks liefern stumme Videos. Schreibbar sind der Zielordner und der lokale CUDA-Cache unter `10/.cuda-cache` (bis 700 MiB). Für private Daten einen eigenen Ausgabeordner verwenden.

### Kalibrierung und Prüfung

Die drei Trainingsschritte erstellen jeweils ein **neues** Verzeichnis. Die Eingaben schreibgeschützt in das lokale Live-Image mit GPU und ohne Netzwerk einbinden. `/code` entspricht `avatar-engine`, `PYTHONPATH=/code/gnm-head:/code/ehm-3dgs`. `/out` ist der beschreibbare Arbeitsordner. Die folgenden Pfade beziehen sich auf `.local/creator20`.

| Mount                        | Inhalt                                                                                                                                                                                                                                                                           |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/seed`                      | `10/model` aus `09/front/graphHair.zip` mit Splats, Detailnetz und `hockey.npy`                                                                                                                                                                                                  |
| `/clips`                     | `aufnahme-studio-v2` mit `speech.mp4`, `turns.mp4`, `idle_expr.mp4` sowie optional `front.png`, `left45.png`, `right45.png`, `portrait_34.png`, `smile_teeth.png` und `frown.png`                                                                                                |
| `/learning`                  | `gnm-01/dental/learning/combined` mit den zugehörigen Tracks pro Rolle                                                                                                                                                                                                           |
| `/hair.npy`, `/turns.mkv`    | `09/front/hair-rig.npy` und `09/masks/turns.mkv`                                                                                                                                                                                                                                 |
| `/face.task`, `/checkpoints` | `ready/tracker/pretrained/mediapipe/face_landmarker.task` und `ready/hub/checkpoints`                                                                                                                                                                                            |
| `/raft.pth`                  | `10/raft_large_C_T_SKHT_V2-ff5fadd5.pth` für [Torchvision RAFT](https://docs.pytorch.org/vision/stable/models/generated/torchvision.models.optical_flow.raft_large.html). Der SHA-256-Abgleich erfolgt vor dem Laden. Ohne `--raft` wird nur der lokale Flussschätzer verwendet. |

Argumente nach dem Image-Namen, einzeln ausführen. Für die letzte Zeile zuvor mit `-Drive Avatar -Model <Pfad zum neuen Modell>` aus `turns.mp4` nach `/out/avatar.mp4` exportieren.

```text
/code/gnm-head/fit_live.py /seed /clips /learning /hair.npy /turns.mkv /face.task /out/views
/code/gnm-head/fit_turn.py /out/views /clips/turns.mp4 /learning/turns/tracks_gnm.safetensors /hair.npy /out/turn --raft /raft.pth
/code/gnm-head/fit_actor.py /out/turn /clips /learning /hair.npy /out/avatar --raft /raft.pth
-m unittest discover -s /code/gnm-head -p test_*.py -q
/code/gnm-head/measure_live.py /clips/turns.mp4 /out/avatar.mp4 /learning/turns/tracks_gnm.safetensors /turns.mkv /out/avatar /checkpoints --turn-stride 2
```

Für die freie Steuerung lernt `fit_actor.py` aus 216 Bildern der Drehung, 288 Sprachbildern und 236 Mimikbildern. Die Mundnetze berücksichtigen zusätzlich die verfügbaren Porträts. `guide.safetensors` stabilisiert die Erkennung der Drehung gegen kleine Kameraänderungen. `alignment.safetensors` passt die Kopfposition und 32 Ausdruckskomponenten an die 478 Punkte an. Die GNM-Flächen von Ober- und Unterkiefer steuern das Zahnnetz `enamel.safetensors`. `smile.safetensors` enthält die beim Lächeln gemessenen Helligkeitsänderungen der Gesichtssplats. Beim Kamerastart lädt die Anwendung beide Renderpfade vor dem ersten Bild.

`measure_live.py` vergleicht synchronisierte RGB-Bilder über SSIM, zusätzlich Luminanz, Fehler je Region und optische Bewegung. LPIPS bewertet sichtbare Augen und Mund. Verdeckungen werden als fehlend ausgewiesen. Für Avatar, Landmarks und Track schließt `--turn-stride 2` auch die adaptiv gewählten Zwischenbilder aus. Für Studio die Option weglassen. Die Bewegungsmessung unter `all_transitions` umfasst alle Bildwechsel. Die angrenzenden Bilder derselben Aufnahme prüfen Interpolation. Für neue Bewegung `holdout.mp4` mit eigenem Track und eigener Maske getrennt auswerten. Es gibt keine automatische Qualitätsfreigabe und keine Integration in die Creator-Oberfläche.
