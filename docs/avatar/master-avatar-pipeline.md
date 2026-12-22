# Master und Creator

[Bedienung](../MASTER_PAGE_GUIDE.md#lokale-entwickler-demos) · [GNM einrichten und prüfen](../../avatar-engine/gnm-head/README.md#audio2face-3d) · [Studioaufnahmen im Creator](../CREATOR_AVATAR_DATASET.md)

## Auswahl

Master bietet lokal die verfügbaren Ansichten an. **Mein Porträt** verwendet das aktivierte Profil der Persona. **Hybrid** liest das vorbereitete WebGL-Paket. **Nicole · GNM** verwendet den persönlichen StudioKopf in `.local/creator20/10/StudioKopf`. Das Creator-Profil und Nicoles trainierte Gewichte sind unabhängig. Ein Fotowechsel im Creator kalibriert keinen neuen GNM-Kopf.

Die Entwicklerpakete bleiben außerhalb von Git und dem statischen Export. `pnpm run dev` erkennt sie auf Windows am Loopback-Host. `NEXT_PUBLIC_MASTER_PREVIEW=1` allein erteilt keine Berechtigung. Der lokale Gateway prüft die Freigabe und den Ursprung. Ein aktivierter Demo- oder Authentifizierungsmodus schließt diese Vorschau aus. Die alten Namen der Verzeichnisse für das Hybrid-Paket und die Sarah-Stimme dienen weiterhin ihren lokalen Bind-Mounts.

## Nicole im Gespräch

1. Master übergibt die fertige Antwort oder den Entwurf an die ausgewählte lokale Stimme. Sarah ordnet die Lautzeiten der Windows-Referenz per dynamischer Zeitverzerrung ihrer Tonspur zu. Im GPU-Betrieb spricht Sarah mit Nicoles Stimme (Qwen3-TTS 0.6B mit `faster-qwen3-tts`, Klon aus einem Take1-Satz, PyTorch 2.13 mit CUDA 13); Protokoll und Lautmarken bleiben gleich. Der Browser wertet den Mimikmodus und gegebenenfalls den Satzanfang aus.
2. Der lokale Rust-Gateway fragt einen Docker-Prozess mit GPU und ohne Netzwerk an. Die Schnittstelle transportiert keine Chattexte zum Renderer. Sie liefert Bilder in Gruppen von höchstens sechs JPEGs bei 720 × 1280 Pixeln. Der Browser lädt die nächste Bildgruppe während der Dekodierung. Pro Äußerung spielt er den Ton in einem zusammenhängenden Puffer ab und richtet die Bilder an der Web-Audio-Uhr aus. Falls der Renderer zurückfällt, überspringt der Browser verspätete Bilder.
3. [Audio2Face-3D](https://huggingface.co/nvidia/Audio2Face-3D-v3.0) liefert Gesichtsbewegungen. Die Abbildung in `audio2face.py` und `performance_gnm.py` benutzt ausgewählte Punkte des NVIDIA-Netzes, die Kieferbewegung, den Blick und eine persönliche Kalibrierung. Die Punktnummern gelten jeweils nur innerhalb einer Topologie. Die [GNM-Geometrie](https://github.com/google/GNM/blob/b475959770e04718e20ac921ddc32a434e017ba5/gnm/shape/README.md) und die drei kalibrierten Zungenbewegungen verformen das persönliche Gesicht. Der Renderer verwendet die vorhandenen 3D-Gaussians und die Detailmodelle.
4. Eine gemeinsame Zeitkurve passt Kopf, Schultern und Blinzeln aus dem Studio an den Sprachrhythmus an. Die Übergänge interpolieren die 3D-Posen. In Ruhe, beim Nachdenken und beim Zuhören lassen sich die komprimierten Bilder je Zustand im Speicher wiederverwenden. Bei reduzierter Bewegung steht das Ruhebild still. Ein Sprachstopp verwirft vorgemerkte Bilder und beendet die Audioquelle.
5. Ohne passende Audio2Face-Kalibrierung bleibt die bisherige Lautsteuerung verfügbar. Bei einer fehlerhaften Modellprüfung stoppt der betreffende Renderer. Ein Wechsel zu Hybrid oder zum eigenen Porträt bleibt möglich, sofern eingerichtet.

## Lokales Binärformat

`HEAD /__rust/master-preview/gnm` prüft das Studio-Paket. Die Antwort belegt weder CUDA-Verfügbarkeit noch eine geladene Audio2Face-Sitzung. `POST` erwartet einen zufälligen 16-Byte-Bezeichner und die Bildposition als 32-Bit-Zahl in Little Endian. Nur die erste Anfrage trägt zusätzliche Daten. Der Prozess hält jeweils einen aktiven Bildstrom. Eine veraltete Fortsetzung erhält HTTP 409.

- Das erste Nutzbyte ist der zuletzt angezeigte Ruheindex (0 bis 95). Das zweite kodiert den Ausgangszustand und den Zielcode. Liegen beide zwischen 0 und 2, ist der Wert Ausgangszustand plus dreimal Zielcode. Sonst gilt beim Ruhewechsel 9 plus siebenmal Ausgangszustand plus Zielcode (bis 57), bei Sprache 21 plus siebenmal Ausgangszustand plus Ausdruck (bis 69).
- Die Ruhezustände 0 bis 6 sind Ruhe, Denken, Zuhören, Lächeln, Erstaunt, Mitfühlend und Spielerisch. Die Ausdrücke beim Sprechen 0 bis 6 sind Neutral, Begrüßung, Lächeln, Erstaunt, Mitfühlend, Spielerisch und Nachdenklich. Browser, Gateway und Worker prüfen dieselben Grenzen. `tests/unit/modules/master/gnmProtocol.test.ts` vergleicht die Zahlen der drei Seiten.
- Bei Sprache folgen auf die beiden Steuerbytes die Anzahl der 32-Bit-Werte, je Laut ein Tripel aus Startsample, Länge und Lautnummer, anschließend PCM16 mono mit 24 kHz. Höchstens 16.000 Lautmarken und 120 Sekunden Ton sind zulässig. Eine leere Tabelle ist für reinen Ton vorgesehen.
- Jede Antwort enthält pro Bild die 32-Bit-Bytelänge und das JPEG. Sechs Bilder leiten das Sprechen ein, acht Bilder führen zurück zur Ruhe. Die lokale Vorschau spielt eine vorbereitete Äußerung mit 24 Bildern/s. Sie verarbeitet noch keinen fortlaufend entstehenden TTS-Ton aus einem unvollständigen Chattext.

## Prüfung und Grenzen

Die [Messanleitung](../../avatar-engine/gnm-head/README.md#audio2face-3d) trennt die Darstellungsqualität bei bekannter Pose von den sichtbaren Lippenbewegungen bei unbekannter Sprache. Für die Wiedergabe zählen die tatsächlich gezeichneten Bilder, Zeit bis zum ersten Ton, Bildabstände und Tonlücken. Eine hohe Geschwindigkeit beim Export belegt keine gleichmäßige Wiedergabe. Die [früheren Versuche](../MASTER_AVATAR_UMSETZUNGSPLAN.md) bleiben dokumentiert. Die Freigabe eines neuen Kopfes erfordert eigenes Material und eine eigene Prüfung.
