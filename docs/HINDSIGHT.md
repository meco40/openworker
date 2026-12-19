# Hindsight in BetaClaw

Im Modus `WORLD_MODEL_MODE=canonical` läuft der semantische Abruf ausschließlich über Hindsight 1.3.2. Das betrifft den normalen Chat, strikte Belegantworten und `core_memory_recall`. Bei einem Ausfall meldet der Chat einen Fehler und der API-Abruf HTTP 503. Eine neue, noch leere Bank darf leer antworten. Die persönliche Master-Freigabe bleibt ein separat geschützter Kontext. Tabellenansicht, Bearbeiten, Verlauf und Graph lesen das World Model direkt.

## Einrichtung

1. Setze `MEMORY_PROVIDER=postgres`, `WORLD_MODEL_MODE=canonical` und die getrennten Datenbankrollen wie im README. Hinterlege in `.env.local` zwei unabhängige, zufällige Schlüssel für `HINDSIGHT_API_KEY` und `GRAPHITI_MODEL_HUB_TOKEN`. Die zweite Variable authentifiziert den bestehenden OpenAI-kompatiblen Model-Hub-Endpunkt. Aktiviere für die Extraktion ein Modell für strukturierte Ausgaben im Profil `p1-graphiti`. Das Graphiti-Backend (Dienst, Neo4j, Projektor) ist entfernt; Profil, Adapter-Route und Token-Variable tragen den Namen weiter.
2. Für den nativen Stack gilt `HINDSIGHT_URL=http://127.0.0.1:58888`. Wenn das Gateway einen anderen Port nutzt, passe `HINDSIGHT_MODEL_HUB_URL` entsprechend an. Der Standard lautet `http://host.docker.internal:3000/api/internal/model-hub/graphiti/v1`.
3. Starte die lokale Datenbank und führe nach der üblichen Sicherung `pnpm run world-model:migrate` aus. Starte den Dienst mit `docker compose -p betaclaw-hindsight --env-file .env.local -f docker-compose.hindsight.yml up -d` und das Gateway samt Scheduler mit `pnpm run dev`. Prüfe `http://127.0.0.1:58888/health`. Im vollständigen Compose-Stack startet der Dienst über die Gateway-Abhängigkeit und bleibt ohne veröffentlichten Port.
4. Überprüfe den Scheduler und das Modell mit einem synthetischen Test. Ein erfolgreicher Healthcheck allein prüft keine Extraktion. Sichere das Volume `hindsight-data` gemeinsam mit der kanonischen Datenbank. Die Fingerabdrücke in PostgreSQL setzen den zugehörigen Bankbestand voraus.

## Lokale NVIDIA-Inferenz im nativen Entwicklungsstack

Der Compose-Dienst `memory-gpu` lädt die dichten CLS-Embeddings von
`BAAI/bge-m3` in FP16 (1024 Dimensionen, maximal 8192 Tokens) und
`hindsight-ai/hs-rerank-1` in FP32 auf CUDA. Beide Modelle werden vor
der Bereitschaftsprüfung ausgeführt. Es gibt keinen CPU- oder Cloud-Ersatz.
Der Hindsight-Container nutzt die beiden lokalen Schnittstellen über das
Compose-Netz. Die LLM-Konfiguration für Extraktion und Konsolidierung bleibt separat.

- Die Hugging-Face-Dateien von BGE-M3 aus Revision
  `5617a9f61b028005a4858fdac845db406aefb181` liegen unter `.local/bge-m3`
  (PyTorch-Gewichte, Tokenizer und Konfiguration). SHA-256 der Datei
  `pytorch_model.bin` ist `b5e0ce3470abf5ef3831aa1bd5553b486803e83251590ab7ff35a117cf6aad38`.
  Den vollständigen Reranker-Snapshot aus dem Cache von Hindsight 1.3.2
  mit aufgelösten Symlinks unter `.local/hs-rerank-1` ablegen.
- In `.env.local` die Werte `COMPOSE_PROFILES=memory-gpu`,
  `HINDSIGHT_INFERENCE_ENV=./docker/memory-gpu/hindsight.env` und
  `LMSTUDIO_BASE_URL=http://127.0.0.1:1234/v1` setzen. Port 1234 ist damit
  für diesen Dienst belegt. `HINDSIGHT_MODEL_HUB_URL` muss den Gateway-Port
  aus Schritt 2 verwenden. Diese Konfiguration betrifft den separaten
  Entwicklungsstack. Der Produktions-Stack übernimmt das Inferenzprofil nicht.
- Bei vorhandenem Datenbestand zuerst sichern, nur `memory-gpu` starten
  und im laufenden Hindsight mit den neuen Variablen aus `hindsight.env`
  und der internen PostgreSQL-Verbindung `hindsight-admin reembed --schema public`
  ausführen. Erst nach dem Spaltentausch den Dienst über Schritt 3 neu starten,
  die Modellkennung und Dimension prüfen und mit denselben Variablen
  `hindsight-admin reembed --schema public --finish` ausführen. Bei einem
  Rückwechsel ist ebenfalls eine Migration nötig.
- Im Model Hub als einzigen Eintrag in `p1-embeddings` den schlüssellosen
  LM-Studio-kompatiblen Anbieter mit `BAAI/bge-m3` wählen. Die API unter
  `http://127.0.0.1:1234/info` zeigt GPU, Datentyp und PyTorch-Speicher in Bytes.

Der isolierte Benchmark mit verbatim und Mock-LLM ergab bei 0,001
90/100 auf Platz 1, 100/100 unter den ersten fünf und 1/10 korrekt
abgewiesene Negativfragen. Bei 0,15 waren es 72/100, 72/100 und 10/10.
Das 95. Perzentil lag bei 135 ms. Die Schwellen bleiben unverändert.

### Faktenextraktion und Konsolidierung über DeepSeek

Im nativen Stack verwendet das Model-Hub-Profil `p1-graphiti` ausschließlich
`deepseek-v4.1-flash-abliterated` über Refuseless. Die Einstellung
`reasoningEffort=off` wird als `reasoning_effort=none` übertragen.
`graphiti-json` ist der interne Alias. Es gibt keinen zweiten Pipeline-Eintrag.
Bei einem Ausfall des Anbieters können Extraktion und Konsolidierung ausstehen.
Der Hauptchat hat ein eigenes Profil. Ollama wird hier nicht benötigt.

Im kanonischen Modus läuft bereits die erste Auswertung der Chatnachrichten
über `p1-graphiti`. Der Scheduler und die Auswertung vor dem Chat-Abruf
fordern ein JSON-Objekt mit Temperatur 0 und höchstens 8192 Ausgabetokens
an. Erst die abgeleiteten Einträge gehen zur Indexierung an Hindsight.

Bei einem Personawechsel über `/persona` beginnt für den externen Kanal ein
neuer Chat. Der alte Chat behält seine Persona und alle bisherigen Nachrichten.
Das gilt auch für `/persona off`. Im WebChat wird die Persona beim Start
eines neuen Chats gewählt. Mehrdeutige Namenspräfixe lösen keinen Wechsel aus.
Der Speicher lehnt eine andere Persona ab, sobald Nachrichten oder gespeicherter
Kontext vorliegen. Vor dem Abruf von Wissen und vor der Verarbeitung des
Verlaufs prüft das Gateway Benutzer und Persona am gespeicherten Chat.

Jeder Fakt enthält im Modell-JSON einen Text und ein Feld `subject`.
Die Zuordnung erfolgt über den eindeutigen Namen oder Alias in `entities`.
Die Projektion gleicht Personen je Benutzer, Persona und Arbeitsbereich
mit dem bisherigen Graphen ab. Die Anreden „Herr“ und „Frau“ werden
bei eindeutigem Bezug als Alias erhalten. Eine abweichende Sprecherrolle
bei einer solchen Namensvariante ändert die gespeicherte Rolle nicht.
Die Graph-API zählt die gespeicherten Aliase.
Pro Aussage gibt es ein Hauptsubjekt. Die kanonische Extraktion benennt die Beteiligten ausdrücklich.
Ein zweiter Aufruf desselben Modellprofils prüft die Kandidaten anhand der
Originalnachrichten. Er liefert je freigegebenem Fakt Subjekt, Nachrichtennummer
und ein wörtliches Zitat. Der Server prüft Nachricht, Zitat, Sprecher und
Personenbezug und speichert den Beleg in `rawExtraction.factEvidence`.
Eine Anrede allein belegt keine Teilnahme. Bei unklarer Zuordnung kann ein
Fakt entfallen. Eine leere Faktenliste wird nicht mit Chatzeilen aufgefüllt.
Die lokale Prüfung berücksichtigt auch abgeschnittene Fragen, Verneinungen,
Zahlen und Hinweise auf Schätzungen. Bei weiteren Nachrichten vergleicht
die App bis zu 80 aktive, für den Abruf zugelassene Fakten aus demselben
Chat im selben Benutzer-, Persona- und Arbeitsbereich. Bis zu zwölf
inhaltlich verwandte Aussagen gehen zusätzlich an das Prüfmodell.
Diese dienen nur der Erkennung von Wiederholungen und sind keine Quellen
für neue Aussagen. Exakte Wiederholungen je Subjekt filtert die App lokal.
Ein fehlgeschlagener Prüfaufruf lässt das Fenster für den nächsten Durchlauf offen.
Wird dasselbe Fenster gleichzeitig ausgewertet, zählt in PostgreSQL die
erste vollständig gespeicherte Projektion.
Für Wiederholungen speichert die App die Zuordnung als `factSubjects` neben
den bereinigten Texten. Alte reine Textlisten ohne Zuordnung
erhalten das Konzept „Gesprächskontext“. Die Persona-ID dient nur zur
Abgrenzung des Speichers und ist kein Personenname.

Eine leere oder nicht als JSON-Objekt lesbare Antwort lässt den
Verarbeitungsstand unverändert. Der nächste automatische Durchlauf
versucht das Fenster erneut. Das Chatprofil `p1` dient dabei nicht als Ersatz.

Der Scheduler prüft beim Start und dann alle `KNOWLEDGE_INGEST_INTERVAL_MS`
Millisekunden. `KNOWLEDGE_MIN_MESSAGES_PER_BATCH` zählt neue Nachrichten
beider Seiten. Für die Diagnose den letzten Nachrichtenstand in SQLite mit
`knowledge_ingestion_checkpoints.last_seq` und dem PostgreSQL-Pendant
`world_model_ingestion_checkpoints.last_seq` vergleichen. Im nativen
Entwicklungsstack liegen Nachrichten und Knowledge-Daten zusammen in
`.local/rust-dev/messages.db`. Ein Testlauf mit den alten Pfaden aus
`.env.local` kann fälschlich einen leeren Rückstand melden. Den Stand
des Hindsight-Index separat über den Dokumentabgleich unten prüfen.

Der Anbieter erhält die zur Extraktion und Konsolidierung übermittelten
Inhalte einschließlich privater Texte. Embeddings und Reranking bleiben lokal.
Das GPU-Profil in `docker/memory-gpu/hindsight.env` aktiviert das strenge
JSON-Schema für die Extraktion und begrenzt die Parallelität auf einen Aufruf.
Für die Indexierung in Hindsight nutzt `retain` eine Temperatur von 0,3,
damit Wiederholungen nach abgebrochenen Antworten variieren können.
Die erste Auswertung der Chatnachrichten bleibt bei Temperatur 0.
Die Konsolidierung verarbeitet zwei Fakten je Aufruf.

Beim direkten Vergleich über `/api/model-hub/gateway` mit identischem
Schema im Prompt, JSON-Modus und Temperatur 0 erfüllten beide Einstellungen
die Prüfkriterien bei 14 synthetischen deutschen Texten und sechs Kontrollfragen.
Zehn Texte behandelten intime Situationen Erwachsener. Der Median der
Extraktionsdauer lag bei 2,34 s ohne Thinking und 2,96 s mit Low.
Für alle 20 Anfragen meldete der Anbieter 1490 bzw. 2779 Ausgabetokens.
Die Stichprobe misst keine allgemeine Modellqualität.

## Datenfluss und Datenschutz

Migration 021 registriert neue Memory-Einträge, Fakten, Beziehungen, Termine, Aufgaben und offene Fragen. Die Registrierung erfolgt im selben Schreibvorgang. Rohchats, alte Vektoren, SQLite-Daten und private Master-Einträge sind vom Import ausgenommen. Der Scheduler ermittelt Benutzer, Persona und Workspace aus Konversationen und den expliziten `WORLD_MODEL_DISPATCH_SCOPES` (Format `user:persona:workspace`, mehrere durch Kommas getrennt). Für eine Bank ohne Konversation muss der Scope explizit enthalten bleiben, auch für ausstehende Löschungen.

Hindsight speichert die Inhalte lokal und verwendet den konfigurierten Model Hub für die Extraktion. Ein Cloud-Modell in diesem Profil erhält dabei Inhalte. Bei lokaler Extraktion kann der Hauptchat weiterhin ausgewählte Belege an seinen eigenen Anbieter senden. Embedding und Reranking übernimmt der Hindsight-Dienst. Seine internen extrahierten Fakten dienen der Suche. In den Modellkontext gelangen nur erneut geprüfte, aktive Originalbelege aus PostgreSQL. Die Bank-ID ist der SHA-256-Hash des eindeutigen Scope-Tupels mit Präfix `bc-`. Die Datenbankzugriffe setzen zusätzlich den RLS-Kontext.

Die Verarbeitung erfolgt asynchron. Ein Auftrag wird für drei Minuten reserviert. Bis zu drei Bereiche laufen parallel, mit höchstens sechs Belegen je Auftrag. Fehler werden einzeln mit wachsender Pause (30 Sekunden bis eine Stunde) wiederholt. Der Scheduler prüft Dokument-ID, Bank, Revision und eine positive Anzahl an Speichereinheiten, bevor er den Auftrag quittiert. Beim Korrigieren wird dieselbe Dokument-ID aktualisiert. Ein gelöschter oder abgelaufener Beleg fehlt sofort in der zugelassenen Ergebnismenge. Das Entfernen aus Hindsight folgt beim nächsten erfolgreichen Durchlauf. Historie und Backups unterliegen eigenen Aufbewahrungsregeln. Der Scheduler spielt keine alten Graphiti-Fehler erneut ab.

## Synchronisierung und Messung

Migration 023 muss vor dem neuen Scheduler laufen. Die Funktion `wm_hindsight_claim` nutzt die Rechte des Aufrufers und den bestehenden RLS-Kontext. Nur während dieses Aufrufs bevorzugt PostgreSQL Hash- und Merge-Joins. Der Scheduler benötigt eine zusätzliche direkte PostgreSQL-Verbindung für `LISTEN wm_hindsight_changed`. Ein Transaktionspool ohne Sitzungsbindung eignet sich dafür nicht.

Neue Registrierungen, Änderungen und Löschungen an den Quellen sowie Anheften und Archivieren lösen nach dem Commit eine Nachricht ohne Nutzdaten aus. Sie weckt den Scheduler für die bekannten Bereiche. Mehrere Signale können zusammenfallen. Solange Arbeit anfällt, folgt der nächste Durchlauf nach 150 ms. Im Leerlauf steigen die Abstände über 5, 10 und 20 auf 30 Sekunden. Das erfasst auch Zeitabläufe und verpasste Nachrichten. Bei erkanntem Verbindungsverlust prüft der Scheduler alle 5 Sekunden und versucht alle 30 Sekunden, die Verbindung wiederherzustellen.

Migration 024 speichert die Prüfentscheidung je Beleg in `world_model_hindsight` (`decision`, `assessed` und die Rangmerkmale). `wm_hindsight_claim` ruft vor jeder Reservierung `wm_hindsight_assess` auf und aktualisiert nur geänderte Zeilen. `world_model_hindsight_current` liest die gespeicherte Entscheidung, statt die Prüfung bei jeder Anfrage neu zu berechnen. Ein Beleg gilt nur als freigegeben, wenn `assessed` noch dem aktuellen Inhalt und Zeitpunkt entspricht. Eine Änderung zwischen zwei Durchläufen sperrt ihn deshalb sofort, bis die nächste Prüfung läuft.

Gateway und Scheduler halten je einen gemeinsamen HTTP-Client für Hindsight. Nach jeder gespeicherten Chat-Nachricht weckt das Gateway seine Knowledge-Ingestion. Sie läuft nach 20 Sekunden Ruhe einmal, statt auf den nächsten regulären Takt zu warten. Weitere Nachrichten innerhalb dieser Zeit lösen keinen zusätzlichen Lauf aus.

Beide Compose-Konfigurationen laden `pg_stat_statements` beim PostgreSQL-Start und aktivieren `log_lock_waits`. Nach einem Backup den Datenbankdienst mit der neuen Konfiguration neu erstellen und erst dann migrieren. Migration 023 aktiviert die vorgeladene Erweiterung als Superuser. Bei externer Administration oder späterer Aktivierung führt der Datenbankadministrator einmal `CREATE EXTENSION IF NOT EXISTS pg_stat_statements` in der Zieldatenbank aus. Wartezeiten über `deadlock_timeout` erscheinen im PostgreSQL-Log. Zugriff auf Logs und Abfragetexte auf Administratoren beschränken.

Diese Abfrage liefert kumulierte Werte seit dem Statistikstart oder letzten Reset. Für die Abfragerate die Differenz von `calls` zwischen zwei Messzeitpunkten verwenden.

```sql
SELECT calls, mean_exec_time, max_exec_time, total_exec_time
FROM pg_stat_statements
WHERE dbid = (SELECT oid FROM pg_database WHERE datname=current_database())
  AND query ILIKE 'SELECT * FROM wm_hindsight_claim%';
```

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
- Die Extraktion vergibt für einwertige Merkmale einen Schlüssel aus einer festen Liste (`world_model/vocabulary.rs`: Wohnort, Arbeitgeber, Beruf, Geburtsdatum, Geburtsort, Familienstand, Zeitzone, Muttersprache, E-Mail, Telefon). Der Schlüssel wird zum Prädikat der Aussage. Eine neue Aussage mit demselben Schlüssel und Subjekt löst die vorige schon beim Schreiben ab. Fakten ohne erkanntes Subjekt (`Gesprächskontext`) erhalten keinen Schlüssel, weil sie viele Personen betreffen.
- `core_memory_store` nimmt optional `factKey` an. Die Route übernimmt nur Schlüssel derselben Liste und verwirft andere.
- Für Einträge aus Memory selbst gilt: Eindeutige Merkmale, etwa Wohnort, gegensätzliche Aussagen und identische Vorlieben und Abneigungen werden regelbasiert geprüft. Ein expliziter `factKey` bezeichnet einen einwertigen Sachverhalt. Eine neuere Angabe zum selben Merkmal löst die ältere ab (`superseded`, in der Oberfläche „Abgelöst“). Nur gleichzeitige, widersprüchliche Belege bleiben als Widerspruch gesperrt, bis die falsche Angabe archiviert ist. Frei formulierte Widersprüche und Geheimnisse sind mit diesen Regeln nicht lückenlos erkennbar.
- Unbestätigte, nicht angeheftete Fakten und Ereignisse mit Wichtigkeit 1 oder 2 werden nach 180 Tagen ohne Änderung, Nutzung oder Reaktivierung inaktiv. Eine Reaktivierung startet die Frist neu.
- Der Abruf gewichtet Relevanz, Begriffsüberschneidung, Absicht, Aktualität, Wichtigkeit, Nutzung, Bestätigung und Beleganzahl. Kurze, mittlere und umfassende Abfragen erhalten höchstens 5, 9 oder 20 Treffer innerhalb von 3000, 6000 oder 12000 Bytes. Kleinere angeforderte Limits gelten weiterhin.
- Danach ergänzt der normale Abruf bis zu drei aktuelle Beziehungen der Entitäten, die zu den gewählten Fakten gehören. Gibt es weniger als drei, füllen Beziehungen der Nachbarn bis zur zweiten Stufe auf. Auch diese Beziehungen müssen freigegeben und indexiert sein. Sie tragen `"via":"graph"` und passen in das restliche Byte-Budget. Strikte Belegantworten übernehmen keine Nachbarn, weil diese nicht gegen die Frage geprüft sind.

Für den isolierten HTTP-Test in PowerShell unter `rust/` verwende in einem separaten Prozess `MEMORY_PROVIDER=postgres`, `WORLD_MODEL_ENABLED=true`, `WORLD_MODEL_MODE=canonical` und `WORLD_MODEL_APP_DATABASE_URL=postgresql://world_model_app@127.0.0.1:55394/postgres`. Starte `cargo test -p betaclaw-gateway --lib canonical_memory_policy_http -- --ignored`.

## Prüfung und Fehleranalyse

### Abfragequalität

`pwsh -File scripts/verify/hindsight-benchmark.ps1 -Seed` legt zehn erfundene Dokumente in der isolierten Testinstanz auf Port 58889 an. Dazu kommen standardmäßig 300 erfundene Ablenkungen (`-Distractors`, 0 bis 2000) mit ähnlichen Formulierungen und anderen Namen. Jede Menge erhält eine eigene Bank (`bc-synthetic-benchmark-v2-d300`). `-Distractors 0` nutzt die Bank `bc-synthetic-benchmark-v1` der Messung unten. Ohne `-Seed` läuft nur die Messung. Die 100 Fragen bestehen aus 50 deutschen Formulierungen mit je zwei Einleitungen. Weitere zehn Fragen haben keinen passenden Beleg. Das Skript berechnet aus den zurückgegebenen Reranker-Scores die Auswirkung unterschiedlicher Schwellen.

Die Tabelle zeigt die Messung ohne Ablenkungen.

| Messung am 15.12.2026   | Platz 1 | Unter den ersten fünf | Korrekt ohne Treffer |
| ----------------------- | ------: | --------------------: | -------------------: |
| Regulär, Schwelle 0,001 |  90/100 |               100/100 |                 1/10 |
| Vergleich, Schwelle 0,1 |  79/100 |                80/100 |                 9/10 |
| Strikt, Schwelle 0,15   |  73/100 |                73/100 |                10/10 |

Das 95. Perzentil der ungefilterten Abfrage lag bei 333 ms. Gemessen wurde die lokale Hindsight-API im Modus `verbatim` ohne Modellantwort und ohne PostgreSQL-Nachprüfung oder Neugewichtung im Gateway. Die frühere Extraktion erreichte regulär 95/100 auf Platz 1, strikt bei 0,1 dagegen nur 68/100.

Messung am 19.12.2026 mit 300 Ablenkungen (Bank `bc-synthetic-benchmark-v2-d300`, Wegwerf-Instanz auf Port 58889 mit dem eingebauten Mock-LLM von Hindsight, `HINDSIGHT_API_LLM_PROVIDER=mock`, keine externen Aufrufe): Die rohe Hindsight-Reihenfolge trifft bei 0,001 55/100 auf Platz 1 und 63/100 unter den ersten fünf und weist 0/10 Negativfragen ab. 56 der 100 Fragen sind mit Ablenkungen mehrdeutig, etwa „Wer forscht in Kiel?“. Zählt eine Ablenkung derselben Vorlage bei einer solchen Frage als gültige Antwort, erreicht das Gateway-Ranking 89/100 auf Platz 1 und 93/100 unter den ersten fünf. Daraus folgt die Regel `WEAK_SCORE` in `hindsight/ranking.rs`: Ein Treffer unter 0,05 braucht ein gemeinsames Wort mit der Frage. Gemessen ergibt das 87/100 und 89/100 bei 5/10 abgewiesenen Negativfragen statt 0/10. Bei 0,3 wären es 81/100 und 10/10. Die Auswertung bildet die Gewichtung des Gateways ohne PostgreSQL-Merkmale nach. Diese kleine Stichprobe dient zur Wahl der Schwellen. Sie belegt keine allgemeine Antwortqualität. Im regulären Modus muss das Sprachmodell irrelevante Belege verwerfen. Nach einem Modellwechsel sind die Schwellen neu zu prüfen.

### Betriebsprüfung

- `POST /api/memory` mit `{"fcName":"core_memory_recall","args":{"personaId":"demo","query":"Wo sitzt Kranzblume?","includeEvidence":true}}` liefert eine geordnete Liste aus `source` und `content`. Ohne `includeEvidence` bleibt die Antwort ein Text.
- `GET /api/knowledge/graph?personaId=demo&workspaceId=projekt` liefert den aktuellen Graph mit Gültigkeitsbeginn und optionaler Beobachtungs-ID. Mit `asOf=2026-01-01T12:00:00Z` gelten Kenntniszeit und Gültigkeit zum gewählten Zeitpunkt. Zurückgezogene Aussagen bleiben ausgeblendet. Entitätsnamen sind nicht historisiert und entsprechen der heutigen Benennung.
- Prüfe innerhalb einer Transaktion nach `world_model_set_scope` die Anzahl ausstehender Dokumente mit `SELECT count(*) FROM world_model_hindsight_current WHERE revision IS DISTINCT FROM fingerprint`. Bei anhaltenden Differenzen kontrolliere die Scope-Liste, die Rollen, die Schlüssel und die Modellfreigabe. Rohdaten und Schlüssel gehören nicht in Logs.
- Die isolierten Rust-Tests verwenden ausschließlich Wegwerf-Dienste auf Loopback. PostgreSQL auf 55394 benötigt die Migrationen und anmeldbare Testrollen. Hindsight auf 58889 verwendet den Testschlüssel `synthetic-test-only`. Führe in `rust/` den Befehl `cargo test -p betaclaw-gateway --lib hindsight -- --include-ignored` aus. Der Test sendet erfundene Daten an das konfigurierte Modell.
- Referenzen sind das [versionierte API-Schema](https://github.com/vectorize-io/hindsight/blob/v1.3.2/hindsight-docs/static/openapi.json) und die [Authentifizierung](https://hindsight.ai/oss/developer/extensions).
