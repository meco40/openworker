//! Personal and explicitly scoped Master WebChats.
//! The channels runtime owns messages and tools.
use std::sync::Arc;

use axum::extract::{Extension, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::Json;
use betaclaw_core::channels::messages::service::types::TOOL_APPROVAL_TTL_MS;
use betaclaw_core::master::feature_flags::is_master_system_persona_enabled;
use betaclaw_core::master::system_persona::ensure_master_persona;
use betaclaw_core::messages_store::types::{Conversation, CreateConversationInput};
use betaclaw_core::model_hub::repository::ModelHubRepository;
use betaclaw_core::model_hub::sqlite::SqliteModelHubRepository;
use betaclaw_core::model_hub::types::{PipelineModelEntry, PipelineStatus};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::support::{bad_request, server_error, user_or_401, ApiError, Reply};
use super::Services;
use crate::state::SharedState;

struct Scope {
    user: String,
    persona: String,
    profile: String,
    workspace: Option<String>,
}

async fn scope(
    services: &Services,
    state: &SharedState,
    headers: &HeaderMap,
    workspace_id: Option<String>,
) -> Result<Scope, ApiError> {
    let user = user_or_401(headers)?;
    if !is_master_system_persona_enabled(&services.env) {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "Master system persona is disabled.",
        ));
    }
    let persona = ensure_master_persona(Some(&user), &*services.personas.lock().await)
        .map_err(server_error)?;
    let profile = persona
        .model_hub_profile_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            services
                .env
                .get("MODEL_HUB_PROFILE_ID")
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("p1")
        .to_owned();

    let workspace = match workspace_id {
        None => None,
        Some(id) => {
            if id.is_empty() || id.trim() != id || id.chars().any(char::is_control) {
                return Err(bad_request("Ungültige Workspace-ID."));
            }
            let project = state
                .messages
                .lock()
                .await
                .get_project_by_id_or_slug(&persona.id, &user, &id)
                .map_err(server_error)?
                .filter(|project| {
                    project.id == id && project.user_id == user && project.persona_id == persona.id
                })
                .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Workspace nicht gefunden."))?;
            Some(project.id)
        }
    };
    Ok(Scope {
        user,
        persona: persona.id,
        profile,
        workspace,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ChatQuery {
    workspace_id: Option<String>,
    #[serde(default)]
    approvals_only: bool,
}

fn workspace_field<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    String::deserialize(deserializer).map(Some)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ModelEntry {
    id: String,
    provider_id: String,
    account_id: String,
    model_name: String,
}

struct AvailableModels {
    names: Vec<String>,
    entries: Vec<ModelEntry>,
}

impl AvailableModels {
    fn from_pipeline(profile: &str, pipeline: Vec<PipelineModelEntry>) -> Self {
        let mut names = Vec::new();
        let mut entries = Vec::new();
        for entry in pipeline {
            if entry.profile_id != profile || entry.status != PipelineStatus::Active {
                continue;
            }
            if !names.contains(&entry.model_name) {
                names.push(entry.model_name.clone());
            }
            entries.push(ModelEntry {
                id: entry.id,
                provider_id: entry.provider_id,
                account_id: entry.account_id,
                model_name: entry.model_name,
            });
        }
        Self { names, entries }
    }

    fn accepts(&self, choice: &str) -> bool {
        match choice.strip_prefix("fixed:") {
            Some(id) => {
                !id.trim().is_empty()
                    && self.entries.iter().filter(|entry| entry.id == id).count() == 1
            }
            None => choice.is_empty() || self.names.iter().any(|name| name == choice),
        }
    }
}

fn models(services: &Services, profile: &str) -> Result<AvailableModels, ApiError> {
    let pipeline = SqliteModelHubRepository::open(&services.model_hub_db_path)
        .and_then(|repo| repo.list_pipeline_models(profile))
        .map_err(server_error)?;
    Ok(AvailableModels::from_pipeline(profile, pipeline))
}

fn in_scope(c: &Conversation, scope: &Scope) -> bool {
    let prefix = if scope.workspace.is_some() {
        "master-project-"
    } else {
        "master-"
    };
    c.user_id == scope.user
        && c.persona_id.as_deref() == Some(scope.persona.as_str())
        && c.workspace_id == scope.workspace
        && c.channel_type == "WebChat"
        && c.external_chat_id
            .as_deref()
            .and_then(|id| id.strip_prefix(prefix))
            .is_some_and(|id| id.len() == 36 && uuid::Uuid::parse_str(id).is_ok())
}

pub(super) async fn list(
    State(state): State<SharedState>,
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    Query(query): Query<ChatQuery>,
) -> Reply {
    let scope = scope(&services, &state, &headers, query.workspace_id).await?;
    if query.approvals_only {
        let runtime = state.chat.get().ok_or_else(|| {
            ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "Chat nicht verfügbar.")
        })?;
        let pending = runtime.message_service.pending_web_approvals(&scope.user);
        let store = state.messages.lock().await;
        let mut approvals = Vec::new();
        for item in pending {
            let Some(thread) = store
                .get_conversation(&item.conversation_id, Some(&scope.user))
                .map_err(server_error)?
                .filter(|c| in_scope(c, &scope))
            else {
                continue;
            };
            // Return the normalized command the gate checked, never raw tool arguments.
            approvals.push(json!({
                "conversationId": thread.id, "title": thread.title,
                "token": item.token, "command": item.command,
                "toolId": item.tool_id, "toolFunctionName": item.tool_function_name,
                "expiresAt": item.created_at_ms + TOOL_APPROVAL_TTL_MS,
            }));
        }
        return Ok((
            [(axum::http::header::CACHE_CONTROL, "no-store")],
            Json(json!({"ok":true,"approvals":approvals})),
        )
            .into_response());
    }
    let conversations: Vec<_> = state
        .messages
        .lock()
        .await
        .list_scoped_master_chats(&scope.persona, &scope.user, scope.workspace.as_deref(), 100)
        .map_err(server_error)?
        .into_iter()
        .filter(|c| in_scope(c, &scope))
        .collect();
    let available = models(&services, &scope.profile)?;
    let projects = state
        .messages
        .lock()
        .await
        .list_projects_by_persona(&scope.persona, &scope.user)
        .map_err(server_error)?
        .into_iter()
        .map(|project| json!({"id":project.id,"name":project.name}))
        .collect::<Vec<_>>();
    Ok(Json(
        json!({"ok":true,"projects":projects,"workspaceId":scope.workspace, "personaId":scope.persona,"profileId":scope.profile,
        "conversations":conversations,"models":available.names,"entries":available.entries}),
    )
    .into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct NewChat {
    title: String,
    #[serde(default, deserialize_with = "workspace_field")]
    workspace_id: Option<String>,
}

pub(super) async fn create(
    State(state): State<SharedState>,
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    Json(input): Json<NewChat>,
) -> Reply {
    let scope = scope(&services, &state, &headers, input.workspace_id).await?;
    let title: String = input
        .title
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(72)
        .collect();
    if title.is_empty() {
        return Err(bad_request("title is required"));
    }
    let store = state.messages.lock().await;
    let conversation = match scope.workspace.as_deref() {
        Some(workspace) => store
            .create_master_project_chat(&scope.user, &scope.persona, workspace, &title)
            .map_err(server_error)?
            .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Workspace nicht gefunden."))?,
        None => {
            let external = format!("master-{}", uuid::Uuid::new_v4());
            store
                .create_conversation(&CreateConversationInput {
                    channel_type: "WebChat",
                    external_chat_id: Some(&external),
                    title: Some(&title),
                    user_id: Some(&scope.user),
                    persona_id: Some(&scope.persona),
                })
                .map_err(server_error)?
        }
    };
    Ok(Json(json!({"ok":true,"conversation":conversation})).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ModelChoice {
    conversation_id: String,
    model_override: String,
    #[serde(default, deserialize_with = "workspace_field")]
    workspace_id: Option<String>,
}

pub(super) async fn choose_model(
    State(state): State<SharedState>,
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    Json(input): Json<ModelChoice>,
) -> Reply {
    let scope = scope(&services, &state, &headers, input.workspace_id).await?;
    let choice = input.model_override.trim();
    let store = state.messages.lock().await;
    store
        .get_conversation(&input.conversation_id, Some(&scope.user))
        .map_err(server_error)?
        .filter(|c| in_scope(c, &scope))
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Master conversation not found"))?;
    if !choice.is_empty() && !models(&services, &scope.profile)?.accepts(choice) {
        if choice.starts_with("fixed:") {
            return Err(bad_request(
                "Der feste Modelleintrag ist in diesem Profil nicht aktiv oder nicht eindeutig.",
            ));
        }
        return Err(bad_request("Modell ist in diesem Profil nicht aktiv."));
    }
    let changed = store
        .update_master_model(
            &input.conversation_id,
            &scope.user,
            &scope.persona,
            scope.workspace.as_deref(),
            (!choice.is_empty()).then_some(choice),
        )
        .map_err(server_error)?;
    if !changed {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "Master conversation not found",
        ));
    }
    Ok(Json(json!({"ok":true})).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::families::master::test_support::{Harness, OWNER};
    use axum::http::Method;
    const PATH: &str = "/api/master/conversations";

    #[test]
    fn fixed_choices_require_one_active_entry_in_the_effective_profile() {
        let entry = |id: &str, profile: &str, status: PipelineStatus| PipelineModelEntry {
            id: id.into(),
            profile_id: profile.into(),
            account_id: format!("account-{id}"),
            provider_id: "openrouter".into(),
            model_name: "shared-model".into(),
            reasoning_effort: None,
            priority: 1,
            status,
            created_at: String::new(),
            updated_at: String::new(),
        };
        let available = AvailableModels::from_pipeline(
            "custom",
            vec![
                entry("a", "custom", PipelineStatus::Active),
                entry("b", "custom", PipelineStatus::Active),
                entry("offline", "custom", PipelineStatus::Offline),
                entry("limited", "custom", PipelineStatus::RateLimited),
                entry("foreign", "p1", PipelineStatus::Active),
            ],
        );
        assert_eq!(available.names, vec!["shared-model"]);
        assert_eq!(available.entries.len(), 2);
        assert!(available.accepts(""));
        assert!(available.accepts("shared-model"));
        assert!(available.accepts("fixed:a"));
        assert!(available.accepts("fixed:b"));
        for invalid in [
            "fixed:",
            "fixed:offline",
            "fixed:limited",
            "fixed:foreign",
            "fixed:removed",
            "fixed:shared-model",
            "fixed: a",
        ] {
            assert!(!available.accepts(invalid), "{invalid}");
        }
        let ambiguous = AvailableModels::from_pipeline(
            "custom",
            vec![
                entry("same", "custom", PipelineStatus::Active),
                entry("same", "custom", PipelineStatus::Active),
            ],
        );
        assert!(!ambiguous.accepts("fixed:same"));
    }

    #[tokio::test]
    async fn fixed_choice_is_persisted_and_revalidated_without_exposing_credentials() {
        let h = Harness::new();
        let (_, created) = h
            .send(Method::POST, PATH, Some(OWNER), Some(r#"{"title":"Fest"}"#))
            .await;
        let chat_id = &created["conversation"]["id"];
        let repo = SqliteModelHubRepository::open(&h.services.model_hub_db_path).unwrap();
        for (profile, account, priority) in [
            ("p1", "first", 1),
            ("p1", "second", 2),
            ("other", "foreign", 1),
        ] {
            repo.add_pipeline_model(betaclaw_core::model_hub::types::CreatePipelineModelInput {
                profile_id: profile.into(),
                account_id: account.into(),
                provider_id: "openrouter".into(),
                model_name: "shared-model".into(),
                reasoning_effort: None,
                priority,
            })
            .unwrap();
        }
        let (_, listed) = h.send(Method::GET, PATH, Some(OWNER), None).await;
        assert_eq!(listed["models"], json!(["shared-model"]));
        let entries = listed["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 2);
        let id = entries[1]["id"].as_str().unwrap();
        assert_ne!(entries[0]["id"], entries[1]["id"]);
        assert_eq!(
            entries[1],
            json!({
                "id":id,
                "providerId":"openrouter",
                "accountId":"second",
                "modelName":"shared-model"
            })
        );
        let patch =
            |choice: &str| json!({"conversationId":chat_id,"modelOverride":choice}).to_string();
        let fixed = format!("fixed:{id}");
        let (status, result) = h
            .send(Method::PATCH, PATH, Some(OWNER), Some(&patch(&fixed)))
            .await;
        assert_eq!(status, StatusCode::OK, "{result}");
        let foreign = repo.list_pipeline_models("other").unwrap();
        for invalid in [
            "fixed:".to_owned(),
            "fixed:removed".to_owned(),
            "fixed:shared-model".to_owned(),
            format!("fixed:{}", foreign[0].id),
        ] {
            assert_eq!(
                h.send(Method::PATCH, PATH, Some(OWNER), Some(&patch(&invalid)))
                    .await
                    .0,
                StatusCode::BAD_REQUEST,
                "{invalid}"
            );
        }
        repo.update_pipeline_model_status(id, PipelineStatus::Offline)
            .unwrap();
        assert_eq!(
            h.send(Method::PATCH, PATH, Some(OWNER), Some(&patch(&fixed)))
                .await
                .0,
            StatusCode::BAD_REQUEST
        );
        let (_, updated) = h.send(Method::GET, PATH, Some(OWNER), None).await;
        assert_eq!(updated["entries"], json!([entries[0]]));
        assert_eq!(updated["models"], json!(["shared-model"]));
        assert_eq!(updated["conversations"][0]["modelOverride"], fixed);
        assert_eq!(
            h.send(Method::PATCH, PATH, Some(OWNER), Some(&patch("")))
                .await
                .0,
            StatusCode::OK
        );
        let (_, cleared) = h.send(Method::GET, PATH, Some(OWNER), None).await;
        assert!(cleared["conversations"][0]["modelOverride"].is_null());
    }

    #[tokio::test]
    async fn private_chats_are_bound_to_the_authenticated_master() {
        let h = Harness::new();
        assert_eq!(
            h.send(Method::GET, PATH, None, None).await.0,
            StatusCode::UNAUTHORIZED
        );
        let (status, data) = h
            .send(
                Method::POST,
                PATH,
                Some(OWNER),
                Some(r#"{"title":"  Ein   Test "}"#),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{data}");
        let chat = &data["conversation"];
        assert_eq!(chat["title"], "Ein Test");
        let (_, own) = h.send(Method::GET, PATH, Some(OWNER), None).await;
        assert_eq!(own["conversations"][0], *chat);
        assert_eq!(own["personaId"], chat["personaId"]);
        let (status, other) = h.send(Method::GET, PATH, Some("second"), None).await;
        assert_eq!(status, StatusCode::OK, "{other}");
        assert_eq!(other["conversations"], json!([]));
        let patch = |name| json!({"conversationId":chat["id"],"modelOverride":name}).to_string();
        let repo = SqliteModelHubRepository::open(&h.services.model_hub_db_path).unwrap();
        repo.add_pipeline_model(betaclaw_core::model_hub::types::CreatePipelineModelInput {
            profile_id: "p1".into(),
            account_id: "test".into(),
            provider_id: "openrouter".into(),
            model_name: "test-model".into(),
            reasoning_effort: None,
            priority: 1,
        })
        .unwrap();
        assert_eq!(
            h.send(Method::PATCH, PATH, Some(OWNER), Some(&patch("test-model")))
                .await
                .0,
            StatusCode::OK
        );
        let (_, updated) = h.send(Method::GET, PATH, Some(OWNER), None).await;
        assert_eq!(updated["models"], json!(["test-model"]));
        assert_eq!(updated["conversations"][0]["modelOverride"], "test-model");
        assert_eq!(
            h.send(Method::PATCH, PATH, Some("second"), Some(&patch("")))
                .await
                .0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            h.send(Method::PATCH, PATH, Some(OWNER), Some(&patch("unknown")))
                .await
                .0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            h.send(Method::PATCH, PATH, Some(OWNER), Some(&patch("")))
                .await
                .0,
            StatusCode::OK
        );
    }

    #[tokio::test]
    async fn unknown_workspaces_cannot_create_list_or_modify_chats() {
        let h = Harness::new();
        let (status, created) = h
            .send(
                Method::POST,
                PATH,
                Some(OWNER),
                Some(r#"{"title":"Privat"}"#),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        let id = &created["conversation"]["id"];
        assert!(created["conversation"].get("workspaceId").is_none());

        let (status, _) = h
            .send(
                Method::GET,
                &format!("{PATH}?workspaceId=unknown"),
                Some(OWNER),
                None,
            )
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);

        let (status, _) = h
            .send(
                Method::POST,
                PATH,
                Some(OWNER),
                Some(r#"{"title":"Fremd","workspaceId":"unknown"}"#),
            )
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);

        let body = json!({
            "conversationId":id,
            "modelOverride":"",
            "workspaceId":"unknown"
        })
        .to_string();
        assert_eq!(
            h.send(Method::PATCH, PATH, Some(OWNER), Some(&body))
                .await
                .0,
            StatusCode::NOT_FOUND
        );

        let (_, listed) = h.send(Method::GET, PATH, Some(OWNER), None).await;
        assert_eq!(listed["conversations"], json!([created["conversation"]]));
    }

    #[tokio::test]
    async fn workspace_requests_keep_auth_and_reject_empty_ids() {
        let h = Harness::new();
        assert_eq!(
            h.send(
                Method::GET,
                &format!("{PATH}?workspaceId=unknown"),
                None,
                None,
            )
            .await
            .0,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            h.send(
                Method::POST,
                PATH,
                None,
                Some(r#"{"title":"Test","workspaceId":"unknown"}"#),
            )
            .await
            .0,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            h.send(
                Method::GET,
                &format!("{PATH}?workspaceId="),
                Some(OWNER),
                None,
            )
            .await
            .0,
            StatusCode::BAD_REQUEST
        );
        for workspace in ["", " ", " padded ", "a\nb"] {
            let body = json!({"title":"Test","workspaceId":workspace}).to_string();
            assert_eq!(
                h.send(Method::POST, PATH, Some(OWNER), Some(&body)).await.0,
                StatusCode::BAD_REQUEST
            );
        }
    }

    #[test]
    fn browser_cannot_supply_identity_paths_or_null_workspace() {
        for body in [
            json!({"title":"Test","workspaceCwd":"/tmp"}),
            json!({"title":"Test","workspaceId":null}),
            json!({"title":"Test","workspaceId":42}),
            json!({"title":"Test","personaId":"foreign"}),
            json!({"title":"Test","userId":"foreign"}),
        ] {
            assert!(serde_json::from_value::<NewChat>(body).is_err());
        }
        assert!(serde_json::from_value::<ModelChoice>(json!({
            "conversationId":"c1",
            "modelOverride":"",
            "workspaceCwd":"/tmp"
        }))
        .is_err());
        assert!(serde_json::from_value::<ModelChoice>(json!({
            "conversationId":"c1",
            "modelOverride":"",
            "workspaceId":null
        }))
        .is_err());
        assert!(serde_json::from_value::<ChatQuery>(json!({
            "workspaceId":"w1",
            "workspaceCwd":"/tmp"
        }))
        .is_err());
        assert!(serde_json::from_value::<NewChat>(json!({"title":"Privat"}))
            .unwrap()
            .workspace_id
            .is_none());
    }

    #[tokio::test]
    async fn disabled_master_does_not_create_chats() {
        let h = Harness::with_env(
            [("MASTER_SYSTEM_PERSONA_ENABLED".to_string(), "0".to_string())].into(),
        );
        assert_eq!(
            h.send(Method::POST, PATH, Some(OWNER), Some(r#"{"title":"test"}"#))
                .await
                .0,
            StatusCode::NOT_FOUND
        );
    }
}
