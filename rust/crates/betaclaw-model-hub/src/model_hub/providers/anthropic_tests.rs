use std::sync::{Arc, Mutex};

use http::{HeaderMap, StatusCode};

use super::*;
use crate::model_hub::env::EnvOverrides;
use crate::model_hub::http::{AbortSignal, HttpResponse, HttpTransport, UnreachableTransport};
use crate::model_hub::openai_compatible::NOOP_ATTACHMENT_STORE;
use crate::model_hub::provider_catalog::find_provider;
use crate::model_hub::repository::encrypted_secret_input;
use crate::model_hub::tests::StubAttachmentStore;
use crate::model_hub::types::{
    GatewayMessageAttachment, ProviderAccountRecord, ProviderAuthMethod,
};

/// A key-shaped string. The adapter sends it verbatim in `x-api-key` — unlike the
/// OpenAI-compatible layer it never runs `normalizeBearerSecret`.
const SECRET: &str = "sk-ant-api03-not-a-real-key";

/// Records every request and replays one canned response.
struct StubTransport {
    response: HttpResponse,
    seen: Mutex<Vec<HttpRequest>>,
}

impl StubTransport {
    fn new(response: HttpResponse) -> Arc<Self> {
        Arc::new(Self {
            response,
            seen: Mutex::new(Vec::new()),
        })
    }
}

impl HttpTransport for StubTransport {
    fn send<'a>(&'a self, request: HttpRequest) -> BoxFuture<'a, Result<HttpResponse, HttpError>> {
        self.seen.lock().expect("lock").push(request.clone());
        let response = self.response.clone();
        Box::pin(async move { Ok(response) })
    }
}

fn call<'a>(
    transport: &'a dyn HttpTransport,
    store: &'a dyn AttachmentStore,
    env: &'a EnvOverrides,
) -> ProviderCall<'a> {
    ProviderCall {
        transport,
        attachments: store,
        env,
    }
}

fn context(secret: &str) -> ProviderExecutionContext {
    ProviderExecutionContext {
        provider: find_provider("anthropic")
            .expect("anthropic is in the catalog")
            .clone(),
        account: ProviderAccountRecord {
            id: "acc-1".to_string(),
            provider_id: "anthropic".to_string(),
            label: "anthropic".to_string(),
            auth_method: ProviderAuthMethod::ApiKey,
            secret_masked: "****".to_string(),
            has_refresh_token: false,
            created_at: "2026-01-01T00:00:00.000Z".to_string(),
            updated_at: "2026-01-01T00:00:00.000Z".to_string(),
            last_check_at: None,
            last_check_ok: None,
            last_check_message: None,
            encrypted_secret: encrypted_secret_input(
                "aes-256-gcm",
                "default",
                "iv",
                "cipher",
                "tag",
            ),
            encrypted_refresh_token: None,
        },
        secret: secret.to_string(),
    }
}

/// The only way to reach the `'Anthropic test requires a model id.'` branch:
/// `provider.defaultModels` is empty, as it is for a hand-edited account.
fn context_without_default_models() -> ProviderExecutionContext {
    let mut context = context(SECRET);
    context.provider.default_models.clear();
    context
}

fn attachment(
    name: &str,
    mime_type: &str,
    size: i64,
    storage_path: &str,
) -> GatewayMessageAttachment {
    GatewayMessageAttachment {
        name: name.to_string(),
        mime_type: mime_type.to_string(),
        size,
        storage_path: storage_path.to_string(),
        sha256: None,
    }
}

fn user_with_attachment(content: &str, name: &str, mime_type: &str) -> GatewayMessage {
    let mut message = GatewayMessage::user(content);
    message.attachments = Some(vec![attachment(name, mime_type, 7, name)]);
    message
}

/// The body of the first request the stub saw.
fn sent_body(transport: &StubTransport) -> String {
    transport.seen.lock().expect("lock")[0]
        .body
        .clone()
        .expect("body")
}

/// `https://api.anthropic.com/v1/messages` — the single endpoint of the file
/// (`anthropic/index.ts:236` and `anthropic/index.ts:303`).
#[test]
fn messages_url_is_the_api_base_plus_messages() {
    assert_eq!(API_BASE_URL, "https://api.anthropic.com/v1");
    assert_eq!(messages_url(), "https://api.anthropic.com/v1/messages");
    assert_eq!(API_VERSION, "2023-06-01");
    assert_eq!(DISPATCH_TIMEOUT_MS, 60_000);
}

#[tokio::test]
async fn discovery_uses_the_account_models_and_version_headers() {
    let transport = StubTransport::new(HttpResponse::json(
        StatusCode::OK,
        &json!({
            "data": [{"id":"claude-new","display_name":"Claude New"},{"id":"other"},{"id":" "}]
        }),
    ));
    let env = EnvOverrides::new();
    let models = AnthropicAdapter
        .fetch_models(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
        )
        .await
        .expect("models");
    assert_eq!(models.len(), 2);
    assert_eq!(models[0].id, "claude-new");
    assert_eq!(models[0].name, "Claude New");
    assert_eq!(models[1].name, "other");
    let seen = transport.seen.lock().expect("lock");
    assert_eq!(seen[0].method, http::Method::GET);
    assert_eq!(
        seen[0].url,
        "https://api.anthropic.com/v1/models?limit=1000"
    );
    assert_eq!(seen[0].headers["x-api-key"], SECRET);
    assert_eq!(seen[0].headers["anthropic-version"], API_VERSION);
}

/// `mapOpenAIToolToAnthropic` of `anthropic/index.ts:63-106`: the OpenAI shape is
/// rewritten, `required` keeps only strings and `input_schema.type` is always
/// `'object'`.
#[test]
fn map_openai_tool_to_anthropic_copies_the_supported_shape() {
    let mapped = map_openai_tool_to_anthropic(&json!({
        "type": "function",
        "function": {
            "name": "get_weather",
            "description": "Look up the weather",
            "parameters": {
                "type": "object",
                "properties": { "city": { "type": "string" } },
                "required": ["city", 7, "unit"]
            }
        }
    }))
    .expect("mapped tool");

    assert_eq!(
        mapped,
        json!({
            "name": "get_weather",
            "description": "Look up the weather",
            "input_schema": {
                "type": "object",
                "properties": { "city": { "type": "string" } },
                "required": ["city", "unit"]
            }
        })
    );
}

/// The defaults of `anthropic/index.ts:84-99`: a missing `description` becomes
/// `''`, a `properties` *array* is copied verbatim (`typeof [] === 'object'`), an
/// empty `required` array is kept, and anything else leaves
/// `input_schema = { type: 'object' }`.
#[test]
fn map_openai_tool_to_anthropic_keeps_the_source_defaults() {
    let mapped = map_openai_tool_to_anthropic(&json!({
        "type": "function",
        "function": {
            "name": "ping",
            "parameters": { "properties": [{ "type": "string" }], "required": [] }
        }
    }))
    .expect("mapped tool");
    assert_eq!(
        mapped,
        json!({
            "name": "ping",
            "description": "",
            "input_schema": {
                "type": "object",
                "properties": [{ "type": "string" }],
                "required": []
            }
        })
    );

    for parameters in [None, Some(json!([])), Some(json!("object"))] {
        let mut function = json!({ "name": "ping" });
        if let Some(parameters) = parameters {
            function["parameters"] = parameters;
        }
        let mapped = map_openai_tool_to_anthropic(&json!({
            "type": "function",
            "function": function
        }))
        .expect("mapped tool");
        assert_eq!(
            mapped,
            json!({
                "name": "ping",
                "description": "",
                "input_schema": { "type": "object" }
            })
        );
    }
}

/// Every shape `anthropic/index.ts:64-82` drops: non-objects, arrays, a
/// non-`function` type, a missing/falsy `function`, and a missing, empty or
/// non-string `name`.
#[test]
fn map_openai_tool_to_anthropic_drops_unsupported_tools() {
    for raw in [
        json!(null),
        json!([{ "type": "function", "function": { "name": "x" } }]),
        json!("function"),
        json!(7),
        json!({ "type": "other", "function": { "name": "x" } }),
        json!({ "type": "function" }),
        json!({ "type": "function", "function": null }),
        json!({ "type": "function", "function": 0 }),
        json!({ "type": "function", "function": "get_weather" }),
        json!({ "type": "function", "function": { "description": "no name" } }),
        json!({ "type": "function", "function": { "name": "" } }),
        json!({ "type": "function", "function": { "name": 7 } }),
    ] {
        assert_eq!(map_openai_tool_to_anthropic(&raw), None, "{raw}");
    }
}

/// `/^data:([^;]+);base64,(.+)$/` (`anthropic/index.ts:58`) in every direction
/// that matters: the media type may not contain a `;`, the payload needs at least
/// one character and may not contain a newline.
#[test]
fn extract_base64_from_data_url_follows_the_source_regex() {
    let payload =
        extract_base64_from_data_url("data:image/png;base64,UE5HREFUQQ==").expect("payload");
    assert_eq!(payload.data, "UE5HREFUQQ==");
    assert_eq!(payload.media_type, "image/png");

    // `data:;base64,…` — the empty media type cannot match `[^;]+`, which is
    // reachable because the store builds the URL from the raw `mimeType`.
    assert_eq!(extract_base64_from_data_url("data:;base64,QQ=="), None);
    // No `;base64,` marker at all.
    assert_eq!(extract_base64_from_data_url("data:image/png,QQ=="), None);
    // `(.+)` needs a payload.
    assert_eq!(extract_base64_from_data_url("data:image/png;base64,"), None);
    // A `;` inside the media type: the first `;` must be the marker.
    assert_eq!(
        extract_base64_from_data_url("data:image/png;charset=utf-8;base64,QQ=="),
        None
    );
    // `.` does not match a newline in either dialect.
    assert_eq!(
        extract_base64_from_data_url("data:image/png;base64,QQ\n=="),
        None
    );
}

/// `buildAnthropicMessages` (`anthropic/index.ts:150-184`): system turns are
/// dropped, an empty user turn disappears, an assistant turn keeps its trimmed
/// string, and a non-image attachment becomes the placeholder text of
/// `index.ts:143` — with the `||`-defaulted MIME type.
#[test]
fn build_anthropic_messages_drops_system_and_empty_turns() {
    let store = NOOP_ATTACHMENT_STORE;
    let messages = vec![
        GatewayMessage::new(GatewayRole::System, "be terse"),
        GatewayMessage::user("   "),
        GatewayMessage::new(GatewayRole::Assistant, "  hi  "),
        GatewayMessage::new(GatewayRole::User, ""),
        user_with_attachment("look", "note.pdf", "application/pdf"),
    ];

    assert_eq!(
        build_anthropic_messages(&store, &messages),
        vec![
            json!({ "role": "assistant", "content": "hi" }),
            json!({
                "role": "user",
                "content": [
                    { "type": "text", "text": "look" },
                    { "type": "text", "text": "[Attachment: note.pdf (application/pdf, 7 bytes)]" }
                ]
            }),
        ]
    );

    let mut empty_mime = user_with_attachment("file", "blob.bin", "");
    empty_mime.attachments = Some(vec![attachment("blob.bin", "", 12, "blob.bin")]);
    assert_eq!(
        build_anthropic_messages(&store, &[empty_mime]),
        vec![json!({
            "role": "user",
            "content": [
                { "type": "text", "text": "file" },
                { "type": "text", "text": "[Attachment: blob.bin (application/octet-stream, 12 bytes)]" }
            ]
        })]
    );

    // A system-only conversation yields no messages at all, which is the
    // `'No valid messages to send'` path of `dispatchGateway`.
    assert_eq!(
        build_anthropic_messages(&store, &[GatewayMessage::new(GatewayRole::System, "sys")]),
        Vec::<Value>::new()
    );
}

/// Only the *latest* user message with attachments inlines its images
/// (`anthropic/index.ts:156-164`); an earlier user image degrades to the
/// placeholder text, and the base64 payload is copied out of the data URL.
#[test]
fn the_latest_user_message_with_attachments_inlines_its_image() {
    let store = StubAttachmentStore::new(vec![("a.png", "image/png", b"PNGDATA".to_vec())]);
    let messages = vec![
        user_with_attachment("first", "a.png", "image/png"),
        GatewayMessage::user("middle"),
        user_with_attachment("second", "a.png", "image/png"),
    ];

    let built = build_anthropic_messages(&store, &messages);
    assert_eq!(built.len(), 3);
    assert_eq!(
        built[0],
        json!({
            "role": "user",
            "content": [
                { "type": "text", "text": "first" },
                { "type": "text", "text": "[Attachment: a.png (image/png, 7 bytes)]" }
            ]
        }),
        "the earlier image is not inlined"
    );
    assert_eq!(
        built[2],
        json!({
            "role": "user",
            "content": [
                { "type": "text", "text": "second" },
                {
                    "type": "image",
                    "source": {
                        "type": "base64",
                        "media_type": "image/png",
                        "data": "UE5HREFUQQ=="
                    }
                }
            ]
        })
    );
}

/// A missing file and an empty file are both degraded to the placeholder text:
/// `readStoredAttachmentAsDataUrl` returns `null` and the adapter falls through.
#[test]
fn an_unreadable_image_attachment_degrades_to_the_placeholder() {
    let store = StubAttachmentStore::default();
    assert_eq!(
        build_anthropic_messages(
            &store,
            &[user_with_attachment("x", "gone.png", "image/png")]
        ),
        vec![json!({
            "role": "user",
            "content": [
                { "type": "text", "text": "x" },
                { "type": "text", "text": "[Attachment: gone.png (image/png, 7 bytes)]" }
            ]
        })]
    );
}

/// A request that exercises every optional key of the dispatch body: two system
/// turns, a padded user turn, an assistant turn, and a tools array with one
/// mappable and one unmappable entry.
fn gateway_request() -> GatewayRequest {
    let mut request = GatewayRequest::new(
        "claude-sonnet-4-5",
        vec![
            GatewayMessage::new(GatewayRole::System, "Be terse."),
            GatewayMessage::new(GatewayRole::System, "Answer in English."),
            GatewayMessage::user("  hello  "),
            GatewayMessage::new(GatewayRole::Assistant, "hi"),
            GatewayMessage::user("say more"),
        ],
    );
    request.max_tokens = Some(64);
    request.temperature = Some(0.25);
    request.tools = Some(vec![
        json!({
            "type": "function",
            "function": {
                "name": "get_weather",
                "description": "Look up the weather",
                "parameters": {
                    "type": "object",
                    "properties": { "city": { "type": "string" } },
                    "required": ["city", 7]
                }
            }
        }),
        json!({ "type": "unsupported" }),
    ]);
    request
}

/// `dispatchGateway` on the happy path: the URL, the three headers, the exact body
/// (key order included) and the reply parsing of `anthropic/index.ts:336-370`.
#[tokio::test]
async fn dispatch_gateway_sends_the_messages_request() {
    let transport = StubTransport::new(HttpResponse::json(
        StatusCode::OK,
        &json!({
            "id": "msg_01",
            "model": "claude-sonnet-4-5-20250514",
            "content": [
                { "type": "text", "text": "Hello" },
                {
                    "type": "tool_use",
                    "id": "toolu_1",
                    "name": "get_weather",
                    "input": { "city": "Berlin" }
                },
                { "type": "text", "text": " world" }
            ],
            "usage": { "input_tokens": 12, "output_tokens": 5 }
        }),
    ));
    let env = EnvOverrides::new();
    let response = AnthropicAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            &gateway_request(),
            &DispatchOptions::default(),
        )
        .await
        .expect("dispatch");

    assert!(response.ok);
    assert_eq!(response.text, "Hello world", "`join('')` adds no separator");
    assert_eq!(response.model, "claude-sonnet-4-5-20250514");
    assert_eq!(response.provider, "anthropic");
    assert_eq!(response.error, None);
    assert_eq!(
        response.usage,
        Some(GatewayUsage {
            prompt_tokens: 12,
            completion_tokens: 5,
            total_tokens: 17,
        })
    );
    let calls = response.function_calls.expect("function calls");
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].name, "get_weather");
    assert_eq!(calls[0].args, Some(json!({ "city": "Berlin" })));

    let seen = transport.seen.lock().expect("lock");
    assert_eq!(seen[0].url, "https://api.anthropic.com/v1/messages");
    assert_eq!(seen[0].method, http::Method::POST);
    assert_eq!(seen[0].headers.get("x-api-key").expect("key"), SECRET);
    assert_eq!(
        seen[0].headers.get("anthropic-version").expect("version"),
        "2023-06-01"
    );
    assert_eq!(
        seen[0].headers.get("content-type").expect("ctype"),
        "application/json"
    );
    assert_eq!(seen[0].timeout_ms, 60_000);
    assert_eq!(
        seen[0].body.as_deref().expect("body"),
        r#"{"model":"claude-sonnet-4-5","messages":[{"role":"user","content":[{"type":"text","text":"hello"}]},{"role":"assistant","content":"hi"},{"role":"user","content":[{"type":"text","text":"say more"}]}],"max_tokens":64,"system":"Be terse.\nAnswer in English.","temperature":0.25,"tools":[{"name":"get_weather","description":"Look up the weather","input_schema":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}]}"#
    );
}

/// The optional keys disappear when the request carries none, and `max_tokens`
/// falls back to the `?? 4096` literal of `anthropic/index.ts:280`.
#[tokio::test]
async fn dispatch_gateway_omits_the_optional_keys() {
    let transport = StubTransport::new(HttpResponse::json(
        StatusCode::OK,
        &json!({ "content": [] }),
    ));
    let env = EnvOverrides::new();
    let response = AnthropicAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            &GatewayRequest::new("claude-3-5-haiku-latest", vec![GatewayMessage::user("hi")]),
            &DispatchOptions::default(),
        )
        .await
        .expect("dispatch");

    assert!(response.ok);
    assert_eq!(response.text, "");
    assert_eq!(
        response.model, "claude-3-5-haiku-latest",
        "`json.model ?? request.model`"
    );
    assert_eq!(response.usage, None);
    assert_eq!(response.function_calls, None);
    assert_eq!(
        sent_body(&transport),
        r#"{"model":"claude-3-5-haiku-latest","messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}],"max_tokens":4096}"#
    );
}

/// `??` is nullish, not falsy: `max_tokens: 0` and `temperature: 0.0` survive
/// (`anthropic/index.ts:280` and `index.ts:287`), while an empty system join is
/// still skipped by the falsy `if (systemMessages)` of `index.ts:283`.
#[tokio::test]
async fn zero_valued_options_survive_the_nullish_checks() {
    let transport = StubTransport::new(HttpResponse::json(
        StatusCode::OK,
        &json!({ "content": [] }),
    ));
    let env = EnvOverrides::new();
    let mut request = GatewayRequest::new("m", vec![GatewayMessage::user("hi")]);
    request.max_tokens = Some(0);
    request.temperature = Some(0.0);
    request
        .messages
        .insert(0, GatewayMessage::new(GatewayRole::System, ""));

    AnthropicAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            &request,
            &DispatchOptions::default(),
        )
        .await
        .expect("dispatch");

    assert_eq!(
        sent_body(&transport),
        r#"{"model":"m","messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}],"max_tokens":0,"temperature":0.0}"#
    );
}

/// A `tools` array whose entries are all unmappable emits no `tools` key at all —
/// the second guard of `anthropic/index.ts:297`.
#[tokio::test]
async fn dispatch_gateway_omits_tools_that_cannot_be_mapped() {
    let transport = StubTransport::new(HttpResponse::json(
        StatusCode::OK,
        &json!({ "content": [] }),
    ));
    let env = EnvOverrides::new();
    let mut request = GatewayRequest::new("m", vec![GatewayMessage::user("hi")]);
    request.tools = Some(vec![json!({ "type": "web_search" }), json!(null)]);

    AnthropicAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            &request,
            &DispatchOptions::default(),
        )
        .await
        .expect("dispatch");

    assert_eq!(
        sent_body(&transport),
        r#"{"model":"m","messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}],"max_tokens":4096}"#
    );
}

/// A non-2xx answer reports `error.message` (`anthropic/index.ts:320-325`), with
/// `text: ''` and the *request* model — `json.model` is never consulted here.
#[tokio::test]
async fn dispatch_gateway_reports_the_api_error_message() {
    let transport = StubTransport::new(HttpResponse::json(
        StatusCode::BAD_REQUEST,
        &json!({
            "type": "error",
            "error": {
                "type": "invalid_request_error",
                "message": "max_tokens: must be greater than or equal to 1"
            }
        }),
    ));
    let env = EnvOverrides::new();
    let response = AnthropicAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            &GatewayRequest::new("claude-sonnet-4-5", vec![GatewayMessage::user("hi")]),
            &DispatchOptions::default(),
        )
        .await
        .expect("anthropic swallows the API error");

    assert!(!response.ok);
    assert_eq!(response.text, "");
    assert_eq!(response.model, "claude-sonnet-4-5");
    assert_eq!(response.provider, "anthropic");
    assert_eq!(response.usage, None);
    assert_eq!(
        response.error.as_deref(),
        Some("max_tokens: must be greater than or equal to 1")
    );
}

/// The inline fallbacks of `anthropic/index.ts:322-324` differ from the shared
/// `parseErrorMessage`: a parsable body without `error.message` is used **verbatim**
/// (never replaced by the status line), an unparsable body keeps its whitespace, an
/// empty `error.message` wins over the raw body, and only an empty body falls back
/// to `HTTP <status>` — without a reason phrase.
#[tokio::test]
async fn dispatch_gateway_falls_back_to_the_raw_body_and_then_the_status_line() {
    let cases = [
        (
            StatusCode::TOO_MANY_REQUESTS,
            r#"{"type":"error","error":{"type":"rate_limit_error"}}"#,
            r#"{"type":"error","error":{"type":"rate_limit_error"}}"#,
        ),
        (StatusCode::BAD_REQUEST, r#"{"error":{"message":""}}"#, ""),
        (
            StatusCode::BAD_GATEWAY,
            "  upstream died  ",
            "  upstream died  ",
        ),
        (StatusCode::INTERNAL_SERVER_ERROR, "", "HTTP 500"),
    ];

    for (status, body, expected) in cases {
        let transport = StubTransport::new(HttpResponse::new(status, HeaderMap::new(), body));
        let env = EnvOverrides::new();
        let response = AnthropicAdapter
            .dispatch_gateway(
                &context(SECRET),
                &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
                &GatewayRequest::new("m", vec![GatewayMessage::user("hi")]),
                &DispatchOptions::default(),
            )
            .await
            .expect("dispatch");

        assert!(!response.ok);
        assert_eq!(response.error.as_deref(), Some(expected), "{status} {body}");
    }
}

/// A `content` that is neither nullish nor an array makes the TypeScript throw
/// `TypeError: json.content?.filter is not a function`; the `catch` turns it into a
/// failed response (divergence 4). A *nullish* `content` is not an error.
#[tokio::test]
async fn dispatch_gateway_reports_a_non_array_content_as_the_type_error() {
    let failing = StubTransport::new(HttpResponse::json(StatusCode::OK, &json!({ "content": 5 })));
    let env = EnvOverrides::new();
    let response = AnthropicAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*failing, &NOOP_ATTACHMENT_STORE, &env),
            &GatewayRequest::new("m", vec![GatewayMessage::user("hi")]),
            &DispatchOptions::default(),
        )
        .await
        .expect("dispatch");
    assert!(!response.ok);
    assert_eq!(response.error.as_deref(), Some(TYPE_ERROR_MESSAGE));

    let nullish = StubTransport::new(HttpResponse::json(
        StatusCode::OK,
        &json!({ "content": null, "model": "m" }),
    ));
    let response = AnthropicAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*nullish, &NOOP_ATTACHMENT_STORE, &env),
            &GatewayRequest::new("m", vec![GatewayMessage::user("hi")]),
            &DispatchOptions::default(),
        )
        .await
        .expect("dispatch");
    assert!(response.ok);
    assert_eq!(response.text, "");
    assert_eq!(response.function_calls, None);
}

/// A reply that is not valid JSON is a failed response (`response.json()` rejects in
/// TypeScript; divergence 5 changes only the message).
#[tokio::test]
async fn dispatch_gateway_reports_an_undecodable_body() {
    let transport = StubTransport::new(HttpResponse::text(StatusCode::OK, "<html>nope"));
    let env = EnvOverrides::new();
    let response = AnthropicAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            &GatewayRequest::new("m", vec![GatewayMessage::user("hi")]),
            &DispatchOptions::default(),
        )
        .await
        .expect("dispatch");

    assert!(!response.ok);
    assert!(!response.error.expect("error").is_empty());
}

/// `'No valid messages to send'` (`anthropic/index.ts:266-274`): the check runs
/// before the request is built, so a system-only conversation never calls the API.
#[tokio::test]
async fn dispatch_gateway_reports_no_valid_messages_without_a_request() {
    let transport = StubTransport::new(HttpResponse::json(StatusCode::OK, &json!({})));
    let env = EnvOverrides::new();
    let response = AnthropicAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            &GatewayRequest::new(
                "claude-sonnet-4-5",
                vec![GatewayMessage::new(
                    GatewayRole::System,
                    "only a system prompt",
                )],
            ),
            &DispatchOptions::default(),
        )
        .await
        .expect("dispatch");

    assert!(!response.ok);
    assert_eq!(response.error.as_deref(), Some(NO_VALID_MESSAGES));
    assert_eq!(response.model, "claude-sonnet-4-5");
    assert!(transport.seen.lock().expect("lock").is_empty());
}

/// `try { … } catch { }`: a transport failure becomes a failed response, never an
/// `Err` (divergence 1).
#[tokio::test]
async fn dispatch_gateway_reports_a_transport_failure_as_a_failed_response() {
    let env = EnvOverrides::new();
    let response = AnthropicAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&UnreachableTransport, &NOOP_ATTACHMENT_STORE, &env),
            &gateway_request(),
            &DispatchOptions::default(),
        )
        .await
        .expect("anthropic swallows the transport error");

    assert!(!response.ok);
    assert_eq!(
        response.error.as_deref(),
        Some("No HTTP transport is configured.")
    );
    assert_eq!(response.provider, "anthropic");
}

/// `options.signal` travels into `fetchWithTimeout` (`anthropic/index.ts:314`): a
/// signal that already fired keeps the request from leaving the process and is
/// reported as a failed response with the abort text (divergence 7).
#[tokio::test]
async fn dispatch_gateway_honours_the_abort_signal() {
    let transport = StubTransport::new(HttpResponse::json(
        StatusCode::OK,
        &json!({ "content": [] }),
    ));
    let env = EnvOverrides::new();
    let abort = AbortSignal::new();
    abort.abort();
    let response = AnthropicAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            &gateway_request(),
            &DispatchOptions {
                abort: Some(abort),
                ..DispatchOptions::default()
            },
        )
        .await
        .expect("dispatch");

    assert!(!response.ok);
    assert_eq!(response.error.as_deref(), Some("The operation was aborted"));
    assert!(transport.seen.lock().expect("lock").is_empty());
}

/// `testConnectivity` on the happy path: `POST /v1/messages` with the ping body of
/// `anthropic/index.ts:243-247`, the catalog default model included, and the
/// constant success message.
#[tokio::test]
async fn test_connectivity_verifies_on_a_ping() {
    let transport = StubTransport::new(HttpResponse::json(
        StatusCode::OK,
        &json!({ "content": [{ "type": "text", "text": "pong" }] }),
    ));
    let env = EnvOverrides::new();
    let result = AnthropicAdapter
        .test_connectivity(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            None,
        )
        .await;

    assert!(result.ok);
    assert_eq!(result.message, CONNECTIVITY_OK);
    assert_eq!(result.rate_limits, None);

    let seen = transport.seen.lock().expect("lock");
    assert_eq!(seen[0].url, "https://api.anthropic.com/v1/messages");
    assert_eq!(seen[0].method, http::Method::POST);
    assert_eq!(seen[0].headers.get("x-api-key").expect("key"), SECRET);
    assert_eq!(
        seen[0].headers.get("anthropic-version").expect("version"),
        "2023-06-01"
    );
    assert_eq!(
        seen[0].headers.get("content-type").expect("ctype"),
        "application/json"
    );
    // `fetchJsonOk(url, init)` without a timeout argument: the 15 s default.
    assert_eq!(seen[0].timeout_ms, 15_000);
    assert_eq!(
        seen[0].body.as_deref().expect("body"),
        r#"{"model":"claude-sonnet-4-6","max_tokens":4,"messages":[{"role":"user","content":"ping"}]}"#
    );
}

/// A 2xx answer verifies even without `content`, because `fetchJsonOk` only looks at
/// the payload's shape for the JSON branch — and an explicit model overrides the
/// catalog default.
#[tokio::test]
async fn test_connectivity_accepts_a_payload_without_content() {
    let transport = StubTransport::new(HttpResponse::json(StatusCode::OK, &json!({})));
    let env = EnvOverrides::new();
    let result = AnthropicAdapter
        .test_connectivity(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            Some("claude-3-opus-latest"),
        )
        .await;

    assert!(result.ok);
    assert_eq!(result.message, CONNECTIVITY_OK);
    assert_eq!(
        sent_body(&transport),
        r#"{"model":"claude-3-opus-latest","max_tokens":4,"messages":[{"role":"user","content":"ping"}]}"#
    );
}

/// `'Anthropic test requires a model id.'` (`anthropic/index.ts:232-234`): an empty
/// `options.model` falls through to an empty `defaultModels`, and no request is sent.
#[tokio::test]
async fn test_connectivity_requires_a_model_id() {
    let transport = StubTransport::new(HttpResponse::json(StatusCode::OK, &json!({})));
    let env = EnvOverrides::new();
    let context = context_without_default_models();

    for model in [None, Some("")] {
        let result = AnthropicAdapter
            .test_connectivity(
                &context,
                &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
                model,
            )
            .await;
        assert!(!result.ok);
        assert_eq!(result.message, MISSING_MODEL_MESSAGE);
    }
    assert!(transport.seen.lock().expect("lock").is_empty());
}

/// A non-2xx answer reports the shared `parseErrorMessage` text behind the
/// `'Anthropic connectivity failed: '` prefix (`anthropic/index.ts:250-252`).
#[tokio::test]
async fn test_connectivity_reports_a_failed_status() {
    let transport = StubTransport::new(HttpResponse::json(
        StatusCode::UNAUTHORIZED,
        &json!({
            "type": "error",
            "error": { "type": "authentication_error", "message": "invalid x-api-key" }
        }),
    ));
    let env = EnvOverrides::new();
    let result = AnthropicAdapter
        .test_connectivity(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            None,
        )
        .await;

    assert!(!result.ok);
    assert_eq!(
        result.message,
        "Anthropic connectivity failed: invalid x-api-key"
    );
    assert_eq!(result.rate_limits, None);
}

/// A transport failure is the `catch` branch of `fetchJsonOk`: the message is the
/// error text, prefixed like a failed status.
#[tokio::test]
async fn test_connectivity_reports_a_transport_failure() {
    let env = EnvOverrides::new();
    let result = AnthropicAdapter
        .test_connectivity(
            &context(SECRET),
            &call(&UnreachableTransport, &NOOP_ATTACHMENT_STORE, &env),
            None,
        )
        .await;

    assert!(!result.ok);
    assert_eq!(
        result.message,
        "Anthropic connectivity failed: No HTTP transport is configured."
    );
}
