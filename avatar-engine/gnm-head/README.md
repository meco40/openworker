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

### Person wechseln

Ein bereits kalibriertes Studio-v2-Modell lässt sich beim Start über `live.ps1 -Model <Modellordner> -Text 'Hallo'` auswählen. Die Stimme ist davon unabhängig. Die [Creator-Profilwerkstatt](../../docs/CREATOR_TRAINING.md) kann ein einzelnes Porträt sofort wechseln. Ihr [Datensatzexport](../../docs/CREATOR_AVATAR_DATASET.md) startet kein GNM-Training.

Für eine neue Person müssen die Aufnahmen separat geprüft, getrackt, kalibriert und die 3DGS-Gewichte neu gelernt werden. `run.ps1` akzeptiert andere Aufnahmen. Das vorliegende Live-Modell setzt später das Studio-v2-Format voraus. Insbesondere verwendet `fit_actor.fit_voice` feste Bildnummern für Laute und Blinzeln. `fit_hair.hair_mask` setzt den Bildausschnitt, die Haarfarbe und die Kleidung der aktuellen Aufnahme voraus. Diese Zuordnungen müssen vor der Erstkalibrierung eines anderen Kopfes geprüft werden.

### Start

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

### Audio2Face-3D

Im lokalen Master übernimmt [NVIDIA Audio2Face-3D v3.0](https://huggingface.co/nvidia/Audio2Face-3D-v3.0) die Gesichtsbewegung für vorbereiteten Ton. Die Inferenz läuft mit ONNX Runtime CUDA im Live-Image. Für den Betrieb sind weder Autodesk Maya noch ein Netzwerkdienst erforderlich. Das [NVIDIA-SDK](https://github.com/NVIDIA/Audio2Face-3D-SDK/blob/1ca0f02535ed774f5dbcd724a31cd486368dc783/docs/README.md) beschreibt die zeitliche Verarbeitung. Die Konfiguration und die Punktnummern gelten nur für die geprüfte [Claire-Version](https://huggingface.co/nvidia/Audio2Face-3D-v3.0/tree/b74132732fd9a9d29b237bec193ded64c9745e91).

1. Aus dem Projektstamm in PowerShell mit `python -B avatar-engine/gnm-head/model_cache.py .local/creator20/gnm-models --audio2face` die beiden Dateien prüfen. Nur für die erstmalige Bereitstellung `--download` ergänzen. Der Prüfer gleicht Größe und SHA-256 ab. Das Live-Image muss `onnxruntime` mit `CUDAExecutionProvider` enthalten. Beim Start prüft und lädt der Worker das Netz aus einer temporären Kopie im Arbeitsspeicher. Dafür reserviert `studio_gpu.ps1` ein 2-GiB-`tmpfs` unter `/tmp`. Die Kopie wird nach dem Laden entfernt.
2. Die [Studio-Kalibrierung](#kalibrierung-und-prüfung) einschließlich Zunge und Kiefer zuerst abschließen. Für einen neuen Kopf `/model` auf dessen Ordner legen. Die beiden Dateien aus `gnm-models/audio2face-3d-v3.0` schreibgeschützt als `/a2f/network.onnx` und `/a2f/model_data_Claire.npz` einbinden. `Get-StudioGpu` erledigt dies bei der lokalen Vorschau automatisch.
3. Für die Bewegung die ersten 288 Bilder von `speech.mp4` verwenden. Im Live-Image die folgende Befehlszeile **als Argumente nach dem Image-Namen** ausführen. Die Quelldateien bleiben schreibgeschützt.

```text
/code/gnm-head/fit_performance.py /model /learning/speech/tracks_gnm.safetensors /clips/speech.mp4 /out/performance.safetensors
```

Die Datei enthält die registrierten Gesichtsformen der Person, die Kopf- und Oberkörperbewegung sowie bei vorhandenem NVIDIA-Netz 15 Messgrößen pro Bild. `binding` bindet die Kalibrierung an die Identität und den Kiefer. Für den Vergleich die neue Datei im Testcontainer zusätzlich auf `/model/performance.safetensors` einbinden und `09/models/wav2vec2-base-960h` als `/voice` bereitstellen. Aufruf nach dem Image-Namen mit `/code/gnm-head/audio_check.py`. Der Prüfer schreibt JSON auf die Konsole, ohne ein Gewicht zu ersetzen. Erst nach bestandener Prüfung den freigegebenen Stand im Modellordner als `performance.safetensors` hinterlegen und den lokalen Worker neu laden.

- `audio_check.py` vergleicht dieselbe menschliche Tonspur einmal mit der bisherigen Lauterkennung und einmal mit Audio2Face. Beide Varianten verwenden dieselben Studio-Bewegungen. Gemessen wird am vollständigen RGB-Ergebnis bei 720 × 1280. Für die Öffnung dienen sieben Paare der inneren Lippenkontur. Der Prüfer meldet mittleren und 95. Perzentilfehler in Pixeln, Korrelation und verfehlte Verschlüsse für `speech` ab Bild 288 sowie `holdout`. Gemeinsame fehlende Messungen werden ausgewiesen. Es gibt keine nachträgliche Zeitverschiebung. Ein anderer Kopf- oder Oberkörperpfad bricht den Vergleich ab. Die Prüfung umfasst die Bewegung und die Erkennung. Die separate Prüfung der Darstellung mit bekannter Pose und LPIPS bleibt in `pose_check.py`.
- Sarah und Hedda liefern 24-kHz-PCM und Lautzeiten. Das Netz verarbeitet je eine Sekunde mono mit 16 kHz und 0,5 Sekunden Schrittweite. Es übernimmt den rekurrenten Zustand innerhalb einer Antwort. Die mittleren 30 Posen je Fenster werden vom 60-Hz-Takt auf den 24-Hz-Takt der Tonspur übertragen. Aus dem NVIDIA-Netz kommen relative Bewegungen der Lippen, des Kiefers, der Brauen, der Lider, der Wangen, der Augen und der Zunge. Der Solver passt die gemeinsame GNM-Form an. Kiefer und Zunge nutzen die vorhandene anatomische Kalibrierung. Die Lautzeiten sichern M/B/P. Bei Lücken im Zeitraster wird die tatsächlich anliegende Sprachenergie berücksichtigt.
- Die Studioaufnahme liefert den zeitlich angepassten Kopf- und Oberkörperpfad einschließlich natürlicher Blinzler. `-Turn` folgt dem registrierten Links-rechts-Abschnitt. Die Sprachbewegung ersetzt dabei nur die Gesichtsform. Die drei Zustände für Ruhe, Denken und Zuhören verwenden unterschiedliche Abschnitte der Aufnahme. Alle drei Bewegungen kehren nach der Glättung zur gleichen Gesichtsform und Körperhaltung zurück. Die Bedienung in [Master](../../docs/MASTER_PAGE_GUIDE.md#lokale-entwickler-demos) gibt zusätzlich ein begrenztes Signal für Freude vor. Es findet keine automatische Erkennung aller Emotionen statt.
- Im Master dreht der Worker den Kopf über `turn_control.py` auf denselben Abschnitt. `-Turn` bleibt der feste Vorwärts-und-zurück-Durchlauf zur Prüfung. Die Gradabbildung nutzt die Kalibrierung: links etwa −29 °, rechts etwa +63 °. Null ist der mittlere Abtastwert zwischen den beiden Extremen, nicht das erste Bild; beide Seiten bilden eine zusammenhängende Kette durch diesen Punkt, damit kleine Winkel um Null nicht auf eine stark gedrehte Ansicht springen. Die Begrenzung liegt bei 0,9 der Reichweite und höchstens ±45 °. Die Drehung bestimmt den starren Kopf, Ausdruck und Kiefer bleiben bei der Audio2Face-Bahn.
- Erweiterte Reichweite (`Speaker(extend=True)`, `reach(..., extend=True)`, nur mit Haarschicht): Über den letzten kalibrierten Randwert hinaus dreht der starre Kopf bis höchstens 16,5 ° weiter, insgesamt höchstens ±45 °. Der Wert 16,5 ° gilt für jedes Modell, weil die Obergrenze von 45 ° greift; für `StudioKopf45-candidate` reichen 16,3 ° bis 45 °. Jenseits des letzten echten Ankers folgt der Abbildungsindex der Kurve sanft (C1 über höchstens 2 Indexschritte) statt hart zu begrenzen. Das Gewicht je Gitterzelle (`_turn_weight`, `_keep`) hält Hintergrundfarbe auf der kalibrierten Pose und blendet sie mit der Erweiterung aus; ohne dieses Gewicht wandert die Wand mit dem Kopf und liegt als grauer Schleier über der Schläfe. Bekannte Restkontur: Ab etwa −35 ° zeigen sich feine gestrichelte Linien an der Wand neben dem Kopf, die sich mit dem Winkel nicht verstärken. Ohne Haarschicht bleibt es bei der Begrenzung auf den kalibrierten Bereich. Der Worker nutzt die erweiterte Reichweite erst, wenn `studio_preview.py` sie übergibt.
- Ohne `audio2face` in der Bewegungsdatei oder ohne bereitgestelltes Netzwerk bleibt die bisherige Lautsteuerung aktiv. Beschädigte Modellgewichte brechen den Start ab. Das Live-Mikrofon verwendet weiterhin die kurze Wav2Vec2-Auswertung. Bei Text und Audiodateien stehen zukünftige Tonproben schon zur Verfügung. Die Webvorschau startet nach Empfang der Sprachdaten und baut einen kleinen Wiedergabepuffer auf.

### Sprechen ohne Kamera

`-Dialog` hält den Avatar zwischen den Eingaben in Bewegung. Im Terminal einen Satz eingeben und mit Enter absenden. Eine Leerzeile beendet die Vorschau. `-Text` spricht einmal. Beide verwenden Microsoft Hedda Desktop für die Lautzeiten und den lokalen Sarah-Container für die Stimme. Falls er gestoppt ist, zuerst `./scripts/avatar/start-sarah.ps1 -Gpu` ausführen. Pro Eingabe gelten maximal 4.000 Zeichen und 120 Sekunden Ton.

`-Audio` übernimmt ausschließlich die erste Tonspur. Mit kalibriertem Audio2Face benötigt diese Eingabe weder einen zweiten Sprachencoder noch Lautzeiten. `-Microphone` öffnet nur das ausdrücklich genannte Audiogerät und zeigt das Bild ohne Tonrückgabe. Nach „GNM ready“ sprechen. Bei längerer Überlastung verwirft der Renderer ältere Tonproben und zählt sie unter `dropped_samples`. Der Mikrofonbetrieb und die bisherige Lauterkennung für Audiodateien nutzen die lokalen Wav2Vec2-Gewichte unter `09/models/wav2vec2-base-960h` und den Lautklassifikator `phonemes.safetensors` aus dem Modellordner.

Alle vier Modi verformen die GNM-Geometrie mit `voice.safetensors`. Ohne `-Turn` folgt der Kopf dem Sprachrhythmus. Mit `-Turn` fährt er die kalibrierte Links-rechts-Bewegung vorwärts und rückwärts ab. Nur `-Text` und `-Audio` erlauben einen Sprachexport mit Ton über `-Output`. Für den Dialog und das Mikrofon bleiben die Daten im laufenden Prozess.

Bei der Wav2Vec2-Auswertung berücksichtigt der Klassifikator leise Konsonanten im Umfeld eines lauten Sprachabschnitts. Für durchgehend leise Abschnitte gilt die bisherige Rauschschwelle. Die Mikrofonvorschau puffert zu frühe Bilder um höchstens ein Tonpaket (20 ms), damit bei 24 Bildern/s weniger lange Bildwechsel entstehen.

Mit `-Turn` liest der Sprachmodus die Drehkalibrierung parallel zum Start des Renderers ein. Er lädt die Speicherseiten für Farbe und Licht vor der Übertragung zur GPU vor. Dadurch entfällt beim Studiomodell eine zusätzliche Kopie von 606 MiB im Arbeitsspeicher.

Beim frontalen Sprechen übernimmt die bewegte Gesichtsoberfläche frühzeitig die Darstellung der Lider und Lippen. So scheint das offene Auge beim Blinzeln weniger durch. Die Helligkeitskorrektur für die RGB-YUV-Umwandlung ist nur beim Kodieren aktiv. Die Mikrofonvorschau erhält direkt die RGB-Werte.

Der Scheitel folgt im frontalen Sprachmodus der Kopfbewegung bis zum oberen Bildrand. Nur am unteren Bildrand wird die vertikale Bewegung gedämpft. Die aufgezeichnete Links-rechts-Drehung behält ihre eigenen Anker und ihre Randbehandlung.

Mit der Haarkalibrierung trennt der Renderer zuerst anhand von Farbe und Tiefe den grauen Studiohintergrund vom dunklen Haar. Er hält die Wand ortsfest und begrenzt am Oberkopf die Tiefe der Haarpunkte anhand der benachbarten Kopfoberfläche. Die Punkte bleiben auf ihren Kamerastrahlen. An den Schläfen gleicht der Renderer starke Sprünge der inversen Tiefe aus. Die Haarwurzeln folgen der lokalen Schädelbewegung. Am oberen Bildrand wird deren Verlauf für die Mittelung fortgesetzt, damit sich der Scheitel bei einer Neigung nicht verzieht.

Drei optionale Dateien im Modellordner ergänzen das Studio-v2-Porträt. Fehlt eine Datei, bleibt der bisherige Pfad für diesen Teil aktiv.

- `turn_hair.safetensors` trennt die Gaussians der Haare von der Hülle. Aus benachbarten Ansichten schätzt die Kalibrierung die Tiefe entlang der Kamerastrahlen und ergänzt Helligkeitsdetails. Die Ausrichtung folgt den sichtbaren Strähnen. Beide Teile teilen sich einen tiefensortierten Renderdurchlauf. Die Haare folgen der Kopfbewegung und bleiben von der Kieferbewegung getrennt. Bei der Drehung stammt der Nachlauf aus der Aufnahme. Beim frontalen Sprechen folgen die Spitzen gedämpft. Die Maske ist auf dunkles Haar, schwarzes Oberteil und den Studiohintergrund dieser Aufnahme abgestimmt. Freie Kamerawinkel außerhalb der Drehung verwenden weiter die eigene Neigungs- und Drehkalibrierung. Die Rückseite der Frisur ist unbekannt.
- `oral.safetensors` korrigiert die Munddarstellung. Bei 23 Eingangskanälen werden Zunge und Zähne gemeinsam tiefensortiert. Die Beleuchtung verwendet die sichtbare Oberfläche zwischen den Lippen. Ältere Dateien mit 16 Kanälen bleiben kompatibel. Neue Kalibrierungen enthalten zusätzlich `surface.*`. Nach dem Mundtraining bleiben Gewichte für Zähne und Zunge fest. Ein zweites kleines Netz verwendet die ursprüngliche Farbe der Gaussians, Oberflächenkoordinaten und Normalen, um Haut und Lippen zu verfeinern. Die Korrektur spart die komplette projizierte Mundöffnung einschließlich weicher Konturränder aus.
- `tongue.safetensors` bewegt bei Sprache die 933 Zungenpunkte und den Unterkiefer. GNM v4 liefert die drei Bewegungsrichtungen für Vorschub, Anheben und Krümmung. Die Drehung verankert den Mundinnenraum am Oberkiefer. Bei Text unterscheiden die Lautzeiten D/T/N, R, L und K/G. Die bisherige Lauterkennung verwendet dafür dieselben neun Zeitfenster der vorhandenen Wav2Vec2-Auswertung. Verdeckte Zungenstellungen bleiben Schätzungen.

In der Dreiviertelansicht dämpft die bisherige Lautsteuerung große Kieferbewegungen. Im Profil kann der verdeckte Mundwinkel in die sichtbare Mundöffnung ragen. Dann verwendet der Renderer bei geöffnetem Mund schrittweise die äußere Begrenzung der projizierten Konturen. Das verhindert einen Streifen über den Zähnen. Diese geometrische Korrektur gilt auch ohne `oral.safetensors`. Bei der Wiedergabe einer vorgegebenen Pose deaktiviert `pose_check.py --baseline` die Haar- und Mundkorrektur. Die Sprachbewegung der Zunge wird separat mit Text und Ton geprüft.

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

`measure_live.py` vergleicht synchronisierte RGB-Bilder über SSIM, zusätzlich Luminanz, Fehler je Region und optische Bewegung. LPIPS bewertet sichtbare Augen und Mund. Verdeckungen werden als fehlend ausgewiesen. Für Avatar, Landmarks und Track schließt `--turn-stride 2` auch die adaptiv gewählten Zwischenbilder aus. Für Studio die Option weglassen. Die Bewegungsmessung unter `all_transitions` umfasst alle Bildwechsel. Die angrenzenden Bilder derselben Aufnahme prüfen Interpolation. Für neue Bewegung `holdout.mp4` mit eigenem Track und eigener Maske getrennt auswerten. Dieser Messlauf selbst ändert keine Gewichte. Die automatische Auswahl läuft separat über PowerShell.

### Haare, Mund und Zunge getrennt kalibrieren

Im selben Live-Image `/model` als schreibgeschützten Ordner des fertigen Avatars einbinden. Jeder Aufruf benötigt eine neue Zieldatei. Für das Haar werden ausschließlich die Anker der vorhandenen Drehung verwendet. Für den Mund dienen die ersten 288 Bilder von `speech`, jedes zweite Bild von `idle_expr` und jedes achte Bild von `turns` als Lernmaterial.

Für die Zunge `gnm-models/gnm-v4/v4_0` als `/gnm`, `09/models/wav2vec2-base-960h` als `/voice` und `10/proof/corpus447` als `/corpus` einbinden. Die Dateien `00` bis `37` enthalten jeweils das Hedda-Paket `.ref` und das zugehörige Sarah-Paket `.bin` mit Lautzeiten. Die Nummern `38` bis `43` bleiben zur Kontrolle frei. Zusätzlich prüft der Trainer die GNM-Gruppen des Oberkiefers, des Unterkiefers und der Zunge.

```text
/code/gnm-head/fit_hair.py /model /clips/turns.mp4 /learning/turns/tracks_gnm.safetensors /out/turn_hair.safetensors
/code/gnm-head/fit_oral.py /model /clips /learning /checkpoints /out/oral.safetensors
/code/gnm-head/fit_tongue.py /model /gnm/gnm_head.npz /voice /corpus /out/tongue.safetensors
```

Die erzeugten Dateien neben `turn.safetensors` und `enamel.safetensors` im zugehörigen lokalen Modellordner ablegen. Sie sind an die GNM-Anker beziehungsweise die Ausdruckskalibrierung gebunden. Aufnahmen und Modellgewichte bleiben außerhalb von Git.

`fit_oral.py` verwendet dieselben 578 Lernbilder für beide Stufen. Die erste Stufe trainiert den Mund in 6.100 Schritten, die zweite die sichtbare Oberfläche in 3.300 Schritten. Der Live-Renderer lädt beide Stufen aus einer Datei. Er benötigt weder die Lernaufnahmen noch CoTracker, SAM 3, Depth Anything oder Qwen3-VL. Bei einem Vergleich alter und neuer Mundgewichte in zwei Modellordnern jeweils ohne `--baseline` messen, damit der Haarstand identisch bleibt.

### StudioKopf automatisch nachtrainieren

Für den bereits kalibrierten Kopf startet ein Befehl aus dem Repository einen Durchlauf auf der lokalen GPU. Das Live-Image und alle Eingaben müssen lokal vorhanden sein. Die Ersteinrichtung aus den Studioaufnahmen bleibt ein eigener Schritt.

`improve.ps1 -Model` wählt den Gewichtssatz. Die Datenpfade für Aufnahmen und Bewegungsdaten bleiben auf `aufnahme-studio-v2` und `gnm-01/dental` bezogen. Auch beim Nachtrainieren der Lauterkennung werden die Identitätskennung der GNM-Spuren und die Prüfsummen von Sprachvideo und Prüfclip vor dem Lernen verglichen. Ein abweichender Datensatz bricht diesen Lauf ab.

```powershell
pwsh -NoProfile -File avatar-engine/gnm-head/improve.ps1
```

Mit `-Target Oral`, `-Target Hair` oder `-Target Tongue` läuft nur ein Teil. Der Standard `All` arbeitet nacheinander. `-Model` wählt den Modellordner und `-Corpus` für die Zunge den Satzkorpus (Standard `10/proof/corpus447`). Mit `-MaxRounds 3` erhält jede Komponente bis zu drei Durchläufe. Nach einem abgelehnten Kandidaten endet die Reihe für diese Komponente sofort. Der Standard ist ein Durchlauf. Ab der zweiten Runde muss der Kandidat den Vergleich mit dem aktiven Modell und zusätzlich mit dem Ausgangsstand dieser Reihe bestehen. So summieren sich die Messtoleranzen nicht. Kamera und Creator können ausgeschaltet bleiben. Der Container hat keinen Netzwerkzugang. Das Skript richtet keinen Hintergrunddienst ein.

- **Oral** trainiert die vorhandenen `surface.*`-Gewichte in 1.200 Schritten mit der vollständigen Mundregion und der Live-Beleuchtung. Der Kandidat enthält ein Viertel der Gewichtsänderung, um abrupte Wechsel der Konturen zu begrenzen. Der Mundinnenraum bleibt unverändert. Entscheidend ist LPIPS vor dem Einblenden für 212 Sprachbilder, 236 Mimikbilder und 408 Bilder des Prüfclips. Der mittlere Fehler im fertigen Mundfenster darf je Clip ebenfalls nicht steigen.
- **Hair** projiziert die verbleibenden Helligkeitsfehler der 255 Kalibrieransichten auf die zugehörigen Haarsplats zurück. Der erste Anker für die Frontalansicht, der Gesichtsbereich, die Maske und die Tiefe bleiben fest. Maßgeblich ist der LPIPS-Wert der Haare in 70 Zwischenbildern der Links-rechts-Drehung. 147 Kalibrierbilder werden separat geprüft. `hair_temporal_mae` misst über 216 Bildwechsel, um wie viele RGB-Stufen die Änderung im Haarbereich von der tatsächlichen Änderung im Original abweicht.
- **Tongue** trainiert die Lauterkennung in sechs Epochen mit festen Startwerten und mittelt die Gewichte. Die GNM-Geometrie bleibt fest. Der Trainer berücksichtigt dieselbe Mischung von Lippen und Zungenkontakten, Pausenerkennung und Lippenschluss wie die Live-Ausgabe. Für die beobachtete Lippenöffnung dienen nur die ersten 285 Bilder des 288 Bilder langen Lernabschnitts aus `speech`. Die übrigen drei schützen die Grenze zum Prüfabschnitt vor dem Audiovorlauf. Neben den 38 Satzpaaren aus `10/proof/corpus447` können in dessen Unterordner `extra` weitere Paare liegen. Sie sind fortlaufend ab `00` ohne Lücken nummeriert; die Anzahl ist nicht festgelegt. Die Originalkopie enthält 32 Paare (`00` bis `31`). Die Tonspuren der Lern- und Prüfgruppen müssen getrennt sein.

Der Kontaktfehler misst, wie oft der dominante Laut bei deutlichem Zungenkontakt von der Referenz abweicht. Pro Stimme dienen die sechs zurückgehaltenen Pakete und die 16 Pakete aus `10/proof/blind467` als Referenz. Lippenöffnung und verpasste Verschlüsse werden gesondert geprüft. `tongue_mm` und `mandible_mm` vergleichen jeweils die GNM-Punktpositionen aus Ton und Lautzeiten. Das sind geschätzte Bewegungen. Für `speech` und `holdout` vergleicht der Prüfer die geschätzte Öffnung mit sichtbaren Lippenpunkten. Diese Prüfung bezieht sich auf den Wav2Vec2-Pfad. Für die Studio-Bewegung mit Audio2Face gilt der [gesonderte Vergleich](#audio2face-3d).

Für eine Übernahme muss der Mittelwert des Hauptfehlers über die Prüfgruppen um mindestens 0,5 % sinken. `improve_gate.py` prüft zusätzlich die einzelnen Gruppen, das 95. Perzentil, Hauthelligkeit, Struktur, Schultern und Bewegung. Für die erkannten Lippenpunkte gelten beispielsweise 0,02 Pixel Toleranz beim Mittelwert und 0,08 Pixel beim 95. Perzentil. Die verglichenen Bilder und Erkennungslücken müssen übereinstimmen. Der unabhängige Clip fließt ausschließlich in die Prüfung ein. Wiederholte Auswahl auf denselben Aufnahmen ersetzt keinen neuen Blindtest.

Nur bei bestandenem Vergleich folgt ein warmer Test über 217 Bilder mit Ton und Kopfdrehung. Mittelwert und 95. Perzentil für Tonanalyse und RGB-Ausgabe in den Arbeitsspeicher müssen unter dem Bildbudget von 41,67 ms bleiben. Die Verzögerung bis zum Bildschirm erfordert weiterhin einen getakteten Live-Test.

Das Modell ist im Container schreibgeschützt. Erst nach der Prüfung von Gewichten und SHA-256-Werten ersetzt PowerShell eine einzelne Datei atomar. Eine parallele Trainingsrunde für denselben Modellordner wird gesperrt. Gleiche, schlechtere und fehlerhafte Versuche ändern die aktive Datei nicht. Der nächste Start von `live.ps1` lädt den Gewinner. Im Ordner `10/StudioKopf-training` liegen pro abgeschlossenem Versuch `scores.json` mit Startwert, Prüfsummen, Zeiten, Messwerten und Ablehnungsgründen sowie pro gewechselter Komponente die jeweils letzte Sicherung `previous-*.safetensors`. Für eine Rückkehr bei beendetem Training die passende Sicherung unter dem ursprünglichen Dateinamen in `10/StudioKopf` zurückkopieren. Die Berichte und Gewichte bleiben lokal.

### Bildqualität und Bewegung prüfen

Jeden Vergleich einmal mit `--baseline` und einmal ohne diesen Zusatz ausführen. Für die letzte Zeile `gnm-01/dental/holdout/combined/holdout` als `/unseen` schreibgeschützt einbinden. Der Prüfclip ist kein Trainingsmaterial.

```text
/code/gnm-head/pose_check.py /model /clips/turns.mp4 /learning/turns/tracks_gnm.safetensors /checkpoints
/code/gnm-head/pose_check.py /model /clips/speech.mp4 /learning/speech/tracks_gnm.safetensors /checkpoints
/code/gnm-head/pose_check.py /model /clips/idle_expr.mp4 /learning/idle_expr/tracks_gnm.safetensors /checkpoints
/code/gnm-head/pose_check.py /model /clips/holdout.mp4 /unseen/tracks_gnm.safetensors /checkpoints
```

- `known_pose_lpips` verwendet die bekannte GNM-Pose und den exakten Zeitpunkt der Links-rechts-Drehung (Bilder 0 bis 216). Die Ausgabe trennt Kalibrierung und Zwischenbilder. Acht Bildfenster von je 192 × 192 Pixeln erfassen Scheitel, Seiten und Spitzen einschließlich ihrer Umgebung. Zwei Fenster erfassen die Schultern. Das Mundfenster liegt auf der Lippenmitte des Originals. Kleinere LPIPS-Werte bedeuten weniger sichtbare Abweichung. Sie ergeben keinen Prozentwert für Ähnlichkeit.
- `tracked_pose_lpips` bewertet die zusammengesetzte Darstellung mit dem zugehörigen Geometrietrack. Bei `speech` werden die Bilder ab 288 bewertet, bei `idle_expr` die ungeraden Bilder und bei `holdout` alle Bilder. Hier kann eine ungenaue Bewegung die Bildwerte verschlechtern.
- `mouth_before_compositing` vergleicht bei vorhandener Zahnkalibrierung zusätzlich die gerenderte Mundregion vor dem Einblenden mit dem Original. Beide Ausschnitte liegen auf denselben 160 × 96 Pixeln in der vorgegebenen GNM-Pose. Bei starkem Profil kann der Ausschnitt über das Gesicht hinausragen. `mouth` misst im fertigen Bild ein größeres Fenster von 192 × 192 Pixeln. Für den Vergleich mit und ohne Korrektur immer denselben Messwert aus beiden Läufen verwenden.
- `mouth_surface` misst im selben Ausschnitt Helligkeit und lokale Struktur getrennt an Lippen und umgebender Haut. Der Mundinnenraum bleibt mit drei Pixeln Abstand ausgespart. Bei `brightness_delta` bedeutet ein negativer Wert ein zu dunkles Ergebnis auf einer Skala von 0 bis 255. `contrast_source` und `contrast_render` messen die mittlere absolute Abweichung vom lokalen Helligkeitsmittel über 7 × 7 Pixel. Ein ähnlicher Wert kann auch durch Bildrauschen entstehen. Deshalb immer zusätzlich den Verlauf im Video prüfen.
- `motion` vergleicht 478 neu erkannte Gesichtspunkte, die innere Lippenkontur, die Mundöffnung und die Änderung aufeinanderfolgender Positionen in Pixeln. `missing_pairs` zählt Erkennungsausfälle. Über Lücken hinweg wird keine Geschwindigkeit berechnet. Für die Steuerung allein aus Ton und die Live-Latenz ist ein gesonderter Durchlauf mit zeitlich getaktetem Ton nötig.

### Verworfene Experimente (gemessen, nicht übernommen)

Die Donor-Dynamik für Brauen und Kopfnicken hat keinen Vorhersagewert (Onset-AUC 0,59, Kopfnick-R² 0,01). Die Donor-Mundkalibrierung verbessert die Sprache ab Bild 288 (Mittel 3,15 → 2,65 px, Korrelation 0,87 → 0,90, Variante 3), verschlechtert aber den Holdout in allen drei festgelegten Varianten (Mittel 6,44 → 6,55 bis 6,57 px, falsche Verschlüsse 39 → 42 bis 45) und wird deshalb nicht übernommen. Die gespiegelte Verlängerung der schwachen Drehseite verändert die Identität (asymmetrisches Gesicht und Scheitel) und erzeugt Geisterbilder im Flow-Morph-Band, daher ebenfalls nicht übernommen. Die schwache Seite braucht eine echte Aufnahme bis etwa 50°.
