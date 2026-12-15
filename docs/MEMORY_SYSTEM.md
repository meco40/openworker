# Memory System

## Metadata

- Purpose: Verbindliche Referenz fuer den Memory-Layer und dessen Betriebsverhalten.
- Scope: Memory-Erfassung, Recall, Feedback-Learning, Versionierung und API-Anbindung.
- Source of Truth: This is the active system documentation for this domain and overrides archived documents on conflicts.
- Last Reviewed: 2026-12-15
- Related Runbooks: N/A

---

## 1. Funktionserläuterung

Das Memory-System trennt Benutzer, Personas und Workspaces. PostgreSQL verwaltet gültige Belege, Versionen und Löschungen. [Hindsight](HINDSIGHT.md) übernimmt den kanonischen Abruf für Chat, strikte Belegsuche und `core_memory_recall`.

### Kernkonzepte

- **Memory Node**: Eintrag mit `type`, `content`, `importance`, `confidence` und Metadaten
- **Memory Type**: `fact`, `preference`, `avoidance`, `lesson`, `personality_trait`, `workflow_pattern`
- **Recall** prüft die Treffer von Hindsight gegen die aktuelle PostgreSQL-Revision und gewichtet sie nach Anfrage, Aktualität und Belegqualität. Bei Ausfall endet der Abruf mit einem Fehler.
- **Pflege** zeigt sechs Gedächtnisarten, Ziele, Konflikte, Dubletten und Synchronisierungsstatus. [Regeln und Fristen](HINDSIGHT.md#prüfung-und-pflege-in-memory) steuern die reversible Archivierung und den Kontext.
- **Feedback Learning**: Positive/negative Rückmeldung verändert Confidence/Importance
- **Versionierung**: Optimistische Updates via `expectedVersion`
- **Workspace-Isolation**: Kanonische Lese-/Schreib-/Delete-Pfade führen `userId`,
  `personaId` und `workspaceId`; PostgreSQL schützt Updates zusätzlich per
  Versions-CAS.
- **Lifecycle-Isolation**: Recall liest in PostgreSQL nur `new`/`confirmed`;
  `stale`, `superseded`, `rejected` und gelöschte Einträge erreichen den
  Prompt nicht.

---

## 2. Architektur

### 2.1 Komponenten

- `rust/crates/betaclaw-memory` verwaltet Einträge und deren Lebenszyklus.
- `rust/crates/betaclaw-gateway/src/routes/memory.rs` implementiert die HTTP-Schnittstelle.
- `rust/crates/betaclaw-gateway/src/hindsight.rs` synchronisiert Dokumente und prüft Belege.

### 2.2 Produktions-Guardrails

Im kanonischen `production`-Betrieb erzwingt der Runtime-Check:

- `MEMORY_PROVIDER=postgres`
- `WORLD_MODEL_MODE=canonical`
- erreichbares kanonisches PostgreSQL mit den World-Model-Runtime-Rollen

Mem0 und SQLite sind nur in eigenständig konfigurierten Legacy-Modi verfügbar.

Im `WORLD_MODEL_MODE=canonical`-Modus verwendet der Chat-Recall SQLite nicht.
SQLite darf nur als wiederaufbaubare Episode-/Ledger-Projektion für bestehende
UI- und Migrationskompatibilität laufen.

---

## 3. Funktionsaufrufe (FC-API)

Die POST-Schnittstelle unterstützt zwei Function-Call-Namen:

- `core_memory_store`
- `core_memory_recall`

Diese Namen sind **Operationsnamen**, nicht Memory-Typen.

---

## 4. API-Referenz

| Methode | Pfad          | Zweck                                                  |
| ------- | ------------- | ------------------------------------------------------ |
| GET     | `/api/memory` | Snapshot, Page oder History laden                      |
| POST    | `/api/memory` | FC-Aufruf (`core_memory_store` / `core_memory_recall`) |
| PUT     | `/api/memory` | Node updaten oder aus History wiederherstellen         |
| PATCH   | `/api/memory` | Bulk-Update/Bulk-Delete                                |
| DELETE  | `/api/memory` | Node löschen oder gesamte Persona löschen              |

### GET Query-Parameter (Auswahl)

- `personaId` (erforderlich)
- `id` + `history=true` für Historie
- `page`, `pageSize`, `query`, `type` für Pagination/Filter
- `workspaceId` zur vollständigen Scope-Isolation

Offset-Pagination ist auf die ersten 10.000 gefilterten Ergebnisse begrenzt.
Die kanonische Multi-Scope-Ansicht lädt pro Scope nur den für die Zielseite
nötigen sortierten Präfix. `preview=true&limit=...` ist der begrenzte Pfad für Shell-
und Dashboard-Zähler. Der alte GET-Aufruf ohne Pagination bleibt kompatibel,
ist aber auf die neuesten 200 Einträge begrenzt und kennzeichnet weitere
Ergebnisse mit `truncated=true`.

Im kanonischen Chat-Recall bleiben die Quellen getrennt: generische Memory-
Vektoren werden ausschließlich über den lifecycle-bewussten Memory-Pfad
formatiert; der World-Model-Vektorpfad liefert nur strukturierte Evidenz.
Identische parallele Query-Embeddings werden während des laufenden Requests
zusammengeführt, aber nicht dauerhaft gecacht.
Auch die internen World-Model-Lanes (Events, Volltext, typisierte Domänen,
Vektor und optional Graphiti) starten parallel und fallen unabhängig aus; eine
nicht erreichbare Projektion verwirft damit keine Treffer der kanonischen
Quellen.

### POST Body (Beispiel)

```json
{
  "fcName": "core_memory_store",
  "args": {
    "personaId": "persona_123",
    "type": "fact",
    "content": "User arbeitet mit Next.js",
    "importance": 4
  }
}
```

---

## 5. Konfiguration

| Variable                   | Beschreibung                                       | Standard   |
| -------------------------- | -------------------------------------------------- | ---------- |
| `MEMORY_PROVIDER`          | Memory-Provider (`postgres`, `mem0` oder `sqlite`) | `postgres` |
| `CANONICAL_DATABASE_URL`   | PostgreSQL/pgvector URL                            | -          |
| `MEM0_BASE_URL`            | Mem0 Base URL                                      | -          |
| `MEM0_API_PATH`            | API Prefix                                         | `/v1`      |
| `MEM0_API_KEY`             | Mem0 API Key                                       | -          |
| `MEM0_TIMEOUT_MS`          | Request Timeout                                    | `5000`     |
| `MEM0_READ_TIMEOUT_MS`     | Timeout fuer Mem0-Read-Operationen                 | `5000`     |
| `MEM0_WRITE_TIMEOUT_MS`    | Timeout fuer Mem0-Schreiboperationen               | `15000`    |
| `MEM0_MAX_RETRIES`         | Retries bei transienten HTTP-Fehlern               | `3`        |
| `MEM0_WRITE_MAX_RETRIES`   | Retries bei Mem0-Write-Timeouts                    | `1`        |
| `MEM0_RETRY_BASE_DELAY_MS` | Exponential Backoff Basis (ms)                     | `500`      |

Der lokale Legacy-Container unterstützt bei `MEM0_ALLOW_ADMIN_ENDPOINTS=true`
den geschützten Audit-Endpunkt `GET /admin/memories?page=...&page_size=...`.
Er ist nur für providerweite Migration/Audit-Inventur vorgesehen; der normale
kanonische Runtime-Pfad nutzt ihn nicht.

---

## 6. Operative Befehle

Die Befehle laufen als Unterbefehle von `betaclaw-scheduler` (`scripts/rust-scheduler-ops.mjs`, Quelle `rust/crates/betaclaw-gateway/src/world_model_ops/`). Namen und Flags sind unverändert.

```bash
npm run memory:reset
npm run memory:cleanup-noise
npm run memory:backfill-channel-scope
npm run memory:migrate-to-postgres -- --scope all --apply
```

---

## 7. Verifikation

```bash
npm run test -- tests/unit/memory
npm run test -- tests/integration/memory
npm run typecheck
npm run lint
```

---

## 8. Siehe auch

- `docs/KNOWLEDGE_BASE_SYSTEM.md`
- `docs/SESSION_MANAGEMENT.md`
- `docs/API_REFERENCE.md`

## Kanonisches Weltmodell

Strukturierte Wahrheit und generische Langzeit-Memory werden im kanonischen
PostgreSQL-Weltmodell geführt (`rust/crates/betaclaw-world-model`).
Die Einrichtung und die getrennte Bestandsübernahme beschreibt [Hindsight](HINDSIGHT.md).
