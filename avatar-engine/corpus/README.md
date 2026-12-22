# Korpus Take1: Tracking in den gemeinsamen GNM-Parameterraum

Phase 2 des Plans in [`docs/avatar/lernendes-avatar-system.md`](../../docs/avatar/lernendes-avatar-system.md) (Abschnitt 4.1 und 7). Jeder Take1-Clip wird mit der festen Identität des Studio-v2-Modells in GNM-Parameter (Kopfpose, Ausdruck, Kamera pro Bild) übersetzt. Alle Clips liegen dadurch in einem gemeinsamen Parameterraum.

Alles läuft in Docker (`betaclaw-gnm:tracker`, ohne Netz, Wurzelverzeichnis schreibgeschützt). Die Eingaben werden nur gelesen. Ausgaben liegen unter `.local/corpus/`.

## Was der Lauf tut

Pro Clip, mit den unveränderten Modulen aus `avatar-engine/gnm-head`:

1. **Landmarken** (GLR Large, `predict_head.detect`): 729 Punkte je Bild. Die Suche folgt dem letzten guten Bild. Scheitert sie, wird frisch gesucht.
2. **Pose und Kamera** (GMR, `predict_head.regress`): Startwerte für Ausdruck, Kopf, Hals und Position. Die Kamera ergibt sich aus der Bildgröße: `f = max(Breite, Höhe)`, Hauptpunkt in der Mitte (`predict_head.camera`).
3. **Fit** (`fit_head.fit_sequence`): Die Identität bleibt fest. Der Ausdruck (383 Werte), die Gelenkrotationen und die Verschiebung werden pro Bild gefittet. Die feste Identität liegt in `.local/creator20/gnm-01/dental/fixed/identity.safetensors` (253 Werte, Studio-v2).

Gegenüber `predict_head.py` und `tracks.py` gibt es drei Unterschiede. Es gibt kein Receipt und keine festen Rollennamen. Ein Bild ohne brauchbare Landmarken übernimmt die Werte seines letzten guten Nachbarn mit einem Gewicht nahe null (`sigma = 1e4` px), statt den ganzen Clip abzubrechen. Das Overlay ist optional, weil es nur der Sichtprüfung dient.

## Kopf, Mund und Zunge in Zahlen

- **Kopfdrehung** (`yaw_deg`) und **Kopfneigung** (`pitch_deg`): nur das Gelenk `head` aus `rotations`, relativ zur Ruhepose. Das Hals-Gelenk ist im Studio-Fit fast konstant (rund 174 Grad um die x-Achse, Streuung unter 4 Grad) und wird deshalb nicht einbezogen. Die Eichung erfolgt an den Studio-Fits: Frontfoto -1,2 Grad, `left45` -20,0 Grad, `right45` +21,1 Grad. Negative Werte gehören also zu `left45`. Die Fotobezeichnung „45“ meint nicht 45 Grad Drehung.
- **Kieferöffnung** (`jaw_gap_m`, in mm ausgegeben): Abstand der Schwerpunkte von `upper_teeth_and_gums` und `lower_teeth_and_gums`. Der Abstand ist von der Kopfpose unabhängig, sein Nullpunkt ist aber nicht geeicht.
- **Zunge** (`tongue_norm`): Norm der 32 Koeffizienten `tongue_*`.

## Befehle

PowerShell 7 im Repo-Stamm `E:\web\clawtest`:

```powershell
# Clips tracken (ein Container-Lauf, Modelle nur einmal laden)
.\avatar-engine\corpus\track.ps1 track -Clips speech,turns,koerper

# Zusätzlich overlay.mp4 für die Sichtprüfung (langsam)
.\avatar-engine\corpus\track.ps1 track -Clips speech -Overlay

# Overlay für einen fertigen Track nachrendern (ohne GPU, ohne neuen Fit)
.\avatar-engine\corpus\track.ps1 track -Clips figur_long_red -OverlayOnly

# Manifest, Abdeckung und Plot aus allen Tracks erzeugen
.\avatar-engine\corpus\track.ps1 summarize
```

`track` verweigert einen vorhandenen Clip-Ordner, damit ein fertiger Track nie still überschrieben wird. Für eine Neuberechnung den Ordner von Hand löschen. Fehlgeschlagene Clips stehen in `.local/corpus/take1/errors.log`. Die übrigen Clips laufen weiter.

Die Umgebung des Laufs: `XLA_PYTHON_CLIENT_MEM_FRACTION=0.5` (ca. 8 GB GPU-Obergrenze), `-Clips` als Ordnernamen des Take1-Ordners ohne `.mp4`.

## Ausgaben

Unter `.local/corpus/take1/<Clip>/`:

| Datei               | Inhalt                                                                                                                                                                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fit.safetensors`   | `xy`, `sigma`, `K`, `size`, `identity` (253, fest), `expression` (T×383), `rotations` (T×4×3), `translation`, `vertices` (T×17821×3), `triangles`, `regions`, `valid` (1 = Landmarken vorhanden). Metadaten: Quelle und Identität (sha256). |
| `derived.npz`       | `yaw_deg`, `pitch_deg`, `jaw_gap_m`, `tongue_norm`, `frame_px` (Median der Residuen je Bild), `valid`                                                                                                                                       |
| `reprojection.json` | Residuen je Landmarkengruppe (wie `mesh_overlay.reprojection`), Lücken, größter Drehsprung, Gesichtsbox, Brennweite                                                                                                                         |
| `overlay.mp4`       | nur mit `-Overlay` oder `-OverlayOnly`                                                                                                                                                                                                      |

Dazu im Ordner `.local/corpus/`: `manifest.json` (je Clip Ordner, Bildzahl, Rahmen, Residuen, Annahme mit Grund, Winkel- und Ausdrucksstatistik, Studio-v2 zum Vergleich), `coverage.md` (Histogramme, Lücken, Prompt-Vorschläge), `coverage.png` (Plot).

## Annahmeregeln

`summarize` nimmt einen Clip an, wenn alle Regeln gelten:

- höchstens 3 % der Bilder ohne Landmarken, keine Lücke über 6 Bilder (0,25 s)
- Gesicht (Landmarken oberhalb von 42 % der Bildhöhe): Residuum-Median ≤ 1,5 px, p95 ≤ 10 px
- kein Drehsprung über 15 Grad je Bild (sonst Verdacht auf Verwechslung)

Hals und Dekolleté (Landmarken unterhalb von 42 % der Bildhöhe) gehen nicht in die Annahme ein. Ihr p95 steht als `neck_p95_px` im Manifest und wird als Hinweis genannt.

**Nachträgliche Änderung.** Die erste Fassung prüfte alle Landmarken gemeinsam (p95 ≤ 10 px). Damit fielen acht weinrote Clips durch, mit p95 von 10,1 bis 13,9 px. Die Auswertung nach Bildhöhe zeigt, dass der Fehler unterhalb des Kinns liegt: Der Hals-p95 beträgt bei weinroten Clips 22 bis 43 px, bei schwarzen 6 bis 14 px. Im Gesicht liegen alle Clips bei 3 bis 10 px. Die Regel wurde deshalb nach dieser Sichtung auf das Gesicht umgestellt. Diese Entscheidung ist nicht aus dem Plan abgeleitet. Die Sichtprüfung von `figur_short_red`, `figur_long_red` und `kiss_red` bestätigt: Augen, Nase und Lippen liegen auf dem Video. Hals und Schulter des Meshes liegen oft daneben.

Referenz Studio-v2 (alle Landmarken): `speech` Median 0,66 px, p95 3,58 px; `turns` 0,76 px und 5,85 px. Die Take1-Clips haben einen ähnlichen Median (`speech` 0,81 px), der p95 liegt etwa doppelt so hoch (`speech` 6,85 px).

## Ergebnis

- Getrackt: 22 von 23 Clips. Angenommen: 22. Abgelehnt: 0. Nicht getrackt: `Tela-2026-12-20T155048361-167436554763200` (Datei fehlt im Ordner `Take1`).
- Gültige Bilder: 9938 von 9938. Keine Lücke über 6 Bilder, kein Drehsprung über 15 Grad.
- Laufzeit der Fits: etwa 1 h 07 min in zwei Läufen (3 Clips etwa 16 min, 19 Clips etwa 51 min; geschätzt aus den Zeitstempeln der Läufe, Sekunden nicht protokolliert). Overlay-Nachrendern für drei Clips: 1 min 30 s.

| Clip                                      | Farbe   | Bilder | Gesicht Median px | Gesicht p95 px | Hals p95 px | Drehung min / max Grad | angenommen |
| ----------------------------------------- | ------- | ------ | ----------------- | -------------- | ----------- | ---------------------- | ---------- |
| Emotion1                                  | schwarz | 169    | 0,57              | 3,66           | 7,5         | -5 / 0                 | ja         |
| Tela-2026-12-20T151154522-165102745125700 | schwarz | 600    | 0,65              | 5,46           | 11,3        | -33 / 22               | ja         |
| blick_fokus                               | schwarz | 360    | 0,64              | 4,16           | 8,8         | -8 / -2                | ja         |
| erinnerung                                | schwarz | 720    | 0,83              | 4,76           | 7,4         | -11 / 10               | ja         |
| holdout                                   | schwarz | 408    | 0,85              | 6,95           | 13,0        | -21 / 22               | ja         |
| idle_expr                                 | schwarz | 480    | 0,72              | 4,60           | 8,1         | -6 / 8                 | ja         |
| koerper                                   | schwarz | 600    | 0,65              | 6,17           | 11,4        | -54 / 57               | ja         |
| model_blick                               | schwarz | 480    | 0,70              | 6,14           | 13,7        | -52 / 60               | ja         |
| speech                                    | schwarz | 528    | 0,71              | 6,03           | 8,7         | -9 / 2                 | ja         |
| speech2                                   | schwarz | 457    | 0,62              | 3,23           | 5,6         | -8 / 1                 | ja         |
| turns                                     | schwarz | 408    | 0,66              | 5,42           | 6,4         | -36 / 34               | ja         |
| zunge_sprechen                            | schwarz | 288    | 0,64              | 4,15           | 6,7         | -13 / 0                | ja         |
| zunge_sprechen2                           | schwarz | 288    | 0,66              | 3,79           | 10,1        | -13 / 1                | ja         |
| bewegung_musik                            | weinrot | 480    | 0,81              | 7,90           | 36,3        | -43 / 51               | ja         |
| erinnerung_red                            | weinrot | 720    | 0,81              | 6,10           | 32,2        | -9 / 11                | ja         |
| figur_long_red                            | weinrot | 360    | 0,82              | 9,58           | 39,2        | -38 / 42               | ja         |
| figur_short_red                           | weinrot | 240    | 0,91              | 9,69           | 43,3        | -6 / 63                | ja         |
| kiss_red                                  | weinrot | 336    | 0,79              | 7,72           | 26,7        | -4 / 10                | ja         |
| lalala_zunge_red                          | weinrot | 480    | 0,79              | 5,93           | 28,1        | -11 / 5                | ja         |
| vorstellung                               | weinrot | 600    | 0,76              | 6,15           | 27,1        | -10 / 7                | ja         |
| zuhoeren_red                              | weinrot | 576    | 0,80              | 6,20           | 31,5        | -12 / 3                | ja         |
| zwinkern_gespraech_red                    | weinrot | 360    | 0,81              | 6,25           | 22,3        | -4 / 8                 | ja         |

Die Abdeckung (`coverage.md`) zählt diese 22 Tracks. Eine Klasse gilt als Lücke, wenn sie innerhalb des Ziels liegt und weniger als 48 Bilder (2 s) enthält. Ziel: Drehung ±60 Grad (Mindestwert aus dem Auftrag: ±50 Grad), Neigung ±30 Grad. Beide Ziele sind Annahmen dieser Auswertung.

- Drehung: 0 Bilder unter −60 Grad, 18 Bilder zwischen +60 und +70 Grad, keine über 70 Grad. Innerhalb ±60 Grad hat jede 10-Grad-Klasse mindestens 60 Bilder. Studio-v2 deckt −49 bis +31 Grad ab, Take1 −54 bis +63 Grad.
- Neigung: 20 Bilder unter −30 Grad, 5 Bilder über +30 Grad. Innerhalb ±30 Grad hat jede Klasse mindestens 159 Bilder (Klasse +20 bis +30 Grad).
- Kieferöffnung und Zunge: keine Klasse unter 48 Bilder.
- Ausdruck: größte Streuung bei `lower_face_region_031` und `left_eye_region_009` (Details in `coverage.md`).

## Bekannte Grenzen

- **Identität:** feste Studio-v2-Form. Eine Formabweichung pro Clip ist deshalb null und wird nicht gemessen. Die Formschätzung des GMR pro Bild wird nicht gespeichert.
- **Kamera:** `f = max(Breite, Höhe)` ist eine Annahme. Bei 720×1280 ergibt das 31,4 Grad horizontales Sichtfeld. `Emotion1` (860×1068) hat 43,9 Grad (2·atan(860 / (2·1068)), Phase-2-Text bis hierher fälschlich 43,4). Die z-Verschiebung dieses Clips ist deshalb nicht direkt mit den anderen vergleichbar. Er wird mit Hinweis geführt.
- **`tracks_gnm.safetensors` fehlt:** Die Datei aus `combine.py` verbindet den Kopf mit dem SMPL-X-Oberkörper und braucht das EHM-Tracking der Take1-Clips. Dieser Lauf erzeugt nur den GNM-Fit (`fit.safetensors`), das Gegenstück zu `fits/` aus `tracks.py fit`.
- **Fehlender Clip:** `Tela-2026-12-20T155048361-167436554763200` (laut Brief das zweite schwarze Tela-Video mit Szenenschnitt bei 13,08 s) liegt nicht im Ordner `Take1`. Er ist nicht getrackt. Der Ordner enthält 22 statt 23 Dateien.
- **Laufzeit:** GLR braucht auf der 5060 Ti etwa 0,4 s je Bild (GPU-gebunden). Der Fit dauert je Clip 2 bis 3 Minuten.
- **Hals und Schulter:** Bei weinroten Clips liegt das Mesh über Hals und Schulter oft neben der Haut (Hals-p95 22 bis 43 px). Für Halsposen die Werte `neck_p95_px` prüfen, bevor man die Daten nutzt.
- **Neigung:** Das Vorzeichen von `pitch_deg` ist nicht gegen Studio-Labels kalibriert. Nur die Drehung ist geeicht. Die Richtungen „oben“ und „unten“ sind deshalb offen.
- **Overlays:** Sichtgeprüft sind `speech`, `turns`, `koerper` (beim Fit erzeugt) sowie `figur_short_red`, `figur_long_red` und `kiss_red` (mit `-OverlayOnly`, Standbild bei t = 4 s). Gesicht passt, Hals siehe oben.
- **Vorschläge für neue Clips:** `.local/corpus/prompts.md` (Bild-zu-Video-Prompts für die Lücken).
