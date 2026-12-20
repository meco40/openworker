use std::sync::{Arc, Mutex};

use http::StatusCode;

use super::*;
use crate::model_hub::http::{HttpResponse, HttpTransport, UnreachableTransport};
use crate::model_hub::openai_compatible::NOOP_ATTACHMENT_STORE;
use crate::model_hub::provider_catalog::find_provider;
use crate::model_hub::repository::encrypted_secret_input;
use crate::model_hub::tests::StubAttachmentStore;
use crate::model_hub::types::{
    GatewayMessageAttachment, ProviderAccountRecord, ProviderAuthMethod,
};

/// A key-shaped string. The adapter sends it verbatim in `authorization` — unlike
/// the OpenAI-compatible layer it never runs `normalizeBearerSecret`.
const SECRET: &str = "xai-not-a-real-key";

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
        provider: find_provider("xai").expect("xai is in the catalog").clone(),
        account: ProviderAccountRecord {
            id: "acc-1".to_string(),
            provider_id: "xai".to_string(),
            label: "xai".to_string(),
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

/// Pins the two timeout variables so the assertions do not depend on the ambient
/// environment. `dispatch_timeout_ms` itself is exercised separately, including
/// its fallbacks.
fn env() -> EnvOverrides {
    EnvOverrides::new()
        .with("MODEL_HUB_GATEWAY_TIMEOUT_MS", "60000")
        .with("MODEL_HUB_GATEWAY_EXEC_TIMEOUT_MS", "180000")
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

fn user_with_attachments(
    content: &str,
    attachments: Vec<GatewayMessageAttachment>,
) -> GatewayMessage {
    let mut message = GatewayMessage::user(content);
    message.attachments = Some(attachments);
    message
}

/// The body of the first request the stub saw.
fn sent_body(transport: &StubTransport) -> String {
    transport.seen.lock().expect("lock")[0]
        .body
        .clone()
        .expect("body")
}

/// `https://api.x.ai/v1` — the base URL of both endpoints (`index.ts:63`).
#[test]
fn urls_are_the_api_base_plus_the_endpoint() {
    assert_eq!(API_BASE_URL, "https://api.x.ai/v1");
    assert_eq!(models_url(), "https://api.x.ai/v1/models");
    assert_eq!(responses_url(), "https://api.x.ai/v1/responses");
}

/// `resolveModelHubGatewayTimeoutMs({ hasTools })` (`index.ts:358-360`), whose two
/// defaults are 60 s and 180 s.
#[test]
fn dispatch_timeout_ms_reads_the_two_environment_variables() {
    // Values that do not parse select the documented fallbacks, which pins the
    // defaults without depending on whether the ambient environment sets them.
    let fallbacks = EnvOverrides::new()
        .with("MODEL_HUB_GATEWAY_TIMEOUT_MS", "not-a-number")
        .with("MODEL_HUB_GATEWAY_EXEC_TIMEOUT_MS", "not-a-number");
    assert_eq!(dispatch_timeout_ms(false, &fallbacks), 60_000);
    assert_eq!(dispatch_timeout_ms(true, &fallbacks), 180_000);

    let configured = EnvOverrides::new()
        .with("MODEL_HUB_GATEWAY_TIMEOUT_MS", "90000")
        .with("MODEL_HUB_GATEWAY_EXEC_TIMEOUT_MS", "120000");
    assert_eq!(dispatch_timeout_ms(false, &configured), 90_000);
    // `Math.max(baseTimeoutMs, executionTimeoutMs)` — the larger one wins.
    assert_eq!(dispatch_timeout_ms(true, &configured), 120_000);
}

/// `fetchModels({ secret })` (`index.ts:323-342`): a `GET` with the raw secret in
/// `authorization`, mapped to `{ id, name, provider, owned_by, created }`.
#[tokio::test]
async fn fetch_models_maps_the_data_list() {
    let transport = StubTransport::new(HttpResponse::json(
        StatusCode::OK,
        &json!({
            "object": "list",
            "data": [
                { "id": "grok-4", "object": "model", "created": 1_730_000_000, "owned_by": "xai" },
                { "id": "grok-3" }
            ]
        }),
    ));
    let env = env();
    let models = XaiAdapter
        .fetch_models(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
        )
        .await
        .expect("models");

    assert_eq!(models.len(), 2);
    assert_eq!(models[0].id, "grok-4");
    assert_eq!(models[0].name, "grok-4", "`name` echoes the id");
    assert_eq!(models[0].provider, "xai");
    assert_eq!(models[0].owned_by.as_deref(), Some("xai"));
    assert_eq!(models[0].created, Some(1_730_000_000.0));
    assert_eq!(models[0].context_window, None, "not part of the mapping");
    assert_eq!(models[0].billing, None, "not part of the mapping");
    assert_eq!(models[1].owned_by, None);
    assert_eq!(models[1].created, None);

    let seen = transport.seen.lock().expect("lock");
    assert_eq!(seen[0].method, http::Method::GET);
    assert_eq!(seen[0].url, "https://api.x.ai/v1/models");
    assert_eq!(
        seen[0]
            .headers
            .get("authorization")
            .expect("auth")
            .to_str()
            .expect("ascii"),
        format!("Bearer {SECRET}")
    );
    assert_eq!(seen[0].timeout_ms, 15_000, "the shared default");
    assert_eq!(seen[0].body, None, "a GET carries no body");
}

/// `if (!response.ok) return [];` (`index.ts:329`) — an HTTP error is not a
/// failure, it is an empty list.
#[tokio::test]
async fn fetch_models_returns_an_empty_list_for_a_non_2xx_status() {
    let transport = StubTransport::new(HttpResponse::json(
        StatusCode::UNAUTHORIZED,
        &json!({ "error": "invalid api key" }),
    ));
    let env = env();
    let models = XaiAdapter
        .fetch_models(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
        )
        .await
        .expect("an HTTP error is not a rejection");

    assert!(models.is_empty());
}

/// A *missing or null* `data` is `?? []` (`index.ts:335`), so it is an empty list.
#[tokio::test]
async fn fetch_models_treats_a_nullish_data_key_as_an_empty_list() {
    let env = env();
    for body in [json!({ "object": "list" }), json!({ "data": null })] {
        let transport = StubTransport::new(HttpResponse::json(StatusCode::OK, &body));
        let models = XaiAdapter
            .fetch_models(
                &context(SECRET),
                &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            )
            .await
            .expect("models");
        assert_eq!(models.len(), 0, "{body}");
    }
}

/// `fetchModels` has no `try`/`catch` (`index.ts:323-342`), so a transport failure
/// rejects instead of degrading to an empty list (divergence 2).
#[tokio::test]
async fn fetch_models_rejects_a_transport_failure() {
    let env = env();
    let call = ProviderCall {
        transport: &UnreachableTransport,
        attachments: &NOOP_ATTACHMENT_STORE,
        env: &env,
    };
    let error = XaiAdapter
        .fetch_models(&context(SECRET), &call)
        .await
        .expect_err("no try/catch");

    assert_eq!(
        error,
        HttpError::Transport("No HTTP transport is configured.".to_string())
    );
}

/// The two property accesses of `index.ts:335` that throw in JavaScript
/// (divergence 4), reported with the V8 message.
#[tokio::test]
async fn fetch_models_rejects_the_throwing_data_shapes() {
    let env = env();
    let cases = [
        (json!({ "data": {} }), DATA_TYPE_ERROR_MESSAGE),
        (json!({ "data": "grok" }), DATA_TYPE_ERROR_MESSAGE),
        (Value::Null, NULL_DOCUMENT_MESSAGE),
    ];
    for (body, expected) in cases {
        let transport = StubTransport::new(HttpResponse::json(StatusCode::OK, &body));
        let error = XaiAdapter
            .fetch_models(
                &context(SECRET),
                &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            )
            .await
            .expect_err("the property access throws");
        assert_eq!(
            error,
            HttpError::InvalidBody(expected.to_string()),
            "{body}"
        );
    }
}

/// `testConnectivity({ secret })` (`index.ts:344-353`): the same models endpoint
/// through `fetchJsonOk`, and `options.model` is ignored because the TypeScript
/// method destructures only `{ secret }`.
#[tokio::test]
async fn test_connectivity_verifies_on_any_2xx_models_response() {
    let transport = StubTransport::new(HttpResponse::json(StatusCode::OK, &json!({ "data": [] })));
    let env = env();
    let result = XaiAdapter
        .test_connectivity(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            Some("grok-4"),
        )
        .await;

    assert_eq!(
        result,
        ConnectivityResult::ok("xAI connectivity verified (models list reachable).")
    );
    assert_eq!(result.rate_limits, None, "no rate-limit header is read");

    let seen = transport.seen.lock().expect("lock");
    assert_eq!(seen.len(), 1, "a single models probe, no chat request");
    assert_eq!(seen[0].method, http::Method::GET);
    assert_eq!(seen[0].url, models_url());
    assert_eq!(
        seen[0]
            .headers
            .get("authorization")
            .expect("auth")
            .to_str()
            .expect("ascii"),
        format!("Bearer {SECRET}")
    );
    assert_eq!(seen[0].timeout_ms, 15_000, "`fetchJsonOk` default");
}

/// A non-2xx answer reports `parseErrorMessage` behind the prefix
/// (`index.ts:352`).
#[tokio::test]
async fn test_connectivity_prefixes_the_parse_error_message() {
    let transport = StubTransport::new(HttpResponse::json(
        StatusCode::UNAUTHORIZED,
        &json!({ "error": { "message": "invalid api key" } }),
    ));
    let env = env();
    let result = XaiAdapter
        .test_connectivity(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            None,
        )
        .await;

    assert_eq!(
        result,
        ConnectivityResult::failed("xAI connectivity failed: invalid api key")
    );
}

/// `fetchJsonOk` turns every thrown error into `{ ok: false, message }`
/// (`http.ts:89-92`), so a transport failure becomes a failed result.
#[tokio::test]
async fn test_connectivity_reports_a_transport_failure() {
    let env = env();
    let call = ProviderCall {
        transport: &UnreachableTransport,
        attachments: &NOOP_ATTACHMENT_STORE,
        env: &env,
    };
    let result = XaiAdapter
        .test_connectivity(&context(SECRET), &call, None)
        .await;

    assert_eq!(
        result,
        ConnectivityResult::failed("xAI connectivity failed: No HTTP transport is configured.")
    );
}

/// The full `POST /v1/responses` request of `index.ts:373-417`.
fn gateway_request() -> GatewayRequest {
    let mut request = GatewayRequest::new(
        "grok-4",
        vec![
            GatewayMessage::new(GatewayRole::System, "Be terse."),
            GatewayMessage::user("Hello"),
            GatewayMessage::new(GatewayRole::Assistant, "Hi"),
        ],
    );
    request.max_tokens = Some(64);
    request.temperature = Some(0.25);
    request.response_format = Some(json!({
        "type": "json_schema",
        "json_schema": { "name": "answer", "schema": { "type": "object" }, "strict": false }
    }));
    request.tools = Some(vec![json!({
        "type": "function",
        "name": "get_weather",
        "description": "Look up the weather",
        "parameters": { "type": "object" }
    })]);
    request
}

/// Method, URL, headers, body key order and the 180 s tool timeout.
#[tokio::test]
async fn dispatch_gateway_sends_the_responses_request() {
    let transport =
        StubTransport::new(HttpResponse::json(StatusCode::OK, &json!({ "output": [] })));
    let env = env();
    let response = XaiAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            &gateway_request(),
            &DispatchOptions::default(),
        )
        .await
        .expect("dispatch");

    assert!(response.ok);

    let seen = transport.seen.lock().expect("lock");
    assert_eq!(seen[0].method, http::Method::POST);
    assert_eq!(seen[0].url, "https://api.x.ai/v1/responses");
    assert_eq!(
        seen[0].headers.get("content-type").expect("ctype"),
        "application/json"
    );
    assert_eq!(
        seen[0]
            .headers
            .get("authorization")
            .expect("auth")
            .to_str()
            .expect("ascii"),
        format!("Bearer {SECRET}")
    );
    assert_eq!(
        seen[0].timeout_ms, 180_000,
        "`hasTools` selects the exec timeout"
    );
    assert_eq!(
        seen[0].body.as_deref().expect("body"),
        r#"{"model":"grok-4","input":[{"role":"system","content":"Be terse."},{"role":"user","content":"Hello"},{"role":"assistant","content":"Hi"}],"store":false,"max_output_tokens":64,"text":{"format":{"type":"json_schema","name":"answer","schema":{"type":"object"},"strict":false}},"temperature":0.25,"tools":[{"type":"function","name":"get_weather","description":"Look up the weather","parameters":{"type":"object"}}],"tool_choice":"auto","parallel_tool_calls":true}"#
    );
}

/// Response parsing: `output` items, text extraction, function calls, usage and
/// `json.model ?? request.model`.
#[tokio::test]
async fn dispatch_gateway_parses_text_usage_and_function_calls() {
    let transport = StubTransport::new(HttpResponse::json(
        StatusCode::OK,
        &json!({
            "id": "resp_1",
            "model": "grok-4-0709",
            "output": [
                { "type": "reasoning", "summary": [] },
                {
                    "type": "message",
                    "role": "assistant",
                    "content": [
                        { "type": "output_text", "text": " Hello" },
                        { "type": "refusal", "text": "nope" },
                        { "type": "output_text", "text": " world  " }
                    ]
                },
                {
                    "type": "function_call",
                    "name": "get_weather",
                    "arguments": "{\"city\":\"Berlin\"}",
                    "call_id": "c1"
                },
                { "type": "function_call", "name": "search", "arguments": "{oops" },
                { "type": "function_call", "name": "direct", "arguments": { "a": 1 } },
                { "type": "function_call", "name": "nothing" }
            ],
            "usage": { "input_tokens": 12, "output_tokens": 5, "total_tokens": 17 }
        }),
    ));
    let env = env();
    let response = XaiAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            &GatewayRequest::new("grok-4", vec![GatewayMessage::user("ping")]),
            &DispatchOptions::default(),
        )
        .await
        .expect("dispatch");

    assert!(response.ok);
    assert_eq!(
        response.text, "Hello world",
        "`join('')` plus one final trim"
    );
    assert_eq!(
        response.model, "grok-4-0709",
        "`json.model ?? request.model`"
    );
    assert_eq!(response.provider, "xai");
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
    assert_eq!(calls.len(), 4);
    assert_eq!(calls[0].name, "get_weather");
    assert_eq!(calls[0].args, Some(json!({ "city": "Berlin" })));
    assert_eq!(
        calls[1].args,
        Some(json!({ "raw": "{oops" })),
        "an unparsable `arguments` string becomes `{{ raw }}`"
    );
    assert_eq!(
        calls[2].args,
        Some(json!({ "a": 1 })),
        "an object is copied"
    );
    assert_eq!(calls[3].args, None, "`{{ name }}` carries no `args` key");
}

/// The optional body keys and both outcome keys disappear when the request and
/// the response carry none.
#[tokio::test]
async fn dispatch_gateway_omits_the_optional_keys() {
    let transport = StubTransport::new(HttpResponse::json(
        StatusCode::OK,
        &json!({
            "output": [
                { "type": "message", "content": [{ "type": "output_text", "text": "pong" }] }
            ]
        }),
    ));
    let env = env();
    let response = XaiAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            &GatewayRequest::new("grok-4", vec![GatewayMessage::user("ping")]),
            &DispatchOptions::default(),
        )
        .await
        .expect("dispatch");

    assert!(response.ok);
    assert_eq!(response.text, "pong");
    assert_eq!(response.model, "grok-4", "`json.model ?? request.model`");
    assert_eq!(response.usage, None);
    assert_eq!(response.function_calls, None);
    assert_eq!(response.rate_limits, None);
    assert_eq!(
        sent_body(&transport),
        r#"{"model":"grok-4","input":[{"role":"user","content":"ping"}],"store":false}"#
    );
    assert_eq!(
        transport.seen.lock().expect("lock")[0].timeout_ms,
        60_000,
        "no tools"
    );
}

/// `if (request.max_tokens)` is truthiness while `temperature !== undefined` is
/// not, so `0` is skipped for one and kept for the other (`index.ts:379-390`). An
/// empty tool list also neither adds `tools` nor the exec timeout.
#[tokio::test]
async fn dispatch_gateway_keeps_a_zero_temperature_and_drops_zero_max_tokens() {
    let transport =
        StubTransport::new(HttpResponse::json(StatusCode::OK, &json!({ "output": [] })));
    let env = env();
    let mut request = GatewayRequest::new("m", vec![GatewayMessage::user("hi")]);
    request.max_tokens = Some(0);
    request.temperature = Some(0.0);
    request.response_mime_type = Some("application/json".to_string());
    request.tools = Some(Vec::new());

    XaiAdapter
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
        r#"{"model":"m","input":[{"role":"user","content":"hi"}],"store":false,"text":{"format":{"type":"json_object"}},"temperature":0.0}"#
    );
    assert_eq!(transport.seen.lock().expect("lock")[0].timeout_ms, 60_000);
}

/// `if (input.length === 0)` short-circuits before the body is built
/// (`index.ts:362-370`), so no request is sent.
#[tokio::test]
async fn dispatch_gateway_short_circuits_an_empty_conversation() {
    let transport =
        StubTransport::new(HttpResponse::json(StatusCode::OK, &json!({ "output": [] })));
    let env = env();
    let response = XaiAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            &GatewayRequest::new("grok-4", Vec::new()),
            &DispatchOptions::default(),
        )
        .await
        .expect("dispatch");

    assert!(!response.ok);
    assert_eq!(response.error.as_deref(), Some("No valid messages to send"));
    assert_eq!(response.text, "");
    assert_eq!(response.model, "grok-4");
    assert_eq!(response.provider, "xai");
    assert!(
        transport.seen.lock().expect("lock").is_empty(),
        "the transport is never reached"
    );
}

/// The failure paths of `dispatchGateway`: an HTTP error, an `output` that cannot
/// be iterated, an undecodable body and a transport failure — all as
/// `{ ok: false, error }` (divergence 1).
#[tokio::test]
async fn dispatch_gateway_reports_an_http_error_with_the_inline_branch() {
    let transport = StubTransport::new(HttpResponse::json(
        StatusCode::TOO_MANY_REQUESTS,
        &json!({ "error": "rate limited" }),
    ));
    let env = env();
    let response = XaiAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            &gateway_request(),
            &DispatchOptions::default(),
        )
        .await
        .expect("dispatch");

    assert!(!response.ok);
    assert_eq!(response.error.as_deref(), Some("rate limited"));
    assert_eq!(response.text, "");
    assert_eq!(response.model, "grok-4");
    assert_eq!(response.provider, "xai");
    assert_eq!(response.usage, None);
}

/// `for (const item of output)` over a non-nullish non-array throws in JavaScript
/// (divergence 7); a string is iterable and equivalent to an empty list.
#[tokio::test]
async fn dispatch_gateway_reports_a_non_iterable_output_as_a_failure() {
    let env = env();
    for body in [json!({ "output": 5 }), json!({ "output": { "a": 1 } })] {
        let transport = StubTransport::new(HttpResponse::json(StatusCode::OK, &body));
        let response = XaiAdapter
            .dispatch_gateway(
                &context(SECRET),
                &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
                &GatewayRequest::new("m", vec![GatewayMessage::user("hi")]),
                &DispatchOptions::default(),
            )
            .await
            .expect("dispatch");
        assert!(!response.ok, "{body}");
        assert_eq!(
            response.error.as_deref(),
            Some(NOT_ITERABLE_MESSAGE),
            "{body}"
        );
    }

    let transport = StubTransport::new(HttpResponse::json(
        StatusCode::OK,
        &json!({ "output": "abc" }),
    ));
    let response = XaiAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            &GatewayRequest::new("m", vec![GatewayMessage::user("hi")]),
            &DispatchOptions::default(),
        )
        .await
        .expect("dispatch");
    assert!(response.ok, "a string is iterable and yields no items");
    assert_eq!(response.text, "");
}

/// `await response.json()` failing is the `SyntaxError` the `catch` reports; only
/// the text differs from V8 (divergence 5).
#[tokio::test]
async fn dispatch_gateway_reports_an_undecodable_body_as_a_failure() {
    let transport = StubTransport::new(HttpResponse::text(StatusCode::OK, "<html>nope</html>"));
    let env = env();
    let response = XaiAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            &GatewayRequest::new("m", vec![GatewayMessage::user("hi")]),
            &DispatchOptions::default(),
        )
        .await
        .expect("dispatch");

    assert!(!response.ok);
    assert!(response.text.is_empty());
    let error = response.error.expect("error");
    assert!(!error.is_empty(), "the `SyntaxError` text is reported");
}

/// `try { … } catch { }`: a transport failure becomes a failed response, never an
/// `Err` (divergence 1).
#[tokio::test]
async fn dispatch_gateway_reports_a_transport_failure_as_a_failed_response() {
    let env = env();
    let call = ProviderCall {
        transport: &UnreachableTransport,
        attachments: &NOOP_ATTACHMENT_STORE,
        env: &env,
    };
    let response = XaiAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call,
            &gateway_request(),
            &DispatchOptions::default(),
        )
        .await
        .expect("xai swallows the transport error");

    assert!(!response.ok);
    assert_eq!(
        response.error.as_deref(),
        Some("No HTTP transport is configured.")
    );
    assert_eq!(response.provider, "xai");
}

/// `options?.signal` is forwarded when the caller supplies one.
#[tokio::test]
async fn dispatch_gateway_forwards_the_abort_signal() {
    let transport =
        StubTransport::new(HttpResponse::json(StatusCode::OK, &json!({ "output": [] })));
    let env = env();
    let abort = crate::model_hub::http::AbortSignal::new();
    abort.abort();

    let response = XaiAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*transport, &NOOP_ATTACHMENT_STORE, &env),
            &GatewayRequest::new("m", vec![GatewayMessage::user("hi")]),
            &DispatchOptions {
                abort: Some(abort),
                ..DispatchOptions::default()
            },
        )
        .await
        .expect("an abort is a failed response, not an Err");

    assert!(!response.ok);
    assert_eq!(
        response.error.as_deref(),
        Some("The operation was aborted"),
        "divergence 12"
    );
    assert!(
        transport.seen.lock().expect("lock").is_empty(),
        "an already aborted signal never reaches the transport"
    );
}

/// The text collected so far is flushed before an inlined image
/// (`index.ts:168-179`).
#[tokio::test]
async fn dispatch_gateway_flushes_text_before_an_inlined_image() {
    let store = StubAttachmentStore::new(vec![("pixel.png", "image/png", b"PNGDATA".to_vec())]);
    let transport =
        StubTransport::new(HttpResponse::json(StatusCode::OK, &json!({ "output": [] })));
    let env = env();
    let request = GatewayRequest::new(
        "grok-4",
        vec![user_with_attachments(
            "  Look at this  ",
            vec![attachment("pixel.png", "image/png", 7, "pixel.png")],
        )],
    );

    XaiAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*transport, &store, &env),
            &request,
            &DispatchOptions::default(),
        )
        .await
        .expect("dispatch");

    assert_eq!(
        sent_body(&transport),
        r#"{"model":"grok-4","input":[{"role":"user","content":[{"type":"text","text":"Look at this"},{"type":"image_url","image_url":{"url":"data:image/png;base64,UE5HREFUQQ=="}}]}],"store":false}"#
    );
}

/// A text attachment is inlined as a snippet and an unreadable one degrades to the
/// placeholder, both joined with a blank line (`index.ts:184-203`).
#[tokio::test]
async fn dispatch_gateway_inlines_text_snippets_and_placeholders() {
    let store =
        StubAttachmentStore::new(vec![("note.txt", "text/plain", b"  hi there  ".to_vec())]);
    let transport =
        StubTransport::new(HttpResponse::json(StatusCode::OK, &json!({ "output": [] })));
    let env = env();
    let request = GatewayRequest::new(
        "grok-4",
        vec![user_with_attachments(
            "Summary",
            vec![
                attachment("note.txt", "text/plain", 12, "note.txt"),
                attachment("report.pdf", "application/pdf", 9, "report.pdf"),
            ],
        )],
    );

    XaiAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*transport, &store, &env),
            &request,
            &DispatchOptions::default(),
        )
        .await
        .expect("dispatch");

    assert_eq!(
        sent_body(&transport),
        r#"{"model":"grok-4","input":[{"role":"user","content":[{"type":"text","text":"Summary\n\nAttachment note.txt (text/plain):\nhi there\n\n[Attachment: report.pdf (application/pdf, 9 bytes)]"}]}],"store":false}"#
    );
}

/// Only the **last** user message with attachments may inline binary data
/// (`index.ts:116-123`); every earlier one degrades to the placeholder.
#[tokio::test]
async fn only_the_latest_user_message_inlines_binary_attachments() {
    let store = StubAttachmentStore::new(vec![
        ("old.png", "image/png", b"PNGDATA".to_vec()),
        ("new.png", "image/png", b"PNGDATA".to_vec()),
    ]);
    let transport =
        StubTransport::new(HttpResponse::json(StatusCode::OK, &json!({ "output": [] })));
    let env = env();
    let request = GatewayRequest::new(
        "grok-4",
        vec![
            user_with_attachments(
                "first",
                vec![attachment("old.png", "image/png", 7, "old.png")],
            ),
            GatewayMessage::new(GatewayRole::Assistant, "ok"),
            user_with_attachments(
                "second",
                vec![attachment("new.png", "image/png", 7, "new.png")],
            ),
        ],
    );

    XaiAdapter
        .dispatch_gateway(
            &context(SECRET),
            &call(&*transport, &store, &env),
            &request,
            &DispatchOptions::default(),
        )
        .await
        .expect("dispatch");

    assert_eq!(
        sent_body(&transport),
        r#"{"model":"grok-4","input":[{"role":"user","content":[{"type":"text","text":"first\n\n[Attachment: old.png (image/png, 7 bytes)]"}]},{"role":"assistant","content":"ok"},{"role":"user","content":[{"type":"text","text":"second"},{"type":"image_url","image_url":{"url":"data:image/png;base64,UE5HREFUQQ=="}}]}],"store":false}"#
    );
}

/// Every message yields exactly one input entry, and whitespace-only content
/// contributes no leading text part (`index.ts:156-160`).
#[test]
fn build_xai_input_messages_keeps_every_message_and_drops_blank_content() {
    let store = NOOP_ATTACHMENT_STORE;
    let input = build_xai_input_messages(
        &store,
        &[
            GatewayMessage::new(GatewayRole::System, "be terse"),
            GatewayMessage::new(GatewayRole::Assistant, "hi"),
            user_with_attachments(
                "   ",
                vec![attachment("a.pdf", "application/pdf", 3, "a.pdf")],
            ),
        ],
    );

    assert_eq!(
        input,
        vec![
            json!({ "role": "system", "content": "be terse" }),
            json!({ "role": "assistant", "content": "hi" }),
            json!({
                "role": "user",
                "content": [{ "type": "text", "text": "[Attachment: a.pdf (application/pdf, 3 bytes)]" }]
            }),
        ]
    );
}

/// An empty conversation produces no input at all, which is what the
/// short-circuit keys off.
#[test]
fn build_xai_input_messages_is_empty_for_no_messages() {
    assert!(build_xai_input_messages(&NOOP_ATTACHMENT_STORE, &[]).is_empty());
}

/// `mapResponseFormat` (`index.ts:65-87`).
#[test]
fn map_response_format_follows_the_typescript_precedence() {
    assert_eq!(
        map_response_format(Some(&json!({ "type": "json_object" })), None),
        Some(json!({ "type": "json_object" }))
    );
    // The Responses shape is flat, and `strict` defaults to `true`.
    assert_eq!(
        map_response_format(
            Some(&json!({
                "type": "json_schema",
                "json_schema": { "name": "answer", "schema": { "type": "object" } }
            })),
            None
        ),
        Some(json!({
            "type": "json_schema",
            "name": "answer",
            "schema": { "type": "object" },
            "strict": true
        }))
    );
    // `typed.json_schema.strict !== false` — only an explicit `false` turns it off.
    assert_eq!(
        map_response_format(
            Some(&json!({
                "type": "json_schema",
                "json_schema": { "name": "a", "schema": {}, "strict": false }
            })),
            None
        ),
        Some(json!({ "type": "json_schema", "name": "a", "schema": {}, "strict": false }))
    );
    // `String(name)` coerces a non-string name.
    assert_eq!(
        map_response_format(
            Some(&json!({ "type": "json_schema", "json_schema": { "name": 7, "schema": {} } })),
            None
        ),
        Some(json!({ "type": "json_schema", "name": "7", "schema": {}, "strict": true }))
    );
    // A falsy `name` or `schema` drops the whole `json_schema` branch, which then
    // falls through to the `responseMimeType` test.
    assert_eq!(
        map_response_format(
            Some(&json!({ "type": "json_schema", "json_schema": { "name": "a" } })),
            Some("application/json")
        ),
        Some(json!({ "type": "json_object" }))
    );
    assert_eq!(
        map_response_format(
            Some(&json!({
                "type": "json_schema",
                "json_schema": { "name": "", "schema": { "a": 1 } }
            })),
            None
        ),
        None
    );
    // The `responseMimeType` fallback and its negative case.
    assert_eq!(
        map_response_format(None, Some("application/json")),
        Some(json!({ "type": "json_object" }))
    );
    assert_eq!(map_response_format(None, Some("text/plain")), None);
    assert_eq!(map_response_format(None, None), None);
    // A non-object `responseFormat` is ignored.
    assert_eq!(map_response_format(Some(&json!([1])), None), None);
    assert_eq!(map_response_format(Some(&json!("json_object")), None), None);
}

/// `mapOpenAIToolToXAI` (`index.ts:214-257`).
#[test]
fn map_openai_tool_to_xai_accepts_the_direct_and_the_nested_shape() {
    assert_eq!(
        map_openai_tool_to_xai(&json!({
            "type": "function",
            "name": "get_weather",
            "description": "Look up the weather",
            "parameters": { "type": "object" },
            "strict": true
        })),
        Some(json!({
            "type": "function",
            "name": "get_weather",
            "description": "Look up the weather",
            "parameters": { "type": "object" },
            "strict": true
        }))
    );
    // The nested `function` shape, with the name trimmed and `strict: false` kept.
    assert_eq!(
        map_openai_tool_to_xai(&json!({
            "type": "function",
            "function": {
                "name": " nested ",
                "parameters": { "type": "object", "properties": {} },
                "strict": false
            }
        })),
        Some(json!({
            "type": "function",
            "name": "nested",
            "parameters": { "type": "object", "properties": {} },
            "strict": false
        }))
    );
    // `??` is nullish: an empty description survives, `parameters: null` falls
    // through to the nested value.
    assert_eq!(
        map_openai_tool_to_xai(&json!({
            "type": "function",
            "name": "direct",
            "description": "",
            "parameters": null,
            "function": {
                "name": "nested",
                "description": "nested",
                "parameters": { "type": "object" }
            }
        })),
        Some(json!({
            "type": "function",
            "name": "direct",
            "description": "",
            "parameters": { "type": "object" }
        }))
    );
    // Dropped shapes: no `type`, a different `type`, an empty name, a non-object
    // and an array.
    assert_eq!(map_openai_tool_to_xai(&json!({ "name": "x" })), None);
    assert_eq!(
        map_openai_tool_to_xai(&json!({ "type": "custom", "name": "x" })),
        None
    );
    assert_eq!(
        map_openai_tool_to_xai(&json!({ "type": "function", "name": "   " })),
        None
    );
    assert_eq!(map_openai_tool_to_xai(&json!("x")), None);
    assert_eq!(
        map_openai_tool_to_xai(&json!([{ "type": "function", "name": "x" }])),
        None
    );
}

/// `extractXAIFunctionCalls` (`index.ts:259-290`) for every `arguments` shape.
#[test]
fn extract_xai_function_calls_handles_every_arguments_shape() {
    let output = vec![
        json!({ "type": "message", "content": [] }),
        json!({ "type": "function_call", "name": "parsed", "arguments": "{\"a\":1}" }),
        json!({ "type": "function_call", "name": "raw", "arguments": "{oops" }),
        json!({ "type": "function_call", "name": "object", "arguments": { "a": 1 } }),
        json!({ "type": "function_call", "name": "array", "arguments": [1, 2] }),
        json!({ "type": "function_call", "name": "scalar", "arguments": 5 }),
        json!({ "type": "function_call", "name": "missing" }),
        json!({ "type": "function_call" }),
        json!("not an object"),
        json!([{ "type": "function_call", "name": "in an array" }]),
    ];

    let calls = extract_xai_function_calls(&output);

    assert_eq!(calls.len(), 6);
    assert_eq!(calls[0].name, "parsed");
    assert_eq!(calls[0].args, Some(json!({ "a": 1 })));
    assert_eq!(calls[1].name, "raw");
    assert_eq!(calls[1].args, Some(json!({ "raw": "{oops" })));
    assert_eq!(calls[2].args, Some(json!({ "a": 1 })));
    assert_eq!(
        calls[3].args,
        Some(json!([1, 2])),
        "an array is `typeof 'object'` too"
    );
    assert_eq!(calls[4].args, None, "a non-object leaves `args` unset");
    assert_eq!(calls[5].args, None);
}

/// `extractTextFromXAIOutput` (`index.ts:292-318`) joins with no separator and
/// trims once.
#[test]
fn extract_text_from_xai_output_joins_output_text_and_trims_once() {
    let output = vec![
        json!({ "type": "function_call", "name": "x" }),
        json!({
            "type": "message",
            "content": [
                { "type": "output_text", "text": " Hello" },
                { "type": "output_text" },
                { "type": "output_text", "text": 5 },
                { "type": "refusal", "text": "nope" },
                "raw"
            ]
        }),
        json!({ "type": "message", "content": "not an array" }),
        json!({
            "type": "message",
            "content": [{ "type": "output_text", "text": " world  " }]
        }),
    ];

    assert_eq!(extract_text_from_xai_output(&output), "Hello world");
    assert_eq!(extract_text_from_xai_output(&[]), "");
}

/// `json.usage ? { … } : undefined` (`index.ts:459-465`).
#[test]
fn extract_xai_usage_uses_truthiness_and_does_not_sum() {
    assert_eq!(
        extract_xai_usage(&json!({
            "usage": { "input_tokens": 3, "output_tokens": 1, "total_tokens": 7 }
        })),
        Some(GatewayUsage {
            prompt_tokens: 3,
            completion_tokens: 1,
            total_tokens: 7,
        }),
        "`total_tokens` comes from the response, not from a sum"
    );
    assert_eq!(
        extract_xai_usage(&json!({ "usage": {} })),
        Some(GatewayUsage::default()),
        "`{{}}` is truthy, so three zeros"
    );
    assert_eq!(extract_xai_usage(&json!({ "usage": null })), None);
    assert_eq!(extract_xai_usage(&json!({ "usage": 0 })), None);
    assert_eq!(extract_xai_usage(&json!({ "usage": false })), None);
    assert_eq!(extract_xai_usage(&json!({ "usage": "" })), None);
    assert_eq!(extract_xai_usage(&json!({})), None);
    // A fractional or non-numeric count has no `i64` reading and becomes `0`.
    assert_eq!(
        extract_xai_usage(&json!({
            "usage": { "input_tokens": 1.5, "output_tokens": -2, "total_tokens": "9" }
        })),
        Some(GatewayUsage {
            prompt_tokens: 0,
            completion_tokens: -2,
            total_tokens: 0,
        })
    );
}

/// `json.model ?? request.model` (`index.ts:456`), including divergence 6.
#[test]
fn extract_xai_model_falls_back_on_a_nullish_or_non_string_model() {
    assert_eq!(
        extract_xai_model(&json!({ "model": "grok-4-0709" }), "request"),
        "grok-4-0709"
    );
    assert_eq!(extract_xai_model(&json!({}), "request"), "request");
    assert_eq!(
        extract_xai_model(&json!({ "model": null }), "request"),
        "request"
    );
    assert_eq!(
        extract_xai_model(&json!({ "model": 5 }), "request"),
        "request",
        "a non-string model cannot be copied into a `String` field"
    );
}

/// The inline error branch (`index.ts:419-442`), which is *not* the shared
/// `parseErrorMessage`.
#[test]
fn error_message_for_failed_response_matches_the_inline_branch() {
    let failed = |body: &str| {
        error_message_for_failed_response(&HttpResponse::text(StatusCode::BAD_REQUEST, body))
    };

    assert_eq!(failed(r#"{"error":"boom"}"#), "boom");
    assert_eq!(failed(r#"{"error":{"message":"nested"}}"#), "nested");
    // A top-level `message` is not consulted, unlike `http.ts:50-69`.
    assert_eq!(failed(r#"{"message":"top"}"#), r#"{"message":"top"}"#);
    // `typeof … === 'string'` accepts an empty string, and it beats
    // `error.message` because the string branch comes first.
    assert_eq!(failed(r#"{"error":""}"#), "");
    assert_eq!(failed(r#"{"error":{"message":""}}"#), "");
    assert_eq!(
        failed(r#"{"error":{"message":5}}"#),
        r#"{"error":{"message":5}}"#
    );
    // An unparsable body is used verbatim and untrimmed; a body that parsed to
    // `null` throws on the property access and lands here too.
    assert_eq!(failed("  upstream died  "), "  upstream died  ");
    assert_eq!(failed("<html>nope</html>"), "<html>nope</html>");
    assert_eq!(failed("null"), "null");
    assert_eq!(failed("[]"), "[]");
    // Only an empty body falls back to the status line — without a reason phrase.
    assert_eq!(failed(""), "HTTP 400");
}
