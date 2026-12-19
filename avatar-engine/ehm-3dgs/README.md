# Creator 2.0 – Oberkörper-Avatar in 720p

**Phase 1 ist offen.** Diese Werkzeuge erstellen einen personenbezogenen Entwurf. Die [Planung für Phase 1](PHASE1_720P.md) beschreibt das optionale Training auf der A100 und die lokale Prüfung auf der RTX 5060 Ti. Ein gültiges Paket allein erteilt keine Freigabe. Die Gesprächssteuerung, ein Rust-Jobdienst und die neue Creator-Oberfläche folgen erst nach bestandener Prüfung. Die bestehende Creator-Vorschau bleibt auf den lokalen Entwicklungsbetrieb beschränkt.

## Zuständigkeiten

- **Creator** erfasst die Aufnahmen. Das vorhandene [BCD1-Format](../../docs/CREATOR_AVATAR_DATASET.md) lässt sich lokal in den Eingabeordner überführen.
- **Engine** prüft Medien, bestimmt Vordergrund und Bewegung, passt das Modell an und rendert den unabhängigen Prüfclip.
- **Master** bleibt für die Wiedergabe zuständig. Für einen späteren Anschluss sind [AvatarPackage v1](manifest.schema.json) und [LivePoseFrame v1](live_pose.schema.json) festgelegt. Die bisherige Wiedergabe liest diese Pakete noch nicht.

## Einrichtung mit PowerShell 7

Vorausgesetzt sind Docker mit NVIDIA-GPU-Zugriff unter Linux, eine RTX 5060 Ti und Python ab 3.11 für die lokale Archivprüfung. Der Build lädt Container und Pakete. Die beiden Worker laufen offline unter einer eigenen Benutzerkennung mit schreibgeschütztem Dateisystem und getrennten Eingabeordnern.

Vom Projektstamm aus ausführen. Für Modelle und Zwischenergebnisse mindestens 25 GB freien Platz zuzüglich Docker-Speicher einplanen.

```powershell
$engine = 'avatar-engine/ehm-3dgs'
$run = "$engine/run.ps1"
$base = '.local/creator20'
pwsh -NoProfile -File "$engine/fetch-models.ps1"
pwsh -NoProfile -File $run build
pwsh -NoProfile -File $run build-tracker
```

Der Downloader prüft die öffentlichen Modelle einschließlich der beiden zusätzlichen Gewichte für VGG16 und LPIPS anhand fester SHA-256-Werte und überschreibt keine fremden Dateien. Zwei weitere Dateien gehören nach persönlicher Registrierung in `.local/creator20/models`. Die Registrierung allein erteilt keine kommerzielle Lizenz.

| Anbieter                                            | Benötigte Originaldatei  |
| --------------------------------------------------- | ------------------------ |
| [SMPL-X](https://smpl-x.is.tue.mpg.de/download.php) | `SMPLX_NEUTRAL_2020.npz` |
| [FLAME](https://flame.is.tue.mpg.de/download.php)   | `FLAME2020.zip`          |

```powershell
pwsh -NoProfile -File $run prepare
pwsh -NoProfile -File $run probe
pwsh -NoProfile -File $run test
node --import tsx --test "$engine/import-bcd.test.mjs"
```

`prepare` prüft alle SHA-256-Werte vor dem Entpacken und verlangt ein neues Verzeichnis `$base/ready`. Die Tracker-Installation wird vor jedem Lauf nochmals vollständig geprüft. Bei einem abweichenden Satz bricht der Worker ab. `probe` prüft CUDA und Gradienten an künstlichen Daten. Diese Messung zählt nicht für die Abnahme.

Für ein vorhandenes `ready` ergänzt `pwsh -NoProfile -File "$engine/fetch-vision.ps1"` die beiden Trainingsdateien in `ready/hub/checkpoints`. Der Tracker nutzt weiterhin ResNet. Das Modellverzeichnis im Paketmanifest bleibt unverändert. Das Archiv `tracker.zip` enthält auch VPoser (`vposer_v1_0` und `V02_05`). Vor Verwendung die eigenen Nutzungsrechte bei der [Max-Planck-Gesellschaft](https://smpl-x.is.tue.mpg.de/) prüfen.

## Aufnahmen

Vier getrennte Clips derselben Person im selben Licht und Outfit aufnehmen. Kopf, Haare, Hals und Schultern bleiben im Bild, Hände außerhalb. Pro Clip rund 20 Sekunden bei nativen 24 Bildern pro Sekunde, feste Kamera und Belichtung, keine Einblendungen. 23,976 und 29 bis 31 Bilder pro Sekunde sind ebenfalls zulässig. Keine Bilder duplizieren oder interpolieren. Der Prüfclip braucht 16 bis 22 Sekunden und mindestens 384 tatsächlich dekodierte Bilder. Das Manifest `capture.json` und die benannten Dateien liegen im selben Verzeichnis.

```json
{
  "version": 1,
  "clips": {
    "speech": "speech.mp4",
    "turns": "turns.mp4",
    "idle_expr": "idle_expr.mp4",
    "holdout": "holdout.mp4"
  },
  "photos": ["front.png", "left.png", "right.png", "smile.png"]
}
```

| Aufnahme    | Inhalt                                                                                    |
| ----------- | ----------------------------------------------------------------------------------------- |
| `speech`    | Frontal sprechen, Vokale und M/B/P, blinzeln und lächeln                                  |
| `turns`     | Kopf langsam mindestens 45° nach links und rechts drehen, leicht nicken                   |
| `idle_expr` | Zuerst 10 s ruhige Atmung und Blinzeln, dann natürliche Sprechmimik                       |
| `holdout`   | Neuer Satz, beide Kopfdrehungen bis ±45°, leichte Schulterbewegung, nur zur Prüfung       |
| `photos`    | Vier bis sechs scharfe Fotos, zuerst neutral frontal, dann lächelnd und von beiden Seiten |

Bei BCD1 die drei Lernaufnahmen in der Reihenfolge des Manifests angeben. Der Prüfclip stammt aus `target-eval`. Für frühere Aufnahmen mit Händen ersetzen `gesturesA` und `gesturesB` die Rolle `idle_expr`. Bei der Verarbeitung dieser Sätze von `check` bis `train` jeweils `-WithHands` ergänzen.

```powershell
node --import tsx "$engine/import-bcd.mjs" "$base/set.bcdataset" "$base/capture" speech.mp4 turns.mp4 idle_expr.mp4
```

## Ein Durchlauf

Jede Ausgabe benötigt einen neuen Ordner. `survey` listet Rohmaterial und inhaltsgleiche Medien. `check` prüft zusätzlich die Rollen, Abmessungen, Länge, Bildrate und Ton. Im regulären Lauf gelten 18 bis 22 Sekunden für Lernclips und 16 bis 22 Sekunden mit mindestens 384 Bildern für den Prüfclip, mindestens 1280 × 720 oder hochkant 720 × 1280, 23,97 bis 24,03 oder 29 bis 31 Bilder pro Sekunde sowie eine Tonspur bei Sprache und Prüfclip. Für den Export in 720p bitte das Seitenverhältnis 16 zu 9 oder 9 zu 16 verwenden und die Orientierung direkt ins Bild einrechnen. Die Prüfung erkennt identische dekodierte Streams, kann aber keine beliebigen Teilausschnitte oder nachträglich veränderten Aufnahmen ausschließen.

```powershell
$source = "$base/capture"
pwsh -NoProfile -File $run survey -Capture $source
pwsh -NoProfile -File $run check -Capture $source
pwsh -NoProfile -File $run matte -Capture $source -Output "$base/masks-01"
pwsh -NoProfile -File $run probe-tracker -Capture $source
pwsh -NoProfile -File $run track -Quality -Capture $source -Output "$base/rig-01"
pwsh -NoProfile -File $run train -Premium -Persona person-01 -Capture $source -Masks "$base/masks-01" -Tracks "$base/rig-01" -Steps 28000 -Output "$base/run-01"
pwsh -NoProfile -File $run replay -Persona person-01 -Tracks "$base/rig-01" -Run "$base/run-01" > "$base/run-01/replay.json"
pwsh -NoProfile -File $run measure -Persona person-01 -Capture $source -Tracks "$base/rig-01" -Run "$base/run-01" > "$base/run-01/metrics.json"
pwsh -NoProfile -File $run review -Persona person-01 -Run "$base/run-01"
```

- **Entwurf** – Für abweichende Aufnahmen bei `check`, `matte`, `probe-tracker`, `track` und `train` jeweils `-Draft` ergänzen. Auch mit bestätigter Sichtprüfung bleibt der Entwurf gesperrt.
- **Masken** – RVM erzeugt verlustfreie Masken für Lernclips und Fotos. Erst `measure` berechnet die Maske des Prüfclips lokal.
- **Tracking** – `track -Quality` verarbeitet jedes Bild mit 1.001 Optimierungsschritten je Block, auch bei `-Draft`. Die Identität wird aus denselben Fotos für alle Rollen geschätzt. `probe-tracker` kann mit `-Output` die Pose des ersten Fotos, die GUAVA-Basis, Detailkanäle und Decoder speichern.
- **Referenz** – GUAVA nutzt standardmäßig das erste Foto. Nur im Entwurf darf das erste verfolgte Bild von `speech` die Erscheinung liefern, falls das Foto um mehr als 20° gedreht ist und das Sprachbild höchstens 20° abweicht. Die Form bleibt unverändert. `appearanceSource` im Trackingindex und in der Kalibrierung dokumentiert die Wahl. Der Worker prüft die Rolle und den ersten zulässigen Bildindex vor dem Lernen. Der Prüfclip ist als Quelle gesperrt.
- **Training** – `-Premium` nutzt alle übergebenen Lernposen, Fotos und benachbarte Videobilder. Die lange Kante wird auf maximal 1280 Pixel skaliert, zusammen mit Kamera und Maske. Der Teacher lernt die persönliche Geometrie und die Bildkorrektur des gesamten Vordergrunds. Die Parameter werden vor dem Laden des Prüfclips eingefroren. `-Resume` erwartet einen Ordner mit passender `latest.safetensors`. Für die Ausgabe immer ein neues Verzeichnis wählen.
- **Detailmessung** – Bei neuen Trackingdaten enthält `learning.json` die mittleren Farb- und Kantenfehler von bis zu acht Lernbildern je Rolle. Die Bereiche für Augen, Mund und Gesicht sind projizierte Rechtecke innerhalb des Vordergrunds. Die Werte messen die Anpassung an die Lernbilder und erteilen keine Freigabe.
- **Wiedergabe** – `replay` lädt das gespeicherte Paket und die dazugehörigen Posen neu. Der Container erhält keinen Zugriff auf die Aufnahmeordner. Die Ausgabe enthält die Bildrate und eine SHA-256-Prüfsumme der unkomprimierten RGB-Bilder vor dem Kodieren. `matchesOriginal` vergleicht sie mit dem Trainingslauf. Bei einem Unterschied endet der Befehl mit Exitcode 2. Für ältere Pakete ohne Referenzwert bleibt das Feld leer. Die Messzeit umfasst den Transfer der vorberechneten Posen, Verformung, Rasterisierung, Bildverfeinerung und Rücklesen. Der VRAM-Spitzenwert erfasst den von PyTorch während der Wiedergabe reservierten Speicher nach dem Aufwärmen. Tracking, Prüfsummen und MP4-Kodierung bleiben außerhalb der Zeitmessung.
- **Prüfclip auswerten** – `measure` vergleicht beide per SHA-256 geprüften Videos bildweise. Berichte der Version 2 verwenden RVM und VGG16-LPIPS. `gradientRatio` gibt die mittlere Kantenstärke relativ zum Original an, `temporalMae` die Abweichung aufeinanderfolgender Farbänderungen an festen Bildkoordinaten. Unterschiede in Beleuchtung und Bewegung beeinflussen diese Werte.
- **Ergebnis** – `holdout.mp4` liegt neben `avatar.bcgs/`. Zur Prüfung der Lippenbewegungen fügt der Videoencoder die vorhandene Originaltonspur erst beim Schreiben hinzu. Das Paket enthält `manifest.json`, `gaussians.safetensors`, `refiner.safetensors`, `gestures.json`, `calibration.json` und `report.json`. Die Gestendatei verzeichnet in dieser Phase die Quellbilder. Der Live-Antrieb ist noch offen.

Der Worker verwendet die per SHA-256 geprüfte [StyleUNet-Implementierung](https://github.com/Pixel-Talk/GUAVA/blob/356067ad0e68521277f5b3a174944b8ea9a92874/models/modules/net_module/styleunet/styleunet.py) samt Lizenz. Frühere Pakete können weiterhin mit ihrem jeweiligen Renderer abgespielt werden. Der frühere Modus `train -WithHands -Quality` wählt bis zu 150 Bilder pro Lernclip. Auch dieser Modus verwendet jetzt VGG16-LPIPS. Die damaligen Messwerte von Entwurf 06 gelten für den ursprünglichen Lauf mit ResNet.

## Vergleich auf Studiomaterial

[Entwurf 09](PHASE1_720P.md#entwurf-09) beginnt mit neuen Aufnahmen und einem neuen Teacher. Der [zweite Weg](../flashhead/README.md) verwendet ausschließlich das frontale Foto und die Prüfclip-Tonspur.

## Augen und Mund ab Entwurf 08

Für weitere Varianten gilt das [Detailtraining auf der A100](PHASE1_720P.md#detailtraining-ab-entwurf-08). Die folgenden Schritte beschreiben die einmalige Herstellung der Basis und den optionalen vollständigen Export.

Der Befehl benötigt beide aktuellen Container sowie einen Teacher mit 720 × 1280 Pixeln, 10.595 EHM-Vertices, 217 Posewerten und den zugehörigen Tracks ohne Hände. Der optionale Student muss dieselben 3D-Punkte und Quellen verwenden.

```powershell
pwsh -NoProfile -File $run anatomy -Persona avatar-local -Capture "$base/07/draft" -Tracks "$base/07/rig" -Run "$base/entwurf-07" -StudentRun "$base/entwurf-07-student-plus" -Output "$base/08-neu" -Steps 3200
```

Die 3D-Punkte bleiben unverändert. Zwei Netze lernen aus den Augen- und Mundausschnitten der drei Lernclips. Die Steuerung berücksichtigt Lider, Iris, Lippenöffnung und die projizierten Zahnflächen beider Kiefer. Das Netz lernt die Farbe des Mundinnenraums. Eine separat bewegliche Zunge fehlt.

Die privaten Lerndaten liegen unter `fit/`. Erst nach dem Training entstehen in `motion/` 58 zusätzliche Gesichtspunkte je Prüfbild. Die Lippen kombinieren die gemessene Kontur und die Kalibrierung der 3D-Pose zu gleichen Teilen. `-PoseOnly` lässt die zusätzliche Bewegung weg. Die Ordner `teacher/` und optional `student/` enthalten je einen Entwurf. Die zugehörige `face-motion.safetensors` bleibt für die Wiedergabe neben dem Paket. Ihre Prüfsumme gehört zur Kalibrierung.

Für einen neuen privaten Lerncache im Engine-Container den Teacher unter `/run-data`, die Tracks unter `/tracks` und den fertigen Lernordner unter `/fit` schreibgeschützt einbinden. Mit `python anatomy_quality.py pack /fit/eyes-3200.safetensors /output/quality.safetensors --persona avatar-local` einmal auf der CPU packen. Bei verändertem Teacher die Ausschnitte neu erzeugen.

## Abnahme vor Phase 2

`review` prüft Paket, Persona, Render-Hash und den Bericht. Ein erfolgreicher technischer Lauf ohne Sichtprüfung bleibt gesperrt. Die Ausgabe nennt `reportSha256`. Nach Sichtung von `holdout.mp4` im Laufordner eine `review.json` mit diesem Wert und den tatsächlichen Einzelurteilen anlegen. Das folgende Beispiel lässt alle Kriterien bewusst offen.

```json
{
  "version": 1,
  "reportSha256": "Wert aus review",
  "naturalSkinHair": false,
  "teethLips": false,
  "openHands": false,
  "stableTurns": false,
  "noFlicker": false
}
```

Erneut `review` ausführen. Exitcode 0 bedeutet Freigabe, 2 bezeichnet offene Kriterien, 1 einen technischen Fehler. `openHands` wird bei Aufnahmen ohne Hände übersprungen. Die [Kriterien für Gate 1](PHASE1_720P.md) erfordern Messberichte der Version 2, die zu genau diesem Export gehören. Die Prüfsummen belegen keine Identität des Prüfers.

## Herkunft und Datenschutz

[GUAVA](https://github.com/Pixel-Talk/GUAVA/tree/356067ad0e68521277f5b3a174944b8ea9a92874), [EHM-Tracker](https://github.com/Pixel-Talk/EHM-Tracker/tree/0b3e90d5df2a428d4c8a2fcf43433a99e2a99fef), [RVM](https://github.com/PeterL1n/RobustVideoMatting), [PyTorch3D](https://github.com/facebookresearch/pytorch3d) und [gsplat](https://github.com/nerfstudio-project/gsplat) bilden die Grundlage. Versionen und Prüfsummen stehen in den Dockerfiles, in `fetch-models.ps1` und `prepare_models.py`. Für die verwendeten Modelle gelten die jeweiligen Bedingungen, insbesondere für [SMPL-X](https://smpl-x.is.tue.mpg.de/modellicense.html) und [FLAME](https://flame.is.tue.mpg.de/modellicense.html). Das Manifest kennzeichnet die Gewichte als privat. Eine kommerzielle Nutzung wird damit nicht freigegeben.

Der Container kopiert den festgelegten Quellstand temporär für Offline-Pfade und Kompatibilitätskorrekturen. Nur die geprüften Anbieterdateien und während desselben Laufs erzeugte interne Tracker-Daten verwenden herstellerspezifische Serialisierung. Diese Zwischendaten verschwinden mit dem Container. Benutzerpakete enthalten weder Pickle noch ausführbare Komponenten. Medien, Modelle, Pakete, Masken und Messberichte bleiben unter `.local/` oder außerhalb des Git-Verzeichnisses. Die Container werden ausschließlich aus dem Engine-Verzeichnis mit eingeschränktem Build-Kontext erstellt.
