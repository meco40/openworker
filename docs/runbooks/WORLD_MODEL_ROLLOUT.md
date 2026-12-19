# World Model Rollout

> Stand: 2026-08-20 · Repo: `e:\web\clawtest`

## Zweck

PostgreSQL/pgvector ist die kanonische Weltmodell- und Memory-Schicht.
`world_model_memory_items` und seine Historie sind das Anwendungssystem of
Record. SQLite-Knowledge und der Hindsight-Index bleiben wiederaufbaubare
Projektionen.

## Bestandteile

| Datei                                                                            | Inhalt                                                                                                                                                                              |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/server/world-model/config.ts`                                               | Env-Konfiguration, `WORLD_MODEL_ENABLED` (default off)                                                                                                                              |
| `src/server/world-model/db.ts`                                                   | Lazy-`pg.Pool`-Singleton, Advisory-Lock-Migrations-Runner und Transaktions-Helper                                                                                                   |
| `rust/crates/betaclaw-world-model/migrations/001_world_model.sql`                | Basisschema (Observations, Assertions bitemporal+Modalitaet, Events/Transitions, Tasks/Transitions, Entities/Relations, Open Loops, Standing Intents, Outbox, Embeddings, Volltext) |
| `rust/crates/betaclaw-world-model/migrations/016_canonical_memory.sql`           | Kanonische Memory-Items, Historie, RLS, Idempotenz, Soft Delete und aggregierter Count                                                                                              |
| `rust/crates/betaclaw-world-model/migrations/017_canonical_memory_integrity.sql` | Lifecycle-Constraint und Source-Observation-Index                                                                                                                                   |
| `rust/crates/betaclaw-world-model/migrations/018_canonical_memory_lifecycle.sql` | Normalisiert den Legacy-Status `active`, synchronisiert Soft-Delete-Status und ergänzt den Active-Recall-Index                                                                      |
| `rust/crates/betaclaw-world-model/migrations/002..004*.sql`                      | Shadow-Ledger, scoped Outbox-/Idempotenz-Nachruestung und workspace-scoped Assertions                                                                                               |
| `src/server/world-model/repositories/*`                                          | Repositories pro Aggregat (roh-SQL, Transaktion via Client)                                                                                                                         |
| `src/server/world-model/services/eventService.ts`                                | Plan-/Aenderungs-Referenzfall (Kino/Essen)                                                                                                                                          |
| `src/server/world-model/services/prospectiveEngine.ts`                           | Open-Loop-Follow-ups, Standing-Intent-Matching, Heartbeat                                                                                                                           |
| `src/server/world-model/outboxDispatcher.ts`                                     | Transactional-Outbox-Dispatch                                                                                                                                                       |
| `src/server/world-model/productionGuard.ts`                                      | Prod-Guard (Canonical URL erforderlich, E2E in Prod verboten)                                                                                                                       |
| `docker-compose.postgres.yml`                                                    | Kanonische `pgvector/pgvector:pg17`, Port 5434 (nur 127.0.0.1), DB `clawtest`                                                                                                       |
| `.env.local.example`                                                             | `WORLD_MODEL_*`-Block                                                                                                                                                               |

## Betriebsbefehle

Die Befehle `pnpm run world-model:*` laufen als Unterbefehle von `betaclaw-scheduler` (`migrate`, `provision-roles`, `verify-rls`, `reconcile`, `backfill`) über `scripts/rust-scheduler-ops.mjs`, das `.env.local` lädt. `provision-roles` führt keine Migrationen aus; `migrate --provision-roles` tut das. Ein unbekannter Unterbefehl endet mit Status 2, ohne den Scheduler zu starten.

## Aktivierung (lokal)

```powershell
docker compose -f docker-compose.postgres.yml up -d
# .env.local:
#   MEMORY_PROVIDER=postgres
#   WORLD_MODEL_ENABLED=true
#   WORLD_MODEL_MODE=canonical
#   CANONICAL_DATABASE_URL=postgresql://clawtest:clawtest@127.0.0.1:5434/clawtest
corepack pnpm run dev   # startet den Rust-Scheduler im Stack mit
```

Der Scheduler ruft `startOutboxDispatcher()` auf, fuehrt Migrationen aus und
pollt die Outbox. Bei `WORLD_MODEL_ENABLED=false` startet der Dispatcher nicht.
Outbox-Events werden mit `FOR UPDATE SKIP LOCKED` geclaimt, geleast und mit
Backoff erneut versucht; Handler müssen deshalb idempotent sein.

## Unit-Tests (ohne DB)

```powershell
corepack pnpm exec vitest run tests/unit/world-model
```

## Abgrenzung

- Durable Workflows (pg-boss/Hatchet/Temporal) sind nicht erforderlich für die
  kanonische Memory-/World-Model-Funktion und bleiben separat.
- Das Graphiti-Backend (REST/Neo4j, Shadow-Ledger, Recall-Lane, Evaluator) ist
  entfernt. Die Tabelle `world_model_graphiti_shadow` bleibt aus den Migrationen
  bestehen und wird beim Löschen eines Scopes weiter geleert.

## Phase 2+3 (2026-08-19): Schreibpfade + Retrieval

- Der Live-Inbound- und -Outboundpfad ruft nach dem SQLite-Commit
  `bridgeStoredChatMessage()` auf. Die persistierte Nachrichten-ID wird als
  stabile `sourceId` verwendet; Backfill und `world-model:rekey-chat-sources`
  nutzen dieselbe Identität. Der Legacy-Knowledge-Window-Pfad bleibt als
  kompatibler, fail-soft Backfill-/Batchpfad bestehen.
- `WORLD_MODEL_DISPATCH_SCOPES` kann zusätzliche scheduler-only Scopes
  enthalten. Für Chat-Scopes entdeckt der Dispatcher die Scopes aus SQLite und
  führt jeden Outbox-Batch unter dem passenden RLS-Kontext aus.
- Phase 3: `retrieveContext()` (world-model/retrieval/) priorisierte strukturierte
  Zustandsabfragen vor Volltext und pgvector. Seit 2026-12-19 ist die Lane entfernt;
  der kanonische Abruf läuft ausschließlich über Hindsight (`docs/HINDSIGHT.md`).

## Projektionen

- Der kanonische Modus sperrt faktische Memory-Writes außerhalb des World Model.
  `WORLD_MODEL_MEM0_PREFERENCES_ONLY` ist entfernt; ein gesetzter Wert stoppt den Start.

## Phase 7-9 (2026-08-18): Proaktive Sekretärin

Die proaktive Zustellung ist über Outbox-Events und Services umgesetzt und im
Scheduler verdrahtet. `WORLD_MODEL_MODE` kennt nur noch `off` (Tests mit SQLite)
und `canonical` (Betrieb). `shadow`, `required` und die Legacy-Booleans
`WORLD_MODEL_INGESTION_BRIDGE`, `WORLD_MODEL_E2E` und
`WORLD_MODEL_MEM0_PREFERENCES_ONLY` lehnt der Start mit einer Meldung ab.

### Neue Bestandteile

| Datei                                                                                             | Inhalt                                                                                        |
| ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `src/server/world-model/mode.ts`                                                                  | Rollout-Modi (heute `world_model/mode.rs`: nur `off` und `canonical`)                         |
| `src/server/world-model/services/followUpPolicy.ts`                                               | Reine Zustell-Policy für Open Loops (Status, Attempts, Ruhezeiten, Budget, Kanal, Aktivitaet) |
| `src/server/world-model/services/openLoopService.ts`                                              | `deliverDueOpenLoops`, atomare Outbox-Enqueue, `resolveOpenLoopAsAnswered`                    |
| `src/server/world-model/services/standingIntentCompiler.ts`                                       | NL -> validierter Standing Intent (Template `Wenn X antwortet`)                               |
| `src/server/world-model/services/standingIntentDispatcher.ts`                                     | Match -> idempotente Folgeaktion (`proactive.intent.fired`)                                   |
| `src/server/world-model/runtime/heartbeatRuntime.ts`                                              | Reconciliation-Herzschlag (overdue Open Loops)                                                |
| `src/server/world-model/runtime/prospectiveRuntime.ts`                                            | Scheduler-Takt: Zustellung + Heartbeat                                                        |
| `src/server/world-model/services/notificationPolicy.ts`                                           | Kanalübergreifende Benachrichtigungspolitik (Ruhezeiten, Budget, Kanalpraeferenz)             |
| `src/server/world-model/services/responseCorrelationService.ts`                                   | Antwort -> Kandidat (Kanal/Konversation/Zeitfenster)                                          |
| `rust/crates/betaclaw-world-model/src/world_model/projector/project_window.rs` (`resolve_entity`) | Rückfrage bei mehrdeutigem Namen statt stiller Zuordnung                                      |

### Verhalten

- Der Scheduler nimmt `WORLD_MODEL_PROSPECTIVE_INTERVAL_MS` (Default 60000) als
  Takt für `runProspectiveRuntimeOnce()` auf. Der Takt ist `unref()`-ed und
  wird beim Shutdown gestoppt.
- `outboxDispatcher` registriert den `proactive.intent.fired`-Handler, damit
  gefeuerte Standing-Intents als Aktion bestätigt werden.
- Env-Variablen `WORLD_MODEL_MODE`, `WORLD_MODEL_PROSPECTIVE_INTERVAL_MS` und
  `WORLD_MODEL_USER_ACTIVE_WINDOW_MS` sind in `.env.local.example` dokumentiert.

### Absicherung

- `Scheduler-Neustart`: Open-Loop-Zustellung läuft über Lease (`SKIP LOCKED`) +
  Outbox; `asked` wird erst nach bestaetigter Zustellung gesetzt. Kein
  Doppelversand bei erneutem Tick.
- `Standing Intent`: `matchStandingIntents` stösst beim Match eine idempotente
  Folgeaktion über die Outbox an; `fire_count` wird in derselben Transaktion
  erhöht. Replay derselben Observation feuert nicht doppelt.
- `Mehrdeutigkeit`: `correlateUserResponse` verlangt ein deterministisches
  Kanal-/Konversations-Signal; bei mehreren Kandidaten erzeugt
  `buildClarificationPrompt` eine Rueckfrage.

### Env-Schnellstart

```powershell
# .env.local
WORLD_MODEL_ENABLED=true
WORLD_MODEL_MODE=canonical
WORLD_MODEL_PROSPECTIVE_INTERVAL_MS=60000
```

## Rebuild-, Reconcile- und Betriebsnachweise

```powershell
pnpm run world-model:reconcile -- --scope all --output docs/audits/world-model/reconcile-current-all-final.json
```

Der Reconcile-Lauf verwendet einen Source-Snapshot. Der Hindsight-Sync-Worker
läuft im Scheduler pro entdecktem Runtime-Scope und indexiert nur bewertete,
freigegebene Belege. `rebuild-projections` ist mit dem Embedding-Worker
entfernt; es gibt keine Embedding-Projektion mehr. Export/Restore des kanonischen Scopes ist lokal
manifest-gehasht; externe Provider müssen ihren eigenen Lösch-/Restore-
Nachweis liefern.
