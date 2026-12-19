# SoulX-FlashHead-Pro auf einer A100

Der Vergleich verwendet den [offiziellen Quellstand](https://github.com/Soul-AILab/SoulX-FlashHead/tree/8ca0f753181ec972eb6eff8455638f0878a74317) mit der [Pro-Variante und Wan-VAE](https://huggingface.co/Soul-AILab/SoulX-FlashHead-1_3B/tree/74d81686a7bd750b276ec1ade295bc4077c5868a) sowie [Wav2Vec2](https://huggingface.co/facebook/wav2vec2-base-960h/tree/22aad52d435eb6dbaf354bdad9b0da84ce7d6156). Die Modelle liegen lokal in der isolierten Colab-Umgebung unter `models/SoulX-FlashHead-1_3B` und `models/wav2vec2-base-960h`.

## Frontalversuch mit Pro

Für denselben Zeitraum wie bei [GNM](../gnm-head/README.md#frontalversuch-mit-front_studiopy) die ersten 20 Sekunden von `speech` aus Studio v2 verwenden. `first20.png` ist der obere Ausschnitt des ersten Bildes (720 × 896 Pixel), `../profront/voice.wav` der zugehörige Ton (16 kHz, mono).

```sh
python -Bu run.py --frontal --single --width 720 --height 896 --steps 4 --seed 42 --audio-mode once --output front20once
```

Pro erzeugt 500 Bilder bei 25 Bildern/s ohne Originaltrack. `once` verarbeitet den Ton als Ganzes. Für den getrennten Streaminglauf `--audio-mode stream` und einen neuen Ausgabeordner verwenden. Die Aufteilung in 0–12 s und 12–20 s gilt nur für den GNM-Fit. Zum Vergleich bei GNM denselben oberen Bildausschnitt verwenden und die jeweils zeitlich nächsten Bilder auswählen.

### Pro mit zusätzlicher Kopfbewegung

Für den gesteuerten Lauf erhält Pro zusätzlich die zweidimensionale Kopfposition und die seitliche Neigung aus dem frontalen GNM-Video. Pro erzeugt die Bilder weiterhin aus dem Startfoto und dem Ton. Das Referenzbild für den Videoencoder folgt den geglätteten Bewegungswerten. Zu den Schultern hin nimmt die Verschiebung ab. Der Generator bestimmt Blick, Lidschluss und Mund selbst.

```sh
python -Bu run.py --frontal --single --width 720 --height 896 --steps 4 --seed 42 --audio-mode once --block-frames 33 --head-motion pose.json --output front20pose
```

`pose.json` enthält genau 480 Zeilen als JSON-Array mit je drei Zahlen. Verwendet wurden die MediaPipe-Augenwinkel 33 und 263 aus den oberen 720 × 896 Pixeln des GNM-Videos bei 24 Bildern/s. Je Bild den Mittelpunkt beider Punkte in Pixeln (x, y) und den Winkel ihrer Verbindung von 33 nach 263 in Grad (`atan2(dy, dx)`) speichern. Koordinatenursprung ist links oben.

Bei 25 Hz (weiterhin Standard) interpoliert Pro linear zwischen den geglätteten GNM-Posen. Für die frontale GNM-Steuerung bei 24 Hz erhält jedes Bild die geglättete Pose desselben Zeitpunkts ohne Rundung. So entstehen in 20 Sekunden 480 Bilder.

```sh
python -Bu run.py --frontal --single --width 720 --height 896 --steps 4 --seed 42 --fps 24 --audio-mode once --block-frames 33 --head-motion pose.json --output front20pose24
```

24 Hz und `--head-motion` erfordern jeweils `--audio-mode once`. Streaming funktioniert nur bei 25 Hz ohne `--head-motion`.

Mit `--block-frames 49` entsteht ein separater Versuch mit längeren Abschnitten. Dafür einen neuen Ausgabeordner wählen. Bei fünf gemeinsam verwendeten Bildern ergeben sich 44 neue Bilder je Folgeblock gegenüber 28 bei Blocklänge 33. Ohne diese Optionen bleibt die ursprüngliche Konfiguration erhalten.

### Vollbild mit derselben Kopfpose

Bei `--frontal --width 720 --height 1280` lädt Pro `../profront/frame0.png`, das unbeschnittene erste Bild aus `speech.mp4` (Studio v2). Gegenüber `first20.png` kommen nur unten 384 Pixel hinzu. Die Koordinaten in `pose.json` bleiben unverändert. Der Ton kommt weiterhin aus `../profront/voice.wav`.

```sh
python -Bu run.py --frontal --single --width 720 --height 1280 --steps 4 --seed 42 --fps 24 --block-frames 49 --motion-latents 3 --audio-mode once --head-motion pose.json --output front20full24
```

In 20 Sekunden entstehen 480 Bilder. Mit `--motion-latents 3` überlappen sich die Blöcke um neun Bilder. Jeder volle Folgeblock liefert 40 neue Bilder.

### Hautdetails im Vollbild

`skin_detail.py` überträgt Hautdetails aus dem unbeschnittenen `frame0.png` auf `pro-front-full-24.mp4` (480 Bilder bei 24 Bildern/s). Die festen Gesichtsmasken passen nur zur Studiokamera mit demselben Bildausschnitt. Beide Eingaben müssen 720 × 1280 Pixel haben. Es findet kein LoRA-Training statt.

```sh
python -Bu skin_detail.py pro-front-full-24.mp4 ../profront/frame0.png skin-details
```

Der Lauf benötigt CUDA. Torchvision lädt die RAFT-Gewichte (`C_T_SKHT_V2`) einmalig in den lokalen Cache. Standard für die Alpha ist `skin-details/detail-50.mp4` mit 50 % Hautdetail. 80 % wirkten im Vergleich zu plastisch. Für einen erneuten Vergleich erzeugt `--levels 50 80` beide Dateien in einem neuen Ordner. FFmpeg kopiert jeweils die erste Audiospur unverändert.

## Prüfclip mit 17 Sekunden

Im Verzeichnis der offiziellen Implementierung `input/front.png` unverändert hinterlegen. Das WAV vor dem Transfer lokal erzeugen. Das Prüfvideo verlässt den Rechner nicht.

```sh
ffmpeg -n -i holdout.mp4 -map 0:a:0 -vn -ac 1 -ar 16000 -af 'atrim=start=0:duration=17,asetpts=PTS-STARTPTS' -c:a pcm_s16le -map_metadata -1 input/holdout.wav
```

In der privaten Python-3.11-Umgebung mit Torch 2.7.1 und CUDA 12.8 die Einzel-GPU-Inferenz mit BF16, nativem PyTorch-Attention-Kernel und deaktivierter verlustbehafteter Beschleunigung starten. Für den Studiovergleich kamen Diffusers 0.35.2, Transformers 4.57.3, xFuser 0.4.3, DistVAE, Yunchang ab 0.6.4 sowie FFmpeg und FFprobe zum Einsatz. Die zugehörigen Gewichte vor dem Start über SHA-256 prüfen.

```sh
export MPLBACKEND=Agg HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 TORCH_FORCE_WEIGHTS_ONLY_LOAD=1
export FLASHHEAD_LOSSY_ACCEL=0 TORCHINDUCTOR_COMPILE_THREADS=4
python -Bu run.py
python -Bu run.py --stability
```

`output/flash.mp4` enthält 425 Bilder in 512 × 512 bei 25 Bildern pro Sekunde. Die Messung in `flash.json` erfasst im ersten Aufruf Import, Modellaufbau, eventuelle Kompilierung und den ersten auf der GPU dekodierten Block. Der zweite Aufruf startet bei geladenem Modell mit neu gesetztem Foto, Audio und Seed. `first_batch_s` misst ab Beginn des Audiostreams. `throughput_fps` zählt nur ausgegebene Bilder und umfasst Audiomerkmale, Synthese und CPU-Transfer. Kodierung und Warten auf ein Mikrofon sind ausgenommen. Ein Block umfasst 28 neue Bilder bzw. 1,12 Sekunden Ton. Für den Einzelwert keine andere GPU-Arbeit gleichzeitig ausführen. Speicherwerte beziehen sich auf den jeweiligen Torch-Prozess.

`--stability` wiederholt das WAV 36-mal in einem einzigen Stream und erzeugt alle 15.300 Bilder. Für die spätere Messung speichert `stability.mp4` genau ein Bild pro Sekunde. Weder Generator noch Bewegungshistorie werden dazwischen zurückgesetzt. Das ist ein 612-Sekunden-Dauertest mit wiederkehrenden Sprachabschnitten. Aussagen über freie Dialoge oder vorgegebene Kopfbewegungen sind daraus nicht ableitbar.
