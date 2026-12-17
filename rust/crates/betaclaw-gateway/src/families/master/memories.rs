//! Authenticated, explicit personal memory management.

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::Extension;
use axum::http::{header, HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use betaclaw_core::master::feature_flags::is_master_system_persona_enabled;
use betaclaw_core::master::repository::personal_memories::{MemoryError, PersonalMemories};
use betaclaw_core::master::system_persona::ensure_master_persona;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};

use super::support::{bad_request, server_error, user_or_401, ApiError, Reply};
use super::Services;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Create {
    content: String,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Change {
    Confirm {
        id: String,
        revision: i64,
    },
    Correct {
        id: String,
        revision: i64,
        content: String,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Forget {
    id: String,
    revision: i64,
}

fn parse<T: DeserializeOwned>(body: &[u8]) -> Result<T, ApiError> {
    if body.len() > 8192 {
        return Err(bad_request("Anfrage zu groß."));
    }
    serde_json::from_slice(body).map_err(|_| bad_request("Ungültige Anfrage."))
}

fn failure(error: MemoryError) -> ApiError {
    let status = match &error {
        MemoryError::NotFound => StatusCode::NOT_FOUND,
        MemoryError::Conflict | MemoryError::Duplicate | MemoryError::Limit => StatusCode::CONFLICT,
        MemoryError::Database(_) => StatusCode::INTERNAL_SERVER_ERROR,
        _ => StatusCode::BAD_REQUEST,
    };
    ApiError::new(status, error)
}

fn response(value: Value) -> Response {
    (
        [
            (header::CACHE_CONTROL, "private, no-store"),
            (header::VARY, "Cookie, Authorization"),
        ],
        Json(value),
    )
        .into_response()
}

async fn execute<F>(services: Arc<Services>, headers: &HeaderMap, uri: &Uri, operation: F) -> Reply
where
    F: FnOnce(&PersonalMemories) -> Result<Value, ApiError> + Send + 'static,
{
    let user = user_or_401(headers)?;
    if uri.query().is_some_and(|query| !query.is_empty()) {
        return Err(bad_request(
            "Persönliche Erinnerungen akzeptieren keine Bereichsparameter.",
        ));
    }
    if !is_master_system_persona_enabled(&services.env) {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "Master system persona is disabled.",
        ));
    }

    let persona = {
        let personas = services.personas.lock().await;
        ensure_master_persona(Some(&user), &personas)
            .map_err(|_| server_error("Master-Persona konnte nicht geladen werden."))?
            .id
    };
    let path = services.model_hub_db_path.clone();
    let result = tokio::task::spawn_blocking(move || {
        let store = PersonalMemories::open(&path, &user, &persona).map_err(failure)?;
        operation(&store)
    })
    .await
    .map_err(|_| server_error("Erinnerungsspeicher nicht erreichbar."))??;
    Ok(response(result))
}

pub(super) async fn list(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    uri: Uri,
) -> Reply {
    execute(services, &headers, &uri, |store| {
        let memories = store.list().map_err(failure)?;
        Ok(json!({"ok": true, "memories": memories}))
    })
    .await
}

pub(super) async fn create(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Reply {
    execute(services, &headers, &uri, move |store| {
        let input: Create = parse(&body)?;
        let memory = store.remember(&input.content).map_err(failure)?;
        Ok(json!({"ok": true, "memory": memory}))
    })
    .await
}

pub(super) async fn update(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Reply {
    execute(services, &headers, &uri, move |store| {
        let memory = match parse::<Change>(&body)? {
            Change::Confirm { id, revision } => store.confirm(&id, revision),
            Change::Correct {
                id,
                revision,
                content,
            } => store.correct(&id, revision, &content),
        }
        .map_err(failure)?;
        Ok(json!({"ok": true, "memory": memory}))
    })
    .await
}

pub(super) async fn delete(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    uri: Uri,
    body: Bytes,
) -> Reply {
    execute(services, &headers, &uri, move |store| {
        let input: Forget = parse(&body)?;
        store.forget(&input.id, input.revision).map_err(failure)?;
        Ok(json!({"ok": true, "deleted": true}))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::families::master::test_support::{Harness, OWNER};
    use axum::http::Method;

    const PATH: &str = "/api/master/memories";

    #[tokio::test]
    async fn all_methods_require_authentication() {
        let h = Harness::new();
        for method in [Method::GET, Method::POST, Method::PATCH, Method::DELETE] {
            let (status, _) = h.send(method, PATH, None, Some("{}")).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }
    }

    #[tokio::test]
    async fn disabled_master_and_client_supplied_scopes_are_refused() {
        let disabled = Harness::with_env(
            [("MASTER_SYSTEM_PERSONA_ENABLED".to_owned(), "0".to_owned())].into(),
        );
        assert_eq!(
            disabled.send(Method::GET, PATH, Some(OWNER), None).await.0,
            StatusCode::NOT_FOUND
        );
        let h = Harness::new();
        for query in ["workspaceId=main", "personaId=other", "userId=other"] {
            assert_eq!(
                h.send(Method::GET, &format!("{PATH}?{query}"), Some(OWNER), None)
                    .await
                    .0,
                StatusCode::BAD_REQUEST
            );
        }
        for body in [
            r#"{"content":"Test","userId":"second"}"#,
            r#"{"content":"Test","personaId":"other"}"#,
            r#"{"content":"Test","workspaceId":"main"}"#,
            r#"{"content":"Test","confirmed":true}"#,
            r#"{"content":"Test","source":"model"}"#,
            r#"{"content":"   "}"#,
        ] {
            assert_eq!(
                h.send(Method::POST, PATH, Some(OWNER), Some(body)).await.0,
                StatusCode::BAD_REQUEST,
                "{body}"
            );
        }
    }

    #[tokio::test]
    async fn explicit_memory_survives_reopen_and_never_crosses_owners() {
        let h = Harness::new();
        let (status, created) = h
            .send(
                Method::POST,
                PATH,
                Some(OWNER),
                Some(r#"{"content":"Ich trinke Tee."}"#),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let memory = &created["memory"];
        assert!(memory["confirmedAt"].is_null());
        let id = memory["id"].as_str().unwrap();
        let reference = json!({"id": id, "revision": 1});
        let confirm = json!({"action":"confirm","id":id,"revision":1});
        let correct = json!({
            "action":"correct","id":id,"revision":1,"content":"Fremd"
        });

        let (_, other) = h.send(Method::GET, PATH, Some("second"), None).await;
        assert_eq!(other["memories"], json!([]));
        for (method, body) in [
            (Method::PATCH, confirm.clone()),
            (Method::PATCH, correct),
            (Method::DELETE, reference),
        ] {
            let (status, _) = h
                .send(method, PATH, Some("second"), Some(&body.to_string()))
                .await;
            assert_eq!(status, StatusCode::NOT_FOUND);
        }

        let persona = ensure_master_persona(Some(OWNER), &*h.services.personas.lock().await)
            .unwrap()
            .id;
        let recall =
            || PersonalMemories::confirmed(&h.services.model_hub_db_path, OWNER, &persona).unwrap();
        assert!(recall().is_empty());

        let (status, confirmed) = h
            .send(Method::PATCH, PATH, Some(OWNER), Some(&confirm.to_string()))
            .await;
        assert_eq!(status, StatusCode::OK);
        assert!(confirmed["memory"]["confirmedAt"].is_string());
        assert_eq!(recall(), vec!["Ich trinke Tee."]);
        assert!(
            PersonalMemories::confirmed(&h.services.model_hub_db_path, "second", &persona)
                .unwrap()
                .is_empty()
        );
        assert!(
            PersonalMemories::confirmed(&h.services.model_hub_db_path, OWNER, "other-persona")
                .unwrap()
                .is_empty()
        );

        let correction = json!({
            "action":"correct","id":id,"revision":2,"content":"Ich trinke Kaffee."
        });
        let (status, changed) = h
            .send(
                Method::PATCH,
                PATH,
                Some(OWNER),
                Some(&correction.to_string()),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert!(changed["memory"]["confirmedAt"].is_null());
        assert_eq!(changed["memory"]["source"], "correction");
        assert!(recall().is_empty());

        let stale = json!({"action":"confirm","id":id,"revision":2});
        assert_eq!(
            h.send(Method::PATCH, PATH, Some(OWNER), Some(&stale.to_string()))
                .await
                .0,
            StatusCode::CONFLICT
        );

        let confirm_again = json!({"action":"confirm","id":id,"revision":3});
        assert_eq!(
            h.send(
                Method::PATCH,
                PATH,
                Some(OWNER),
                Some(&confirm_again.to_string())
            )
            .await
            .0,
            StatusCode::OK
        );
        assert_eq!(recall(), vec!["Ich trinke Kaffee."]);

        let delete = json!({"id":id,"revision":4});
        assert_eq!(
            h.send(Method::DELETE, PATH, Some(OWNER), Some(&delete.to_string()))
                .await
                .0,
            StatusCode::OK
        );
        assert!(recall().is_empty());
        let (_, remaining) = h.send(Method::GET, PATH, Some(OWNER), None).await;
        assert_eq!(remaining["memories"], json!([]));
    }
}
