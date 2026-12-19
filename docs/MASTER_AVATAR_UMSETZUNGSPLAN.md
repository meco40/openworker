# Master – Umsetzungsplan für einen fotorealistischen, frontal sichtbaren Avatar

Stand 2026-12-17 · **Lokale Master-Vorschau aktiv, Freigabe offen** · Ergänzung zu [Master 2.0](MASTER_2_0.md), insbesondere M4 bis M7

## Creator in der App

Die [Creator-Vorschau](MASTER_PAGE_GUIDE.md#creator) setzt die Entwicklungsoberfläche unter `http://betaclaw.localhost:<port>` und einen an `127.0.0.1` gebundenen Debug-Gateway im Proxy-Modus voraus. Nur wenn `GET /api/config` neben `config` die Freigabe `capabilities.creatorPreview: true` liefert, ist Creator verfügbar. Im Demo-Modus, mit Authentifizierung oder in Produktion fehlt diese Freigabe. Weder URL noch `ui.defaultView` können sie erteilen.

Creator 2.0 wird separat im [Offline-Versuch](../avatar-engine/ehm-3dgs/README.md) geprüft. Die folgenden Abschnitte beschreiben die bisherige Vorschau und ihre Vorversuche. Für archivierte Skripte gilt die [Anleitung zur Wiederherstellung](../archive/creator-legacy/INDEX.md#wiederherstellung).

Der [Creator](MASTER_PAGE_GUIDE.md#creator) verbindet die lokale Referenzanalyse mit dem Hybrid-Renderer von Bild 6. Messdaten aus einer Quelle steuern die Vergleichsvorschau. Manuelle Korrekturen können als lokales Profil in Master übernommen werden. Die OBJ-Ausgabe repräsentiert die geschätzte Gesichtsoberfläche einer einzelnen Messung. Für ein frei drehbares Modell fehlen weiterhin kalibrierte Mehransichten, ein gemeinsames Körper- und Halsrig, räumliche Haare und eine separate Mundhöhle. Die Bewegungsauswertung liefert keine Geometrie für unsichtbare Bereiche.

### Lokales Tonprofil

Creator koppelt gemessene Mundformen an vier Zeitfenster der Tonspur mit jeweils 14 Frequenzbändern und der Hüllkurve. Die lokal gelöste Ridge-Regression hat 61 Eingaben einschließlich Konstante und vier Ausgänge. Die Gewichte stammen nur aus Lernclips. Die Prüfung vergleicht die Steuerwerte mit der bisherigen tonbasierten Hybrid-Steuerung ohne Lautmarken. Freigabe je Ausgang ab 3 % weniger RMSE, mindestens 0,20 Korrelation und mehr als 0,025 Standardabweichung des gemessenen Signals. Beim Kiefer müssen zusätzlich mindestens drei fast geschlossene Messungen vorliegen und der mittlere absolute Fehler dort darf höchstens um 0,02 steigen. Alle Schwellen sind heuristisch. Die Prüfung ersetzt weder einen unabhängigen dritten Clip noch die visuelle Bewertung.

Mit Sarah sind Lautmarken vorhanden. Hier darf das Profil offene Bewegungen höchstens um 0,09 und um höchstens 35 % des Ausgangswerts ändern. Geschlossene Lautkontakte bleiben erhalten. Der Sprechtest nutzt denselben PCM-Takt und dieselbe Hybrid-Komponente wie Master. Augen, Hals, Haare und Oberkörper werden durch dieses Profil nicht trainiert.

## Zielhardware und Speicherbudget

Die Mindestkonfiguration für die lokale App ist eine Grafikkarte mit **12 GB VRAM**. Davon sind **rund 10 GB für die gesamte App** vorgesehen. Das lässt etwa 2 GB Reserve. Avatar, Sprachmodell, Sprachausgabe, Vision und weitere gleichzeitig aktive Funktionen teilen sich dieses Budget. Bei der Auswahl kompakter Modelle zählt der gemessene gemeinsame Spitzenverbrauch einschließlich Kontextspeicher, Texturen und temporärer Puffer.

Für die **Avatar-Darstellung sind vorerst bis zu 8 GB VRAM** zulässig. Das ist ein Entwicklungsbudget. Der gemeinsame Spitzenverbrauch aller Funktionen und die spätere Speicheroptimierung bleiben offen. Für den Avatar sind **Three.js und WebGPU** das Ziel. Die aktuelle Hybrid-Vorschau rendert mit Three.js und WebGL 2.

## Fortschritt und nächste Entscheidung

### Gesichtsnetz und Hals auf Bild 6

Das Netz bindet 478 XYZ-Modellpunkte, 478 zusätzliche Bildmessstellen und ein 8 × 8 großes Halsraster an das kontinuierliche Three.js-Porträt. 451 zusätzliche Gesichtsanker liegen in ausgewählten Dreiecken der MediaPipe-Topologie, mit dichterer Verteilung an Augen und Mund. 27 Suchstellen erweitern die Stirn in Richtung Haaransatz. Die Gesichtsmatrix kompensiert die Kopfrotation. Zwölf geeignete Messungen bestimmen die Neutralform. Die Verschiebungen wirken mit räumlich abfallenden Gewichten auf das Porträt. **Netz anzeigen** zeigt die Steuerpunkte und Kanten. Die im Texturshader dargestellten Lid- und Lippenkonturen können davon abweichen.

Bei detaillierter Erkennung vergleicht der Tracker lokale Bildfenster in zwei Größen mit dem vorigen Bild. Er prüft Struktur, Helligkeitsänderung, Restfehler und Rückwärtsbewegung. Der Hals nutzt das Kinn, die erkannten Schultern und einen Farbvergleich mit den Wangen. Ohne zuverlässige Schultern folgt die Suchregion dem Kinn. Diese Bildstellen liefern zweidimensionale Verschiebungen. Bei fehlender Struktur oder Verdeckung kann das System weder eine Messung garantieren noch jede Fehlzuordnung ausschließen.

Version 2 bleibt mit alten Aufnahmen lesbar. Neu sind optional `camera.calibration.rest` mit 956 lokalen Koordinaten und `detail.surface.xyc` mit 542 Tripeln aus normalisiertem x, y und Konfidenz. Die Reihenfolge ist durch `portrait6Mesh.json` festgelegt. Nach den 478 Zusatzpunkten folgen 64 Halsstellen zeilenweise. Null bedeutet reine Schätzung. `detail.surface.shoulders` enthält bei sichtbaren Schultern zwei XY-Paare. Ohne Zusatzdaten interpoliert die Darstellung, die Messansicht zeigt die vorhandenen Punkte.

Lokale Werkzeuge im Projektverzeichnis, mit vorhandenem Chrome, FFmpeg und ffprobe. Rohdaten bleiben außerhalb von Git. Die Videoscans enthalten Zeitpositionen auf dem 16-kHz-Raster ohne Ton und lassen sich über **Datensatz öffnen** prüfen.

```powershell
node scripts/avatar/scan-hybrid-mesh.mjs --portrait .local/lam-test/result/hybrid.bin src/modules/master/avatar/portrait6Mesh.json
node scripts/avatar/scan-hybrid-mesh.mjs <video1.mp4> .local/scan1.json
node scripts/avatar/scan-hybrid-mesh.mjs <video2.mp4> .local/scan2.json
pnpm exec tsx scripts/avatar/fit-hybrid-surface.ts .local/scan1.json .local/scan2.json src/modules/master/avatar/speechSurface.json
pnpm exec prettier --write src/modules/master/avatar/portrait6Mesh.json src/modules/master/avatar/speechSurface.json
```

In beiden Referenzen wurden 332 von 332 und 336 von 336 Bildern erfasst. Der Median der bestätigten Zusatzpunkte lag bei 413 bzw. 299 im Gesicht und 45 bzw. 21 am Hals. Im normalen HYB2-Sprachbetrieb liefert eine lineare Regression aus Mundöffnung, Rundung, Lächeln und Spreizung kleine zusätzliche Verschiebungen. Trainiert wird auf der Änderung über drei Bildabstände. Beim Test am jeweils anderen Video sank der quadratische Fehler der Gesichtsverschiebungen gegenüber null Zusatzbewegung um 18,5 bzw. 21,9 Prozent. Das misst die Vorhersage aus den im Video erkannten Mundwerten. Die natürliche Wirkung der Sprachausgabe ist damit noch offen. Am Hals stieg der Fehler. Die entsprechenden Sprachgewichte bleiben null. Die Kameramessung und die vorhandene Kopf- und Atembewegung bleiben aktiv.

### Live Motion Studio

In der lokalen Hybrid-Vorschau überträgt die Webcam Kopfhaltung, Blick, Lidschluss, Brauen, Wangen und Mund auf Bild 6. Die ersten zwölf geeigneten Messungen liefern die Neutralpose. Der Abstand der Lider und der inneren Lippen ergänzt die Mimikwerte. Kamera und Gesicht werden ungespiegelt dargestellt. Die Bewegung bleibt innerhalb der Grenzen des frontalen Porträts. Die Erkennung bevorzugt die GPU und kann auf die CPU wechseln. Die Kamera wird mit bis zu 60 Bildern pro Sekunde angefragt. Während eine Messung läuft, werden keine alten Bilder aufgestaut.

Der freiwillige lokale Export im JSON-Format v2 enthält die Kameramaße, eine Mono-Tonspur als PCM16 mit 16 kHz und zeitlich zugeordnete Messungen. Pro Frame gibt es den Sample-Index relativ zum ersten Audioblock, 478 normalisierte XYZ-Punkte, die 16 Werte der MediaPipe-Transformation und 52 benannte Scores einschließlich des Neutralkanals. Der Browser erfasst den Audiozeitpunkt vor der Auswertung und berücksichtigt den Kamera-Zeitstempel, sofern verfügbar. Gerätebedingter Versatz ist am realen Aufbau zu messen. Fehlende Erkennungen bleiben Lücken. Die bisherige Aufnahme im Bewegungseditor verwendet weiter v1.

Am 17.12.2026 wurden mit einer lokalen Aufnahme von 960 Messungen die Blickrichtung, die kontinuierliche Bewegung beider Lider und die Mundwinkel überarbeitet. Bei kleinen Abweichungen folgen die Augen demselben Ziel. Bei einem Zwinkern bleiben die Lider unabhängig. Die Mundkurve und die Breite relativ zur Augenentfernung ergänzen die Smile-Werte. Die Vorschau berücksichtigt auch Kopfverschiebung und Annäherung. Der Hybrid-Renderer arbeitet weiter mit einem frontalen Porträt und Mundreferenzen. Die Zahnansicht ist geschätzt.

Neue v2-Dateien enthalten in `camera.calibration` die Kalibrierung zu Beginn der Aufnahme. Die lokale Analyse überträgt die Messwerte wieder auf das Porträt. Ältere v2-Dateien ohne Kalibrierung verwenden die ersten zwölf geeigneten Messungen als Näherung. Die Analyse gibt keinen Ton wieder. Für das spätere Lernen der Mimik aus Sprache müssen Aufnahme und Auswertung getrennte Beispiele verwenden. Die Live-Kalibrierung verändert keine Modellgewichte. Ein Rendererwechsel zu animierten Gaussian Splats bleibt offen.

### Sarah in Master

Unter dem bisherigen Namen **Sarah** nutzen Master, Creator und die GNM-Textvorschau [Kartoffel-TinyVoca v0.4 von SebastianBodza](https://huggingface.co/SebastianBodza/Kartoffel-TinyVoca-v0.4) mit der deutschen Stimme `s05` ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). Das Startskript prüft die SHA-256-Werte der benötigten Dateien. Der Container hat zur Laufzeit keinen Netzwerkzugang. Er hält die Stimme geladen und wärmt sie vor dem ersten Gespräch auf.

```powershell
# Standard auf der CPU. Optional mit NVIDIA-GPU über -Gpu.
pwsh -File scripts/avatar/start-sarah.ps1
docker logs --tail 1 betaclaw-sarah
Get-Content scripts/avatar/test_sarah.py -Raw | docker exec -i -w / betaclaw-sarah python -B -
```

Bei der ersten CUDA-Initialisierung kann der Start etwa eine Minute dauern. Docker speichert den CUDA-Cache in einem eigenen Volume. Der Dienst startet nach einem Docker-Neustart wieder, sofern er nicht mit `docker stop betaclaw-sarah` gestoppt wurde. In Master die Seite neu laden und unter **Stimme** die Auswahl prüfen. Für eine Probe einen Entwurf schreiben und **Entwurf sprechen** anklicken. Ohne laufenden Dienst bleibt Hedda die deutsche Vorgabe.

Der Gateway prüft über HEAD auf `/__rust/master-preview/voice-sarah` die lokale Verfügbarkeit. POST verwendet dieselbe Herkunftsprüfung, Textgrenze und Sperre wie die Windows-Stimmen. Hedda liefert intern eine Referenz mit Lautzeiten. Der Worker ordnet die Zeitpunkte über den spektralen Verlauf beider Aufnahmen neu zu, entfernt längere Randpausen und gibt nur Sarahs Ton mit angepassten Marken zurück. Das Format bleibt Mono-PCM mit 24 kHz. Die Zeitpunkte sind geschätzt. TinyVoca selbst liefert hier keine einzelnen Viseme.

Am 16.12.2026 benötigte der 4,69-Sekunden-Testsatz mit der früheren Einstellung von acht Syntheseschritten bei warmem Modell im Mittel von vier Wiederholungen 0,17 s auf der RTX 5060 Ti und 0,92 s auf der CPU. Die reine Synthese schließt die Zuordnung der Lautzeiten und den Start des Players aus. Im lokalen Hybrid-Test für Neutral und Lächeln lagen zwischen Start des Testablaufs und Einplanung des Tons etwa 0,92 bis 1,17 s. Beide Durchläufe erreichten 30 Bilder/s und je neun Lippenschlüsse bei M/B/P. Diese Prüfung misst die Bewegung relativ zu den übertragenen Marken. Sie ist keine unabhängige phonetische Auswertung.

### Hybrid mit Oberkörper

**Hybrid HYB2, 16.12.2026** – In Master ist Porträt Nr. 6 mit beiden Schultern und Oberkörper sichtbar. Die Kamera zeigt in den Koordinaten des bisherigen Quadrats den Bereich von y = 54 bis 1398. Ab dem Hals geht die Textur stufenlos in das vollständige Foto über. Kopf, Haare und Oberkörper bewegen sich auf derselben Oberfläche. Die Kamera bleibt frontal. Humanoit ist dafür nicht erforderlich.

Beim erneuten Test mit „Mama bringt frische Brötchen. Paul probiert süße Pflaumen.“ liefen Neutral und Lächeln am lokalen PC mit 30 Bildern/s bei 1024 × 1344. Beim Vergleich mit der gespeicherten HYB1-Probe wurden die Bilder anhand der Audiozeit alle 40 ms abgetastet. Im 288er-Gesichtsausschnitt änderte sich der innere Lippenabstand neutral im Mittel um 1,25 statt 1,67 Pixel, lächelnd um 1,56 statt 1,59 Pixel. In jedem der neun M/B/P-Fenster lag der kleinste Abstand unter 0,5 Pixel. Beim Sprechen und Stoppen erfolgte kein POST an FlashHead. Die optische Bewertung von Augen, Zähnen und Mimik steht aus.

### Frühere Bewegungsproben mit HYB1

**Hybrid, zweite Bewegungsprobe vom 16.12.2026** – Im direkten Vergleich bevorzugt der Nutzer Hybrid knapp im Ruhebild und FlashHead deutlich beim Sprechen. Porträt Nr. 6 und die trainierten Gewichte bleiben erhalten. Die neue Steuerung glättet die Lautübergänge auf der Audiozeitachse, behandelt den Lippenschluss bei M/B/P separat und richtet die inneren Lippenkanten vor dem Mischen aus. Die oberen Schneidezähne folgen dem Oberkiefer. Unterlippe und Mundwinkel begrenzen den sichtbaren Ausschnitt. Beim Sprechen reagieren nun auch Brauen, Blick, Lider und Wangen. In Sprechpausen kann der Avatar blinzeln.

Mit dem identischen Ton des unten dokumentierten Satzes „Mama bringt frische Brötchen. Paul probiert süße Pflaumen.“ ergaben sich folgende Werte im 288 × 288 Pixel großen Gesichtsausschnitt.

| Messung in Pixeln                                     | FlashHead | Hybrid vorher | Hybrid jetzt |
| ----------------------------------------------------- | --------: | ------------: | -----------: |
| Mittlere Änderung der Lippenöffnung je 40 ms, neutral |      1,38 |          2,47 |         1,69 |
| Mittlere Änderung der Lippenöffnung je 40 ms, Lächeln |      1,68 |          2,63 |         1,58 |
| Maximale Lippenöffnung, neutral                       |     10,71 |         13,33 |        10,80 |
| Bewegung der Brauen relativ zu den Augen, neutral     |      7,01 |          1,05 |         4,58 |

MediaPipe misst den Abstand der inneren Lippenkanten. Die mittlere absolute Änderung berücksichtigt die Sprechabschnitte ohne die lange Satzpause. Die Brauenbewegung entspricht der Differenz zwischen dem 95. und dem 5. Perzentil des mittleren Abstands beider Brauen zu den äußeren Augenwinkeln. In beiden neuen Durchläufen schlossen die Lippen in allen neun M/B/P-Zeitfenstern. Auch der zweite Satz mit O und U lief bei 1024 × 1024 mit rund 30 Bildern/s auf diesem PC. Neutral bleiben die Lippenbewegungen schneller und die Mundbreite variiert weniger als bei FlashHead. Die Messung belegt weder gleichwertige Zahn- und Augenwirkung noch die Natürlichkeit anderer Sätze.

**Hybrid-Test vom 16.12.2026** – In Master ist zusätzlich `/?view=master&avatar=hybrid` verfügbar. Der Test verwendet das bereits für FlashHead kalibrierte frontale Porträt Nr. 6. Die Auswahl der bisherigen Standardansicht bleibt erhalten. Der Browser bewegt eine zusammenhängende, mit dem Porträt texturierte Oberfläche mit angenäherter Tiefe. Er berechnet Kopf, Kinn, Wangen und Schultern in Three.js und nutzt vier registrierte Lidstellungen. Das ist eine frontale Ansicht mit begrenzter Drehung. Ein frei drehbarer 3D-Kopf und ein Ganzkörpermodell bleiben offen.

### Lokales Modell und Training

Das Paket `.local/lam-test/result/hybrid.bin` (HYB2, 2.360.351 Bytes) enthält vier Lidstellungen, zwölf Mundreferenzen, Gewichte, Verschiebungsfelder und das vollständige Porträt. Der Gateway liefert es nur lokal bei gleicher Herkunft. Bilder, Archiv und Gewichte bleiben privat. Die Lautzeiten der lokalen Windows-Stimme und der Pegel des 24-kHz-Signals steuern Öffnung, Rundung, Zahnansicht, Lächeln, seitliche Dehnung und Oberlippenhebung. Die Web-Audio-Uhr bestimmt die Pose. Ein kleines Netz mischt die Referenzen und steuert ihre räumliche Verformung im Shader. Der Browser verwendet Three.js und WebGL 2 ohne Videowiedergabe. Bei weniger als 26 Bildern/s über 48 Bilder kann die Auflösung proportional auf 768 × 1008 und 512 × 672 sinken. Ältere HYB1-Pakete behalten die quadratische Kamera.

`scripts/avatar/train-hybrid.py` verwendet aus dem lokalen `AvatarBench512.zip` den Referenzencoder und das Verschiebungsnetz von `Hybrid` sowie `warp`. Der eigene Mischer hat sechs Eingänge und 60 Ausgänge. Nur der Mundbereich (176 × 176) wird trainiert. Für die Wiederholung im vorhandenen Container dient `/data/portrait6/hybrid` als Arbeitsverzeichnis. Dort liegt das entpackte Verzeichnis `AvatarBench512`. Die bisherigen Daten liegen in `../motion/rest.bin`, `../motion/neutral/` und `../motion/smile/`. Unter `pro6/` liegen drei mit FlashHead Pro aus `../face.png` mit Seed 42 erzeugte RGB-Aufnahmen (de, smile, en, je 512 × 512 bei 25 Hz) und ihre durch `measure-flashhead.ps1` gemessenen `tr-*/landmarks.json`. Die Auswahl der Referenzen, die Lippengeometrie im Shader und die Beschriftungen gelten nur für diese Aufnahmen. `wide.jpg` stammt aus dem vollständigen Original von Bild 6.

```powershell
$portrait = '.local/lam-test/history/2026-12-16-flashhead-01/portrait6'
ffmpeg -v error -i .local/lam-test/reference.png -vf scale=1484:-2:flags=lanczos -frames:v 1 -q:v 1 -pix_fmt yuvj444p "$portrait/hybrid/pro6/wide.jpg"
Copy-Item scripts/avatar/train-hybrid.py "$portrait/hybrid/"
docker exec -w /data/portrait6/hybrid master-flashhead-01 python -Bu train-hybrid.py
```

Der Lauf schreibt `pro6/check.png` (jeweils Ziel über Rekonstruktion) und `pro6/hybrid.bin`. Erst nach Sichtprüfung das Paket nach `.local/lam-test/result/hybrid.bin` übernehmen. 322 Trainingsbeispiele umfassen 48 beschriftete Lite-Bilder und 274 registrierte Pro-Bilder. Auf 104 zurückgehaltenen Bildern mit geöffnetem Mund aus der englischen Pro-Aufnahme sank der gewichtete mittlere absolute Farbfehler von 0,0806 (HYB1) auf 0,0552 (HYB2). Auf sechs älteren Lite-Prüfbildern stieg er von 0,0248 auf 0,0303. Der Vergleich nutzt die aus den Bildern abgeleiteten Steuerwerte, bei HYB1 nur die ersten vier. Er bewertet die Rekonstruktion des Mundbereichs vor der zusätzlichen Lippenregistrierung im Shader. Er misst weder die Zuordnung von Audio zu Lauten noch die Natürlichkeit der Animation.

**Frühere Prüfung mit HYB1 in Master** – Neuer Entwurf „Mama bringt frische Brötchen. Paul probiert süße Pflaumen.“ in Chrome mit deutscher Windows-Stimme, Neutral und Lächeln, jeweils 5,13 s identisches PCM, 1024 × 1024 bei rund 30 Bildern/s. Je neun Zeitfenster für M/B/P enthielten laut MediaPipe mindestens ein Bild mit geschlossenem Mund (Lippenabstand höchstens ein Pixel im 288er Ausschnitt). Grundlage sind die tatsächlichen Zeichenzeitpunkte relativ zur Web-Audio-Uhr und die Sprachmarken derselben Stimme. Eine unabhängige phonetische Prüfung steht aus. Der Abbruch funktionierte, der Entwurf blieb erhalten, keine Nachricht und kein FlashHead-Renderauftrag wurden gesendet. Ein weiterer Durchlauf auf demselben PC mit erzwungenem SwiftShader und „Prima! Uwe und Oma holen rote Rosen.“ erreichte bei 768 × 768 rund 28 Bilder/s. Die Ergebnisse sind lokale Messungen. Sichtbar bleiben teils weiche Übergänge bei schnellen Lautwechseln, eine begrenzte Zahnansicht und wenig unabhängige Augenmimik.

**Weitere Ansichten** – Neben Hybrid ist FlashHead Lite mit dem frontalen Porträt Nr. 6 verfügbar. LAM mit AvatarZ und die Standardansicht bleiben auswählbar. LAMs Detailmodell wurde mit vier Referenzvideos nachtrainiert. Gesichtsform, Augen und Farben des 3D-Kopfs sind anhand der Porträts kalibriert. Die Übertragung der aufgezeichneten Mimik ist eine separate Bewegungsprobe. Frei erzeugte persönliche Mimik, individuelle Zahnform und unabhängige Lautzeitmessung bleiben offen. [Messprotokoll](#messprotokoll) · [Vergleichskandidaten](#vergleichskandidaten) · [Reihenfolge](#erste-lieferung--persönlicher-assistent)

**Nutzerentscheidung vom 16.12.2026** – Der sprechende Avatar verwendet Porträt Nr. 6. Die Pro-Demo mit leichtem Lächeln (Nr. 10) dient als visueller Maßstab. „Master / persönlich“ scheidet wegen deutlich sichtbarer KI-Artefakte aus. Messwerte und Vergleichsaufnahmen stehen unter [Videorealismus im Gespräch](#videorealismus-im-gespräch).

**Lokaler Gesprächsmodus** – Auf `betaclaw.localhost` im Windows-Entwicklungsbetrieb liefert die bestehende Vorschau unter `/__rust/master-preview/flashhead` nur bei lokalem Zugriff und gleicher Herkunft Daten. Voraussetzung sind die LAM-Vorschau und der vorbereitete Docker-Container `master-flashhead-01` mit dem Verzeichnis `.local/lam-test/history/2026-12-16-flashhead-01` als `/data`. Der Gateway startet bei Bedarf den Container und den Prozess aus `scripts/avatar/flashhead_live.py`. Dieser nutzt die vorhandenen Gewichte, `input.png` und die CUDA-Graph-Klasse aus `pro-motion/flashhead_pro.py`. Nach 180 Sekunden ohne Auftrag endet der Modellprozess.

Die lokale Stimme liefert pro fertiger Antwort 24-kHz-PCM. Der Gateway überträgt pro Block 23.040 Samples per Standardeingabe. FlashHead Lite mit vier Schritten erzeugt daraus jeweils 24 neue Bilder mit 512 × 512 Pixeln. Das Canvas folgt der Web-Audio-Uhr mit 80 ms Bildversatz. Nach dem ersten fertigen Block startet der Ton mit 320 ms Vorlauf, bei mehr als 23.040 Samples mit 480 ms. Bei Stopp verwirft der Browser die ausstehenden Bilder und setzt die Ruhebewegung fort. Die GPU bearbeitet jeweils einen Gesprächsverlauf. Zwei gleichzeitige Sprecher in verschiedenen Tabs sind nicht unterstützt.

**HD-Porträt Nr. 6 vorbereiten.** Im Projektverzeichnis einmal `pwsh -NoProfile -File scripts/avatar/prepare-flashhead-portrait.ps1` ausführen. Das Skript prüft die SHA-256-Summen von `.local/lam-test/reference.png` und dem bisherigen `input.png`. FFmpeg erzeugt direkt aus dem Original zwei lokale Dateien unter `portrait6/` im FlashHead-Verzeichnis. Das Original und die bisherige Eingabe bleiben erhalten. Der nächste Workerstart übernimmt die Dateien. Fehlt `face.png`, bleibt der bisherige Modus mit 512 Pixeln aktiv. Bei einer fehlerhaften Zuordnung bricht der Worker ab.

Das Modell erhält über `face.png` einen Ausschnitt von 2320 × 2320 Originalpixeln auf 512 × 512 Pixeln. Der Abstand zwischen den Iriszentren steigt von rund 70 auf 112 Pixel. Die Ausgabe des Modells deckt im 1024 × 1024 Pixel großen `portrait.png` ein Quadrat von 655 Pixeln ab Position (181, 153) ab. Der Worker misst die Bewegung am Haaransatz und an beiden Schläfen mit optischem Fluss. Diese Bewegung setzt sich bis zum Scheitel und in den seitlichen Haaren fort und klingt zu den Spitzen und zum Kragen hin ab. Auch der Übergang zwischen Gesicht und Porträt bewegt sich mit. Nur die fertigen JPEGs gelangen über die bisherige Verbindung zur App.

**Ruhebewegung und Sprachwechsel.** Beim Öffnen liefert ein stiller Block für HD mit Seed 2 vier aufeinander ausgerichtete Lidstellungen (Index 20 bis 23). Bei der breiten 512er-Eingabe sind es 17, 19, 20 und 21 mit Seed 42. [flashHeadMotion.ts](../src/modules/master/avatar/flashHeadMotion.ts) verwendet den Rust-Bewegungsplan aus `motion.json` und die bestehende Steuerung aus `lamMotion.ts`. Kopf, Haare, Hals und Schultern liegen auf einem gemeinsamen WebGL-Gitter mit angenäherter Tiefe. In Ruhe, beim Zuhören und beim Nachdenken laufen Atmung, Haltung und Lidschlag im Browser weiter. Ohne WebGL 2 oder bei reduzierter Bewegung bleibt der Lidschlag erhalten. Ausgeblendete Tabs pausieren die Ruheanimation. Die frühere Begrenzung auf sechs Blöcke entfällt. Während des Tonvorlaufs geht die Pose zur Ausgangslage zurück. Ab dem ersten Sprachbild zeichnet ausschließlich FlashHead die neuen Bilder aus der laufenden Antwort (Seed 42 bei hörbarem Startblock). Nach einem Workerwechsel die Ansicht neu laden, damit alte Lidstellungen verworfen werden.

**Prüfung der Haare und Ruhebewegung am 16.12.2026.** Für denselben PCM-Entwurf in Neutral, Auto und Lächeln wurden je 144 Bilder mit der Ausgangsaufnahme verglichen. Die größte vertikale Abweichung zwischen Scheitel und Haaransatz fiel von 18 auf 1 Pixel. Gemessen wurde die Verschiebung zweier Bildausschnitte über normierte Kreuzkorrelation im Suchradius von 40 Pixeln. Einzelne Strähnen und starke Drehungen sind damit nicht geprüft. In 42,5 Sekunden Ruhe lieferte der Worker einen Block. Unter 896 Stichproben waren neun getrennte Lidschlüsse. Ab Sekunde 30 bewegte sich der Scheitel über 15 Pixel horizontal und der Kragen über 6 Pixel vertikal. Nach dem Stopp setzte die Ruhebewegung wieder ein. Im abschließenden Test blieben die geplanten Tonblöcke in allen drei Modi sowie bei 13,99 Sekunden Sprache lückenlos. Lokale Nachweise unter `portrait6/motion/` in `speech-stats.json`, `idle-stats.json`, `final-live.log` und `final-long.log`.

**Früherer HD-Vergleich am 16.12.2026 vor der neuen Ruhebewegung.** Schon die reine Rekonstruktion des bisherigen Bildausschnitts durch den internen Bildcodec verformte die Pupillen. Auch Porträt Nr. 11 zeigte bei gleicher Gesichtsgröße den Fehler. Alle sechs gehaltenen HD-Bilder im Canvas entsprachen pixelgenau den dekodierten JPEGs. Im Vergleich mit den früheren App-Ausgaben lag die Augenpartie in Ruhe bei 132 von 136 auswertbaren Bildpaaren näher an der Vorlage. Für denselben gesprochenen Satz waren es 80 von 82 bei Neutral, 90 von 94 bei Auto und 84 von 91 bei Lächeln. Verglichen wurde die mittlere normierte Korrelation beider Irisbereiche mit der bisherigen Eingabe, jeweils 11 × 11 Pixel auf das 512er-Raster gebracht, mit bis zu vier Pixeln Versatz. Bildpaare mit einem Blinkwert ab 0,20 sowie der stumme Sprachauslauf blieben außen vor. Die Messung erfasst weder die Blickrichtung noch die Natürlichkeit des Lidschlusses.

Im HD-Browserlauf zeichnete das Canvas je Modus 144 Bilder einschließlich Auslauf. Bei allen sechs M/B/P-Marken erreichte der Lippenspalt im selben Messfenster wie beim früheren Lauf höchstens einen Pixel. Die mittleren Lächelwerte betrugen 0,009 für Neutral, 0,092 für Auto und 0,126 für Lächeln. Im längeren Versuch mit 13,99 Sekunden Ton plante der Browser 15 Tonblöcke lückenlos und zeichnete 360 Bilder. Ein separater Abbruch stellte das gesicherte Porträt pixelgenau wieder her. Lokale Nachweise unter `portrait6/` in `paired.json`, `capture.log`, `app.log` und `long.log`. Große Kopfdrehungen und längere Gespräche bleiben offen.

**Steuerbares Lächeln im Gespräch.** Wenn im selben Verzeichnis `study2/graph4.rgb` vorliegt, meldet der lokale Gateway `x-master-expression: smile`. Der optionale Header `x-master-smile` gibt je Sprachblock einen ganzzahligen Zielwert von 0 bis 10 an. Der bisherige Binärinhalt und die Prüfung des Sitzungsinhabers bleiben erhalten. Nur die interne Pipe kombiniert den Wert mit dem Reset-Bit. Der Worker liest beim ersten Lächeln zwei Kalibrierbilder des früheren Lite-Laufs mit Porträt 6 (Index 0 und 158, 512 × 512 RGB), prüft die gemeinsame SHA-256-Summe und berechnet einmalig die Differenz ihrer Referenzkodierungen. Die Stärke steigt oder sinkt über die drei neuen Zeitabschnitte je Block. Der Verlauf mit Zwischenwerten 0,45 und 0,94 orientiert sich am Anstieg der Mundwinkel in der Nahaufnahme zwischen 11,2 und 12,0 Sekunden. Die Stimme bleibt unverändert. Jeder neue Turn setzt den Ausdruck zurück.

Im HD-Modus schneidet der Worker die beiden Kalibrierbilder passend zum Gesicht aus und gewichtet die Differenz im unteren Gesicht stärker. Die App generiert alle Sprechbilder neu. Die Blender-Maske aus der Bewegungsprobe wird nicht gerendert. Der Eingriff kann weiterhin Augen und Kopfhaltung beeinflussen. Auto nutzt eine kurze Liste deutscher und englischer Satzanfänge und lässt die Verstärkung nach dem Einstieg auslaufen. Neutral verwendet nur die Audioansteuerung. Die manuelle Auswahl wirkt bis zum Umschalten oder Verlassen der Ansicht.

**Lokale Abnahme der Mimik.** Im Ordner `emotion/` des FlashHead-Versuchs liegen der Browserlauf und die Messwerte für „Prima, ich freue mich, dass du heute bei mir bist!“. Pro Modus wurden sechs Blöcke mit je 24 JPEGs einschließlich Auslauf erzeugt. Die 114.228 PCM-Samples waren in allen drei Durchläufen identisch. Der über 119 Bilder während der Tonspur und beide Mundwinkel gemittelte MediaPipe-Wert für Lächeln betrug 0,032 für Neutral, 0,121 für Auto und 0,165 für Lächeln. Für alle sechs SAPI-Marken der Gruppe M/B/P betrug der kleinste vertikale Abstand der Lippenpunkte 13 und 14 höchstens einen Pixel im 288er-Gesichtsausschnitt (Lautdauer ±40 ms, 80 ms Bildversatz). Das ist eine einzelne Stichprobe. Sie belegt weder Zahnform noch subjektive Natürlichkeit. Der Entwurf blieb ungesendet. Stopp während der Wiedergabe wurde separat ausgelöst.

Prüfung mit vorgegebener Chatantwort, synthetisierter lokaler Stimme und echter GPU. Der Browser plante alle sechs Tonblöcke der 4,85 Sekunden langen Antwort lückenlos. Abbruch und Moduswechsel wurden separat geprüft. Der Lauf erreicht 25 Sollbilder/s. Die Mindestanforderung von 30 Bildern/s, die Qualität der Augen beim Blinzeln und die Pro-Qualität bleiben offen.

| Bereich                      | Was belegt ist                                                                                          | Was zur Abnahme fehlt                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| A0/A1 · Vergleich und Kamera | Weiterer Bildausschnitt mit identischem Bewegungsplan in vier Fenstergrößen geprüft.                    | 30 s Zuhören mit Denkpause, Kameramatrix bei Maus, Touch und Größenwechsel prüfen.                         |
| A2 · Augen                   | 3.000 volle Lidschlüsse in der Simulation. Blickrichtung beider Augen an 54 gerenderten Posen geprüft.  | Absolute Zielgenauigkeit und natürlicher Blickkontakt beim Wechsel zwischen Zuhören, Denken und Sprechen.  |
| A3/A4 · Körper und Reaktion  | Atmung, zehn simulierte Zustandsfolgen und ein vollständiger Testdialog in der Master-Vorschau geprüft. | Haar- und Halsübergänge, zehn freie Gesprächsfolgen mit Unterbrechungen und korrigierter Vorliebe.         |
| A7 · Sprache                 | 31/31 markierte Lippenkontakte. In Phase 5 nach Stopp in 83 ms geschlossen, in Phase 4 nach 101 ms.     | Unabhängige Lautzeitmessung, weitere Abbrüche, freier Dialog und einheitliche Stimme.                      |
| R8/A8 · Integration          | Windows-Entwicklungsvorschau auf der RTX 5060 Ti. Bisheriger Avatar bleibt auswählbar.                  | 30 unterschiedliche Bilder/s im Gespräch, fünf Minuten Dialog, 30 Minuten Belastung und Wiederherstellung. |
| A5/A6/A9 · Personalisierung  | Persönliche Korrektur für Lächeln und Brauen trainiert. Aufgezeichnete Mimik separat abspielbar.        | Freie, situationsabhängige Mimik beim Sprechen und Zuhören mit unabhängigen Sitzungen prüfen.              |

## 1. Ziel und Entscheidungen

**Priorität 1 ist ein glaubwürdiges Gespräch.** Ein persönlicher Assistent mit wiedererkennbarem Charakter und Gedächtnis erscheint frontal vom Kopf bis zum oberen Brustkorb. Gesicht, Hals und Schultern wirken in Ruhe, beim Zuhören und beim Sprechen wie in einem Videoanruf. Ziel sind 30 FPS und die exakte Identität des Referenzporträts.

Die erste Version verbindet natürliche Augen- und Kopfbewegungen, dezente Atmung, situationsgerechte Mimik und lippensynchrone Sprache. Sie muss ohne Webcam, sichtbare Hände oder sprachliche Einwürfe überzeugen. Die Arbeitspakete beschreiben auch spätere Ausbaustufen. Für die Freigabe der Basis gilt Abschnitt 6.

### Was zur Basis gehört

Eine Funktion gehört in die erste Lieferung, wenn ihr Fehlen ein normales Gespräch sichtbar oder hörbar unglaubwürdig macht, den persönlichen Bezug bricht oder einen sicheren Betrieb verhindert. Bei Qualitätsproblemen zuerst die konkrete Szene reproduzieren und die kleinste wirksame Änderung im selben Gespräch prüfen.

| Bereich     | Erste Lieferung                                                                                          | Später                                                                              |
| ----------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Erscheinung | Eine stabile Identität, ein Oberteil, ein Hintergrund, feste Frontansicht                                | Varianten, zusätzliche Perspektiven für Gesten, individuelle Gestaltung             |
| Bewegung    | Blickkontakt, natürliche Blickpausen, Blinzeln, Mimik, Kopf, Atmung und Schultern                        | Webcamsteuerung, Hände, Arme und Körperkontakte                                     |
| Gespräch    | Zuhören, Nachdenken, Antworten und Unterbrechen mit fließenden Übergängen                                | Zuhörlaute, proaktive Gespräche und eigene Mimik für einzelne Tätigkeiten           |
| Charakter   | Ein konsistenter Grundton, passende Reaktionen und korrigierbare Vorlieben                               | Mehrere Persönlichkeitsprofile und Regler für Ausdrucksstärke                       |
| Sprache     | Eine wiedererkennbare Stimme für DE/EN, präzise Lippenbewegungen und gemeinsamer Text- und Sprachverlauf | Eigene Stimmtrainings und zusätzliche Stimmvarianten                                |
| Technik     | Ein lokal geprüfter Renderer, bestehender ModelHub, einfache Rückkehr zur Vorversion                     | Modellbibliothek, Trainingsstudio, weitere Anbieter und umfassende Modellvergleiche |

### Produktentscheidungen für das Gesamtziel

- **Darstellung** – Nur auf der Master-Seite sichtbar, am Desktop etwa ein Drittel der Breite. Solange BetaClaw geöffnet ist, darf der Assistent im Hintergrund aktiv bleiben. Beim Seitenwechsel Rendering pausieren, Medienzugriffe beenden und Aufgaben im Rust-Dienst weiterführen. Den bisherigen angehefteten Avatar für dieses Profil deaktivieren. Kein Desktopfenster und kein Autostart.
- **Gespräch** – Freier Wechsel zwischen Text und Sprache im selben Verlauf, Deutsch und Englisch mit einer wiedererkennbaren, trainierbaren Stimme. Vom Ende der Nutzeraussage bis zur ersten hörbaren Antwort maximal drei Sekunden im normalen Gespräch. Kurze Zuhörlaute separat erfassen.
- **Persönlichkeit** – Ausdrucksstärke je Persönlichkeit einstellbar. Master merkt sich korrigierbare Vorlieben. Änderungen des Grundcharakters und alle Trainingsläufe werden manuell ausgelöst. Proaktive Gespräche erhalten konfigurierbare Grenzen.
- **Betrieb** – Langfristig muss der gesamte Kernbetrieb lokal funktionieren. Auch einen lokalen ModelHub-Pfad, lokale Spracherkennung und Sprachsynthese mit abgeschaltetem Netzwerk testen. Einmaliges Cloud-Training ist eine Option. Laufende externe Betriebskosten auf insgesamt 10 € je Monat begrenzen. Dieses Limit erteilt keine Zahlungsfreigabe. Vor kostenpflichtigen Aufträgen den Höchstbetrag einschließlich Reservierungen prüfen und bei unklaren Kosten lokal bleiben.
- **Rechte** – Zunächst privat, spätere kommerzielle Nutzung offenhalten. Für jede Modellversion die Herkunft der Gewichte, Daten und abgeleiteten Artefakte festhalten. Kandidaten mit eingeschränkten Rechten austauschbar halten.
- **Erstellung und Budget** – Für die einmalige Avatarerstellung sind mehrere Stunden akzeptabel. Vorverarbeitung, Training und Export getrennt messen. Das einmalige Gesamtbudget für Entwicklungsexperimente und Training beträgt höchstens 25 € inklusive Nebenkosten. Separat gilt die laufende Grenze von 10 € monatlich. Kosten lokal protokollieren und vor jeder Buchung das Restbudget prüfen. Keine automatische Zahlungs- oder Uploadfreigabe.

### Technische Leitplanken

- Mausrotation entfernen. Als Gestaltungsvorschlag auch Zoom per Rad und Touch entfernen, damit der Ausschnitt reproduzierbar bleibt und die Seite normal scrollt. Bestehende Studio-Vorschau separat behandeln.
- Gesichtszüge, Hautstruktur, Augenfarbe und Haare des Referenzporträts exakt erhalten. Im späteren Ausbau nur das Oberteil wechseln lassen. Austauschbare Hintergründe getrennt vom Körper darstellen. Bestehende GLB-Profile erhalten.
- Zuerst lokal auf der RTX 5060 Ti mit 16 GB entwickeln. Keine Miet-GPU, kein externer Bilddienst und kein zusätzliches LLM für die Bewegung einplanen, solange die lokalen Messungen keinen konkreten Engpass zeigen.
- Rust bleibt zuständig für Sitzungen, Zustände, Modellverwaltung und Freigabe. WebGL, Audiozeit und Darstellung bleiben im Browser. React erhält nur Bedienelemente und Status, keine Aktualisierung pro Bild.
- Zuerst vorhandene Systeme gegen das bestehende Porträt testen. Nur nachgewiesene Lücken selbst entwickeln. Vor größeren Trainingsläufen eine prüfbare Sequenz mit Augen, Atmung und Haltung liefern.

Alle folgenden Grenzwerte sind vorgeschlagene Projektziele. Sie werden im ersten Vergleich dokumentiert und sind keine bereits erzielten Messergebnisse.

## 2. Ausgangslage und Risiken

| Vorhandener Baustein                                                                                                                                                             | Konsequenz für die Umsetzung                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Three-Laufzeit](../src/modules/master/components/master-face-three/useMasterFaceThreeRuntime.ts) steuert Kamera, Skelett, TalkingHead und Audio                                 | Kamerabewegung von der Pose trennen. Jede Bewegung pro Bild nur einmal anwenden.                                                                                                                                |
| [Porträt-Shader](../src/modules/master/components/master-face-three/portrait.ts) verwendet zwei Texturen mit jeweils 81 Posen                                                    | Die Augenregion interpoliert Lidschluss und Brauen. Eigenständige Irisbewegungen müssen sichtbar darstellbar werden.                                                                                            |
| [Kalibrierung](../scripts/avatar/train-portrait.mjs) passt Lidschluss, Lächeln und Kiefer an                                                                                     | Als Vergleich behalten. Diese Kennlinien lernen keine zeitlichen Abläufe.                                                                                                                                       |
| [Gespräch](../src/modules/master/components/MasterConversation.tsx) mit Diktat in den Entwurf, automatischem Vorlesen bei lokaler Stimme und stummer Antwortreaktion             | Bei Browser- und Serverstimmen bleibt Vorlesen manuell. Während der Wiedergabe ist die Diktattaste gesperrt. Ein durchgängiger Sprachdialog mit Unterbrechung per Sprache bleibt offen.                         |
| [Rust-Sprachausgabe](../rust/crates/betaclaw-gateway/src/families/master/speech.rs) und [PCM-Wiedergabe](../src/modules/master/voice/pcm/output.ts) mit 24 kHz                   | Rust puffert die Synthese vollständig. Der Browser liest die ganze Antwort vor dem Abspielen. [Browserstimmen](../src/modules/master/voice/browserVisemes.ts) liefern je nach System nur geschätzte Lautzeiten. |
| [Studio-Aufnahme](../src/modules/master/training/pairedCapture.ts) und [Tracking-Worker](../src/modules/master/training/tracking.worker.ts)                                      | Vorhandene Zeitstempel und 478 Gesichtspunkte übernehmen. Schulter-, Blick- und Qualitätsdaten gesondert prüfen.                                                                                                |
| [Rust-Gestentraining](../rust/crates/betaclaw-gateway/src/families/master/training/model/neural.rs) und [CPU-Experiment](../rust/crates/betaclaw-gateway/examples/train_face.rs) | Gestenauswahl weiterverwenden. Das CPU-Modell für 16-kHz-Audio und 478 Punkte dient als Vergleich. Im bisherigen unabhängigen Versuch war sein Fehler höher als beim Mittelwert.                                |

**Größtes Risiko** ist die sichtbare Umsetzung korrekter Bewegung. Ein einzelnes Foto enthält keine vollständigen Informationen über verdeckte Augenbereiche, Zähne, Mundinnenraum oder seitliche Haarpartien. Eine fehlerhafte Darstellung wird durch mehr Trainingsclips allein kaum besser. Deshalb werden Renderer und Bewegungsmodell getrennt getestet.

## 3. Ablauf und Zuständigkeiten

### Empfohlener Aufbau für den ersten Prototyp

- **Bild** – Mit LAM-20K aus dem Referenzfoto einen Kopf aus räumlichen Farbpunkten (3D Gaussian Splatting) erzeugen. AvatarZ als Referenz für die Browserdarstellung verwenden. Zuerst prüfen, ob der eigene Export mit FLAME und den benötigten ARKit-Kanälen funktioniert. Hals, Haare, Kleidung und Schultern bei Kopfneigung und Atmung separat beurteilen. Ein funktionierender Beispielkopf allein reicht für die Auswahl nicht aus.
- **Verhalten** – Rust plant Blick, Blinzeln, Mimik, Kopfhaltung und Atmung auch während der Wartezeit auf das Antwortmodell. Der Browser interpoliert die zeitgestempelten Bewegungen zwischen den Vorgaben. Zunächst Regeln verwenden, damit sich der Nutzen späterer Trainingsläufe messen lässt.
- **Sprache** – Wav2ARKit erhält denselben Audiostrom wie die Wiedergabe. Die 52 ARKit-Werte auf die tatsächlich unterstützten Gesichtskanäle abbilden. Für den Mund hat die Artikulation Vorrang. Den Blick weiterhin unabhängig steuern. MuseTalk nur bei sichtbaren Artikulationsfehlern trotz korrekter Zeitsteuerung vergleichen.
- **Persönlichkeit** – Der bestehende ModelHub liefert die Antwort. Optionale Hinweise zu Stimmung und Intensität dürfen die Grundmimik beeinflussen. Fehlen sie, bleibt der Ausdruck passend zum Gesprächszustand. Kein zusätzlicher Modellaufruf pro Bewegung.

### Ablauf im Gespräch

1. Master meldet über den bestehenden Gesprächszustand Zuhören, Nachdenken, Sprechen, Abbruch oder Ruhe. Modellwahl, Gedächtnis, Tools und OAuth bleiben unverändert.
2. Ein Bewegungsplaner kombiniert den Zustand mit vorigen Bewegungen, optionalen Gesten und bei Sprache mit zeitlich passenden Audiosignalen. Die Steuerung muss auch bei stummem Textchat funktionieren.
3. Ein gemeinsamer Satz von Bewegungswerten steuert den Avatar. Anfangs liefern Regeln und gemessene Clips diese Werte. Später darf ein geprüftes Modell einzelne Bereiche übernehmen.
4. Ein Adapter übersetzt die Werte in das jeweilige Skelett, Gesicht und Material. Der Browser interpoliert anhand der Wiedergabezeit. Die Kamera bleibt unabhängig von der Pose.
5. Die Ausgabe verwirft veraltete Frames bei Abbruch, Profilwechsel oder neuer Antwort. Bei Fehlern übernimmt die lokal geprüfte Grundanimation.

### Interner Datenvertrag

Vor Implementierung mit vorhandenen Typen abgleichen. Erweiterungen versionieren und vorhandene Aufnahmen weiterhin lesen. Keine Änderung des bestehenden WebSocket-Protokolls oder gespeicherter Profile allein für die erste Ausbaustufe.

| Gruppe                  | Daten und Konvention                                                                                                                         |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Zeit und Herkunft       | Schema-Version, Clip-ID, Sitzungs- oder Turn-ID, monotone Zeit in Mikrosekunden ab Clipbeginn, bei PCM zusätzlich Sampleindex und Abtastrate |
| Pose                    | Kopf relativ zu Schultern, Hals und Brustkorb. Einheitliche Achsen, Winkel in Radiant und dokumentierte Neutralpose                          |
| Augen                   | Gemeinsames Blickziel, Korrektur pro Auge, Ober- und Unterlid, Lidschluss, Brauen links und rechts. Blickrichtung und Kopfdrehung getrennt   |
| Mund                    | Kiefer, Lippenkontakt, Rundung, Breite, Mundwinkel links und rechts, bei Bedarf Visemgewichte                                                |
| Körper                  | Atemphase, Atemtiefe, Schulterhöhe links und rechts, leichte Verlagerung des Rumpfs                                                          |
| Hände und Arme (später) | Schulter, Ellbogen, Handgelenk und Finger je Seite, Kontaktziele an Haar und Gesicht, Verdeckungen und Konfidenz                             |
| Kontext                 | Gesprächszustand, optionale Intensität, Beginn und Ende der Reaktion, erlaubte Gesten                                                        |
| Qualität                | Konfidenz je Bereich, Verdeckung, Trackingverlust und fehlende Werte. Fehlende Messungen niemals als neutrale Nullwerte lernen               |

Gewichte auf 0 bis 1 begrenzen, vorzeichenbehaftete Bewegungen gesondert definieren. Vor jedem Import Endlichkeit, Zeitfolge, Dimensionen und Dauer prüfen. Tests für Links-rechts-Spiegelung, unterschiedliche Bildraten und Zeitversatz anlegen.

**Prioritäten bei Konflikten** – Abbruch und Sicherheitsgrenzen haben Vorrang. Beim Sprechen führt die Artikulation den Mund. Lächeln darf den Lippenkontakt bei M, B und P nicht aufheben. Lidschluss verdeckt die Iris. Ein Nicken verändert Hals und Kopf, ohne die Kamera zu bewegen. Dieselben Kanäle nie gleichzeitig von TalkingHead und dem neuen Modell überschreiben lassen.

## 4. Arbeitspakete

### A0 – Vergleichsaufnahmen und Messungen

- Aktuelle Version, Avatar, Bewegungsstärke, Browser, Treiber, Auflösung und Zufallsstartwert festhalten. Die gleichen Eingaben vor und nach jeder Änderung wiedergeben.
- Drei Referenzszenen sichern. 60 Sekunden Ruhe, 30 Sekunden Zuhören mit Denkpause und fünf deutsche Sätze mit Pausen und Abbrüchen.
- Desktop, schmales Mobilformat und Seitenwechsel ohne sichtbaren Begleiter prüfen. Für Vergleiche synthetische Sprache und simulierte Zustandswechsel verwenden.
- Bildabstände, Zeit bis zur ersten sichtbaren Reaktion, Videoaussetzer, GPU-Speicher, CPU-Last und Audiopuffer messen. Darstellungsrate und tatsächlich neu berechnete neuronale Bilder getrennt ausweisen.

**Abnahme** – Wiederholbarer Test mit Video, Ton, Messwerten und dokumentierter Ausgangsversion. Messung bei kaltem Start und nach Aufwärmen getrennt.

### R1 bis R10 – Bestehende Lösungen vor Eigenentwicklung prüfen

Die Auswahl trennt drei Aufgaben. **Avatarerstellung** rekonstruiert das Aussehen. **Personalisierung** passt Modellparameter an eine bestimmte Person an. **Verhaltenstraining** lernt, wann der Avatar reagiert. Für jede Aufgabe getrennt entscheiden, was sich übernehmen lässt. Die Angaben aus GitHub und Hugging Face sind Projektangaben.

#### Messprotokoll

**2026-12-16 · R2/R6 · Erster Kopfexport**

Das Referenzbild wurde isoliert vor A0 und A1 getestet. LAM-20K (`3395736`) erzeugte auf der RTX 5060 Ti mit PyTorch 2.7.1 und CUDA 12.8 im Container 20.018 Gauß-Punkte. Vorbereitung und FLAME-Anpassung dauerten 62,3 s, die anschließende Inferenz nach Laden des Modells 4,26 s. PyTorch meldete maximal 3.386 MiB eigenen belegten GPU-Speicher. Ladezeit und Blender-Export sind in den beiden Zeiten nicht enthalten.

AvatarZ (`54dcccf`) lud das eigene Modell in Chrome über Direct3D 11. Die stumme Aufnahme mit neun simulierten Blickzielen enthält 517 Bilder in 9,51 s bei 800 × 900. Das ist die Aufnahmebildrate eines Kurztests. Der Dauerbetrieb aus A8 und die Genauigkeit aller Blickziele sind offen. Die [Paketierung](../scripts/avatar/pack-lam.py) leitet die Verdeckung aus den beiden Augen des eigenen Netzes ab. Im Einzelbild bei vollem Lidschluss verschwindet damit die vorher sichtbare Iris. Neutralpose, seitlicher Blick, geschlossene Lider und Kieferöffnung wurden einzeln gerendert.

**Befund** – Der erste Export endet am Hals. Ein statischer Lidschluss belegt weder natürliches Blinzeln während der Sprache noch die Qualität des späteren Oberkörpers. Deshalb folgte ein separater Versuch mit Brustkorb und Schultern.

**2026-12-16 · A0/A2–A4/A7/A8 · Vergleichsstand `2026-12-16-lam-01`**

**Lokale Vorschau** – Im nativen Windows-Debugbetrieb mit UI-Proxy, Loopback und deaktivierter Anmeldung öffnet `/?view=master` am ausgegebenen BetaClaw-Port das Gespräch. Für die 3D-Vorschau müssen `.local/lam-test/result/Master.zip`, `result/bust.rgba` und das geprüfte AvatarZ-Bundle unter `.local/lam-test/avatarz/dist-browser/` vor dem Dev-Start vorliegen. Der Schalter „LAM 3D · Vorschau“ wechselt zum bisherigen Avatar und zurück. Studio, Companion und Produktion behalten den bisherigen Avatar.

**Zweiter Versuch auf der RTX 5060 Ti** – Der LAM-Kopf sitzt auf einem gekrümmten, frontal kalibrierten Oberkörper mit Material aus dem Referenzbild. Der Rust-Gateway plant Atemphasen, Lidschläge und Blickziele. Die Szene bewegt Brustkorb, Schultern und Hals zeitversetzt und reagiert auf Zuhören, Nachdenken und Sprachakzente. Das Verfahren ist an dieses Porträt gebunden. Es enthält kein personalisiertes Mimiktraining.

Mit „▶ DE“ und „▶ EN“ laufen die fünf Testsätze je Sprache. „Stimme“ wählt für das Vorlesen einer Chatantwort die lokale Windows-Stimme (Deutsch oder Englisch, maximal 4.000 Zeichen) oder die vorhandenen Alternativen. Nur die beiden lokalen Stimmen liefern hier die zusätzlichen Lautmarken. Wav2ARKit berechnet im Worker aus 16-kHz-Audio die Mundbewegung zur unveränderten 24-kHz-Wiedergabe. Die Browserstimme hat keinen gleichwertigen PCM-Zugriff.

Für das vorhandene Modell mit dem originalen `reference.png` im privaten Testverzeichnis einmalig das Material und die geprüften Laufzeitdateien vorbereiten. Benötigt werden PowerShell 7, FFmpeg und installierte Windows-Desktopstimmen für beide Sprachen. Die Messungen bei laufendem Dev-Server mit dessen tatsächlichem Port ausführen.

```powershell
pwsh -File scripts/avatar/prepare-lam-bust.ps1 -FetchRuntime
# Nach dem Dev-Start in einem zweiten Terminal
node scripts/avatar/verify-lam-live.mjs 3002
node scripts/avatar/verify-lam-live.mjs 3002 --chat
node scripts/avatar/measure-lam-contacts.mjs
```

Chrome nutzte die RTX 5060 Ti über ANGLE/D3D11 und Wav2ARKit über WebGPU. Browserfenster 1.540 × 940, Avatar 494 × 713 Pixel. Bis zur Bereitschaft vergingen beim ersten Start 12,6 s. Das ist die Ladezeit der Vorschau. Die Antwortlatenz im Gespräch ist offen.

| Szene                           |   Dauer | Renderdurchläufe Kopf | Abstand p95 / Maximum | Beobachtung                                             |
| ------------------------------- | ------: | --------------------: | --------------------: | ------------------------------------------------------- |
| Ruhe                            | 60,02 s |                 7.181 |         9,4 / 84,3 ms | 13 erkannte Lidschläge, 4 Pixel Hub am mittleren Kragen |
| Sprachprobe DE                  | 13,44 s |                 1.611 |        10,1 / 20,9 ms | 10 von 10 Kontakten                                     |
| Sprachprobe EN                  | 13,30 s |                 1.594 |         9,7 / 26,8 ms | 8 von 8 Kontakten                                       |
| Vorlesen im simulierten Chat EN |  8,37 s |                   988 |        10,6 / 79,9 ms | 13 von 13 Kontakten                                     |
| Stopp während DE                |  2,71 s |                   324 |        11,1 / 27,1 ms | Stopp ausgelöst, 150-ms-Grenze noch zu messen           |

Der Test zählt WebGL-Zeichenaufrufe für den Kopf. Die Aufzeichnung mit 30 Bildern/s und die 119,6 Aufrufe/s in Ruhe belegen noch keine 30 unterschiedlichen sichtbaren Bilder pro Sekunde. Pro Sprachszene wurde eine hörbare Quelle angeschlossen.

**Lippenkontakt** – Die [Aufnahmeprüfung](../scripts/avatar/measure-lam-contacts.mjs) gleicht den aufgezeichneten Ton mit den erzeugten Audiodaten ab. Bei 10/10 deutschen und 21/21 englischen M-, B- oder P-Markierungen lagen die inneren Lippenpunkte von MediaPipe in mindestens einem Bild innerhalb von ±35 ms um die Markierungsmitte weniger als einen Pixel auseinander. Die Lautmarken steuern auch die Animation. Für A7 separat mindestens 30 verteilte Ereignisse je Sprache direkt an Ton und Bild markieren.

**Projektprüfungen dieses Stands** – 729 Frontend-Tests und 3.911 Rust-Tests bestanden, fünf Rust-Tests übersprungen. Typprüfung, Lint, Format, Build, statischer Export und Clippy erfolgreich. Der statische Export enthält die lokale Vorschau nicht.

**2026-12-16 · A2 · Lidschluss bei wechselnder Bildrate** – In [lamMotion.ts](../src/modules/master/avatar/lamMotion.ts) folgt die Öffnung unmittelbar auf das Schließen. Je 1.000 simulierte Verläufe pro Bildrate mit konstantem Zeitschritt, `idle`, reduzierter Bewegung, neutralem Blick, 90 ms Schließen und 150 ms Öffnen. Für Versuch `i = 0…999` die Wartezeit auf `2.5 + i / (1000 * Hz)` Sekunden setzen und drei Sekunden lang das Maximum von `eyeBlinkLeft` messen.

| Schritte/s | Maximalwert unter 0,99 | Davon unter 0,95 | Kleinster Maximalwert |
| ---------: | ---------------------: | ---------------: | --------------------: |
|         30 |                    575 |               25 |                0,9475 |
|         60 |                    151 |                0 |                0,9862 |
|        120 |                      0 |                0 |                0,9965 |

Die Simulation zeigte, dass der höchste Schließwert zwischen zwei Bildern liegen konnte. Die Tabelle dokumentiert den Ausgangsstand.

**2026-12-16 · R2b/R6 · [TalkAlive und LiveAvatar](#talkalive-und-liveavatar)** – Quellcode, Projektangaben und TalkAlive-Demo geprüft. TalkAlive als Vergleich für Mundregion und Zustandswechsel aufnehmen. LiveAvatar vorerst für vorberechnete Clips zurückstellen. Keine Messung dieser Modelle auf der RTX 5060 Ti. A2 bleibt der nächste Schritt.

**2026-12-16 · A1 · Weiterer Bildausschnitt `2026-12-16-framing-01`** – Die Nahansicht wirkte zu dicht. In der [LAM-Vorschau](../src/modules/master/avatar/lamBust.ts) die Ausschnitthöhe von 0,58 auf 0,70 und die Mitte von 0,535 auf 0,58 gesetzt. Der Abbildungsmaßstab sinkt um 17 %. Bei 494 × 713 Pixeln bleiben unter dem Kragen 289 statt 219 Pixel, über dem Scheitel 67 statt 61 Pixel. Beide Schultern sind hier sichtbar. Bei sehr schmaler, hoher Fläche bleiben die äußeren Schulterpartien angeschnitten.

Chrome auf der RTX 5060 Ti mit demselben Bewegungsplan und reduzierter Bewegung vor und nach der Änderung geprüft (1.540 × 940, 1.366 × 768, 1.280 × 1.080 und 390 × 844). DE-Sprachprobe und Stopp zusätzlich mit normaler Bewegung getestet. Keine Browser-Ausnahme, keine externen Kosten. Bilder, `framing.json` und `motion.json` liegen unter `.local/lam-test/history/2026-12-16-framing-01/`. Den weiteren Ausschnitt für A2 beibehalten. Vor dem nächsten Lippenvergleich die Referenz bei gleicher Gesichtsgröße neu messen, da die Pixelschwelle vom Maßstab abhängt.

**2026-12-16 · A1 · Gesprächsfenster** – Die feste 40-%-Spalte schnitt in hohen Fenstern die Schultern ab. Bei 1.384 × 1.205 Pixeln wächst die Avatarspalte von 431 auf 539 Pixel, die LAM-Zeichenfläche misst jetzt 539 × 809 Pixel. Beide Schultern liegen im Bild. Die Kameraeinstellung vom vorigen Lauf bleibt erhalten. Bei 360 × 740 Pixeln lag die Unterkante der Sendetaste bei y = 762, jetzt bei y = 707.

In Chrome auf der RTX 5060 Ti sechs Fenstergrößen mit simuliertem Chat geprüft, zuerst mit dem Bewegungsplan aus `2026-12-16-framing-01`, danach mit dem laufenden Rust-Gateway. Beim Bereichswechsel erschien kurz der Oberkörper allein. Die Vorschau wartet jetzt auf das Signal `fadeInComplete` von AvatarZ. Der Nachtest zeigte Kopf und Oberkörper zusammen. Letzte Nachricht, Stimmauswahl, Sprachprobe mit Stopp und Entwurf nach Bereichswechsel geprüft. Keine externen Kosten. Für künftige Bildmessungen die Größe der tatsächlichen Zeichenfläche erfassen, da sie in hohen Fenstern von der Spaltenhöhe abweicht.

**2026-12-16 · Phase 1 · A2 · Augen und Gesicht** – [Steuerung](../src/modules/master/avatar/lamMotion.ts) und [Tests](../tests/unit/modules/master/lam.test.ts) geändert. Der Rust-Bewegungsplan bleibt unverändert. Kein neues Training.

- Vollblinzeln hält den Kontakt für 24 ms. Überspringt ein Bild die ganze Kontaktphase, zeigt die Steuerung einmal geschlossene Lider und öffnet anschließend weich. Beim gleichen Versuch wie oben erreichten beide Augen in allen 3 × 1.000 Fällen den Wert 1. Bei 30/60/120 Schritten pro Sekunde blieb der volle Kontakt für 1, 1–2 bzw. 2–3 Schritte erhalten.
- [GPU-Vergleich](../scripts/avatar/verify-lam-eyes.mjs) mit `node scripts/avatar/verify-lam-eyes.mjs 3002` bei laufender Entwicklungsvorschau. Die Zeitschritte sind simuliert. AvatarZ rendert jede Pose in Chrome auf der RTX 5060 Ti. Die Spitzenwerte beider Lider stiegen bei 30 Hz von 0,966 auf 1 und bei einer Bildpause von 80 ms von 0,910 auf 1. Bei vollem Kontakt war in den geprüften Bildern keine Iris erkennbar.
- Die horizontale Blickrichtung war seitenverkehrt. Die Korrektur berücksichtigt unterschiedliche Drehwege nach innen und außen sowie die Neigung des Kopfes. Beide Augen folgen den neun Zielen in der richtigen Reihenfolge bei 0° und ±3° Kopfdrehung, jeweils in Ruhe und mit simulierter Sprechpose. Gemessen wird die relative Richtung über den Farbschwerpunkt im Augenbereich dieses Porträts. Daraus folgt keine absolute Winkelgenauigkeit.
- Kleine Blickwechsel enden früher als große. Wangen und Unterlider folgen dem Lächeln verzögert, die Brauen reagieren weicher auf Sprachakzente. Teilblinzeln mit 58 % wirkte im Vergleich schläfrig. Zwei volle Lidschlüsse mit 85 ms Pause waren klar getrennt. Beides bleibt im Test.
- Master-Seite mit Wav2ARKit über WebGPU geprüft. 60 s Ruhe, DE, EN und Abbruch ohne Browser-Ausnahme. Die Ruheaufnahme enthält 1.780 Videobilder in 60,003 s, also rund 29,7 Bilder/s. Die 119,7 gemessenen WebGL-Zeichenaufrufe/s belegen keine 119,7 unterschiedlichen Bilder/s. Lokale Belege unter `.local/lam-test/history/2026-12-16-eyes-01/` in `baseline/`, `final/` und `live/` mit Sprachprobe und vierfacher Zeitlupe.

**2026-12-16 · Phase 2 · A7 · Mund und Lip-Sync** – Neuer Stand für lokale Windows-Stimmen in der Master-Vorschau. Die Wiedergabe sortiert verspätete Lautmarken und trennt zeitgleiche Vokalpaare, wenn ihre Dauer den Platz bis zur nächsten Marke ausfüllt. Der Kiefer folgt der Sprachenergie, die Lippen bereiten Rundung und Spreizung getrennt vor. Weniger Druck bei M/B/P, gezieltes Einrollen der Unterlippe bei F/V und Entspannung in langen Pausen. Keine neue Modellversion, kein Training, keine zusätzliche Audiopufferung.

[Aufnahme](../scripts/avatar/verify-lam-live.mjs), [Lippenmessung](../scripts/avatar/measure-lam-contacts.mjs) und [Vergleich](../scripts/avatar/compare-lam-speech.mjs) in Chrome auf der RTX 5060 Ti. Identische 24-kHz-Audiodaten samt Marken und identische SHA-256-Prüfsummen der Wav2ARKit-Werte je Clip. Gleicher Bewegungsplan, separat gerenderte Aufnahmen mit 492 × 713 Pixeln. Frühere Versuche mit sofortiger Testantwort hatten Lücken beim Start des Videorekorders. Für beide Vergleichsläufe deshalb 1,5 s Aufnahmevorlauf ausschließlich im Prüfskript.

| Aufnahme                           | M/B/P vorher und nachher | Größte Änderung der Lippenöffnung zwischen Bildern | Lautstärkespitzen mit Öffnungsmaximum innerhalb ±80 ms |
| ---------------------------------- | ------------------------ | -------------------------------------------------- | ------------------------------------------------------ |
| Deutsch                            | 10/10                    | 7,65 → 6,28 px                                     | 10 → 17 von 28                                         |
| Englisch                           | 8/8                      | 13,32 → 9,17 px                                    | 10 → 15 von 26                                         |
| Englisch, simuliertes Chatvorlesen | 13/13                    | 17,24 → 8,79 px                                    | 7 → 14 von 18                                          |

- Der Kontaktvergleich verwendet wie bisher weniger als 1 px Abstand innerhalb ±35 ms. In einem Zwischenstand verfehlte das B in „Über“ mit 1,13 px den Grenzwert. Längerer Verschluss zwischen Vokalen und weniger Druck als im Ausgangsstand ergaben zuletzt 0,17 px. Beim Abbruch lag der Abstand im letzten Bild vor dem Klick bei 6,43 px und ab dem ersten dauerhaft geschlossenen Bild nach 98,6 ms unter 1 px. Einzelmessung mit der Zeitauflösung der Aufnahme.
- Die Lautstärkespitzen sind eine Hilfsmessung ohne Lautmarken. Sie entsprechen nicht zwingend einer Mundöffnung. 51/72 Spitzen fanden ein Maximum innerhalb ±140 ms, davon 46 innerhalb ±80 ms. Das 95. Perzentil der absoluten Abstände unter den zugeordneten Paaren lag bei 120,5 ms (DE), 125,5 ms (EN) und 65,5 ms (Chat). Im englischen Test stieg es von 65,5 auf 125,5 ms bei mehr zugeordneten Paaren. Damit ist das 80-ms-Ziel nicht belegt. Als Nächstes je Sprache mindestens 30 Lautereignisse unabhängig von der Steuerung annotieren und schnelle, leise sowie emotionale Sprache ergänzen.
- Private Belege unter `.local/lam-test/history/2026-12-16-lips-01/`. `fixtures/` enthält die synthetischen Eingaben, `reference/` den Ausgangsstand und `final/` die Messwerte und `Master-Lip-Sync.mp4`. Zur Wiederholung mit laufendem Gateway `node scripts/avatar/verify-lam-live.mjs 3002 --out=<neuer-Ordner> --fixtures=<fixtures-Pfad> --stop-ms=1180` einmal ohne und einmal mit `--chat` aufrufen. Danach `node scripts/avatar/measure-lam-contacts.mjs <neuer-Ordner>` und `node scripts/avatar/compare-lam-speech.mjs <reference-Pfad> <neuer-Ordner>` ausführen.

**2026-12-16 · Phase 3 · A4 · Gesichtsdynamik im Gespräch**

**Nachtrag zu A4/A7** – Der erste Dialogtest startete das Vorlesen per Klick. Die [Aufnahmeprüfung](../scripts/avatar/verify-lam-live.mjs) wartet bei `--reactions` jetzt auf die automatische Wiedergabe. Der englische Durchlauf mit festem Audio auf der RTX 5060 Ti ergab 119,8 Renderaufrufe/s und eine einzelne Wiedergabe von 5,44 s. Ein separater Test mit simulierter Werkzeugfreigabe und deutscher Windows-Stimme ergab eine Wiedergabe von 6,43 s. Stumme Antwortreaktion, direkter Stream, Stopp und Neuladen ohne erneute Wiedergabe geprüft. Lokale Belege unter `.local/lam-test/history/2026-12-16-auto-01/`. Dialog und Werkzeug waren simuliert.

- Die [Bewegungssteuerung](../src/modules/master/avatar/lamMotion.ts) nutzt den vorhandenen Rust-Bewegungsplan. Beim Zuhören heben sich kurz die Brauen und Mundwinkel. Wangen und Unterlider folgen zeitversetzt. Die Denkpause löst frühestens nach 320 ms einen kurzen Seitenblick aus. Der Kopf folgt langsamer. Beim Wechsel zur Antwort kehrt der Blick auch ohne Ton zurück. Eine neue Sprachbetonung setzt einen Pegelabfall und mindestens 820 ms Abstand voraus. Ein Abbruch löscht den Impuls. Das Verhalten ist regelbasiert und berücksichtigt keine Wortbedeutung.
- Vorher und nachher in Chrome auf der RTX 5060 Ti mit derselben englischen Testantwort, demselben Bewegungsplan und identischen Wav2ARKit-Werten. Simuliertes Diktat, 2,4 s Wartezeit, Vorlesen und Rückkehr zu „Bereit“. Der neue Lauf lieferte 1.517 Renderaufrufe in 12,65 s, das 95. Perzentil der Bildabstände lag bei 9,2 ms. Das Vergleichsvideo hat 30 Bilder/s. Die beiden Aufnahmen liefen separat.
- In der festen Simulation bei 120 Hz sank der mittlere absolute horizontale Blickwinkel von 5,40° auf 0,14° im Zeitfenster 5,65–6,15 s am Ende der Denkpause. Das ist der berechnete Sollblick. Bei 30/60/120 Hz ergaben sich 4/4/4 Brauenakzente statt 4/4/2. Gezählt wurden Anstiege von `browInnerUp` über 0,11 nach einem Wert unter 0,09 während der Antwort.
- Zehn variierte Zustandsfolgen im [Test](../tests/unit/modules/master/lam.test.ts), alle 54 Blickposen und 31/31 M/B/P-Kontakte bestanden. Bei einem Abbruch betrug der Lippenabstand zuvor 8,36 px und nach 65,6 ms dauerhaft weniger als 1 px. Einzelmessung. Für die Abnahme fehlen längere freie Dialoge, die Bewertung der Natürlichkeit und der Test mit korrigierter Vorliebe.
- Lokaler Nachweis unter `.local/lam-test/history/2026-12-16-reactions-01/` mit `after/Master-Phase-3.mp4`, `comparison.json`, `lips/` und `eye-check/`. Wiederholen mit `node scripts/avatar/verify-lam-live.mjs 3002 --reactions --fixtures=<fixtures-Pfad> --out=<neuer-Ordner>`. Für die Simulation im archivierten Ordner `node replay.mjs` ausführen.

**2026-12-16 · Phase 4 · A2/A4/A7 · Augen und Mund im Nahvergleich**

- Das [Augenmaterial](../src/modules/master/avatar/lamEyes.ts) verankert Pupille, Irisrand, Schattierung und Lichtreflex an den bewegten 3D-Punkten. Die Pupillenzentren sind auf diesen Master-Export abgestimmt. Bei einem neuen Kopf neu kalibrieren. Die [Bewegungssteuerung](../src/modules/master/avatar/lamMotion.ts) ergänzt kleine gemeinsame Blickkorrekturen, nachlaufende Lider und zeitversetzte Spannung der Wangen und Brauen. Der [Augentest](../scripts/avatar/verify-lam-eyes.mjs) verwendet denselben Shader. Alle 54 Blickposen und die Lidschlussprüfungen bestanden.
- Die [Windows-Stimme](../src/modules/master/voice/windowsSpeech.ts) steuert Kieferöffnung und Lippenrundung nach Laut und Verlauf. S und Sch, Doppellaute und der Übergang vom Lippenschluss in I/U haben eigene Verläufe. Bei der auffälligen Öffnung um 1,74 s im englischen Chat sank die Änderung von 7,49 px über 9,25 px im ersten Versuch auf 5,57 px nach der Korrektur.
- Vergleich mit Phase 3 bei identischen Audiodaten und Wav2ARKit-Ausgaben. In Deutsch, Englisch und simuliertem Chat blieben 10/10, 8/8 und 13/13 M/B/P-Kontakte unter 1 px im Zeitfenster von ±35 ms. Das 95. Perzentil der absoluten Änderung des Lippenabstands von Bild zu Bild sank von 3,47 auf 3,08 px, von 3,13 auf 2,87 px und von 3,11 auf 3,02 px. Einzelne größere Sprünge bleiben, maximal 9,85 px über 49 ms im englischen Clip. Stopp bei 9,54 px Öffnung, nach 101 ms dauerhaft unter 1 px. Einzelmessungen mit variablen Bildabständen.
- Chrome auf der RTX 5060 Ti mit WebGPU lieferte 117,9 bis 120,0 Renderaufrufe/s in den drei Sprachläufen. Das Video zeigt 30 Bilder/s. Die optische Bewertung im freien Gespräch und die unabhängige Lautzeitmessung bleiben offen. Kein persönliches Training. Zähne und Mundinnenraum stammen weiterhin aus dem LAM-Modell.
- Lokal unter `.local/lam-test/history/2026-12-16-face-01/` liegen `reference/` (Phase 3), `final/` (erster Versuch), `release/` (integrierte Fassung mit `Master-Phase-4.mp4`, `comparison.json`, `contacts.json` und `eye-check/`) sowie `fixtures/` mit Audio und Bewegungsplan.

**2026-12-16 · Phase 5 · A2/A7 · Neuronale Verfeinerung**

- Das [Detailmodell](../src/modules/master/avatar/lamDetail.ts) berechnet im WebGL-Renderer der Master-Vorschau pro Bild lokale Farbkorrekturen aus 5 × 5 Bildpunkten. Die 1.243 Parameter sind in der Anwendung enthalten. Die Korrektur nimmt auf kontrastarmen Flächen ab, um Hautrauschen zu begrenzen. Die 3D-Bewegungen und Lautzeiten bleiben unverändert. Kein Upload und kein Zugriff auf Kamera oder Mikrofon.
- [Training](../scripts/avatar/train-lam-detail.py) auf der RTX 5060 Ti in `pytorch/pytorch:2.7.1-cuda12.8-cudnn9-devel` mit deaktiviertem Netz. 2.800 Schritte, 35,87 s im zweiten Durchlauf. Beide Exporte hatten dieselbe SHA-256-Prüfsumme. Wiederholen im Container mit `python scripts/avatar/train-lam-detail.py .local/lam-test/reference.png /out/lamDetailWeights.ts` bei eingehängtem Projekt und beschreibbarem Ausgabeordner. Die Ausschnitte gelten für die vorhandene Referenz mit 3.712 × 4.608 Pixeln.
- Rekonstruktion künstlich unscharfer Ausschnitte außerhalb der Trainingsbereiche, gemessen in PSNR vor und nach der Korrektur. Auge 33,70 → 35,62 dB, Lippen 38,33 → 39,86 dB, synthetischer Mund 26,29 → 31,91 dB. Das misst Detailwiederherstellung im Testdatensatz. Im Referenzbild sind die Zähne verdeckt. Für individuelle Zahnform und Bewegungsabläufe fehlt eine freigegebene Aufnahme der Person mit Originalton.
- [Direktvergleich](../scripts/avatar/verify-lam-eyes.mjs) am selben gerenderten Bild mit drei Kieferöffnungen. Die Messfenster für Augen, Lippen, Schneidezähne und Mundhöhle zeigen Veränderungen, der Kontrollstreifen außerhalb blieb identisch. 54 Blickposen und Lidschlüsse bestanden. Die getrennten Sprachaufnahmen mit identischen Audiodaten und Wav2ARKit-Werten ergaben 119,6–120,1 Renderaufrufe/s und 31/31 M/B/P-Kontakte. Nach Abbruch lagen die Lippen nach 83,3 ms dauerhaft unter 1 px Abstand. Im englischen Testchat blieb ein Sprung von 10,53 px in 33 ms. Längere Gespräche und zeitliche Stabilität weiter prüfen.
- Lokaler Nachweis in `.local/lam-test/history/2026-12-16-neural-01/` mit `validation.log`, `reference/` (Phase 4), `release/eye-check/detail.png` (links vorher, rechts nachher), `release/Master-Phase-5.mp4` (separate Aufnahmen, 30 Bilder/s), `release/contacts.json` und `release/comparison.json`.

**2026-12-16 · Erstes KI-Referenzvideo · A2/A5/A7**

- Vier Sekunden mit deutscher Tonspur, 720 × 1.280 bei 24 Bildern/s. [Lokale Erfassung](../scripts/avatar/track-lam-reference.mjs) mit FFmpeg und MediaPipe ergab 96/96 Einzelgesichter. Für das Detailmodell nur Augen und Mund aus den Bildern 0–47 verwendet. 48–59 blieben als zeitlicher Abstand frei, 60–95 dienten der Validierung. Die Tonspur gehört nur zur Bewegungsprobe. Hintergrund und Oberteil übernimmt weiterhin der vorhandene Avatar.
- RTX 5060 Ti, 700 weitere Schritte in 26,12 s. Gewählt wurde die Variante mit halb so vielen Videobeispielen je Gruppe wie aus den bisherigen Daten. Die Rekonstruktion künstlich unscharfer Videoausschnitte verbesserte sich gegenüber Phase 5 bei den Augen von 35,67 auf 35,87 dB PSNR, bei den Lippen von 37,48 auf 37,99 dB und beim offenen Mund von 36,54 auf 37,14 dB. Im Fototest änderten sich die Augen um −0,04 dB und die Lippen um +0,44 dB. Beim synthetischen Mund sank der Wert um 0,31 dB. Die Messung im selben Clip ist kein Nachweis für neue Videos oder persönliche Mimik.
- Der [Bewegungstest](../scripts/avatar/verify-lam-eyes.mjs) überträgt die erfassten Gesichtswerte und Kopfneigung auf den 3D-Kopf. Er nutzt die festen Posen dieses Clips. Im Chat bleiben die bisherige Bewegungssteuerung und die Sprachsynchronisation aktiv. Die Vorschau benötigt die Videodatei zur Laufzeit nicht.
- Erneute MediaPipe-Messung an allen 96 gerenderten Bildern. Die Korrelation mit dem Verlauf der Vorlage betrug 0,96 bei der Lippenöffnung, 0,96 beim linken Lidschluss und 0,99 bei der Kopfneigung. Die Stärke weicht ab. In den letzten zwölf Bildern lag die mittlere Mundbreite geteilt durch den Irisabstand bei 0,81 gegenüber 1,05 in der Vorlage. Das breite Lächeln bleibt damit rund 23 % schmaler. Nachweis in `motion/measured.json`.
- Master-Vorschau auf der RTX 5060 Ti mit festen DE/EN-Sprachproben und simuliertem Chat. 54 Blickposen bestanden. 30/31 Lippenkontakte im ersten Lauf mit 1,04 px beim B in „Über“, 31/31 bei Wiederholung ohne Änderung des Grenzwerts. Nach Stopp in 128 bzw. 90 ms unter 1 px. Die beiden Läufe in `release/` und `repeat/` zeigen weiterhin einzelne größere Sprünge, keine gesicherte Verbesserung der Lippensynchronität.
- Wiederholung mit `node scripts/avatar/track-lam-reference.mjs <Clip> <Ordner>`, dann im Trainingscontainer zusätzlich `--clip <Ordner> --base <Gewichte aus Phase 5>` angeben. Der Bildausschnitt ist auf diesen Clip kalibriert. Für die Bewegungsprobe `node scripts/avatar/verify-lam-eyes.mjs 3002 <Ziel> --reference=<Ordner>/landmarks.json` aufrufen. Lokale Belege in `.local/lam-test/history/2026-12-16-video-01/` mit `balanced.log` und `motion/vergleich.mp4`.

**2026-12-16 · Zweites KI-Referenzvideo · A2/A5/A7**

- In allen 240 Bildern des zweiten Clips (10 s, 24 Bilder/s, 720 × 1280) wurde jeweils ein Gesicht erkannt. Für das Detailmodell dienten 168 Bilder zum Training. Nach 12 Bildern Abstand blieben 60 für die Prüfung. 700 weitere Schritte auf der RTX 5060 Ti dauerten 26,44 s. Nur die Detailgewichte sind in der Vorschau aktiv. Stimme und freies Bewegungsverhalten blieben unverändert.
- Rekonstruktion künstlich weichgezeichneter Ausschnitte in dB PSNR vor und nach dem Training. Augen 34,52 → 34,71, Lippen 34,22 → 34,69, offener Mund 32,03 → 32,80. Alle drei Prüfwerte des ersten Clips stiegen leicht. Beim synthetischen Zahntest sank der Wert von 31,60 auf 31,44. Diese Messung prüft die Detailwiedergabe innerhalb bekannter Clips. Für die individuelle Zahnform fehlt ein eigener Geometrietest.
- Bewegungsprobe mit Kopfrotation, Lidern, Wangen und Mundbreite aus den erfassten Gesichtswerten. In 48 Bildern mit breitem Lachen (Mundbreite/Irisabstand ≥ 1 und `mouthSmileLeft` > 0,8) stieg die mittlere relative Breite von 0,817 auf 0,907 gegenüber 1,054 in der Vorlage. Es fehlen noch 14 %. Korrelation der Verläufe über 240 Bilder vor und nach Anpassung am selben Clip, gemessen mit MediaPipe. Mundbreite 0,88 → 0,95, linker Lidschluss 0,96 → 0,96, Kopfneigung 0,98 → 0,98, Lippenöffnung 0,95 → 0,94. Wangenhebung und sichtbare obere Zähne bleiben beim Lachen zu schwach. Als Nächstes diese Bewegung an einer unabhängigen Aufnahme prüfen.
- Master auf der RTX 5060 Ti mit 54 Blickposen und 31/31 markierten Lippenkontakten in DE, EN und simuliertem Chat geprüft. Nach Stopp in 116,5 ms unter 1 px. Die Bewegungsprobe nutzt den Originalton und feste Posen. Sie misst keine freie Sprachsynchronisation.
- Wiederholung mit `node scripts/avatar/track-lam-reference.mjs <Clip> <Ordner> 576:64:144`. Im Trainingscontainer `--clip <Ordner> --base <Gewichte nach Clip 1> --check-clip <Ordner Clip 1>` verwenden. Lokale Belege in `.local/lam-test/history/2026-12-16-video-02/` mit `balanced.log`, `original/measured.json`, `motion2/measured.json`, `motion2/vergleich.mp4` und `release/`.

**Gesichtsform und Farben (16.12.2026)** – Für die lokale Vorschau wurden die Positionen und Farben der 3D-Punkte vor der Animation sowie die Irisdarstellung in `lamEyes.ts` angepasst. Von elf vermessenen Porträts dienten fünf als neutrale Vorlagen und drei als Vergleich für das Lächeln. Die drei seitlichen Ansichten blieben beim Frontalvergleich außen vor.

Bei 96 Pixeln Augenabstand sank die mittlere absolute Abweichung vom jeweiligen Gruppenmittel in neutraler Haltung von 5,03 auf 0,71 Pixel und beim Lächeln von 6,48 auf 2,00 Pixel. Gemessen wurden der Abstand von der Augenlinie zum Kinn, Nasenbreite, Mundbreite, mittlere Lidöffnung und Lippenhöhe. Das beschreibt die Proportionen an den verwendeten Vorlagen. Beim Lächeln bleibt der Mund schmaler und die Wangenfalten sind schwächer ausgeprägt. Die Vorschau bestand 54 von 54 Blickposen und 31 von 31 markierten Lippenkontakten.

Der Vergleich liegt lokal unter `.local/lam-test/history/2026-12-16-likeness-01/` mit `vergleich.png`, `laecheln.png`, `master-vergleich.mp4` und `metrics.cjs`. Mit diesem Verzeichnis als erstem Argument rekonstruiert `node scripts/avatar/fit-lam-identity.mjs <Verzeichnis> <Original-PLY> <neue-PLY>` die Punktwolke aus `base/offset.ply`, den gespeicherten Messdaten und den Aufnahmen der Zwischenschritte. Dafür wird FFmpeg benötigt. Die SHA-256-Prüfsumme der rekonstruierten Datei stimmt mit `finish/offset.ply` überein. Das Gateway liefert das geprüfte Archiv aus `.local/lam-test/result/Master.zip`.

**2026-12-16 · Drittes und viertes Referenzvideo · A2/A5/A7**

- Die gemeinsame Version bestand alle 54 Blickposen. In der ersten Aufnahme während paralleler Tests lagen 29/31 Lippenkontakte unter 1 px im Zeitfenster von ±35 ms. Der separate Kontrolllauf mit denselben Sprachdaten und Grenzwerten erreichte 31/31 (DE 10, EN 8, simulierter Chat 13). Die Ursache der Abweichung ist offen. Beide Messreihen liegen im vierten Ordner unter `live/contacts.json` und `isolated/contacts.json`.
- Im Studio wurden 332 von 332 Bildern erfasst, in der Nahaufnahme 336 von 336. Beide Videos laufen mit 24 Bildern/s. Der Tracker übergibt jeweils 48 Bilder an dieselbe MediaPipe-Instanz, nachdem bei der Übertragung des gesamten Studioclips die Browserseite abbrach. Beim Querformat folgt der Ausschnitt der Kamerabewegung. Die ersten 72 Bilder mit angeschnittenem Augenbereich dienen nur der Bewegungsprobe.
- Training auf der RTX 5060 Ti. Im Studio 237 Trainingsbilder, 12 Bilder Abstand, 83 Prüfbilder. In der Nahaufnahme ab Bild 72 entsprechend 186, 12 und 66. Erst 700 Schritte mit Clip 3 (25,79 s). Eine Anpassung allein an Clip 4 verschlechterte die Rekonstruktion des offenen Mundes im Studio von 33,81 auf 33,44 dB. Verwendet wurde deshalb der gemeinsame Lauf ab dem Stand nach Clip 3 mit 700 Schritten (26,10 s) und doppelt so vielen Studiobeispielen pro Videoregion.
- PSNR vor und nach dem gemeinsamen Lauf für künstlich weichgezeichnete Ausschnitte der Nahaufnahme in dB. Augen 36,749 → 36,774, Lippen 37,732 → 37,899 und offener Mund 36,490 → 36,644. Die drei Regionen in Clip 2 und 3 sowie die beiden Porträtregionen und der synthetische Zahntest verbesserten sich ebenfalls leicht. Die Werte messen Detailrekonstruktion. Das gemeinsame Training ändert weder Kopfgeometrie noch Stimme, Kleidung oder freie Gestik.
- Die separate Bewegungsprobe berücksichtigt beim Öffnen des Kiefers die angehobene Oberlippe, überträgt die Kopfneigung stärker und erfasst in Clip 4 den Seitenblick bei 8,15 s. Mittlerer absoluter Fehler der Lippenöffnung vor den Änderungen und mit der jeweiligen Probe bei 96 Pixeln Irisabstand im Studio 2,09 → 1,00 px und in der Nahaufnahme 1,68 → 0,93 px. Fehler der Kopfneigung 1,07° → 0,36° und 1,12° → 0,35°. Bei 58 Bildern mit breitem Lachen in der Nahaufnahme bleibt die mittlere Mundbreite 8 % unter der Vorlage. Wangenfalten, Zahnform und Blickweite bleiben sichtbar verschieden.
- Wiederholung unter `.local/lam-test/history/` mit den lokalen Messdaten in `2026-12-16-video-03/` und `2026-12-16-video-04/`. Für Clip 3 den Ausschnitt `576:64:100` verwenden. Die Aufbereitung von Clip 4 steht in `video-04` unter `ablauf.txt`. Der gemeinsame Lauf verwendet `--clip <Clip 4 gekürzt> --base <Gewichte nach Clip 3> --replay-clip <Clip 3> --check-clip <Clip 2>`. Belege sind `final.json` und `master.mp4` im dritten Ordner sowie `joint.log`, `look.json` und `nahaufnahme.mp4` im vierten. Die Vergleiche nutzen den Originalton und die erfassten Posen.

**4D-Mimikprobe für den lokalen Master**

Unter `/?view=master&scan=1` startet „Lächeln“ die Studiosequenz von Bild 176 bis 219. Eine Sprachprobe oder ein Zustandswechsel beendet die Sequenz. Der normale Master bleibt ohne den Parameter unverändert. Der Renderer erhält die lokal gelernten Korrekturen für beide Mundwinkel und die Brauen. Der Testknopf spielt zusätzlich die aufgezeichnete Mimik ab. Die Tonspur der Vergleichsvideos stammt aus der jeweiligen Vorlage.

- `scripts/avatar/scan-lam-portraits.mjs` wertet die elf geordneten Porträts aus. Die neutrale Referenz entsteht aus den Bildern 5, 6, 8, 9 und 11. `track-lam-reference.mjs --scan` erfasst je Bild 478 kartesische Punkte, 52 Ausdruckswerte, die Transformationsmatrix und die Präsentationszeit in Mikrosekunden. Bei 24 Bildern/s liegen rund 41,67 ms zwischen Beobachtungen. Zwischenwerte sind interpoliert. Die Tiefe ist eine Schätzung aus einer einzelnen Kamera.
- `scripts/avatar/train-lam-scan.py` richtet die Punktwolken anhand von zwölf Ankern aus. Es speichert die Neutralform, die Bewegung je Zeitpunkt und ein lineares Modell für alle 52 Kanäle als NPZ. Für die Liveansicht wird ein kleineres Feld mit neun räumlichen Basisfunktionen aus den Abweichungen zwischen Vorlage und bisherigem Master gelernt. Der Vertexshader in `lamScan.ts` wendet es vor der Kopfdrehung an. Begrenzung der Verschiebung, Augenmaske, Kieferausgleich und Schattierung sind manuell kalibriert.
- Der Fit nutzt 668 Bilder aus den ersten drei Videos. Die 336 Bilder der Nahaufnahme wurden für die Auswertung und die anschließende Kalibrierung verwendet. Das ältere Detailmodell kannte bereits Ausschnitte der Nahaufnahme. Es liegt kein vollständig unabhängiger Test vor.
- Auswertung der Nahaufnahme im kopffesten Koordinatensystem bei 96 Einheiten Irisabstand. Mittlerer absoluter Fehler der Mundwinkelhöhe 4,84 → 1,54 und der Mundbreite 4,89 → 3,57. Lippenöffnung 1,05 → 1,15 und Oberlidposition 1,18 → 1,48. Die Werte stammen aus erneutem Tracking der gerenderten Bilder. Sie messen weder die physische Tiefe noch die subjektive Natürlichkeit.
- Wiederholung mit lokalem Gateway auf Port 3002 und dem Skript `.local/lam-test/history/2026-12-16-scan-01/replay.ps1`. Vorher `$d` auf einen neuen Ordner mit `photos/paths.json` setzen. Das Skript vergleicht die Modellparameter vor dem Rendern. Die Ergebnisse liegen unter `ref-scores.json`, `test-scores.json`, `studio.mp4` und `nahaufnahme.mp4`. Der Livecheck nutzt `verify-lam-live.mjs 3002 --scan` mit denselben Sprachproben wie bisher und `measure-lam-contacts.mjs`.

**Nachweise und Fortschreibung** – Die Prüfskripte überschreiben `.local/lam-test/acceptance/`. Der gesicherte Lauf liegt unter `.local/lam-test/history/2026-12-16-lam-01/`. Dort stehen `manifest.json` mit SHA-256-Prüfsummen, `gpu.json`, `chat/gpu.json`, `blink.json`, `contacts.json`, Einzelaufnahmen und `Master-DE-EN.mp4`. Der Arbeitsstand enthielt lokale Änderungen. Der ursprüngliche zeitbasierte Startwert fehlt. Vor dem nächsten Vergleich den vollständigen Bewegungsplan sichern und für beide Varianten wiedergeben.

Nach jedem Versuch hier einen datierten Eintrag ergänzen. Auch Verschlechterungen festhalten und frühere Ergebnisse erhalten. Pro Lauf die privaten Nachweise vor der nächsten Messung unter einer neuen Kennung sichern. In Git bleiben die zusammengefassten Werte.

> **Datum · Laufkennung · Arbeitspaket** — Vergleichslauf und genau eine Änderung. Szene, Versionen, Eingaben und Messmethode. Ergebnis vorher → nachher mit Einheit und Stichprobengröße. Sichtbarer Fehler mit Zeitstelle oder Nutzerurteil. Entscheidung mit Grund, Nachweisort, Kosten und nächster Prüfschritt.

Für den historischen [LAM-Browsertest](../archive/creator-legacy/scripts/avatar/probe-lam.mjs) zuerst das Skript [wiederherstellen](../archive/creator-legacy/INDEX.md#wiederherstellung). Der Aufruf mit dem vorhandenen Modell setzt den Projektstamm als Arbeitsverzeichnis voraus.

```powershell
node scripts/avatar/probe-lam.mjs .local/lam-test/avatarz/dist-browser .local/lam-test/result/Master.zip .local/lam-test/replay
```

#### Videorealismus im Gespräch

**Auswertung vom 16.12.2026 · A4, A7, A8 und R10.** Nach der Rückmeldung zur Vorschau überzeugt das ruhende Gesicht. Beim Sprechen wirken Lippen, Zähne und Kiefer noch plastisch. Beim Reagieren fehlt das Zusammenspiel von Augen, Wangen und Mund. Die nächste Frage ist, ob die Bewegungsvorgaben, die Darstellung oder beide den Eindruck verursachen. Die bisherigen Versuche belegen keine generelle Grenze von 3D Gaussian Splatting.

**Was der aktuelle Master leistet**

- Beim [4D-Versuch](#messprotokoll) sank der mittlere Fehler der Mundwinkelhöhe in der Nahaufnahme von 4,84 auf 1,54 Einheiten bei 96 Einheiten Irisabstand. Lippenöffnung und Oberlidposition verschlechterten sich leicht. Die Videos übertragen aufgezeichnete Bewegungen. Die Nahaufnahme floss in die Nachkalibrierung ein.
- Die zusätzliche [Live-Korrektur](../src/modules/master/avatar/lamBust.ts) nutzt von den 52 erfassten Ausdruckswerten nur `mouthSmileLeft`, `mouthSmileRight` und `browInnerUp`. Die übrige Gesichtssteuerung bleibt aktiv. Der [Shader](../src/modules/master/avatar/lamScan.ts) hellt vorhandene Punkte im Mund auf. Er rekonstruiert keine individuelle Zahnreihe. Die [Lächelprobe](../src/modules/master/components/MasterLamPreview.tsx) endet beim Verlassen des Ruhezustands. Damit prüft sie kein gleichzeitiges Lächeln und Sprechen.
- Im ersten Sprachtest mit `scan=1` erfüllten 30 von 31 markierten Lippenkontakten die Vorgabe von weniger als einem Pixel Öffnung innerhalb von ±35 ms. Im englischen Chat blieben einmal 1,20 Pixel offen. Die Wiederholung bestand 31 von 31. Nachweise unter `.local/lam-test/history/2026-12-16-scan-01/` in `live/contacts.json` und `repeat/contacts.json`. Der Test erfasst weder die sichtbare Zahnfläche noch den Ausdruck im übrigen Gesicht.

**Beobachtungen und veröffentlichte Verfahren**

- **3D und Anatomie.** Beim [Browseravatar ab 17 s](https://x.com/npceo_/status/2132651238030467242) fällt die geringe Veränderung von Wangen und Mund beim Öffnen auf. Die [frühere Version ab 30 s](https://x.com/npceo_/status/2132005280473051544) zeigt im Profil Lücken zwischen Lippen und Zahnreihe. Das sind visuelle Beispiele ohne kontrollierten Vergleich. [Google GNM Head](https://github.com/google/GNM) modelliert Zähne, Zahnfleisch, Zunge und Kiefer. Der [Bericht, Abschnitt 4.2](https://arxiv.org/html/2607.23687v1) beschreibt die Anpassung mit dichten Bildpunkten und anatomischen Bedingungen. Unsere 478 Punkte liefern keine vollständige Messung des Mundinnenraums. GNM bei sichtbaren Geometriefehlern separat prüfen. Eine Anbindung an FlashHead ist offen.
- **Sprechen und Ruhe.** [SparkLive](https://github.com/Enntity/sparklive) verwendet SoulX-FlashHead 1.3B Lite für Sprache und LTX-2.5 für vorbereitete Bewegungen. Das [Avatar Studio](https://github.com/Enntity/sparklive/blob/main/docs/AVATAR_STUDIO.md) führt Übergänge aus den zuletzt gezeigten Bildern fort. SparkLive nennt für das kleinste Sprach- und Videoprofil 25 GiB. Im lokalen Einzeltest passte FlashHead Lite auf die 16-GB-Karte. SparkLive kennzeichnet sein Videopaket als Forschungsversion. Die [Modellkarte](https://huggingface.co/Soul-AILab/SoulX-FlashHead-1_3B) nennt eigene Bedingungen für den LTX-Decoder der Lite-Variante.
- **Bildsteuerung.** [Vidu S3, Bericht vom 09.12.2026, Fassung 3](https://arxiv.org/html/2612.05429v3) und [Repository](https://github.com/shengshu-ai/Vidu-S3) beschreiben dasselbe System. Ein dauerhaftes Referenzbild, Sprachmerkmale und zeitlich gestaffelte Anweisungen steuern das Video. Das Training umfasst auch Sprecherwechsel und Zuhörreaktionen. Auf MoCha-152 berichtet das Team unter THEval 0,9707 für Synchronisation, 0,6913 für Natürlichkeit und 0,3268 für die Dynamik der Kopfbewegung. Diese Kennzahlen sind keine Prozentwerte und nicht mit unseren Lippenabständen vergleichbar. Wegen der [Gebietsbeschränkung](https://github.com/shengshu-ai/Vidu-S3/blob/main/LICENSE) in der EU vorerst nur als technische Referenz behandeln.
- **Gesprächsreaktionen.** [Synthesia Express-Live](https://synthesiaresearch.github.io/express-live/) ist eine proprietäre Forschungsvorschau. Live-Duplex entscheidet alle 160 ms über Zuhören, kurze Rückmeldungen, Sprechen und Abbruch. Live-Voice erhält emotionale Hinweise. Live-Video erzeugt aus Stimme, nonverbalen Anweisungen und Referenzbild fortlaufend Videobilder in zwei Diffusionsschritten. Synthesia nennt 832 × 480 bei 25 FPS und rund 300 ms im Median für die erste gemeinsame Ton- und Bildausgabe von Live-Voice und Live-Video. Das Entscheidungsintervall und diese Teillatenz sind getrennt von der gesamten Antwortzeit zu messen. Die Angabe „eine GPU“ belegt keine Eignung für unsere RTX 5060 Ti.
- **Sichtvorlagen für A4 und A7.** In [Convince me, 24–30 s](https://synthesiaresearch.github.io/express-live/static/videos/convince_me.mp4#t=24,30) verändern sich Zahnfläche, Wangen und Lider gemeinsam beim Wechsel vom Lachen zum Sprechen. In [Upset customer, 10–16 s](https://synthesiaresearch.github.io/express-live/static/videos/upset_customer_excerpt.mp4#t=10,16) verändert sich der Gesichtsausdruck schon vor dem Öffnen des Mundes. [Manager feedback](https://synthesiaresearch.github.io/express-live/static/videos/manager_feedback.mp4) dient als Beispiel für kurze Zuhörreaktionen. Diese Aufnahmen sind Anschauungsmaterial. Mit dem Master-Porträt wurde bisher nur FlashHead Lite als Videoalternative getestet.

**Master Video 1 · lokaler Vergleich vom 16.12.2026**

**Nutzerurteil nach dem Vergleich.** FlashHead ist beim Lächeln klar bevorzugt. Gesicht und Zahnansicht wirken stabiler. Beim bisherigen Master verzieht sich das Gesicht so stark, dass die Person unnatürlich wirkt. Die guten Kontaktwerte erfassen diesen Fehler nicht. Bei FlashHead stören vor allem die Augen und der Eindruck starker Bildkompression. Für die weitere Arbeit an der Bildqualität hat FlashHead Vorrang. LAM bleibt als laufender Vergleichsstand erhalten.

**Sprachtest.** Dasselbe Ausgangsporträt und je Szene bytegleiche Sprachdaten einschließlich der Zeitmarken. Die bestehenden Aufnahmen stammen aus `2026-12-16-video-04/live` und `2026-12-16-scan-01/repeat`. FlashHead erhält nur das auf 16 kHz umgerechnete Audio. Zum Vergleich alle Varianten auf 25 Bilder/s bringen, pro Bild den Abstand der inneren Lippenpunkte 13 und 14 auf 96 Einheiten Irisabstand normieren. Als Kontakt zählt ein Abstand unter 1 innerhalb von ±35 ms um die P/B/M-Marke. Das unterscheidet sich vom obigen Test in unskalierten Pixeln.

| Variante                               | Deutsch | Englisch | Separater englischer Chat | Gesamt |
| -------------------------------------- | ------: | -------: | ------------------------: | -----: |
| Master LAM                             |   10/10 |      7/8 |                     12/13 |  29/31 |
| Master mit 4D-Korrektur                |   10/10 |      8/8 |                     13/13 |  31/31 |
| FlashHead Lite unverändert             |    4/10 |      3/8 |                      5/13 |  12/31 |
| FlashHead Lite mit 80 ms späterem Bild |   10/10 |      8/8 |                     12/13 |  30/31 |

Die zwei Bilder Verzögerung wurden anhand der ersten beiden Sprachproben ausgewählt. Nur der Chat prüft die Einstellung unabhängig. Die Messung belohnt auch lang geschlossene Lippen. Sie belegt weder korrekte Vokale noch allgemeine Lippensynchronität. Die aktuelle LAM-Steuerung nutzt die Sprachmarken selbst. Der Unterschied von einem Kontakt belegt keine Überlegenheit in anderen Gesprächen.

**Mimiktest.** In der 14-s-Nahaufnahme erhält die 4D-Probe die aufgezeichnete Bewegung und profitiert von der Kalibrierung an dieser Aufnahme. FlashHead erhält Porträt und Originalton ohne Zeitkorrektur. Zwischen 11,6 und 12,6 s beträgt die mittlere Mundbreite bei 96 Einheiten Irisabstand in der Vorlage 96,1, bei 4D 94,4 und bei FlashHead 79,1. Ein engerer Ausschnitt desselben Eingabefotos erhöht die Gesichtsauflösung, das Lächeln bleibt in diesem Lauf fast aus (75,3). Den seitlichen Blick der Vorlage übernimmt keine Variante zuverlässig. Je Ausschnitt nur ein Lauf mit Seed 42.

**Rechenleistung.** [SoulX-FlashHead Lite](https://github.com/Soul-AILab/SoulX-FlashHead/tree/8ca0f753181ec972eb6eff8455638f0878a74317) auf RTX 5060 Ti, PyTorch 2.7.1, BF16, SDPA, ohne `torch.compile`, vier Schritte, 512 × 512 bei 25 Bildern/s. Erster Lauf mit Deutsch, Englisch, Nahaufnahme und simulierter Tonpause. Laden 54,1 s, erste Bildvorbereitung 16,4 s, erster Block 3,40 s. Danach im Mittel 0,968 s für 24 Bilder bzw. 0,96 s Video, entsprechend 24,8 Bildern/s einschließlich Sprachkodierung und Kopie zur CPU, ohne Videoexport. 22 von 49 warmen Blöcken überschritten ihre Abspieldauer. PyTorch belegte maximal 5.114 MiB und reservierte bis 5.668 MiB. Kartenweit wurden bis zu 8.472 MiB inklusive anderer Prozesse beobachtet. Die Pause begann bei bereits geschlossenem Mund. Eine echte Unterbrechung und die Zeit bis zur ersten gemeinsamen Ton- und Bildausgabe bleiben offen.

**Lokale Nachweise.** Unter `.local/lam-test/history/2026-12-16-flashhead-01/` liegen `Blindtest.mp4`, `Sprache.mp4` (Auflösung des Blindtests in anderer Reihenfolge), `Mimik.mp4`, `FlashHead.mp4`, `report.json`, `metrics.cjs`, `check.cjs`, `gpu.csv` und die Messprotokolle `*-run.json`. Im Blindtest ist A FlashHead mit korrigiertem Timing, B LAM und C LAM mit 4D-Korrektur. Kein Umbau des Hauptmodus.

**FlashHead Lite · Auflösung und Augen, 16.12.2026**

Das 14-Sekunden-Video wurde mit demselben Porträt, Bildausschnitt, Ton und Seed 42 in 512 × 512 und 768 × 768 neu generiert. Je Auflösung ein Lauf. Die höhere Auflösung verändert auch die erzeugten Bewegungen.

- **Wo Details verloren gehen.** Beim unbewegten Porträt verändert schon das interne Kodieren und Dekodieren mit dem LTX-VAE in 512 die Iris und die Lichtreflexe. Im unkomprimierten generierten Bild sind die Augen bereits weich. Der erneut kodierte erste 512-Export war laut SHA-256 bytegleich mit `smile-raw.mp4`. Der Vergleich der unkomprimierten Bilder mit dem bisherigen `FlashHead.mp4` ergab im Gesichtsausschnitt von 200 × 244 Pixeln einen mittleren Helligkeits-SSIM von 0,9865. Das spricht für einen kleinen zusätzlichen Exportverlust. Der Wert bewertet keine Blickrichtung oder Mimik.
- **Schärfe und Ausdruck.** Bei 768 sind Haut, Augen und Haare klarer. Zwischen 11,6 und 12,6 s fällt das Lächeln schwächer aus. Die mittlere Mundbreite bei 96 Einheiten Irisabstand sinkt von 79,1 auf 72,3. Für die Messung wurde die 768-Ausgabe auf dieselbe Größe wie die 512-Ausgabe gebracht. Die Ursache der unterschiedlichen Mimik lässt sich mit einem Lauf je Auflösung nicht isolieren.
- **Geschwindigkeit.** Ohne den ersten Block erreichen die je 14 folgenden Blöcke 25,0 bzw. 11,4 generierte Bilder/s auf der RTX 5060 Ti. Beide Dateien spielen mit 25 Bildern/s. 768 dient als Qualitätsreferenz. Vor einem Wechsel dieselbe Lachsequenz mit mehreren Seeds prüfen und auf Pupillen, Lichtreflexe, Blinzeln und stabile Zähne achten.
- **Nachweise.** Im Unterordner `quality/` des obigen Versuchs liegen `Vergleich.mp4`, `FlashHead-768.mp4`, `Details.png`, `quality.py` und die Messprotokolle. Die 512-Seite im Vergleich ist für gleich große Gesichter vergrößert. Die 768-Seite zeigt einen Ausschnitt in Originalgröße.

**Master Video 2 · Pro, Augen und Laufzeit, 16.12.2026**

Versuchsaufbau wie im Auflösungstest, 14 Sekunden Nahaufnahme mit Originalton, 25 Bilder/s und Seed 42. Das neutrale Porträt, die Audiodaten und der Bildausschnitt sind bei den quadratischen Varianten gleich. Pro wechselt das gesamte Modell einschließlich Wan-VAE. Ein Unterschied lässt sich keinem einzelnen Bauteil zuordnen.

| Variante                              | Generierte Bilder/s nach dem ersten Block | Spitzenbelegung durch PyTorch | Beobachtung                                                                    |
| ------------------------------------- | ----------------------------------------: | ----------------------------: | ------------------------------------------------------------------------------ |
| Lite 512 mit CUDA Graphs              |                                      26,7 |                     5.097 MiB | Alle 360 Rohbilder einschließlich Auslauf bytegleich mit Lite 512 ohne Graphen |
| Lite 512 mit drei bzw. zwei Schritten |                            31,5 bzw. 38,4 |                     5.137 MiB | Abweichende Augen, schwächeres Lächeln                                         |
| Lite 384 × 512 mit vier Schritten     |                                      30,2 |                     4.854 MiB | Seiten beschnitten, Gesicht in gleicher Eingabegröße, veränderte Mimik         |
| Pro 512 mit vier Schritten            |                                       3,0 |                     6.220 MiB | Deutlichere Iris, Haut und Haare, mit neutralem Porträt schwächeres Lächeln    |

Zeiten auf der RTX 5060 Ti einschließlich Audioverarbeitung und Rückkopie der Bilder zur CPU, ohne Nachbearbeitung und Dateiexport. Die Graphen beschleunigen den wiederholten Modellaufruf. Lite erzeugt 24 Bilder pro Block, Pro 28. Auch der Hochformatlauf liefert einen auf 25 Bilder/s angelegten Film. 30,2 Bilder/s Rechendurchsatz allein erfüllen die Live-Abnahme nicht.

**Persönliches Detailmodell.** Ein separates Faltungsnetz lernt aus sechs Porträts und 324 Bildern des Studio-Videos, wie sich Details nach dem Lite-Codec wiederherstellen lassen. Die Nahaufnahme für den Vergleich blieb beim Training außen vor. Von 540 Bildpaaren blieben 54 Studiobilder und 36 Varianten eines Porträts vom Training ausgeschlossen. Auf 27 zur Modellauswahl verwendeten Augenausschnitten stieg der PSNR von 30,916 dB mit bikubischer Vergrößerung auf 31,113 dB nach 2.000 Schritten. Der kleine Gewinn gilt für rekonstruierte Referenzbilder. Für die generierten Augen fehlt eine pixelgenaue Vorlage.

Das Netz ergänzt Details im Gesicht mit stärkerer Gewichtung der Augen. Optischer Fluss gleicht die Ergänzungen zwischen den Bildern ab. Im Augenbereich sank die mittlere bewegungskorrigierte Änderung der ergänzten Details bei Lite von 0,87 auf 0,49 und bei Pro von 0,81 auf 0,48 Stufen je 8-Bit-Farbkanal. Das misst die Glättung des Zusatzsignals. Blickrichtung und Pupillenform bleiben vom Basismodell abhängig. Die Nachbearbeitung allein erreichte rund 29 Bilder/s. Die 1024er-Ausgaben sind zweifach vergrößert.

**Bewegungskontrolle.** Über je 350 Bilder wich die gemessene Lippenöffnung mit Detailmodell im Mittel um 0,28 (Lite) bzw. 0,22 (Pro) Einheiten vom jeweiligen Ausgangsfilm ab, bezogen auf 96 Einheiten Irisabstand. Zwischen 11,6 und 12,6 s betrug die mittlere Mundbreite bei Lite 79,11, mit Detailmodell 79,14 und bei Pro 73,77. Die Mundbreite erfasst nur einen Teil des Lächelns.

**Lokale Nachweise.** Im Ordner `.local/lam-test/history/2026-12-16-flashhead-01/study2/` liegen `Vergleich.mp4`, die Einzelvideos, der lokale Modellstand `detail.pt`, Skripte und Messdaten. `assessment.json` enthält die Bewegungsauswertung. Der laufende Master bleibt unverändert.

**Pro mit leicht lächelndem Startbild.** In `Startbilder.mp4` steht rechts ein weiterer Pro-Lauf mit Porträt Nr. 10. Augen, Haut und Zähne wirken im Einzelbild bei 12,52 s überzeugender. Über die gesamte Sekunde von 11,6 bis 12,6 s ist der Mund zwar breiter (80,17), bleibt aber oft geschlossen (mittlere Öffnung 1,75 gegenüber 11,80 bei Lite). Auch Kopfhaltung und Bildausschnitt unterscheiden sich. Der seitliche Blick und die längeren Lidschlüsse sind noch zu prüfen. Für vorbereitete Videos ist `pro-smile.mp4` die visuelle Referenz. Für interaktive Versuche bleibt `portrait.mp4` wegen des Durchsatzes interessant. `Startbilder.mp4` und `Vergleich.mp4` sowie die sechs gezeigten Einzelvarianten wurden mit FFmpeg einschließlich Ton vollständig dekodiert.

**Persönlicher Renderer · Bewegungsprobe vom 16.12.2026**

Das Experiment arbeitet getrennt von der laufenden Master-Vorschau. Grundlage sind [LivePortrait](https://github.com/KwaiVGI/LivePortrait/tree/9b294b3d0536135442ea73cb01e6cb3ca7029dd3) und die [vier Basismodelle](https://huggingface.co/KwaiVGI/LivePortrait/tree/82a4fa6735ca58432b6ce39301b4b9ee066dea47/liveportrait/base_models). Die Gewichte sind über SHA-256 im Skript festgelegt. Die Auswertung nutzt das vorhandene MediaPipe-Tracking. Es werden keine InsightFace-Modelle geladen. Die Prüfung der Nutzungsrechte für eine Veröffentlichung einschließlich der synthetischen Trainingsdaten bleibt offen.

- Die drei Lernclips enthalten 668 Bilder. Jeweils die letzten zehn dienen der Modellwahl. Das Training nutzt 638 Bilder in benachbarten Paaren mit höherem Gewicht für Mund und Augen. Die Referenzen stammen aus demselben Clip. Trainiert werden 21.732 Parameter einer zusätzlichen Schichtengruppe im Bilddecoder. Die vortrainierten Gewichte bleiben fest. Schritt 1.200 von 1.350 senkt den gewichteten absoluten Bildfehler auf den 30 Kontrollbildern von 0,133057 auf 0,132551. Die erste Fassung mit freien Farbänderungen erzeugte Flecken und wurde verworfen. Die zweite begrenzt die Änderungen auf lokale Helligkeitsdetails. Die Haut wirkt teils weicher als ohne Anpassung.
- Der Trainingscontainer hat keinen Zugriff auf die zur Prüfung zurückgehaltene Nahaufnahme. Ein eigener Container extrahiert pro Bild 63 Ausdruckswerte für 21 räumliche Punkte, drei Winkel, Skalierung und zwei Verschiebungen. Der Renderer bekommt nur diese 69 Werte, das separate Porträt Nr. 10 und die Modellgewichte. Er glättet die Bewegung kausal, übernimmt den Mundausdruck und überträgt die Augenbewegung relativ zur Ausgangsstellung. Der Ton wird erst beim Export ergänzt. Der obere Bildrand der Aufnahme ist angeschnitten und im Vergleich aufgefüllt. Nach Sichtung der ersten Fassung wurde die Blickkalibrierung geändert. Die Aufnahme ist daher kein unabhängiger Blindtest.
- Die Messung erfasst 336 Einzelaufrufe mit CUDA Graph nach dem Aufwärmen einschließlich Rückkopie der Basis- und persönlichen Ausgabe. Bei 512 × 512 Pixeln benötigt die RTX 5060 Ti 25,03 s für 14 s Inhalt, entsprechend 13,43 Bildern/s. Median 73,56 ms, 95. Perzentil 79,56 ms. Bewegungsanalyse, Videoexport und Gesprächslogik sind nicht enthalten. Die 24 Bilder/s im Export sind die Geschwindigkeit der Vorlage. Alle vier MP4-Ausgaben wurden mit Ton vollständig dekodiert und haben je 336 verschiedene Bilder.

MediaPipe-Abstände in Einheiten eines auf 96 normierten Irisabstands. Die Fehler sind mittlere absolute Unterschiede über 14 s zum zeitlich nächsten Bild. Die Spalten zum Lächeln enthalten Mittelwerte zwischen 11,6 und 12,6 s.

| Variante                                      | Mundöffnung beim Lächeln | Mundbreite beim Lächeln | Fehler Mundöffnung | Fehler Mundbreite | Fehler Lidöffnung |
| --------------------------------------------- | -----------------------: | ----------------------: | -----------------: | ----------------: | ----------------: |
| Omni Flash, Vorlage                           |                    15,39 |                   95,70 |                  0 |                 0 |                 0 |
| LivePortrait mit derselben Bewegungssteuerung |                    13,48 |                  103,76 |               2,16 |              9,67 |              0,80 |
| Mit persönlicher Decoder-Erweiterung          |                    13,70 |                  103,85 |               2,10 |              9,64 |              0,76 |
| FlashHead Pro mit leichtem Lächeln            |                     1,75 |                   80,17 |               8,83 |              6,85 |              2,89 |

**Auswertung nach Sichtung durch den Nutzer** – „Master / persönlich“ zeigt in Bewegung deutlich sichtbare KI-Artefakte. Die geringen Abweichungen der Mund- und Lidöffnung erfassen diese Fehler nicht. Der Versuch endet hier. Eine Sprachsteuerung für diese Fassung wird zurückgestellt. FlashHead Pro mit leichtem Lächeln ist für vorbereitete Videos nutzbar. Es erhielt nur Ton und Porträt, während der persönliche Renderer die aufgezeichnete Mimik erhielt. Mit rund 3 berechneten Bildern/s auf der RTX 5060 Ti bleibt Pro unter dem Ziel für Live-Gespräche.

Lokale Belege liegen unter `.local/lam-test/history/2026-12-16-renderer-01/`. `Vergleich.mp4` zeigt Vorlage, persönliche Ausgabe und FlashHead Pro. `Training.mp4` isoliert die Erweiterung mit identischer Steuerung. `personal.mp4` und `base.mp4` sind die Einzelvideos. Messungen und Gewichte liegen in `motion-report.json`, `render/timing.json`, `fit/training.json` und `fit/head.pt`.

Vor der Wiederholung mit PowerShell 7 die [LivePortrait-Gruppe wiederherstellen](../archive/creator-legacy/INDEX.md#wiederherstellung). [personal-renderer.ps1](../archive/creator-legacy/scripts/avatar/personal-renderer.ps1) benötigt einen eigenen Arbeitsordner (`-Run`). Lege dort vorab den geprüften LivePortrait-Checkout unter `LP` und die vier im Skript aufgeführten Gewichtsdateien ab. Das Skript prüft Commit und Prüfsummen lokal. Die GPU-Container laufen ohne Netzwerk.

1. Übergib bei `prepare` das Trainingsmanifest (`-Training`), das Zielporträt (`-Portrait`), den zurückgehaltenen Prüfclip (`-Source`) und die passenden Ausschnitte (`-PortraitCrop`, `-SourceCrop`). Das Manifest ist eine JSON-Liste mit genau drei Einträgen mit `video`, `landmarks`, `crop` und `trackCrop`. Videos und Landmarken müssen neben dem Manifest liegen. Gib die Ausschnitte jeweils als `Größe:x:y` in Quellpixeln an.
2. Führe nacheinander `train`, `extract` und `render` mit demselben `-Run` aus. Bei `export` werden zusätzlich `-Source`, `-SourceCrop`, `-Pro` und `-ProCrop` für den Vergleich benötigt.
3. Übergib [measure-personal-renderer.ps1](../archive/creator-legacy/scripts/avatar/measure-personal-renderer.ps1) den Arbeitsordner, denselben Prüfclip mit Ausschnitt und die Landmarken des Pro-Vergleichs über `-Run`, `-Source`, `-SourceCrop` und `-ProMarks`.

**FlashHead Pro mit leichtem Lächeln · Qualitätslauf vom 16.12.2026**

Für vorbereitete Videos bleibt Porträt Nr. 10 die Referenz. Die neue Fassung liegt unter `.local/lam-test/history/2026-12-16-flashhead-01/pro-motion/`. Der Livebetrieb und die Modellgewichte bleiben unverändert.

- `FlashHead-Pro-HD.mp4` erhält die Bewegung des ausgewählten Laufs aus `../study2/pro-smile.rgb`. Die Ausgabe verwendet die Bilder 2 bis 351 bei 25 Bildern/s mit der ursprünglichen Tonspur. Über die Mundöffnung aus der Nahaufnahme stieg die Korrelation bei gleichem Zeitstempel von 0,478 auf 0,624. Der beste Versatz im 40-ms-Raster lag danach bei 0 ms. Diese Korrektur gilt nur für diesen Clip.
- `Vergleich.mp4` zeigt zu identischen Bewegungsphasen links den vergrößerten Pro-Ausschnitt und rechts die Nachbearbeitung. `Details.png` zeigt 12,44 s. Die 1024 × 1024 Pixel entstehen aus 512 × 512. Optischer Fluss richtet feine Helligkeitsdetails des Porträts aus und stabilisiert sie über die Zeit. Der Mund übernimmt keine Textur des geschlossenen Referenzmunds. Die Iris erhält Details abhängig von Lidöffnung und sichtbarer Pupille. Blickrichtung und Lidschlag stammen weiterhin aus Pro. Beim seitlichen Blick um 12,5 s wirken die Augen stellenweise weich.
- `FlashHead-Pro-DE.mp4` ist ein neuer Lauf ohne Zeitkorrektur. 9 von 10 markierten P/B/M-Kontakten erreichten innerhalb von ±35 ms einen Lippenspalt unter einer Einheit bei normiertem Augenabstand 96. Messung in `check.cjs` und `report.json`. Das ist ein Test des Lippenschlusses. Die Natürlichkeit von Zähnen und Mimik muss visuell beurteilt werden.
- RTX 5060 Ti, vier Schritte, Seed 42, 28 Bilder pro Block. Nach dem ersten Block stieg die Generierung mit CUDA Graph, kombinierten Triton-Operationen und angepasster VAE-Speicheranordnung von 3,04 auf 4,05 Bilder/s. Die belegte Speicherspitze laut PyTorch sank von 6220 auf 5830 MiB. Belege in `../study2/pro-smile.json` und `test/smile.json`. Tracking, Nachbearbeitung und Export kommen hinzu. Neue Läufe können bei gleichem Seed in der Mimik abweichen. Der Versuch mit nativen 640 Pixeln erreichte 2,30 Bilder/s und zeigte um 2,24 s einen sichtbaren Augenfehler.

Neue kurze Aufnahmen mit PowerShell 7 aus dem Projektverzeichnis erzeugen. Der Befehl nutzt den vorhandenen lokalen Container `master-flashhead-01`, dessen Modelle, `study2/p4.png`, `pro-motion/ref.png` und den lokalen Gesichtstracker. Maximal 480 Bilder bzw. 19,2 s pro Aufnahme. Jeder Lauf erhält einen eigenen Ordner unter `pro-motion/` mit `FlashHead-Pro.mp4` und den unkomprimierten Zwischenbildern.

```powershell
pwsh -NoProfile -File scripts/avatar/render-flashhead-pro.ps1 -Audio .local/lam-test/history/2026-12-16-flashhead-01/chat.wav
```

**Weitere Prüfung**

1. Den Zeitversatz mit weiteren Stimmen und längeren Sätzen prüfen. Für den Hauptmodus bleiben 30 unterschiedliche Bilder/s und die Prüfung der Nutzungsbedingungen vor einer Integration erforderlich.
2. Je Sprache 20 Sekunden mit Zuhören, aufkommendem Lächeln, Sprechen mit weiter bestehendem Lächeln, kurzem Lachen und Rückkehr zur Ruhe vergleichen. Gleiche Audiospur je Variante verwenden. Fehlende Steuerbarkeit einer Reaktion festhalten. Separat mit einer Unterbrechung prüfen, ob der Mund schließt und die nächste Reaktion aus der aktuellen Pose beginnt.
3. Im [Blindvergleich](#blindvergleich-bei-der-auswahl-weiterer-modelle) zuerst bei normaler Geschwindigkeit urteilen. Dann Übergänge, Zahnflackern, Verdeckung durch die Lippen, Kieferbewegung, Wangen, Lider und Identität bildweise prüfen. Spitzen-VRAM, Rechenzeit je Videosekunde und bei Livebetrieb erste gemeinsame Ton- und Bildausgabe sowie Abbruchverzögerung erfassen.
4. Bei sichtbarem Gewinn die Reaktionssteuerung aus A4 mit gemeinsamen emotionalen Hinweisen für Stimme und Gesicht erproben. Bei verbleibenden anatomischen Fehlern GNM isoliert untersuchen. Die Idee einer Bibliothek mit 62 Clips und weiteres persönliches Training zurückstellen, bis die fehlenden Bewegungen im Vergleich belegt sind. Ein Rendererwechsel bleibt offen.

#### Vergleichskandidaten

**Recherche vom 16.12.2026** – Video, Dokumentation und Quellcode wurden geprüft. Humanoit, CharBaby und die Haut-LoRA sind noch nicht lokal im Master getestet. LAM/AvatarZ bleibt der Vergleichsstand. Für die drei Versuche zunächst vorhandene Aufnahmen und synthetische Sprache verwenden.

1. **Humanoit für A2 und R6.** Im [Video des Autors](https://x.com/azakhary/status/2132220626429424111) zeigen Sekunde 2 bis 7 die Augen. Die [Sprachfunktion](https://github.com/azakhary/humanoit/blob/d1563cc1858a198827e33fde001083585a5249cb/scripts/speech/metahuman.py) berechnet eine Aufnahme vorab. Zuerst die Bewegungsprinzipien aus A2 am vorhandenen Kopf testen. [Augenoberfläche und Tränenfilm](https://github.com/azakhary/humanoit/blob/d1563cc1858a198827e33fde001083585a5249cb/src/portrait/eye-accessories.js) nur bei geeigneter Geometrie separat vergleichen. Beim [GLB-Export](https://github.com/azakhary/humanoit/blob/main/docs/editor.md) außerhalb des Editors prüfen, welche Augenmaterialien, Gesichtskanäle und Kleidungsstücke erhalten bleiben. [Companion und Sprachmodelle](https://github.com/azakhary/humanoit/blob/main/docs/companion.md) sowie [Epic-Daten und weitere Komponenten](https://github.com/azakhary/humanoit/blob/main/LICENSES.md) separat auf Verfügbarkeit und Nutzungsrechte prüfen.
2. **CharBaby für A7 und R2.** Zuerst Lautübergänge isoliert testen. Anschließend den [3D-Aufbau](https://github.com/directed-games/charbaby) im isolierten Versuch auf 16 GB mit demselben Frontfoto prüfen. Fehlende Dreiviertel-, Profil- und Rückansicht im Importbericht festhalten. Kein Ersatz durch erfundene Ansichten im direkten Vergleich. Erstellung, Spitzen-VRAM und Wiedergabe getrennt messen. Am GLB die angekündigten 52 ARKit-Kanäle und 15 Mundformen auflisten und Lider, Kiefer, Mundinnenraum, Hals und Haare mit denselben Bewegungswerten wie bei LAM prüfen. Laut [Roadmap](https://github.com/directed-games/charbaby/blob/main/docs/ROADMAP.md) sind Augen, Haare und visuelle Freigabe offen. Die Entwicklungsmaschine des Projekts hat 24 GB.
3. **Ideogram 4.6 Skin Texture LoRA für A8.** Nur bei belegtem Hautproblem dieselbe Textur mit und ohne Bearbeitung vergleichen. Geometrie, Licht und Bewegung konstant halten. Die [Modellkarte](https://huggingface.co/rdg0409/ideogram-4.6-dev-skin-texture-lora/tree/8949ffd476bdd3505fb8014133c69f8498117bde) nennt mögliche Verschiebungen von Augen, Nase und Mund. Bei solchen Änderungen, Flackern oder sichtbarem Bruch zwischen Gesicht und Hals verwerfen. Die [berichteten 13,35–13,80 GB](https://x.com/superfang119/status/2132851539849232523) betreffen einen fremden INT8-Bildtest. Kein lokaler Leistungsnachweis und kein Mimiktraining.

**Auswahl für R6** – LAM, CharBaby und einen verwendbaren Humanoit-Export mit identischem Ausschnitt, PCM und vorgegebenem Blickverlauf vergleichen. Kann ein Export die eigene Identität oder externe Steuerwerte nicht wiedergeben, nur seine geeigneten Einzelkomponenten bewerten. Ein Wechsel setzt den Blindvergleich und die technischen Kriterien aus Abschnitt 5 voraus. B und C nur bei einem konkret dokumentierten Defizit verfolgen.

| Prototyp                       | Erste Umsetzung                                                                                                                                           | Entscheidender Test                                                                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A · Steuerbarer 3D-Avatar (R2) | [AvatarZ](https://github.com/payner35/avatarz) mit LAM-20K und Wav2ARKit als lokaler Vergleich. CharBaby und Humanoit unter denselben Bedingungen prüfen. | Neun Blickziele während der Sprache, Lidschluss und Atmung bei stabiler Identität. Fehlende Kanäle und notwendige Formatkonvertierungen dokumentieren. |
| B · Neuronale Mundregion (R2b) | MuseTalk mit TensorRT auf derselben bewegten Porträtsequenz jeweils ein- und ausschalten.                                                                 | Verbesserte Artikulation ohne flackernde Übergänge an Lippen, Wangen und Kiefer. Augen und Kopf müssen der Eingangsbewegung folgen.                    |
| C · Interaktives Video (R1a)   | AVTR-1 mit getrennter Sprech- und Zuhörspur. [DigiBox](https://github.com/DocWorkBox/DigiBox) als Windows-Referenz prüfen.                                | Reaktionen auf die Gegenstimme, Unterbrechbarkeit und Übernahme vorgegebener Blickwechsel getrennt testen.                                             |

**Auswahl** – A hat bei vergleichbarer sichtbarer Qualität Vorrang, weil wir die Bewegungen selbst trainieren wollen. B nur bei messbarem Gewinn gegenüber demselben Ausgangsbild ergänzen. C bleibt bei fehlender Steuerbarkeit eine Referenz für Gesprächsdynamik. R3 mit MimicTalk gezielt bei Identitätsproblemen aufrufen. Externe Dienste sind für die erste Lieferung optional.

**Zugriff und Reproduzierbarkeit** – Die Hugging-Face-API bestätigt Dateilisten für die drei Kandidaten, LAM Audio2Expression und beide Datensätze aus A5. AVTR-1 verlangt eine Zugriffsfreigabe. Die übrigen fünf Verzeichnisse waren frei einsehbar. Vor jedem Versuch die Revision festhalten, nur benötigte Dateien laden und Fremdgewichte gegen die Originalquelle prüfen. Ein Bestandsverzeichnis belegt weder einen erfolgreichen Modellstart noch die Erlaubnis zur Weitergabe.

#### Erste Versuche auf dem eigenen PC

| Schritt | Versuch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Prüfnachweis und Entscheidung                                                                                                                                                                                                                                       |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1      | Pro Kandidat Commit, Modellquelle, Prüfsummen, Lizenzen von Code, Gewichten und Daten festhalten. Getrennte GPU-Container ohne Projektgeheimnisse und ohne öffentliche Weboberfläche verwenden.                                                                                                                                                                                                                                                                                                             | Vorab CUDA-Kernel, benötigte Erweiterungen und einen Beispieldurchlauf prüfen. Treiber 621.47 unverändert lassen. Welche Gewichte tatsächlich beschaffbar sind, im Protokoll festhalten.                                                                            |
| R1a     | [AVTR-1](https://github.com/avaturn-live/avtr-1) nach Zugangs- und Rechteprüfung in einem Linux-Container mit passender CUDA-12.x- und TensorRT-10.x-Version testen. Bei fehlendem Zugang C auslassen und A und B auswerten.                                                                                                                                                                                                                                                                                | Mit simulierten getrennten Tonspuren Ruhe, reines Zuhören, Sprechen und Unterbrechung testen. Aktives Zuhören gegen dieselbe Szene mit stummer Gegenspur vergleichen.                                                                                               |
| R2      | Mit [model.safetensors](https://huggingface.co/3DAIGC/LAM-20K/tree/main) und [LAM](https://github.com/aigc3d/LAM) aus dem vorhandenen Porträt einen Avatar erzeugen. WebGL-Vorschau lokal laden. [Gewichtslizenz](https://github.com/aigc3d/LAM/blob/main/LICENSE_WEIGHT) separat prüfen.                                                                                                                                                                                                                   | Neun Blickziele, unabhängigen Lidschluss, Kiefer und kleine Kopfbewegungen prüfen. Hals, Haare und sichtbare Schultern im Zielausschnitt bewerten. Einzelbildrekonstruktion separat vom Training ausweisen.                                                         |
| R2b     | [VisualLLM](https://github.com/Triple3Pww/visualllm) nennt eine RTX 5060 Ti und [20 FPS als Standard](https://github.com/Triple3Pww/visualllm/blob/main/local_services/musetalk_server/app.py). Vortrainiertes MuseTalk zuerst ohne und dann mit lokal erzeugter TensorRT-Engine messen.                                                                                                                                                                                                                    | Export, Startzeit, Durchsatz, laufenden Speicherbedarf und Zeitversatz prüfen. 20 FPS sind eine Konfiguration. Für A8 die tatsächlich generierte Bildrate messen. Kein vollständiges MuseTalk-Training einplanen.                                                   |
| R3      | [MimicTalk](https://github.com/yerfor/MimicTalk) als eigenständige Alternative mit Batchgröße 1 testen. [HF-Kopie der Checkpoints](https://huggingface.co/mrbear1024/mimictalk/tree/main) mit dem Original abgleichen. Das [Trainingsskript](https://github.com/yerfor/MimicTalk/blob/main/inference/train_mimictalk_on_a_video.py) akzeptiert Bildpfade. Zuerst die gesamte Vorverarbeitung mit dem Foto testen, anschließend separat mit einem freigegebenen Sprechvideo der Zielperson, falls vorhanden. | Die Autoren nennen rund 8 GB VRAM und zeigen ein Beispiel mit 20 Sekunden Video und 2.000 Schritten. Nach kurzem Probelauf Checkpoint speichern, neu laden und mit unbekanntem Satz vergleichen. Ohne Zielvideo bleibt die videospezifische Personalisierung offen. |
| R4      | Bestehendes Porträt und verfügbare Prototypen A bis C mit identischer Zielauflösung messen. Erzeugung, Training, Laden und Wiedergabe getrennt protokollieren.                                                                                                                                                                                                                                                                                                                                              | Spitzenwerte für VRAM und RAM, Zeit zum ersten Bild und Dauerleistung festhalten. Bei Dateiausgabe nur Offline-Durchsatz melden. Streaming und Abbruch müssen separat funktionieren.                                                                                |
| R5      | Dieselben fünf PCM-Sätze aus A7 verwenden. [LAM Audio2Expression](https://github.com/aigc3d/LAM_Audio2Expression) mit dem [Streaming-Paket](https://huggingface.co/3DAIGC/LAM_audio2exp/tree/main) gegen HeadAudio vergleichen, soweit beide auf dasselbe Gesicht abbildbar sind.                                                                                                                                                                                                                           | Zeitmarken, Mundschluss und Rundung vergleichen. Abweichende Gesichter oder Stimmen als Einschränkung kennzeichnen.                                                                                                                                                 |
| R6      | A0-Szenen und Minimaltest aus A2 nebeneinander prüfen. Pro System verfügbare Kanäle für Iris, Lider, Kiefer, Kopf und Rumpf protokollieren.                                                                                                                                                                                                                                                                                                                                                                 | Kandidaten als direkt steuerbar, nur über Audio/Video steuerbar oder ungeeignet einordnen. Fehlende Steuerbarkeit ausdrücklich markieren. Ein gutes Offline-Video genügt als visuelle Referenz.                                                                     |

Für A die [Augensteuerung von AvatarZ](https://github.com/payner35/avatarz/blob/main/src/life/eyes.ts) mit festen Zielpunkten und reproduzierbaren Blickwechseln testen. Nur einen Treiber pro Kanal aktivieren. Wenn das eigene Blickmodell übernimmt, die automatische Blickwanderung deaktivieren.

**R2 und R6 in der Vorschau** – Der [Splat-Renderer von AvatarZ](https://github.com/payner35/avatarz/blob/54dcccf96f3d73aa58474c51c3417bae484e577c/src/render/splat.ts) überlässt den Rumpf dem Animationsclip. In Master bewegt [lamBust.ts](../src/modules/master/avatar/lamBust.ts) den ergänzten Oberkörper. Bei ruhigem Kopf und bei Kopfneigung den Übergang zu Hals und Schultern prüfen. Nur sichtbar wirksame Kanäle als trainierbar einplanen.

Für AVTR-1 die Dauer je Fünferblock nach dem Aufwärmen messen. Bei 25 Bildern/s entsprechen fünf Bilder 200 ms. Die Modellkarte nennt 166 ms auf einer RTX 4060 Ti. Auf unserer Karte Median, 95. Perzentil, Rückstau über 60 Sekunden und die gesamte Verzögerung bis zur sichtbaren Reaktion getrennt erfassen. Bei gleichem Audio mit mehreren Durchläufen prüfen, ob der Avatar in Sprechpausen fremde Sprache fälschlich mit den Lippen mitformt.

Vor R1a die [getrennten Bedingungen für Gewichte, Renderer, Streamer und InsightFace](https://github.com/avaturn-live/avtr-1#license) sowie die Einwilligung für die verwendete Identität prüfen. Keine Trainingsfunktion für AVTR-1 voraussetzen. Bei LAM die Angaben der Modellkarte und die Gewichtslizenz vor einer Weitergabe abgleichen.

**Entscheidung vor der Freigabe von R8** – Die lokale Vorschau bleibt ein Versuch. Stabile Identität, brauchbarer Oberkörperausschnitt und kontrollierbare Augen müssen im Gespräch nachgewiesen sein. Bis dahin bleibt der bisherige Renderer auswählbar. Fehlende Handsteuerung ist kein Ausschlussgrund.

Für R8 einen Integrationstest mit vorgegebenem Blickwechsel und gleichzeitigem Sprachsignal verlangen. Kann der Renderer keine externen Blickwerte annehmen, bleibt er als Videovergleich erhalten. Ein eigener Blickklassifikator ist nur wirksam, wenn seine Ausgabe im gesendeten Bild sichtbar wird. Kein Zusammenschalten inkompatibler Checkpoints.

#### Weiterverwendung im Master-System

| Schritt | Umsetzung                                                                                                                                                                                                                                                                                             | Grenze                                                                                                                                                                                           |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| R7      | In A5/A6 [S3 Conversational Gaze](https://github.com/EvanSamaa/S3_conversational_gaze) als Vergleich für Blickkontakt und Blickabwendung prüfen. Das [Trainingsskript](https://github.com/EvanSamaa/S3_conversational_gaze/blob/main/scripts/train_aversion.py) benötigt vorbereitete Gesprächsdaten. | Der trainierte Klassifikator und das Modell für rhythmische Kopfbewegungen fehlen im Release. Blickziel, Lidbewegung und Atmung bleiben eigene Steueraufgaben. GPL-3.0 vor Codeübernahme prüfen. |
| R8      | Den ausgewählten Renderer hinter einem Adapter mit Laden, Pose, Audio, Abbruch und Freigabe der GPU-Ressourcen anbinden. [OpenAvatarChat](https://github.com/HumanAIGC-Engineering/OpenAvatarChat) und [Realtime Avatar](https://github.com/ath92/realtime-avatar) als Integrationsbeispiele prüfen.  | WebGL für lokal steuerbare Modelle bevorzugen. WebRTC erst bei extern gerenderten Bildern prüfen. Bestehende Rust-Sitzung, ModelHub und GLB-Auswahl erhalten.                                    |
| R9      | Im Studio getrennt ausweisen, ob ein Avatar aus einem Bild erzeugt, ein Personenmodell angepasst oder eine Verhaltensversion trainiert wurde.                                                                                                                                                         | Pro Ergebnis passende Modellversion, Eingabeformat und kompatiblen Renderer speichern. Modellgewichte verschiedener Systeme sind nicht ohne Weiteres austauschbar.                               |
| R10     | Erst bei belegtem Engpass aus A8 einen externen Vergleich mit [SparkLive](https://github.com/Enntity/sparklive) oder [FlashHead](https://github.com/Soul-AILab/SoulX-FlashHead) kalkulieren.                                                                                                          | Mietdauer für Einrichtung und Training von laufenden Gesprächskosten trennen. Keine Buchung oder Datenübertragung ohne Freigabe.                                                                 |

#### R6 – Aussagekraft der Avatar Arena

Im [LongCat-Bericht vom 17.11.2026, Abb. 1 und 5](https://arxiv.org/pdf/2611.18822) belegt OmniHuman 2.0 mit 1.236,7 Elo Platz 1 vor LongCat 1.6 mit 1.068,1 Elo. Im direkten Vergleich entfallen nach halber Gewichtung der Gleichstände 75,3 % auf OmniHuman. Die 33.051 Stimmen betreffen alle 15 Modellpaare mit 508 Bild-Sprach-Kombinationen. Vidu S3, AVTR-1 und LAM waren nicht im Teilnehmerfeld.

Die Studie vergleicht fertige Videos. Für Master zwei getrennte Ergebnisse dokumentieren.

- **Videobild** – Identität relativ zum Originalfoto, Haut und Haare, Mundformen, Augenbewegungen, Übergang von Hals zu Schultern und zeitliche Stabilität bewerten. Dasselbe Foto, denselben deutschen Ton, denselben Ausschnitt und eine verdeckte Modellreihenfolge verwenden. Zusätzliche Schärfe getrennt von anatomischer Plausibilität bewerten.
- **Gespräch** – Nur mit tatsächlich laufender Sitzung prüfen. 60 Sekunden Ruhe, Reaktion auf die Gegenstimme, kontrollierter Blickwechsel beim Sprechen, Zeit bis zum ersten Bild und Abbruch mitten im Wort messen. Fehlende Live-Funktionen als ungeprüft oder nicht unterstützt ausweisen. Keine gemeinsame Rangliste aus Offline-Bildqualität und Live-Reaktion bilden.

#### A8 und R10 – Optionale Verfahren für Bildqualität und Live-Betrieb

**LongCat-Video-Avatar 1.6 für vorberechnete Sequenzen**

- Die [Modellkarte](https://huggingface.co/meituan-longcat/LongCat-Video-Avatar-1.6) nennt MIT für die Gewichte, ein zusätzliches Basismodell, optionales INT8 und die Adapter DMD und OPSD. Diese verbessern die Generierung. Eine fertige Trainingspipeline für die individuelle Identität ist damit nicht belegt.
- [InferenceKey](https://inferencekey.com/research/longcat-avatar-talking-video-one-gpu) maß in einer A100-Konfiguration rund 62 GiB Spitzenbelegung und 390 Sekunden Generierungszeit für 10,12 Sekunden Video. Das ist ein Fremdtest der Standardgewichte. Für 16 GB liegt kein eigener Nachweis vor.
- Bevorzugt [WanGP mit LongCat Avatar 1.6](https://github.com/deepbeepmeep/WanGP/blob/main/defaults/longcat_avatar_v1_6.json) für einen kurzen 480p-Offlinetest prüfen. Die [INT8-ConvRot-Datei](https://huggingface.co/DeepBeepMeep/LongCat/tree/main) belegt rund 15,97 GB auf dem Datenträger. RAM, freien VRAM und Auslagerung vor dem Laden prüfen. Keine vollständige GPU-Residenz voraussetzen. Bei Bedarf [blockweise Auslagerung in ComfyUI](https://github.com/rookiestar28/ComfyUI-LongCat-Avatar) vergleichen. Ladezeit, RAM, VRAM, Sekunden je Videosekunde und Artefakte protokollieren. Bei Speichermangel abbrechen. Nur bei brauchbarem Ergebnis längere Sequenzen prüfen.

**Pruna als günstige externe Vorprüfung**

- [P-Video 2 Pro Avatar](https://docs.api.pruna.ai/guides/models/p-video-2-pro-avatar) mit einem zehnsekündigen deutschen PCM-Test als Audiodatei und festem Porträt vergleichen. Native 768p bei 24 FPS bevorzugen. Höhere Auflösungen sind hochskaliert. Bei 0,04 USD pro Sekunde kostet ein Clip rechnerisch 0,40 USD, zehn Clips 4 USD. Vorher Preise, Bildrechte, Datenverarbeitung und Budget klären. Keine Übertragung ohne Freigabe.
- Stille Audiospur separat prüfen. Nur bei erkennbar ruhendem Mund und glaubwürdiger Reaktion als Zuhörreferenz aufnehmen. Die API liefert fertige Videos. Trainingsnutzung gesondert klären. Erst bei offenem Qualitätsunterschied den teureren OmniHuman-Vergleich erwägen.

**OmniHuman 2.0 als visuelle Referenz**

- Die [fal-Schnittstelle](https://fal.ai/models/bytedance/omnihuman/v2/api) verarbeitet Bild und Audiodatei mit 4 bis 300 Sekunden Dauer. Keine verifizierte lokale Trainingspipeline oder unterbrechbare Live-Ausgabe einplanen.
- Erst nach Freigabe für Bild, Stimme und Kosten einen zehnsekündigen Vergleich mit einem A7-Testsatz erzeugen. Bei zusätzlichem Erkenntnisgewinn auf insgesamt sechs Clips erweitern. Zum [Listenpreis](https://fal.ai/models/bytedance/omnihuman/v2) von 0,105 USD je Videosekunde ergeben sich 1,05 USD für den ersten und 6,30 USD für alle sechs Clips ohne Wiederholungen. Preise vor dem Test bestätigen.

**Vidu S3 als mögliche externe Live-Komponente**

- Die [Community-Lizenz](https://github.com/shengshu-ai/Vidu-S3/blob/main/LICENSE) schließt die EU aus und sieht eine gesonderte schriftliche Genehmigung vor. Für Deutschland bis zur Freigabe keine veröffentlichten Modellmaterialien ausführen oder anpassen. Eine ausländische Miet-GPU ersetzt die Genehmigung nicht. Für die gehostete API Gebiet, Vertragsbedingungen, Datenverarbeitung und Aufbewahrung gesondert klären.
- Die [Beispielkonfigurationen](https://github.com/shengshu-ai/Vidu-S3) verwenden acht GPUs für das Studio und vier für die Offline-CLI. [Avatar Mini](https://huggingface.co/GensPI/Vidu-S3) kombiniert 19 Milliarden Parameter mit einem Refiner mit 13 Milliarden Parametern, jeweils INT8. Daher keinen lokalen Standardbetrieb auf einer einzelnen 16-GB-Karte einplanen.
- [LocAvatar](https://github.com/locraftapp/locavatar) zeigt eine optimierte Einzel-GPU-Variante. Auf einer RTX 5090 meldet das Projekt für Vidu Mini 29,7 FPS bei 30,4 GiB im Stream und 18,1 GiB im CLI-Betrieb. Für SenseNova-Realita H3 nennt es 24,3 GiB. Niedrigere WearAct-Werte betreffen virtuelle Kleidung. Keine dieser Messungen belegt einen Avatar-Livebetrieb auf 16 GB. Die [Hauptlizenz](https://github.com/locraftapp/locavatar/blob/main/LICENSE) und die [H3-Bedingungen](https://github.com/locraftapp/locavatar/blob/main/licenses/MINIMAX-H3-LICENSE) schließen die EU grundsätzlich aus. Bis zur Rechteklärung nur als technische Referenz für getrennte GPU-Prozesse, Abbruch und zeitstabile Hochskalierung behandeln.
- Für einen zulässigen Pilotversuch die [Component Edition](https://platform.vidu.com/vidu-stream/doc/s3-avatar/component/introduction) bevorzugen. Rust behält ModelHub, Gedächtnis, Werkzeuge und Sprachsynthese. Zuerst lokal mit simuliertem Dienst testen. PCM mit 24 kHz, mono, signed 16 Bit Little Endian und Antworttext per WebSocket senden, RTC-Ausgabe synchron abspielen und doppelte Tonwiedergabe verhindern. Beim Abbruch Nachrichtentyp 7 senden, restliche Samples stoppen und alte Frames verwerfen. Echtes Zuhören und externe Blickkontrolle separat nachweisen.
- Laut [Vidu-Preisliste](https://platform.vidu.com/vidu-stream/doc/s3-pricing) kostet die Komponente 0,005 USD je aktiver Sitzungssekunde, also 1,50 USD für fünf Minuten einschließlich Pausen. Vor Freigabe Preis erneut prüfen, Laufzeit begrenzen und Sitzungsende bei Abbruch, Tab-Schließen und Verbindungsfehler serverseitig kontrollieren.

#### TalkAlive und LiveAvatar

**TalkAlive · Live-Vergleich für R2b.** Der [Avatar-Workflow](https://github.com/dingguoliang8-eng/TalkAlive/blob/main/docs/avatar-pack-guide_en.md) verwendet neun vorbereitete Clips mit gemeinsamer Anfangs- und Endpose. Die Bewegungen müssen separat erzeugt oder importiert werden. Die [Demo](https://github.com/user-attachments/assets/5bc543ad-1c2f-43f1-8045-ece5d012bae9) zeigt bei 22,9 s eine Unterbrechung. Mit 25 Bildern/s lässt sich die eingeblendete Reaktionszeit von 6 ms nicht auf Bild und Ton überprüfen. Die [Projektangaben](https://github.com/dingguoliang8-eng/TalkAlive) von 25 Bildern/s und etwa 3,4 GB VRAM im laufenden Betrieb beziehen sich auf MuseTalk 1.5 auf einer RTX 4090 D. Die Übertragung von 3D-Bewegungen auf fotorealistische Clips steht auf der Roadmap.

- Zuerst eine eigene frontale LAM-Sequenz mit Blickwechsel, Atmung und ruhendem Mund aufnehmen. Für einen isolierten Vergleich MuseTalk 1.5 auf diese Sequenz anwenden und Wav2ARKit separat mit demselben Bewegungsplan und DE/EN-Ton rendern. Erst bei sichtbarem Gewinn den [WebRTC-Worker](https://github.com/dingguoliang8-eng/TalkAlive/blob/main/runtime/providers/lipsync/livetalking.py) und das vollständige Clip-Paket testen. Dafür den 24-kHz-Ton auf 16 kHz Mono in 20-ms-Blöcken umrechnen und nur eine Tonspur wiedergeben.
- Mundschärfe, Zahnflackern, Lippenversatz, hörbaren und sichtbaren Stopp sowie Übergänge mitten in einer Bewegung messen. Prüfen, ob ein ungeplanter Blickwechsel während des Sprechens möglich bleibt. Ohne freie Blicksteuerung nur den Mundvergleich weiterverfolgen. Rust und ModelHub bleiben für das Gespräch zuständig.

**Alibaba LiveAvatar · Offline-Option für R6.** Die [offizielle Implementierung](https://github.com/Alibaba-Quark/LiveAvatar) nennt 45 Bilder/s auf mehreren H800, fünf GPUs im Echtzeitpfad und 48 GB für FP8. Der [Einzelkartenpfad](https://github.com/Alibaba-Quark/LiveAvatar/blob/main/infinite_inference_single_gpu.sh) dient der Offline-Erzeugung. Für [audio.cpp mit ausgelagerten Gewichten](https://github.com/0xShug0/audio.cpp/blob/main/docs/models/liveavatar.md) meldet der Entwickler auf einer [RTX 5090](https://github.com/Alibaba-Quark/LiveAvatar/issues/59) rund fünf Minuten für elf Sekunden bei 480p und 15 GB VRAM. Nur bei einer sichtbaren Qualitätslücke einen kurzen lokalen Clip vergleichen. Keine Echtzeitannahme für 16 GB und kein belegter persönlicher Trainingsweg.

#### Alternativen nur bei konkreten Lücken

- **Augen und 3D-Personalisierung** – [Gaussian Déjà-vu](https://github.com/PeizhiYan/gaussian-dejavu) bietet einen MediaPipe-zu-FLAME-Ansatz mit Augen- und Kieferpose. Die Autoren empfehlen mindestens 24 GB für das Training. Zuerst nur die Inferenz und Abbildung der Steuerwerte auf der 16-GB-Karte prüfen.
- **Video einer Zielperson vorhanden** – [TalkingGaussian](https://github.com/Fictionarry/TalkingGaussian) dokumentiert etwa ein bis fünf Minuten bei 25 FPS. [GeneFace++](https://github.com/yerfor/GeneFacePlusPlus) ist eine Alternative für eigene Trainingsvideos. [SyncTalk](https://github.com/ZiqiaoPeng/SyncTalk) gezielt bei Problemen am Übergang von Hals und Rumpf untersuchen.
- **Artikulation unzureichend** – [Audio2Face-3D](https://github.com/NVIDIA/Audio2Face-3D-Training-Framework) erst nach Klärung der Treiberkompatibilität unter WSL2 prüfen. [MuseTalk](https://github.com/TMElyralab/MuseTalk) zunächst mit vortrainierten Gewichten vergleichen. Die dokumentierte zweite Trainingsstufe beginnt bei rund 54 GB je GPU.

**Ergebnis der Recherchephase** – Pro Kandidat einen kurzen Bericht mit Versionen, Eingaben, Beispielvideo, Messwerten, Lizenzstatus, fehlenden Funktionen und Entscheidung ablegen. Auswahl und Ablehnung am selben Prüfplan aus Abschnitt 5 begründen. Nur Komponenten mit geklärten Nutzungsrechten zur Integration freigeben.

### A1 – Feste Kamera und Bildausschnitt

- In der Three-Laufzeit Drehung durch Ziehen, Kameraträgheit und zugehörige Ereignisbehandlung entfernen. Zoom nach obigem Vorschlag entfernen. Zeiger- und Touch-Gesten zum normalen Scrollen freigeben.
- Blickachse auf Augenhöhe setzen. An Kopfbreite, Scheitel und Schultern orientieren. Bei Größenänderung neu einpassen, niemals während einer Atembewegung nachzentrieren. Zunächst das ursprüngliche Oberteil und einen festen Hintergrund beibehalten.
- Mauszeiger, Interaktionshinweise und Barrierefreiheit prüfen. Die Option für reduzierte Bewegung respektieren.
- Den [Interaktionstest](../tests/unit/modules/master/master-face-canvas-three-interaction-contract.test.ts) ändern. Zusätzlich Browseraktionen für Ziehen, Rad, Touch und Größenwechsel testen.

**Abnahme** – Identische Kameramatrix vor und nach Eingaben bei gleicher Fenstergröße. Kopfbewegung bleibt sichtbar. Scheitel, Kinn und Hals bleiben im Ausschnitt. Studio-Bedienung und Seitenrollen funktionieren.

### A2 – Augen und Blickkontakt als erster Qualitätstest

- Zunächst mit festen Steuerwerten neun Blickziele und mehrere Lidstellungen rendern. Jeweils bei neutraler Haltung und kleiner Kopfdrehung prüfen.
- Die in R6 geprüften nativen Augenkanäle verwenden. Den folgenden geometrischen Ersatz nur bei nachgewiesenen Lücken bereits vor R8 testen.
- Pro Auge Innen- und Außenwinkel, Iriszentrum, Irisradius, Lidkurven und Neutralblick am Porträt kalibrieren. Augäpfel als räumliche Geometrie hinter den Lidern testen. Verdeckungen über echte Tiefe oder eine kalibrierte Lidmaske lösen.
- Vorhandene Iris in der Grundtextur darf nicht als zweites Auge sichtbar bleiben. Fehlende Bereiche des Augenweißes und Reflexionen prüfen. Wenn eine saubere Trennung scheitert, lokal gerenderte Augenregion gegen ein neu aufgebautes Augenmodell vergleichen.
- Beide Augen auf ein gemeinsames Ziel ausrichten. Bei Kopfbewegung die Blickrichtung kompensieren. Oberlid folgt vertikaler Blickbewegung, Unterlid reagiert auf Lächeln. Augenbrauen bleiben unabhängig.
- Blickverhalten zunächst mit Fixationen, schnellen Zielwechseln, Blickrückkehr und unregelmäßigem Blinzeln steuern. Keine zufällige Verschiebung pro Bild. Feine Augenbewegungen nur übernehmen, wenn die Messung sie vom Kamerarauschen unterscheidet.
- Der Lidschluss nach dem [Humanoit-Vergleich](https://github.com/azakhary/humanoit/blob/d1563cc1858a198827e33fde001083585a5249cb/src/portrait/eye-motion.js) ist umgesetzt. Bei jeder Änderung den [Regressionstest](#messprotokoll) für beide Augen wiederholen. Ziel je Bildrate sind 0 von 1.000 Vollblinzlern unter 0,99.
- Teil- und Doppelblinzeln nur bei nachweisbarem Vorteil ins Gespräch übernehmen. Beabsichtigte Teilschlüsse separat markieren. Kleine Blickkorrekturen während Fixationen und Pupillenänderungen nur bei sichtbarem Vorteil übernehmen.

**Abnahme** – Einzelbilder und Zeitlupe ohne doppelte Pupillen, sichtbare Iris bei vollem Lidschluss, schwebende Reflexe oder ungewolltes Schielen. Der Blick bleibt bei kleinen Kopfbewegungen auf dem vorgegebenen Ziel. Erst nach diesem Test Blickdaten für längeres Training sammeln.

### A2a – Späterer Ausbau mit optionalem Webcam-Blickkontakt

- Standardmäßig aus. Nach aktiver Einwilligung Position relativ zur Kamera lokal schätzen, Blickziel kalibrieren und mit natürlichen Blickpausen verbinden. Auf sichtbare Signale wie ein Lächeln zurückhaltend reagieren. Unsichere Erkennung, mehrere Personen oder Trackingverlust führen zum neutralen Blickverhalten.
- Zugriff und Trainingsaufnahme getrennt erlauben. Keine automatische Speicherung oder Übertragung. Bei Widerruf Kamera sofort freigeben. Bis zur separaten Freigabe ausschließlich simulierte Kamera- und Mikrofoneingaben verwenden.
- **Abnahme** – Seitliche Bewegung, Lächeln, Verdeckung, verweigerte Berechtigung und Seitenwechsel simulieren. Ohne Kamera bleiben Gespräch und spontane Bewegungen verfügbar.

### A3 – Atmung, Hals und Schultern

- Brustkorbbewegung an Wirbelsäule und oberen Rumpf binden. Einatmen, Ausatmen und Pause mit weichen Übergängen und variierender Tiefe modellieren.
- Hals und Schultern schwächer und leicht zeitversetzt mitführen. Hüfte, Bildrand und Hintergrund stabil halten. Haaransatz und Kleidung bei maximaler Bewegung prüfen.
- Bei längeren Sätzen Atempausen am Sprachverlauf ausrichten. Im Zuhören dezente Haltungswechsel zulassen. Kopfbewegungen zunächst auf etwa ±15° Drehung, ±10° Nicken und ±8° Seitneigung begrenzen. Bei sichtbaren Bildfehlern enger begrenzen.
- Regelbasierte und aufgezeichnete Bewegungen mit gleicher Szene vergleichen. Keine periodische Schleife über das gesamte Porträt.

**Abnahme** – 60 Sekunden in Echtzeit und Zeitlupe. Brustkorb bewegt sich relativ zum Hintergrund. Kein Kamerawippen, keine sichtbaren Risse, keine gleichförmig wiederkehrende Gesamtbewegung. Reduzierte Bewegung deaktiviert unnötige Gesten.

### A4 – Reaktionen im Gespräch

- Einen freundlichen, persönlichen Grundton festlegen. Wortwahl, Stimme, Mimik und gespeicherte Vorlieben sollen über mehrere Gesprächsrunden zusammenpassen. Eine Vorliebe korrigieren, in einer Rückfrage prüfen und nach dem Löschen in einem neuen Gespräch auf ausbleibende Übernahme testen.
- Zustandswechsel aus der bestehenden Master-Sitzung übernehmen. Übergänge jederzeit unterbrechbar machen und aus der aktuellen Pose fortsetzen.
- Zuhören bevorzugt Blickkontakt. Nicken nur bei passender Situation. Beim Nachdenken gelegentliches kurzes Wegsehen, vor der Antwort Rückkehr. Beim Sprechen Akzente sparsam auf betonte Silben legen.
- Gesprächsunterbrechung beendet Sprachbewegungen sofort und lässt Kopf und Körper weich auslaufen. Keine verspätete Geste aus der alten Antwort.
- Für die Basis eine feste Ausdrucksstärke verwenden. Unbekannte Zustände gehen in ruhige Aufmerksamkeit über. Bei fehlendem Kontext keine Zustimmung oder Emotion erfinden.

**Abnahme** – Zehn Wiederholungen derselben Gesprächsfolge mit unterschiedlichen Startwerten. Keine starre Wiederholung, keine Zustimmung bei bloßem Geräusch, keine harten Posenwechsel. Identischer Startwert ermöglicht reproduzierbare Fehlersuche.

### A5 – Referenzvideos und Datensatz

#### Vorbereitete Daten zuerst nutzen

1. **Blickkontakt** – [S3 Gaze Aversion](https://huggingface.co/datasets/Evansamaa/S3-gaze-aversion) enthält rund 378 MB komprimierte Merkmale für Audio, Wort- und Satzzeiten, Blicklabels und Zuordnungen. Mit dem bereitgestellten Ladebeispiel zuerst einen Ausschnitt prüfen. Beide Sprecher, Framezahlen und Zeitfenster zuordnen. 1 bedeutet Blickkontakt, 0 Blickabwendung. Für diesen Versuch sind die ursprünglichen Videos entbehrlich.
2. **Haltung und Reaktionen** – Aus [Meta Seamless Interaction](https://huggingface.co/datasets/facebook/seamless-interaction) zunächst Merkmale für etwa 30 Minuten aus mehreren Dialogen auswählen. Verfügbarkeit und Zeitbasis von Blickkodierung, Gesichtsausdruck, Muskelaktivität und Körperpose je Clip prüfen. Die Kodierung erst nach Kalibrierung auf sichtbare Blickziele abbilden. Nur bei messbarem Gewinn weitere Ausschnitte beziehen.
3. **Trennung und Nutzungsrechte** – Beide Datensätze sind als CC BY-NC 4.0 ausgewiesen. Forschungsartefakte mit Datenherkunft kennzeichnen und von der regulären Auslieferung trennen. Vor weitergehender Nutzung Rechte klären oder dafür freigegebene eigene Daten verwenden. Dialoge mit beiden Sprechern und allen überlappenden Fenstern zusammenhalten. Nach Möglichkeit auch Personen über die Teilmengen hinweg trennen.

#### Synthetische Sequenzen getrennt prüfen

LongCat- oder API-Ausgaben zunächst ausschließlich als Vergleichsmaterial behandeln. Vor dem Training die Erlaubnis für diesen Zweck dokumentieren. Freigegebene Clips nach Quelle kennzeichnen, fehlerhafte Blickwechsel, Lippen und Identitätssprünge aussortieren und Varianten derselben Vorlage zusammenhalten. Erst nach einem Lauf mit echten Bewegungsdaten eine zweite Version mit synthetischen Ergänzungen trainieren. Beide auf denselben unabhängigen menschlichen Sitzungen prüfen. Nur bei nachweislichem Gewinn übernehmen. Bewegungsdaten übertragen keine Haut- oder Bildqualität auf den Renderer.

#### Eigene Aufnahmen für verbleibende Lücken

Der folgende Aufnahmeplan ist optional für den ersten Blickklassifikator. Er dient vor allem der Kalibrierung von Blickzielen, Lidern, Atmung und eigenem Bewegungsstil.

- Vorhandene lokale Erfassung um Dateiimport erweitern. Mit 5 bis 10 Minuten freigegebenem Material aus mindestens zwei getrennten Aufnahmesitzungen beginnen. Ohne freigegebene Videos nur den technischen Ablauf mit Simulationen prüfen. Mit FFmpeg Bild und Ton anhand ihrer Zeitstempel zuordnen. MediaPipe Face Landmarker für Gesicht und Pose Landmarker für Schultern testen. Mit OpenCV Stichproben der erkannten Punkte über dem Video prüfen.
- Originalzeitstempel beibehalten, variable Bildraten unterstützen, Audio und Bild auf eine gemeinsame Uhr legen. Abweichung am Anfang und Ende kontrollieren. Für den Rust-Vergleich Audio getrennt auf 16 kHz umrechnen. Die Wiedergabe bleibt bei 24 kHz.
- Neutralpose pro Person erfassen, Kopfbewegung von Gesichtsausdruck trennen und Schulterdaten unabhängig normalisieren. Blickziele bei gezielten Aufnahmen mit bekannten Bildschirmpositionen kalibrieren. Irisposition allein liefert keinen verlässlichen absoluten Blickpunkt.
- Kurze Trackinglücken markieren, längere Abschnitte ausschließen. Verdeckte Augen, Schnitte, Unschärfe, Spiegelung, unvollständiges Gesicht und unpassende Tonspur im Studio anzeigen.
- Zustand, Reaktion, Intensität und Beginn der Reaktion je Clip markieren. Für Zuhörreaktionen auch das auslösende Ereignis zeitlich kennzeichnen. Reine Gesichtsvideos liefern diesen Zusammenhang nicht.
- Ganze Sitzungen vor dem Schneiden in Training, Validierung und unabhängigen Abschlusstest aufteilen. Bei zwei Sitzungen nur einen Pilotvergleich durchführen. Für eine Modellfreigabe mindestens einen dritten unabhängigen Bestand zurückhalten. Keine benachbarten Fenster desselben Clips auf verschiedene Gruppen verteilen.
- Herkunft, Nutzungsrechte, Einwilligung, Verwendungszweck und Löschmöglichkeit dokumentieren. Rohmaterial, Stimmen und abgeleitete Gesichtsdaten privat außerhalb von Git und öffentlich ausgelieferten Ordnern halten. Keine Kamera- oder Mikrofonaufnahme ohne ausdrückliche Freigabe.

#### Vorschlag für die Erweiterung nach erfolgreichem Pilotversuch

| Inhalt                                                    | Minuten | Besonderheit                                               |
| --------------------------------------------------------- | ------: | ---------------------------------------------------------- |
| Ruhe und Atmung                                           |      10 | Unterschiedliche Atemtiefe und Haltung                     |
| Blickkontakt und Blickwechsel                             |      20 | Bekannte Blickziele, mit und ohne Kopfdrehung              |
| Zuhören und Nachdenken                                    |      25 | Unterschiedliche Pausen und Reaktionszeiten                |
| Zustimmung, Ablehnung, Freude, Skepsis, Überraschung      |      40 | Auch dezente und neutrale Reaktionen                       |
| Ruhiges und emotionales Sprechen auf Deutsch und Englisch |      30 | Lautpaare, Sprechtempo, verschiedene Betonungen            |
| Freies Gespräch                                           |      30 | Sprecherwechsel und Unterbrechungen                        |
| **Gesamt**                                                | **155** | **Bei konstanten 60 Bildern/s rechnerisch 558.000 Frames** |

Die Menge ist ein Planungswert. Weitere Aufnahmen gezielt nach Fehlern auswählen. Für die erste Version dürfen Bewegungen einer anderen freigegebenen Person auf das Porträt übertragen werden. Damit entsteht ein gewählter Bewegungsstil. Die persönliche Körpersprache der abgebildeten Person lässt sich aus einem Foto nicht ableiten.

**Abnahme** – Importbericht mit tatsächlicher Nutzdauer, Ausschlüssen, Synchronität, Klassenverteilung und getrennten Sitzungen. Export und erneuter Import erhalten Pose und Zeitbasis.

### A6 – Lokales Bewegungsmodell

- Drei Vergleiche vorbereiten. Neutraler Mittelwert, regelbasierte Animation aus A2 bis A4 und Auswahl passender realer Clips mit dem vorhandenen Gestenmodell.
- Für R7 zuerst die vorhandenen S3-Labels nutzen und nur eigene Clips nachannotieren. Einen zweiten Test mit ausschließlich zum jeweiligen Zeitpunkt bekannten Sprachmerkmalen durchführen. Fehlende Wortendzeiten und verzögerte Transkription simulieren. Sprecherwechsel, getrennte Tonspuren und Wortzeiten nur aus freigegebenen Daten verwenden. Den S3-Ansatz mit der Regelsteuerung anhand von F1, Fehler der Wechselzeit und Dauer der Blickphasen vergleichen. Offline-Verfahren mit Kenntnis zukünftiger Gesprächsteile separat bewerten.
- Zuerst eine kleine GRU in PyTorch mit gemeinsamem Verlauf und getrennten Ausgaben für Augen, Kopf und Rumpf testen. Eine zeitliche Faltung (TCN) erst bei nachgewiesenen Problemen mit Bewegungsverlauf oder Laufzeit vergleichen.
- Eingaben sind vorherige Pose, Zustand, Dauer im Zustand, Sprechpausen, Lautstärke und gegebenenfalls Tonhöhe. Sprachwerte nur verwenden, soweit sie zur Laufzeit tatsächlich vorliegen. Für Test und Training dieselbe zeitliche Vorschau festlegen.
- Zuerst Ereignisse wie Blickzielwechsel, Blinzeln und Nicken vorhersagen. Dauer und Stärke getrennt modellieren. Den Verlauf über einstellbare anatomische Grenzen ausgeben. So bleiben Varianten möglich, auch wenn zu einer Situation mehrere Bewegungen passen.
- Fehler pro Kanal unter Berücksichtigung der Messqualität bewerten. Position, Geschwindigkeit, Blickziel und Ereigniszeit messen. Übermäßige Glättung bei schnellen Augenbewegungen vermeiden. In der Validierung ganze Gespräche mit den eigenen Vorhersagen als nächste Eingabe abspielen. Auf schleichende Haltungsänderungen, festhängende Blicke und wiederholte Bewegungen prüfen. Die echte Vorpose nur zum Start vorgeben.
- Ersten Lauf klein halten. Trainingszeit, Spitzenbelegung, Inferenzzeit und Qualität pro Epoche protokollieren. Bei Speicherengpass zuerst Batchgröße und Sequenzlänge reduzieren. Training pausierbar machen und Zwischenstände sichern.
- Rust-Beispiel als reproduzierbaren CPU-Vergleich behalten. Für CUDA-Training einen isolierten GPU-Container mit festgelegten Versionen testen. Vor einer neuen Rust-Abhängigkeit vorhandene Crates prüfen. Für den Betrieb aus Rust die Ausgabe von ONNX Runtime über vollständige Testsequenzen mit PyTorch vergleichen. Dabei auch den internen Zustand nach Gesprächsabbruch und Neustart prüfen. Erst bei übereinstimmenden Ergebnissen und ausreichender Geschwindigkeit übernehmen.
- Bei Rust-Inferenz zeitgestempelte Steuerwerte gepuffert an den Browser übergeben. Alternative lokale Inferenz im Worker nur wählen, wenn der Vergleich einen Vorteil zeigt. Kein synchroner Modellaufruf pro WebGL-Bild über HTTP.

**Abnahme** – Auf zurückgehaltenen Sitzungen mindestens eine vorher festgelegte Zielgröße verbessern, ohne sichtbaren Rückschritt bei Blickkontakt, Reaktionen oder Stabilität. Zusätzlich Vergleich mit der besten bisherigen Variante bei verdeckter Versionsangabe. Bei schlechterem Ergebnis bleibt die bisherige Variante aktiv.

### A7 – Sprachdialog und Lippenbewegungen auf Deutsch und Englisch

#### Gesprächsablauf ab A0 prüfen

- Einen ausdrücklich gestarteten Sprachmodus neben Diktat und manuellem Vorlesen anbieten. Audio bei der Startgeste freischalten. Nach erkanntem Satzende das endgültige Transkript genau einmal im selben Gespräch senden. Unfertige Texteingaben erhalten. Nur die neue Antwort vorlesen, danach wieder zuhören. Bei Stille, Erkennungsfehler oder leerem Ergebnis nichts senden. Medien bei Stopp oder Seitenwechsel freigeben.
- [Browser-Diktat und Vorlesen](../src/modules/master/hooks/useMasterSpeech.ts) verwenden derzeit `de-DE`, der [Whisper-Aufruf](../rust/crates/betaclaw-gateway/src/families/master/speech.rs) sendet `de`. Für DE und EN dieselbe Sprachwahl durch Erkennung, Antwort und Stimme führen. Deutsch als bisherigen Standard erhalten. Mit synthetischen Eingaben auch den Sprachwechsel mitten im Gespräch prüfen.
- Beim Unterbrechen die lokale Ausgabe sofort stoppen, alle zugehörigen Audio- und Bewegungsdaten verwerfen und eine laufende Textantwort über den bestehenden Abbruchweg beenden. Lokales Verstummen und bestätigten Serverabbruch getrennt anzeigen. Keine alte Antwort nachladen und erneut vorlesen. Echo der eigenen Stimme, kurze Sprechpausen, eine echte Zwischenfrage und verspätete Ergebnisse mit simulierten Tonspuren testen.
- Vom letzten gesprochenen Wort bis zum ersten hörbaren Antwortwort messen. Satzendeerkennung, Transkription, ersten verwendbaren Antwortsatz, vollständige Antwort, Synthese und Wiedergabestart markieren. Kurze und längere Antworten vergleichen. Ein lokaler Testdienst prüft den Ablauf. Das Drei-Sekunden-Ziel erst mit der tatsächlich gewählten Modell- und Sprachkombination bewerten.
- Falls die vollständige Antwort den Start verzögert, aus [chat.stream](../src/modules/master/hooks/useMasterConversation.ts) vollständige, zur Ausgabe bestimmte Sätze in Reihenfolge synthetisieren. Werkzeugmeldungen auslassen. Pro Antwort und Satz die Wiedergabe eindeutig zuordnen. Der abschließende Verlaufsabruf darf nichts doppelt abspielen. Den HTTP-Pfad mit vollständiger Antwort separat messen. Bei Fehlern Text erhalten und kostenpflichtige Aufrufe nie automatisch wiederholen.

#### Stimme und Artikulation

- Vorhandene Sprachdienste als Ausgangspunkt messen. Für lokale Erkennung bei Bedarf faster-whisper testen. Für die Ausgabe zuerst eine lokale Stimme mit denselben deutschen und englischen Sätzen prüfen. ElevenLabs oder OpenAI Audio nur bei einer konkreten Qualitätslücke und nach Freigabe von Kosten und Datenübertragung vergleichen.
- Für die Basis eine wiedererkennbare Stimme auswählen. Verständlichkeit, Betonung, Sprachwechsel und Startverzögerung bewerten. Eine Browser-Ersatzstimme getrennt ausweisen. Erst später mit freigegebenen Sprachproben die Stimme anpassen und die Ähnlichkeit an zurückgehaltenen Sätzen prüfen.
- Die fünf deutschen Sätze um „Please bring my blue bag“, „Five fresh flowers“, „Would you open the window?“, „She chose the green shoes“ und „Meet me at nine“ ergänzen. Für jede Sprache die unten stehenden Grenzwerte einzeln prüfen.
- Für A zunächst [Wav2ARKit CPU](https://huggingface.co/myned-ai/wav2arkit_cpu) im isolierten Browser-Worker gegen HeadAudio testen. 24-kHz-PCM für die Analyse auf 16 kHz umrechnen, die Originalspur und deren Zeitbasis unverändert abspielen. Die 52 ARKit-Werte bei 30 Hz anhand von Samplepositionen interpolieren. Bei Abbruch Worker-Puffer leeren. Bei Überlast auf HeadAudio zurückfallen.
- Rechenzeit, Audiovorschau und hörbare Startverzögerung getrennt messen. Der vorhandene PCM-Pfad plant bei reiner Analyse 110 ms Vorlauf ein. Bei vorliegendem PCM die Mundwerte direkt aus den Samples vorausberechnen und zur Wiedergabezeit abrufen. Den Vorlauf des bisherigen Treibers nicht zusätzlich aufschlagen. Bei einer Unterbrechung dürfen verspätete Worker-Ergebnisse auch bei sofortigem Neustart keine Mundbewegung auslösen.
- Nur bei belegten Artikulationsproblemen LAM Audio2Expression aus R5 gegen dieselben Sätze prüfen. Bei ungenauen Mundformen [Foton Audio2LipSync](https://huggingface.co/fotonlabs/unreal-audio2lipsync) mit 16-kHz-Mono und 52 ARKit-Werten bei 60 Hz sowie [NeuroSync](https://huggingface.co/convaitech/NEUROSYNC) als weitere Kandidaten prüfen. Kanalnamen, Neutralwerte und Abtastraten vor dem Vergleich vereinheitlichen. Nur die Mundkanäle übernehmen, damit Blick und Lider unabhängig bleiben.
- Bestehendes HeadAudio mit der Browserstimme und einer deutschen Lautfolge aus dem Antworttext vergleichen. Wenn die Sprachsynthese Lautzeiten liefert, diese auf die PCM-Zeitachse abbilden. Andernfalls bekannte Texte am tatsächlichen Ton ausrichten und die Unsicherheit protokollieren.
- Lippenkontakt, Rundung, Spreizung und Kieferöffnung getrennt steuern. Übergänge zwischen Lauten berücksichtigen. Bei vorliegendem Audio eine begrenzte Vorschau nutzen. Zusätzliche Startlatenz messen.
- **Vergleich nach [CharBaby](https://github.com/directed-games/charbaby/blob/main/src/charbaby/anim/lipsync.py)** – Die [Korrektur](../src/modules/master/voice/windowsSpeech.ts) variiert die früher festen 55 ms Vorlauf und 35 ms Nachlauf abhängig von den Nachbarlauten. Ergebnisse und offene Zeitmessung stehen im [Messprotokoll](#messprotokoll). Keine zweite Kiefersteuerung oder zusätzliche Lidschläge aus dem Fremdmodell übernehmen. Bei belegter Verschlechterung im unabhängigen Lautvergleich die vorherige Korrektur wiederherstellen.
- Mindesttests mit „Bitte bring mir morgen Brot“, „Über sieben Brücken“, „Fünf flinke Füchse“, „Schöne Grüße aus München“ und „Heute um neun Uhr“. Ergänzend schnelle, leise und emotionale Varianten sowie Pausen und Abbruch mitten im Wort.
- Je Sprache mindestens 30 verteilte Lautereignisse am aufgezeichneten Ton und sichtbaren Mund markieren, darunter mindestens zehn M-, B- oder P-Stellen. Auch Satzübergänge prüfen. Den Versatz zwischen erwartetem und sichtbarem Ereignis messen. Ausgebliebene Kontakte als Fehler zählen und getrennt vom Zeitversatz ausweisen.
- Eigenes Training nur bei reproduzierbaren Fehlern bestimmter Lautgruppen nach dem Vergleich erwägen. Sprecher und Testsätze möglichst getrennt halten. Für die Browserstimme ohne zugängliches Audiosignal die geringere Genauigkeit sichtbar dokumentieren.

**Abnahme** – Für PCM zunächst höchstens 80 ms absoluter Zeitfehler beim 95. Perzentil der markierten Ereignisse. Erwartete Lippenkontakte bei mindestens 90 % der markierten M-, B- und P-Stellen sichtbar. Nach Abbruch binnen 150 ms zurück zur Ruheform. Keine doppelte Tonausgabe. Messungen mit Ton und sichtbarer Mundregion aufzeichnen.

### A8 – Fotorealistischer Renderer und GPU-Entscheidung

- R4 und R6 für den gewählten Kandidaten auswerten. R5 bei Bedarf ergänzen. Renderer, Erkennung, Antwortmodell und Sprachausgabe in der vorgesehenen Konfiguration gemeinsam betreiben. Bildabstände, Speicher, Lippenversatz und Antwortzeit während derselben Gesprächswechsel messen. Bei Einbrüchen Komponenten einzeln deaktivieren, bevor ein anderer Renderer oder eine Miet-GPU erwogen wird.
- Die optionalen Vergleiche aus Abschnitt 4 nur für dokumentierte Lücken einsetzen. Bei fehlender Freigabe oder fehlendem Zugang den Grund festhalten und die lokale Abnahme fortsetzen.
- Bei ungelösten Darstellungsfehlern zuerst anhand kurzer Offline-Sequenzen zwischen falschen Steuerwerten, fehlender Geometrie, fehlerhafter Textur und zeitlichem Flackern unterscheiden. Eine neuronal berechnete Gesichtsregion auf derselben Bewegung vergleichen, bei rein audiogesteuerten Verfahren dasselbe Sprachsignal verwenden.
- Nur bei sichtbarem Qualitätsgewinn die Echtzeitvariante testen. Gesichtszustand zwischenspeichern, Auflösung der neural berechneten Region staffeln und bei Überlast veraltete Bilder verwerfen. Ton darf nicht auf einen wachsenden Videopuffer warten.
- Erst bei sichtbaren Detailproblemen eine kleinere interne Auflösung mit zeitlich konsistenter Video-Super-Resolution gegen natives Rendering vergleichen. Iris, Zähne, Haaransatz und Flackern in ruhigen Bereichen bewerten. Kosten für die zusätzliche Stufe in Latenz und VRAM einrechnen. [DLSSVRCHAT](https://github.com/patinbsb/DLSSVRCHAT) ist an SteamVR gebunden und entfällt als Master-Abhängigkeit.
- Falls AVTR-1 nicht zugänglich oder unzureichend steuerbar ist, [Ditto](https://huggingface.co/digital-avatar/ditto-talkinghead) als lokalen ONNX-Vergleich prüfen. [AURA 1.3B](https://huggingface.co/kyutai/AURA-1.3B) wegen des veröffentlichten H100-Benchmarks vorerst zurückstellen. Dateigröße allein sagt wenig über den Laufzeitspeicher aus.
- Für den lokalen [Vergleich „Master Video 1“](#videorealismus-im-gespräch) FlashHead Lite getrennt vom vollständigen SparkLive-System prüfen. Für externe Vergleiche gilt R10.
- Eine Miet-GPU erst erwägen, wenn Qualitätsgewinn offline belegt ist und lokal Speicher oder Zeitbudget fehlen. Einmalige Trainingskosten und laufende Inferenzkosten getrennt kalkulieren. Vor Buchung oder Upload separate Freigabe für Kosten und Daten einholen.

**Abnahme** – Keine sichtbaren Doppelkonturen, Identitätswechsel, flackernden Zähne oder Hautsprünge in den Referenzszenen. Ziel im lokalen Hauptmodus sind 30 unterschiedliche Bilder/s über 60 Sekunden bei dokumentierter Auflösung. Native Bewegung, generierte Zwischenbilder und Wiederholungen getrennt zählen. Ein 25-FPS-Modell bleibt bei verfehltem Ziel ein Vergleichskandidat.

### A9 – Studio, Freigabe und Rückkehr zur vorherigen Version

- Manuell startbare Bereiche für Identität, Augen, Mimik, Lippen, Körper und Hände, Stimme, Reaktionen und Persönlichkeit anbieten. Persönlichkeit zunächst über Beispiele und Präferenzen anpassen. Je Bereich zwischen Parameteränderung, Kalibrierung und echtem Modelltraining unterscheiden.
- Videoimport, freiwillige Webcam-Demonstration, A/B-Bewertung und natürlichsprachliche Korrektur unterstützen. Lizenzierte Datensätze, eigene Videos, zulässige synthetische Sequenzen und ausdrücklich freigegebene Gesprächsaufnahmen getrennt verwalten.
- Feedback zunächst als Vorschlag speichern. Nur „Training starten“ löst einen Lauf aus. Kein Nachttraining oder automatischer Neustart. Volle GPU-Auslastung ist jederzeit zulässig. Pause, Abbruch, Versionsvergleich und Rückkehr zur letzten freigegebenen Version prüfen.

- Bestehendes [Training Studio](../src/modules/master/training/TrainingStudio.tsx) um Clipprüfung, Bereichsauswahl, Testsequenzen und Vergleich zweier Versionen erweitern. Fortschritt, Fehler und Speicherbedarf verständlich anzeigen.
- Trainingsläufe mit Datensatzkennung, Modellversion, Konfiguration, Startwert, Messwerten und Kompatibilität zum Avatar speichern. Neue Kandidaten separat ablegen. Unterbrechung und Fehler verändern die freigegebene Version nicht.
- Nutzerbewertungen mit Zeitabschnitt und konkretem Fehler speichern, etwa „Blick zu starr“ oder „Kopf bewegt sich zu stark“. Nach Möglichkeit nur Bewegungswerte erfassen. Keine automatische Übernahme einer einzelnen Bewertung als richtige Zielbewegung.
- Aktivierung nach ausdrücklicher Auswahl pro Persona. Zurückwechseln auch nach Neustart ermöglichen. Bei inkompatiblem Profil, beschädigtem Modell oder GPU-Ausfall auf die geprüfte Grundanimation zurückfallen.
- Bestehende Autorisierung, Persona-Trennung und Speichergrenzen erhalten. Kein beliebiger Modellcode aus hochgeladenen Dateien. Neue Formate validieren und Größen begrenzen.

**Abnahme** – Fehlerhaften Import, abgebrochenes Training, Modellwechsel, Neustart, Profilwechsel und Wiederherstellung testen. Ein nicht freigegebener Kandidat darf die laufende Unterhaltung nicht verändern.

## 5. Prüfplan für die Freigabe

Die Basis wird direkt auf der Master-Seite geprüft. Für die Abnahme gelten die Szenen und Kriterien in Abschnitt 6. Vergleichsreihen, Profilwechsel und Prüfungen optionaler Komponenten folgen mit dem jeweiligen Ausbau.

### Blindvergleich bei der Auswahl weiterer Modelle

Nach dem Vorbild des [AvatarZ Motion Lab](https://github.com/payner35/avatarz#the-motion-lab) in A0 zuerst je 20 Sekunden Bild, Audiouhr und tatsächlich angewandte Steuerwerte synchron protokollieren. Für reine Videomodelle die sichtbare Bewegung aus dem Bild auswerten. Bei einem sichtbaren Sprung den Zeitpunkt markieren und die 400 ms davor auf Kanalwechsel, Bildaussetzer und Pufferfehler untersuchen. Für A9 diese Auswertung in die vorhandene Vergleichsansicht übernehmen.

Für die Live-Kandidaten vorab folgende Gewichtung festlegen. Jede Kategorie verdeckt von 1 bis 5 bewerten. Die Gesamtnote ergibt sich aus der Summe der mit ihrem Prozentanteil gewichteten Einzelnoten.

| Kriterium                   | Gewicht |
| --------------------------- | ------: |
| Augen und Blickkontakt      |    20 % |
| Lippensynchronisation DE/EN |    20 % |
| Identitätstreue             |    15 % |
| Natürlichkeit der Mimik     |    15 % |
| Kopf und Oberkörper         |    10 % |
| Zuhörreaktionen             |    10 % |
| Reaktionsgeschwindigkeit    |     5 % |
| Visuelle Stabilität         |     5 % |

Nur vollständig geprüfte Live-Kandidaten erhalten eine Gesamtnote. Fehlende Rechte, fehlerhafter Sprachabbruch, nicht steuerbarer Blick oder verfehlte für die jeweilige Stufe geltende technische Abnahmekriterien schließen eine Freigabe als steuerbarer Hauptavatar unabhängig von der Punktzahl aus.

### Technische Prüfungen

| Bereich                                      | Vorgeschlagener Nachweis                                                                                                                                                                                                                                                    |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Frontalansicht                               | Am Desktop etwa ein Drittel Breite, Kopf bis oberer Brustkorb. Mobil separat einpassen. Auf anderen Seiten kein Avatar. Maus und Touch verändern die Kamera nicht.                                                                                                          |
| Antwortzeit                                  | Pro Sprache zehn normale Gesprächswechsel. Ende des letzten gesprochenen Worts bis zum ersten hörbaren Wort der Antwort messen. Maximum 3 s. Kaltstart, Rückmeldungen und Werkzeuglaufzeiten getrennt ausweisen.                                                            |
| Hintergrundbetrieb                           | Bei Seitenwechsel bleibt eine laufende Aufgabe erhalten. Keine versteckte Kamera, kein Mikrofon, kein aktiver Renderloop. Nach Rückkehr denselben Gesprächsverlauf anzeigen.                                                                                                |
| Natürliche Ruhe                              | 60 Sekunden ohne Sprache bei normaler Geschwindigkeit und in Zeitlupe. Blick, Atmung und Haltung getrennt bewerten.                                                                                                                                                         |
| Gespräch                                     | Fünf Minuten mit mindestens zehn Sprecherwechseln und fünf Unterbrechungen. Keine veralteten Gesten oder Audioreste.                                                                                                                                                        |
| WebGL                                        | Für den vollständigen Gesprächsbetrieb gilt A8. Zusätzlich den Bildabstand im 95. Perzentil und die längste Pause je Szene melden. Die bisherige WebGL-Grundanimation separat bei 1180 × 755 messen (Diagnoseziel 20 ms im 95. Perzentil). Auf Mobilgeräten separat messen. |
| Belastung                                    | 30 Minuten mit zehn Profil- oder Ansichtswechseln. Keine wachsende Warteschlange und kein fortlaufender Speicheranstieg nach Aufwärmphase.                                                                                                                                  |
| A/B-Vergleich (bei Auswahl weiterer Modelle) | Zehn zufällig angeordnete A/B-Paare identischer Szenen. Blick, Lippen, Körper und Gesamteindruck getrennt bewerten. Als vorläufige Produktschwelle mindestens sieben bevorzugte neue Varianten. Gleichstand getrennt melden.                                                |
| Datenschutz                                  | Offline-Test des lokalen Renderers, simulierte Kamera- und Mikrofoneingaben, keine Rohdaten in öffentlichen Assets, Logs oder Git.                                                                                                                                          |
| Wiederherstellung                            | Fehlende Textur, verlorener WebGL-Kontext, fehlender GPU-Dienst und ungültiges Modell simulieren. Chat bleibt bedienbar.                                                                                                                                                    |

Ein A/B-Vergleich mit einer Person dokumentiert deren Präferenz. Er belegt keine allgemeine Überlegenheit gegenüber anderen Produkten.

### Projektprüfungen

Je Arbeitspaket zuerst die betroffenen Tests ausführen. Für die Weboberfläche anschließend die vorhandenen Projektprüfungen verwenden.

```powershell
pnpm exec vitest run tests/unit/modules/master
pnpm run avatar:validate
pnpm run test
pnpm run check
pnpm run build
pnpm run build:export
```

Bei Rust-Änderungen zusätzlich die vorgesehenen Containerprüfungen ausführen.

```powershell
pnpm run rust:fmt:check
pnpm run rust:clippy
pnpm run rust:test
```

Bei Routenänderungen die Paritätsprüfungen gemäß AGENTS.md mit isoliertem Gateway ergänzen. Für die Abnahme den statischen Export am Rust-Gateway mit simulierten Eingaben testen. Keine echte Kamera, kein echtes Mikrofon und kein kostenpflichtiger Anbieter im automatisierten Test. Die lokale Entwicklungsumgebung des Nutzers bleibt unberührt.

## 6. Reihenfolge und Entscheidungszeitpunkte

Die Tabelle zeigt auch optionale Entwicklungswege. Für die Basis gilt die Reihenfolge unter „Erste Lieferung“.

| Schritt                 | Abhängigkeit                                         | Ergebnis für die Entscheidung                                                               |
| ----------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| A0 → A1                 | Bestehender Avatar                                   | Vergleichsmaterial und fester Bildausschnitt                                                |
| R1 → R2 → R6 → R8       | A0 und A1                                            | Steuerbarkeit am eigenen Export prüfen, dann den geeigneten Renderer integrieren.           |
| A2                      | Funktionsfähige Vorschau aus R8                      | Augen im Gespräch prüfen und fehlende Funktionen gezielt ergänzen.                          |
| A3 → A4                 | A1, für gemeinsamen Sichttest A2                     | Erste vollständige 60-Sekunden-Vorschau und kurze Gesprächsreaktionen.                      |
| A5 → R7 → A6 bei Bedarf | S3-Pilotimport ab R1, längeres Training nach A2      | Nachweis, ob Lernen gegenüber Regeln und aufgezeichneten Clips hilft.                       |
| A7                      | Ab A0 ohne neuen Renderer, sichtbarer Lip-Sync ab R8 | Sprachdialog und Antwortzeit früh prüfen. Lautvergleich DE/EN mit synchronem Video und Ton. |
| R4 → A8 → ggf. R10      | Referenzbewegungen aus A2 bis A4 und A7              | Gemeinsame Leistung im Gespräch und lokale Freigabe prüfen.                                 |
| R9 / A9                 | Erster geprüfter Modellkandidat                      | Freigabe, Rückkehr zur Vorversion und dokumentierter Langzeittest.                          |

### Erste Lieferung – persönlicher Assistent

1. Die bestehende LAM-Vorschau als Vergleich sichern. Für A0/A1 dieselbe Bewegung reproduzierbar abspielen und die feste Kamera prüfen. Nach A2 und dem ersten Lautvergleich aus A7 den Zeitversatz unabhängig prüfen. Den Sprachdialog parallel mit simulierten Eingaben prüfen.
2. A3 und A4 mit Sprache, ModelHub und Gedächtnis zusammenführen. CharBaby lokal und den Humanoit-Export nach R1/R2/R6 gegen die Vorschau prüfen. Falls ein Kandidat ausfällt, die Gesprächsabnahme mit LAM fortsetzen. A5 und A6 nur bei einem reproduzierbaren Bewegungsfehler vorziehen. Webcam, Studio und persönliche Nachtrainings bleiben optional.
3. Eine zusammenhängende Abnahmeaufnahme erstellen. 60 Sekunden ruhige Präsenz, dann eine Frage, sichtbares Zuhören, kurze Denkpause, gesprochene Antwort, Unterbrechung und Rückfrage mit Bezug auf eine gespeicherte Vorliebe. Deutsch und Englisch prüfen. Die Reaktion während der Frage darf rein visuell sein.
4. Die Szene zuerst in normaler Geschwindigkeit beurteilen. Blick und Mimik müssen zur Gesprächssituation passen, auch in Sprechpausen. Nach einer Unterbrechung müssen Ton und Mundbewegung gemeinsam enden. Master soll die korrigierte Vorliebe in der Antwort berücksichtigen und seinen Grundton beibehalten.
5. Die Messziele aus A7 und A8 sowie die technischen Prüfungen aus Abschnitt 5 ohne den optionalen Modellvergleich für ein festes Profil anwenden. Ansichtswechsel statt Profilwechsel testen. Die Antwort muss im normalen Gespräch innerhalb von drei Sekunden hörbar beginnen. Messprotokoll, Vergleichsvideo, Kostenstand und Rückkehr zur Vorversion dokumentieren. Sicherheits-, Datenschutz- und Rechteprüfungen gelten ab dem ersten Einsatz.

### Spätere Ausbaustufen

**Personalisierung** – Eigene Stimme und Bewegungen manuell verfeinern, A2a und A9 ausbauen. Zwei Oberteile und zwei wechselbare Hintergründe auf stabile Kanten prüfen.

**Gesprächsdetails** – Nach der Basis einzeln aktivieren und testen.

- Kurze sprachliche Rückmeldungen wie „Mhm“ oder „I see“ in passenden Pausen ermöglichen. Sie dürfen die Aufnahme des aktuellen Beitrags nicht abschließen, sich selbst als Spracheingabe auslösen oder als Zustimmung zu einem Auftrag gelten. Bei fortgesetzter Sprache sofort zurücknehmen.
- Lesen, Codeanalyse, Werkzeugaufruf, Warten, Fehler und Erfolg an echte Laufzeitereignisse binden. Bei unklarer Lage neutral bleiben. Ruhige und expressive Persönlichkeit mit derselben Ereignisfolge vergleichen.
- Master darf eigenständig Gespräche anstoßen. Themen, Ruhezeiten, Häufigkeit, Stummschaltung und Zurückstellen konfigurierbar machen. Außerhalb der Master-Seite Hinweise sammeln und bei Rückkehr anzeigen. Werkzeugfreigaben bleiben unabhängig. Gespeicherte Präferenzen müssen einsehbar, änderbar und löschbar sein.

**Erweiterter Bildausschnitt** – Erst für Arm- und Handgesten die Ansicht bis zum Bauch öffnen. Haar- und Gesichtskontakte, Verdeckungen und Stoffbewegungen im eigenen Test prüfen.

- Zunächst ein gemeinsames Skelett mit Gelenkgrenzen, Handzielen und korrekter Tiefenreihenfolge testen. Bewegungen mit harmlosen freien Gesten beginnen, danach Kontakte mit Haaren und Gesicht ergänzen. Bei Abbruch Hand weich aus dem Gesichtsfeld zurückführen.
- Vollständiger Gestenkatalog für die spätere Gestenabnahme umfasst Haare richten, Gesicht berühren, Arm- und Handgesten, Zurücklehnen, interessiertes Vorlehnen, Seufzen, Gähnen, Nicken, Kopfschütteln, Schlucken, Lachen, Schmunzeln und den Blick zu einem gedachten Bildschirm. Alle einzeln im Studio auslösbar machen. Häufigkeit und Kontext begrenzen. Eine Gesprächspause braucht keine vollständige Abfolge dieser Gesten.

**Abschluss aller Ausbaustufen** erfordert die dokumentierte Auswahl des besten geprüften lokalen Verfahrens, Sprachtests mit Ton auf Deutsch und Englisch, den erweiterten Gestenkatalog, die Webcam-Simulation aus A2a, einen Offline-Lauf und den Kostencheck, einen 60-Sekunden-Ruhetest, reproduzierbare Tests und eine funktionierende Wiederherstellung. Ungeprüfte Modelle bleiben experimentell. [Bedienungsanleitung](MASTER_PAGE_GUIDE.md) und [Master-Plan](MASTER_2_0.md) bei Umsetzung aktualisieren. Den Rust-Migrationsstand nur bei tatsächlichen Änderungen des dort dokumentierten Umfangs nachführen.
