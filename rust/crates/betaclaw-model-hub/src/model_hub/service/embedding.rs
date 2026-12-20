//! Port of the embedding dispatch of slice S4 (Model Hub): the router of
//! `service/dispatch/embedding.ts` plus the three provider adapters of
//! `service/embedding/`.
//!
//! | Rust | TypeScript |
//! | --- | --- |
//! | [`dispatch_embedding`] | `service/dispatch/embedding.ts:11-81` |
//! | [`dispatch_gemini_embedding`] | `service/embedding/gemini.ts:11-57` |
//! | [`normalize_openai_compatible_embedding_input`] | `service/embedding/openaiCompatible.ts:10-58` |
//! | [`dispatch_openai_compatible_embedding`] | `service/embedding/openaiCompatible.ts:60-112` |
//! | [`dispatch_cohere_embedding`] | `service/embedding/cohere.ts:6-53` |
//! | [`GeminiEmbeddingInput`] | `service/embedding/gemini.ts:6-9` |
//! | [`NormalizedEmbeddingInput`] | `service/embedding/openaiCompatible.ts:14` |
//! | the named exports | `service/embedding/index.ts:1-6` |
//!
//! The shared helpers are *not* re-implemented here: [`as_positive_integer`],
//! [`extract_text_parts`], [`try_extract_batch_payload_as_embed_content`] and
//! [`preferred_embedding_entry`] come from [`super::utils`] (the port of
//! `service/utils.ts`), `normalizeBearerSecret` comes from
//! [`crate::model_hub::openai_compatible::utils::normalize_bearer_secret`], and
//! `parseErrorMessage` / `fetchWithTimeout` come from [`crate::model_hub::http`].
//!
//! # The Gemini adapter: SDK → REST
//!
//! `service/embedding/gemini.ts` builds its request with `@google/genai`
//! (`new GoogleGenAI({ apiKey }).models.embedContent(payload)`). There is no Rust
//! SDK in this workspace and `betaclaw-core` owns no HTTP client, so the port
//! speaks the REST surface the SDK compiles down to, exactly as
//! [`crate::model_hub::providers::gemini`] does for `generateContent`. The
//! mapping below was read out of the pinned bundle
//! (`node_modules/@google/genai/dist/index.mjs`, version `1.42.0`):
//!
//! | TypeScript (`@google/genai@1.42.0`) | REST |
//! | --- | --- |
//! | `new GoogleGenAI({ apiKey: secret })` | `x-goog-api-key: <secret>` |
//! | `ai.models.embedContent(params)` | `POST {API_BASE_URL}/models/{tModel(model)}:batchEmbedContents` (`dist/index.mjs:16739-16740`) |
//! | body of `embedContent` | `{ requests: [{ content, taskType?, title?, outputDimensionality?, model }] }` (`embedContentParametersPrivateToMldev`, `dist/index.mjs:12284-12313`) |
//! | `contents` entries | one `requests[]` entry per element; a string becomes `{ role: 'user', parts: [{ text }] }` (`tContentsForEmbed`/`tContent`/`tParts`, `dist/index.mjs:2651-2718`) |
//! | `ai.models.batchEmbedContents(params)` | **absent** from the `Models` class in the pinned bundle, so `typeof modelsApi.batchEmbedContents !== 'function'` is a constant `false` and the fallback of `gemini.ts:42-47` is the live branch |
//! | `{API_BASE_URL}/models/{model}:embedContent` | deliberately **not** used: the MLDev generator behind `embedContent` always serialises to `:batchEmbedContents`, even for a single content, and `:embedContent` answers with a different body shape (`{ embedding: { values } }` instead of `{ embeddings: [{ values }] }`) than the one `dispatchGeminiEmbedding` hands back verbatim |
//!
//! Every message the port can produce for a payload the SDK rejects
//! (`model is required and must be a string`, `invalid model parameter`,
//! `Key 'model' not found in valueMap.`,
//! `Value must be a list given an array path requests[]`,
//! `mimeType parameter is not supported in Gemini API.`, …) is the message the
//! SDK throws, which `gemini.ts:53-56` turns into `{ error: message }`. The port
//! therefore reproduces the SDK's `Key`-template and `setValueByPath` semantics
//! instead of inventing a Rust-flavoured error for the same situation.
//!
//! # Request mapping of the two REST adapters
//!
//! | Rust | TypeScript |
//! | --- | --- |
//! | POST `https://api.cohere.com/v2/embed` | `cohere.ts:18-32` |
//! | headers `Authorization: Bearer …`, `Content-Type: application/json` | `cohere.ts:21-24` |
//! | body `{ model, texts, embedding_types: ['float'] }` | `cohere.ts:25-29` |
//! | POST `{baseUrl}/embeddings` (one trailing `/` stripped) | `openaiCompatible.ts:86-97` |
//! | headers `Content-Type`, optional `Authorization`, openrouter's `HTTP-Referer`/`X-Title` | `openaiCompatible.ts:73-83` |
//! | body `{ model, input, dimensions? }` | `openaiCompatible.ts:90-94` |
//! | both: timeout `60_000` | `cohere.ts:31`, `openaiCompatible.ts:96` |

//!
//! # Divergences from the TypeScript
//!
//! - **Result type.** The TypeScript returns a plain `Record<string, unknown>` and
//!   lets a decryption or transport failure escape as a rejected promise. The
//!   port returns `Result<Value, ServiceError>`: `Ok` carries the same record
//!   (including every `{ error: … }` shape) and `Err` carries exactly the two
//!   failures that escape in TypeScript — `decryptSecret` (`gemini.ts:17`,
//!   `dispatch/embedding.ts:42/55`) and a failing `fetchWithTimeout`
//!   (`cohere.ts:17`, `openaiCompatible.ts:85`). The Gemini adapter catches its
//!   own transport failure, because the SDK call sits inside its `try`
//!   (`gemini.ts:31-56`), so [`dispatch_gemini_embedding`] returns `Err` only for
//!   a secret that cannot be decrypted.
//! - **Transport.** `fetch` is not available in this crate, so every function
//!   takes the transport explicitly — the routers take it from
//!   [`ServiceDependencies`]. The TypeScript parameter lists are unchanged apart
//!   from that addition, so the named exports of `embedding/index.ts` stay
//!   wireable one for one.
//! - **Deadline of the Gemini call.** The SDK issues the request without a
//!   deadline unless `config.httpOptions.timeout` is set
//!   (`dist/index.mjs:7205-7215`), which the app never does. [`HttpRequest`]
//!   always carries a `timeout_ms`, so the port leaves the crate default
//!   ([`DEFAULT_REQUEST_TIMEOUT_MS`]) in place — the same choice the Gemini chat
//!   adapter makes. A payload-supplied `config.httpOptions` is therefore ignored.
//! - **Gemini response wrapper.** The SDK returns an `EmbedContentResponse`
//!   instance carrying `sdkHttpResponse.headers` (a WHATWG `Headers`, which
//!   JSON-serialises to `{}`) next to the `embeddings` and `metadata` copied by
//!   `embedContentResponseFromMldev` (`dist/index.mjs:12356-12378`). The port
//!   returns the parsed REST body verbatim, which holds exactly those
//!   `embeddings`/`metadata` keys and drops the non-caller-visible wrapper. Both
//!   `result ?? {}` cases are kept (`gemini.ts:38/47/50`): a body that cannot be
//!   parsed reports the failure `response.json()` would throw, a parsed
//!   non-object reads as `{}`.
//! - **Non-JSON error body of a failed Gemini call.** `throwErrorIfNotOK`
//!   (`dist/index.mjs:7512-7536`) reports `JSON.stringify(errorBody)`, where
//!   `errorBody` is the parsed JSON body or, for a non-JSON response,
//!   `{"error":{"message":<text>,"code":<status>,"status":<statusText>}}`. The
//!   port re-serialises the parsed body for the JSON case — `serde_json` is built
//!   with `preserve_order`, so the key order of the server's document survives —
//!   and builds the same synthesised object for the non-JSON case. Only the text
//!   of a JSON *parse* failure differs from V8's `SyntaxError` wording.
//! - **`data`/`embeddings` that are not arrays.** `(json.data ?? []).map(…)`
//!   (`openaiCompatible.ts:104-106`) and the `Array.isArray` reads of
//!   `cohere.ts:39-43` throw a `TypeError` when the field exists with a
//!   non-array value. That `TypeError` has no counterpart behind the transport
//!   seam, so the port reads a non-array as "no data" and reports an empty vector
//!   list.
//! - **Bearer normalisation.** [`normalize_bearer_secret`] is the port of
//!   `normalizeBearerSecret` (`utils.ts:11-16`) and is shared with the
//!   OpenAI-compatible chat layer, so this path inherits its extra quote and
//!   backslash trimming. Only the *unnormalised* secret is compared against the
//!   empty-secret errors of `dispatch/embedding.ts:43/57`, exactly as in
//!   TypeScript.
//! - **Batch extraction trims.** [`try_extract_batch_payload_as_embed_content`]
//!   pushes trimmed texts where `utils.ts:68/76/84` pushes the raw string. The
//!   difference is observable only for padded text and is inherited from the
//!   already-ported [`super::utils`], not introduced here.
//! - **`{ ...input.payload, model }`** (`gemini.ts:28`) spreads a non-object
//!   payload like `{}`; a *string* payload would spread by index in JavaScript.
//!   `payload` is declared `Record<string, unknown>` in both languages, so the
//!   port treats anything that is not a JSON object as the empty object.

use serde_json::{json, Map, Value};

use crate::model_hub::crypto::decrypt_secret;
use crate::model_hub::env::EnvOverrides;
use crate::model_hub::http::{
    fetch_with_timeout, parse_error_message, HttpRequest, HttpResponse, HttpTransport,
    DEFAULT_REQUEST_TIMEOUT_MS,
};
use crate::model_hub::openai_compatible::utils::normalize_bearer_secret;
use crate::model_hub::provider_catalog::find_provider;
use crate::model_hub::providers::gemini::API_BASE_URL as GEMINI_API_BASE_URL;
use crate::model_hub::repository::ModelHubRepository;
use crate::model_hub::types::{ProviderAccountRecord, ProviderAuthMethod, ProviderCatalogEntry};

use super::types::{EmbeddingInput, EmbeddingOperation, EMBEDDING_PROFILE_ID};
use super::utils::{
    as_positive_integer, extract_text_parts, preferred_embedding_entry,
    try_extract_batch_payload_as_embed_content,
};
use super::{ServiceDependencies, ServiceError};

/// `'https://api.cohere.com/v2/embed'` from `cohere.ts:18`.
pub const COHERE_EMBED_URL: &str = "https://api.cohere.com/v2/embed";

/// The `60_000` of `cohere.ts:31` and `openaiCompatible.ts:96`.
pub const EMBEDDING_REQUEST_TIMEOUT_MS: u64 = 60_000;

/// `'http://localhost:11434'` — the fallback of
/// `process.env.OLLAMA_BASE_URL || 'http://localhost:11434'`
/// (`dispatch/embedding.ts:65`).
pub const DEFAULT_OLLAMA_BASE_URL: &str = "http://localhost:11434";

/// `'Embedding payload is missing a supported model/input format.'`
/// (`cohere.ts:14`, `openaiCompatible.ts:70`).
pub const MISSING_MODEL_OR_INPUT_ERROR: &str =
    "Embedding payload is missing a supported model/input format.";

/// `GeminiEmbeddingInput` from `service/embedding/gemini.ts:6-9`.
///
/// The TypeScript declares a second interface whose shape is identical to
/// [`EmbeddingInput`] (`service/types.ts:43-46`). The port collapses the
/// duplicate into the shared type so [`dispatch_embedding`] can hand its `input`
/// straight through, exactly like `dispatch/embedding.ts:80` does.
pub type GeminiEmbeddingInput = EmbeddingInput;

/// `normalizeOpenAICompatibleEmbeddingInput`'s return value
/// (`openaiCompatible.ts:14`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedEmbeddingInput {
    /// `model` — the requested model, or the caller's fallback, trimmed.
    pub model: String,
    /// `input` — the texts, already trimmed and without empty entries.
    pub input: Vec<String>,
    /// `dimensions` — `asPositiveInteger(payload.dimensions)`.
    pub dimensions: Option<u64>,
}

/// `tModel(apiClient, model)` for the Gemini API (`dist/index.mjs:2563-2589`).
///
/// Returns the `models/`-prefixed resource path the MLDev generators use both in
/// the URL template and in `requests[].model`. The TypeScript reads the model off
/// a `Record<string, unknown>`, so `!model || typeof model !== 'string'` reports
/// a missing, empty and non-string value with the same message.
fn gemini_model_path(model: &Value) -> Result<String, String> {
    let Some(text) = model.as_str().filter(|text| !text.is_empty()) else {
        return Err("model is required and must be a string".to_string());
    };
    if text.contains("..") || text.contains('?') || text.contains('&') {
        return Err("invalid model parameter".to_string());
    }
    if text.starts_with("models/") || text.starts_with("tunedModels/") {
        return Ok(text.to_string());
    }
    Ok(format!("models/{text}"))
}

/// JavaScript truthiness of a JSON value, as `tContentsForEmbed`'s
/// `if (!origin)` and `setValueByPath`'s `if (!value)` use it. An empty array and
/// an empty object are **truthy** in JavaScript and stay usable here.
fn is_js_falsy(value: &Value) -> bool {
    value.is_null()
        || matches!(value, Value::Bool(false))
        || value.as_str() == Some("")
        || value.as_f64() == Some(0.0)
}

/// `tPart` from `dist/index.mjs:2640-2650`.
fn gemini_part(origin: &Value) -> Result<Value, String> {
    if origin.is_null() {
        return Err("PartUnion is required".to_string());
    }
    match origin {
        Value::Object(_) => Ok(origin.clone()),
        Value::String(text) => Ok(json!({ "text": text })),
        // The JavaScript template literal interpolates `typeof origin`, so a
        // number and a boolean are the only rejected JSON scalars.
        Value::Number(_) => Err("Unsupported part type: number".to_string()),
        Value::Bool(_) => Err("Unsupported part type: boolean".to_string()),
        // `typeof [] === 'object'`, so an array is a valid Part and passes
        // through unchanged, exactly like an object does.
        Value::Array(_) => Ok(origin.clone()),
        Value::Null => Err("PartUnion is required".to_string()),
    }
}

/// `tParts` from `dist/index.mjs:2651-2660`.
fn gemini_parts(origin: &Value) -> Result<Vec<Value>, String> {
    match origin.as_array() {
        Some(entries) if entries.is_empty() => Err("PartListUnion is required".to_string()),
        Some(entries) => entries.iter().map(gemini_part).collect(),
        None => Ok(vec![gemini_part(origin)?]),
    }
}

/// `tContent` from `dist/index.mjs:2681-2694`.
///
/// `_isContent` (`dist/index.mjs:2662-2669`) is `'parts' in origin &&
/// Array.isArray(origin.parts)`, so an object that already carries a `parts`
/// array is passed through unchanged and everything else is wrapped in a
/// user-role `Content`.
fn gemini_content(origin: &Value) -> Result<Value, String> {
    if origin.is_null() {
        return Err("ContentUnion is required".to_string());
    }
    if origin.get("parts").and_then(Value::as_array).is_some() {
        return Ok(origin.clone());
    }
    Ok(json!({ "role": "user", "parts": gemini_parts(origin)? }))
}

/// `tContentsForEmbed` from `dist/index.mjs:2695-2718`, Gemini API branch.
///
/// A falsy `contents` yields no entries, which still creates the `requests` key
/// (see [`assign_gemini_requests_field`]).
fn gemini_contents_for_embed(contents: &Value) -> Result<Vec<Value>, String> {
    if is_js_falsy(contents) {
        return Ok(Vec::new());
    }
    match contents.as_array() {
        Some(entries) => entries.iter().map(gemini_content).collect(),
        None => Ok(vec![gemini_content(contents)?]),
    }
}

/// `setValueByPath(body, ['requests[]', key], value)` for the Gemini body
/// (`dist/index.mjs:56-84`).
///
/// The `requests[]` path means "one entry per element of `value`" when `requests`
/// does not exist yet: an array value creates that many empty entries, anything
/// else throws — which is why a payload with a `model` but without `contents`
/// fails with `Value must be a list given an array path requests[]`. The
/// `Object.assign` merge tail of `setValueByPath` (`dist/index.mjs:98-118`) is
/// unreachable on these paths: every key is written once, into a freshly created
/// entry.
fn assign_gemini_requests_field(
    body: &mut Map<String, Value>,
    key: &str,
    value: &Value,
) -> Result<(), String> {
    if !body.contains_key("requests") {
        let Some(entries) = value.as_array() else {
            return Err("Value must be a list given an array path requests[]".to_string());
        };
        body.insert(
            "requests".to_string(),
            Value::Array(entries.iter().map(|_| json!({})).collect()),
        );
    }
    let Some(entries) = body.get_mut("requests").and_then(Value::as_array_mut) else {
        return Ok(());
    };
    for (index, entry) in entries.iter_mut().enumerate() {
        // `Array.isArray(value)` assigns `value[j]` per entry — `undefined` for a
        // shorter array, which the SDK's writer drops again.
        let item = match value.as_array() {
            Some(values) => values.get(index),
            None => Some(value),
        };
        let Some(item) = item else {
            continue;
        };
        if let Some(fields) = entry.as_object_mut() {
            fields.insert(key.to_string(), item.clone());
        }
    }
    Ok(())
}

/// The `embedContent` request of the MLDev SDK path: `_url.model` +
/// `embedContentParametersPrivateToMldev` + `embedContentInternal`
/// (`dist/index.mjs:12284-12313`, `16737-16740`).
///
/// Every `Err` is an SDK exception, i.e. what `gemini.ts:53-56` reports as
/// `{ error: message }`.
fn gemini_embed_content_request(payload: &Value, secret: &str) -> Result<HttpRequest, String> {
    // `_url.model` — only set when `model != null`.
    let url_model = match payload.get("model") {
        Some(model) if !model.is_null() => Some(gemini_model_path(model)?),
        _ => None,
    };

    let mut body = Map::new();

    // `contents` → `requests[].content`.
    if let Some(contents) = payload.get("contents").filter(|value| !value.is_null()) {
        let entries = Value::Array(gemini_contents_for_embed(contents)?);
        assign_gemini_requests_field(&mut body, "content", &entries)?;
    }

    // `content` (singular) is transformed and the result is *discarded* by the
    // SDK (`dist/index.mjs:12300-12303`), so only its validation is observable.
    if let Some(content) = payload.get("content").filter(|value| !value.is_null()) {
        gemini_content(content)?;
    }

    // `config` → `requests[]` fields, in source order.
    if let Some(config) = payload.get("config").filter(|value| !value.is_null()) {
        for key in ["taskType", "title", "outputDimensionality"] {
            if let Some(value) = config.get(key).filter(|value| !value.is_null()) {
                assign_gemini_requests_field(&mut body, key, value)?;
            }
        }
        if config.get("mimeType").is_some() {
            return Err("mimeType parameter is not supported in Gemini API.".to_string());
        }
        if config.get("autoTruncate").is_some() {
            return Err("autoTruncate parameter is not supported in Gemini API.".to_string());
        }
    }

    // `requests[].model` — guarded by `!== undefined`, so an explicit `null`
    // reaches `tModel` and fails there.
    if let Some(model) = payload.get("model") {
        let path = gemini_model_path(model)?;
        assign_gemini_requests_field(&mut body, "model", &Value::String(path))?;
    }

    // `formatMap('{model}:batchEmbedContents', body['_url'])`.
    let model = url_model.ok_or_else(|| "Key 'model' not found in valueMap.".to_string())?;

    Ok(
        HttpRequest::post(format!("{GEMINI_API_BASE_URL}/{model}:batchEmbedContents"))
            .header("content-type", "application/json")
            .header("x-goog-api-key", secret)
            .json_body(&Value::Object(body))
            .timeout_ms(DEFAULT_REQUEST_TIMEOUT_MS),
    )
}

/// `throwErrorIfNotOK` from `dist/index.mjs:7512-7536`.
///
/// A JSON content type reports `JSON.stringify(await response.json())`; for a
/// body that is itself unparsable, `response.json()` rejects and that rejection
/// wins, which the port mirrors with the parse error.
fn gemini_api_error_message(response: &HttpResponse) -> String {
    if response.has_json_content_type() {
        return match serde_json::from_str::<Value>(&response.body) {
            Ok(body) => serde_json::to_string(&body).unwrap_or_default(),
            Err(error) => error.to_string(),
        };
    }
    json!({
        "error": {
            "message": response.body,
            "code": response.status.as_u16(),
            "status": response.status_text,
        }
    })
    .to_string()
}

/// The inside of the `try { … } catch { … }` of `gemini.ts:31-51` around one SDK
/// call: `result ?? {}` on success and `{ error: message }` on any failure.
async fn gemini_embed_content_call(request: HttpRequest, transport: &dyn HttpTransport) -> Value {
    match fetch_with_timeout(transport, request).await {
        // The SDK rejects with the client error (`TypeError`/`ApiError`); the port
        // reports the transport's own message.
        Err(error) => json!({ "error": error.to_string() }),
        Ok(response) if !response.is_ok() => {
            json!({ "error": gemini_api_error_message(&response) })
        }
        Ok(response) => match serde_json::from_str::<Value>(&response.body) {
            Ok(Value::Object(body)) => Value::Object(body),
            // `Object.assign(new EmbedContentResponse(), resp)` always yields an
            // object; a non-object body has no counterpart and reads as `{}`.
            Ok(_) => json!({}),
            Err(error) => json!({ "error": error.to_string() }),
        },
    }
}

/// `dispatchGeminiEmbedding` from `gemini.ts:11-57`.
///
/// `defaultEmbeddingModel` is substituted only for `embedContent`
/// (`gemini.ts:26-29`); the batch operation is the one of the two branches of
/// `gemini.ts:40-51` whose SDK method exists in the pinned bundle (see the module
/// header), so the payload is folded through
/// [`try_extract_batch_payload_as_embed_content`] and an inextricable payload
/// answers `{ embeddings: [] }`.
pub async fn dispatch_gemini_embedding(
    record: &ProviderAccountRecord,
    encryption_key: &str,
    input: &GeminiEmbeddingInput,
    default_embedding_model: Option<&str>,
    transport: &dyn HttpTransport,
) -> Result<Value, ServiceError> {
    // `decryptSecret` sits in front of the `try` (`gemini.ts:17`), so its failure
    // escapes instead of becoming `{ error }`.
    let secret = decrypt_secret(&record.encrypted_secret_payload(), encryption_key)?;
    if secret.trim().is_empty() {
        return Ok(json!({ "error": "Gemini account secret is missing or empty." }));
    }

    // `typeof input.payload.model === 'string' && input.payload.model.trim().length > 0`.
    let requested_model = input
        .payload
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .map(str::to_string);

    let embedding_payload = match (input.operation.as_str(), &requested_model) {
        ("embedContent", None) => match default_embedding_model {
            Some(default_model) => {
                let mut fields = match input.payload.clone() {
                    Value::Object(fields) => fields,
                    _ => Map::new(),
                };
                fields.insert(
                    "model".to_string(),
                    Value::String(default_model.to_string()),
                );
                Value::Object(fields)
            }
            None => input.payload.clone(),
        },
        _ => input.payload.clone(),
    };

    match input.operation {
        EmbeddingOperation::EmbedContent => {
            let request = gemini_embed_content_request(&embedding_payload, &secret);
            match request {
                Ok(request) => Ok(gemini_embed_content_call(request, transport).await),
                Err(message) => Ok(json!({ "error": message })),
            }
        }
        EmbeddingOperation::BatchEmbedContents => {
            // `typeof modelsApi.batchEmbedContents !== 'function'` (`gemini.ts:41`)
            // is a constant `false` for the pinned SDK, so this is the live branch.
            match try_extract_batch_payload_as_embed_content(&input.payload) {
                None => Ok(json!({ "embeddings": [] })),
                Some(fallback) => {
                    match gemini_embed_content_request(&fallback.to_payload(), &secret) {
                        Ok(request) => Ok(gemini_embed_content_call(request, transport).await),
                        Err(message) => Ok(json!({ "error": message })),
                    }
                }
            }
        }
        // The TypeScript template literal echoes the operation value back.
        EmbeddingOperation::Other(_) => Ok(json!({
            "error": format!("Unknown embedding operation: {}", input.operation.as_str())
        })),
    }
}

/// `normalizeOpenAICompatibleEmbeddingInput` from `openaiCompatible.ts:10-58`.
///
/// The precedence is exactly the source's: the requested/fallback model, then
/// `input` (string or array), then — for `embedContent` only — the Gemini-shaped
/// `contents`/`content`, and for every other operation the batch extraction of
/// `requests` before a final `contents` look. `null` is the TypeScript's `null`
/// and is reported as `None` here.
pub fn normalize_openai_compatible_embedding_input(
    operation: &EmbeddingOperation,
    payload: &Value,
    fallback_model: &str,
) -> Option<NormalizedEmbeddingInput> {
    let requested_model = payload
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .unwrap_or("")
        .to_string();
    // `requestedModel || fallbackModel.trim()`.
    let model = if requested_model.is_empty() {
        fallback_model.trim().to_string()
    } else {
        requested_model.clone()
    };
    if model.is_empty() {
        return None;
    }
    let dimensions = as_positive_integer(payload.get("dimensions"));

    // `payload.input !== undefined` — a JSON `null` counts as present and falls
    // through to the shape branches below, exactly like the TypeScript checks do.
    if let Some(input) = payload.get("input") {
        if let Some(text) = input.as_str() {
            if !text.trim().is_empty() {
                return Some(NormalizedEmbeddingInput {
                    model,
                    input: vec![text.trim().to_string()],
                    dimensions,
                });
            }
        }
        if let Some(entries) = input.as_array() {
            let normalized: Vec<String> = entries
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_string)
                .collect();
            if !normalized.is_empty() {
                return Some(NormalizedEmbeddingInput {
                    model,
                    input: normalized,
                    dimensions,
                });
            }
        }
    }

    if matches!(operation, EmbeddingOperation::EmbedContent) {
        let from_contents = texts_of(payload, "contents");
        if !from_contents.is_empty() {
            return Some(NormalizedEmbeddingInput {
                model,
                input: from_contents,
                dimensions,
            });
        }
        let from_content = texts_of(payload, "content");
        if !from_content.is_empty() {
            return Some(NormalizedEmbeddingInput {
                model,
                input: from_content,
                dimensions,
            });
        }
        return None;
    }

    if let Some(batch) = try_extract_batch_payload_as_embed_content(payload) {
        // `requestedModel || batchFallback.model || model` — the middle term can
        // never be empty, so the last one is unreachable.
        return Some(NormalizedEmbeddingInput {
            model: if requested_model.is_empty() {
                batch.model
            } else {
                requested_model
            },
            input: batch.contents,
            dimensions,
        });
    }

    let from_contents = texts_of(payload, "contents");
    if !from_contents.is_empty() {
        return Some(NormalizedEmbeddingInput {
            model,
            input: from_contents,
            dimensions,
        });
    }
    None
}

/// `extractTextParts(payload[key])` for an absent key: `undefined` and `null`
/// both contribute nothing (`utils.ts:18-23`).
fn texts_of(payload: &Value, key: &str) -> Vec<String> {
    extract_text_parts(payload.get(key).unwrap_or(&Value::Null))
}

/// `value.replace(/\/$/, '')` — the pattern has no `g` flag, so only **one**
/// trailing slash is removed (`openaiCompatible.ts:86`,
/// `dispatch/embedding.ts:65`).
fn strip_one_trailing_slash(value: &str) -> &str {
    value.strip_suffix('/').unwrap_or(value)
}

/// The `{ embeddings: [{ values }] }` / `{ embedding: { values } }` answer of
/// `cohere.ts:49-52` and `openaiCompatible.ts:108-111`.
///
/// Every operation other than `embedContent` — including an unknown one — reads
/// as the batch shape.
fn embedding_response(operation: &EmbeddingOperation, vectors: Vec<Value>) -> Value {
    if matches!(operation, EmbeddingOperation::EmbedContent) {
        let values = vectors.into_iter().next().unwrap_or_else(|| json!([]));
        return json!({ "embedding": { "values": values } });
    }
    json!({
        "embeddings": vectors
            .into_iter()
            .map(|values| json!({ "values": values }))
            .collect::<Vec<Value>>()
    })
}

/// `(json.data ?? []).map(…)` of `openaiCompatible.ts:104-106`: only array
/// entries whose `embedding` is a non-empty array survive.
fn openai_compatible_vectors(payload: &Value) -> Vec<Value> {
    payload
        .get("data")
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .filter_map(|entry| entry.get("embedding"))
                .filter_map(non_empty_array)
                .collect()
        })
        .unwrap_or_default()
}

/// `Array.isArray(json.embeddings) ? json.embeddings :
/// Array.isArray(json.embeddings?.float) ? json.embeddings.float : []` from
/// `cohere.ts:39-43`, followed by the non-empty filter of `cohere.ts:45-47`.
fn cohere_vectors(payload: &Value) -> Vec<Value> {
    let raw = match payload.get("embeddings") {
        Some(Value::Array(embeddings)) => embeddings.clone(),
        Some(Value::Object(embeddings)) => embeddings
            .get("float")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        _ => Vec::new(),
    };
    raw.iter().filter_map(non_empty_array).collect()
}

/// `Array.isArray(embedding) && embedding.length > 0`.
fn non_empty_array(value: &Value) -> Option<Value> {
    match value {
        Value::Array(entries) if !entries.is_empty() => Some(value.clone()),
        _ => None,
    }
}

/// `await response.json().catch(() => ({}))` (`cohere.ts:38`,
/// `openaiCompatible.ts:103`).
///
/// A parsed non-object is kept as-is: reading `.data`/`.embeddings` off it yields
/// nothing in both languages.
fn parse_json_body_or_empty(response: &HttpResponse) -> Value {
    serde_json::from_str::<Value>(&response.body).unwrap_or_else(|_| json!({}))
}

/// `dispatchOpenAICompatibleEmbedding` from `openaiCompatible.ts:60-112`.
///
/// The base URL is the caller's business: `dispatch/embedding.ts:62-73` resolves
/// it (ollama with `OLLAMA_BASE_URL`, lmstudio with `LMSTUDIO_BASE_URL`) and
/// hands the result in as `baseUrl`.
pub async fn dispatch_openai_compatible_embedding(
    provider_id: &str,
    base_url: &str,
    secret: &str,
    operation: &EmbeddingOperation,
    payload: &Value,
    fallback_model: &str,
    transport: &dyn HttpTransport,
) -> Result<Value, ServiceError> {
    let Some(normalized) =
        normalize_openai_compatible_embedding_input(operation, payload, fallback_model)
    else {
        return Ok(json!({ "error": MISSING_MODEL_OR_INPUT_ERROR }));
    };

    let mut request =
        HttpRequest::post(format!("{}/embeddings", strip_one_trailing_slash(base_url)))
            .header("Content-Type", "application/json")
            .timeout_ms(EMBEDDING_REQUEST_TIMEOUT_MS);

    // `if (normalizedSecret) headers.Authorization = …` — an empty secret leaves
    // the header out entirely.
    let normalized_secret = normalize_bearer_secret(secret);
    if !normalized_secret.is_empty() {
        request = request.header("Authorization", &format!("Bearer {normalized_secret}"));
    }
    if provider_id == "openrouter" {
        request = request
            .header("HTTP-Referer", "https://github.com/meco40/openworker")
            .header("X-Title", "BetaClaw");
    }

    let mut body = Map::new();
    body.insert("model".to_string(), Value::String(normalized.model));
    body.insert("input".to_string(), json!(normalized.input));
    // `...(normalized.dimensions ? { dimensions } : {})`.
    if let Some(dimensions) = normalized.dimensions {
        body.insert("dimensions".to_string(), json!(dimensions));
    }

    // `fetchWithTimeout` rejects on a transport failure; nothing catches it, so it
    // escapes `dispatchOpenAICompatibleEmbedding` in TypeScript as well.
    let response = fetch_with_timeout(transport, request.json_body(&Value::Object(body)))
        .await
        .map_err(ServiceError::from)?;
    if !response.is_ok() {
        return Ok(json!({ "error": parse_error_message(&response) }));
    }

    Ok(embedding_response(
        operation,
        openai_compatible_vectors(&parse_json_body_or_empty(&response)),
    ))
}

/// `dispatchCohereEmbedding` from `cohere.ts:6-53`.
///
/// The normalisation is the OpenAI-compatible one (`cohere.ts:4`), so a Cohere
/// payload accepts the same three input shapes.
pub async fn dispatch_cohere_embedding(
    secret: &str,
    operation: &EmbeddingOperation,
    payload: &Value,
    fallback_model: &str,
    transport: &dyn HttpTransport,
) -> Result<Value, ServiceError> {
    let Some(normalized) =
        normalize_openai_compatible_embedding_input(operation, payload, fallback_model)
    else {
        return Ok(json!({ "error": MISSING_MODEL_OR_INPUT_ERROR }));
    };

    let body = json!({
        "model": normalized.model,
        "texts": normalized.input,
        "embedding_types": ["float"],
    });

    // The Authorization header is unconditional here (`cohere.ts:22`), so an empty
    // secret produces the literal `Bearer `.
    let request = HttpRequest::post(COHERE_EMBED_URL)
        .header(
            "Authorization",
            &format!("Bearer {}", normalize_bearer_secret(secret)),
        )
        .header("Content-Type", "application/json")
        .json_body(&body)
        .timeout_ms(EMBEDDING_REQUEST_TIMEOUT_MS);

    let response = fetch_with_timeout(transport, request)
        .await
        .map_err(ServiceError::from)?;
    if !response.is_ok() {
        return Ok(json!({ "error": parse_error_message(&response) }));
    }

    Ok(embedding_response(
        operation,
        cohere_vectors(&parse_json_body_or_empty(&response)),
    ))
}

/// The `baseUrl` argument of `dispatch/embedding.ts:62-73`.
///
/// `ollama` ignores its catalog entry and reads `OLLAMA_BASE_URL`, `lmstudio`
/// prefers `LMSTUDIO_BASE_URL` over the catalog entry, and every other provider
/// uses the catalog entry as-is. [`EnvOverrides::get_or`] mirrors the `||`
/// fallback, so an empty variable falls through like it does in JavaScript.
pub fn openai_compatible_embedding_base_url(
    provider: &ProviderCatalogEntry,
    api_base_url: &str,
    env: &EnvOverrides,
) -> String {
    match provider.id.as_str() {
        "ollama" => format!(
            "{}/v1",
            strip_one_trailing_slash(&env.get_or("OLLAMA_BASE_URL", DEFAULT_OLLAMA_BASE_URL))
        ),
        "lmstudio" => env.get_or("LMSTUDIO_BASE_URL", api_base_url),
        _ => api_base_url.to_string(),
    }
}

/// `dispatchEmbedding` from `service/dispatch/embedding.ts:11-81`.
///
/// The router walks the `p1-embeddings` pipeline in the repository's order,
/// picks the single preferred entry ([`preferred_embedding_entry`] is the ported
/// `filter(status === 'active')` + `sort(priority)` pair), resolves the catalog
/// entry and the account of that entry, and then hands over to the adapter that
/// matches the provider id.
pub async fn dispatch_embedding(
    repository: &dyn ModelHubRepository,
    encryption_key: &str,
    input: &EmbeddingInput,
    dependencies: &ServiceDependencies<'_>,
) -> Result<Value, ServiceError> {
    let pipeline = repository.list_pipeline_models(EMBEDDING_PROFILE_ID)?;
    let Some(preferred_embedding_model) = preferred_embedding_entry(&pipeline) else {
        return Ok(json!({
            "error": "No active embedding model configured. Add one in Gateway Control."
        }));
    };

    let Some(provider) = find_provider(&preferred_embedding_model.provider_id) else {
        return Ok(json!({
            "error": format!(
                "Unknown embedding provider: {}.",
                preferred_embedding_model.provider_id
            )
        }));
    };

    let Some(record) =
        repository.get_account_record_by_id(&preferred_embedding_model.account_id)?
    else {
        return Ok(json!({ "error": "Embedding account record not found." }));
    };

    // `preferredEmbeddingModel.modelName?.trim() || null`.
    let default_embedding_model = match preferred_embedding_model.model_name.trim() {
        "" => None,
        model_name => Some(model_name.to_string()),
    };
    let fallback_model = default_embedding_model.as_deref().unwrap_or("");

    if provider.id != "gemini" {
        if provider.id == "cohere" {
            let secret = decrypt_secret(&record.encrypted_secret_payload(), encryption_key)?;
            if secret.trim().is_empty() {
                return Ok(json!({ "error": "Cohere account secret is missing or empty." }));
            }
            return dispatch_cohere_embedding(
                &secret,
                &input.operation,
                &input.payload,
                fallback_model,
                dependencies.transport,
            )
            .await;
        }

        // `provider.apiBaseUrl` — the catalog stores an absent URL as `None`, and
        // the TypeScript truthiness check also rejects an empty string.
        if let Some(api_base_url) = provider
            .api_base_url
            .as_deref()
            .filter(|url| !url.is_empty())
        {
            let secret = decrypt_secret(&record.encrypted_secret_payload(), encryption_key)?;
            // `!(record.authMethod === 'none' && provider.authMethods.includes('none'))`.
            let keyless_provider_account = record.auth_method == ProviderAuthMethod::None
                && provider.has_auth_method(ProviderAuthMethod::None);
            if secret.trim().is_empty() && !keyless_provider_account {
                return Ok(json!({
                    "error": format!("{} account secret is missing or empty.", provider.id)
                }));
            }
            let base_url =
                openai_compatible_embedding_base_url(provider, api_base_url, dependencies.env);
            return dispatch_openai_compatible_embedding(
                &provider.id,
                &base_url,
                &secret,
                &input.operation,
                &input.payload,
                fallback_model,
                dependencies.transport,
            )
            .await;
        }

        // Unreachable with the current catalog: `gemini` is the only entry without
        // an `apiBaseUrl` (`provider_catalog.rs`, pinned by
        // `only_gemini_has_no_api_base_url`) and it is handled above.
        return Ok(json!({
            "error": format!("Embedding provider \"{}\" is not supported yet.", provider.id)
        }));
    }

    dispatch_gemini_embedding(
        &record,
        encryption_key,
        input,
        default_embedding_model.as_deref(),
        dependencies.transport,
    )
    .await
}

#[cfg(test)]
#[path = "embedding_tests.rs"]
mod tests;
