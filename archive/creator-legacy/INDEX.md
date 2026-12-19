# Creator 2.0 – Archiv der Vorversuche

Sechs byteidentisch archivierte Skripte aus `90f438eefb5786b08abe82abe7f002563cc9a38c`. Der [Offline-Versuch für Creator 2.0](../../avatar-engine/ehm-3dgs/README.md) ist davon getrennt.

- **LivePortrait** – Der persönliche Decoder wurde nach der Sichtprüfung verworfen. Zusammen gehören `personal-renderer.ps1`, `personal_renderer.py`, `export-personal-renderer.ps1` und `measure-personal-renderer.ps1`.
- **LAM** – `probe-lam.mjs` prüfte das AvatarZ-Bundle separat vom Gateway.
- **FlashHead** – `compare-flashhead.ps1` verglich einen einzelnen HD-Clip mit dem Original.

## Wiederherstellung

Die Skripte nicht direkt im Archiv starten. Kopiere die gewünschte Gruppe aus [scripts/avatar/](scripts/avatar/) zurück nach [scripts/avatar/ im Projektstamm](../../scripts/avatar/). Bei belegten Zielpfaden abbrechen. Die relativen Pfade setzen je nach Gruppe `asset-safety.ps1`, `asset-safety.mjs` oder `track-lam-reference.mjs` im selben Ordner voraus. Erst danach gelten die Aufrufe im [Umsetzungsplan](../../docs/MASTER_AVATAR_UMSETZUNGSPLAN.md). Medien, Modelle und Caches sind nicht enthalten.

## Weiter in Gebrauch

- Creator-Anleitung, Mundtraining und Unit-Tests nutzen die Renderer-Aufbereitung. Die CI erfasst die Node- und Python-Tests und startet das Rust-Beispiel `train_face` ausdrücklich.
- Der native Dev-Start prüft LAM-Dateien. Die Master-Vorschau nutzt LAM-Gewichte, Hybrid-Netz und `hybrid.bin`. Die Erzeuger und die zugehörigen Prüfwerkzeuge bleiben zusammen.
- Der Gateway lädt `flashhead_live.py`. Der Worker importiert `flashhead_pro`. Der lokale Pro-Export nutzt Tracking, Detail- und Irisverarbeitung.
