# Phase 1 – Oberkörper in 720p

Der Arbeitsplan kombiniert die 720p-Roadmap, die A100-Ergänzung und den Vorschlag zum VGG16-Training. Akzeptanzkriterien sind Messziele. Der Prüfclip bleibt lokal und wird erst nach dem Einfrieren des jeweiligen Modells ausgewertet.

## Reihenfolge

1. **Aufnahme und Tracking.** Die [Aufnahmeanleitung](README.md#aufnahmen) gilt für vier Clips desselben Drehs und vier bis sechs Fotos. Native 24 FPS für die vorhandenen Aufnahmen durchgängig beibehalten. Die Ausgabe verwendet die tatsächliche Frequenz des Prüfclips. Bei `turns` und `holdout` jeweils beide Seiten bis ±45° aufnehmen. Orientierung vor der Übergabe ins Bild einrechnen. Lokal `check`, `matte` und `track -Quality` mit jedem Bild und 1.001 Optimierungsschritten pro Block ausführen. Gesicht, Kinn und Haare in Stichproben kontrollieren. Für den Ausschnitt ab der Brust entfällt der Handzweig. Das frühere Aufnahmeformat bleibt über `-WithHands` zugänglich.
2. **Lokale Vorarbeit.** Kamera, Masken und Bilder im gleichen Pixelmaßstab halten. Fotos und Lernvideos verwenden höchstens 1280 Pixel an der langen Kante. Bei größeren Prüfaufnahmen in 16 zu 9 oder 9 zu 16 skaliert der Export die Kamera und die Messung das Original passend zur 720p-Ausgabe. Für den Hintergrundwechsel lernt der Decoder RGB vor Schwarz. Der Premium-Modus begrenzt die Farbkanäle auf die Deckkraft. Nur die Restkorrektur erhält den Faktor Alpha. Der Mischterm für den Hintergrund bleibt 1 − Alpha.
3. **A100-Training.** Die lokale CLI im Docker-Container steuert eine einzelne, zuvor im Browser gewählte A100. Der GPU-Prozess läuft in einer isolierten Python-Umgebung auf der temporären Colab-VM. Nur vom Nutzer zugelassene Daten dorthin übertragen. [Ablauf und Rücktransfer](#a100-ablauf) beachten.
4. **Bildqualität.** Für [Entwurf 09](#entwurf-09) zuerst den vollständigen Teacher auf dem neuen Material fitten und mit FlashHead-Pro vergleichen. Die Detailversuche mit dem Lerncache von 08 bleiben auf das alte Material beschränkt. Keine automatische Destillation.
5. **Weitere Phasen.** Erst nach Gate 1 folgt der persönliche Sprach- und Bewegungsantrieb für Textchat, TTS, Lippen, Kopf und Schultern. In der Wartezeit reichen Atmung und Blinzeln. Aktives Zuhören, Unterbrechen und Mikrofoneingang gehören in Phase 3a. Arme, Hände und Finger mit verlässlichen Handwerten einschließlich der Fotos gehören in Phase 3b.

## Entwurf 09

Für diesen Vergleich entstehen Kamera, Geometrie, Masken, Kalibrierung und Detailnetze neu. Das erste Foto im Manifest ist die frontale Referenz. Die Projektion der letzten 120 EHM-Vertices steuert die Zahnflächen. Beim Entfernen transparenter Punkte bleiben UV-Dreiecke beider Zahnreihen erhalten. Im Mund lernt das Netz dunkle Bereiche und sichtbare Zahnkanten mit höherem Gewicht aus den RGB-Zielwerten. Zwei Pixel Abstand von der Innenkontur schützen die Lippen.

1. Lokal mit `check`, `matte`, `track -Quality` und `pack` frische Eingaben vorbereiten. Die drei Lernclips sowie alle sechs Fotos und deren Zuordnung prüfen. Für die zusätzlichen Trainingspunkte `anatomy_targets.py --learning` im Tracker-Container mit den gleichen Mounts wie bei `run.ps1 anatomy` ausführen. Die Datei enthält ausschließlich die drei Lernrollen, Quellprüfsummen und Projektionsdaten.
2. In einem neuen privaten Arbeitsverzeichnis auf der A100 das geprüfte `learning.zip` entpacken und `learning-points.safetensors` danebenlegen. `colab_transfer.py` akzeptiert `--workspace creator09 --session creator09` für die getrennte Ablage. Die nachfolgenden Befehle verwenden dieselbe Umgebung, Persona und Schrittzahl wie der Hauptlauf.

```sh
.venv/bin/python -Bu colab_fit.py fit --persona avatar-local --steps 28000
.venv/bin/python -Bu colab_fit.py details --persona avatar-local --steps 28000
```

3. `details` lädt den eingefrorenen Teacher und trainiert je 3.200 Updates für Mund und Augen. Es gibt keinen Zugriff auf die Prüfbewegung. Die SHA-256-Werte von `result/fitted.safetensors` und `result/eyes-3200.safetensors` vor und nach dem Rücktransfer vergleichen. Letztere enthält beide Zweige. Lokal unter `anatomy.safetensors` neben `fitted.safetensors` ablegen.
4. Die 58 zusätzlichen Bildpunkte des Prüfclips mit `anatomy_targets.py --motion` nur lokal als `face-motion.safetensors` daneben ablegen. Bei schwierigen Profilen versucht der Detektor das aktuelle Bild in gedrehten Ausschnitten erneut. Die Koordinaten werden zurücktransformiert. Bei fehlender gültiger Messung bricht der Export ab.
5. Den Prüfclip einmal mit `train -Premium -Fitted` rendern und mit `measure` auswerten. Der Renderer prüft, dass Detailnetz, Teacher und Prüfbewegung zusammengehören. Er erhält die tatsächlich gemessene Bewegung. Der [FlashHead-Pro-Lauf](../flashhead/README.md) bekommt ausschließlich Referenzfoto und Ton. Die Bewegungssteuerung unterscheidet sich deshalb bei diesem Vergleich. Die Prüfbilder werden weder zum Nachtrainieren noch zur Auswahl eines Checkpoints genutzt.

## Detailtraining ab Entwurf 08

Für den aktuellen Durchlauf genügt das private Archiv `08-quality/quality.zip`. Es enthält die Lernpaare aus den drei Lernclips, projizierte Punkte, Posen, Kalibrierung, die beiden gelernten Detailzweige und Worker-Code. Prüfclip, dessen Bewegungsdaten, Audio und Modellarchive bleiben lokal. Nur einmal pro A100-Sitzung übertragen, Prüfsummen vergleichen und in ein eigenes Verzeichnis entpacken. Die Python-Umgebung, die geprüften VGG16- und LPIPS-Gewichte und FFmpeg aus der A100-Einrichtung verwenden.

Im entpackten Verzeichnis den lokal ermittelten SHA-256-Wert von `quality.safetensors` als `CACHE_SHA` setzen. Pro Versuch einen neuen Ausgabeordner wählen.

```sh
export EHM_CHECKPOINTS=/content/creator07/checkpoints
export PATH="/content/creator07/bin:$PATH"
/content/creator07/.venv/bin/python -Bu anatomy_quality.py tune mouth "$CACHE_SHA" mouth-01
# Für einen separaten Augenversuch das Argument mouth durch eyes ersetzen.
```

Der Befehl startet mit den Gewichten von 08 und optimiert nur den gewählten Zweig für zunächst 400 Updates. Bei unverändertem Grundmodell bleiben die vorberechneten Ausschnitte gültig. Jedes zehnte Lernbild bleibt mit beiden Augen aus dem Nachtraining heraus. Die PNG zeigt neun verschiedene Öffnungen mit Original, 08 und Variante von links nach rechts. Der regionale Farbfehler bezieht sich auf Lidöffnung oder Mundinnenraum. Diese Bilder waren 08 schon bekannt und dienen der Entwicklung. Das Ergebnis enthält nur den geänderten Zweig. Gewinner mit Prüfsumme sichern, bevor die VM endet.

## Training auf der A100

Der folgende vollständige Ablauf bleibt für neue Grundmodelle und die spätere Abnahme dokumentiert. Er entfällt bei den obigen Detailversuchen.

| Abschnitt                             | Arbeit                                                                                                                                                                                                                                                                   | Mess- und Prüfpunkte                                                                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lauf A, Geometrie, 10.000 Beispiele   | Die getrackten Posen bleiben fest. Persönliches Grundmodell mit geglätteten Vertex-Verschiebungen und Mimiknetz für 79 Eingabewerte.                                                                                                                                     | Getrennte Lernraten in `quality_fit.py`. SH startet mit 0,00004, im Decoder mit 0,00003. Die Gruppen fallen pro Abschnitt per Kosinus auf 0,000001. |
| Verdichtung innerhalb der Geometrie   | Nach 3.332 und 6.664 Beispielen anhand der Bildgradienten teilen. Augen und Mund erhalten höchstens das 2,25-Fache. Überlappende Regionen zählen einmal. Eltern auslassen, wenn beide Kinder direkt unter die Deckkraftgrenze von 0,01 fallen würden.                    | Obergrenzen von 265.000 und 320.000 Punkten vor dem Aussortieren.                                                                                   |
| Lauf A, Decoder, 4.000 Beispiele      | Die letzten zwei räumlichen Blöcke von StyleUNet mit anfänglicher Lernrate 0,000015 und die RGB-Blöcke mit 0,00005, die Merkmalskanäle und den gesamten Vordergrund anpassen. L1, D-SSIM, Kanten, Deckkraft, wechselnde Hintergründe und benachbarte Bilder einbeziehen. | VGG16-LPIPS v0.1 ab dem ersten Decoder-Beispiel auf dem ganzen Bild mit Gewicht 0,25. Frühe Kontrolle vor PatchGAN und persönlicher Textur.         |
| Lauf B, Bilddetails, 8.000 Beispiele  | Den Decoder mit unverändertem LPIPS-Gewicht weitertrainieren.                                                                                                                                                                                                            | Fünf Skalen ab dem ersten Pixelraster. VGG-Faltungen im Training mit BF16, Norm und lineare Auswertung in FP32.                                     |
| Schärfe, 6.000 Beispiele              | Zusätzlich PatchGAN mit vier Merkmalsblöcken und einer Ausgabefaltung, Spektralnorm, Hinge-Loss, getrenntem Adam und Generatorgewicht 0,02.                                                                                                                              | Je Bild bis zu vier 256er-Ausschnitte. Augen, Mund oder Wange, Haaransatz und Hals. Nur mit mehr als 50 Prozent mittlerer Deckkraft.                |
| Persönliche Textur, bis 2.000 Updates | Acht Ausschnitte je Update, bis zu 192 × 192 Pixel. Vordergrund, Augen, Lippen, Gesicht, Haare und Hals.                                                                                                                                                                 | Beim LPIPS-Vergleich mit Gewicht 0,15 acht Pixel Rand auslassen. Volles Modell als Teacher sichern und gegen den vollständigen Entwurf 06 prüfen.   |
| Lauf C, Destillation, 4.000 Updates   | Aus den Merkmalen der 3D-Punkte und der Teacher-Ausgabe eine kleinere Bildkorrektur lernen. Texturverlust und VGG16-LPIPS mit Gewicht 0,15 vergleichen den Innenbereich der Ausschnitte mit dem Teacher.                                                                 | Separater Student mit Bindung an den SHA-256-Wert des Teachers. Eigenes Paket und eigenes Prüfergebnis.                                             |

Bei 28.000 Hauptbeispielen führt der Optimierer 7.000 Updates aus. Vier Beispiele werden pro Update zusammengefasst. Auf der A100 liegen die Lernbilder, Masken und Posen bei ausreichendem Speicher direkt auf der GPU. Die ersten regulären Updates der Detailphase messen den Durchsatz für passende Gruppengrößen von eins, zwei und vier. Unterschiedlich große Fotos werden einzeln verarbeitet. Die schnellste gemessene Variante läuft weiter. Die Kalibrierung dokumentiert die Zahl der Vollbildvergleiche und der tatsächlich genutzten PatchGAN-Ausschnitte. Die Trainingsdauer hängt von Daten und Hardware ab.

Die Trainingsgewichte für VGG16 und LPIPS sind separat über Größe und SHA-256 geprüft. Sie verändern die bisherige Modellliste im Manifest nicht. Der Tracker behält ResNet. Weder VGG16 noch der Diskriminator, der Optimierer oder die bildweisen Korrekturen gehören ins fertige Paket.

## A100-Ablauf

Die Basisvariablen und die Verzeichnisse stammen aus der [lokalen Anleitung](README.md#ein-durchlauf). Nur bei abweichendem Material `-Draft` durchgängig von der Eingangsprüfung bis zum Export angeben. Ein neuer regulärer Dreh benötigt einen neuen Trackingordner.

```powershell
pwsh -NoProfile -File $run pack -Capture $source -Masks "$base/masks-01" -Tracks "$base/rig-01" -Output "$base/transfer-01"
docker build --target kernels --build-arg TORCH_CUDA_ARCH_LIST=8.0 --tag betaclaw-ehm:sm80 $engine
docker run --rm --network none --mount "type=bind,src=$PWD/$base/transfer-01,dst=/exchange" betaclaw-ehm:sm80 tar -czf /exchange/gsplat.tar.gz -C /opt/conda/lib/python3.11/site-packages gsplat gsplat-1.5.3.dist-info
```

- `pack` prüft die Quellbindung und erzeugt `learning.zip` mit drei stummen Lernclips im Oberkörpermodus, Fotos, Masken, zugehörigen Posen, persönlicher GUAVA-Basis, Decoder, Worker und Schema. Der Prüfclip, seine Bewegungsdaten, Audio und die Originalarchive der lizenzierten Modelle bleiben lokal. Die Metadaten enthalten Prüfsummen zur späteren Zuordnung. Das Archiv ist personenbezogen und privat.
- Die GPU erst nach der lokalen Vorbereitung verbinden. Beim verwendeten CLI-Stand 0.8.1 lässt sich mit `python /engine/colab_transfer.py attach` genau eine bereits verbundene Browser-A100 unter dem lokalen Sitzungsnamen `creator07` eintragen. Dazu dieselben persistenten CLI- und ADC-Verzeichnisse wie beim Login einbinden. Auf der neuen VM `/content/creator07` anlegen. Nur in diesem temporären Verzeichnis arbeiten. Keine Laufwerksfreigabe erforderlich.
- Für beide Dateien im authentifizierten CLI-Container `python /engine/colab_transfer.py upload --local /exchange/DATEI --remote DATEI` aufrufen. Das Werkzeug teilt in nummerierte 6-MiB-Blöcke. Nach dem Zusammenfügen in aufsteigender Nummerierung die ausgegebene SHA-256-Prüfsumme vergleichen. Nur eigene geprüfte Archive entpacken. Den Inhalt von `learning.zip` ins Arbeitsverzeichnis legen und `bin/ffmpeg` ausführbar machen.
- Eine Python-3.11-Umgebung in der VM anlegen. Die Installation explizit auf die Umgebung richten. Das für SM80 gebaute Archiv nach Prüfung in deren `site-packages` entpacken. Die beiden öffentlichen Gewichte aus den festgelegten URLs in `fetch-vision.ps1` in den Unterordner `checkpoints` laden. VGG16 und LPIPS werden vor dem Laden erneut geprüft.

```sh
cd /content/creator07
unset UV_SYSTEM_PYTHON
uv venv --python 3.11 .venv
uv pip install --python .venv/bin/python --torch-backend cu128 torch==2.7.1 'numpy<2.3' safetensors==0.6.2 ninja==1.11.1.4 jaxtyping==0.3.2 rich==14.0.0 setuptools==75.8.2 wheel packaging
.venv/bin/python -c 'import torch, gsplat.csrc; print(torch.cuda.get_device_name())'
OMP_NUM_THREADS=4 .venv/bin/python -Bu colab_fit.py fit --persona person-01 --steps 28000 --preview
```

**Frühe Kontrolle.** `--preview` stoppt bei insgesamt 14.000 Beispielen. Das entspricht 4.000 Decoder-Beispielen und 1.000 Decoder-Updates. `result/preview.safetensors` enthält die eingefrorenen Parameter und Diagnosedaten. Der isolierte Vergleich derselben Geometrie mit und ohne frühes LPIPS ergab in drei Posen bei frühem LPIPS einen geringeren Bildabstand für Gesicht, Augen, Mund und Vordergrund. Der Standard verwendet es deshalb während der gesamten Decoderphase. Für Lauf A lokal die Posen 72, 216 und 462 ab Index 0 mit Entwurf 06 ohne persönliche Textur vergleichen. Nur bei sichtbar höherer Schärfe ohne neue Artefakte mit `--resume` in Lauf B fortfahren. Sonst den Zwischenstand sichern und jeweils eine Änderung isoliert prüfen. Diese drei Bilder gelten damit als Entwicklungskontrolle. Eine unabhängige Abnahme erfordert einen neuen unberührten Prüfclip.

**Spätere Vergleiche.** Erst bei wieder aufgenommener Abnahme Lauf B auf demselben lokalen Clip vergleichen und mit `--student` aus dem eingefrorenen Teacher Lauf C erzeugen. Für Lauf D erst mit dem bestätigten Verfahren auf den neuen Aufnahmen einschließlich beider Drehrichtungen neu trainieren.

Alle 2.000 Hauptbeispiele ersetzt der Worker `result/latest.safetensors` atomar. Die Datei enthält Parameter, Optimierer, Lernratenplan, Bildauswahl und Schritt. Alte Trainingsstände mit lernbaren Einzelposen haben eine andere Versionsbindung und lassen sich nicht mit der neuen Konfiguration vermischen. Regelmäßig eine Kopie außerhalb der VM sichern. Bei einem Abbruch mit denselben Daten, Schritten und derselben Persona fortsetzen. Liegt der Checkpoint vor der frühen Kontrolle, mit `--resume --preview` bis zum Kontrollpunkt rechnen. Erst nach bestandener Kontrolle mit `--resume` allein fortfahren. Die Texturphase startet nach einer Unterbrechung wieder beim letzten Hauptcheckpoint. Eine unterbrochene Destillation startet mit `--student` vom fertigen Teacher. Clips, Masken, Tracks und Trainingskonfiguration dürfen nicht vertauscht werden.

Nach erfolgreichem Lauf `result/fitted.safetensors` und `result/student.safetensors` lokal im gleichen Verzeichnis sichern. Die Transfers anhand der beiden SHA-256-Werte auf der VM und lokal vergleichen. Erst danach die zugehörige Laufzeit beenden und mit `usage` prüfen, dass sie keine Einheiten mehr verbraucht.

```powershell
$common = @('-Capture', $source, '-Masks', "$base/masks-01", '-Tracks', "$base/rig-01", '-Persona', 'person-01', '-Steps', '28000', '-Fitted', "$base/fitted-01")
pwsh -NoProfile -File $run train @common -Output "$base/teacher-01"
pwsh -NoProfile -File $run train @common -Student -Output "$base/student-01"
```

## Gate 1

Nur ein regulärer, realer Lauf mit mindestens 384 vollständig verfolgten Prüfbildern und einem zur Persona passenden Paket kommt infrage. Das Prüfergebnis und die Sichtung müssen an genau denselben Bericht gebunden sein.

- 1280 × 720 oder 720 × 1280 Pixel, bei Drehclip und Prüfclip jeweils mindestens −40° und +40°.
- Auf der RTX 5060 Ti mindestens 35 FPS und höchstens 2,5 GiB von PyTorch reservierter Speicher bei der Wiedergabe. Der Grenzwert gilt nur für die Wiedergabe. Die RGB-Prüfsumme muss nach dem Neuladen identisch sein.
- Mit der RVM-Maske nur den Vordergrund messen. Für Gesicht, Augen, Mund und Gesamtvordergrund PSNR, SSIM, LPIPS und zeitliche Änderung ausgeben. Die gewählten vorläufigen Schwellen sind SSIM ≥ 0,85 und LPIPS ≤ 0,20 je Bereich. Die Kantenstärke im Vordergrund muss mindestens 70 Prozent des Originals erreichen. Haare sind Bestandteil des Vordergrunds und werden zusätzlich visuell beurteilt.
- Haut, Haaransatz, Lippen, Zähne, Blinzeln, Schultern, beide Drehungen und Flimmern im direkten Vergleich sichten. Bei Handaufnahmen zusätzlich offene Hände prüfen. Ein höherer Kantenwert allein kann auch auf Rauschen hindeuten. Ein Entwurf, ein unvollständiger Vergleich oder eine fehlende menschliche Prüfung sperren die Freigabe.
