//! Port of `app/api/channels/telegram/webhook/route.ts`,
//! `app/api/channels/telegram/bots/[botId]/webhook/route.ts`,
//! `app/api/channels/slack/webhook/route.ts` and
//! `app/api/channels/whatsapp/webhook/route.ts`.
//!
//! The providers retry on any answer other than 200, so these routes answer 200
//! after a failure as the TypeScript routes do. A rejected secret is the one
//! answer that is not 200 (403).

use std::collections::HashMap;
use std::sync::{Arc, PoisonError};

use axum::body::Bytes;
use axum::extract::{Extension, Path, Query, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use betaclaw_core::channels::adapters::telegram::types::TelegramUpdate;
use betaclaw_core::channels::messages::service::inbound::handle_inbound::{
    InboundOptions, InboundParams,
};
use betaclaw_core::channels::pairing::bridge_accounts::{
    read_bridge_account_allow_from, resolve_bridge_account_id_from_request,
    resolve_bridge_account_secret, scope_bridge_external_chat_id, upsert_bridge_account,
    BridgeAccountUpsert, BridgeChannel,
};
use betaclaw_core::channels::pairing::credentials::{ChannelCredentialStore, ChannelEnv};
use betaclaw_core::channels::pairing::telegram_inbound::TelegramBotContext;
use betaclaw_core::messages_store::types::ChannelType;
use betaclaw_core::model_hub::http::{HttpRequest, HttpTransport};
use betaclaw_core::net_guard::ssrf_guard::{
    fetch_with_ssrf_guard, parse_http_url, Host, SystemResolver,
};
use chrono::Utc;
use serde_json::{json, Value};

use super::attachments::{metadata_for, IncomingAttachment, MAX_ATTACHMENT_BYTES};
use super::webhook_auth::{verify_shared_secret, verify_telegram_webhook};
use super::{forbidden, ok_response, redact_bot_tokens, Services};
use crate::state::SharedState;

mod agent_completion;
mod whatsapp;

use agent_completion::{agent_completion_get, agent_completion_post};
use whatsapp::ingest_whatsapp;

pub fn router() -> Router<SharedState> {
    Router::new()
        .route("/api/channels/telegram/webhook", post(telegram_webhook))
        .route(
            "/api/channels/telegram/bots/{botId}/webhook",
            post(telegram_bot_webhook),
        )
        .route("/api/channels/slack/webhook", post(slack_webhook))
        .route("/api/channels/whatsapp/webhook", post(whatsapp_webhook))
        .route(
            "/api/webhooks/agent-completion",
            axum::routing::get(agent_completion_get).post(agent_completion_post),
        )
}

/// `POST /api/channels/telegram/webhook`.
async fn telegram_webhook(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let secret = services
        .db
        .get_credential("telegram", "webhook_secret")
        .filter(|value| !value.is_empty())
        .or_else(|| services.env.get("TELEGRAM_WEBHOOK_SECRET"))
        .unwrap_or_default();
    if !verify_telegram_webhook(&headers, &secret, &services.env) {
        return forbidden();
    }

    let update: TelegramUpdate = match serde_json::from_slice(&body) {
        Ok(update) => update,
        Err(error) => {
            tracing::warn!(%error, "Telegram webhook body is not an update");
            return ok_response();
        }
    };
    if update.message.is_none() && update.callback_query.is_none() {
        return ok_response();
    }
    if let Err(error) = services
        .pairing
        .process_telegram_update(&update, None)
        .await
    {
        tracing::error!(error = %redact_bot_tokens(&error.0), "Telegram webhook error");
    }
    ok_response()
}

/// `POST /api/channels/telegram/bots/{botId}/webhook`: a persona-bound bot. The
/// bot must exist and be active, and its own secret is checked.
async fn telegram_bot_webhook(
    Extension(services): Extension<Arc<Services>>,
    Path(bot_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let lookup = services
        .bots
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get_bot(&bot_id);
    let bot = match lookup {
        Ok(Some(bot)) if bot.active => bot,
        Ok(_) => return ok_response(),
        Err(error) => {
            tracing::error!(%error, "Persona bot lookup failed");
            return ok_response();
        }
    };
    if !verify_telegram_webhook(&headers, &bot.webhook_secret, &services.env) {
        return forbidden();
    }

    let update: TelegramUpdate = match serde_json::from_slice(&body) {
        Ok(update) => update,
        Err(error) => {
            tracing::warn!(%error, "Persona bot webhook body is not an update");
            return ok_response();
        }
    };
    if update.message.is_none() && update.callback_query.is_none() {
        return ok_response();
    }
    let context = TelegramBotContext {
        bot_id: bot.bot_id.clone(),
        persona_id: bot.persona_id.clone(),
        token: bot.token.clone(),
    };
    if let Err(error) = services
        .pairing
        .process_telegram_update(&update, Some(&context))
        .await
    {
        tracing::error!(error = %redact_bot_tokens(&error.0), "Persona bot webhook error");
    }
    ok_response()
}

/// `POST /api/channels/slack/webhook`. The URL verification answers the challenge;
/// a plain message is dispatched, bot messages and empty events are ignored.
async fn slack_webhook(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let secret = services.env.get("SLACK_WEBHOOK_SECRET").unwrap_or_default();
    if !verify_shared_secret(&headers, &secret, &services.env) {
        return forbidden();
    }
    let Ok(payload) = serde_json::from_slice::<Value>(&body) else {
        return ok_response();
    };

    let kind = payload.get("type").and_then(Value::as_str);
    if kind == Some("url_verification") {
        if let Some(challenge) = payload.get("challenge").and_then(Value::as_str) {
            if !challenge.is_empty() {
                return Json(json!({ "challenge": challenge })).into_response();
            }
        }
    }

    let Some(event) = payload.get("event") else {
        return ok_response();
    };
    let event_text = |key: &str| event.get(key).and_then(Value::as_str);
    if kind != Some("event_callback")
        || event_text("type") != Some("message")
        || event_text("subtype") == Some("bot_message")
    {
        return ok_response();
    }
    let Some(channel) = event_text("channel").filter(|value| !value.is_empty()) else {
        return ok_response();
    };
    let Some(text) = event_text("text").filter(|value| !value.trim().is_empty()) else {
        return ok_response();
    };
    let sender = event_text("user")
        .filter(|value| !value.is_empty())
        .unwrap_or("Slack User");

    let params = InboundParams {
        platform: ChannelType::Slack,
        external_chat_id: channel.to_string(),
        content: text.to_string(),
        sender_name: Some(sender.to_string()),
        external_msg_id: event_text("ts").map(str::to_string),
        user_id: None,
        client_message_id: None,
        attachment_metadata: None,
        on_stream_delta: None,
        opts: InboundOptions::default(),
    };
    if let Err(error) = services.inbound.handle_inbound(params).await {
        tracing::error!(error = %error, "Slack webhook dispatch failed");
    }
    ok_response()
}

/// `POST /api/channels/whatsapp/webhook`: a bridge message. The account comes from
/// the body, the `x-betaclaw-account-id` header or the `accountId` query value, in
/// that order. Its secret and allow list decide whether the message is taken.
async fn whatsapp_webhook(
    State(state): State<SharedState>,
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    let Ok(payload) = serde_json::from_slice::<Value>(&body) else {
        return ok_response();
    };
    let body_account = payload
        .get("accountId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty());
    let header_account = headers
        .get("x-betaclaw-account-id")
        .and_then(|value| value.to_str().ok());
    let query_account = query.get("accountId").map(String::as_str);
    let Ok(account) =
        resolve_bridge_account_id_from_request(body_account, header_account, query_account)
    else {
        return ok_response();
    };

    let Ok(secret) = resolve_bridge_account_secret(
        services.db.as_ref(),
        &services.env,
        BridgeChannel::WhatsApp,
        Some(account.as_str()),
    ) else {
        return ok_response();
    };
    if !verify_shared_secret(&headers, &secret, &services.env) {
        return forbidden();
    }

    if let Err(error) = ingest_whatsapp(&state, &services, &payload, &account).await {
        tracing::error!(error = %error, "WhatsApp webhook dispatch failed");
    }
    ok_response()
}

fn env_flag(env: &ChannelEnv, name: &str) -> bool {
    env.get(name).as_deref() == Some("true")
}

fn text_of<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
}

fn trimmed_text(value: &Value, key: &str) -> Option<String> {
    text_of(value, key)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn non_empty_text(value: &Value, key: &str) -> Option<String> {
    text_of(value, key).map(str::to_string)
}

#[cfg(test)]
mod tests;
