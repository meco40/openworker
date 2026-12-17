# Creator: lokale Prüfung des Video-Messnetzes

Optionale End-to-End-Prüfung mit Chromium, den tatsächlich ausgelieferten
MediaPipe-Modellen, Wasm, nativen Video-Decodern und Browser-Workern. Ersetzt
keine Produktprüfung mit vielfältigen Aufnahmen oder einen Bildraten-Benchmark.

## Voraussetzungen

- Abhängigkeiten installiert; Playwright Chromium vorhanden. Alternativ einen
  vorhandenen Chromium-Pfad mit `CREATOR_QA_CHROMIUM` setzen.
- `ffmpeg` und `ffprobe` vorhanden (VP9-Encoder `libvpx-vp9`).
- Lokale Tracking-Dateien unter `public/vendor/master-tracking`; falls sie
  fehlen, zuerst den Projekt-Setupschritt
  `node scripts/avatar/sync-tracking.mjs` durchführen. Das Setup lädt
  festgelegte Modelldateien; der Browserlauf selbst bleibt offline.
- Ein synthetisches oder zur Nutzung freigegebenes 3:1-Testbild mit drei
  gleich breiten Bildern derselben Figur: echte Kopfdrehung circa 25°
  nach links, frontal, circa 25° nach rechts. Augen nahe 40 % der Bildhöhe,
  Kopf etwa 45 % der Bildhöhe, neutraler Hintergrund. Keine privaten oder
  produktiven Avatar-Dateien als Testeingabe verwenden.

Für den Erstlauf wurde ein photorealistisches Bild einer vollständig fiktiven
erwachsenen Person generiert (2172 × 724 px). Die Ausgaben von Bildgeneratoren
sind nicht bitgenau reproduzierbar. Die Testdateien werden nicht mitgeliefert.
Das Skript speichert Provenienz und SHA-256 für das konkrete Ersatzbild und
die erzeugten Clips.

## Aufruf aus dem Repo (PowerShell)

```powershell
$env:NEXT_TELEMETRY_DISABLED = '1'
pnpm run build:export

pwsh -File scripts/avatar/creator-mesh-qa/make-fixtures.ps1 -Triptych C:\qa\fictional-three-poses.png -Provenance 'Synthetische Figur, keine reale Person, lokal erzeugt.'

node scripts/avatar/creator-mesh-qa/check-native.mjs
```

Der Test öffnet `/?view=creator` aus dem statischen Export und verwendet ein
frisches Browserprofil. Er liefert ausschließlich die lokalen statischen
Dateien, Modelle und harmlose Gateway-/Startbild-Platzhalter.
WebSocket und externe Anfragen werden blockiert. Die echte Tracking-Inferenz
und die Video- und Canvas-Funktionen des Browsers werden nicht ersetzt.
Alternativ `CREATOR_TEST_EXPORT` (Exportordner) oder
`CREATOR_QA_FIXTURES` (generierte Testclips) setzen. Den Test bei einem
isolierten Build auf dessen Exportordner richten, nicht auf den Export eines
laufenden lokalen Dienstes. Bei opt-in `MESH_QA_DISABLE_WEBGL=1` erzwingt
Chromium fehlendes WebGL, damit sich der CPU-Pfad separat prüfen lässt.

Die längere Variante spielt 38 Sekunden bei 30 fps ab (384 × 384, VP9, ohne
Ton). Kurze Abdeckung 2,0–2,2 s, lange Abdeckung 4–5 s, Linksdrehung 5–6,8 s,
Rechtsdrehung 6,8–8,6 s; danach sinusförmige horizontale Bildverschiebung
über einer frontal bleibenden Figur. Das Prüfskript protokolliert
präsentierte Video-Callbacks, echte 478-Punkt-Ergebnisse, fehlende Gesichter,
gerenderte Overlay-Updates und die Dauer der Worker-Rundreise. Es prüft
Wiedererkennung, Suchsprünge in beide Richtungen, Pause, Ausblenden, Dateitausch
und den getrennten 720-Messwerte-Deckel der gespeicherten Analyse.
Die aus diesen Daten abgeleiteten Zeiten gelten nur für diesen Browserlauf,
nicht für Anzeige-FPS, Gesichtsgüte oder tatsächliche GPU-Zeiten.

Berichte und Screenshots landen neben den generierten Clips. Für den
kürzeren 11,2-s-Clip `MESH_QA_VIDEO=synthetic-tracker.webm` setzen.

## Weitere optionale Testläufe

Die folgenden Modi verwenden **nur synthetisches Material**. Das erste
Testbild ist wieder das dreiteilige Bild; als zweites genügt ein quadratisches
Frontporträt einer anderen, ebenfalls fiktiven Figur in vergleichbarer Größe.
Die Aufnahme mit zwei Figuren besitzt bekannte Bildregionen, keine
Identitätszuordnung. Die Speicher-/Trainingsprüfung erzeugt nicht-gesprochene
Opus-Testtöne: Sie prüft Einlesen, Freigabekriterien, Training und Speichern,
nicht die Güte eines trainierten Sprechprofils.

```powershell
$qa = 'scripts/avatar/creator-mesh-qa'
$fixtures = '.local/creator-mesh-fixtures'
pwsh -File "$qa/make-adversarial.ps1" -Triptych C:\qa\fictional-three-poses.png -OtherPortrait C:\qa\fictional-frontal.png -OutputDirectory "$fixtures/adversarial-fixtures"
$env:MESH_QA_MODE = 'adversarial-strict'
$env:MESH_QA_VIDEO = 'adversarial-fixtures/two-subject-continuity.webm'
node "$qa/check-native.mjs"

$env:MESH_QA_MODE = 'adversarial-default'
node "$qa/check-native.mjs"
$env:MESH_QA_VIDEO = 'adversarial-fixtures/single-subject-abrupt-reframe.webm'
node "$qa/check-native.mjs"

pwsh -File "$qa/make-training.ps1" -Triptych C:\qa\fictional-three-poses.png -OutputDirectory "$fixtures/training-fixtures"
$env:MESH_QA_MODE = 'training-native'
node "$qa/check-native.mjs"

Remove-Item Env:MESH_QA_MODE, Env:MESH_QA_VIDEO -ErrorAction SilentlyContinue
```

Der Mehrgesichter-Test prüft die tatsächliche Lage der auf Canvas gemalten
Nase, während ein zweites Gesicht neben dem ersten erscheint und dieses
kurz verdeckt wird. Eine bestätigte neue Aufnahme darf neu erfassen;
eine stillschweigende Übergabe im selben Bildausschnitt darf nicht vorkommen.
Der Ein-Gesicht-Kontrolltest unterscheidet einen kleinen Positionswechsel von
einem großen Sprung. Der Modus für Speichern und Trainieren prüft echte
Browserdownloads (gefüllte Projektdatei plus Wiederholungslink), Rollen,
doppelte Tonspuren und erneutes Öffnen; er betätigt keinen nativen OS-Dateidialog.
