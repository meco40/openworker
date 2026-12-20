# Creator 2.0 – Archiv der Vorversuche

Vier archivierte LivePortrait-Skripte aus `90f438eefb5786b08abe82abe7f002563cc9a38c` mit aktualisiertem Pfad zur Referenzmessung. Der [Offline-Versuch für Creator 2.0](../../avatar-engine/ehm-3dgs/README.md) ist davon getrennt.

- **LivePortrait** – Der persönliche Decoder wurde nach der Sichtprüfung verworfen. Zusammen gehören `personal-renderer.ps1`, `personal_renderer.py`, `export-personal-renderer.ps1` und `measure-personal-renderer.ps1`.
- Zu den eingestellten Versuchen mit LAM und FlashHead bleibt die [Versuchsdokumentation](../../docs/MASTER_AVATAR_UMSETZUNGSPLAN.md) erhalten.

## Wiederherstellung

Die Skripte setzen einen Platz unter [scripts/avatar/ im Projektstamm](../../scripts/avatar/) und die dortigen Hilfsdateien voraus. Bei belegten Zielpfaden abbrechen. Die Messung verwendet `track-portrait-reference.mjs`. Medien, Modelle und Caches sind nicht enthalten.

## Weiter in Gebrauch

- Creator-Anleitung, Mundtraining und Unit-Tests nutzen die Renderer-Aufbereitung. Die CI erfasst die Node- und Python-Tests und startet das Rust-Beispiel `train_face` ausdrücklich.
- Für Master gilt die [aktuelle Dokumentation zu Nicole und Hybrid](../../docs/avatar/master-avatar-pipeline.md).
