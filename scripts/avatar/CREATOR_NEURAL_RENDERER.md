# Creator: Mundmodell und RGB-Testlauf lokal trainieren

Das **Mundmodell** (`.bcmouth`) liefert die sichtbaren Mundbilder für das gewählte
Porträt. Das **Sprachtraining** in der Profilwerkstatt steuert anhand des Tons die
Mundbewegung (`.bcvoice`). Die Stimme bleibt gleich. Der **RGB-Testlauf** erzeugt
Bilder zur Auswertung. Master lädt dessen Gewichte nicht. Für Bewegungsquellen
gibt es einen [eigenen lokalen Trainer](../../docs/CREATOR_DONOR_DYNAMICS.md).

## Mundmodell unter Windows mit einem Befehl

1. In **Creator → Avatar-Training** nur Aufnahmen derselben Zielperson mit deren
   Einwilligung und den nötigen Nutzungsrechten verwenden. Einen bis fünf Lernclips
   mit gut sichtbarem Mund und genau einen unabhängig aufgenommenen Prüfclip
   zuordnen. Kein Ausschnitt oder neuer Export eines Lernclips.
2. In der **Profilwerkstatt** das gewünschte frontale Porträt wählen. Im
   **Avatar-Training** unter **Referenzbilder** auf **Porträt übernehmen** klicken
   und **Für das Aussehen trainieren** wählen. Das gewählte Porträt muss das
   erste Lernfoto im Export sein. Es dient als Farb- und Bildreferenz. Bis zu
   sieben weitere Fotos können folgen. Die Person wird nicht automatisch erkannt.
3. **Zielaufnahmen exportieren**. Unter **Erweitert · lokale Trainer** den Befehl
   kopieren und in PowerShell 7 im Projektordner ausführen. Das Paket bleibt gepackt.

```powershell
pwsh -NoProfile -File scripts/avatar/train-creator-mouth.ps1 -Package "$HOME/Downloads/Creator-Zielavatar.bcdataset"
```

Ohne `-Package` gilt derselbe Downloadpfad. Bei einem anderen Speicherort den
Pfad in Anführungszeichen ändern. Für ein bereits lokal vorhandenes Image ohne
passenden Tag dessen ID aus `docker image ls --no-trunc` mit `-Image` übergeben.
Mit `-Device cpu` läuft das Training auf der CPU. `-OutputRoot` legt den Ausgabeordner fest.

```powershell
pwsh -NoProfile -File scripts/avatar/train-creator-mouth.ps1 -OutputRoot .local/Mundtraining -Device cpu
```

### Was lokal vorhanden sein muss

- PowerShell 7, Node.js mit direktem TypeScript-Import (z. B. Node 22.18),
  Projektabhängigkeiten einschließlich Playwright, FFmpeg und ffprobe im PATH,
  Chrome oder ein Chromium mit gesetztem `CREATOR_RENDERER_CHROMIUM` (Pfad zur EXE)
  sowie die MediaPipe-Dateien unter `public/vendor/master-tracking`.
- Laufendes Docker Desktop mit lokalen Linux-Containern über eine Windows Named Pipe.
  Das vertrauenswürdige Image `pytorch/pytorch:2.7.1-cuda12.8-cudnn9-devel` muss
  lokal verfügbar sein. `-Image` akzeptiert auch dessen lokale ID. Python, NumPy
  und PyTorch laufen im Container. Es gibt keine Installation und keinen Pull.
- Standard `-Device cuda` benötigt eine für Docker freigegebene NVIDIA-GPU 0.
  `-Device cpu` verwendet dasselbe Image ohne GPU-Freigabe. Kein automatischer
  Wechsel bei Fehlern. Die Bildvorbereitung läuft lokal auf der CPU.

### Ablauf und Ergebnis

Das Skript prüft und entpackt das Paket mit `creator-dataset.mjs extract`.
`prepare-creator-renderer.mjs --appearance --size 512 --max-frames 120 --mouth-detail` bereitet
bis zu 120 Bilder je Clip vor. Nur für die Lernvideos werden Ausschnitte aus einem zweiten
Durchlauf mit 1536 × 1536 Pixeln entnommen. Der Trainer prüft Quellhash, Zeitmarken und
Prüfsumme der Ausschnitte. Danach startet `creator_mouth.py` mit
`--subject project-target --compare --mouth-detail`. Ein neuer Ordner unter
`.local/creator-mouth` enthält `quellen`, `vorbereitet` und `ausgabe/modell`.
PowerShell zeigt die genauen Pfade an. Bestehende Läufe bleiben erhalten.

1. Über **Datensatz öffnen** das ursprüngliche Zielpaket und die zugehörige
   **Bildvergleich.json** zusammen mit **Mundmodell.bcmouth** auswählen.
   Creator prüft Quellen, Lernausschlüsse und Modellprüfsumme. Die acht Bildpaare
   auf Lippen, Zähne, Übergänge und Farbwechsel prüfen. **Am Porträt ausprobieren**
   öffnet **Profilwerkstatt → Korrekturen → Mundmodell** mit einer statischen
   Lächelpose im Vergleich. Für den Vergleich beim Sprechen anschließend den
   **Sprechtest** separat starten.
2. **report.json** enthält die Offline-Messwerte für den vorbereiteten Prüfclip.
   `metricGate` bewertet Gesichts- und Mundfehler sowie die zeitliche Stabilität
   gegenüber Standbild und reiner Verformung. Auch bei `false` können Dateien
   vorliegen. Die Werte belegen weder visuelle Qualität noch Echtzeitbetrieb.
3. Alternativ unter **Profilwerkstatt → Korrekturen → Mundmodell → Mundmodell öffnen** die Datei
   **Mundmodell.bcmouth** auswählen. Bei vorhandenem Modell heißt der Knopf
   **Modell wechseln**. Der Import prüft die SHA-256-Prüfsumme des ersten
   Lernfotos gegen die des gewählten Porträts. Auch ein optisch identisches,
   neu gespeichertes Foto kann abgelehnt werden. Dann die ursprüngliche
   Porträtdatei auswählen. Die Vorschau prüfen. Erst **Mund in Master
   aktivieren** übernimmt das Modell lokal.

Der Trainer gruppiert ähnliche Mundstellungen und wählt jeweils einen typischen
Bildausschnitt aus den Aufnahmen aus (k-Medoids). Das Modell enthält bis zu 32
farblich angepasste Mundbilder mit je 96 × 64 Pixeln. Fehlende
Mundstellungen und verdeckte Zähne lassen sich damit nur begrenzt darstellen.
Der Prüfclip bleibt vom Lernen ausgeschlossen. Bei fehlendem Lernfoto,
ungeeigneten Aufnahmen oder Abbruch keine Teilergebnisse importieren. Quellen
prüfen, bei Bedarf neu exportieren und den Befehl erneut ausführen.

**Privat halten.** Paket und Laufordner enthalten Originale mit möglichem Ton,
Gesichtsdaten und Bildausschnitte. Auch das Modell enthält echte Bilddaten.
Nur lokale, zugriffsgeschützte Ordner ohne Cloud-Synchronisierung verwenden.
Keine Freigabe, kein Git-Commit. `-OutputRoot` muss unter `.local` oder außerhalb
des Projekts liegen. Keine Netzlaufwerke, Links oder Umleitungen und keine Kommas
in Docker-Pfaden. Der Container läuft ohne Netzwerk. Er liest die Skripte und
vorbereiteten Daten schreibgeschützt. Nur der neue Ausgabeordner ist als
beschreibbarer Host-Ordner eingebunden.

## Separater RGB-Testlauf für eine festgelegte Zielperson

**Offline-Versuch, kein Master-Modell.** Dieser eigenständige Torch-Runner lernt eine
2D-Verformung und eine kleine Farbkorrektur und schreibt tatsächlich RGB-Bilder.
Er trainiert weder Stimme noch Text-zu-Video, erfindet keine geprüften Seitenansichten
und ist kein Nachweis für fotorealistische Identität über beliebige Szenerien hinweg.

## Zielaufnahmen und Prüfclip festlegen

1. Unter **Creator → Avatar-Training** nur Aufnahmen derselben Zielperson explizit als
   Zielmaterial markieren. Eine ganze unabhängige Zielaufnahme für die Prüfung
   reservieren. Bis zu fünf weitere Zielaufnahmen können zum Lernen dienen. Andere
   Personen bleiben im getrennten Bewegungsdatensatz.
2. Unter **Referenzbilder** optional bis zu acht Fotos für das Lernen auswählen.
   **Zielaufnahmen exportieren** und auspacken. Ein Bild allein reicht zur
   untrainierten Vorschau, aber nicht zum RGB-Training.
3. Das private Paket neben seinen Ausgabeordnern lokal auspacken und vorbereiten.
   Die Vorbereitung benötigt Node.js, FFmpeg/ffprobe, Chromium und die mitgelieferte
   MediaPipe-Ressource.

```powershell
node scripts/avatar/creator-dataset.mjs extract "$inputPackage" "$newSourceFolder"
node scripts/avatar/prepare-creator-renderer.mjs "$newSourceFolder/avatar-dataset.json" "$newPreparedFolder" --appearance --size 512 --max-frames 120
```

Für Trainingsfotos ist die Auflösung 512 erforderlich. Das Skript registriert
jedes ausgewählte Bild separat mit einer eigenen Pose. Es überspringt reine
Vergleichsfotos. Bei fehlenden Gesichtspunkten oder Bilddubletten stoppt es.
Prüfe dann `photos/photo-report.json`, nimm das betroffene Bild aus dem Training
und bereite den neuen Export in einem frischen Verzeichnis vor.

Die Vorbereitung schreibt Ziel-RGB24 und quellbezogene Zeitstempel/Landmarken.
Der Ausgabeordner enthält private Zielbilder und gehört weder ins Repository noch in
einen öffentlichen Ordner. Ausschließlich dieser Ordner, nicht die ursprüngliche
Mediensammlung, wird in den Trainer eingebunden. Der separat mit `--motion-only`
vorbereitete Bewegungsdatensatz ist kein gültiger RGB-Trainereingang.

**Lernausschlüsse** entfernen nur Bilder oder Bewegungsmessungen im markierten
Halbintervall `[Start, Ende)` aus Lernclips. Die Vorbereitung prüft die tatsächlich
dekodierten Bildzeitstempel ab dem ersten Videobild, bevor sie Stichproben wählt.
Die Originaldatei und der Prüfclip bleiben unverändert. Bei einem unklaren
Zeitursprung oder zu wenigen verbleibenden Bildern stoppt sie mit einem Fehler.
Die letzte JSON-Zeile der Konsolenausgabe zählt getrennt die ausgeschlossenen,
abgetasteten und geschriebenen Messungen. Der Bewegungstrainer bildet auch bei
kurzen Ausschlüssen kein Lernfenster über die Markierung hinweg. Einfache
Zeitmarken wie **Kopf nach links** sind dagegen Beschreibungen, keine Ausschlüsse.

## Trainieren und auswerten

Auf einem bereits eingerichteten Host mit Python, NumPy und CUDA-fähigem PyTorch:

```powershell
python scripts/avatar/creator_neural_renderer.py train --manifest "$newPreparedFolder/frames.json" --subject project-target --output "$newRunFolder" --device cuda --epochs 2 --batch-size 2
```

Das `--subject` muss exakt dem vom Präparationsskript geschriebenen Feld `subject`
entsprechen. Der neue Ausgabeordner muss in einem vorhandenen Verzeichnis liegen.
`--device cpu` eignet sich für kleine Versuche; kein automatischer Wechsel auf
CPU oder einen fremden Dienst. Für einen bereits vorhandenen lokalen Container:

```powershell
$runner = (Resolve-Path scripts/avatar).Path
docker run --rm --pull never --network none --gpus device=0 `
  --mount "type=bind,source=$runner,target=/runner,readonly" `
  --mount "type=bind,source=$newPreparedFolder,target=/in,readonly" `
  --mount "type=bind,source=$localOutputParent,target=/out" `
  pytorch/pytorch:2.7.1-cuda12.8-cudnn9-devel `
  python -B /runner/creator_neural_renderer.py train --manifest /in/frames.json --subject project-target --output /out/lauf-1 --device cuda --epochs 2 --batch-size 2
```

**Vollständige Lerndurchgänge.** Statt `--steps 200` kann man z. B.
`--epochs 1 --batch-size 2 --seed 321` angeben. Dann kommt jedes **vorbereitete**
Lernbild genau einmal pro Durchgang vor. Bei 480 Lernbildern sind das 240 Updates.
Die Reihenfolge wird pro Durchgang neu gemischt und lässt sich mit gleichem Seed,
identischer Datenreihenfolge und gleicher NumPy-Version reproduzieren. Der letzte
Stapel bleibt bei Bedarf kleiner. Das holt weder verworfene Profilbilder zurück
noch gewichtet es Markierungen wie Kopfdrehungen stärker. Der Prüfclip ist nie
Teil des Lernplans. Insgesamt sind höchstens 3.600 Updates erlaubt.

Bei reinen Videopaketen bleibt ohne diese Option die Zufallsauswahl mit
Zurücklegen und 200 Updates. Mit Trainingsfotos ist der Standard ein vollständiger
Durchgang. `--steps` ist dann ausgeschlossen. Jedes Foto zählt pro Durchgang als
ein einzelnes RGB-Ziel. Es erzeugt keine zeitliche Sequenz. Für eine festgelegte
frontale Vorlage zusätzlich etwa `--reference-rgb /in/photos/reference-01.rgb
--reference-poses /in/photos/reference-01.json` im Container angeben, falls diese
Dateien der gewünschten Ansicht entsprechen. Ansonsten wählt der Trainer die
Referenz aus dem ersten Lernclip.

`trainPhotoDraws` enthält die Ziehungen pro Foto. `trainFrames` umfasst alle
vorbereiteten Lernbilder einschließlich Fotos. Der Creator gleicht den Bericht mit
den Prüfsummen aus dem geöffneten Quellpaket ab.
Im Bericht zählt `trainClipDraws` alle Ziehungen je Lernclip einschließlich
Wiederholungen, `sampledTrainClipFrames` nur die verschiedenen Lernbilder.
`allTrainFramesUsed` beschreibt Abdeckung, keine bestandene Qualitätsprüfung.

Der Bericht `report.json` zeigt tatsächlich ausgewählte Frames je Lernclip, Kadenz, Gewichtsänderung,
Gesichts-/Mund-RGB-Fehler und zeitliche Änderung des RGB-Fehlers. Verändert wird nur das
lokale Modell in `renderer.npz` (feste numerische Tensoren ohne Pickle); `renderer.json`
bindet es an die exakt gewählte Referenz. Auch Gewichte mit erlernten Eigenschaften privat
behandeln. Keine Medien in den Gewichten; `--render-holdout` speichert nur auf Wunsch
generierte Bilder des Prüfclips als RGB24 plus PTS-Datei.

Der Abschnitt heldoutCoverage trennt versuchte Stichproben (sampled),
nutzbare Tracking-Ergebnisse (accepted) und ausgewertete Bilder (evaluated).
Das sind keine Anteile aller Videobilder. Das laengste Intervall ohne Messung
wird als Zeitpaar in Mikrosekunden angegeben, einschliesslich der Raender des
gescannten Bereichs, wenn diese bekannt sind. Bei aelteren Paketen fehlen
Versuchszahl und Scan-Raender; das Zeitpaar liegt dann zwischen bewerteten
Bildern. Die Fehlerwerte gelten nur fuer bewertete Bilder; die Abdeckung
veraendert weder Training noch Modellfreigabe.

## Optionaler Bildvergleich im Creator

Nach einem Lauf mit `--render-holdout` erzeugt dieser separate Schritt eine
private Kopie des Berichts **mit Originalbildern und Modellausgaben**. Der
einfache Bericht enthält weiterhin keine Bilddaten.

```powershell
python scripts/avatar/creator_comparison.py --manifest "$newPreparedFolder/frames.json" --run "$newRunFolder" --output "$newRunFolder/Bildvergleich.json"
```

Wähle im Creator über **Datensatz öffnen** die Dateien `.bcdataset` und
`Bildvergleich.json` gemeinsam aus. Die acht Bildpaare zeigen jeweils die
mittlere Position eines Achtels der vorbereiteten Prüfbilder. Die Positionen
sind fest vorgegeben. Die Metriken beziehen sich auf den gesamten vorbereiteten
Prüfclip. Der Vergleich prüft die Quellzuordnung, die gemeldete Modellkennung,
das Raster und die Bildzeitpunkte. Beide Bildfolgen stammen aus demselben Lauf.

Eine ganze Prüfaufnahme bleibt außerhalb von Referenzauswahl, Optimierung und
Parameterwahl. Identische dekodierte RGB-Frames in beiden Rollen werden selbst bei
unterschiedlichen Quell-Hashes abgelehnt. Umkodierte Doppelungen und Ausschnitte
derselben Aufnahme können unerkannt bleiben; die manuelle Zuordnung bleibt Pflicht.

Eine numerische Freigabeschwelle verlangt bessere Werte bei **Gesicht und Mund**
als statisches Bild und untrainierte Verformung und ausreichend zeitnahe Framepaare ohne
wesentliche zeitliche Verschlechterung. Das ist keine visuelle Freigabe. Unabhängig
darauf achten, dass Identität, Zähne, Augen und Rand über fremde Bewegungen, Ausschnitte und
Lichtwechsel stabil bleiben. Der Runner belegt keine Ende-zu-Ende-FPS.

## Festes Bild und unbekannte Zielposen

Standardmäßig wählt der Trainer nur aus dem **ersten Lernclip** eine eher neutrale,
frontale Referenz. Um ein fest gewähltes Bild zu verwenden, beim Trainieren beide Optionen
`--reference-rgb ref.rgb --reference-poses ref.json` ergänzen. Das Bild muss bereits in
demselben Raster wie die vorbereiteten Zielbilder registriert sein (ein RGB24-Raster,
Bildhöhe × Bildbreite × 3 Byte). Die Pose-JSON enthält genau **eine** Zeile mit zugehörigen
Landmarks. Gleiches Bild und gleiche Geometrie werden bei jedem späteren Render benötigt.

`render --poses zielposen.json --subject project-target --output <neuer-Ordner>`
erwartet vorkalibrierte **Ziellandmarks**, keine Rohlandmarks eines anderen Gesichts.
Das JSON enthält `format: "betaclaw.creator.target-poses"`, `version: 1`,
`subject: "project-target"`, `landmarkIds` exakt in der folgenden Reihenfolge und
`rows` aus `{ptsUs, xy}`. `ptsUs` steigt in µs; jedes `xy` besteht aus 22
normalisierten `[x,y]`-Paaren.

```text
33 133 362 263 159 145 386 374 1 6 10 152 234 454 61 291 13 14 0 17 468 473
```

- Untrainierte 2D-Vorschau: `--geometry-only --side 128 --reference-rgb ref.rgb --reference-poses ref.json`.
- Mit Gewichten für ein festes Bild: `--model <Laufordner> --reference-rgb ref.rgb --reference-poses ref.json`.
- Mit Gewichten für einen gewählten Lernframe: `--model <Laufordner> --manifest <Zielordner>/frames.json`.

Das Ergebnis ist `generated.rgb` plus `render.json` mit Zeitstempeln und
Kennzeichnung `geometry-only` / `learned-rgb`. Ein externer Kodierer müsste
die Zeitstempel für Video übernehmen. Die App startet oder aktiviert diese Experimente
derzeit nicht automatisch. Eine Vorschau mit anderer Referenz ist kein trainiertes
Ergebnis für das festgelegte Zielbild.

## Experiment: mehrere Referenzen ohne neue Gewichte

`benchmark_creator_multiview.py` vergleicht dieselbe untrainierte Gesichtsverformung
mit einer neutralen Referenz und einer kleinen Referenzbank. Die Bank wählt
Anker nach Abstand in einer auf die Augen ausgerichteten Pose-Beschreibung.
Nahe Ansichten werden weich gemischt; Gewichte werden über tatsächliche Zeitstempel
geglättet und bei größeren Lücken neu gestartet. Das kann nicht alle Unterschiede in
Licht, Bildausschnitt oder verdeckten Bereichen auflösen.

Für den Benchmark einen getrennten privaten Ordner mit **ausschließlich** den
vorbereiteten Lern-RGB-Dateien verwenden. Die Manifeststruktur bleibt gleich, aber
`kind: "appearance-fit-only"`; zwei bis fünf Einträge mit `role: "train"`,
laufend `clip-01.rgb` usw. Die finale Prüfaufnahme wird weder kopiert noch in
diesem Manifest aufgeführt. Der RGB-Trainer akzeptiert diese Benchmark-Sicht nicht.
Der Benchmark hält abwechselnd jeweils einen ganzen Lernclip innerhalb dieses
Ordners zurück. Er zählt auch den schlechtesten zeitlichen Fehler über **alle**
Gruppen; ein gutes Durchschnittsbild kann eine instabile Gruppe nicht freigeben.

```powershell
python scripts/avatar/benchmark_creator_multiview.py --manifest "$fitOnlyFolder/frames.json" --subject project-target --output "$newBenchmarkReport" --views 4 --device cuda
```

Die ausgewählten Fotos dürfen nur dieselbe ausdrücklich bestätigte Zielperson
zeigen. Einmalig namentlich lokal vorbereiten (bis zu acht Optionen). Das Skript meldet
ein sichtbares einzelnes Gesicht und überspringt exakte Doppel; das bestätigt keine
Identität. Bilder werden nicht automatisch als App-Referenz aktiviert.

```powershell
node scripts/avatar/prepare-creator-stills.mjs "$newPhotosFolder" --photo "$photo1" --photo "$photo2"
python scripts/avatar/benchmark_creator_multiview.py --manifest "$fitOnlyFolder/frames.json" --subject project-target --output "$newBankPlan" --views 4 --select-only --manual-reference "$newPhotosFolder/reference-01.rgb" "$newPhotosFolder/reference-01.json" --manual-reference "$newPhotosFolder/reference-02.rgb" "$newPhotosFolder/reference-02.json"
```

`--select-only` legt nur die Auswahl als JSON ab, ohne Qualitätsprüfung, neue
Gewichte oder Medienausgabe. Fotos, die keine neue Pose abdecken, werden ggf. nicht
ausgewählt. `--pin-photo 1 --pin-photo 2` hält auf Wunsch zwei **explizit** genannte
vorbereitete Fotos in genau diesem Versuchsplan fest (Nummern entsprechen der Reihenfolge
der `--manual-reference`-Argumente). Ein Benchmark mit solchen Fotos ist ein
explorativer Vergleich; ohne nachgewiesen unabhängige Herkunft sind die Bilder kein
Nachweis für Generalisierung. In keinem Modus gibt es eine automatische Aktivierung,
eine fertige Text-zu-Video-Pipeline oder produktionsreife Qualitätsaussage.
