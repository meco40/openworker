# Avatar-Werkzeuge

Die [GNM-Vorschau](../../avatar-engine/gnm-head/README.md) und der [EHM-Versuch](../../avatar-engine/ehm-3dgs/README.md) verwenden getrennte Modellpakete.

## Eigenes Porträt in der lokalen Vorschau

Creator erfordert die Entwicklungsoberfläche unter `http://betaclaw.localhost:<port>` und die Freigabe des lokalen Gateways. Im Demo-Modus, mit Authentifizierung und in Produktion bleibt Creator gesperrt.

Öffne **Creator → Profilwerkstatt → Porträt auswählen**. Prüfe das Foto und wähle **Korrekturen → Profil in Master anwenden**. Öffne anschließend **Master**. Im Gespräch heißt die Auswahl **Mein Porträt**. Für diesen Weg brauchst du WebGL 2 und lokalen Browserspeicher, kein Skript und keine Demo-Dateien. Die [Anleitung für Master](../../docs/MASTER_PAGE_GUIDE.md#creator) erklärt Entwurf, Aktivierung und Sprechtest.

- **Sprachtraining** in der Profilwerkstatt erzeugt ein Mundbewegungsprofil (`.bcvoice`). Ein Projekt (`.bcavatar`) sicherst du separat.
- In Master kannst du zwischen verfügbaren Porträts, **Nicole · GNM** und **Hybrid** wechseln.
- **Avatar-Training** exportiert Originalaufnahmen als `.bcdataset` für die folgenden optionalen Werkzeuge. Das Live-Studio liest seine eigene `master-motion-*.json`.

## Pakete lokal prüfen

Starte PowerShell 7 im Projektstamm. Node.js muss TypeScript-Dateien direkt laden können. Passe die Pfade an. Verwende nur freigegebene Aufnahmen und private lokale Ordner ohne Links oder Umleitungen. Pakete, extrahierte Medien und Modelle gehören weder ins öffentliche Verzeichnis noch ins Git-Repository.

```powershell
$ziel = Join-Path $HOME 'Downloads/Creator-Zielavatar.bcdataset'
$bewegung = Join-Path $HOME 'Downloads/Creator-Bewegung.bcdataset'
node scripts/avatar/creator-dataset.mjs check "$ziel"
```

`check` prüft ein einzelnes Paket samt SHA-256, auch mit `"$bewegung"` als Argument. Bei zwei Paketen prüft `node scripts/avatar/creator-dataset.mjs check-pair "$ziel" "$bewegung"` zusätzlich die Trennung von Lernen und Validierung. Beide Prüfungen lesen nur. Bei Fehlern abbrechen und die Quellen im Creator prüfen.

## Optionales Mundmodell unter Windows

Exportiere **Zielaufnahmen** mit dem gewählten Porträt als erstem Lernfoto, mindestens einem Lernclip und einem unabhängigen Prüfclip derselben Person. Die Aufbereitung benötigt FFmpeg, ffprobe, Playwright, Chrome (alternativ den Chromium-Pfad in `CREATOR_RENDERER_CHROMIUM`) und die Tracking-Dateien in `public/vendor/master-tracking`. Für den [Mundtrainer](CREATOR_NEURAL_RENDERER.md#mundmodell-unter-windows-mit-einem-befehl) müssen Docker Desktop und das PyTorch-Image lokal vorhanden sein.

```powershell
pwsh -NoProfile -File scripts/avatar/train-creator-mouth.ps1 -Package "$ziel" -Device cpu
```

Für eine eingerichtete NVIDIA-GPU ersetze `cpu` durch `cuda`. Das Skript legt pro Lauf einen neuen Ordner unter `.local/creator-mouth` an. Öffne bei Erfolg das Zielpaket, `Bildvergleich.json` und `Mundmodell.bcmouth` gemeinsam über **Avatar-Training → Datensatz öffnen**. **Am Porträt ausprobieren** zeigt eine statische Vorschau. Prüfe den Mund danach im Sprechtest und aktiviere ihn bei Bedarf separat.

## Experimente ohne automatische Aktivierung

Das **Bewegungsmodell** braucht ein Bewegungspaket mit mindestens zwei Lernclips und genau einem unabhängigen Prüfclip, die Aufbereitung wie oben und `tsx`. Docker und das Mundmodell entfallen. Die Befehle verwenden ein neues Laufverzeichnis und stoppen bei Fehlern.

```powershell
$lauf = Join-Path $HOME ("Creator-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $lauf -ErrorAction Stop | Out-Null
node scripts/avatar/creator-dataset.mjs extract "$bewegung" "$lauf/quellen" &&
  node scripts/avatar/prepare-creator-renderer.mjs "$lauf/quellen/avatar-dataset.json" "$lauf/daten" --motion-only &&
  node --import tsx scripts/avatar/train-donor-dynamics.mjs "$lauf/daten/motion.json" "$lauf/dynamics.json"
```

`enabled` nennt die angenommenen Bewegungskanäle. Für [`dynamics.json`](../../docs/CREATOR_DONOR_DYNAMICS.md) gibt es keinen Import in Master.

| Zweck                 | Einstieg und Grenzen                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RGB und Mehransichten | [RGB-Testlauf](CREATOR_NEURAL_RENDERER.md#separater-rgb-testlauf-für-eine-festgelegte-zielperson) mit Zielpaket, `--appearance` und `creator_neural_renderer.py`. Bewegungspakete sind dafür ungeeignet.                                                                                                                                                                                                                                      |
| Entwickler-Demos      | [Nicole · GNM und Hybrid](../../docs/MASTER_PAGE_GUIDE.md#lokale-entwickler-demos) verwenden lokale Daten. Vor einem Lauf die Docker-Mounts und die Herkunft der Gewichte prüfen.                                                                                                                                                                                                                                                             |
| Stimmen und Diktat    | `start-sarah.ps1` und `windows-voice.ps1` dienen der Sprachausgabe. `start-sarah.ps1 -Gpu` startet Nicoles Stimme (Qwen3-TTS 0.6B, Klon aus `.local/lam-test/sarah/nicole/ref.wav`), ohne `-Gpu` läuft Kartoffel-TinyVoca auf der CPU. Feinanpassung: [voice-nicole](../../avatar-engine/voice-nicole/README.md). `node scripts/avatar/benchmark-speech.mjs --cases .local/speech-cases --check` prüft lokale Diktatdaten ohne Transkription. |
| Rust und Messnetz     | [`train_face`](../../docs/MASTER_PAGE_GUIDE.md#lokales-gesichtstraining) schätzt Gesichtspunkte. [Mesh-QA](creator-mesh-qa/README.md) prüft die Videoanalyse.                                                                                                                                                                                                                                                                                 |

Die früheren LivePortrait-Skripte stehen im [Archiv](../../archive/creator-legacy/INDEX.md). `sync-tracking.mjs` prüft die lokalen MediaPipe-Dateien und lädt fehlende Modelle und Laufzeitdateien beim ersten Start herunter.
