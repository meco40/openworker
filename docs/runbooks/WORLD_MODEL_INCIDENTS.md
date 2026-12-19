# World Model Incident Runbook

_Ziel:_ Operative Anleitung für den Umgang mit World-Model-Ausfällen, Degradations­zuständen und Recovery-Szenarien.

## Überblick

Die Befehle `pnpm run world-model:*` (Migration, Rollen, RLS-Prüfung, Reconcile, Rebuild, Backfill) laufen als Unterbefehle des Rust-Schedulers `betaclaw-scheduler` über `scripts/rust-scheduler-ops.mjs`. Dieses Skript lädt `.env.local`. Flags, Umgebungsvariablen und Ausgaben sind unverändert. Die TypeScript-Skripte gibt es nicht mehr.

Dieses Runbook ergänzt das [World-Model-Rollout-Runbook](./WORLD_MODEL_ROLLOUT.md) um dokumentierte Incident-Antworten. Failed Drills sind im [Failure-Drill-Skript](../../rust/crates/betaclaw-gateway/src/world_model_ops/drill.rs) automatisiert.

## Incident-Klassifikation

| Severity | Beschreibung                                                           | Reaktion                               |
| -------- | ---------------------------------------------------------------------- | -------------------------------------- |
| P1       | World Model nicht erreichbar; `canonical` blockiert Ingestion          | Sofortige Diagnose, kein Ausweichmodus |
| P2       | Outbox wächst; Delivery-Receipts fehlen; Hindsight-Sync im Dauerfehler | Innerhalb 1h                           |
| P3       | Einzelne fehlgeschlagene Follow-up-Zustellung; Reconciliation Drift    | Innerhalb 24h                          |

## Runbooks

### 1. PostgreSQL-Ausfall (P1)

**Symptome:**

- Health-Route `/api/health/world-model` meldet `unavailable`/`unhealthy`
- `bridgeChatMessages`-Fehler in Logs (`[world-model:bridge] observation write failed`)
- Im `canonical`-Modus: Ingestion blockiert

**Diagnose:**

```powershell
docker compose -f docker-compose.postgres.yml ps
docker compose -f docker-compose.postgres.yml logs db
```

**Recovery:**

1. Container starten: `docker compose -f docker-compose.postgres.yml up -d`
2. Health prüfen: `curl http://localhost:3000/api/health/world-model`
3. Migrationen validieren: `pnpm run world-model:reconcile -- --dry-run`
4. Nach Wiederherstellung: `pnpm run world-model:reconcile`

Es gibt keinen Ausweichmodus. Solange PostgreSQL fehlt, schlagen Schreib- und
Abrufpfade sichtbar fehl, statt auf einen zweiten Speicher auszuweichen.

### 2. Outbox-Stau (P2)

**Symptome:**

- `pending`-Events in `world_model_outbox_events` wachsen
- Health-Route meldet `outbox.degraded`

**Diagnose:**

```sql
SELECT status, COUNT(*) FROM world_model_outbox_events
GROUP BY status;
SELECT id, event_type, error_message, created_at
FROM world_model_outbox_events
WHERE status = 'failed' ORDER BY created_at DESC LIMIT 20;
```

**Recovery:**

1. Fehlerursache identifizieren (handler-Ausnahmen im Scheduler-Log)
2. Fehler beheben (z.B. Kanal-Credentials)
3. Fehlgeschlagene Events erneut einreihen:
   ```sql
   UPDATE world_model_outbox_events SET status = 'pending' WHERE status = 'failed';
   ```
4. Dispatcher-Watchdog prüft automatisch in 10s

### 3. Scheduler-Neustart (P2)

**Symptome:**

- Kein Follow-up-Versand nach Neustart
- Prospective Runtime nicht aktiv

**Verhalten:**

- Outbox-Events sind idempotent (`idempotency_key`)
- Fällige Open Loops werden beim nächsten Tick neu geclaimt
- `FOR UPDATE SKIP LOCKED` verhindert Doppelversand

**Überprüfung:**

```powershell
pnpm run world-model:drill -- --scenario scheduler-restart
```

### 4. Hindsight-Ausfall (P2)

**Symptome:**

- Der Chat-Abruf meldet einen Fehler statt Kontext
- Die Health-Route meldet im kanonischen Modus `hindsight.unavailable` und `degraded`
- In `world_model_hindsight` bleiben Zeilen mit `revision <> fingerprint` stehen

**Recovery:**

1. Container prüfen:
   ```powershell
   docker compose -p betaclaw-hindsight --env-file .env.local -f docker-compose.hindsight.yml ps
   docker compose -p betaclaw-hindsight --env-file .env.local -f docker-compose.hindsight.yml logs --tail 200
   ```
2. Hindsight starten. Der Sync-Worker im Scheduler holt den Rückstand selbst nach;
   eine neue Änderung weckt ihn über `NOTIFY wm_hindsight_changed`.
3. Details in [`docs/HINDSIGHT.md`](../HINDSIGHT.md).

### 5. Doppelter Webhook (P2)

**Symptome:**

- Wiederholte Observations in der DB

**Verhalten:**

- `UNIQUE (user_id, persona_id, workspace_id, source_type, source_id)` verhindert Duplikate
- Outbox-Events verwenden `idempotency_key`

**Überprüfung:**

```powershell
pnpm run world-model:drill -- --scenario duplicate-webhook
```

## Alerting-Regeln

| Regel                               | Bedingung                                         | Severity |
| ----------------------------------- | ------------------------------------------------- | -------- |
| `wm_outbox_age_seconds > 3600`      | Ältestes pending/failed Outbox-Event älter als 1h | P2       |
| `wm_pending_observations > 100`     | Mehr als 100 unbeantwortete Observations          | P2       |
| `wm_scope_violations > 0`           | Wiederholte Scope-Verletzungen                    | P2       |
| `wm_followup_delivery_failures > 0` | Fehlgeschlagene Follow-up-Zustellung              | P3       |
| `wm_reconciliation_drift > 0`       | Reconcile-Report zeigt Abweichungen               | P3       |

## Backout

Der Betrieb kennt nur `canonical`. Ein Rückfall auf `shadow` oder `required`
existiert nicht mehr; der Start lehnt beide Werte ab. Bei nicht behebbaren
Fehlern:

1. Gateway und Scheduler stoppen
2. Das letzte Backup nach README einspielen
3. Ursache beheben, dann `pnpm run world-model:reconcile` ausführen und neu starten
