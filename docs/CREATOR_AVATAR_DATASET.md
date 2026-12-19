# Creator: Quelldatensätze für Avatar-Training

Diese Anleitung gilt für die [lokale Creator-Vorschau](MASTER_PAGE_GUIDE.md#creator) unter
`http://betaclaw.localhost:<port>` mit Freigabe durch den Dev-Gateway. Im Demo-Modus, mit
Authentifizierung und in Produktion ist Creator nicht verfügbar. Für Creator 2.0 gilt die
[Anleitung zum Offline-Versuch](../avatar-engine/ehm-3dgs/README.md).

Unter **Creator → Avatar-Training** stellst du Originalaufnahmen für lokale Trainer zusammen. Der
Export startet kein Training und ändert Master nicht. Ein eigenes Porträt kannst du schon in der
[Profilwerkstatt](CREATOR_TRAINING.md) aktivieren und ein Sprachprofil trainieren.

## Quelle und Rollen

Über **Videos hinzufügen** oder **Aufnahmen übernehmen** aus der Profilwerkstatt kannst du bis zu 24
Videos sammeln. MP4, MOV und WebM dürfen je 150 MB groß sein. Identische Dateien erkennt Creator am
SHA-256-Wert. Neue Videos starten mit **Nicht zugeordnet** (`unassigned`) und **Nicht verwenden**
(`off`). Die Rollen und Lernbereiche aus dem Sprachtraining werden nicht übertragen.

Wähle unter **Quelle** die Person und genau eine Rolle pro Video. Für das Zielaussehen müssen auch
die Prüfaufnahmen als **Zielperson** (`target`) bestätigt sein. Für Bewegung sind zusätzlich
**Andere Person** (`other`) und **Nicht zugeordnet** zulässig. Creator prüft die Identität nicht
automatisch.

| Export                           | Lernen                     | Validierung                  | Fotos                  |
| -------------------------------- | -------------------------- | ---------------------------- | ---------------------- |
| **Zielaufnahmen** (`appearance`) | 1–5 Clips (`target`)       | genau 1 Clip (`target-eval`) | optional 1–8 Lernfotos |
| **Bewegungsquellen** (`motion`)  | 1–4 Clips (`motion-train`) | genau 1 Clip (`motion-eval`) | keine                  |

Für den **Bewegungstrainer** brauchst du mindestens **zwei Lernclips**. Für das **Mundmodell** wähle
zuerst in der Profilwerkstatt dein Porträt. Unter **Referenzbilder → Porträt übernehmen** fügst du
es dem Datensatz hinzu. Aktiviere für dieses Bild **Für das Aussehen trainieren**. Creator sortiert
das gewählte Porträt anhand seiner SHA-256-Prüfsumme an die erste Stelle der Lernfotos, auch nach
erneutem Öffnen. Du kannst bis zu acht Referenzbilder insgesamt aufnehmen. Weitere Fotos dienen
zunächst dem Vergleich und bleiben ohne Freigabe beim Export außen vor. Nutze nur Fotos derselben
Person und keine Bilder aus dem Prüfvideo.

## Entwurf und Datensatz öffnen

Creator sichert den Entwurf automatisch in IndexedDB je Master-Persona und Browserursprung.
**Entwurf sichern** funktioniert bereits vor der Materialprüfung und der Exportfreigabe, sobald kein
Vorgang läuft. Warte auf **Entwurf lokal gesichert**. Der Entwurf enthält auch ungenutzte Quellen,
Vergleichsfotos, Rollen, abgeschlossene Messungen, Zeitmarken, Ausschlüsse und die Auswahl. Ein
Ansichtswechsel erhält die Arbeit. Beim Schließen oder Neuladen kann der Browser vor laufender oder
ungesicherter Arbeit warnen. Nach dem Laden musst du die Freigaben erneut bestätigen.

Mit **Datensatz öffnen** lädst du ein vorhandenes `.bcdataset` mit Rollen, Markierungen und
Lernausschlüssen. Bei vorhandenen Quellen fragt der Creator vor dem Ersetzen. Er prüft das gesamte
Paket vor dem Wechsel. Die Bestätigung der Rechte ist kein Bestandteil der Datei. Das Projekt der
Profilwerkstatt (`.bcavatar`) bleibt separat. Das Öffnen eines einzelnen Pakets ersetzt die
bisherige Quellenliste des Avatar-Trainings für beide Exportarten.

Zum Zielpaket kannst du den passenden lokalen Bericht `report.json` auswählen oder ihn über
**Bericht öffnen** nachreichen. Die Kontrolle gleicht die Prüfsummen der Lernvideos, Trainingsfotos
und des Prüfclips in ihrer jeweiligen Reihenfolge ab. Sie zeigt den historischen Lauf. Der Vergleich
prüft weder die Echtheit des Berichts noch eine identische Konfiguration von Ausschnitten und
Training. Berichte ohne diese Prüfsummen lassen sich nicht zuordnen.

Für den **Bildvergleich** wähle zusammen mit dem Datensatz anstelle des einfachen Berichts die
private Datei `Bildvergleich.json`. Unter **Kontrolle** kannst du acht zeitgleiche Bildpaare
durchgehen und beide Ansichten vergrößern. **Zur Aufnahme** öffnet den ursprünglichen Prüfclip. Die
Vergleichsbilder werden weder gelernt noch erneut mit dem Datensatz exportiert.

## Kontrolle und Export

Unter **Kontrolle → Material prüfen** muss für jedes verwendete Video mindestens eine Stichprobe mit
vollständigem Gesicht vorliegen. Bestätige unter **Export** die Rechte und die Trennung von Lernen
und Validierung, bei Zielaufnahmen zusätzlich dieselbe Zielperson. Lern- und Prüfclips müssen
getrennt aufgenommene Originale sein. Ein Ausschnitt, eine andere Kodierung oder eine umbenannte
Kopie ist keine unabhängige Prüfung. Der Export weist identische Dateien sowie identische
nicht-stumme dekodierte Tonspuren zurück, sofern der Browser die Tonspur bereits geprüft hat. Er
kann Ausschnitte oder umkodierte Kopien nicht zuverlässig erkennen. Die Originalclips bleiben
unverändert. Wenn dieselben Aufnahmen für Aussehen und Bewegung verwendet werden, bleibt eine
Prüfaufnahme in **beiden** Datensätzen vollständig vom Lernen getrennt.

Unter **Kontrolle** stellst du auf der Zeitleiste oben den Start und unten das Ende ein. Alternativ
übernimmst du die Videozeit oder gibst Sekunden ein. Wähle einen Balken zum Bearbeiten. Für
Zeitmarken und Lernausschlüsse kannst du die letzte Änderung jeweils rückgängig machen.

Unter **Abschnitte markieren** dokumentierst du Sprechen, Lippenschluss, Blinzeln, Blickwechsel,
Mimik oder Kopfbewegung. Anfang und Ende beziehen sich auf die tatsächliche Videodauer. Der Export
übernimmt bis zu 128 manuelle Markierungen je Clip. Sie steuern weder automatisch das Training noch
teilen sie einen Lernclip in Lern- und Prüfmaterial. Creator leitet aus ihnen keine Gefühle ab.

Unter **Vom Lernen ausschließen** wählst du je Lernclip bis zu 128 Bereiche, die die lokale
Aufbereitung überspringen soll. Der Start ist eingeschlossen, das Ende nicht. Bereiche dürfen sich
nicht überschneiden oder zusammen den ganzen Clip abdecken. Prüfclips bleiben immer vollständig. Vor
dem Wechsel zur Validierung musst du Ausschlüsse entfernen. Das Originalvideo samt Ton bleibt
unverändert im Paket.

## Paket prüfen und entpacken

Bewahre Pakete, Entwürfe, Modelle und Bildvergleiche privat auf. Ein Paket enthält **die
vollständigen Videos samt Ton und gegebenenfalls Originalfotos**. Der Browser prüft die
SHA-256-Werte der Dateien in Blöcken bis 1 MiB. Mit `showSaveFilePicker` schreibt er das geprüfte
Paket in Blöcken bis 1 MiB direkt in die gewählte Datei. Ohne Dateidialog entsteht ein Blob für den
Browserdownload. Die Audioanalyse benötigt weiterhin den ganzen Clip im Speicher.

```powershell
node scripts/avatar/creator-dataset.mjs check DATEI.bcdataset
node scripts/avatar/creator-dataset.mjs extract DATEI.bcdataset NEUER_LOKALER_ORDNER
node scripts/avatar/creator-dataset.mjs check-pair AUSSEHEN.bcdataset BEWEGUNG.bcdataset
```

Der [lokale Prüfer](../scripts/avatar/creator-dataset.mjs) validiert Rollen, manuelle Zuordnung,
Anzahl, Größe und SHA-256 auch beim Entpacken. Er legt keine Dateien an, wenn die erste Prüfung
scheitert, und überschreibt keinen Ordner. Die Paarprüfung weist eine Datei oder bekannte identische
Tonspur zurück, wenn sie in einem Paket zum Lernen und im anderen zur Prüfung dient. Teilkopien
bleiben zusätzlich manuell zu kontrollieren.

## Lokal trainieren

Unter **Export → Erweitert · lokale Trainer** stehen kopierbare PowerShell-Befehle mit den
Voraussetzungen. Führe sie im Projektordner aus. Verwende neue Ausgabepfade und gehe jeweils nur
nach erfolgreichem Abschluss weiter.

### Bewegung

```powershell
node scripts/avatar/creator-dataset.mjs extract "$HOME/Downloads/Creator-Bewegung.bcdataset" "$HOME/Bewegungsquellen"
node scripts/avatar/prepare-creator-renderer.mjs "$HOME/Bewegungsquellen/avatar-dataset.json" "$HOME/Bewegungsdaten" --motion-only
node --import tsx scripts/avatar/train-donor-dynamics.mjs "$HOME/Bewegungsdaten/motion.json" "$HOME/dynamics.json"
```

Der [Trainer](../src/modules/creator/donorDynamics.ts) benötigt je Clip mindestens 16 Messungen und
12 verwendbare Zeitfenster. Der Median des Messabstands darf höchstens 125 ms betragen. `enabled` in
der Konsole nennt die akzeptierten Bewegungen. Master aktiviert `dynamics.json` nicht automatisch.

### Mundmodell und Zielaussehen

```powershell
pwsh -NoProfile -File scripts/avatar/train-creator-mouth.ps1 -Package "$HOME/Downloads/Creator-Zielavatar.bcdataset"
```

Der Windows-Lauf nutzt das lokale PyTorch-Image in Docker und standardmäßig CUDA. Für CPU ergänze
`-Device cpu`. Öffne über **Datensatz öffnen** das Zielpaket zusammen mit `Bildvergleich.json` und
`Mundmodell.bcmouth` aus dem Lauf unter `.local/creator-mouth`. Das Modell enthält private
Mundbilder als JSON (`betaclaw.creator.mouth` v1, höchstens 850 000 Byte). Seine Referenz muss mit
dem SHA-256-Wert des gewählten Porträts, dem ersten Lernfoto, übereinstimmen.

Prüfe die acht Bildpaare. **Am Porträt ausprobieren** öffnet **Profilwerkstatt → Korrekturen →
Mundmodell** mit einer statischen Lächelpose im Vergleich. Starte den **Sprechtest** separat. **Mund
in Master aktivieren** übernimmt das Modell für dieses Porträt der Master-Persona. Ein vorhandenes
Modell kannst du unter **Mundmodell öffnen** direkt einlesen. Dabei entfällt der Abgleich mit dem
Prüfbericht, der Porträtabgleich bleibt bestehen.

Der experimentelle RGB-Trainer verwendet ebenfalls Zielaufnahmen. Die Aufbereitung mit
`--appearance` erzeugt `frames.json`. Für `--mouth-detail` gilt die Standardgröße 512, eine andere
Größe ist unzulässig. Details zur
[RGB-Aufbereitung und Auswertung](../scripts/avatar/CREATOR_NEURAL_RENDERER.md).

## Paketformat und Zeitstempel

Der 8-Byte-Kopf besteht aus ASCII `BCD1` und der Länge des UTF-8-Manifests als 32-Bit-Zahl in
Big-Endian. Das [JSON-Manifest](../src/modules/creator/avatarDatasetFormat.ts)
(`betaclaw.creator.avatar-dataset`, `targetId: project-target`) darf höchstens 1 MiB groß sein. Auf
das Manifest folgen die Originaldateien in derselben Reihenfolge. Die Originaldateinamen werden
nicht in die Metadaten kopiert. Je Clip gilt eine Exportgrenze von 150 MB. Das Manifest enthält
feste Rollen, die manuelle Zuordnung, SHA-256 der Originaldateien und gegebenenfalls einen Prüfwert
für die nicht-stumme Tonspur.

Reine Videoexporte behalten Manifestversion 2. Version 3 ergänzt ausschließlich bei Aussehen das
Feld `photos` mit bis zu acht JPEG-, PNG- oder WebP-Dateien von höchstens 20 MiB je Bild. Ihre Daten
folgen den Videodateien. Die Rolle `train` wird separat registriert, die Rolle `review` ist für
mitgelieferte Vergleichsbilder reserviert und kommt nie in den Lernplan.

Die optionale Clipdiagnose dokumentiert jede ausgewertete Position des Browserrasters inklusive
fehlender, angeschnittener oder ungültiger Gesichtsmessung. Gültige Begrenzungsrahmen und
Augenpositionen verwenden normierte Koordinaten im ungespiegelten Quellbild. Das Raster umfasst
höchstens 720 Positionen. `seekUs` ist die angeforderte Position in Mikrosekunden. `ptsUs` stammt
aus `mediaTime` des angezeigten Bilds und bleibt bei fehlendem Zeitstempel `null`. Nur bei
vollständigen Zeitstempeln hat `timing` den Wert `presented-pts`, sonst `seek-request`. Das Paket
belegt keine Audio-Video- oder Lippensynchronität. Eine native Aufbereitung muss Video- und
Audiotakt aus den Originalstreams lesen und die für ihr Training verwendeten Bilder neu vermessen.
Qualität und Bildrate eines trainierten Renderers brauchen einen eigenen, unabhängigen Test.
