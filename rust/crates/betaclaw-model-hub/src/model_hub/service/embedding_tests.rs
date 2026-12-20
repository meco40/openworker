use std::collections::VecDeque;
use std::sync::Mutex;

use http::{Method, StatusCode};

use super::*;
use crate::model_hub::crypto::encrypt_secret_with_iv;
use crate::model_hub::http::{BoxFuture, HttpError};
use crate::model_hub::service::gateway::NoopObserver;
use crate::model_hub::service::refresh::NoCodexRefresh;
use crate::model_hub::service::test_doubles::{no_attachments, StubRepository};
use crate::model_hub::types::{EncryptedSecretPayloadJson, PipelineModelEntry, PipelineStatus};

/// The key of `crypto.rs`'s `node> encryptSecret(…)` transcript.
const KEY: &str = "test-only-encryption-key-32bytes";
/// The secret `service-embeddings.test.ts` mocks `decryptSecret` to return.
const SECRET: &str = "gemini-secret";

/// A transport that replays scripted responses and records every request,
/// modelled on the stub in `providers/gemini.rs`.
///
/// An exhausted queue answers with a transport failure instead of an empty
/// success, so a test that expects "no request was sent" fails loudly.
struct StubTransport {
    responses: Mutex<VecDeque<Result<HttpResponse, HttpError>>>,
    seen: Mutex<Vec<HttpRequest>>,
}

impl StubTransport {
    fn new(responses: Vec<Result<HttpResponse, HttpError>>) -> Self {
        Self {
            responses: Mutex::new(responses.into()),
            seen: Mutex::new(Vec::new()),
        }
    }

    fn json(status: StatusCode, value: &Value) -> Self {
        Self::new(vec![Ok(HttpResponse::json(status, value))])
    }

    fn text(status: StatusCode, body: &str) -> Self {
        Self::new(vec![Ok(HttpResponse::text(status, body))])
    }

    fn failing(error: HttpError) -> Self {
        Self::new(vec![Err(error)])
    }

    fn requests(&self) -> Vec<HttpRequest> {
        self.seen.lock().expect("lock").clone()
    }

    /// The single request the transport saw, as `(url, body)`.
    fn only_request(&self) -> (String, Value) {
        let requests = self.requests();
        assert_eq!(requests.len(), 1, "exactly one request");
        let request = &requests[0];
        let body = request
            .body
            .as_deref()
            .map(|body| serde_json::from_str::<Value>(body).expect("json body"))
            .unwrap_or(Value::Null);
        (request.url.clone(), body)
    }
}

impl HttpTransport for StubTransport {
    fn send<'a>(&'a self, request: HttpRequest) -> BoxFuture<'a, Result<HttpResponse, HttpError>> {
        self.seen.lock().expect("lock").push(request.clone());
        let response = self
            .responses
            .lock()
            .expect("lock")
            .pop_front()
            .unwrap_or_else(|| {
                Err(HttpError::Transport(
                    "no scripted response left".to_string(),
                ))
            });
        Box::pin(async move { response })
    }
}

fn dependencies<'a>(
    transport: &'a StubTransport,
    env: &'a EnvOverrides,
) -> ServiceDependencies<'a> {
    static NO_OBSERVER: NoopObserver = NoopObserver;
    static NO_CODEX_REFRESH: NoCodexRefresh = NoCodexRefresh;
    ServiceDependencies {
        transport,
        attachments: no_attachments(),
        observer: &NO_OBSERVER,
        env,
        codex: &NO_CODEX_REFRESH,
    }
}

fn account(
    provider_id: &str,
    secret: &str,
    auth_method: ProviderAuthMethod,
) -> ProviderAccountRecord {
    let encrypted = encrypt_secret_with_iv(secret, KEY, "default", &[7u8; 12]).expect("encrypt");
    ProviderAccountRecord {
        id: format!("acc-{provider_id}"),
        provider_id: provider_id.to_string(),
        label: provider_id.to_string(),
        auth_method,
        secret_masked: "****".to_string(),
        has_refresh_token: false,
        created_at: "2026-02-23T00:00:00.000Z".to_string(),
        updated_at: "2026-02-23T00:00:00.000Z".to_string(),
        last_check_at: None,
        last_check_ok: None,
        last_check_message: None,
        encrypted_secret: EncryptedSecretPayloadJson::from_payload(&encrypted),
        encrypted_refresh_token: None,
    }
}

/// `buildEmbeddingPipelineEntry` of `service-embeddings.test.ts:41-53`.
fn entry(provider_id: &str, account_id: &str, model_name: &str) -> PipelineModelEntry {
    PipelineModelEntry {
        id: "embed-1".to_string(),
        profile_id: EMBEDDING_PROFILE_ID.to_string(),
        account_id: account_id.to_string(),
        provider_id: provider_id.to_string(),
        model_name: model_name.to_string(),
        reasoning_effort: None,
        priority: 1,
        status: PipelineStatus::Active,
        created_at: "2026-02-23T00:00:00.000Z".to_string(),
        updated_at: "2026-02-23T00:00:00.000Z".to_string(),
    }
}

fn embed_content(payload: Value) -> EmbeddingInput {
    EmbeddingInput {
        operation: EmbeddingOperation::EmbedContent,
        payload,
    }
}

fn batch_embed_contents(payload: Value) -> EmbeddingInput {
    EmbeddingInput {
        operation: EmbeddingOperation::BatchEmbedContents,
        payload,
    }
}

/// The `p1-embeddings` pipeline of a Gemini account with the catalog model of
/// `buildEmbeddingPipelineEntry`.
fn gemini_repository() -> StubRepository {
    StubRepository::default()
        .with_accounts(vec![account("gemini", SECRET, ProviderAuthMethod::ApiKey)])
        .with_pipeline(vec![entry("gemini", "acc-gemini", "text-embedding-004")])
}

/// `service-embeddings.test.ts:236` — "uses active embedding pipeline model
/// when payload.model is missing". The payload reaches the SDK as
/// `{ model: 'text-embedding-004', contents: ['hello'] }`; on the wire that is
/// `models/text-embedding-004:batchEmbedContents` (see the module header).
#[tokio::test]
async fn gemini_uses_the_pipeline_default_model_when_the_payload_has_none() {
    let repository = gemini_repository();
    let transport = StubTransport::json(
        StatusCode::OK,
        &json!({ "embeddings": [{ "values": [3, 2, 1] }] }),
    );
    let env = EnvOverrides::new();
    let deps = dependencies(&transport, &env);

    let result = dispatch_embedding(
        &repository,
        KEY,
        &embed_content(json!({ "contents": ["hello"] })),
        &deps,
    )
    .await
    .expect("dispatch");

    assert_eq!(result, json!({ "embeddings": [{ "values": [3, 2, 1] }] }));
    let requests = transport.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].method, Method::POST);
    assert_eq!(
            requests[0].url,
            "https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:batchEmbedContents"
        );
    assert_eq!(
        requests[0].headers.get("x-goog-api-key").expect("key"),
        SECRET
    );
    assert_eq!(
        requests[0]
            .headers
            .get("content-type")
            .expect("content type"),
        "application/json"
    );
    assert_eq!(
        requests[0].timeout_ms, DEFAULT_REQUEST_TIMEOUT_MS,
        "the SDK call carries no deadline of its own"
    );
    assert_eq!(
        serde_json::from_str::<Value>(requests[0].body.as_deref().expect("body")).expect("json"),
        json!({
            "requests": [{
                "content": { "role": "user", "parts": [{ "text": "hello" }] },
                "model": "models/text-embedding-004",
            }]
        })
    );
}

/// `service-embeddings.test.ts:214` — "dispatches embedContent operation
/// directly": a payload-carried model wins over the pipeline default.
#[tokio::test]
async fn gemini_keeps_the_payload_model_and_contents_array() {
    let repository = gemini_repository();
    let transport = StubTransport::json(
        StatusCode::OK,
        &json!({ "embeddings": [{ "values": [0.1, 0.2] }] }),
    );
    let env = EnvOverrides::new();
    let deps = dependencies(&transport, &env);

    let result = dispatch_embedding(
        &repository,
        KEY,
        &embed_content(json!({
            "model": "text-embedding-004",
            "contents": ["hello world"],
        })),
        &deps,
    )
    .await
    .expect("dispatch");

    assert_eq!(result, json!({ "embeddings": [{ "values": [0.1, 0.2] }] }));
    let (url, body) = transport.only_request();
    assert!(url.ends_with("/models/text-embedding-004:batchEmbedContents"));
    assert_eq!(
        body,
        json!({
            "requests": [{
                "content": { "role": "user", "parts": [{ "text": "hello world" }] },
                "model": "models/text-embedding-004",
            }]
        })
    );
}

/// The unknown operation is echoed verbatim (`service-embeddings.test.ts:347`)
/// and nothing is sent.
#[tokio::test]
async fn gemini_echoes_an_unknown_operation() {
    let repository = gemini_repository();
    let transport = StubTransport::json(StatusCode::OK, &json!({}));
    let env = EnvOverrides::new();
    let deps = dependencies(&transport, &env);

    let input = EmbeddingInput {
        operation: EmbeddingOperation::Other("unknown".to_string()),
        payload: json!({}),
    };
    let result = dispatch_embedding(&repository, KEY, &input, &deps)
        .await
        .expect("dispatch");

    assert_eq!(
        result,
        json!({ "error": "Unknown embedding operation: unknown" })
    );
    assert!(transport.requests().is_empty());
}

/// `service-embeddings.test.ts:198` — "returns error when decrypted Gemini
/// secret is empty": the trim decides and the SDK is never reached.
#[tokio::test]
async fn gemini_reports_an_empty_secret() {
    let repository = StubRepository::default()
        .with_accounts(vec![account("gemini", "  ", ProviderAuthMethod::ApiKey)])
        .with_pipeline(vec![entry("gemini", "acc-gemini", "text-embedding-004")]);
    let transport = StubTransport::json(StatusCode::OK, &json!({}));
    let env = EnvOverrides::new();
    let deps = dependencies(&transport, &env);

    let result = dispatch_embedding(
        &repository,
        KEY,
        &embed_content(json!({ "model": "text-embedding-004", "contents": ["hello"] })),
        &deps,
    )
    .await
    .expect("dispatch");

    assert_eq!(
        result,
        json!({ "error": "Gemini account secret is missing or empty." })
    );
    assert!(transport.requests().is_empty());
}

/// A secret that cannot be decrypted escapes as `Err`, because `decryptSecret`
/// sits in front of the `try` of `gemini.ts:31`.
#[tokio::test]
async fn gemini_reports_a_secret_that_cannot_be_decrypted() {
    let mut record = account("gemini", SECRET, ProviderAuthMethod::ApiKey);
    record.encrypted_secret.iv = "not-base64!".to_string();
    let repository = StubRepository::default()
        .with_accounts(vec![record])
        .with_pipeline(vec![entry("gemini", "acc-gemini", "text-embedding-004")]);
    let transport = StubTransport::json(StatusCode::OK, &json!({}));
    let env = EnvOverrides::new();
    let deps = dependencies(&transport, &env);

    let error = dispatch_embedding(
        &repository,
        KEY,
        &embed_content(json!({ "contents": ["hello"] })),
        &deps,
    )
    .await
    .expect_err("malformed payload");

    assert!(matches!(error, ServiceError::Crypto(_)), "{error:?}");
}

/// `service-embeddings.test.ts:290` — "falls back from batchEmbedContents to
/// embedContent by extracting payload contents": the extracted
/// `{ model, contents }` pair is what reaches the SDK.
#[tokio::test]
async fn gemini_batch_falls_back_to_the_extracted_contents() {
    let repository = gemini_repository();
    let transport = StubTransport::json(
        StatusCode::OK,
        &json!({ "embeddings": [{ "values": [9, 9, 9] }] }),
    );
    let env = EnvOverrides::new();
    let deps = dependencies(&transport, &env);

    let result = dispatch_embedding(
            &repository,
            KEY,
            &batch_embed_contents(json!({
                "requests": [
                    { "model": " text-embedding-004 ", "contents": ["alpha", { "parts": [{ "text": "beta" }] }] },
                    { "model": "text-embedding-004", "content": { "parts": [{ "text": "gamma" }] } },
                ]
            })),
            &deps,
        )
        .await
        .expect("dispatch");

    assert_eq!(result, json!({ "embeddings": [{ "values": [9, 9, 9] }] }));
    let (url, body) = transport.only_request();
    assert!(url.ends_with("/models/text-embedding-004:batchEmbedContents"));
    assert_eq!(
        body,
        json!({
            "requests": [
                { "content": { "role": "user", "parts": [{ "text": "alpha" }] }, "model": "models/text-embedding-004" },
                { "content": { "role": "user", "parts": [{ "text": "beta" }] }, "model": "models/text-embedding-004" },
                { "content": { "role": "user", "parts": [{ "text": "gamma" }] }, "model": "models/text-embedding-004" },
            ]
        })
    );
}

/// `service-embeddings.test.ts:326` — "returns empty embeddings when batch
/// fallback payload is not extractable".
#[tokio::test]
async fn gemini_batch_reports_empty_embeddings_for_an_inextricable_payload() {
    let repository = gemini_repository();
    let transport = StubTransport::json(StatusCode::OK, &json!({}));
    let env = EnvOverrides::new();
    let deps = dependencies(&transport, &env);

    let result = dispatch_embedding(
        &repository,
        KEY,
        &batch_embed_contents(json!({
            "requests": [{ "model": "text-embedding-004", "contents": [] }]
        })),
        &deps,
    )
    .await
    .expect("dispatch");

    assert_eq!(result, json!({ "embeddings": [] }));
    assert!(transport.requests().is_empty());
}

/// The payload shape `world-model/embeddings/provider.ts:53-55` and
/// `mem0EmbedderSync.ts:210` actually send: `{ model, input }`. The SDK's
/// transformer reads `contents`/`content` only, so the missing `contents`
/// trips the `requests[]` writer of `setValueByPath` — the message the SDK
/// throws and `gemini.ts:54` reports.
#[tokio::test]
async fn gemini_reports_the_sdk_writer_error_for_an_input_only_payload() {
    let repository = gemini_repository();
    let transport = StubTransport::json(StatusCode::OK, &json!({}));
    let env = EnvOverrides::new();
    let deps = dependencies(&transport, &env);

    let result = dispatch_embedding(
        &repository,
        KEY,
        &embed_content(json!({
            "model": "text-embedding-004",
            "input": "local memory",
        })),
        &deps,
    )
    .await
    .expect("dispatch");

    assert_eq!(
        result,
        json!({ "error": "Value must be a list given an array path requests[]" })
    );
    assert!(transport.requests().is_empty());
}

/// Without a payload model and without a pipeline model the `formatMap`
/// template throws, because `_url.model` stays unset.
#[tokio::test]
async fn gemini_reports_the_missing_url_key() {
    let repository = StubRepository::default()
        .with_accounts(vec![account("gemini", SECRET, ProviderAuthMethod::ApiKey)])
        .with_pipeline(vec![entry("gemini", "acc-gemini", "")]);
    let transport = StubTransport::json(StatusCode::OK, &json!({}));
    let env = EnvOverrides::new();
    let deps = dependencies(&transport, &env);

    let result = dispatch_embedding(
        &repository,
        KEY,
        &embed_content(json!({ "contents": ["hello"] })),
        &deps,
    )
    .await
    .expect("dispatch");

    assert_eq!(
        result,
        json!({ "error": "Key 'model' not found in valueMap." })
    );
    assert!(transport.requests().is_empty());
}

/// A `config` field the Gemini API does not support fails before the request
/// is built (`dist/index.mjs:12177-12186`).
#[tokio::test]
async fn gemini_rejects_an_unsupported_config_field() {
    let repository = gemini_repository();
    let transport = StubTransport::json(StatusCode::OK, &json!({}));
    let env = EnvOverrides::new();
    let deps = dependencies(&transport, &env);

    let result = dispatch_embedding(
        &repository,
        KEY,
        &embed_content(json!({
            "model": "text-embedding-004",
            "contents": ["hello"],
            "config": { "taskType": "RETRIEVAL_DOCUMENT", "autoTruncate": true },
        })),
        &deps,
    )
    .await
    .expect("dispatch");

    assert_eq!(
        result,
        json!({ "error": "autoTruncate parameter is not supported in Gemini API." })
    );
    assert!(transport.requests().is_empty());
}

/// A supported `config.taskType` lands on every `requests[]` entry.
#[tokio::test]
async fn gemini_copies_the_config_task_type_onto_every_request() {
    let repository = gemini_repository();
    let transport = StubTransport::json(
        StatusCode::OK,
        &json!({ "embeddings": [{ "values": [1] }] }),
    );
    let env = EnvOverrides::new();
    let deps = dependencies(&transport, &env);

    dispatch_embedding(
        &repository,
        KEY,
        &embed_content(json!({
            "model": "text-embedding-004",
            "contents": ["a", "b"],
            "config": { "taskType": "RETRIEVAL_DOCUMENT" },
        })),
        &deps,
    )
    .await
    .expect("dispatch");

    let (_, body) = transport.only_request();
    assert_eq!(
        body,
        json!({
            "requests": [
                { "content": { "role": "user", "parts": [{ "text": "a" }] }, "taskType": "RETRIEVAL_DOCUMENT", "model": "models/text-embedding-004" },
                { "content": { "role": "user", "parts": [{ "text": "b" }] }, "taskType": "RETRIEVAL_DOCUMENT", "model": "models/text-embedding-004" },
            ]
        })
    );
}

/// A failed Gemini call reports the SDK's `JSON.stringify(await
/// response.json())` message (`dist/index.mjs:7512-7536`).
#[tokio::test]
async fn gemini_reports_the_serialised_api_error_body() {
    let repository = gemini_repository();
    let transport = StubTransport::json(
        StatusCode::BAD_REQUEST,
        &json!({
            "error": {
                "code": 400,
                "message": "Invalid JSON payload",
                "status": "INVALID_ARGUMENT",
            }
        }),
    );
    let env = EnvOverrides::new();
    let deps = dependencies(&transport, &env);

    let result = dispatch_embedding(
        &repository,
        KEY,
        &embed_content(json!({ "model": "text-embedding-004", "contents": ["hello"] })),
        &deps,
    )
    .await
    .expect("dispatch");

    assert_eq!(
        result,
        json!({
            "error": "{\"error\":{\"code\":400,\"message\":\"Invalid JSON payload\",\"status\":\"INVALID_ARGUMENT\"}}"
        })
    );
}

/// A failed Gemini call without a JSON content type synthesises
/// `{ error: { message, code, status } }` (`dist/index.mjs:7520-7527`).
#[tokio::test]
async fn gemini_reports_a_synthesised_error_body() {
    let repository = gemini_repository();
    let transport = StubTransport::text(StatusCode::BAD_GATEWAY, "upstream died");
    let env = EnvOverrides::new();
    let deps = dependencies(&transport, &env);

    let result = dispatch_embedding(
        &repository,
        KEY,
        &embed_content(json!({ "model": "text-embedding-004", "contents": ["hello"] })),
        &deps,
    )
    .await
    .expect("dispatch");

    assert_eq!(
        result,
        json!({
            "error": "{\"error\":{\"message\":\"upstream died\",\"code\":502,\"status\":\"Bad Gateway\"}}"
        })
    );
}

/// The `try { … } catch` of `gemini.ts:53-56` turns a transport failure into
/// `{ error: message }` instead of letting it escape.
#[tokio::test]
async fn gemini_turns_a_transport_failure_into_an_error_record() {
    let repository = gemini_repository();
    let transport = StubTransport::failing(HttpError::Transport("socket closed".to_string()));
    let env = EnvOverrides::new();
    let deps = dependencies(&transport, &env);

    let result = dispatch_embedding(
        &repository,
        KEY,
        &embed_content(json!({ "model": "text-embedding-004", "contents": ["hello"] })),
        &deps,
    )
    .await
    .expect("dispatch");

    assert_eq!(result, json!({ "error": "socket closed" }));
}

/// A `200` whose body is not JSON is the SDK's `response.json()` rejection.
#[tokio::test]
async fn gemini_reports_an_unparsable_success_body() {
    let repository = gemini_repository();
    let transport = StubTransport::text(StatusCode::OK, "<html>nope</html>");
    let env = EnvOverrides::new();
    let deps = dependencies(&transport, &env);

    let result = dispatch_embedding(
        &repository,
        KEY,
        &embed_content(json!({ "model": "text-embedding-004", "contents": ["hello"] })),
        &deps,
    )
    .await
    .expect("dispatch");

    let error = result
        .get("error")
        .and_then(Value::as_str)
        .expect("an error message");
    assert!(error.contains("expected value"), "{error}");
}

/// `normalizeOpenAICompatibleEmbeddingInput` (`openaiCompatible.ts:10-58`),
/// including the `||` fallbacks and the `dimensions` rule of
/// `service-embeddings.test.ts:437`.
#[test]
fn normalize_prefers_the_payload_model_and_walks_the_input_shapes() {
    let operation = EmbeddingOperation::EmbedContent;

    // A string input is trimmed and wrapped in a one-element list.
    assert_eq!(
        normalize_openai_compatible_embedding_input(
            &operation,
            &json!({ "model": " m ", "input": "  hello  ", "dimensions": 1536 }),
            "fallback"
        ),
        Some(NormalizedEmbeddingInput {
            model: "m".to_string(),
            input: vec!["hello".to_string()],
            dimensions: Some(1536),
        })
    );

    // An array input drops non-strings and empty entries.
    assert_eq!(
        normalize_openai_compatible_embedding_input(
            &operation,
            &json!({ "input": [" a ", 7, "", "  ", "b"] }),
            " fallback "
        ),
        Some(NormalizedEmbeddingInput {
            model: "fallback".to_string(),
            input: vec!["a".to_string(), "b".to_string()],
            dimensions: None,
        })
    );

    // `dimensions` must be a positive number; `asPositiveInteger` decides.
    assert_eq!(
        normalize_openai_compatible_embedding_input(
            &operation,
            &json!({ "input": "a", "dimensions": 0 }),
            "fallback"
        )
        .expect("normalized")
        .dimensions,
        None
    );

    // `contents` (Gemini shape) is the embedContent fallback.
    assert_eq!(
        normalize_openai_compatible_embedding_input(
            &operation,
            &json!({ "contents": [{ "parts": [{ "text": " from parts " }] }, "from string"] }),
            "fallback"
        ),
        Some(NormalizedEmbeddingInput {
            model: "fallback".to_string(),
            input: vec!["from parts".to_string(), "from string".to_string()],
            dimensions: None,
        })
    );

    // `content` (singular) follows `contents`.
    assert_eq!(
        normalize_openai_compatible_embedding_input(
            &operation,
            &json!({ "content": " from content " }),
            "fallback"
        ),
        Some(NormalizedEmbeddingInput {
            model: "fallback".to_string(),
            input: vec!["from content".to_string()],
            dimensions: None,
        })
    );

    // No model at all is `null`.
    assert_eq!(
        normalize_openai_compatible_embedding_input(
            &operation,
            &json!({ "input": "hello" }),
            "   "
        ),
        None
    );
    // An `embedContent` payload without any input shape is `null`.
    assert_eq!(
        normalize_openai_compatible_embedding_input(&operation, &json!({}), "fallback"),
        None
    );
    // An empty `input` array is not an input shape either.
    assert_eq!(
        normalize_openai_compatible_embedding_input(
            &EmbeddingOperation::BatchEmbedContents,
            &json!({ "input": [], "model": "m" }),
            "fallback"
        ),
        None
    );
}

/// For a batch operation the extractor's model wins when the payload has
/// none, and its contents become the input (`openaiCompatible.ts:46-53`).
#[test]
fn normalize_uses_the_batch_extraction_for_other_operations() {
    let normalized = normalize_openai_compatible_embedding_input(
        &EmbeddingOperation::BatchEmbedContents,
        &json!({
            "requests": [{ "model": " text-embedding-004 ", "contents": ["alpha"] }]
        }),
        "fallback",
    )
    .expect("normalized");

    assert_eq!(normalized.model, "text-embedding-004");
    assert_eq!(normalized.input, vec!["alpha".to_string()]);

    // The payload model still wins over the extracted one.
    let normalized = normalize_openai_compatible_embedding_input(
        &EmbeddingOperation::BatchEmbedContents,
        &json!({
            "model": "payload-model",
            "requests": [{ "model": "text-embedding-004", "contents": ["alpha"] }]
        }),
        "fallback",
    )
    .expect("normalized");
    assert_eq!(normalized.model, "payload-model");

    // An unknown operation is not `embedContent`, so it follows the batch
    // order and can still read a final `contents`.
    let normalized = normalize_openai_compatible_embedding_input(
        &EmbeddingOperation::Other("unknown".to_string()),
        &json!({ "model": "m", "contents": ["alpha"] }),
        "fallback",
    )
    .expect("normalized");
    assert_eq!(normalized.input, vec!["alpha".to_string()]);
}

/// The Cohere request of `cohere.ts:17-32` and both response shapes of
/// `cohere.ts:38-52`.
#[tokio::test]
async fn cohere_posts_the_v2_embed_body() {
    let transport = StubTransport::new(vec![
        Ok(HttpResponse::json(
            StatusCode::OK,
            &json!({ "embeddings": { "float": [[0.1, 0.2]] } }),
        )),
        Ok(HttpResponse::json(
            StatusCode::OK,
            &json!({ "embeddings": [[0.3, 0.4], [], "nope"] }),
        )),
    ]);

    let single = dispatch_cohere_embedding(
        "Bearer co-secret",
        &EmbeddingOperation::EmbedContent,
        &json!({ "model": "embed-english-v3.0", "input": ["hello"] }),
        "",
        &transport,
    )
    .await
    .expect("dispatch");

    assert_eq!(single, json!({ "embedding": { "values": [0.1, 0.2] } }));

    let batch = dispatch_cohere_embedding(
        "co-secret",
        &EmbeddingOperation::BatchEmbedContents,
        &json!({ "model": "embed-english-v3.0", "input": ["hello"] }),
        "",
        &transport,
    )
    .await
    .expect("dispatch");

    // The flat `embeddings` array is accepted, and the empty entry and the
    // non-array entry are dropped (`cohere.ts:45-47`).
    assert_eq!(batch, json!({ "embeddings": [{ "values": [0.3, 0.4] }] }));

    let requests = transport.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].url, COHERE_EMBED_URL);
    assert_eq!(requests[0].method, Method::POST);
    assert_eq!(
        requests[0].headers.get("authorization").expect("auth"),
        "Bearer co-secret",
        "`normalizeBearerSecret` strips an existing Bearer prefix"
    );
    assert_eq!(
        requests[0]
            .headers
            .get("content-type")
            .expect("content type"),
        "application/json"
    );
    assert_eq!(requests[0].timeout_ms, EMBEDDING_REQUEST_TIMEOUT_MS);
    assert_eq!(
        serde_json::from_str::<Value>(requests[0].body.as_deref().expect("body")).expect("json"),
        json!({
            "model": "embed-english-v3.0",
            "texts": ["hello"],
            "embedding_types": ["float"],
        })
    );
    assert_eq!(
        serde_json::from_str::<Value>(requests[1].body.as_deref().expect("body")).expect("json"),
        json!({
            "model": "embed-english-v3.0",
            "texts": ["hello"],
            "embedding_types": ["float"],
        })
    );
}

/// `cohere.ts:12-15`: a payload without a usable model or input shape answers
/// the shared error and never reaches the network.
#[tokio::test]
async fn cohere_reports_an_unusable_payload() {
    let transport = StubTransport::json(StatusCode::OK, &json!({}));

    let result = dispatch_cohere_embedding(
        "co-secret",
        &EmbeddingOperation::EmbedContent,
        &json!({ "input": ["hello"] }),
        "",
        &transport,
    )
    .await
    .expect("dispatch");

    assert_eq!(result, json!({ "error": MISSING_MODEL_OR_INPUT_ERROR }));
    assert!(transport.requests().is_empty());
}

/// `cohere.ts:34-36` reuses `parseErrorMessage` for a failed call.
#[tokio::test]
async fn cohere_reports_the_parsed_error_message() {
    let transport = StubTransport::json(
        StatusCode::TOO_MANY_REQUESTS,
        &json!({ "message": "too many requests" }),
    );

    let result = dispatch_cohere_embedding(
        "co-secret",
        &EmbeddingOperation::EmbedContent,
        &json!({ "model": "embed-english-v3.0", "input": ["hello"] }),
        "",
        &transport,
    )
    .await
    .expect("dispatch");

    assert_eq!(result, json!({ "error": "too many requests" }));
}

/// `service-embeddings.test.ts:385` — "dispatches embedContent through
/// openai-compatible embedding endpoint for openrouter", including the two
/// extra headers of `openaiCompatible.ts:80-83`.
#[tokio::test]
async fn openai_compatible_posts_the_openrouter_request() {
    let transport = StubTransport::json(
        StatusCode::OK,
        &json!({ "data": [{ "embedding": [0.11, 0.22, 0.33], "index": 0 }] }),
    );

    let result = dispatch_openai_compatible_embedding(
        "openrouter",
        "https://openrouter.ai/api/v1",
        "or-secret",
        &EmbeddingOperation::EmbedContent,
        &json!({ "contents": ["hello openrouter"] }),
        "openai/text-embedding-3-small",
        &transport,
    )
    .await
    .expect("dispatch");

    assert_eq!(
        result,
        json!({ "embedding": { "values": [0.11, 0.22, 0.33] } })
    );

    let requests = transport.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].url, "https://openrouter.ai/api/v1/embeddings");
    assert_eq!(requests[0].method, Method::POST);
    assert_eq!(
        requests[0].headers.get("authorization").expect("auth"),
        "Bearer or-secret"
    );
    assert_eq!(
        requests[0].headers.get("http-referer").expect("referer"),
        "https://github.com/meco40/openworker"
    );
    assert_eq!(
        requests[0].headers.get("x-title").expect("title"),
        "BetaClaw"
    );
    assert_eq!(requests[0].timeout_ms, EMBEDDING_REQUEST_TIMEOUT_MS);
    assert_eq!(
        serde_json::from_str::<Value>(requests[0].body.as_deref().expect("body")).expect("json"),
        json!({
            "model": "openai/text-embedding-3-small",
            "input": ["hello openrouter"],
        })
    );
}

/// `service-embeddings.test.ts:437` — "forwards dimensions for
/// openai-compatible embedding payloads", with a base URL that carries a
/// trailing slash that must disappear exactly once.
#[tokio::test]
async fn openai_compatible_forwards_dimensions_and_strips_one_slash() {
    let transport = StubTransport::json(
        StatusCode::OK,
        &json!({ "data": [{ "embedding": [0.1, 0.2], "index": 0 }] }),
    );

    let result = dispatch_openai_compatible_embedding(
        "openai",
        "https://api.example.com/v1/",
        "",
        &EmbeddingOperation::EmbedContent,
        &json!({ "contents": ["hello"], "dimensions": 1536 }),
        "qwen/qwen3-embedding-8b",
        &transport,
    )
    .await
    .expect("dispatch");

    assert_eq!(result, json!({ "embedding": { "values": [0.1, 0.2] } }));

    let requests = transport.requests();
    assert_eq!(requests[0].url, "https://api.example.com/v1/embeddings");
    assert!(
        requests[0].headers.get("authorization").is_none(),
        "an empty secret adds no Authorization header"
    );
    assert!(
        requests[0].headers.get("http-referer").is_none(),
        "only openrouter gets the extra headers"
    );
    assert_eq!(
        serde_json::from_str::<Value>(requests[0].body.as_deref().expect("body")).expect("json"),
        json!({
            "model": "qwen/qwen3-embedding-8b",
            "input": ["hello"],
            "dimensions": 1536,
        })
    );
}

/// `openaiCompatible.ts:104-111`: entries without an `embedding` array and
/// empty vectors are dropped; the batch shape wraps every survivor.
#[tokio::test]
async fn openai_compatible_filters_the_response_entries() {
    let transport = StubTransport::json(
        StatusCode::OK,
        &json!({
            "data": [
                { "embedding": [] },
                { "index": 1 },
                { "embedding": [1, 2] },
                "not-an-object",
            ]
        }),
    );

    let result = dispatch_openai_compatible_embedding(
        "openai",
        "https://api.example.com/v1",
        "",
        &EmbeddingOperation::BatchEmbedContents,
        &json!({ "model": "m", "input": ["a"] }),
        "",
        &transport,
    )
    .await
    .expect("dispatch");

    assert_eq!(result, json!({ "embeddings": [{ "values": [1, 2] }] }));
}

/// `openaiCompatible.ts:99-101`.
#[tokio::test]
async fn openai_compatible_reports_the_parsed_error_message() {
    let transport = StubTransport::json(StatusCode::BAD_REQUEST, &json!({ "error": "bad model" }));

    let result = dispatch_openai_compatible_embedding(
        "openai",
        "https://api.example.com/v1",
        "s",
        &EmbeddingOperation::EmbedContent,
        &json!({ "model": "m", "input": "a" }),
        "",
        &transport,
    )
    .await
    .expect("dispatch");

    assert_eq!(result, json!({ "error": "bad model" }));
}

/// Nothing catches a transport failure on this path, so it escapes as `Err`
/// (`openaiCompatible.ts:85`, `cohere.ts:17`).
#[tokio::test]
async fn the_rest_adapters_let_a_transport_failure_escape() {
    let transport = StubTransport::failing(HttpError::Transport("connection reset".to_string()));

    let error = dispatch_openai_compatible_embedding(
        "openai",
        "https://api.example.com/v1",
        "s",
        &EmbeddingOperation::EmbedContent,
        &json!({ "model": "m", "input": "a" }),
        "",
        &transport,
    )
    .await
    .expect_err("transport failure");

    assert!(matches!(error, ServiceError::Transport(_)), "{error:?}");
}

/// `service-embeddings.test.ts:133` — "uses the configured %s endpoint without
/// an API key": a keyless account skips the secret check and the ollama URL is
/// `OLLAMA_BASE_URL` plus `/v1`, with one trailing slash removed.
#[tokio::test]
async fn router_sends_a_keyless_ollama_account_to_the_configured_host() {
    let repository = StubRepository::default()
        .with_accounts(vec![account("ollama", "", ProviderAuthMethod::None)])
        .with_pipeline(vec![entry("ollama", "acc-ollama", "local-embedding")]);
    let transport = StubTransport::json(
        StatusCode::OK,
        &json!({ "data": [{ "embedding": [0.1, 0.2] }] }),
    );
    let env = EnvOverrides::new().with("OLLAMA_BASE_URL", "http://model-host:11434/");
    let deps = dependencies(&transport, &env);

    let result = dispatch_embedding(
        &repository,
        KEY,
        &embed_content(json!({ "contents": ["local memory"] })),
        &deps,
    )
    .await
    .expect("dispatch");

    assert_eq!(result, json!({ "embedding": { "values": [0.1, 0.2] } }));
    let requests = transport.requests();
    assert_eq!(requests[0].url, "http://model-host:11434/v1/embeddings");
    assert!(
        requests[0].headers.get("authorization").is_none(),
        "no secret means no Authorization header"
    );
    assert_eq!(
        serde_json::from_str::<Value>(requests[0].body.as_deref().expect("body")).expect("json"),
        json!({ "model": "local-embedding", "input": ["local memory"] })
    );
}

/// The ollama fallback and the lmstudio override of
/// `dispatch/embedding.ts:64-67`.
#[test]
fn base_url_resolution_follows_the_typescript_ternary() {
    let ollama = find_provider("ollama").expect("ollama is in the catalog");
    let lmstudio = find_provider("lmstudio").expect("lmstudio is in the catalog");
    let openai = find_provider("openai").expect("openai is in the catalog");

    // An unset variable falls back to the literal default.
    assert_eq!(
        openai_compatible_embedding_base_url(
            ollama,
            ollama.api_base_url.as_deref().expect("base url"),
            &EnvOverrides::new(),
        ),
        "http://localhost:11434/v1"
    );

    // `||` treats an empty variable as absent.
    assert_eq!(
        openai_compatible_embedding_base_url(
            ollama,
            "http://catalog:11434/v1",
            &EnvOverrides::new().with("OLLAMA_BASE_URL", ""),
        ),
        "http://localhost:11434/v1"
    );

    // lmstudio prefers its own variable over the catalog entry.
    assert_eq!(
        openai_compatible_embedding_base_url(
            lmstudio,
            "http://localhost:1234/v1",
            &EnvOverrides::new().with("LMSTUDIO_BASE_URL", "http://model-host:1234/v1"),
        ),
        "http://model-host:1234/v1"
    );

    // Every other provider uses the catalog entry unchanged.
    assert_eq!(
        openai_compatible_embedding_base_url(
            openai,
            "https://api.openai.com/v1",
            &EnvOverrides::new(),
        ),
        "https://api.openai.com/v1"
    );
}

/// The three early exits of `dispatch/embedding.ts:22-36`.
#[tokio::test]
async fn router_reports_the_pipeline_and_account_problems() {
    let transport = StubTransport::json(StatusCode::OK, &json!({}));
    let env = EnvOverrides::new();
    let deps = dependencies(&transport, &env);

    // `service-embeddings.test.ts:168`.
    let empty = StubRepository::default();
    assert_eq!(
        dispatch_embedding(
            &empty,
            KEY,
            &embed_content(json!({ "contents": ["hello"] })),
            &deps
        )
        .await
        .expect("dispatch"),
        json!({ "error": "No active embedding model configured. Add one in Gateway Control." })
    );

    // An unknown provider id.
    let unknown = StubRepository::default().with_pipeline(vec![entry("nope", "acc-nope", "m")]);
    assert_eq!(
        dispatch_embedding(
            &unknown,
            KEY,
            &embed_content(json!({ "contents": ["hello"] })),
            &deps
        )
        .await
        .expect("dispatch"),
        json!({ "error": "Unknown embedding provider: nope." })
    );

    // `service-embeddings.test.ts:182`.
    let orphan = StubRepository::default().with_pipeline(vec![entry(
        "gemini",
        "acc-gemini",
        "text-embedding-004",
    )]);
    assert_eq!(
        dispatch_embedding(
            &orphan,
            KEY,
            &embed_content(json!({ "contents": ["hello"] })),
            &deps
        )
        .await
        .expect("dispatch"),
        json!({ "error": "Embedding account record not found." })
    );

    assert!(transport.requests().is_empty());
    assert_eq!(
        empty.pipeline_requests(),
        vec![EMBEDDING_PROFILE_ID.to_string()],
        "the router reads the embedding profile"
    );
}

/// The two provider-specific secret messages of
/// `dispatch/embedding.ts:44` and `:60`.
#[tokio::test]
async fn router_reports_the_provider_secret_messages() {
    let transport = StubTransport::json(StatusCode::OK, &json!({}));
    let env = EnvOverrides::new();
    let deps = dependencies(&transport, &env);

    let cohere = StubRepository::default()
        .with_accounts(vec![account("cohere", " ", ProviderAuthMethod::ApiKey)])
        .with_pipeline(vec![entry("cohere", "acc-cohere", "embed-english-v3.0")]);
    assert_eq!(
        dispatch_embedding(
            &cohere,
            KEY,
            &embed_content(json!({ "contents": ["hello"] })),
            &deps
        )
        .await
        .expect("dispatch"),
        json!({ "error": "Cohere account secret is missing or empty." })
    );

    let openai = StubRepository::default()
        .with_accounts(vec![account("openai", "", ProviderAuthMethod::ApiKey)])
        .with_pipeline(vec![entry(
            "openai",
            "acc-openai",
            "text-embedding-3-small",
        )]);
    assert_eq!(
        dispatch_embedding(
            &openai,
            KEY,
            &embed_content(json!({ "contents": ["hello"] })),
            &deps
        )
        .await
        .expect("dispatch"),
        json!({ "error": "openai account secret is missing or empty." })
    );

    assert!(transport.requests().is_empty());
}

/// `strip_one_trailing_slash` removes exactly one slash, and `tModel` keeps a
/// prefix that is already there.
#[test]
fn model_path_and_slash_helpers_match_javascript() {
    assert_eq!(strip_one_trailing_slash("http://x/"), "http://x");
    assert_eq!(strip_one_trailing_slash("http://x//"), "http://x/");
    assert_eq!(strip_one_trailing_slash("http://x"), "http://x");

    assert_eq!(
        gemini_model_path(&json!("text-embedding-004")).expect("path"),
        "models/text-embedding-004"
    );
    assert_eq!(
        gemini_model_path(&json!("models/text-embedding-004")).expect("path"),
        "models/text-embedding-004"
    );
    assert_eq!(
        gemini_model_path(&json!("tunedModels/abc")).expect("path"),
        "tunedModels/abc"
    );
    assert_eq!(
        gemini_model_path(&json!("a?b")).expect_err("invalid"),
        "invalid model parameter"
    );
    assert_eq!(
        gemini_model_path(&Value::Null).expect_err("missing"),
        "model is required and must be a string"
    );
    assert_eq!(
        gemini_model_path(&json!(7)).expect_err("not a string"),
        "model is required and must be a string"
    );
}
