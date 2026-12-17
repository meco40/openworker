# Master 2.0 – Umsetzungsplan

## 1. Produktentscheidung

Die Bearbeitung des Hybrid-Avatars hat unter **Creator** eine eigene Ansicht in der App. Die [Bedienungsanleitung](MASTER_PAGE_GUIDE.md#creator) beschreibt den lokalen Bild- und Videovergleich, das lokale Training der Mundsteuerung, den synchronen Sprechtest mit Sarah, die Projektdateien und die separate Übernahme von Korrekturen und Sprachprofil in Master. Das Live-Studio bleibt für die Webcam zuständig.

Master ist der persönliche Assistent des angemeldeten Benutzers. Beim Öffnen erscheint unmittelbar das Gespräch mit einem beweglichen 3D-Oberkörper. Das bisherige Eintrittsbild und das separate Dashboard entfallen vollständig. Es gibt keinen Schalter zurück zur alten Seite. Bestehende Aufträge, Freigaben, Automationen und Einstellungen bleiben in derselben Navigation erreichbar.

Der Benutzer kann schreiben, diktieren, eine Antwort hören, das Gespräch fortsetzen und aus einem Entwurf einen überprüfbaren Auftrag machen. Beim Wechsel von Modell, Stimme oder Avatar bleibt die Identität bestehen. Ein sichtbarer Modellwunsch darf keine Zusage über den tatsächlich verwendeten Anbieter vortäuschen.

## 2. Zuständigkeiten

| Ebene                 | Verantwortung                                                                       | Ort                                                             |
| --------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Rust-Gateway          | Sitzung, Besitzer, Authentifizierung, Master-Persona, Gesprächsliste, Modellprüfung | `betaclaw-gateway/src/families/master`                          |
| Rust-Domäne           | Aufträge, Planung, Freigaben, Subagenten, Aktionen, Wiederanlauf                    | `betaclaw-master`                                               |
| Chat                  | WebChat-Nachrichten, Verlauf, Abbruch, Modellrouting, Tool-Schleife                 | `betaclaw-channels`, `betaclaw-store`, `chat_runtime`           |
| Gedächtnis            | Abruf, Herkunft, Korrekturen und Sichtbarkeit                                       | `betaclaw-memory`, `betaclaw-knowledge`, `betaclaw-world-model` |
| Model Hub             | Konten, OAuth, Modellkatalog, Pipeline, Fähigkeiten, Ausweichregeln                 | `betaclaw-model-hub`                                            |
| Browser               | Darstellung, Audioausgabe, Mikrofon nach Benutzergeste, Kamera, WebGL, Bedienung    | bestehende Next.js-Hülle, `src/modules/master`                  |
| Optionaler GPU-Dienst | Inferenz und isolierte Trainingsjobs                                                | separater Container, später über Rust gesteuert                 |

Kein eigener Node-Server und keine zweite Agentenlogik in React. Keine API-Schlüssel, OAuth-Tokens oder GPU-Zugangsdaten im Browser. Alle Entscheidungen über Identität, erlaubte Modelle, Werkzeuge und Schreibrechte fallen serverseitig. Bestehende JSON-Verträge, WebSocket v2, RLS und SQLite-Daten bleiben erhalten.

## 3. Lieferabschnitte

| Abschnitt | Im Arbeitsstand implementiert                                                                                                                                | Noch offen für die Abnahme                                                              |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| M1        | Neue Seite und persönliche WebChats                                                                                                                          | Erledigt                                                                                |
| M2        | Kontowahl für Chat und Rollen, Dispatch für Planung und Code, Recherche, Streaming, Status, Wechselgründe und echte OpenRouter-Werkzeugaufrufe               | OpenAI-OAuth live ohne eingerichtetes Konto nicht geprüft                               |
| M3        | Projektbindung, privater Dialog, Erinnerungen, Terminübernahme und Wiederanlauf nach erzwungenem PostgreSQL-Ausfall                                          | Ausfall zwischen einer externen Wirkung und deren Bestätigung bleibt anbieterspezifisch |
| M4        | Browser-Diktat, Vorlesen, Whisper und PCM über Rust, Vergleich mit Vosk über WebSocket                                                                       | Nur simulierte Eingaben gemäß Freigabe                                                  |
| M5        | GLB-Prüfung und Wechsel, eigene Figur Orbit, Bildausschnitt nach Körpergröße und Augenabstand                                                                | Standardfigur nur für nichtkommerzielle Nutzung, weitere Importformate                  |
| M6        | Kamera, synchroner lokaler Audio- und Mesh-Export, neuronale Gestenauswahl, experimentelles Audio-zu-Mesh-Modell in Rust, Freigabe und Rücknahme             | Echte Trainingsdaten, bessere Testgüte, Übertragung auf ein Rig und NVIDIA-Training     |
| M7        | Begleiter, Ruhezeiten, deutsche Bedienung, Tastatur, Chromium-Zugänglichkeitsbaum, simulierte Touch-Eingabe, drei Größen, Routenprüfung und 11 RLS-Prüfungen | Manuelle Prüfung mit Screenreader und Touchgerät                                        |

**Reihenfolge.** M1 ist die erste nutzbare Version. Danach können M2 und M3 parallel zur Avatararbeit in M5 laufen. M6 setzt ein geprüftes Rig aus M5 und die Audiozeitbasis aus M4 voraus. M7 folgt erst, wenn dieselbe Sitzung in mehreren Ansichten fehlerfrei funktioniert.

**Grenze der ersten Version.** Die Rust-Schnittstelle `/api/master/conversations` liefert die jüngsten persönlichen Gespräche und aktiven Modellnamen (GET), erzeugt Gespräche (POST) und speichert eine Modellpräferenz (PATCH). Nachrichten bleiben bei `/api/channels/messages`. Bei deaktivierter System-Persona bleiben die Aufgaben erreichbar. Es gibt keinen stillen Wechsel auf eine fremde Persona. Der Model Hub versucht das bevorzugte Modell zuerst und darf in M1 gemäß der bestehenden Pipeline ausweichen. Bei einem Verbindungsabbruch zuerst den gespeicherten Verlauf abgleichen, keine Nachricht oder Aktion automatisch erneut senden.

### M1 – Seite und Gespräch vollständig umstellen

- [x] Pro Benutzer eine eigene Master-Persona mit getrennten Dateien anlegen. Den bestehenden Ordner `master` beibehalten, bei Kollision die UUID der neuen Persona an den Ordnernamen anhängen. Nach erneutem Öffnen bleiben beide Zuordnungen erhalten.
- [x] Alten Einstieg samt Dashboard-Navigation entfernen. Desktop zeigt Avatar und Chat, schmale Displays zeigen eine kompakte Bühne über dem Chat. Verlauf und Entwurf überstehen den Wechsel zu Aufgaben.
- [x] Rust löst die System-Persona des Benutzers auf. Erst die erste Nachricht erzeugt einen WebChat. Gesprächsliste und Modellpräferenz liegen auf dem Server. Keine Nutzer-ID aus dem Browser übernehmen.
- [x] Aktivierte Modelle des wirksamen Profils anbieten. Ohne Auswahl gelten Persona und Pipeline. Die Antwort zeigt Anbieter und Modell, soweit der Nachrichtenpfad beide meldet. Ein expliziter Wunsch wird als Gesprächspräferenz gespeichert. Bei fehlender Verbindung einen Fehler und Wiederholen anbieten.
- [x] Bestehenden Nachrichtenpfad für Text und bestätigtes Diktat nutzen. Kein Zwang zu einem Grok-Konto. Keine zweite Antwortgenerierung durch die Stimme.
- [x] Bestehendes 3D-Modell, Blick, Zoom, begrenztes Drehen und einen Ansichtswechsel anbieten. Bei Grafikfehlern bleibt der Chat nutzbar.
- [x] Aufgaben anlegen, starten, abbrechen, exportieren, bewerten und Freigaben in der neuen Oberfläche erreichbar halten.
- [x] Getrennte Tests für Auth, fremde Gespräche, Modellvalidierung, Verlauf, Fehleingaben, kompakte Darstellung und Tabwechsel.

**Abnahme.** Master öffnet direkt im Gespräch. Zwei Nutzer sehen verschiedene Gespräche. Getippte Nachrichten laufen ohne Audio über Rust. Der Browser ruft für Text keine Voice-Session auf. Das Umschalten zwischen Auftrag und Chat erzeugt keine neue Unterhaltung.

### M2 – Durchgängiges Modellrouting und Tools

1. Im Rust-Modellkatalog die Fähigkeiten pro Modell und Endpunkt prüfen. Bei OpenRouter die verfügbaren DeepSeek-Varianten dynamisch laden. Für OpenAI Codex die vorhandenen OAuth-Konten und deren tatsächliche Berechtigungen nutzen.
2. Modellwahl für Gespräch, Planung, Code und Unteragenten getrennt konfigurieren. Die bestehende Freitexteingabe in den Einstellungen durch Auswahl aus dem Profil ersetzen. Die bisherige Validierung gegen das feste Profil p1 auf den wirksamen Profilkontext umstellen.
3. Im Planer und Codegenerator den bisherigen Prompt-Hinweis durch eine wirkliche Dispatch-Auswahl ersetzen. Anbieter, Konto und Modell eindeutig referenzieren. Bei identischen Modellnamen in zwei Konten eine eindeutige Auswahl verlangen.
4. Modi „Automatisch“, „Bevorzugt“ und „Fest“ unterscheiden. Fest darf nie still ausweichen. Vor einem Anbieterwechsel die zulässigen Ziele pro Profil festlegen und den gesendeten Kontext auf das freigegebene Minimum beschränken. Pro Antwort tatsächlich genutztes Modell und Grund eines Wechsels zeigen.
5. Agentenwerkzeuge ausschließlich durch die vorhandenen Rust-Policies zulassen. Ein Vorschlag erzeugt einen editierbaren Auftrag. Externe Wirkungen erst nach geltender Freigabe. Status, Ablehnung und Ergebnis über bestehende Ereignisse ins Gespräch zurückführen.
6. Streaming über das vorhandene Chat-Protokoll anbinden. Sequenz und Turn-ID gegen doppelte Deltas und verspätete Ergebnisse prüfen. Abbruch im Browser und im Backend unterscheiden.

**Abnahme.** Mit lokalen Provider-Fixtures DeepSeek und Codex abwechselnd ansprechen. Fehlerfälle für abgelaufenes OAuth, fehlende Tool-Fähigkeit, Rate Limit, feste Modellwahl und abgebrochene Antworten abdecken. Im Test die tatsächliche Provideranfrage kontrollieren.

### M3 – Gedächtnis und Projektgrenzen

- Persönliche Gespräche gehören zur Master-Persona. Ein ausgewählter Aufgaben-Workspace verleiht dem Chat keine zusätzlichen Rechte. Der Server verknüpft neue Projektgespräche mit einem geprüften Persona-Projekt.
- Für Projektgespräche eine explizite Zuordnung von Benutzer, Persona, Workspace und Konversation im zuständigen Rust-Store ergänzen. Schemaänderungen nur über versionierte Migrationen mit Test für Bestandsdaten. Alte persönliche Gespräche niemals automatisch einem Projekt zuordnen.
- „Merken“, „Korrigieren“ und „Vergessen“ mit Quelle, Zeitpunkt und Gültigkeit implementieren. Nutzerwunsch, extrahierte Vermutung und bestätigte Tatsache getrennt speichern. Projektwechsel schließt den alten Abrufkontext.
- „Privates Gespräch“ erst anbieten, wenn ein Test belegt, dass weder Verlauf noch Zusammenfassungen, Suchindex, Prompt-Logs oder Gedächtnis den Inhalt dauerhaft speichern. Externe Verarbeitung separat kennzeichnen. Der normale WebChat speichert Nachrichten.
- Master-Aktionen über die konfigurierte World-Model-Bridge ausführen. Idempotenz, Wiederanlauf und Fehler bei ausgefallenem PostgreSQL prüfen. Keine doppelte externe Aktion bei einem Retry.
- Freigegebene Erinnerungen mit dem Scheduler verknüpfen. Persönliche Informationen nur nach bewusster Freigabe in weitere Projekte übernehmen.

**Abnahme.** Nach Neustart kann der Nutzer eine bestätigte Präferenz mit Quelle abrufen und ändern. Fremde Nutzer und fremde Workspaces erhalten keine Treffer. Löschung entfernt auch abgeleitete Suchtreffer im vereinbarten Umfang.

### M4 – Stimme und Unterbrechungen

- Erste Browserfunktion als optionales Diktat mit überprüfbarem Entwurf und Vorlesen. Browser können Sprache extern verarbeiten. Keine automatische Aufnahme. Beim Wechsel der Ansicht Aufnahme und Wiedergabe beenden.
- Danach Anbieter für Erkennung und Synthese separat über Rust wählen. Zuerst eine WebSocket-API und eine lokale Whisper-Variante mit identischen deutschen Testsätzen vergleichen. Das Denkmodell erhält nur den bestätigten Text.
- Audio mit einer gemeinsamen Zeitbasis abspielen. PCM an HeadAudio und bei Bedarf an Audio2Face verteilen. Text, Ton und Gesicht über Turn-ID synchronisieren. Bei Unterbrechung Puffer leeren, Mund schließen und verspätete Frames verwerfen.
- Bei Ausfall des Avatars bleibt die Stimme hörbar. Bei Ausfall des TTS bleibt die Antwort lesbar. Keine automatische Wiederholung kostenpflichtiger Anfragen.

**Messziele.** Auf Referenzhardware mindestens 30 FPS, Stopp der Wiedergabe innerhalb von 200 ms und bei einfachen Fragen möglichst unter 1,5 s bis zum ersten Ton. Median und p95 getrennt für kalte und warme Starts dokumentieren. Das sind Ziele, keine gemessenen Zusagen.

### M5 – Avatar Studio und Verhalten

1. GLB als erstes Laufzeitformat. Nur eigenständige Dateien mit Größenlimit, geprüftem Skelett, Gesichtskanälen, Texturen und ohne externe Ressourcen akzeptieren. Vorschau vor Übernahme, jederzeit zurück zum Standard. Später VRM und Offline-Konvertierung.
2. Avatarprofil mit Lizenz, Quelle, Versionshash, Körpermaßen, Augenhöhe, neutraler Pose, Kameradistanz und Zuordnung der Gesichtskanäle speichern. Die vorhandene Blender-Datei ist ein Platzhalter. Für Veröffentlichung ein kommerziell nutzbares Original beschaffen.
3. Gemeinsames Ausdrucksformat mit normierten Gewichten für Augen, Brauen, Kiefer und Mund. Pro Figur eigene Grenzen und Korrekturen. Körperbewegungen relativ zum Skelett übertragen. Fehlende Kanäle im Studio sichtbar machen.
4. Ebenen für Atmung, Blick, Blinzeln, Zuhören, Sprache und Gestik mischen. Mundformen haben Vorrang. Übergänge zeitlich glätten, Bewegungen begrenzen, Wiederholungen vermeiden. Intensität und reduzierte Bewegung einstellbar machen.
5. Ansichten für Kopf, Brustbild und Begleiter. Rendervorgang bei verdeckter Bühne pausieren und Ressourcen beim Wechsel vollständig freigeben.

**Abnahme.** Zwei unterschiedlich proportionierte, freigegebene Modelle wechseln ohne Verlust von Verlauf, Stimmprofil oder Identität. Defekte Dateien und fehlendes WebGL blockieren den Textchat nicht.

### M6 – Training Studio und RTX 5060 Ti mit 16 GB

- Zunächst kalibrierbare Verhaltensprofile mit Rückmeldung pro Szene. Bewertete Sequenzen mit Modellversion und Parametern ablegen. Bewertungen sind noch kein neuronales Training.
- Freiwillige Aufnahmen mit klarer Einwilligung, lokaler Vorschau und Löschmöglichkeit. Gesichts- und Körperpunkte zeitlich ausrichten, Rauschen entfernen und als wiederverwendbare Clips speichern. Rohvideo standardmäßig nicht aufbewahren.
- Testcontainer unter WSL2 mit GPU-Zugriff. Treiber, CUDA, Trainingsimage, Lizenz und Referenzdatensatz prüfen. Mit minimalem NVIDIA-Regressionsbeispiel beginnen. Speicherbedarf, Laufzeit, Bildrate und gleichzeitige Sprachverarbeitung messen.
- Gesichtstraining benötigt synchrone Audio- und Mesh-Daten mit konstanter Topologie. Pro Rig eine kontrollierte Konvertierung vorsehen. Für Schultern, Kopf und Hände eine eigene Gestenbibliothek und später ein Auswahlmodell entwickeln.
- Trainingsdaten nach Aufnahme trennen. Gegen feste Testsätze für Deutsch, Pausen, Lachen und Unterbrechungen vergleichen. A/B-Vorschau, manuelle Freigabe und Rückkehr zur vorherigen Version. Keine automatische Aktivierung eines Trainingslaufs.
- Falls die lokale Hardware die Ziele verfehlt, denselben Test mit einem optionalen API-Dienst durchführen. Kostenlimit und Zustimmung vor Übertragung. Die lokale 3D-Ansicht bleibt unabhängig verfügbar.

**Abnahme.** Ein bewerteter Clip wird auf einem zweiten Avatar abgespielt. Ein Trainingsjob lässt sich starten, abbrechen, vergleichen und zurückrollen. Ohne GPU bleibt Master bedienbar.

**Porträt als Standard.** Die Büste verwendet die Tiefe von 478 Gesichtspunkten und zwei lokal mit LivePortrait vorbereitete Mimiktexturen mit je 81 Posen. WebGL interpoliert zwischen benachbarten Posen für Lider, Brauen und Lippen. Kopf und Oberkörper bewegen sich über das Skelett. Die Ansicht bleibt frontal, da seitliche Ansichten im Ausgangsfoto fehlen. Eigene GLBs behalten ihre eigenen Morph Targets.

`node scripts/avatar/train-portrait.mjs` trainiert aus den MediaPipe-Messwerten in `assets/avatar/portrait-scores.json` die inversen Kennlinien für Lidschluss, Kiefer und Lächeln. Pro Kanal dienen sechs Reihen zum Anpassen und drei zum Prüfen. Der Fehler misst die Abweichung vom normierten Reglerwert. Das Verfahren ist eine Kalibrierung des konkreten Rigs. Für individuelle Bewegungsabläufe wären passende Referenzvideos mit synchronem Ton erforderlich. `pnpm run avatar:validate` prüft die ausgelieferten Modelle.

Für PCM mit HeadAudio startet die Analyse 110 ms vor der hörbaren Ausgabe. Die Wiedergabezeit steuert die Mundöffnung, Pausen und den Abschluss. Das vortrainierte HeadAudio-Modell ist englischsprachig. Eine Messung des Bewegungsbeginns allein belegt keine phonetische Genauigkeit im Deutschen.

**RTX-Prüfung vom 15.12.2026.** GeForce RTX 5060 Ti, 16.311 MiB, Compute Capability 12.0, Treiber 621.47 und CUDA Toolkit 13.5.79. Ein nativer CUDA-Kernel für `sm_120` und der isolierte Docker-Test bestanden. Beim kleinen CUDA-Test mit 384 Byte Puffer betrug die größte Abweichung zur CPU 3,47 × 10⁻¹⁸. Der Treiber liegt außerhalb des [von NVIDIA für das Audio2Face-Training unter WSL2 genannten Bereichs](https://github.com/NVIDIA/Audio2Face-3D-Training-Framework#prerequisites). Audio2Face wurde nicht trainiert.

- In Edge mit D3D11 bei 1180 × 755 Pixeln erreichte die Avataransicht während einer simulierten Aufnahme mit WebGL zunächst rund 105 Bilder/s. Nach Auslagerung der Erkennung in einen Worker erreichte der statische Export am Rust-Gateway rund 120 Bilder/s (p95 des Bildabstands 8,4 ms). Während der 8,5 Sekunden liefen auch fünf synthetische Vosk-Transkriptionen und 1.000 lokale Modellvorhersagen. Der CPU-Ersatz bei einem simulierten Startfehler wurde getrennt geprüft.
- Das optimierte Rust-Beispiel trainierte auf der CPU mit 120 synthetischen Frames in 97 ms. Bei künstlich vorgegebenem Zusammenhang zwischen Ton und Bewegung sank der Testfehler von 0,001324 auf 0,000305. Bei zwei unabhängigen Studio-Exporten mit bewegtem Standbild und synthetischer Sprache fiel das Modell schlechter aus als der Mittelwert (0,000404 gegenüber 0,000382). Keine Freigabe für Live-Mimik.

```powershell
docker run --rm --gpus all --network none -v ./scripts/avatar:/probe:ro rust:1.94-bookworm python3 /probe/probe_cuda.py
```

### M7 – Begleitermodus und Freigabe

- Kompakte Ansicht im App-Shell, dieselbe Sitzung und höchstens eine aktive Audioausgabe. Ruhezeiten und Benachrichtigungsregeln pro Nutzer. Keine passive Aufnahme.
- Das bestehende Aufgaben-UI schrittweise auf die deutsche Gestaltung umstellen. Den alten Einstieg nicht wieder einführen. Tastatur, Fokus, Screenreader, Touch, 360 px, Tablet und Desktop prüfen.
- Vor Veröffentlichung Auth- und Loopback-Lanes, Route-Coverage, Parität betroffener bestehender Routen, Browser-E2E, Produktions-Smoke mit isolierten Daten sowie RLS prüfen. Avatarrechte und Anbieterbedingungen dokumentieren.
- Rollback je Modul durch Rückkehr zur vorherigen freigegebenen Code- oder Modellversion. Keine Löschung bestehender Nutzerdaten. Vor einer produktiven Migration Backup und Wiederherstellung testen.

### Messungen vom 15.12.2026

- OpenRouter lieferte für `openai/gpt-oss-120b` und `deepseek/deepseek-v4.1-flash` jeweils den erwarteten synthetischen Werkzeugaufruf. Zusammen meldete der Anbieter 0,00007063 USD. Es wurde kein externes Werkzeug ausgeführt.
- Der Ausfalltest stoppte eine isolierte PostgreSQL-Instanz. Während des Ausfalls blieb das externe Testprotokoll unverändert. Nach dem Neustart erschienen beide Testaktionen jeweils genau einmal, auch beim erneuten Öffnen des Verbindungspools.
- Fünf synthetische deutsche Sätze mit Microsoft Hedda, drei warme Durchläufe und 99 Referenzwörter je Dienst. Vosk Small DE 0.15 erreichte 3,03 % Wortfehler bei 980 ms Median und 1.253 ms p95. Faster-Whisper Tiny auf CPU mit INT8 erreichte 15,15 % bei 1.648 ms Median und 12.431 ms p95. Gemessen wurde vom Verbindungsaufbau bis zum Transkript unter paralleler Buildlast. Das ist keine allgemeine Rangliste.
- Zwei simulierte Aufnahmen ergaben 39 Trainings- und 40 Testbilder mit 478 Punkten und 16-kHz-Ton. Der Fehler des Audio-zu-Mesh-Modells lag bei 0,00042314 gegenüber 0,00041850 beim Trainingsmittel. Das Modell bleibt experimentell. Eine verschobene Avataransicht mit synthetischem Ton belegt nur die Funktion der Datenverarbeitung.
- Bei simulierter Mikrofoneingabe vergingen zwischen dem Ende des Diktats und dem Start der Wiedergabe 271 ms. Textantwort, Transkription und Sprachausgabe wurden in diesem Browsertest durch Testdaten ersetzt.
- Im statischen Export am Rust-Gateway zeigten neun Master-Ansichten bei der automatischen Prüfung mit axe-core 4.10.3 nach der Kontrastkorrektur keine Verstöße. Die Tastaturnavigation und der Entwurfserhalt bei 360 Pixeln wurden zusätzlich im angemeldeten Produktionstest geprüft. Ein manueller Screenreader-Test bleibt ausstehend.

## 4. Referenzen

- [NVIDIA-Training](https://github.com/NVIDIA/Audio2Face-3D-Training-Framework) und [Vorbereitung der Animationsdaten](https://github.com/NVIDIA/Audio2Face-3D-Training-Framework/blob/main/docs/preparing_animation_data.md)
- [MediaPipe Gesicht](https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker) und [Körper](https://ai.google.dev/edge/mediapipe/solutions/vision/pose_landmarker)
- [OpenRouter Tool Calling](https://openrouter.ai/docs/guides/features/tool-calling)
- [Avatar-Vertrag](avatar/master-avatar-pipeline.md), [Rust-Migration](RUST_MIGRATION.md), [Drittanbieterrechte](../THIRD_PARTY_NOTICES.md)
