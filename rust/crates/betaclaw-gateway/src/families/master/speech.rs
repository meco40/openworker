//! Optional Master speech adapters. Provider endpoints and credentials stay server-side.

use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::Extension;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::IntoResponse;
use axum::Json;
use betaclaw_core::master::feature_flags::{is_master_system_persona_enabled, MasterEnv};
use betaclaw_core::master::system_persona::ensure_master_persona;
use reqwest::{Client, RequestBuilder};
use serde::Deserialize;
use serde_json::json;
use url::{Host, Url};

use super::support::{bad_request, server_error, user_or_401, ApiError, Reply};
use super::Services;

const INPUT_RATE: usize = 16_000;
const OUTPUT_RATE: usize = 24_000;
const MAX_RECORDING_SECONDS: usize = 30;
const MAX_INPUT_BYTES: usize = INPUT_RATE * 2 * MAX_RECORDING_SECONDS;
const MAX_OUTPUT_BYTES: usize = OUTPUT_RATE * 2 * 120;
const MAX_TEXT_CHARS: usize = 4_000;
const MAX_TRANSCRIPT_BYTES: usize = 64 * 1024;
const PERSONA_HEADER: &str = "x-master-persona-id";
const TURN_HEADER: &str = "x-master-turn-id";

#[derive(Clone, Copy)]
enum Direction {
    Input,
    Output,
}

struct Provider {
    url: Url,
    model: String,
    voice: Option<String>,
    key: Option<String>,
}

fn setting<'a>(env: &'a MasterEnv, name: &str) -> Option<&'a str> {
    env.get(name)
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
}

fn local_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => ip.is_loopback() || ip.is_private(),
        IpAddr::V6(ip) => {
            ip.is_loopback()
                || ip.is_unique_local()
                || ip
                    .to_ipv4_mapped()
                    .is_some_and(|v4| v4.is_loopback() || v4.is_private())
        }
    }
}

fn endpoint(raw: &str, direction: Direction) -> Option<Url> {
    let url = Url::parse(raw).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.port() == Some(0)
    {
        return None;
    }

    let local = match url.host()? {
        Host::Ipv4(ip) => local_ip(IpAddr::V4(ip)),
        Host::Ipv6(ip) => local_ip(IpAddr::V6(ip)),
        Host::Domain(_) => false,
    };

    if local || (matches!(direction, Direction::Output) && url.scheme() == "https") {
        Some(url)
    } else {
        None
    }
}

fn valid_name(value: &str) -> bool {
    !value.is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)
}

fn provider(env: &MasterEnv, direction: Direction) -> Option<Provider> {
    let (url_name, model_name, key_name, default_model) = match direction {
        Direction::Input => (
            "MASTER_STT_URL",
            "MASTER_STT_MODEL",
            "MASTER_STT_API_KEY",
            "whisper-1",
        ),
        Direction::Output => (
            "MASTER_TTS_URL",
            "MASTER_TTS_MODEL",
            "MASTER_TTS_API_KEY",
            "tts-1",
        ),
    };

    let url = endpoint(setting(env, url_name)?, direction)?;
    let model = setting(env, model_name).unwrap_or(default_model);
    let voice = match direction {
        Direction::Input => None,
        Direction::Output => Some(setting(env, "MASTER_TTS_VOICE").unwrap_or("alloy")),
    };
    let key = setting(env, key_name);

    if !valid_name(model)
        || voice.is_some_and(|name| !valid_name(name))
        || key.is_some_and(|value| {
            value.len() > 8192 || !value.bytes().all(|byte| byte.is_ascii_graphic())
        })
    {
        return None;
    }

    Some(Provider {
        url,
        model: model.to_owned(),
        voice: voice.map(str::to_owned),
        key: key.map(str::to_owned),
    })
}

fn unavailable() -> ApiError {
    ApiError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        "Der Sprachdienst ist nicht konfiguriert.",
    )
}

fn upstream_error() -> ApiError {
    ApiError::new(
        StatusCode::BAD_GATEWAY,
        "Der Sprachdienst hat keine gültige Antwort geliefert.",
    )
}

fn transport_error(error: reqwest::Error) -> ApiError {
    if error.is_timeout() {
        ApiError::new(
            StatusCode::GATEWAY_TIMEOUT,
            "Zeitüberschreitung beim Sprachdienst.",
        )
    } else {
        upstream_error()
    }
}

async fn master_persona(services: &Services, headers: &HeaderMap) -> Result<String, ApiError> {
    let user = user_or_401(headers)?;
    if !is_master_system_persona_enabled(&services.env) {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "Master system persona is disabled.",
        ));
    }
    let persona = ensure_master_persona(Some(&user), &*services.personas.lock().await)
        .map_err(server_error)?;
    Ok(persona.id)
}

fn check_persona(actual: &str, requested: &str) -> Result<(), ApiError> {
    if actual != requested || requested.is_empty() {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "Master-Persona nicht gefunden.",
        ));
    }
    Ok(())
}

fn check_turn(turn: &str) -> Result<(), ApiError> {
    if turn.is_empty()
        || turn.len() > 128
        || !turn
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':'))
    {
        return Err(bad_request("Ungültige Turn-ID."));
    }
    Ok(())
}

fn request_header<'a>(headers: &'a HeaderMap, name: &'static str) -> Result<&'a str, ApiError> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| bad_request("Erforderlicher Sprach-Header fehlt."))
}

fn provider_request(config: &Provider) -> Result<RequestBuilder, ApiError> {
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|_| upstream_error())?;

    let mut request = client
        .post(config.url.clone())
        .header("Accept-Encoding", "identity");

    if let Some(key) = &config.key {
        request = request.bearer_auth(key);
    }
    Ok(request)
}

async fn bounded_response(
    request: RequestBuilder,
    limit: usize,
    audio: bool,
) -> Result<Vec<u8>, ApiError> {
    let mut response = request.send().await.map_err(transport_error)?;
    if !response.status().is_success()
        || response
            .content_length()
            .is_some_and(|size| size > limit as u64)
    {
        return Err(upstream_error());
    }

    let mime = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();

    if audio
        && !matches!(
            mime.as_str(),
            "audio/pcm" | "audio/x-pcm" | "application/octet-stream"
        )
    {
        return Err(upstream_error());
    }

    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(transport_error)? {
        if chunk.len() > limit.saturating_sub(body.len()) {
            return Err(upstream_error());
        }
        body.extend_from_slice(&chunk);
    }
    if body.is_empty() {
        return Err(upstream_error());
    }
    Ok(body)
}

fn check_pcm(pcm: &[u8]) -> Result<(), ApiError> {
    if pcm.len() > MAX_INPUT_BYTES {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Die Aufnahme ist zu lang.",
        ));
    }
    if pcm.len() < INPUT_RATE / 5 || !pcm.len().is_multiple_of(2) {
        return Err(bad_request("Ungültige oder zu kurze PCM-Aufnahme."));
    }
    Ok(())
}

fn wav(pcm: &[u8]) -> Vec<u8> {
    let size = pcm.len() as u32;
    let rate = INPUT_RATE as u32;
    let mut body = Vec::with_capacity(44 + pcm.len());
    body.extend_from_slice(b"RIFF");
    body.extend_from_slice(&(36 + size).to_le_bytes());
    body.extend_from_slice(b"WAVEfmt ");
    body.extend_from_slice(&16_u32.to_le_bytes());
    body.extend_from_slice(&1_u16.to_le_bytes());
    body.extend_from_slice(&1_u16.to_le_bytes());
    body.extend_from_slice(&rate.to_le_bytes());
    body.extend_from_slice(&(rate * 2).to_le_bytes());
    body.extend_from_slice(&2_u16.to_le_bytes());
    body.extend_from_slice(&16_u16.to_le_bytes());
    body.extend_from_slice(b"data");
    body.extend_from_slice(&size.to_le_bytes());
    body.extend_from_slice(pcm);
    body
}

fn whisper_body(model: &str, pcm: &[u8]) -> (String, Vec<u8>) {
    let boundary = format!("master-{}", uuid::Uuid::new_v4().simple());
    let mut body = Vec::with_capacity(pcm.len() + 1024);

    for (name, value) in [
        ("model", model),
        ("language", "de"),
        ("response_format", "json"),
    ] {
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"
            )
            .as_bytes(),
        );
    }

    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; \
             filename=\"master.wav\"\r\nContent-Type: audio/wav\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(&wav(pcm));
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    (format!("multipart/form-data; boundary={boundary}"), body)
}

fn no_store(mut response: axum::response::Response) -> axum::response::Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

pub(super) async fn capabilities(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
) -> Reply {
    let persona = master_persona(&services, &headers).await?;
    Ok(no_store(
        Json(json!({
            "ok": true,
            "personaId": persona,
            "input": provider(&services.env, Direction::Input).is_some(),
            "output": provider(&services.env, Direction::Output).is_some(),
            "inputSampleRate": INPUT_RATE,
            "outputSampleRate": OUTPUT_RATE,
            "maxRecordingSeconds": MAX_RECORDING_SECONDS,
            "maxTextChars": MAX_TEXT_CHARS,
        }))
        .into_response(),
    ))
}

#[derive(Deserialize)]
struct Transcript {
    text: String,
}

pub(super) async fn transcribe(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    pcm: Bytes,
) -> Reply {
    let persona = master_persona(&services, &headers).await?;
    check_persona(&persona, request_header(&headers, PERSONA_HEADER)?)?;
    let turn = request_header(&headers, TURN_HEADER)?;
    check_turn(turn)?;

    if !request_header(&headers, "content-type")?.eq_ignore_ascii_case("application/octet-stream") {
        return Err(ApiError::new(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "PCM16 erwartet.",
        ));
    }
    check_pcm(&pcm)?;

    transcribe_provider(&services.env, turn, &pcm).await
}

async fn transcribe_provider(env: &MasterEnv, turn: &str, pcm: &[u8]) -> Reply {
    let config = provider(env, Direction::Input).ok_or_else(unavailable)?;
    let (mime, body) = whisper_body(&config.model, pcm);
    let request = provider_request(&config)?
        .header("Content-Type", mime)
        .header("Accept", "application/json")
        .body(body);

    let data = bounded_response(request, MAX_TRANSCRIPT_BYTES, false).await?;
    let transcript: Transcript = serde_json::from_slice(&data).map_err(|_| upstream_error())?;
    let text = transcript.text.trim();

    if text.is_empty() {
        return Err(ApiError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Es wurde keine Sprache erkannt.",
        ));
    }
    if text.chars().count() > MAX_TEXT_CHARS {
        return Err(upstream_error());
    }

    Ok(no_store(
        Json(json!({"ok": true, "turnId": turn, "text": text})).into_response(),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Synthesis {
    persona_id: String,
    turn_id: String,
    text: String,
}

pub(super) async fn synthesize(
    Extension(services): Extension<Arc<Services>>,
    headers: HeaderMap,
    Json(input): Json<Synthesis>,
) -> Reply {
    let persona = master_persona(&services, &headers).await?;
    check_persona(&persona, &input.persona_id)?;
    check_turn(&input.turn_id)?;

    let text = input.text.trim();
    if text.is_empty() || text.chars().count() > MAX_TEXT_CHARS {
        return Err(bad_request("Der Text muss 1 bis 4000 Zeichen enthalten."));
    }

    synthesize_provider(&services.env, &input.turn_id, text).await
}

async fn synthesize_provider(env: &MasterEnv, turn: &str, text: &str) -> Reply {
    let config = provider(env, Direction::Output).ok_or_else(unavailable)?;
    let request = provider_request(&config)?
        .header("Content-Type", "application/json")
        .header("Accept", "audio/pcm, application/octet-stream")
        .body(
            json!({
                "model": config.model,
                "voice": config.voice,
                "input": text,
                "response_format": "pcm",
            })
            .to_string(),
        );

    let audio = bounded_response(request, MAX_OUTPUT_BYTES, true).await?;
    if !audio.len().is_multiple_of(2)
        || audio.starts_with(b"RIFF")
        || audio.starts_with(b"OggS")
        || audio.starts_with(b"ID3")
        || audio.starts_with(b"fLaC")
    {
        return Err(upstream_error());
    }

    let mut response = audio.into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    headers.insert(
        TURN_HEADER,
        HeaderValue::from_str(turn).map_err(|_| bad_request("Ungültige Turn-ID."))?,
    );
    headers.insert("x-audio-sample-rate", HeaderValue::from_static("24000"));
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    Ok(no_store(response))
}

#[cfg(test)]
mod provider_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::families::master::test_support::{Harness, OWNER};
    use axum::http::Method;

    const PATH: &str = "/api/master/speech";

    #[test]
    fn restricts_endpoints_and_separates_providers() {
        for url in [
            "http://127.0.0.1:8080/v1/audio/transcriptions",
            "http://[::1]:8080/inference",
            "http://192.168.1.20:8080/transcribe",
        ] {
            assert!(endpoint(url, Direction::Input).is_some());
        }

        for url in [
            "https://example.org/transcribe",
            "http://169.254.169.254/latest/meta-data",
            "http://127.0.0.1@evil.example/audio",
            "http://127.0.0.1/audio?key=secret",
            "http://127.0.0.1/audio#secret",
            "file:///tmp/audio",
        ] {
            assert!(endpoint(url, Direction::Input).is_none());
        }

        assert!(endpoint("https://example.org/speech", Direction::Output).is_some());
        assert!(endpoint("http://example.org/speech", Direction::Output).is_none());

        let env = MasterEnv::from([(
            "MASTER_STT_URL".to_owned(),
            "http://127.0.0.1:8080/transcribe".to_owned(),
        )]);

        assert!(provider(&env, Direction::Input).is_some());
        assert!(provider(&env, Direction::Output).is_none());
    }

    #[test]
    fn validates_pcm_turns_and_persona() {
        assert!(check_pcm(&[]).is_err());
        assert!(check_pcm(&vec![0; 3201]).is_err());
        assert!(check_pcm(&vec![0; MAX_INPUT_BYTES]).is_ok());
        assert!(check_pcm(&vec![0; MAX_INPUT_BYTES + 2]).is_err());

        assert!(check_turn("chat:123-abc_1.2").is_ok());
        assert!(check_turn("").is_err());
        assert!(check_turn("turn\r\nx-header: value").is_err());
        assert!(check_turn(&"a".repeat(129)).is_err());

        assert!(check_persona("mine", "mine").is_ok());
        assert!(check_persona("mine", "other").is_err());
    }

    #[test]
    fn builds_mono_wav_and_whisper_form() {
        let pcm = vec![0x5a; 3200];
        let bytes = wav(&pcm);

        assert_eq!(&bytes[..4], b"RIFF");
        assert_eq!(&bytes[8..16], b"WAVEfmt ");
        assert_eq!(&bytes[22..24], &1_u16.to_le_bytes());
        assert_eq!(&bytes[24..28], &16_000_u32.to_le_bytes());
        assert_eq!(&bytes[34..36], &16_u16.to_le_bytes());
        assert_eq!(&bytes[40..44], &3200_u32.to_le_bytes());
        assert_eq!(&bytes[44..], pcm.as_slice());

        let (mime, body) = whisper_body("whisper-1", &pcm);
        let boundary = mime.split_once("boundary=").unwrap().1;
        let form = String::from_utf8_lossy(&body);

        assert!(form.contains("name=\"language\"\r\n\r\nde\r\n"));
        assert!(form.contains("name=\"model\"\r\n\r\nwhisper-1\r\n"));
        assert!(form.contains("filename=\"master.wav\""));
        assert!(form.ends_with(&format!("--{boundary}--\r\n")));
    }

    #[tokio::test]
    async fn capabilities_are_private_and_never_expose_credentials() {
        let h = Harness::with_env(
            [
                (
                    "MASTER_TTS_URL".to_owned(),
                    "https://example.org/speech".to_owned(),
                ),
                ("MASTER_TTS_API_KEY".to_owned(), "test-secret".to_owned()),
            ]
            .into(),
        );

        assert_eq!(
            h.send(Method::GET, PATH, None, None).await.0,
            StatusCode::UNAUTHORIZED
        );

        let (status, data) = h.send(Method::GET, PATH, Some(OWNER), None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(data["input"], false);
        assert_eq!(data["output"], true);
        assert!(data["personaId"].is_string());
        assert!(!data.to_string().contains("test-secret"));
        assert!(!data.to_string().contains("example.org"));

        let request = json!({
            "personaId": data["personaId"],
            "turnId": "test-1",
            "text": "Heute ist ein schöner Tag."
        })
        .to_string();

        let path = "/api/master/speech/synthesize";
        assert_eq!(
            h.send(Method::POST, path, None, Some(&request)).await.0,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            h.send(Method::POST, path, Some("second"), Some(&request))
                .await
                .0,
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn disabled_master_and_missing_provider_are_rejected() {
        let disabled = Harness::with_env(
            [("MASTER_SYSTEM_PERSONA_ENABLED".to_owned(), "0".to_owned())].into(),
        );

        assert_eq!(
            disabled.send(Method::GET, PATH, Some(OWNER), None).await.0,
            StatusCode::NOT_FOUND
        );

        let h = Harness::new();
        let (_, data) = h.send(Method::GET, PATH, Some(OWNER), None).await;
        let request = json!({
            "personaId": data["personaId"],
            "turnId": "test-2",
            "text": "Bitte lies diesen Text vor."
        })
        .to_string();

        assert_eq!(
            h.send(
                Method::POST,
                "/api/master/speech/synthesize",
                Some(OWNER),
                Some(&request),
            )
            .await
            .0,
            StatusCode::SERVICE_UNAVAILABLE
        );

        assert_eq!(
            h.send(
                Method::POST,
                "/api/master/speech/transcribe",
                None,
                Some("{}"),
            )
            .await
            .0,
            StatusCode::UNAUTHORIZED
        );
    }
}
