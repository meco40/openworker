//! The model seam of the Master runtime: [`MasterModelDispatch`] over the Model Hub
//! chat.
//!
//! Port of `getModelHubService().dispatchWithFallback(profileId,
//! getModelHubEncryptionKey(), request)`, which the planner (`executionPlan.ts:72-105`)
//! and the code generator call. The key is resolved inside [`ModelHubDispatch`], so a
//! missing key is an `Err`, and the callers already treat every `Err` as a fallback.
//!
//! The Model Hub database is opened per call, as the personas and voice routes do.
//! The chat runs through [`drive_sync`], because the seam is synchronous.

use std::sync::Arc;

use betaclaw_core::master::execution::runtime::execution_plan::{
    MasterModelDispatch, MasterModelRequest, MasterModelResponse,
};
use betaclaw_core::model_hub::env::EnvOverrides;
use betaclaw_core::model_hub::http::HttpTransport;
use betaclaw_core::model_hub::openai_compatible::NOOP_ATTACHMENT_STORE;
use betaclaw_core::model_hub::runtime::get_model_hub_encryption_key;
use betaclaw_core::model_hub::service::gateway::NoopObserver;
use betaclaw_core::model_hub::service::refresh::NoCodexRefresh;
use betaclaw_core::model_hub::service::types::DispatchWithFallbackOptions;
use betaclaw_core::model_hub::service::{ModelHubService, ServiceDependencies};
use betaclaw_core::model_hub::sqlite::SqliteModelHubRepository;
use betaclaw_core::model_hub::types::{
    GatewayAuditContext, GatewayAuditKind, GatewayMessage, GatewayRequest, GatewayRole,
};
use betaclaw_core::world_model::db::drive_sync;
use serde_json::Value;

use super::roles;

/// The Model Hub dispatch behind the planner and the code generator.
pub struct ModelHubDispatch {
    db_path: String,
    transport: Arc<dyn HttpTransport + Send + Sync>,
    env: EnvOverrides,
}

impl ModelHubDispatch {
    pub fn new(
        db_path: impl Into<String>,
        transport: Arc<dyn HttpTransport + Send + Sync>,
        env: EnvOverrides,
    ) -> Self {
        Self {
            db_path: db_path.into(),
            transport,
            env,
        }
    }
}

impl MasterModelDispatch for ModelHubDispatch {
    fn research_enabled(
        &self,
        runtime: &betaclaw_core::master::runtime_persona::MasterRuntimePersonaConfig,
    ) -> bool {
        roles::research_enabled(
            &self.db_path,
            &runtime.user_id,
            &runtime.persona_id,
            &runtime.model_hub_profile_id,
        )
    }

    fn dispatch_with_fallback(
        &self,
        profile_id: &str,
        request: &MasterModelRequest,
    ) -> Result<MasterModelResponse, String> {
        if let Some(context) = &request.model_context {
            let (_, _, role) = context
                .scope(profile_id)
                .ok_or_else(|| "Invalid Master model context.".to_owned())?;
            use betaclaw_core::master::execution::runtime::execution_plan::MasterModelRole;
            let expected_kind = match role {
                MasterModelRole::Planning => "worker_planner",
                MasterModelRole::Code | MasterModelRole::Subagent => "worker_executor",
            };
            if request.audit_context.get("kind").and_then(Value::as_str) != Some(expected_kind) {
                return Err("Master role does not match the execution context.".into());
            }
        }

        let gateway = gateway_request(request)?;
        let key = get_model_hub_encryption_key(&self.env).map_err(|error| error.to_string())?;
        let repository =
            SqliteModelHubRepository::open(&self.db_path).map_err(|error| error.to_string())?;
        let selected = match &request.model_context {
            Some(context) => roles::resolve(
                &self.db_path,
                &repository,
                profile_id,
                context,
                request.preferred_model_id.as_deref(),
            )?,
            None => request.preferred_model_id.clone(),
        };
        let preference = normalize_preference(selected.as_deref())?
            .map(DispatchWithFallbackOptions::with_model_override);
        let codex = NoCodexRefresh;
        let service = ModelHubService::new(
            &repository,
            ServiceDependencies {
                transport: &*self.transport,
                attachments: &NOOP_ATTACHMENT_STORE,
                observer: &NoopObserver,
                env: &self.env,
                codex: &codex,
            },
        );
        let response = match drive_sync(service.dispatch_with_fallback(
            profile_id,
            &key,
            &gateway,
            preference.as_ref(),
        )) {
            Ok(outcome) => outcome.map_err(|error| error.to_string())?,
            Err(error) => return Err(error.into_message()),
        };
        Ok(MasterModelResponse {
            ok: response.ok,
            error: response.error,
            text: response.text,
        })
    }
}

fn normalize_preference(preference: Option<&str>) -> Result<Option<&str>, String> {
    let Some(value) = preference else {
        return Ok(None);
    };
    let value = value.trim();
    if value.is_empty() {
        return Ok(None);
    }
    if let Some(entry_id) = value.strip_prefix("fixed:") {
        if entry_id.is_empty() || entry_id.chars().any(char::is_whitespace) {
            return Err("Invalid fixed model entry.".to_string());
        }
    }
    Ok(Some(value))
}

/// The `dispatchWithFallback` request of `executionPlan.ts:75-104` as a gateway request.
/// The service resolves the preference against the profile's pipeline.
fn gateway_request(request: &MasterModelRequest) -> Result<GatewayRequest, String> {
    let messages = request
        .messages
        .iter()
        .map(|message| {
            let role = match message.role.as_str() {
                "system" => GatewayRole::System,
                "user" => GatewayRole::User,
                "assistant" => GatewayRole::Assistant,
                other => return Err(format!("Unsupported message role: {other}")),
            };
            Ok(GatewayMessage::new(role, message.content.clone()))
        })
        .collect::<Result<Vec<_>, String>>()?;
    let kind = serde_json::from_value::<GatewayAuditKind>(
        request
            .audit_context
            .get("kind")
            .cloned()
            .unwrap_or(Value::Null),
    )
    .map_err(|error| error.to_string())?;
    let text_of = |key: &str| {
        request
            .audit_context
            .get(key)
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    Ok(GatewayRequest {
        model: String::new(),
        messages,
        max_tokens: Some(request.max_tokens),
        temperature: Some(request.temperature),
        reasoning_effort: None,
        stream: None,
        system_instruction: None,
        tools: None,
        response_mime_type: None,
        response_format: None,
        audit_context: Some(GatewayAuditContext {
            kind,
            conversation_id: None,
            turn_seq: None,
            memory_context: None,
            task_id: text_of("taskId"),
            step_id: text_of("stepId"),
            node_id: None,
        }),
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use betaclaw_core::master::execution::runtime::execution_plan::{
        MasterModelContext, MasterModelDispatch, MasterModelMessage, MasterModelRequest,
        MasterModelRole,
    };
    use betaclaw_core::master::runtime_persona::MasterRuntimePersonaConfig;
    use betaclaw_core::model_hub::env::EnvOverrides;
    use betaclaw_core::model_hub::http::HttpTransport;
    use betaclaw_core::model_hub::types::GatewayAuditKind;
    use serde_json::json;

    use super::{gateway_request, normalize_preference, ModelHubDispatch};
    use crate::model_hub_transport::ReqwestTransport;

    fn request(role: &str) -> MasterModelRequest {
        MasterModelRequest {
            model_context: None,
            preferred_model_id: None,
            messages: vec![MasterModelMessage {
                role: role.to_string(),
                content: "Contract:\nwrite a note".to_string(),
            }],
            temperature: 0.2,
            max_tokens: 500,
            audit_context: json!({ "kind": "worker_executor", "taskId": "run-1", "stepId": "step-1" }),
        }
    }

    #[test]
    fn routing_preserves_fixed_entries_and_keeps_tools_disabled() {
        let mut request = request("user");
        assert_eq!(normalize_preference(None).unwrap(), None);
        for preference in ["deepseek/deepseek-chat", "fixed:account-entry-42"] {
            request.preferred_model_id = Some(preference.to_owned());
            assert_eq!(
                normalize_preference(request.preferred_model_id.as_deref()).unwrap(),
                Some(preference)
            );
            let gateway = gateway_request(&request).expect("gateway request");
            assert!(gateway.tools.is_none());
            assert!(gateway.model.is_empty());
        }
    }

    #[test]
    fn malformed_fixed_preferences_never_become_automatic() {
        for preference in ["fixed:", "fixed: ", "fixed:bad id"] {
            assert!(normalize_preference(Some(preference)).is_err());
        }
    }

    fn runtime() -> MasterRuntimePersonaConfig {
        MasterRuntimePersonaConfig {
            user_id: "private-user-42".into(),
            persona_id: "private-persona-42".into(),
            model_hub_profile_id: "own-profile".into(),
            preferred_model_id: None,
            system_instruction: None,
            allowed_tool_function_names: vec![],
        }
    }

    #[test]
    fn foreign_context_is_rejected_before_key_or_database_access() {
        let dir = std::env::temp_dir().join(format!("model-{}", uuid::Uuid::new_v4()));
        let path = dir.join("model-hub.db");
        let dispatch = ModelHubDispatch::new(
            path.to_string_lossy().into_owned(),
            Arc::new(ReqwestTransport::new()),
            EnvOverrides::new()
                .with("MODEL_HUB_ENCRYPTION_KEY", "")
                .with("NODE_ENV", "production"),
        );
        let mut req = request("user");
        req.model_context = Some(MasterModelContext::from_runtime(
            &runtime(),
            MasterModelRole::Code,
        ));
        let error = dispatch
            .dispatch_with_fallback("foreign-profile", &req)
            .unwrap_err();
        assert_eq!(error, "Invalid Master model context.");

        req.model_context = Some(MasterModelContext::from_runtime(
            &runtime(),
            MasterModelRole::Planning,
        ));
        let error = dispatch
            .dispatch_with_fallback("own-profile", &req)
            .unwrap_err();
        assert_eq!(error, "Master role does not match the execution context.");
        assert!(!path.exists());
    }

    #[test]
    fn internal_identity_is_not_forwarded_to_the_gateway() {
        let mut req = request("user");
        let original = gateway_request(&req).unwrap();
        req.model_context = Some(MasterModelContext::from_runtime(
            &runtime(),
            MasterModelRole::Code,
        ));
        let routed = gateway_request(&req).unwrap();
        assert_eq!(routed.messages.len(), original.messages.len());
        assert_eq!(routed.messages[0].content, original.messages[0].content);
        let audit = routed.audit_context.unwrap();
        assert_eq!(audit.task_id.as_deref(), Some("run-1"));
        assert_eq!(audit.step_id.as_deref(), Some("step-1"));
        assert!(audit.conversation_id.is_none());
        assert!(audit.memory_context.is_none());
        assert!(routed.system_instruction.is_none());
        assert!(routed.tools.is_none());
    }

    #[test]
    fn the_request_keeps_roles_and_the_audit_identity() {
        let gateway = gateway_request(&request("user")).expect("maps");
        assert_eq!(gateway.messages.len(), 1);
        assert_eq!(gateway.max_tokens, Some(500));
        let audit = gateway.audit_context.expect("audit context");
        assert!(matches!(audit.kind, GatewayAuditKind::WorkerExecutor));
        assert_eq!(audit.task_id.as_deref(), Some("run-1"));
        assert_eq!(audit.step_id.as_deref(), Some("step-1"));
    }

    #[test]
    fn an_unknown_role_is_rejected_before_any_dispatch() {
        let error = gateway_request(&request("tool")).expect_err("unknown role");
        assert_eq!(error, "Unsupported message role: tool");
    }

    #[test]
    fn a_missing_key_is_an_error_so_the_planner_falls_back() {
        let dir = std::env::temp_dir().join(format!("model-{}", uuid::Uuid::new_v4().simple()));
        let transport: Arc<dyn HttpTransport + Send + Sync> = Arc::new(ReqwestTransport::new());
        let dispatch = ModelHubDispatch::new(
            dir.join("model-hub.db").to_string_lossy().into_owned(),
            transport,
            EnvOverrides::new()
                .with("MODEL_HUB_ENCRYPTION_KEY", "")
                .with("NODE_ENV", "production"),
        );
        let error = dispatch
            .dispatch_with_fallback("profile-1", &request("user"))
            .expect_err("no key");
        assert!(error.contains("MODEL_HUB_ENCRYPTION_KEY"), "{error}");
    }

    #[test]
    fn an_empty_pipeline_answers_a_failed_response_without_error() {
        let dir = std::env::temp_dir().join(format!("model-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).expect("scratch dir");
        let transport: Arc<dyn HttpTransport + Send + Sync> = Arc::new(ReqwestTransport::new());
        let dispatch = ModelHubDispatch::new(
            dir.join("model-hub.db").to_string_lossy().into_owned(),
            transport,
            EnvOverrides::new().with("MODEL_HUB_ENCRYPTION_KEY", "a".repeat(32)),
        );
        let outcome = dispatch.dispatch_with_fallback("profile-1", &request("user"));
        let _ = std::fs::remove_dir_all(&dir);
        let response = outcome.expect("dispatch runs");
        assert!(!response.ok);
        assert_eq!(
            response.error.as_deref(),
            Some("No active models in pipeline.")
        );
    }
}
