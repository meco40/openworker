# Creator: Quellprüfung und Bewegungsmodell

## Was der Creator misst

Beim Videoscan erfasst der Creator unter anderem die Kopfhaltung und beide Schultern. Der Bericht im **Sprachtraining** zählt erkannte Positionen und Lücken im gesamten Video. Die Auswahl des Lernbereichs ändert diese Zahlen nicht. Für das Sprachtraining gelten eigene Filter für Ton und Mundbewegungen.

Für den **Avatar-Datensatz** speichert `avatarEvidenceFor` die angefragte Position (`seekUs`) und, sofern der Browser den Zeitpunkt des dargestellten Bildes bestätigt, dessen Zeitstempel (`ptsUs`). Sonst bleibt `ptsUs` leer (`null`). Nur bei vollständig bestätigten Zeitstempeln steht im Datensatz `presented-pts`, sonst `seek-request`. Diese Angaben belegen keine Lippensynchronität.

Der Scan liefert zusätzlich interne Angaben zu Gesichtsposition, Mundbreite und Bildrand. Er liest dafür keine Pixelstichproben zur Helligkeits- oder Schärfeprüfung aus. Die Hilfsfunktionen für getrennte Ton- und Bildzeiten (`inspectTrackTiming`, `inspectAvReferences`) werden in Tests verwendet. Die Oberfläche zeigt daraus keine Synchronitätsmessung an.

## Bewegungsdaten lokal prüfen und trainieren

Unter **Creator → Avatar-Training** zwei bis vier unabhängige Videos als **Bewegung · Lernen** und genau ein weiteres als **Bewegung · Validierung** zuordnen. Nur freigegebene Aufnahmen verwenden. **Bewegungsquellen exportieren** erstellt das Paket `Creator-Bewegung.bcdataset`. Der Export ist bereits mit einem Lernclip möglich, der Trainer benötigt mindestens zwei.

Unter **Erweitert · lokale Trainer → Bewegungen trainieren** stehen die Befehle zum Kopieren. Im Projektordner in PowerShell 7 ausführen. Benötigt werden Node.js mit TypeScript-Unterstützung, `tsx`, Playwright, Chrome oder Chromium, FFmpeg mit ffprobe und die lokalen MediaPipe-Dateien. Das folgende Beispiel wählt nur den Mund aus. Den Paketpfad bei Bedarf anpassen.

```powershell
$paket = Join-Path $HOME 'Downloads/Creator-Bewegung.bcdataset'
$lauf = Join-Path $HOME ('Creator-Lauf-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $lauf -ErrorAction Stop | Out-Null
node scripts/avatar/creator-dataset.mjs extract "$paket" "$lauf/quellen"
if ($LASTEXITCODE -ne 0) { throw 'Entpacken fehlgeschlagen.' }
node scripts/avatar/prepare-creator-renderer.mjs "$lauf/quellen/avatar-dataset.json" "$lauf/vorbereitet" --motion-only
if ($LASTEXITCODE -ne 0) { throw 'Bewegungsanalyse fehlgeschlagen.' }
node --import tsx scripts/avatar/train-donor-dynamics.mjs "$lauf/vorbereitet/motion.json" "$lauf/dynamics.json" --focus mouth
```

Das Paket und der Ordner `quellen` enthalten Originalvideos mit möglichem Ton. Beides privat halten. Die lokale Vorbereitung analysiert die Videos erneut. Sie schreibt in `motion.json` pro Clip die Rolle, die Prüfsumme der Quelldatei, gegebenenfalls Lernausschlüsse sowie Zeitstempel und acht normierte Steuerwerte.

- **Mund:** Kieferöffnung, Lippenrundung und Mundbreite.
- **Augen:** linker und rechter Lidschluss. Blickrichtung und Augenbrauen werden nicht gelernt.
- **Kopf:** relative Drehung, Neigung und Rollbewegung. Schulter- oder Körperbewegung sind nicht enthalten.

Identische Quelldateien und exakt wiederholte deutliche Bewegungen mit gleichen Zeitabständen dürfen nicht in beiden Rollen vorkommen. Unterschiedliche Prüfsummen belegen weder unabhängige Aufnahmen noch unterschiedliche Personen. Der Trainer überspringt Messfolgen mit zu großen Lücken oder Lernausschlüssen. Beschreibende Zeitmarken dienen nur der manuellen Prüfung.

## Ergebnis auswerten

Ohne `--focus` prüft der Trainer alle Bewegungen (`all`). Mit `mouth`, `eyes` oder `head` beschränkt er das Lernen auf eine Gruppe. Die Konsole zeigt unter `enabled` die akzeptierten Bewegungen. Die Ausgabedatei `dynamics.json` muss neu sein. Sie enthält Modellgewichte und Messwerte ohne Originalreihen oder Quellenprüfsummen.

Die CLI ruft `trainDonorDynamics` aus `src/modules/creator/donorDynamics.ts` auf. Jeder Lernclip zählt gleich viel. Das Modell schätzt aus drei Beobachtungen die nächste Änderung. Pro Bewegung vergleicht der Trainer die Vorhersage mit dem letzten Wert und mit einer Bewegung bei konstanter Geschwindigkeit. Der Fehler (RMSE, Wurzel aus der mittleren quadratischen Abweichung) muss um **mehr als 3 %** unter beiden Vergleichswerten liegen. Beide Vergleichsfehler müssen über 0,001 liegen. In keinem Prüfclip darf die mittlere quadratische Abweichung gegenüber dem letzten Wert um mehr als 0,000001 steigen. Alle Werte beziehen sich auf normierte Bewegungen. Die Prüfclips entscheiden über die Freigabe und liefern daher keinen weiteren unabhängigen Qualitätstest.

**Creator und Master laden `dynamics.json` derzeit nicht.** Die Funktion `forecastDonorDelta` wird nur in Tests aufgerufen. Sie liefert für freigegebene Bewegungen die geschätzte Änderung für einen einzelnen Schritt. Das Ergebnis lässt sich weder als Sprachprofil (`.bcvoice`) noch als [Mundmodell](../scripts/avatar/CREATOR_NEURAL_RENDERER.md) (`.bcmouth`) importieren.
