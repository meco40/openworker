use super::whatsapp::*;
use axum::http::{Method, StatusCode};

use super::*;
use crate::families::channels_wire::test_support::{
    assert_keys, harness, harness_on, harness_with, telegram_ok, FakeInbound, Harness, ScratchDir,
    ScriptedHttp,
};
use axum::http::{HeaderMap, HeaderValue};
use betaclaw_core::model_hub::http::{HttpError, HttpResponse};

const TELEGRAM_HEADER: &str = "x-telegram-bot-api-secret-token";

#[test]
fn a_whatsapp_message_needs_text_and_a_chat() {
    assert!(normalize_whatsapp(&json!({"from": "+49", "body": "  "})).is_none());
    let envelope = normalize_whatsapp(&json!({
        "from": "+49 123", "body": " hi ", "messageId": "m1", "senderName": "Ann"
    }))
    .expect("taken");
    assert_eq!(envelope.chat_id, "+49 123");
    assert_eq!(envelope.content, "hi");
    assert_eq!(envelope.message_id.as_deref(), Some("m1"));
    assert_eq!(envelope.sender_name.as_deref(), Some("Ann"));
}

#[test]
fn senders_are_normalised_before_the_allow_list_check() {
    assert_eq!(normalize_sender(" +49 123 "), "+49123");
    let env = betaclaw_core::channels::pairing::credentials::ChannelEnv::new();
    let allowed = vec!["+49123".to_string()];
    assert!(is_sender_allowed(&env, "+49 123", &allowed));
    assert!(!is_sender_allowed(&env, "+1", &allowed));
    assert!(!is_sender_allowed(&env, "", &allowed));
}

#[test]
fn the_fallback_id_is_stable_for_one_message() {
    let payload = json!({"chatId": "c", "body": "b", "timestamp": 5});
    assert_eq!(
        fallback_message_id(&payload, "default"),
        fallback_message_id(&payload, "default")
    );
    assert!(fallback_message_id(&payload, "default").starts_with("wa-auto-"));
}

#[tokio::test]
async fn a_telegram_webhook_without_any_secret_is_forbidden() {
    let scratch = ScratchDir::new();
    let h = harness(&scratch);

    let (status, body) = h
        .send_with_headers(
            Method::POST,
            "/api/channels/telegram/webhook",
            &[],
            Some("{\"update_id\":1}"),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"], "Forbidden");
}

#[tokio::test]
async fn a_telegram_webhook_with_the_wrong_secret_is_forbidden() {
    let scratch = ScratchDir::new();
    let h = harness(&scratch);
    h.services.env.set("TELEGRAM_WEBHOOK_SECRET", "s3cret");

    let (status, _, _) = h
        .raw(
            Method::POST,
            "/api/channels/telegram/webhook",
            &[(TELEGRAM_HEADER, "guess")],
            Some("{\"update_id\":1}"),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_telegram_webhook_with_the_right_secret_acknowledges_an_empty_update() {
    let scratch = ScratchDir::new();
    let h = harness(&scratch);
    h.services.env.set("TELEGRAM_WEBHOOK_SECRET", "s3cret");

    let (status, body) = h
        .send_with_headers(
            Method::POST,
            "/api/channels/telegram/webhook",
            &[(TELEGRAM_HEADER, "s3cret")],
            Some("{\"update_id\":1}"),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_keys(&body, &["ok"]);
    assert!(h.inbound.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn an_unknown_persona_bot_is_acknowledged_without_a_secret_check() {
    let scratch = ScratchDir::new();
    let h = harness(&scratch);

    let (status, body) = h
        .send(
            Method::POST,
            "/api/channels/telegram/bots/missing/webhook",
            None,
            Some("{\"update_id\":1}"),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["ok"], true);
}

#[tokio::test]
async fn a_persona_bot_checks_its_own_secret_and_dispatches_with_its_persona() {
    use betaclaw_core::personas::telegram_bots::{
        PersonaTelegramTransport, UpsertPersonaTelegramBotInput,
    };
    let scratch = ScratchDir::new();
    let h = harness(&scratch);
    h.services
        .bots
        .lock()
        .expect("bots")
        .upsert_bot(&UpsertPersonaTelegramBotInput {
            bot_id: "main".to_string(),
            persona_id: "persona-1".to_string(),
            token: "123:AAsecret".to_string(),
            webhook_secret: "bot-secret".to_string(),
            peer_name: None,
            transport: PersonaTelegramTransport::Webhook,
        })
        .expect("bot stored");
    let path = "/api/channels/telegram/bots/main/webhook";
    let update = "{\"update_id\":2,\"message\":{\"message_id\":9,\"from\":{\"id\":7,\"username\":\"ann\"},\"chat\":{\"id\":555,\"type\":\"private\"},\"text\":\"hallo\"}}";

    let (status, _, _) = h
        .raw(
            Method::POST,
            path,
            &[(TELEGRAM_HEADER, "wrong")],
            Some(update),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, body) = h
        .send_with_headers(
            Method::POST,
            path,
            &[(TELEGRAM_HEADER, "bot-secret")],
            Some(update),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["ok"], true);

    let calls = h.inbound.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].platform, ChannelType::Telegram);
    assert_eq!(calls[0].external_chat_id, "555");
    assert_eq!(calls[0].content, "hallo");
    assert_eq!(calls[0].sender_name.as_deref(), Some("ann"));
    assert_eq!(calls[0].external_msg_id.as_deref(), Some("9"));
    let conversation = h
        .services
        .db
        .get_or_create_conversation(ChannelType::Telegram.as_str(), "555")
        .expect("conversation");
    assert_eq!(conversation.persona_id.as_deref(), Some("persona-1"));
}

#[tokio::test]
async fn a_slack_challenge_is_echoed() {
    let scratch = ScratchDir::new();
    let h = harness(&scratch);
    h.services.env.set("SLACK_WEBHOOK_SECRET", "slack");

    let (status, body) = h
        .send_with_headers(
            Method::POST,
            "/api/channels/slack/webhook",
            &[("x-webhook-secret", "slack")],
            Some("{\"type\":\"url_verification\",\"challenge\":\"abc\"}"),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({"challenge": "abc"}));
}

#[tokio::test]
async fn a_slack_message_is_dispatched_and_a_bot_message_is_not() {
    let scratch = ScratchDir::new();
    let h = harness(&scratch);
    h.services.env.set("SLACK_WEBHOOK_SECRET", "slack");
    let path = "/api/channels/slack/webhook";
    let headers = [("x-webhook-secret", "slack")];

    let (status, _, _) = h
        .raw(
            Method::POST,
            path,
            &[("x-webhook-secret", "nope")],
            Some("{}"),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let bot = "{\"type\":\"event_callback\",\"event\":{\"type\":\"message\",\"subtype\":\"bot_message\",\"channel\":\"C1\",\"text\":\"echo\"}}";
    let (status, _) = h
        .send_with_headers(Method::POST, path, &headers, Some(bot))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(h.inbound.calls.lock().unwrap().is_empty());

    let message = "{\"type\":\"event_callback\",\"event\":{\"type\":\"message\",\"channel\":\"C1\",\"user\":\"U1\",\"text\":\"hi\",\"ts\":\"1.2\"}}";
    let (status, _) = h
        .send_with_headers(Method::POST, path, &headers, Some(message))
        .await;
    assert_eq!(status, StatusCode::OK);
    let calls = h.inbound.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].platform, ChannelType::Slack);
    assert_eq!(calls[0].external_chat_id, "C1");
    assert_eq!(calls[0].sender_name.as_deref(), Some("U1"));
    assert_eq!(calls[0].external_msg_id.as_deref(), Some("1.2"));
}

#[tokio::test]
async fn a_failed_slack_dispatch_still_answers_ok() {
    let scratch = ScratchDir::new();
    let h = harness_with(
        &scratch,
        FakeInbound {
            fail: true,
            ..FakeInbound::default()
        },
    );
    h.services.env.set("SLACK_WEBHOOK_SECRET", "slack");

    let (status, body) = h
        .send_with_headers(
            Method::POST,
            "/api/channels/slack/webhook",
            &[("x-webhook-secret", "slack")],
            Some("{\"type\":\"event_callback\",\"event\":{\"type\":\"message\",\"channel\":\"C1\",\"text\":\"hi\"}}"),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["ok"], true);
}

#[tokio::test]
async fn a_whatsapp_message_from_an_allowed_sender_is_dispatched_and_the_account_marked_connected()
{
    let scratch = ScratchDir::new();
    let h = harness(&scratch);
    h.services.env.set("WHATSAPP_WEBHOOK_SECRET", "bridge");
    h.services.env.set("WHATSAPP_ALLOW_FROM", "+49 123");
    let path = "/api/channels/whatsapp/webhook";
    let headers = [("x-webhook-secret", "bridge")];

    let (status, _, _) = h
        .raw(
            Method::POST,
            path,
            &[("x-webhook-secret", "bridge-wrong")],
            Some("{}"),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let stranger = "{\"from\":\"+1 999\",\"body\":\"spam\",\"messageId\":\"x1\"}";
    let (status, _) = h
        .send_with_headers(Method::POST, path, &headers, Some(stranger))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(h.inbound.calls.lock().unwrap().is_empty());

    let allowed =
        "{\"from\":\"+49 123\",\"body\":\"hi\",\"messageId\":\"m1\",\"senderName\":\"Ann\"}";
    let (status, _) = h
        .send_with_headers(Method::POST, path, &headers, Some(allowed))
        .await;
    assert_eq!(status, StatusCode::OK);
    let calls = h.inbound.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].platform, ChannelType::WhatsApp);
    assert_eq!(calls[0].external_chat_id, "+49 123");
    assert_eq!(calls[0].content, "hi");
    assert_eq!(calls[0].client_message_id.as_deref(), Some("m1"));
    assert_eq!(calls[0].sender_name.as_deref(), Some("Ann"));

    let accounts = betaclaw_core::channels::pairing::bridge_accounts::list_bridge_accounts(
        h.services.db.as_ref(),
        BridgeChannel::WhatsApp,
    )
    .expect("accounts");
    assert_eq!(accounts[0].pairing_status.as_deref(), Some("connected"));
}

#[tokio::test]
async fn a_whatsapp_webhook_with_a_non_json_body_is_acknowledged() {
    let scratch = ScratchDir::new();
    let h = harness(&scratch);

    let (status, body) = h
        .send(
            Method::POST,
            "/api/channels/whatsapp/webhook",
            None,
            Some("not json"),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["ok"], true);
}

#[test]
fn sha1_matches_the_published_vectors() {
    assert_eq!(sha1_hex(b""), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
    assert_eq!(sha1_hex(b"abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
    assert_eq!(
        sha1_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
        "84983e441c3bd26ebaae4aa1f95129e5e54670f1"
    );
}

/// The ids were computed by the TypeScript `buildFallbackMessageId` in Node.
#[test]
fn the_fallback_id_is_the_typescript_id_of_the_same_message() {
    let payload = json!({"chatId": "+49 123", "body": "hi", "timestamp": 1_700_000_000_000u64});
    assert_eq!(
        fallback_message_id(&payload, "default"),
        "wa-auto-46ff0ef8113bf91fe1acd4a67a669cd5537df312"
    );
    let zero = json!({"chatId": "c", "body": "b", "timestamp": 0});
    assert_eq!(
        fallback_message_id(&zero, "default"),
        "wa-auto-0daeee7a7fea46cc2a921c8aae795dd584fdeb90"
    );
    let text = json!({"from": "+1 9", "body": "ünï", "timestamp": "2026-10-11T10:00:00Z"});
    assert_eq!(
        fallback_message_id(&text, "acc-2"),
        "wa-auto-e1b1456b38bbdac70749cffcdeae31e4f9185262"
    );
}

/// A WhatsApp message from an allowed sender, carrying one remote attachment.
fn remote_media(url: &str) -> String {
    json!({
        "from": "+49 123",
        "body": "hi",
        "messageId": "m9",
        "attachment": {"name": "pic.txt", "type": "text/plain", "url": url},
    })
    .to_string()
}

fn whatsapp_harness(
    scratch: &ScratchDir,
    responses: Vec<Result<HttpResponse, HttpError>>,
) -> (Harness, Arc<ScriptedHttp>) {
    let transport = ScriptedHttp::with(responses);
    let h = harness_on(scratch, FakeInbound::default(), transport.clone());
    h.services.env.set("WHATSAPP_WEBHOOK_SECRET", "bridge");
    h.services.env.set("WHATSAPP_ALLOW_FROM", "+49 123");
    (h, transport)
}

async fn post_whatsapp(h: &Harness, payload: &str) -> StatusCode {
    let (status, _) = h
        .send_with_headers(
            Method::POST,
            "/api/channels/whatsapp/webhook",
            &[("x-webhook-secret", "bridge")],
            Some(payload),
        )
        .await;
    status
}

fn served_text(body: &str) -> Result<HttpResponse, HttpError> {
    let mut headers = HeaderMap::new();
    headers.insert(
        axum::http::header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    Ok(HttpResponse::new(StatusCode::OK, headers, body))
}

#[tokio::test]
async fn a_remote_attachment_is_fetched_through_the_guard_when_enabled() {
    let scratch = ScratchDir::new();
    let (h, transport) = whatsapp_harness(&scratch, vec![served_text("hallo!")]);
    h.services.env.set("WHATSAPP_WEBHOOK_FETCH_MEDIA", "true");
    h.services
        .env
        .set("WHATSAPP_WEBHOOK_MEDIA_ALLOWED_HOSTS", "93.184.216.34");

    let status = post_whatsapp(&h, &remote_media("http://93.184.216.34/pic.txt")).await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(transport.urls(), vec!["http://93.184.216.34/pic.txt"]);
    let calls = h.inbound.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1);
    let metadata = calls[0].attachment_metadata.clone().expect("metadata");
    assert_eq!(metadata["attachments"][0]["name"], "pic.txt");
    assert_eq!(metadata["attachments"][0]["size"], 6);
}

#[tokio::test]
async fn a_remote_attachment_on_a_private_address_is_skipped_without_a_request() {
    let scratch = ScratchDir::new();
    let (h, transport) = whatsapp_harness(&scratch, vec![]);
    h.services.env.set("WHATSAPP_WEBHOOK_FETCH_MEDIA", "true");
    h.services
        .env
        .set("WHATSAPP_WEBHOOK_MEDIA_ALLOWED_HOSTS", "127.0.0.1");

    let status = post_whatsapp(&h, &remote_media("http://127.0.0.1/pic.txt")).await;

    assert_eq!(status, StatusCode::OK);
    assert!(transport.requests().is_empty());
    let calls = h.inbound.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1, "the message is still dispatched");
    assert!(calls[0].attachment_metadata.is_none());
}

#[tokio::test]
async fn remote_media_stays_off_unless_the_flag_is_set() {
    let scratch = ScratchDir::new();
    let (h, transport) = whatsapp_harness(&scratch, vec![served_text("x")]);
    h.services
        .env
        .set("WHATSAPP_WEBHOOK_MEDIA_ALLOWED_HOSTS", "93.184.216.34");

    post_whatsapp(&h, &remote_media("http://93.184.216.34/pic.txt")).await;

    assert!(transport.requests().is_empty());
    assert!(h.inbound.calls.lock().unwrap()[0]
        .attachment_metadata
        .is_none());
}

#[tokio::test]
async fn a_chatdelete_from_a_paired_chat_is_run_by_the_gateway() {
    let scratch = ScratchDir::new();
    let transport = ScriptedHttp::with(vec![telegram_ok(77)]);
    let h = harness_on(&scratch, FakeInbound::default(), transport.clone());
    h.services.env.set("TELEGRAM_WEBHOOK_SECRET", "s3cret");
    h.services.env.set("TELEGRAM_BOT_TOKEN", "1:t");
    h.services
        .db
        .set_credential("telegram", "pairing_status", "connected");
    h.services
        .db
        .set_credential("telegram", "paired_chat_id", "555");
    let update = "{\"update_id\":5,\"message\":{\"message_id\":12,\"from\":{\"id\":7,\"username\":\"ann\"},\"chat\":{\"id\":555,\"type\":\"private\"},\"text\":\"/chatdelete\"}}";

    let (status, body) = h
        .send_with_headers(
            Method::POST,
            "/api/channels/telegram/webhook",
            &[(TELEGRAM_HEADER, "s3cret")],
            Some(update),
        )
        .await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["ok"], true);
    assert!(h.inbound.calls.lock().unwrap().is_empty());
    assert!(transport.urls()[0].ends_with("/sendMessage"));
    assert!(transport.requests()[0]
        .body
        .clone()
        .unwrap_or_default()
        .contains("Nothing to delete."));
}
