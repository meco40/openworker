//! Exercise the real Master -> WebChat -> Model Hub chain without a listener or provider.
//! A separate test executable isolates the process environment and default SQLite paths.
use axum::{body::Body, http::Request, Extension, Router};
use betaclaw_core::config::GatewayConfig;
use betaclaw_core::model_hub::repository::ModelHubRepository;
use betaclaw_core::model_hub::sqlite::SqliteModelHubRepository;
use betaclaw_core::model_hub::types::CreatePipelineModelInput;
use betaclaw_gateway::families::{channels_wire, master};
use betaclaw_gateway::state::GatewayRuntime;
use serde_json::{json, Value};
use std::{env, fs, path::PathBuf};
use tower::ServiceExt;

struct Sandbox {
    original: PathBuf,
    scratch: PathBuf,
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        env::set_current_dir(&self.original).unwrap();
        let _ = fs::remove_dir_all(&self.scratch);
    }
}

async fn request(app: &Router, method: &str, path: &str, body: Value) -> Value {
    let req = Request::builder()
        .method(method)
        .uri(path)
        .header("x-betaclaw-user-id", "master-owner")
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = app.clone().oneshot(req).await.unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let result: Value = serde_json::from_slice(&bytes).unwrap();
    assert!(
        status.is_success() && result["ok"] == true,
        "{status}: {result}"
    );
    result
}

#[tokio::test]
async fn master_turn_uses_the_selected_model_and_persists_both_messages() {
    let dir = Sandbox {
        original: env::current_dir().unwrap(),
        scratch: env::temp_dir().join(format!("master-chat-{}", uuid::Uuid::new_v4())),
    };
    fs::create_dir(&dir.scratch).unwrap();
    env::set_current_dir(&dir.scratch).unwrap();
    // Inherited store paths must never redirect this test to an existing installation.
    for (name, _) in env::vars_os() {
        let key = name.to_string_lossy();
        if key.ends_with("_DB_PATH")
            || key.ends_with("_ROOT_PATH")
            || key.ends_with("_DATABASE_URL")
        {
            env::remove_var(name);
        }
    }
    env::set_var("WORKSPACE_ROOT", &dir.scratch);
    env::remove_var("MODEL_HUB_ENCRYPTION_KEY");
    env::set_var("NODE_ENV", "test");
    env::set_var("MODEL_HUB_TEST_MODE", "1");
    env::set_var("MODEL_HUB_PROFILE_ID", "master-profile");
    env::set_var("MASTER_SYSTEM_PERSONA_ENABLED", "1");
    env::set_var("WORLD_MODEL_ENABLED", "false");
    let state = GatewayRuntime::init_state(GatewayConfig::from_env().unwrap()).unwrap();
    let repo = SqliteModelHubRepository::open(&state.master.model_hub_db_path).unwrap();
    repo.add_pipeline_model(CreatePipelineModelInput {
        profile_id: "master-profile".into(),
        account_id: "fixture".into(),
        provider_id: "openrouter".into(),
        model_name: "master-choice".into(),
        reasoning_effort: None,
        priority: 1,
    })
    .unwrap();
    let app = master::router()
        .merge(channels_wire::router())
        .merge(betaclaw_gateway::routes::messages::router())
        .layer(Extension(state.master.clone()))
        .layer(Extension(state.channels.get().unwrap().clone()))
        .with_state(state.clone());
    let path = "/api/master/conversations";
    let created = request(&app, "POST", path, json!({"title":"Test"})).await;
    let chat = &created["conversation"];
    let id = chat["id"].as_str().unwrap();
    let listed = request(&app, "GET", path, Value::Null).await;
    assert_eq!(listed["profileId"], "master-profile");
    assert_eq!(listed["models"], json!(["master-choice"]));
    let entries = listed["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    let entry_id = entries[0]["id"].as_str().unwrap();
    assert_eq!(
        entries[0],
        json!({
            "id":entry_id,
            "providerId":"openrouter",
            "accountId":"fixture",
            "modelName":"master-choice"
        })
    );
    let fixed = format!("fixed:{entry_id}");
    request(
        &app,
        "PATCH",
        path,
        json!({"conversationId":id,"modelOverride":fixed}),
    )
    .await;
    let selected = request(&app, "GET", path, Value::Null).await;
    assert_eq!(selected["conversations"][0]["modelOverride"], fixed);
    request(
        &app,
        "PATCH",
        path,
        json!({"conversationId":id,"modelOverride":""}),
    )
    .await;
    let automatic = request(&app, "GET", path, Value::Null).await;
    assert!(automatic["conversations"][0]["modelOverride"].is_null());
    request(
        &app,
        "PATCH",
        path,
        json!({"conversationId":id,"modelOverride":"master-choice"}),
    )
    .await;
    let reply=request(&app,"POST","/api/channels/messages",json!({
        "conversationId":id, "personaId":chat["personaId"], "content":"Hallo Master", "clientMessageId":uuid::Uuid::new_v4().to_string()
    })).await;
    assert_eq!(reply["userMessage"]["conversationId"], id);
    let agent = &reply["agentMessage"];
    assert_eq!(agent["conversationId"], id);
    assert_eq!(agent["role"], "agent");
    assert_eq!(agent["content"], "[test-mode:master-profile] Hallo Master");
    let metadata: Value = serde_json::from_str(agent["metadata"].as_str().unwrap()).unwrap();
    assert_eq!(metadata["model"], "master-choice", "{metadata}");
    let history = request(
        &app,
        "GET",
        &format!("/api/channels/messages?conversationId={id}"),
        Value::Null,
    )
    .await;
    assert_eq!(history["messages"], json!([reply["userMessage"], agent]));
}
