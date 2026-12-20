//! `/api/webhooks/agent-completion`: the HMAC-signed completion callback of an agent run.

use super::*;

/// `GET /api/webhooks/agent-completion` (`app/api/webhooks/agent-completion/route.ts:219-224`).
pub(super) async fn agent_completion_get() -> Response {
    Json(json!({
        "status": "active",
        "endpoint": "/api/webhooks/agent-completion",
    }))
    .into_response()
}

pub(super) fn verify_agent_completion_signature(
    signature: &str,
    raw_body: &[u8],
    env: &ChannelEnv,
) -> bool {
    use subtle::ConstantTimeEq;
    let secret = env.get("WEBHOOK_SECRET").unwrap_or_default();
    if secret.is_empty() {
        return super::super::webhook_auth::allow_insecure_fallback(env);
    }
    if signature.len() != 64 || !signature.bytes().all(|b| b.is_ascii_hexdigit()) {
        return false;
    }
    let mut received = [0u8; 32];
    for (i, chunk) in signature.as_bytes().chunks_exact(2).enumerate() {
        let hex_str = std::str::from_utf8(chunk).unwrap_or("");
        let Ok(byte) = u8::from_str_radix(hex_str, 16) else {
            return false;
        };
        received[i] = byte;
    }
    let expected = betaclaw_core::model_hub::oauth::hmac_sha256(secret.as_bytes(), raw_body);
    bool::from(received.ct_eq(&expected))
}

/// `POST /api/webhooks/agent-completion` (`app/api/webhooks/agent-completion/route.ts:47-212`).
pub(super) async fn agent_completion_post(
    State(state): State<SharedState>,
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    use axum::http::StatusCode;
    use rusqlite::OptionalExtension;

    let signature = headers
        .get("x-webhook-signature")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !verify_agent_completion_signature(signature, &body, &services.env) {
        tracing::warn!("[WEBHOOK] Invalid signature attempt");
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response();
    }

    let payload: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "Internal server error" })),
            )
                .into_response();
        }
    };

    let db_path = services
        .env
        .get("DATABASE_PATH")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| state.migrations.paths.mission_control.clone());
    let Ok(conn) = rusqlite::Connection::open(&db_path) else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "Internal server error" })),
        )
            .into_response();
    };
    let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

    if let Some(task_id) = non_empty_text(&payload, "task_id") {
        let row: Option<(String, String, Option<String>, Option<String>)> = conn
            .query_row(
                "SELECT t.id, t.status, t.assigned_agent_id, a.name as assigned_agent_name
                 FROM tasks t
                 LEFT JOIN agents a ON t.assigned_agent_id = a.id
                 WHERE t.id = ?1",
                [&task_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .unwrap_or(None);

        let Some((id, status, assigned_agent_id, assigned_agent_name)) = row else {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "Task not found" })),
            )
                .into_response();
        };

        if !matches!(status.as_str(), "testing" | "review" | "done") {
            let _ = conn.execute(
                "UPDATE tasks SET status = 'testing', updated_at = ?1 WHERE id = ?2",
                rusqlite::params![now, id],
            );
        }

        let summary =
            non_empty_text(&payload, "summary").unwrap_or_else(|| "Task finished".to_string());
        let agent_label = assigned_agent_name.unwrap_or_else(|| "undefined".to_string());
        let _ = conn.execute(
            "INSERT INTO events (id, type, agent_id, task_id, message, created_at)
             VALUES (?1, 'task_completed', ?2, ?3, ?4, ?5)",
            rusqlite::params![
                uuid::Uuid::new_v4().to_string(),
                assigned_agent_id,
                id,
                format!("{agent_label} completed: {summary}"),
                now,
            ],
        );

        if let Some(agent_id) = assigned_agent_id {
            let _ = conn.execute(
                "UPDATE agents SET status = 'standby', updated_at = ?1 WHERE id = ?2",
                rusqlite::params![now, agent_id],
            );
        }

        return Json(json!({
            "success": true,
            "task_id": id,
            "new_status": "testing",
            "message": "Task moved to testing for automated verification",
        }))
        .into_response();
    }

    if let (Some(session_id), Some(message)) = (
        non_empty_text(&payload, "session_id"),
        non_empty_text(&payload, "message"),
    ) {
        let lower = message.to_ascii_lowercase();
        let Some(pos) = lower.find("task_complete:") else {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "error": "Invalid completion message format. Expected: TASK_COMPLETE: [summary]"
                })),
            )
                .into_response();
        };
        let summary = message[pos + "task_complete:".len()..].trim().to_string();
        if summary.is_empty() {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "error": "Invalid completion message format. Expected: TASK_COMPLETE: [summary]"
                })),
            )
                .into_response();
        }

        let agent_id: Option<Option<String>> = conn
            .query_row(
                "SELECT agent_id FROM betaclaw_sessions WHERE betaclaw_session_id = ?1 AND status = 'active'",
                [&session_id],
                |r| r.get(0),
            )
            .optional()
            .unwrap_or(None);

        let Some(agent_id) = agent_id else {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "Session not found or inactive" })),
            )
                .into_response();
        };

        let task: Option<(String, String, Option<String>)> = conn
            .query_row(
                "SELECT t.id, t.status, a.name as assigned_agent_name
                 FROM tasks t
                 LEFT JOIN agents a ON t.assigned_agent_id = a.id
                 WHERE t.assigned_agent_id = ?1
                   AND t.status IN ('assigned', 'in_progress')
                 ORDER BY t.updated_at DESC
                 LIMIT 1",
                rusqlite::params![agent_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .unwrap_or(None);

        let Some((task_id, status, assigned_agent_name)) = task else {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "No active task found for this agent" })),
            )
                .into_response();
        };

        if !matches!(status.as_str(), "testing" | "review" | "done") {
            let _ = conn.execute(
                "UPDATE tasks SET status = 'testing', updated_at = ?1 WHERE id = ?2",
                rusqlite::params![now, task_id],
            );
        }

        let agent_label = assigned_agent_name.unwrap_or_else(|| "undefined".to_string());
        let _ = conn.execute(
            "INSERT INTO events (id, type, agent_id, task_id, message, created_at)
             VALUES (?1, 'task_completed', ?2, ?3, ?4, ?5)",
            rusqlite::params![
                uuid::Uuid::new_v4().to_string(),
                agent_id,
                task_id,
                format!("{agent_label} completed: {summary}"),
                now,
            ],
        );

        let _ = conn.execute(
            "UPDATE agents SET status = 'standby', updated_at = ?1 WHERE id = ?2",
            rusqlite::params![now, agent_id],
        );

        return Json(json!({
            "success": true,
            "task_id": task_id,
            "agent_id": agent_id,
            "summary": summary,
            "new_status": "testing",
            "message": "Task moved to testing for automated verification",
        }))
        .into_response();
    }

    (
        StatusCode::BAD_REQUEST,
        Json(json!({
            "error": "Invalid payload. Provide either task_id or session_id + message"
        })),
    )
        .into_response()
}
