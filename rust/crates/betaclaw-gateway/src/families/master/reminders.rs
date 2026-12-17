//! Port of `app/api/master/reminders/route.ts` (GET, POST, PATCH, DELETE),
//! `app/api/master/reminders/[id]/route.ts` (GET, PATCH, DELETE) and
//! `app/api/master/reminders/[id]/fire/route.ts` (POST) over
//! `src/server/master/reminders.ts`.
//!
//! Every write syncs the cron scheduler through [`CronBridge`], which writes the
//! automation rules of `src/server/master/cronBridge.ts`. A failed rule write answers
//! `400` with its message, as the TypeScript `catch` does. The collection `PATCH` and
//! `DELETE` read the reminder id from the body, as the source does.

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Extension, Path};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::IntoResponse;
use axum::Json;
use betaclaw_core::master::feature_flags::is_master_system_persona_enabled;
use betaclaw_core::master::http::QueryParams;
use betaclaw_core::master::reminders::{
    FireReminderInput, MasterReminderCreateInput, MasterRemindersService,
    MasterRemindersServiceOptions, ReminderSchedulerBridge,
};
use betaclaw_core::master::repository::reminders_store::ReminderPatch;
use betaclaw_core::master::system_persona::ensure_master_persona;
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};

use super::automation::CronBridge;
use super::support::{
    bad_request, filled_field, json_body, query_of, scope_body, server_error, string_field,
    user_or_401, ApiError, Reply,
};
use super::Services;

const MEMORY_SCHEDULE_MIGRATION_V1: &str = r#"
CREATE TABLE IF NOT EXISTS master_memory_schedule_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS master_memory_schedules (
    user_id TEXT NOT NULL,
    persona_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    memory_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    remind_at TEXT NOT NULL,
    reminder_id TEXT,
    PRIMARY KEY (user_id, persona_id, memory_id, revision)
);

INSERT OR IGNORE INTO master_memory_schedule_migrations(version) VALUES (1);
"#;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ScheduleMemory {
    id: String,
    revision: i64,
    remind_at: String,
    confirmed: bool,
}

enum ScheduleReservation {
    New(String),
    Existing(String),
}

fn schedule_db_error(_: rusqlite::Error) -> ApiError {
    server_error("Die Planung konnte nicht sicher gespeichert werden.")
}

fn schedule_conflict(message: &str) -> ApiError {
    ApiError::new(StatusCode::CONFLICT, message)
}

fn parse_schedule(body: &[u8]) -> Result<ScheduleMemory, ApiError> {
    if body.len() > 8192 {
        return Err(bad_request("Anfrage zu groß."));
    }
    let mut input: ScheduleMemory =
        serde_json::from_slice(body).map_err(|_| bad_request("Ungültige Planung."))?;
    if !input.confirmed
        || input.id.len() != 32
        || !input.id.bytes().all(|byte| byte.is_ascii_hexdigit())
        || input.revision < 1
    {
        return Err(bad_request("Ungültige Erinnerung oder fehlende Freigabe."));
    }
    let at = DateTime::parse_from_rfc3339(&input.remind_at)
        .map_err(|_| bad_request("Bitte einen gültigen Zeitpunkt mit Zeitzone angeben."))?
        .with_timezone(&Utc);
    input.remind_at = at.to_rfc3339_opts(SecondsFormat::Millis, true);
    Ok(input)
}

fn reserve_schedule(
    db: &mut Connection,
    user: &str,
    persona: &str,
    workspace: &str,
    input: &ScheduleMemory,
) -> Result<ScheduleReservation, ApiError> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(schedule_db_error)?;
    tx.execute_batch(MEMORY_SCHEDULE_MIGRATION_V1)
        .map_err(schedule_db_error)?;

    let initialized: bool = tx
        .query_row(
            "SELECT EXISTS(
                 SELECT 1 FROM sqlite_master
                 WHERE type = 'table' AND name = 'master_personal_memories'
             )",
            [],
            |row| row.get(0),
        )
        .map_err(schedule_db_error)?;
    let missing = || ApiError::new(StatusCode::NOT_FOUND, "Erinnerung nicht gefunden.");
    if !initialized {
        return Err(missing());
    }

    let (content, revision, confirmed): (String, i64, bool) = tx
        .query_row(
            "SELECT content, revision, confirmed_at IS NOT NULL
             FROM master_personal_memories
             WHERE user_id = ?1 AND persona_id = ?2 AND id = ?3",
            params![user, persona, input.id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(schedule_db_error)?
        .ok_or_else(missing)?;
    if revision != input.revision || !confirmed {
        return Err(schedule_conflict(
            "Die Angabe wurde geändert oder ist noch nicht bestätigt. Bitte neu laden.",
        ));
    }

    let existing: Option<(String, String, Option<String>)> = tx
        .query_row(
            "SELECT workspace_id, remind_at, reminder_id
             FROM master_memory_schedules
             WHERE user_id = ?1 AND persona_id = ?2
               AND memory_id = ?3 AND revision = ?4",
            params![user, persona, input.id, input.revision],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(schedule_db_error)?;
    if let Some((saved_workspace, saved_at, reminder_id)) = existing {
        if saved_workspace != workspace || saved_at != input.remind_at {
            return Err(schedule_conflict(
                "Für diese Fassung wurde bereits eine Planung angefordert.",
            ));
        }
        return reminder_id
            .map(ScheduleReservation::Existing)
            .ok_or_else(|| {
                schedule_conflict(
                    "Der Planungsstatus ist unklar. Bitte die geplanten Erinnerungen prüfen.",
                )
            });
    }

    let at = DateTime::parse_from_rfc3339(&input.remind_at)
        .map_err(|_| bad_request("Ungültiger Zeitpunkt."))?;
    if at <= Utc::now() {
        return Err(bad_request("Der Zeitpunkt muss in der Zukunft liegen."));
    }

    tx.execute(
        "INSERT INTO master_memory_schedules
             (user_id, persona_id, workspace_id, memory_id, revision, remind_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            user,
            persona,
            workspace,
            input.id,
            input.revision,
            input.remind_at
        ],
    )
    .map_err(schedule_db_error)?;
    tx.commit().map_err(schedule_db_error)?;
    Ok(ScheduleReservation::New(content))
}

fn complete_schedule(
    db: &Connection,
    user: &str,
    persona: &str,
    workspace: &str,
    input: &ScheduleMemory,
    reminder_id: &str,
) -> Result<(), ApiError> {
    let changed = db
        .execute(
            "UPDATE master_memory_schedules SET reminder_id = ?7
             WHERE user_id = ?1 AND persona_id = ?2 AND workspace_id = ?3
               AND memory_id = ?4 AND revision = ?5 AND remind_at = ?6
               AND reminder_id IS NULL",
            params![
                user,
                persona,
                workspace,
                input.id,
                input.revision,
                input.remind_at,
                reminder_id
            ],
        )
        .map_err(schedule_db_error)?;
    if changed != 1 {
        return Err(server_error(
            "Die Erinnerung wurde angelegt. Bitte den Planungsstatus prüfen.",
        ));
    }
    Ok(())
}

/// POST /api/master/memories/schedule
pub(super) async fn schedule_memory(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Reply {
    let user = user_or_401(&headers)?;
    if uri.query().is_some_and(|query| !query.is_empty()) {
        return Err(bad_request(
            "Persönliche Planungen akzeptieren keine Bereichsparameter.",
        ));
    }
    if !is_master_system_persona_enabled(&services.env) {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "Das persönliche Gedächtnis ist deaktiviert.",
        ));
    }
    let input = parse_schedule(&body)?;
    let repos = services.repos().await;
    let persona = ensure_master_persona(Some(&user), &repos.personas)
        .map_err(|_| server_error("Master-Persona konnte nicht geladen werden."))?
        .id;
    let scope = repos.main_scope(&user)?;

    let path = services.model_hub_db_path.clone();
    let owner = user.clone();
    let persona_id = persona.clone();
    let workspace = scope.workspace_id.clone();
    let (db, input, reservation) = tokio::task::spawn_blocking(move || {
        let mut db = Connection::open(&path).map_err(schedule_db_error)?;
        db.busy_timeout(std::time::Duration::from_secs(3))
            .map_err(schedule_db_error)?;
        let reservation = reserve_schedule(&mut db, &owner, &persona_id, &workspace, &input)?;
        Ok::<_, ApiError>((db, input, reservation))
    })
    .await
    .map_err(|_| server_error("Erinnerungsspeicher nicht erreichbar."))??;

    let (status, reminder_id, duplicate) = match reservation {
        ScheduleReservation::Existing(id) => {
            let reminder = MasterRemindersService::new(&*repos.master)
                .get(&scope, &id)
                .map_err(|_| server_error("Planungsstatus konnte nicht geprüft werden."))?
                .ok_or_else(|| {
                    schedule_conflict(
                        "Die frühere Planung ist nicht mehr auffindbar. Bitte die Erinnerungen prüfen.",
                    )
                })?;
            if reminder.status != "pending"
                || reminder.remind_at != input.remind_at
                || reminder.cron_expression.is_some()
            {
                return Err(schedule_conflict(
                    "Die bestehende Planung wurde inzwischen geändert oder abgeschlossen.",
                ));
            }
            (StatusCode::OK, id, true)
        }
        ScheduleReservation::New(content) => {
            let reminder = {
                let bridge = CronBridge::new(&*services.automation);
                let reminder = MasterRemindersService::with_options(
                    &*repos.master,
                    options(&bridge, &services),
                )
                .create(
                    &scope,
                    &MasterReminderCreateInput {
                        title: "Persönliche Erinnerung".to_owned(),
                        message: content,
                        remind_at: input.remind_at.clone(),
                        cron_expression: None,
                    },
                )
                .map_err(|_| {
                    server_error("Speicherstatus unklar. Bitte die geplanten Erinnerungen prüfen.")
                })?;
                cron_failure(&bridge).map_err(|_| {
                    server_error(
                        "Die Erinnerung wurde gespeichert. Die Scheduler-Anbindung ist fehlgeschlagen.",
                    )
                })?;
                reminder
            };
            let id = reminder.id;
            let saved_id = id.clone();
            let workspace = scope.workspace_id.clone();
            tokio::task::spawn_blocking(move || {
                complete_schedule(&db, &user, &persona, &workspace, &input, &saved_id)
            })
            .await
            .map_err(|_| server_error("Bitte den Planungsstatus prüfen."))??;
            (StatusCode::CREATED, id, false)
        }
    };

    Ok((
        status,
        [(axum::http::header::CACHE_CONTROL, "private, no-store")],
        Json(json!({
            "ok": true,
            "reminderId": reminder_id,
            "duplicate": duplicate,
        })),
    )
        .into_response())
}

/// The reminder service options: the cron bridge, the family bus and the clock.
fn options<'a>(
    bridge: &'a CronBridge<'a>,
    services: &'a Services,
) -> MasterRemindersServiceOptions<'a> {
    MasterRemindersServiceOptions {
        scheduler: Some(bridge as &dyn ReminderSchedulerBridge),
        publisher: &services.events,
        now: Utc::now,
    }
}

/// The first failed cron write of a request, as the `400` of the TypeScript `catch`.
fn cron_failure(bridge: &CronBridge<'_>) -> Result<(), ApiError> {
    match bridge.take_failure() {
        Some(error) => Err(bad_request(error)),
        None => Ok(()),
    }
}

/// `GET /api/master/reminders` (`reminders/route.ts:22-35`).
pub(super) async fn list(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    uri: Uri,
) -> Reply {
    let user = user_or_401(&headers)?;
    let repos = services.repos().await;
    let scope = repos.scope(&query_of(&uri), &user, None)?;
    let reminders = MasterRemindersService::new(&*repos.master)
        .list(&scope)
        .map_err(bad_request)?;
    Ok(Json(json!({ "ok": true, "reminders": reminders })).into_response())
}

/// `GET /api/master/reminders/{id}` (`reminders/[id]/route.ts:28-45`).
pub(super) async fn get_reminder(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    uri: Uri,
    Path(id): Path<String>,
) -> Reply {
    let user = user_or_401(&headers)?;
    let repos = services.repos().await;
    let scope = repos.scope(&query_of(&uri), &user, None)?;
    let reminder = MasterRemindersService::new(&*repos.master)
        .get(&scope, &id)
        .map_err(bad_request)?
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Reminder not found"))?;
    Ok(Json(json!({ "ok": true, "reminder": reminder })).into_response())
}

/// `POST /api/master/reminders` (`reminders/route.ts:37-65`).
pub(super) async fn create(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Reply {
    let user = user_or_401(&headers)?;
    let body = json_body(&body)?;
    let (Some(title), Some(message), Some(remind_at)) = (
        filled_field(&body, "title"),
        filled_field(&body, "message"),
        filled_field(&body, "remindAt"),
    ) else {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "title, message and remindAt are required",
        ));
    };
    let repos = services.repos().await;
    let scope = repos.scope(&query_of(&uri), &user, Some(&scope_body(&body)))?;
    let bridge = CronBridge::new(&*services.automation);
    let reminder =
        MasterRemindersService::with_options(&*repos.master, options(&bridge, &services))
            .create(
                &scope,
                &MasterReminderCreateInput {
                    title,
                    message,
                    remind_at,
                    cron_expression: string_field(&body, "cronExpression"),
                },
            )
            .map_err(bad_request)?;
    cron_failure(&bridge)?;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "ok": true, "reminder": reminder })),
    )
        .into_response())
}

/// `PATCH /api/master/reminders` (`reminders/route.ts:67-96`): the id is in the body.
pub(super) async fn patch_collection(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Reply {
    let user = user_or_401(&headers)?;
    let body = json_body(&body)?;
    let id = filled_field(&body, "reminderId")
        .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "reminderId is required"))?;
    update(&services, &user, &query_of(&uri), &body, &id).await
}

/// `PATCH /api/master/reminders/{id}` (`reminders/[id]/route.ts:47-71`).
pub(super) async fn patch_one(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    uri: Uri,
    Path(id): Path<String>,
    body: Bytes,
) -> Reply {
    let user = user_or_401(&headers)?;
    let body = json_body(&body)?;
    update(&services, &user, &query_of(&uri), &body, &id).await
}

/// The update both `PATCH` routes share. A `null` cron expression is left alone, as
/// the source turns it into `undefined`.
async fn update(
    services: &Services,
    user: &str,
    query: &QueryParams,
    body: &Value,
    id: &str,
) -> Reply {
    let repos = services.repos().await;
    let scope = repos.scope(query, user, Some(&scope_body(body)))?;
    let bridge = CronBridge::new(&*services.automation);
    let patch = ReminderPatch {
        title: string_field(body, "title"),
        message: string_field(body, "message"),
        remind_at: string_field(body, "remindAt"),
        cron_expression: string_field(body, "cronExpression").map(Some),
        status: string_field(body, "status"),
    };
    let reminder = MasterRemindersService::with_options(&*repos.master, options(&bridge, services))
        .update(&scope, id, &patch)
        .map_err(bad_request)?;
    cron_failure(&bridge)?;
    let reminder =
        reminder.ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Reminder not found"))?;
    Ok(Json(json!({ "ok": true, "reminder": reminder })).into_response())
}

/// `DELETE /api/master/reminders` (`reminders/route.ts:98-118`): the id is in the body.
pub(super) async fn delete_collection(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Reply {
    let user = user_or_401(&headers)?;
    let body = json_body(&body)?;
    let id = filled_field(&body, "reminderId")
        .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "reminderId is required"))?;
    remove(&services, &user, &query_of(&uri), Some(&body), &id).await
}

/// `DELETE /api/master/reminders/{id}` (`reminders/[id]/route.ts:73-87`). No body.
pub(super) async fn delete_one(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    uri: Uri,
    Path(id): Path<String>,
) -> Reply {
    let user = user_or_401(&headers)?;
    remove(&services, &user, &query_of(&uri), None, &id).await
}

async fn remove(
    services: &Services,
    user: &str,
    query: &QueryParams,
    body: Option<&Value>,
    id: &str,
) -> Reply {
    let repos = services.repos().await;
    let scope = repos.scope(query, user, body.map(scope_body).as_ref())?;
    let bridge = CronBridge::new(&*services.automation);
    let deleted = MasterRemindersService::with_options(&*repos.master, options(&bridge, services))
        .delete(&scope, id)
        .map_err(bad_request)?;
    cron_failure(&bridge)?;
    Ok(Json(json!({ "ok": true, "deleted": deleted })).into_response())
}

/// `POST /api/master/reminders/{id}/fire` (`reminders/[id]/fire/route.ts:20-47`).
pub(super) async fn fire(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    uri: Uri,
    Path(id): Path<String>,
    body: Bytes,
) -> Reply {
    let user = user_or_401(&headers)?;
    let body = json_body(&body)?;
    let repos = services.repos().await;
    let scope = repos.scope(&query_of(&uri), &user, Some(&scope_body(&body)))?;
    let bridge = CronBridge::new(&*services.automation);
    let result = MasterRemindersService::with_options(&*repos.master, options(&bridge, &services))
        .fire(
            &scope,
            &id,
            &FireReminderInput {
                fired_at: string_field(&body, "firedAt"),
                source: string_field(&body, "source"),
                summary: string_field(&body, "summary"),
                automation_rule_id: string_field(&body, "automationRuleId"),
            },
        )
        .map_err(bad_request)?;
    cron_failure(&bridge)?;
    let result =
        result.ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Reminder not found"))?;
    Ok(Json(json!({
        "ok": true,
        "reminder": result.reminder,
        "firedAt": result.fired_at,
        "duplicate": result.duplicate,
    }))
    .into_response())
}

#[cfg(test)]
mod tests {
    use axum::http::{Method, StatusCode};
    use serde_json::json;

    use crate::families::master::automation::AutomationRuntimePort;
    use crate::families::master::test_support::{Harness, OWNER, SCOPE};

    const REMIND_AT: &str = "2030-01-01T09:00:00.000Z";
    const MEMORY_PATH: &str = "/api/master/memories";
    const SCHEDULE_PATH: &str = "/api/master/memories/schedule";

    async fn memory_fixture(h: &Harness) -> serde_json::Value {
        let (status, body) = h
            .send(
                Method::POST,
                MEMORY_PATH,
                Some(OWNER),
                Some(r#"{"content":"Bitte Tee mitbringen."}"#),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body["memory"].clone()
    }

    async fn confirm_fixture(h: &Harness, memory: &serde_json::Value) -> serde_json::Value {
        let body = json!({
            "action": "confirm",
            "id": memory["id"],
            "revision": memory["revision"]
        });
        let (status, result) = h
            .send(
                Method::PATCH,
                MEMORY_PATH,
                Some(OWNER),
                Some(&body.to_string()),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{result}");
        result["memory"].clone()
    }

    fn schedule_body(memory: &serde_json::Value) -> serde_json::Value {
        json!({
            "id": memory["id"],
            "revision": memory["revision"],
            "remindAt": "2099-01-01T09:00:00.000Z",
            "confirmed": true,
        })
    }

    #[tokio::test]
    async fn memory_schedule_requires_auth_feature_and_explicit_consent() {
        let h = Harness::new();
        let memory = memory_fixture(&h).await;
        let memory = confirm_fixture(&h, &memory).await;
        let body = schedule_body(&memory);
        assert_eq!(
            h.send(Method::POST, SCHEDULE_PATH, None, Some(&body.to_string()))
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );
        let disabled = Harness::with_env(
            [("MASTER_SYSTEM_PERSONA_ENABLED".to_owned(), "0".to_owned())].into(),
        );
        assert_eq!(
            disabled
                .send(
                    Method::POST,
                    SCHEDULE_PATH,
                    Some(OWNER),
                    Some(&body.to_string())
                )
                .await
                .0,
            StatusCode::NOT_FOUND
        );
        for field in [
            "userId",
            "workspaceId",
            "workspaceCwd",
            "personaId",
            "content",
            "title",
            "message",
            "cronExpression",
        ] {
            let mut invalid = body.clone();
            invalid[field] = json!("fremd");
            assert_eq!(
                h.send(
                    Method::POST,
                    SCHEDULE_PATH,
                    Some(OWNER),
                    Some(&invalid.to_string())
                )
                .await
                .0,
                StatusCode::BAD_REQUEST,
                "{field}"
            );
        }
        for (field, value) in [
            ("confirmed", json!(false)),
            ("revision", json!(0)),
            ("id", json!("invalid")),
            ("remindAt", json!("2000-01-01T00:00:00Z")),
            ("remindAt", json!("2099-01-01T09:00")),
        ] {
            let mut invalid = body.clone();
            invalid[field] = value;
            assert_eq!(
                h.send(
                    Method::POST,
                    SCHEDULE_PATH,
                    Some(OWNER),
                    Some(&invalid.to_string())
                )
                .await
                .0,
                StatusCode::BAD_REQUEST
            );
        }
        assert_eq!(
            h.send(
                Method::POST,
                &format!("{SCHEDULE_PATH}?workspaceId=main"),
                Some(OWNER),
                Some(&body.to_string()),
            )
            .await
            .0,
            StatusCode::BAD_REQUEST
        );
        let repos = h.services.repos().await;
        let scope = repos.main_scope(OWNER).unwrap();
        assert!(super::MasterRemindersService::new(&*repos.master)
            .list(&scope)
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn memory_schedule_rejects_foreign_unconfirmed_and_stale_entries() {
        let h = Harness::new();
        let memory = memory_fixture(&h).await;
        let initial = schedule_body(&memory).to_string();
        assert_eq!(
            h.send(Method::POST, SCHEDULE_PATH, Some(OWNER), Some(&initial))
                .await
                .0,
            StatusCode::CONFLICT
        );
        let confirmed = confirm_fixture(&h, &memory).await;
        let body = schedule_body(&confirmed).to_string();
        assert_eq!(
            h.send(Method::POST, SCHEDULE_PATH, Some("second"), Some(&body))
                .await
                .0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            h.send(Method::POST, SCHEDULE_PATH, Some(OWNER), Some(&initial))
                .await
                .0,
            StatusCode::CONFLICT
        );
        let correction = json!({
            "action": "correct",
            "id": confirmed["id"],
            "revision": confirmed["revision"],
            "content": "Bitte Kaffee mitbringen."
        });
        assert_eq!(
            h.send(
                Method::PATCH,
                MEMORY_PATH,
                Some(OWNER),
                Some(&correction.to_string())
            )
            .await
            .0,
            StatusCode::OK
        );
        assert_eq!(
            h.send(Method::POST, SCHEDULE_PATH, Some(OWNER), Some(&body))
                .await
                .0,
            StatusCode::CONFLICT
        );
    }

    #[tokio::test]
    async fn memory_schedule_creates_one_snapshot_even_with_parallel_retries() {
        let h = Harness::new();
        let memory = memory_fixture(&h).await;
        let confirmed = confirm_fixture(&h, &memory).await;
        let body = schedule_body(&confirmed).to_string();
        let (first, second) = tokio::join!(
            h.send(Method::POST, SCHEDULE_PATH, Some(OWNER), Some(&body)),
            h.send(Method::POST, SCHEDULE_PATH, Some(OWNER), Some(&body))
        );
        assert!(
            (first.0 == StatusCode::CREATED && second.0 == StatusCode::OK)
                || (second.0 == StatusCode::CREATED && first.0 == StatusCode::OK),
            "{first:?} {second:?}"
        );
        assert_eq!(first.1["reminderId"], second.1["reminderId"]);
        assert_ne!(first.1["duplicate"], second.1["duplicate"]);

        let mut retry = schedule_body(&confirmed);
        retry["remindAt"] = json!("2099-01-01T10:00:00+01:00");
        let (status, repeated) = h
            .send(
                Method::POST,
                SCHEDULE_PATH,
                Some(OWNER),
                Some(&retry.to_string()),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{repeated}");
        assert_eq!(repeated["duplicate"], true);
        assert_eq!(repeated["reminderId"], first.1["reminderId"]);

        retry["remindAt"] = json!("2099-01-02T09:00:00Z");
        assert_eq!(
            h.send(
                Method::POST,
                SCHEDULE_PATH,
                Some(OWNER),
                Some(&retry.to_string())
            )
            .await
            .0,
            StatusCode::CONFLICT
        );
        let forget = json!({
            "id": confirmed["id"],
            "revision": confirmed["revision"]
        });
        assert_eq!(
            h.send(
                Method::DELETE,
                MEMORY_PATH,
                Some(OWNER),
                Some(&forget.to_string())
            )
            .await
            .0,
            StatusCode::OK
        );
        assert_eq!(
            h.send(Method::POST, SCHEDULE_PATH, Some(OWNER), Some(&body))
                .await
                .0,
            StatusCode::NOT_FOUND
        );

        let repos = h.services.repos().await;
        let scope = repos.main_scope(OWNER).unwrap();
        let reminders = super::MasterRemindersService::new(&*repos.master)
            .list(&scope)
            .unwrap();
        assert_eq!(reminders.len(), 1);
        assert_eq!(reminders[0].message, "Bitte Tee mitbringen.");
        assert_eq!(reminders[0].status, "pending");
        assert_eq!(reminders[0].remind_at, "2099-01-01T09:00:00.000Z");
        assert!(reminders[0].cron_expression.is_none());
    }

    #[tokio::test]
    async fn incomplete_reservation_survives_reopen_and_blocks_duplicate_creation() {
        let h = Harness::new();
        let memory = memory_fixture(&h).await;
        let confirmed = confirm_fixture(&h, &memory).await;
        let body = schedule_body(&confirmed).to_string();
        let input = super::parse_schedule(body.as_bytes()).unwrap();
        {
            let repos = h.services.repos().await;
            let persona = super::ensure_master_persona(Some(OWNER), &repos.personas)
                .unwrap()
                .id;
            let scope = repos.main_scope(OWNER).unwrap();
            let mut db = super::Connection::open(&h.services.model_hub_db_path).unwrap();
            assert!(matches!(
                super::reserve_schedule(&mut db, OWNER, &persona, &scope.workspace_id, &input)
                    .unwrap(),
                super::ScheduleReservation::New(_)
            ));
            db.execute_batch(super::MEMORY_SCHEDULE_MIGRATION_V1)
                .unwrap();
        }
        assert_eq!(
            h.send(Method::POST, SCHEDULE_PATH, Some(OWNER), Some(&body))
                .await
                .0,
            StatusCode::CONFLICT
        );
        let repos = h.services.repos().await;
        let scope = repos.main_scope(OWNER).unwrap();
        assert!(super::MasterRemindersService::new(&*repos.master)
            .list(&scope)
            .unwrap()
            .is_empty());
    }

    fn create_body(cron: Option<&str>) -> String {
        let mut body = json!({ "title": "Call", "message": "Ring back", "remindAt": REMIND_AT });
        if let Some(cron) = cron {
            body["cronExpression"] = json!(cron);
        }
        body.to_string()
    }

    #[tokio::test]
    async fn reminder_reads_are_native() {
        let harness = Harness::new();
        let (status, body) = harness
            .send(
                Method::GET,
                &format!("/api/master/reminders{SCOPE}"),
                Some(OWNER),
                None,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["reminders"], json!([]));

        let (status, body) = harness
            .send(
                Method::GET,
                &format!("/api/master/reminders/nope{SCOPE}"),
                Some(OWNER),
                None,
            )
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["error"], "Reminder not found");

        let (status, body) = harness
            .send(
                Method::GET,
                &format!("/api/master/reminders{SCOPE}"),
                None,
                None,
            )
            .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(body["error"], "Unauthorized");
    }

    #[tokio::test]
    async fn a_reminder_without_title_is_refused_before_any_write() {
        let harness = Harness::new();
        let (status, body) = harness
            .send(
                Method::POST,
                &format!("/api/master/reminders{SCOPE}"),
                Some(OWNER),
                Some(r#"{"title":"","message":"m","remindAt":"2030-01-01T00:00:00.000Z"}"#),
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"], "title, message and remindAt are required");
    }

    #[tokio::test]
    async fn a_cron_reminder_writes_its_rule_and_follows_status_and_delete() {
        let harness = Harness::new();
        let (status, body) = harness
            .send(
                Method::POST,
                &format!("/api/master/reminders{SCOPE}"),
                Some(OWNER),
                Some(&create_body(Some("0 9 * * *"))),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED);
        let id = body["reminder"]["id"]
            .as_str()
            .expect("reminder id")
            .to_string();

        // The rule is named after the workspace the scope resolved to, as cronBridge.ts does.
        let workspace = body["reminder"]["workspaceId"]
            .as_str()
            .expect("workspace id");
        let rule_name = format!("master-reminder:{workspace}:{id}");
        let rules = harness
            .services
            .automation
            .list_rules(OWNER)
            .expect("rules");
        let names: Vec<String> = rules.iter().map(|rule| rule.name.clone()).collect();
        let rule = rules
            .iter()
            .find(|rule| rule.name == rule_name)
            .unwrap_or_else(|| panic!("cron rule {rule_name} among {names:?}; create {body}"));
        assert!(rule.enabled);

        let (status, _) = harness
            .send(
                Method::PATCH,
                &format!("/api/master/reminders/{id}{SCOPE}"),
                Some(OWNER),
                Some(r#"{"status":"paused"}"#),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        let rules = harness
            .services
            .automation
            .list_rules(OWNER)
            .expect("rules");
        let rule = rules
            .iter()
            .find(|rule| rule.name == rule_name)
            .expect("rule kept");
        assert!(!rule.enabled, "a paused reminder pauses its rule");

        let (status, body) = harness
            .send(
                Method::DELETE,
                &format!("/api/master/reminders{SCOPE}"),
                Some(OWNER),
                Some(&json!({ "reminderId": id }).to_string()),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["deleted"], true);
        let rules = harness
            .services
            .automation
            .list_rules(OWNER)
            .expect("rules");
        assert!(
            rules.iter().all(|rule| rule.name != rule_name),
            "the rule is removed"
        );
    }

    #[tokio::test]
    async fn firing_a_reminder_twice_with_one_timestamp_is_a_duplicate() {
        let harness = Harness::new();
        let (_, created) = harness
            .send(
                Method::POST,
                &format!("/api/master/reminders{SCOPE}"),
                Some(OWNER),
                Some(&create_body(None)),
            )
            .await;
        let id = created["reminder"]["id"]
            .as_str()
            .expect("reminder id")
            .to_string();
        let fire = json!({ "firedAt": "2030-01-01T09:00:01.000Z", "source": "api" }).to_string();

        let (status, first) = harness
            .send(
                Method::POST,
                &format!("/api/master/reminders/{id}/fire{SCOPE}"),
                Some(OWNER),
                Some(&fire),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(first["duplicate"], false);
        assert_eq!(first["reminder"]["status"], "fired");

        let (status, second) = harness
            .send(
                Method::POST,
                &format!("/api/master/reminders/{id}/fire{SCOPE}"),
                Some(OWNER),
                Some(&fire),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(second["duplicate"], true);
    }

    #[tokio::test]
    async fn a_failed_rule_write_answers_400_with_its_message() {
        let harness = Harness::with_automation(std::sync::Arc::new(BrokenAutomation));
        let (status, body) = harness
            .send(
                Method::POST,
                &format!("/api/master/reminders{SCOPE}"),
                Some(OWNER),
                Some(&create_body(Some("0 9 * * *"))),
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"], "cron backend unavailable");
    }

    /// An automation port whose every call fails.
    struct BrokenAutomation;

    impl AutomationRuntimePort for BrokenAutomation {
        fn list_rules(
            &self,
            _user_id: &str,
        ) -> Result<Vec<betaclaw_core::automation::types::AutomationRule>, String> {
            Err("cron backend unavailable".to_string())
        }

        fn create_rule(
            &self,
            _input: &betaclaw_core::automation::types::CreateAutomationRuleInput,
        ) -> Result<betaclaw_core::automation::types::AutomationRule, String> {
            Err("cron backend unavailable".to_string())
        }

        fn update_rule(
            &self,
            _rule_id: &str,
            _user_id: &str,
            _patch: &betaclaw_core::automation::types::UpdateAutomationRuleInput,
        ) -> Result<Option<betaclaw_core::automation::types::AutomationRule>, String> {
            Err("cron backend unavailable".to_string())
        }

        fn delete_rule(&self, _rule_id: &str, _user_id: &str) -> Result<bool, String> {
            Err("cron backend unavailable".to_string())
        }
    }
}
