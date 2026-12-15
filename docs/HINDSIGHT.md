# Hindsight in BetaClaw

Im Modus `WORLD_MODEL_MODE=canonical` läuft der semantische Abruf ausschließlich über Hindsight 1.3.2. Das betrifft den normalen Chat, strikte Belegantworten und `core_memory_recall`. Bei einem Ausfall meldet der Chat einen Fehler und der API-Abruf HTTP 503. Eine neue, noch leere Bank darf leer antworten. Die persönliche Master-Freigabe bleibt ein separat geschützter Kontext. Tabellenansicht, Bearbeiten, Verlauf und Graph lesen das World Model direkt.

## Einrichtung

1. Setze `MEMORY_PROVIDER=postgres`, `WORLD_MODEL_MODE=canonical` und die getrennten Datenbankrollen wie im README. Hinterlege in `.env.local` zwei unabhängige, zufällige Schlüssel für `HINDSIGHT_API_KEY` und `GRAPHITI_MODEL_HUB_TOKEN`. Die zweite Variable authentifiziert den bestehenden OpenAI-kompatiblen Model-Hub-Endpunkt. Aktiviere für die Extraktion ein geeignetes Cloud-Modell im Profil `p1-graphiti`. Der Graphiti-Dienst und Neo4j werden nicht gestartet.
2. Für den nativen Stack gilt `HINDSIGHT_URL=http://127.0.0.1:58888`. Wenn das Gateway einen anderen Port nutzt, passe `HINDSIGHT_MODEL_HUB_URL` entsprechend an. Der Standard lautet `http://host.docker.internal:3000/api/internal/model-hub/graphiti/v1`.
3. Starte die lokale Datenbank und führe nach der üblichen Sicherung `pnpm run world-model:migrate` aus. Starte den Dienst mit `docker compose -p betaclaw-hindsight --env-file .env.local -f docker-compose.hindsight.yml up -d` und das Gateway samt Scheduler mit `pnpm run dev`. Prüfe `http://127.0.0.1:58888/health`. Im vollständigen Compose-Stack startet der Dienst über die Gateway-Abhängigkeit und bleibt ohne veröffentlichten Port.
4. Überprüfe den Scheduler und das Modell mit einem synthetischen Test. Ein erfolgreicher Healthcheck allein prüft keine Extraktion. Sichere das Volume `hindsight-data` gemeinsam mit der kanonischen Datenbank. Die Fingerabdrücke in PostgreSQL setzen den zugehörigen Bankbestand voraus.

## Datenfluss und Datenschutz

Migration 021 registriert neue Memory-Einträge, Fakten, Beziehungen, Termine, Aufgaben und offene Fragen. Die Registrierung erfolgt im selben Schreibvorgang. Rohchats, alte Vektoren, SQLite-Daten und private Master-Einträge sind vom Import ausgenommen. Der Scheduler ermittelt Benutzer, Persona und Workspace aus Konversationen und den expliziten `WORLD_MODEL_DISPATCH_SCOPES` (Format `user:persona:workspace`, mehrere durch Kommas getrennt). Für eine Bank ohne Konversation muss der Scope explizit enthalten bleiben, auch für ausstehende Löschungen.

Hindsight speichert die Inhalte lokal und verwendet den konfigurierten Model Hub für die Extraktion. Dabei können Inhalte an den Cloud-Anbieter gelangen. Embedding und Reranking übernimmt der Hindsight-Dienst. Seine internen extrahierten Fakten dienen der Suche. In den Modellkontext gelangen nur erneut geprüfte, aktive Originalbelege aus PostgreSQL. Die Bank-ID ist der SHA-256-Hash des eindeutigen Scope-Tupels mit Präfix `bc-`. Die Datenbankzugriffe setzen zusätzlich den RLS-Kontext.

Die Verarbeitung erfolgt asynchron. Ein Auftrag wird für drei Minuten reserviert. Bis zu drei Bereiche laufen parallel, mit höchstens sechs Belegen je Auftrag. Fehler werden einzeln mit wachsender Pause (30 Sekunden bis eine Stunde) wiederholt. Der Scheduler prüft Dokument-ID, Bank, Revision und eine positive Anzahl an Speichereinheiten, bevor er den Auftrag quittiert. Beim Korrigieren wird dieselbe Dokument-ID aktualisiert. Ein gelöschter oder abgelaufener Beleg fehlt sofort in der zugelassenen Ergebnismenge. Das Entfernen aus Hindsight folgt beim nächsten erfolgreichen Durchlauf. Historie und Backups unterliegen eigenen Aufbewahrungsregeln. Der Scheduler spielt keine alten Graphiti-Fehler erneut ab.

## Bestandsübernahme

Für den nativen lokalen Stack inventarisiert `pwsh -File scripts/hindsight-local-inventory.ps1` alle Benutzer der kanonischen Datenbank. Ohne Schalter endet der Testlauf mit Rollback. Nach Backup und Freigabe registriert `-Apply` aktive, konfliktfreie Belege samt Duplikaten. Die Zuordnung bleibt unverändert. Der Scheduler liest zusätzlich die geschützte lokale Datei `.local/rust-dev/hindsight-scopes.json`. Sie enthält IDs und gehört weder in Git noch in öffentliche Protokolle. Andere Installationen können den Pfad über `HINDSIGHT_SCOPE_FILE` angeben. Ohne passende Benutzer-, Persona- und Workspace-ID sind alte Belege im aktuellen Chat unsichtbar.

`pwsh -File scripts/verify/hindsight-local.ps1` vergleicht den lokalen Index mit den erwarteten aktiven Dokumenten. Prüfe `Verified` gegen `Expected` und alle Abweichungen. Die Prüfung umfasst die Banken mit erwarteten Dokumenten. Nur mit `-ReprocessEmpty` werden leere Dokumente bei übereinstimmender Revision erneut verarbeitet. Das kann Modellkosten verursachen. Compose verwendet für neue Eingänge `HINDSIGHT_API_RETAIN_EXTRACTION_MODE=verbatim`, damit auch kurze Aufgaben und offene Fragen als Originaltext abrufbar bleiben. Bereits extrahierte Inhalte bleiben bestehen.

`scripts/hindsight-enroll.sql` inventarisiert standardmäßig nur aktive, noch nicht registrierte Quellen eines einzelnen Scopes. Beispiel für eine isolierte Testdatenbank mit der Worker-Rolle:

```powershell
Get-Content scripts/hindsight-enroll.sql | docker exec -i claw-hs-check-021 psql -X -U world_model_worker -d postgres -v user_id=synth -v persona_id=demo -v workspace_id=
```

Erst `-v apply=1` registriert Daten zur kostenpflichtigen Extraktion. Eine Wiederholung überspringt vorhandene Dokumente. Vor dem Import alter SQLite-Daten müssen Zuordnung, Herkunft, Gültigkeit und mögliche Duplikate geprüft werden. Der Graph zeigt PostgreSQL-Entitäten und aktuell gültige Beziehungen auch vor dem Bestandsimport. Die Hindsight-Suche kennt einen Beleg erst nach erfolgreicher Synchronisierung.

## Prüfung und Pflege in Memory

Migration 022 unterscheidet persönliche Angaben, Fakten, Ereignisse, Arbeitsweisen, Vorhaben und Beziehungen. In „Wissen, Ziele und Synchronisierung“ lassen sich Einträge filtern, anheften, archivieren und reaktivieren. Der Bestand bleibt erhalten. Archivierte Originale können in der Verwaltung sichtbar bleiben.

- Gleichartige Belege mit gleichem normalisiertem Text werden innerhalb ihres Bereichs zusammengeführt. Beim Archivieren erfasst die Bestätigung auch die gleichen Belege. Reaktivieren gilt für den einzelnen Beleg.
- Eindeutige Merkmale, etwa Wohnort, gegensätzliche Aussagen und identische Vorlieben und Abneigungen werden regelbasiert geprüft. Ein expliziter `factKey` bezeichnet einen einwertigen Sachverhalt. Bei Widersprüchen bleiben beide Varianten aus dem Abruf, bis etwa die veraltete Aussage archiviert ist. Frei formulierte Widersprüche und Geheimnisse sind mit diesen Regeln nicht lückenlos erkennbar.
- Unbestätigte, nicht angeheftete Fakten und Ereignisse mit Wichtigkeit 1 oder 2 werden nach 180 Tagen ohne Änderung, Nutzung oder Reaktivierung inaktiv. Eine Reaktivierung startet die Frist neu.
- Der Abruf gewichtet Relevanz, Begriffsüberschneidung, Absicht, Aktualität, Wichtigkeit, Nutzung, Bestätigung und Beleganzahl. Kurze, mittlere und umfassende Abfragen erhalten höchstens 5, 9 oder 20 Treffer innerhalb von 3000, 6000 oder 12000 Bytes. Kleinere angeforderte Limits gelten weiterhin.

Für den isolierten HTTP-Test in PowerShell unter `rust/` verwende in einem separaten Prozess `MEMORY_PROVIDER=postgres`, `WORLD_MODEL_ENABLED=true`, `WORLD_MODEL_MODE=canonical` und `WORLD_MODEL_APP_DATABASE_URL=postgresql://world_model_app@127.0.0.1:55394/postgres`. Starte `cargo test -p betaclaw-gateway --lib canonical_memory_policy_http -- --ignored`.

## Prüfung und Fehleranalyse

### Abfragequalität

`pwsh -File scripts/verify/hindsight-benchmark.ps1 -Seed` legt zehn erfundene Dokumente in der isolierten Testinstanz auf Port 58889 an. Ohne `-Seed` läuft nur die Messung. Die 100 Fragen bestehen aus 50 deutschen Formulierungen mit je zwei Einleitungen. Weitere zehn Fragen haben keinen passenden Beleg. Das Skript berechnet aus den zurückgegebenen Reranker-Scores die Auswirkung unterschiedlicher Schwellen.

| Messung am 15.12.2026   | Platz 1 | Unter den ersten fünf | Korrekt ohne Treffer |
| ----------------------- | ------: | --------------------: | -------------------: |
| Regulär, Schwelle 0,001 |  90/100 |               100/100 |                 1/10 |
| Vergleich, Schwelle 0,1 |  79/100 |                80/100 |                 9/10 |
| Strikt, Schwelle 0,15   |  73/100 |                73/100 |                10/10 |

Das 95. Perzentil der ungefilterten Abfrage lag bei 333 ms. Gemessen wurde die lokale Hindsight-API im Modus `verbatim` ohne Modellantwort und ohne PostgreSQL-Nachprüfung oder Neugewichtung im Gateway. Die frühere Extraktion erreichte regulär 95/100 auf Platz 1, strikt bei 0,1 dagegen nur 68/100. Diese kleine Stichprobe dient zur Wahl der Schwellen. Sie belegt keine allgemeine Antwortqualität. Im regulären Modus muss das Sprachmodell irrelevante Belege verwerfen. Nach einem Modellwechsel sind die Schwellen neu zu prüfen.

### Betriebsprüfung

- `POST /api/memory` mit `{"fcName":"core_memory_recall","args":{"personaId":"demo","query":"Wo sitzt Kranzblume?","includeEvidence":true}}` liefert eine geordnete Liste aus `source` und `content`. Ohne `includeEvidence` bleibt die Antwort ein Text.
- `GET /api/knowledge/graph?personaId=demo&workspaceId=projekt` liefert den aktuellen Graph mit Gültigkeitsbeginn und optionaler Beobachtungs-ID. Mit `asOf=2026-01-01T12:00:00Z` gelten Kenntniszeit und Gültigkeit zum gewählten Zeitpunkt. Zurückgezogene Aussagen bleiben ausgeblendet. Entitätsnamen sind nicht historisiert und entsprechen der heutigen Benennung.
- Prüfe innerhalb einer Transaktion nach `world_model_set_scope` die Anzahl ausstehender Dokumente mit `SELECT count(*) FROM world_model_hindsight_current WHERE revision IS DISTINCT FROM fingerprint`. Bei anhaltenden Differenzen kontrolliere die Scope-Liste, die Rollen, die Schlüssel und die Modellfreigabe. Rohdaten und Schlüssel gehören nicht in Logs.
- Die isolierten Rust-Tests verwenden ausschließlich Wegwerf-Dienste auf Loopback. PostgreSQL auf 55394 benötigt die Migrationen und anmeldbare Testrollen. Hindsight auf 58889 verwendet den Testschlüssel `synthetic-test-only`. Führe in `rust/` den Befehl `cargo test -p betaclaw-gateway --lib hindsight -- --include-ignored` aus. Der Test sendet erfundene Daten an das konfigurierte Modell.
- Referenzen sind das [versionierte API-Schema](https://github.com/vectorize-io/hindsight/blob/v1.3.2/hindsight-docs/static/openapi.json) und die [Authentifizierung](https://hindsight.ai/oss/developer/extensions).
