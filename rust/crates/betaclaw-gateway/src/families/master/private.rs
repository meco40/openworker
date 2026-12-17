//! Stateless private Master conversations. No WebChat or memory runtime.
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::Extension;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use betaclaw_core::master::feature_flags::is_master_system_persona_enabled;
use betaclaw_core::master::system_persona::ensure_master_persona;
use betaclaw_core::model_hub::env::EnvOverrides;
use betaclaw_core::model_hub::openai_compatible::NOOP_ATTACHMENT_STORE;
use betaclaw_core::model_hub::repository::ModelHubRepository;
use betaclaw_core::model_hub::runtime::get_model_hub_encryption_key;
use betaclaw_core::model_hub::service::gateway::NoopObserver;
use betaclaw_core::model_hub::service::refresh::NoCodexRefresh;
use betaclaw_core::model_hub::service::types::DispatchWithFallbackOptions;
use betaclaw_core::model_hub::service::{ModelHubService, ServiceDependencies};
use betaclaw_core::model_hub::sqlite::SqliteModelHubRepository;
use betaclaw_core::model_hub::types::{
    GatewayMessage, GatewayRequest, GatewayRole, PipelineStatus,
};
use serde::Deserialize;
use serde_json::json;

use super::support::{bad_request, user_or_401, ApiError, Reply};
use super::Services;

const MAX_BODY_BYTES: usize = 131_072;
const MAX_MESSAGES: usize = 9;
const MAX_MESSAGE_CHARS: usize = 4_000;
const MAX_TOTAL_CHARS: usize = 16_000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PrivateInput {
    model_override: String,
    messages: Vec<PrivateMessage>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PrivateMessage {
    role: PrivateRole,
    content: String,
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum PrivateRole {
    User,
    Assistant,
}

struct PrivateRequest {
    entry_id: String,
    gateway: GatewayRequest,
}

fn invalid_input() -> ApiError {
    bad_request("Ungültige private Nachricht oder Modellauswahl.")
}

fn unavailable() -> ApiError {
    ApiError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        "Das gewählte Modell ist derzeit nicht verfügbar.",
    )
}

fn provider_error() -> ApiError {
    ApiError::new(
        StatusCode::BAD_GATEWAY,
        "Das gewählte Modell konnte nicht antworten.",
    )
}

fn parse_request(body: &[u8]) -> Result<PrivateRequest, ApiError> {
    if body.len() > MAX_BODY_BYTES {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Die Anfrage ist zu groß.",
        ));
    }

    // Never return serde diagnostics containing supplied values.
    let input: PrivateInput = serde_json::from_slice(body).map_err(|_| invalid_input())?;

    let entry_id = input
        .model_override
        .strip_prefix("fixed:")
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 256
                && !id.chars().any(|c| c.is_whitespace() || c.is_control())
        })
        .ok_or_else(invalid_input)?
        .to_owned();

    let count = input.messages.len();
    if count == 0 || count > MAX_MESSAGES || count.is_multiple_of(2) {
        return Err(invalid_input());
    }

    let mut messages = Vec::with_capacity(count);
    let mut total = 0;

    for (index, message) in input.messages.into_iter().enumerate() {
        let role = match (index % 2, message.role) {
            (0, PrivateRole::User) => GatewayRole::User,
            (1, PrivateRole::Assistant) => GatewayRole::Assistant,
            _ => return Err(invalid_input()),
        };

        let content = message.content.trim();
        let length = content.chars().count();
        total += length;

        if length == 0 || length > MAX_MESSAGE_CHARS || total > MAX_TOTAL_CHARS {
            return Err(invalid_input());
        }

        messages.push(GatewayMessage::new(role, content.to_owned()));
    }

    Ok(PrivateRequest {
        entry_id,
        gateway: GatewayRequest {
            model: String::new(),
            messages,
            max_tokens: Some(1_024),
            temperature: None,
            reasoning_effort: None,
            stream: Some(false),
            system_instruction: None,
            tools: None,
            response_mime_type: None,
            response_format: None,
            audit_context: None,
        },
    })
}

async fn effective_profile(services: &Services, headers: &HeaderMap) -> Result<String, ApiError> {
    let user = user_or_401(headers)?;

    if !is_master_system_persona_enabled(&services.env) {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "Die Master-Persona ist deaktiviert.",
        ));
    }

    let persona = ensure_master_persona(Some(&user), &*services.personas.lock().await)
        .map_err(|_| unavailable())?;

    Ok(persona
        .model_hub_profile_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| {
            services
                .env
                .get("MODEL_HUB_PROFILE_ID")
                .map(|value| value.trim())
                .filter(|value| !value.is_empty())
        })
        .unwrap_or("p1")
        .to_owned())
}

fn dispatch(services: &Services, profile: &str, request: PrivateRequest) -> Reply {
    let repository =
        SqliteModelHubRepository::open(&services.model_hub_db_path).map_err(|_| unavailable())?;

    let pipeline = repository
        .list_pipeline_models(profile)
        .map_err(|_| unavailable())?;

    let mut matches = pipeline.iter().filter(|entry| {
        entry.profile_id == profile
            && entry.status == PipelineStatus::Active
            && entry.id == request.entry_id
    });

    let selected = match (matches.next(), matches.next()) {
        (Some(entry), None) => entry,
        _ => {
            return Err(bad_request(
                "Der gewählte Modelleintrag ist nicht aktiv oder nicht eindeutig.",
            ));
        }
    };

    let account = repository
        .get_account_record_by_id(&selected.account_id)
        .map_err(|_| unavailable())?
        .filter(|account| {
            account.id == selected.account_id && account.provider_id == selected.provider_id
        })
        .ok_or_else(unavailable)?;

    // The account check above must succeed before any provider dispatch.
    drop(account);

    let mut env = EnvOverrides::new();
    if let Some(key) = services.env.get("MODEL_HUB_ENCRYPTION_KEY") {
        env = env.with("MODEL_HUB_ENCRYPTION_KEY", key);
    }
    let key = get_model_hub_encryption_key(&env).map_err(|_| unavailable())?;
    let codex = NoCodexRefresh;
    let service = ModelHubService::new(
        &repository,
        ServiceDependencies {
            transport: &*services.transport,
            attachments: &NOOP_ATTACHMENT_STORE,
            observer: &NoopObserver,
            env: &env,
            codex: &codex,
        },
    );

    // The Model Hub's fixed branch revalidates the active entry and account
    // and returns immediately after its single attempt.
    let options =
        DispatchWithFallbackOptions::with_model_override(format!("fixed:{}", request.entry_id));

    // This function only runs in spawn_blocking. Use the caller's runtime for
    // transport IO while the non-Sync SQLite repository stays on this worker.
    let result = tokio::runtime::Handle::current()
        .block_on(service.dispatch_with_fallback(profile, &key, &request.gateway, Some(&options)))
        .map_err(|_| provider_error())?;

    if !result.ok || result.text.trim().is_empty() {
        return Err(provider_error());
    }

    Ok(Json(json!({
        "ok": true,
        "text": result.text,
        "provider": result.provider,
        "model": result.model,
    }))
    .into_response())
}

async fn handle(services: Arc<Services>, headers: HeaderMap, body: Bytes) -> Reply {
    let profile = effective_profile(&services, &headers).await?;

    let is_json = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/json"));

    if !is_json {
        return Err(ApiError::new(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Eine JSON-Anfrage ist erforderlich.",
        ));
    }

    let request = parse_request(&body)?;

    tokio::task::spawn_blocking(move || dispatch(&services, &profile, request))
        .await
        .map_err(|_| provider_error())?
}

pub(super) async fn post(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let mut response = handle(services, headers, body).await.into_response();

    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store, max-age=0"),
    );
    response
        .headers_mut()
        .insert(header::PRAGMA, HeaderValue::from_static("no-cache"));

    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::families::master::test_support::{Harness, OWNER};
    use axum::http::Method;
    use betaclaw_core::model_hub::types::CreatePipelineModelInput;

    const PATH: &str = "/api/master/private";

    fn body(choice: &str) -> String {
        json!({
            "modelOverride": choice,
            "messages": [{"role":"user","content":"Private Frage"}]
        })
        .to_string()
    }

    #[test]
    fn accepts_only_bounded_alternating_text_without_tools_or_audit() {
        let input = json!({
            "modelOverride": "fixed:entry-1",
            "messages": [
                {"role":"user","content":"Erste Frage"},
                {"role":"assistant","content":"Erste Antwort"},
                {"role":"user","content":"Zweite Frage"}
            ]
        });

        let request = parse_request(input.to_string().as_bytes()).unwrap();

        assert_eq!(request.entry_id, "entry-1");
        assert_eq!(request.gateway.messages.len(), 3);
        assert!(request.gateway.tools.is_none());
        assert!(request.gateway.audit_context.is_none());
        assert!(request.gateway.system_instruction.is_none());
        assert_eq!(request.gateway.stream, Some(false));
        assert!(request.gateway.model.is_empty());

        for choice in [
            "",
            "automatic",
            "gpt-4.1",
            "fixed:",
            "fixed: ",
            "fixed:bad id",
            " fixed:entry",
            "fixed:entry\n",
        ] {
            assert!(parse_request(body(choice).as_bytes()).is_err());
        }

        for messages in [
            json!([]),
            json!([{"role":"system","content":"Anweisung"}]),
            json!([{"role":"tool","content":"Werkzeug"}]),
            json!([{"role":"assistant","content":"Antwort"}]),
            json!([{"role":"user","content":"   "}]),
            json!([{"role":"user","content":"x".repeat(4_001)}]),
            json!([{"role":"user","content":"Text","toolCalls":[]}]),
            json!([
                {"role":"user","content":"Frage"},
                {"role":"assistant","content":"Antwort"}
            ]),
            json!([
                {"role":"user","content":"Frage"},
                {"role":"user","content":"Frage"},
                {"role":"user","content":"Frage"}
            ]),
        ] {
            let input = json!({"modelOverride":"fixed:entry","messages":messages});
            assert!(parse_request(input.to_string().as_bytes()).is_err());
        }
    }

    #[test]
    fn rejects_excess_history_and_caller_supplied_scope() {
        for (count, length) in [(11, 1), (5, 4_000)] {
            let messages: Vec<_> = (0..count)
                .map(|index| {
                    json!({
                        "role": if index % 2 == 0 { "user" } else { "assistant" },
                        "content": "x".repeat(length)
                    })
                })
                .collect();

            let input = json!({"modelOverride":"fixed:entry","messages":messages});
            assert!(parse_request(input.to_string().as_bytes()).is_err());
        }

        for key in [
            "userId",
            "personaId",
            "profileId",
            "workspaceId",
            "conversationId",
            "tools",
            "auditContext",
        ] {
            let mut input: serde_json::Value = serde_json::from_str(&body("fixed:entry")).unwrap();
            input[key] = json!("foreign");
            assert!(parse_request(input.to_string().as_bytes()).is_err());
        }

        assert!(parse_request(&vec![b' '; MAX_BODY_BYTES + 1]).is_err());
    }

    #[tokio::test]
    async fn requires_identity_and_enabled_master() {
        let h = Harness::new();
        let input = body("fixed:entry");

        assert_eq!(
            h.send(Method::POST, PATH, None, Some(&input)).await.0,
            StatusCode::UNAUTHORIZED
        );

        let disabled =
            Harness::with_env([("MASTER_SYSTEM_PERSONA_ENABLED".into(), "0".into())].into());

        assert_eq!(
            disabled
                .send(Method::POST, PATH, Some(OWNER), Some(&input))
                .await
                .0,
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn rejects_foreign_and_inactive_entries_without_creating_a_chat() {
        let h =
            Harness::with_env([("MODEL_HUB_PROFILE_ID".into(), "private-profile".into())].into());
        let repo = SqliteModelHubRepository::open(&h.services.model_hub_db_path).unwrap();

        for profile in ["p1", "private-profile"] {
            repo.add_pipeline_model(CreatePipelineModelInput {
                profile_id: profile.into(),
                account_id: "fixture".into(),
                provider_id: "openai".into(),
                model_name: "gpt-4.1".into(),
                reasoning_effort: None,
                priority: 1,
            })
            .unwrap();
        }

        let foreign = repo.list_pipeline_models("p1").unwrap();
        let own = repo.list_pipeline_models("private-profile").unwrap();

        repo.update_pipeline_model_status(&own[0].id, PipelineStatus::Offline)
            .unwrap();

        for id in [&foreign[0].id, &own[0].id] {
            let input = body(&format!("fixed:{id}"));
            let response = h.raw(Method::POST, PATH, Some(OWNER), Some(&input)).await;

            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
            assert_eq!(
                response.headers()[header::CACHE_CONTROL],
                "private, no-store, max-age=0"
            );
        }

        let (_, listed) = h
            .send(Method::GET, "/api/master/conversations", Some(OWNER), None)
            .await;

        assert_eq!(listed["conversations"], json!([]));
    }

    #[tokio::test]
    async fn invalid_input_never_echoes_or_persists_the_canary() {
        let h = Harness::new();
        let canary = format!("PRIVATE_INPUT_{}", uuid::Uuid::new_v4().simple());
        let input = json!({
            "modelOverride":"fixed:missing",
            "messages":[{"role":"user","content":canary}]
        });

        let (status, response) = h
            .send(Method::POST, PATH, Some(OWNER), Some(&input.to_string()))
            .await;

        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(!response.to_string().contains(&canary));

        let root = std::path::Path::new(&h.services.model_hub_db_path)
            .parent()
            .unwrap();

        assert_canary_absent(root, &canary);
    }

    #[tokio::test]
    async fn successful_private_turn_leaves_no_prompt_or_reply_in_the_stores() {
        use betaclaw_core::model_hub::crypto::encrypt_secret;
        use betaclaw_core::model_hub::http::{
            BoxFuture, HttpError, HttpRequest, HttpResponse, HttpTransport,
        };
        use betaclaw_core::model_hub::types::{
            CreateProviderAccountInput, EncryptedSecretPayloadJson, ProviderAuthMethod,
        };
        const KEY: &str = "private-test-only-32-byte-secret";
        const QUESTION: &str = "privater-canary-ques-93e196";
        const ANSWER: &str = "privater-canary-ans-906b26";
        struct LocalOnly;
        impl HttpTransport for LocalOnly {
            fn send<'a>(
                &'a self,
                req: HttpRequest,
            ) -> BoxFuture<'a, Result<HttpResponse, HttpError>> {
                Box::pin(async move {
                    assert_eq!(req.url, "https://openrouter.ai/api/v1/chat/completions");
                    let body: serde_json::Value =
                        serde_json::from_str(req.body.as_deref().unwrap()).unwrap();
                    assert_eq!(body["model"], "deepseek/deepseek-chat");
                    assert!(body.to_string().contains(QUESTION));
                    assert!(body.get("tools").is_none());
                    Ok(HttpResponse::json(
                        StatusCode::OK,
                        &json!({"choices":[{"message":{"content":ANSWER}}]}),
                    ))
                })
            }
        }
        let mut h = Harness::with_env([("MODEL_HUB_ENCRYPTION_KEY".into(), KEY.into())].into());
        Arc::get_mut(&mut h.services).unwrap().transport = Arc::new(LocalOnly);
        let db = SqliteModelHubRepository::open(&h.services.model_hub_db_path).unwrap();
        let account = db
            .create_account(CreateProviderAccountInput {
                provider_id: "openrouter".into(),
                label: "fixture".into(),
                auth_method: ProviderAuthMethod::ApiKey,
                encrypted_secret: EncryptedSecretPayloadJson::from_payload(
                    &encrypt_secret("fixture", KEY).unwrap(),
                ),
                encrypted_refresh_token: None,
                secret_masked: "***".into(),
            })
            .unwrap();
        db.add_pipeline_model(CreatePipelineModelInput {
            profile_id: "p1".into(),
            account_id: account.id,
            provider_id: "openrouter".into(),
            model_name: "deepseek/deepseek-chat".into(),
            reasoning_effort: None,
            priority: 1,
        })
        .unwrap();
        let entry = db.list_pipeline_models("p1").unwrap().remove(0);
        let input = body(&format!("fixed:{}", entry.id)).replace("Private Frage", QUESTION);
        let (status, response) = h.send(Method::POST, PATH, Some(OWNER), Some(&input)).await;
        assert_eq!(status, StatusCode::OK, "{response}");
        assert_eq!(response["text"], ANSWER);
        let root = std::path::Path::new(&h.services.model_hub_db_path)
            .parent()
            .unwrap();
        assert_canary_absent(root, QUESTION);
        assert_canary_absent(root, ANSWER);
    }

    fn assert_canary_absent(root: &std::path::Path, canary: &str) {
        for entry in std::fs::read_dir(root).unwrap() {
            let entry = entry.unwrap();
            let kind = entry.file_type().unwrap();
            let path = entry.path();

            if kind.is_dir() {
                assert_canary_absent(&path, canary);
            } else if kind.is_file() {
                let bytes = std::fs::read(&path).unwrap();
                assert!(
                    !bytes
                        .windows(canary.len())
                        .any(|part| part == canary.as_bytes()),
                    "Privater Inhalt in {} gefunden",
                    path.display()
                );
            }
        }
    }
}
