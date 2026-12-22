# Interaktiver Avatar: Zielarchitektur für ein lernendes System

Stand: 21.12.2026. Private Nutzung, nur Open Source oder frei nutzbare Modelle, Laufzeit auf einer GPU mit 16 GB (RTX 5060 Ti), Training auf einer A100.

## 1. Ziel

Ein interaktiver, fotorealistischer Avatar (Nicole), der im Gespräch antwortet, zuhört, Emotionen und Mimik zeigt, den Kopf bis ±45° dreht und den Oberkörper mitbewegt. Jede neue Aufnahme verbessert das System. Es gibt keinen Neustart.

## 2. Was bisher versucht wurde und warum es scheiterte

Grundlage: `docs/MASTER_AVATAR_UMSETZUNGSPLAN.md`, `.local/lam-test/history`, `archive/creator-legacy`, Commit `58860672`.

| Ansatz                                  | Ergebnis                                                                               | Eigentliche Ursache                                                                                                   |
| --------------------------------------- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| FlashHead Lite und Pro                  | Starke Glitches, Pro nur etwa 3 Bilder/s auf der 5060 Ti                               | Der Generator entscheidet Geometrie und Bewegung selbst. Zufälliges Sampling und Blockfortsetzung erzeugen Brüche.    |
| LivePortrait mit persönlichem Decoder   | Deutlich sichtbare KI-Artefakte in Bewegung                                            | 2D-Verzerrung über implizite Punkte. Bei größerer Pose fehlt echte Geometrie.                                         |
| LAM und Hybrid-Varianten                | Ruhendes Gesicht gut, beim Sprechen plastisch, keine Zunge                             | Ein-Bild-Rekonstruktion, FLAME ohne Zunge, keine personenbezogene Feinheit                                            |
| GNM mit Gaussians und Turn-Bank (aktiv) | Stabil, Echtzeit, präzise Lippen. Drehung nur bis −29°, Wand flackert, Haare schwierig | Aussehen wird handwerklich pro Aufnahme kalibriert. Bewegung wird abgespielt, nicht gelernt. Oberkörper ist ein Bild. |

**Muster:** Rein generative Wege sind fotorealistisch, aber nicht stabil und nicht steuerbar. Rein geometrische Wege sind stabil und steuerbar, aber an den Rändern (Haare, Zähne, Wand) nicht fotorealistisch und aufwendig in der Kalibrierung. Keiner der Wege lernt Bewegung.

## 3. Kernidee: Geometrie entscheidet, ein Netz malt

Die Lösung verbindet beide Welten mit einer klaren Arbeitsteilung:

1. **Ein 3D-Gerüst entscheidet alles Geometrische:** Kopfpose, Drehwinkel, Blick, Lider, Kiefer, Lippen, Zunge, Oberkörper. Das ist deterministisch, stabil und exakt steuerbar. GNM v4 (mit Zunge) und SMPL-X-Oberkörper liegen bereits im Repo.
2. **Ein personenbezogenes neuronales Rendernetz malt das Foto:** Es bekommt das gerenderte Gerüst (Farbe, Normalen, Tiefe, Oberflächenkoordinaten) und übersetzt es in ein fotorealistisches Bild von Nicole: Haut, Haare, Zähne, Licht. Es erfindet keine Bewegung und keine Geometrie.

Das Netz arbeitet **deterministisch** (kein zufälliges Sampling) und erhält das vorherige Bild als Zusatzeingabe. Damit entfallen die beiden Ursachen der Glitches generativer Modelle. Weil das Gerüst Geometrie und Bewegung vorgibt, kann das Netz keine Identität und keine Pose wegdriften lassen.

Dieses Prinzip ist erprobt: Deep Video Portraits (SIGGRAPH 2018) und Neural Voice Puppetry (ECCV 2020) erzeugen so fotorealistische, steuerbare Personenvideos aus wenigen Minuten Material. Neu ist hier die Kombination mit einem modernen Gerüst (GNM v4 mit Zunge, SMPL-X, Gaussians), einem gelernten Bewegungsmodell und einer Lernschleife.

## 4. Architektur

```text
Gespräch    lokales LLM ─► Antwort + Zustand (sprechen, zuhören, denken, Emotion, Blickziel)
Stimme      Sarah-TTS ─► Ton 24 kHz + Lautzeiten
Bewegung    Bewegungsmodell ─► Parameter pro Bild: Kopfpose, Blick, 383 GNM-Ausdruckswerte (mit Zunge), Oberkörper
Gerüst      GNM + SMPL-X + Gaussians ─► Gerüstbild (Farbe, Normalen, Tiefe, UV), Maske
Malen       Rendernetz (Nicole) ─► fotorealistische Person mit Alpha
Bild        Person über festes Hintergrundbild ─► 24 Bilder/s
Ausgabe     bestehender GPU-Worker ─► Rust-Gateway ─► Master
```

### 4.1 Der Parameterraum ist die gemeinsame Sprache

Alles Lernen findet im Parameterraum statt, nie in Pixelkoordinaten. Der Tracker übersetzt jeden Clip, egal mit welchem Bildausschnitt, welcher Länge oder welchem Inhalt, in Parameter und Kamera. Bildausschnitt, Bildanzahl und Bildnummern spielen dadurch keine Rolle mehr. Das beseitigt die Ursache der Einmal-Einrichtung.

### 4.2 Abweichungen der Video-KI werden gelernt, nicht bekämpft

Jeder Clip erhält einen kleinen gelernten **Erscheinungscode**. Er nimmt auf, was zwischen Generierungen schwankt: Licht, Hautton, kleine Gesichtsabweichungen. Die Identitätsform wird über alle Clips gemeinsam gefittet. Im Betrieb nutzt das Netz einen festen, gemittelten Code. So werden die Abweichungen der Video-KI zu nützlicher Vielfalt statt zu einem Fehler.

### 4.3 Hintergrund und Oberkörper

- Das Rendernetz erzeugt nur die Person mit Alpha. Die Wand ist ein festes Bild. Die Wand kann nicht mehr flackern oder mitwandern.
- Der Oberkörper ist Teil des Gerüsts (SMPL-X aus dem EHM-Tracking). Vorbeugen, Schultern, Atmung und Drehung des Rumpfs werden gesteuert und vom Netz fotorealistisch gemalt.

### 4.4 Garderobe und Hintergrund

Beide sind von Anfang an eigene Ebenen der Architektur. Ein späteres Nachrüsten würde einen Umbau erzwingen.

- **Hintergrund:** Das Rendernetz liefert Person und Alpha. Der Hintergrund ist ein Bild, ein Video oder eine three.js-Szene im Browser und lässt sich jederzeit tauschen. Die Person trägt das Studiolicht. Für die meisten Hintergründe genügt eine Farbangleichung. Echtes Umleuchten ist eine spätere Ausbaustufe und braucht Clips mit unterschiedlichem Licht.
- **Garderobe:** Jedes Outfit erhält einen gelernten Outfit-Code, getrennt vom Erscheinungscode. Gesicht, Mimik, Zunge und Bewegung teilen sich alle Outfits. Der Wechsel zwischen gelernten Outfits geschieht sofort durch Tausch des Codes, auch im Gespräch. Take1 liefert zwei Outfits (Schwarz, Weinrot).
- **Neues Outfit:** Startbild mit dem Bild-Editor umziehen, 3–5 Image-to-Video-Clips (Drehung, Körperbewegung, Sprechen) erzeugen, ab dem letzten Stand feinanpassen (einige Stunden auf der A100). Der Datenmotor nennt die fehlenden Clips.
- **Grenze:** Ein beliebiges Outfit aus einem einzelnen Foto ohne Clips anzuziehen, verlangt eine eigene 3D-Kleidungsschicht (virtuelle Anprobe). Das ist nicht Teil des Plans.

### 4.5 Bewegungsmodell

Ein Transformer erzeugt die Parameterfolge aus Ton-Merkmalen, Lautzeiten und Gesprächszustand. Sprechen und Zuhören laufen im selben Modell. Training auf allen getrackten Clips. Weil es nur Parameter verarbeitet, sind alle Aufnahmen nutzbar, auch die im weinroten Oberteil und die frei bewegten Clips. Audio2Face-3D bleibt anfangs als Startwert für Mund und Zunge erhalten, das Bewegungsmodell lernt Kopf, Blick, Brauen und Körper dazu und übernimmt schrittweise.

### 4.6 Auslastung der 5060 Ti

Das Sprachmodell (GLM über OpenRouter) läuft extern und belegt keine lokale GPU. three.js im Browser zeigt den Stream und rendert den Hintergrund auf der Grafik des Browsers. Grundlast heute ohne Avatar: 4,2 GB VRAM (Desktop, `memory-gpu` für Embeddings), 0 % Auslastung im Leerlauf.

| Baustein                      | VRAM (Schätzung)                                                   | Zeit pro Bild (Schätzung)         |
| ----------------------------- | ------------------------------------------------------------------ | --------------------------------- |
| Grundlast                     | 4,2 GB (gemessen)                                                  | –                                 |
| Gerüst (GNM, Gaussians)       | 2–4 GB                                                             | 8–12 ms (heute in diesem Bereich) |
| Rendernetz FP16, TensorRT     | 1–2 GB                                                             | 12–20 ms bei 512 × 768            |
| Bewegungsmodell               | < 0,5 GB                                                           | 1–2 ms                            |
| Audio2Face-3D (Übergang)      | etwa 1 GB                                                          | pro Tonblock, nicht pro Bild      |
| Spracherkennung (optional)    | 1–2 GB                                                             | pro Äußerung                      |
| Stimme (Qwen3-TTS, siehe 4.8) | 3–6 GB (Fremdangaben)                                              | pro Satz, vor dem Bild            |
| **Summe**                     | **etwa 13–18 GB**, mit 0.6B und ohne Spracherkennung etwa 12–15 GB | **etwa 25–35 ms**, Budget 41,7 ms |

- Der Avatar rendert durchgehend mit 24 Bildern/s, auch beim Zuhören. Das belegt die GPU zu etwa 60–85 %. Training und andere GPU-Arbeit laufen deshalb auf der A100, nicht parallel auf der 5060 Ti.
- Reserve bei Engpässen: Gesicht in voller Auflösung, Oberkörper in halber Auflösung mit Hochskalierung. In Ruhephasen Bewegung aus einem gerenderten Puffer wiederverwenden.
- Alle Werte außer der Grundlast sind Schätzungen. Phase 1 misst sie.

### 4.7 Übertragung zum Browser

Der heutige Weg (JPEG-Batches über das Gateway) bleibt. Für austauschbare Hintergründe kommt die Alpha-Maske hinzu, als zweites Graustufenbild im selben Paket. Der Browser setzt die Person mit three.js über den Hintergrund. Das Rendernetz bleibt auf dem Server. Im Browser würde es mit WebGPU die Qualität und die Bildrate nicht erreichen.

### 4.8 Stimme aus den Videos

Die Stimme kommt aus den Take1-Clips, nicht aus einem fertigen Sprecher. Gesicht und Stimme stammen damit aus derselben Quelle.

**Material (gemessen):** 12 Clips mit Sprache, zusammen etwa 4 Minuten: `speech`, `speech2`, `holdout`, `erinnerung`, `erinnerung_red`, `vorstellung`, `zunge_sprechen`, `zunge_sprechen2`, `lalala_zunge_red`, `zwinkern_gespraech_red`, `zuhoeren_red`, `Emotion1`. Die übrigen Clips sind still oder enthalten Musik (`bewegung_musik`).

**Vorbehalt:** Die Video-KI erzeugt die Stimme pro Clip neu. Klangfarbe und Tonhöhe können zwischen den Clips abweichen. Vor dem Training werden die Clips nach Sprecherähnlichkeit (Stimm-Embedding) gruppiert. Du legst per Gehör fest, welche Gruppe Nicole ist. Nur diese Gruppe fließt ein.

**Entscheidung (21.12.2026, Hörtest):** Qwen3-TTS 0.6B Base mit `faster-qwen3-tts`. Chatterbox schied im Hörvergleich aus. Seit 21.12.2026 im Sarah-Worker eingebaut (`scripts/avatar/sarah.py`, `start-sarah.ps1 -Gpu`, PyTorch 2.13 mit CUDA 13): 3,7 s Ton in 2,5 s inklusive SAPI-Lautmarken. Die Feinanpassung liegt in `avatar-engine/voice-nicole` (offizielles `finetuning/` von Qwen3-TTS, Ergebnis als `custom_voice` ladbar).

**Modell:** [Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS), Base-Variante. Code und Gewichte Apache-2.0, Deutsch unter den zehn Sprachen, Stimmklonen ab etwa 3 Sekunden Referenz, erstes Tonpaket nach etwa 100 ms laut [technischem Bericht](https://arxiv.org/abs/2601.15621). Größen 0.6B und 1.7B. Die VRAM-Angaben (3–6 GB) stammen nur aus Fremdanleitungen und werden gemessen.

**Stufen:**

1. **Klonen ohne Training:** bester Satz von 5–10 Sekunden als Referenz. Sofort hörbar, kein A100-Lauf.
2. **Feinanpassung:** alle freigegebenen Sätze (etwa 4 Minuten) auf der A100. Ergebnis ist eine feste Nicole-Stimme ohne Referenzclip und mit stabilerem Klang. Ob das Repo ein Feinanpassungs-Skript mitbringt, wird vor Phase 1 geprüft.
3. **Lernschleife:** Jeder neue Sprechclip wird wie Bilddaten aufgenommen: Stimmprüfung, Transkript, Feinanpassung ab letztem Stand.

**Vorbereitung der Daten:** Ton aus dem Video (24 kHz mono), Musik und Rauschen abtrennen, Transkript mit Whisper im Container, Schnitt in Sätze von 3–12 Sekunden. Diese Transkripte mit Lautzeiten dienen zugleich dem Bewegungsmodell als Trainingsdaten für Lippen zu Ton.

**Emotion:** Zuerst über die Wahl des Referenzsatzes (ruhig, fröhlich, nachdenklich). Ob Qwen3-TTS Base zusätzlich Stilanweisungen annimmt, wird geprüft.

**Alternativen:** [F5-TTS](https://github.com/SWivid/F5-TTS) mit deutschem Community-Checkpoint (Gewichte CC-BY-NC, für privaten Gebrauch zulässig), [NeuTTS Air](https://github.com/neuphonic/neutts-air) mit 360M Parametern für die CPU. Beide nur als Vergleich, falls Qwen3-TTS im Hörtest unterliegt.

**Messung vom 21.12.2026 (5060 Ti, Referenz aus Take1, vier Testsätze):**

| Modell                                                    | RTF (Zeit/Tondauer) | Erster Ton  | VRAM-Spitze         |
| --------------------------------------------------------- | ------------------- | ----------- | ------------------- |
| Qwen3-TTS 1.7B, Transformers                              | 2,2–2,4             | ganzer Satz | 6,8 GB              |
| Qwen3-TTS 0.6B, faster-qwen3-tts (CUDA Graphs, Streaming) | 0,42–0,46           | etwa 350 ms | 2,9 GB              |
| Qwen3-TTS 1.7B, faster-qwen3-tts                          | 0,48–0,49           | etwa 385 ms | 4,9 GB              |
| Chatterbox Multilingual 0.1.7                             | 1,08–1,09           | ganzer Satz | 3,8 GB (RAM 5,8 GB) |

Die Stimmähnlichkeit der zwölf Sprechclips liegt bei 0,97–0,98. Hörproben und Datensatz liegen in `.local/voice-nicole`. `faster-qwen3-tts` braucht `transformers==5.15.1`; Chatterbox pinnt torch 2.6.0 ohne sm_120-Kernel und läuft nur mit torch 2.7.1 ohne Abhängigkeitsauflösung.

**GPU:** Die Stimme wird satzweise vor dem Bild erzeugt (Satzwarteschlange in `src/modules/master/voice/sentenceQueue.ts`). Sie läuft also in Lastspitzen, nicht durchgehend. Wird der Speicher knapp, zuerst 0.6B statt 1.7B.

## 5. Die Lernschleife

```text
neues Video ─► Korpus ─► Tracking (Parameter + Kamera + Erscheinungscode)
           ─► Annahmeprüfung ─► Feinanpassung ab letztem Stand (A100)
           ─► Prüftor gegen festen Prüfsatz ─► Übernahme mit Version und Rückfall
```

- **Korpus:** Clips werden hinzugefügt, nie ersetzt. Ein fester Prüfsatz fließt nie ins Training.
- **Feinanpassung statt Neustart:** Rendernetz und Bewegungsmodell trainieren immer ab dem letzten freigegebenen Stand weiter.
- **Prüftor:** Lippen (Verschlüsse, Öffnung), Identitätsähnlichkeit, zeitliche Stabilität (Flackern), Drehwinkel, LPIPS in Augen, Mund und Haaren, Bildrate. Das Muster existiert bereits in `improve.ps1` und `improve_gate.py`.

### 5.1 Datenmotor: Das System sagt, welche Videos fehlen

Aus allen getrackten Parametern entsteht eine **Abdeckungskarte**: Drehwinkel je Seite, Neigung, Ausdrücke, Laute, Zungenstellungen, Emotionen, Zuhörzustände. Leere oder dünne Bereiche werden automatisch in konkrete Image-to-Video-Prompts übersetzt. Du erzeugst die Videos, das System nimmt sie auf und schließt die Lücke. Die Daten wachsen gezielt statt zufällig.

### 5.2 Werkzeuge für den Datenmotor und die Stimme

Geprüft am 21.12.2026 anhand der README-Seiten. Lizenzen der Gewichte sind dort teils nicht angegeben und werden vor der Nutzung geprüft.

| Projekt                                                                 | Was es leistet                                                                                                                                  | Rolle im Plan                                                                                                                         | Bewertung                                |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| [4DAnyone](https://github.com/robbyant-research/4DAnyone)               | Aus einem Monokular-Video einer Person Dutzende Ansichten für 4D Gaussian Splatting, mit SMPL-X-Bewegung (GVHMR). Code Apache-2.0, 22 GB Spitze | Datenmotor auf der A100: aus vorhandenen Clips zusätzliche Blickwinkel erzeugen, etwa Drehungen über 45° und die Rückseite der Frisur | Stark, als Datenquelle                   |
| [ComfyUI-SYSTMS-Pose](https://github.com/systms-ai/ComfyUI-SYSTMS-Pose) | Gesichts- und Kopfposen (Sapiens2) für posegesteuerte Videomodelle (Wan 2.2 VACE, LTX 2.5), Mimik, Lippen, Kopfbewegung. Code MIT               | Datenmotor: fehlende Posen und Ausdrücke gezielt erzeugen statt per Prompt hoffen, z. B. exakt 45° oder bestimmte Mundformen          | Stark, als Datenquelle                   |
| [LatentFlow](https://github.com/alisson-anjos/LatentFlow)               | Oberfläche für LoRA-Training von Bildmodellen (FLUX.2 Klein, Qwen-Image u. a.). Code MIT, Vorschau-Stadium                                      | Nicole-LoRA für ein Bildmodell: einheitliche Startbilder in neuen Outfits, weniger Identitätsschwankung zwischen Generierungen        | Nützlich, frühes Stadium                 |
| [tiny-voca-de](https://github.com/marselnenaj/tiny-voca-de)             | Deutsche TTS mit 4,5M Parametern auf der CPU, zehn Stile. Code und Gewichte Apache-2.0                                                          | Die heutige Stimme (Sarah, Kartoffel-TinyVoca v0.4) gehört zu dieser Familie und klingt nicht gut genug                               | Ersetzt durch geklonte Stimme, siehe 4.8 |
| [Chatterbox](https://github.com/resemble-ai/chatterbox)                 | Stimmklonen, Multilingual V3 mit Deutsch. Seit August 2026 nicht mehr gepflegt                                                                  | –                                                                                                                                     | Nicht als Grundlage                      |
| C++, Metal, Hardware-Raytracing, MetalFX, KI-Denoising                  | Apple-Grafikstack für pfadverfolgte Echtzeit-Darstellung                                                                                        | –                                                                                                                                     | Nicht passend, siehe unten               |

**Raytracing-Weg:** Pfadverfolgte digitale Menschen (wie MetaHuman) brauchen von Künstlern gebaute Assets: Hautschichten, einzeln modellierte Haare, Zahn- und Augenmodelle. Sie lernen nicht aus Videos und passen damit nicht zum Ziel eines lernenden Systems. Metal und MetalFX laufen nur auf Apple-Hardware. Übernehmbar ist eine Idee daraus: in kleinerer Auflösung rendern und mit einem gelernten Hochskalierer ergänzen (siehe 4.6).

## 6. Was von der bisherigen Arbeit bleibt

| Baustein                                          | Rolle im Zielsystem                                    |
| ------------------------------------------------- | ------------------------------------------------------ |
| GNM-Tracker, GNM v4 mit Zunge                     | Gerüst und Übersetzung jedes Clips in Parameter        |
| EHM-Tracking, SMPL-X, `combine.py`                | Oberkörper im Gerüst                                   |
| Gaussians und Splats aus `StudioKopf`             | Gerüstbild mit Grundfarbe                              |
| RVM-Masken                                        | Alpha für das Rendernetz                               |
| StyleUNet aus GUAVA (`detail.safetensors`)        | Ausgangspunkt für die Architektur des Rendernetzes     |
| Audio2Face-3D, Lautzeiten aus Sarah               | Startwert und Eingabe des Bewegungsmodells             |
| `turn_control.py` (Branch `avatar/turn45`)        | Vorlage für die Zustandssteuerung                      |
| `improve.ps1`, `improve_gate.py`, `pose_check.py` | Prüftor und Messung                                    |
| Worker, Gateway, Master, Sarah                    | unverändert                                            |
| `10/StudioKopf`                                   | Rückfallebene, bis das neue System das Prüftor besteht |
| `aufnahme-studio-v2` und Take1                    | Trainingsdaten, beide vollständig nutzbar              |

## 7. Vorgehen

Der erste Schritt beweist die Kernidee **ohne neue Daten und ohne Umbau**: Für `aufnahme-studio-v2` liegen Tracks für Lernclips und Prüfclip bereits vor (`gnm-01/dental`).

| Phase | Inhalt                                                                                                                                                             | Entscheidungskriterium                                                                       |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| 1     | Machbarkeitsbeweis: Rendernetz auf den vorhandenen Studio-v2-Tracks trainieren (A100), auf dem Prüfclip gegen `StudioKopf` messen, Laufzeit auf der 5060 Ti messen | Besser als `StudioKopf` bei LPIPS in Mund, Augen und Haaren, kein Flackern, ≤ 20 ms pro Bild |
| 2     | Parameterraum für alle Clips: Take1 tracken mit gemeinsamer Identität und Erscheinungscodes, Korpus anlegen                                                        | Annahmequote, Rest der Anpassung, Drehwinkel bis ±50° im Korpus                              |
| 3     | Rendernetz mit Take1 weitertrainieren, Oberkörper und Alpha                                                                                                        | ±45° ohne Artefakte im Prüftor, Sichtprüfung                                                 |
| 4     | Bewegungsmodell für Sprechen, Zuhören, Emotion                                                                                                                     | Blindvergleich gegen die heutige Steuerung                                                   |
| 5     | Anschluss an Worker und Master, Gesprächslatenz                                                                                                                    | Echtzeit im Gespräch, Abbruch und Unterbrechung                                              |
| 6     | Datenmotor und Lernschleife im Betrieb                                                                                                                             | Jede Aufnahme verbessert messbar mindestens eine Lücke                                       |

Phase 1 entscheidet. Besteht die Kernidee den Vergleich nicht, ist das nach wenigen Tagen und ohne Schaden am laufenden System bekannt.

## 8. Risiken

| Risiko                                       | Gegenmaßnahme                                                                                         |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Rendernetz zu langsam auf der 5060 Ti        | Auflösung des Gesichtsausschnitts getrennt vom Oberkörper, TensorRT FP16, Messung in Phase 1          |
| Haare bei schneller Drehung unscharf         | Vorbild als Eingabe, zeitlicher Verlust im Training, mehr Drehclips über den Datenmotor               |
| Gerüstfehler werden fotorealistisch übermalt | Prüftor misst Geometrie getrennt (Landmarken, Lippenkontur), Tracking-Restfehler als Annahmekriterium |
| Zu wenige Daten für seltene Zustände         | Abdeckungskarte und gezielte Prompts                                                                  |
| Identitätsschwankung zwischen Generierungen  | Erscheinungscodes je Clip, gemeinsame Identitätsform, Annahmeprüfung                                  |

## Quellen

- Kim et al., [Deep Video Portraits](https://arxiv.org/abs/1805.11714), SIGGRAPH 2018
- Thies et al., [Neural Voice Puppetry](https://arxiv.org/abs/1912.05566), ECCV 2020
- [GUAVA, StyleUNet-Refiner](https://github.com/Pixel-Talk/GUAVA/tree/356067ad0e68521277f5b3a174944b8ea9a92874)
- [Audio2Face-3D Training Framework](https://developer.nvidia.com/blog/nvidia-open-sources-audio2face-animation-model)
- Frühere Versuche: `docs/MASTER_AVATAR_UMSETZUNGSPLAN.md`
