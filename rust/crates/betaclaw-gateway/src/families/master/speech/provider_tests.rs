//! Local HTTP contract tests for the Master speech providers.

use super::*;
use axum::body::{to_bytes, Body};
use axum::http::{Method, Uri};
use axum::response::Response;
use axum::routing::post;
use axum::Router;
use serde_json::Value;
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::timeout;

const STT_KEY: &str = "fixture-stt-private";
const TTS_KEY: &str = "fixture-tts-private";
const STT_PATH: &str = "/v1/audio/transcriptions";
const TTS_PATH: &str = "/v1/audio/speech";
const TURN: &str = "chat:123-abc_1.2";
const TEXT: &str = "Heute ist ein schöner Tag.";
const WAIT: Duration = Duration::from_secs(5);

struct Captured {
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
}

struct Fixture {
    env: MasterEnv,
    requests: mpsc::UnboundedReceiver<Captured>,
    server: JoinHandle<()>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl Fixture {
    async fn start(status: StatusCode, mime: &'static str, body: Vec<u8>) -> Self {
        Self::serve(move || (status, [(header::CONTENT_TYPE, mime)], body.clone()).into_response())
            .await
    }

    async fn serve<F>(respond: F) -> Self
    where
        F: Fn() -> Response + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let (sender, requests) = mpsc::unbounded_channel();
        let respond = Arc::new(respond);

        let handler = move |method: Method, uri: Uri, headers: HeaderMap, body: Bytes| {
            let sender = sender.clone();
            let respond = Arc::clone(&respond);

            async move {
                let _ = sender.send(Captured {
                    method,
                    uri,
                    headers,
                    body,
                });
                respond()
            }
        };

        let router = Router::new()
            .route(STT_PATH, post(handler.clone()))
            .route(TTS_PATH, post(handler));

        let server = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });

        let env = MasterEnv::from([
            ("MASTER_STT_URL".to_owned(), format!("{origin}{STT_PATH}")),
            ("MASTER_TTS_URL".to_owned(), format!("{origin}{TTS_PATH}")),
            ("MASTER_STT_MODEL".to_owned(), "whisper-local".to_owned()),
            ("MASTER_TTS_MODEL".to_owned(), "tts-local".to_owned()),
            ("MASTER_TTS_VOICE".to_owned(), "stimme-de".to_owned()),
            ("MASTER_STT_API_KEY".to_owned(), STT_KEY.to_owned()),
            ("MASTER_TTS_API_KEY".to_owned(), TTS_KEY.to_owned()),
        ]);

        Self {
            env,
            requests,
            server,
        }
    }

    async fn request(&mut self) -> Captured {
        timeout(WAIT, self.requests.recv())
            .await
            .expect("Provideranfrage fehlt")
            .expect("Fixture wurde beendet")
    }

    fn assert_no_retry(&mut self) {
        assert!(matches!(
            self.requests.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        ));
    }
}

fn recording() -> Vec<u8> {
    (0_i16..1600)
        .flat_map(|sample| (sample - 800).to_le_bytes())
        .collect()
}

fn assert_private(bytes: &[u8]) {
    let value = String::from_utf8_lossy(bytes);
    for secret in [STT_KEY, TTS_KEY, "127.0.0.1", "provider-internal"] {
        assert!(!value.contains(secret), "Interne Providerdaten offengelegt");
    }
}

fn assert_request(request: &Captured, path: &str, key: &str) {
    assert_eq!(request.method, Method::POST);
    assert_eq!(request.uri.path(), path);
    assert!(request.uri.query().is_none());
    assert_eq!(request.headers[header::ACCEPT_ENCODING], "identity");

    let auth = request.headers.get_all(header::AUTHORIZATION);
    assert_eq!(auth.iter().count(), 1);
    assert_eq!(
        request.headers[header::AUTHORIZATION].to_str().unwrap(),
        format!("Bearer {key}")
    );

    assert!(!request.headers.contains_key(header::COOKIE));
    assert!(!request.headers.contains_key(PERSONA_HEADER));
    assert!(!request.headers.contains_key(TURN_HEADER));

    for (name, value) in &request.headers {
        if name != header::AUTHORIZATION {
            let value = String::from_utf8_lossy(value.as_bytes());
            assert!(!value.contains(STT_KEY));
            assert!(!value.contains(TTS_KEY));
        }
    }

    assert_private(&request.body);
    assert!(!String::from_utf8_lossy(&request.body).contains(TURN));
}

async fn response_body(response: Response) -> Bytes {
    for value in response.headers().values() {
        assert_private(value.as_bytes());
    }

    let body = to_bytes(response.into_body(), MAX_OUTPUT_BYTES)
        .await
        .unwrap();
    assert_private(&body);
    body
}

async fn assert_error(result: Reply, status: StatusCode) {
    let response = result.unwrap_err().into_response();
    assert_eq!(response.status(), status);

    let body = response_body(response).await;
    let data: Value = serde_json::from_slice(&body).unwrap();

    let message = match status {
        StatusCode::BAD_GATEWAY => "Der Sprachdienst hat keine gültige Antwort geliefert.",
        StatusCode::GATEWAY_TIMEOUT => "Zeitüberschreitung beim Sprachdienst.",
        StatusCode::UNPROCESSABLE_ENTITY => "Es wurde keine Sprache erkannt.",
        _ => panic!("Unerwarteter Fehlerstatus: {status}"),
    };

    assert_eq!(data, json!({"ok": false, "error": message}));
}

fn assert_whisper_form(request: &Captured, pcm: &[u8]) {
    let mime = request.headers[header::CONTENT_TYPE].to_str().unwrap();
    let boundary = mime
        .strip_prefix("multipart/form-data; boundary=")
        .expect("Multipart-Grenze fehlt");

    assert!(!boundary.is_empty());
    assert!(!boundary.contains(['\r', '\n']));

    let mut remaining = request.body.as_ref();

    for (name, value) in [
        ("model", "whisper-local"),
        ("language", "de"),
        ("response_format", "json"),
    ] {
        let field = format!(
            "--{boundary}\r\nContent-Disposition: form-data; \
             name=\"{name}\"\r\n\r\n{value}\r\n"
        );

        remaining = remaining
            .strip_prefix(field.as_bytes())
            .unwrap_or_else(|| panic!("Fehlerhaftes Formularfeld: {name}"));
    }

    let file_header = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; \
         filename=\"master.wav\"\r\nContent-Type: audio/wav\r\n\r\n"
    );
    let closing = format!("\r\n--{boundary}--\r\n");

    let file = remaining
        .strip_prefix(file_header.as_bytes())
        .expect("WAV-Dateikopf fehlt")
        .strip_suffix(closing.as_bytes())
        .expect("Multipart-Abschluss fehlt");

    assert_eq!(file.len(), 44 + pcm.len());

    let u16_at = |offset: usize| u16::from_le_bytes(file[offset..offset + 2].try_into().unwrap());
    let u32_at = |offset: usize| u32::from_le_bytes(file[offset..offset + 4].try_into().unwrap());

    assert_eq!(&file[..4], b"RIFF");
    assert_eq!(u32_at(4) as usize, file.len() - 8);
    assert_eq!(&file[8..16], b"WAVEfmt ");
    assert_eq!(u32_at(16), 16);
    assert_eq!(u16_at(20), 1);
    assert_eq!(u16_at(22), 1);
    assert_eq!(u32_at(24), 16_000);
    assert_eq!(u32_at(28), 32_000);
    assert_eq!(u16_at(32), 2);
    assert_eq!(u16_at(34), 16);
    assert_eq!(&file[36..40], b"data");
    assert_eq!(u32_at(40) as usize, pcm.len());
    assert_eq!(&file[44..], pcm);
}

#[tokio::test]
async fn whisper_receives_binary_wav_and_returns_the_original_turn() {
    let mut fixture = Fixture::start(
        StatusCode::OK,
        "application/json; charset=utf-8",
        json!({
            "text": format!("  {TEXT}\n"),
            "turnId": "foreign-turn",
            "internal": STT_KEY,
        })
        .to_string()
        .into_bytes(),
    )
    .await;

    let pcm = recording();
    let response = timeout(WAIT, transcribe_provider(&fixture.env, TURN, &pcm))
        .await
        .unwrap()
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");

    let body = response_body(response).await;
    let data: Value = serde_json::from_slice(&body).unwrap();

    assert_eq!(data, json!({"ok": true, "turnId": TURN, "text": TEXT}));

    let request = fixture.request().await;
    assert_request(&request, STT_PATH, STT_KEY);
    assert_eq!(request.headers[header::ACCEPT], "application/json");
    assert_whisper_form(&request, &pcm);
    fixture.assert_no_retry();
}

#[tokio::test]
async fn synthesis_sends_selected_voice_and_returns_exact_pcm_with_turn() {
    let pcm = vec![0x00, 0x80, 0xff, 0xff, 0x00, 0x00, 0xff, 0x7f];

    for mime in [
        "audio/pcm; rate=24000",
        "audio/x-pcm",
        "application/octet-stream",
    ] {
        let mut fixture = Fixture::start(StatusCode::OK, mime, pcm.clone()).await;

        let response = timeout(WAIT, synthesize_provider(&fixture.env, TURN, TEXT))
            .await
            .unwrap()
            .unwrap();

        assert_eq!(response.status(), StatusCode::OK);

        let headers = response.headers();
        assert_eq!(headers[header::CONTENT_TYPE], "application/octet-stream");
        assert_eq!(headers[header::CACHE_CONTROL], "no-store");
        assert_eq!(headers[TURN_HEADER], TURN);
        assert_eq!(headers["x-audio-sample-rate"], "24000");
        assert_eq!(headers["x-content-type-options"], "nosniff");

        let body = response_body(response).await;
        assert_eq!(body.as_ref(), pcm.as_slice());

        let request = fixture.request().await;
        assert_request(&request, TTS_PATH, TTS_KEY);
        assert_eq!(request.headers[header::CONTENT_TYPE], "application/json");
        assert_eq!(
            request.headers[header::ACCEPT],
            "audio/pcm, application/octet-stream"
        );

        let data: Value = serde_json::from_slice(&request.body).unwrap();
        assert_eq!(
            data,
            json!({
                "model": "tts-local",
                "voice": "stimme-de",
                "input": TEXT,
                "response_format": "pcm",
            })
        );
        fixture.assert_no_retry();
    }
}

#[tokio::test]
async fn providers_without_keys_send_no_authorization_header() {
    let mut fixture = Fixture::start(
        StatusCode::OK,
        "application/json",
        br#"{"text":"Hallo"}"#.to_vec(),
    )
    .await;

    fixture.env.remove("MASTER_STT_API_KEY");
    fixture.env.remove("MASTER_TTS_API_KEY");

    let pcm = recording();
    let response = timeout(WAIT, transcribe_provider(&fixture.env, TURN, &pcm))
        .await
        .unwrap()
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);
    let request = fixture.request().await;
    assert!(!request.headers.contains_key(header::AUTHORIZATION));

    let mut fixture = Fixture::start(StatusCode::OK, "audio/pcm", vec![1, 0]).await;
    fixture.env.remove("MASTER_TTS_API_KEY");

    let response = timeout(WAIT, synthesize_provider(&fixture.env, TURN, TEXT))
        .await
        .unwrap()
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);
    let request = fixture.request().await;
    assert!(!request.headers.contains_key(header::AUTHORIZATION));
}

#[tokio::test]
async fn transcription_rejects_invalid_empty_and_oversized_results() {
    let cases = [
        (b"invalid-json".to_vec(), StatusCode::BAD_GATEWAY),
        (br#"{}"#.to_vec(), StatusCode::BAD_GATEWAY),
        (br#"{"text":42}"#.to_vec(), StatusCode::BAD_GATEWAY),
        (Vec::new(), StatusCode::BAD_GATEWAY),
        (
            br#"{"text":"  \n\t "}"#.to_vec(),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        (
            json!({"text": "ä".repeat(MAX_TEXT_CHARS + 1)})
                .to_string()
                .into_bytes(),
            StatusCode::BAD_GATEWAY,
        ),
        (
            vec![b'x'; MAX_TRANSCRIPT_BYTES + 1],
            StatusCode::BAD_GATEWAY,
        ),
    ];

    let pcm = recording();

    for (body, expected) in cases {
        let mut fixture = Fixture::start(StatusCode::OK, "application/json", body).await;

        let result = timeout(WAIT, transcribe_provider(&fixture.env, TURN, &pcm))
            .await
            .unwrap();

        assert_error(result, expected).await;
        let request = fixture.request().await;
        assert_request(&request, STT_PATH, STT_KEY);
        fixture.assert_no_retry();
    }
}

#[tokio::test]
async fn synthesis_rejects_invalid_pcm_formats_and_sizes() {
    for (mime, body) in [
        ("application/json", b"{}".to_vec()),
        ("audio/mpeg", vec![1, 0]),
        ("audio/pcm", Vec::new()),
        ("audio/pcm", vec![1, 2, 3]),
        ("audio/pcm", b"RIFF".to_vec()),
        ("audio/pcm", b"OggS".to_vec()),
        ("audio/pcm", b"ID3\0".to_vec()),
        ("audio/pcm", b"fLaC".to_vec()),
        ("audio/pcm", vec![0; MAX_OUTPUT_BYTES + 2]),
    ] {
        let mut fixture = Fixture::start(StatusCode::OK, mime, body).await;

        let result = timeout(WAIT, synthesize_provider(&fixture.env, TURN, TEXT))
            .await
            .unwrap();

        assert_error(result, StatusCode::BAD_GATEWAY).await;
        let request = fixture.request().await;
        assert_request(&request, TTS_PATH, TTS_KEY);
        fixture.assert_no_retry();
    }
}

#[tokio::test]
async fn upstream_errors_hide_credentials_and_are_not_retried() {
    let pcm = recording();

    for status in [
        StatusCode::UNAUTHORIZED,
        StatusCode::TOO_MANY_REQUESTS,
        StatusCode::INTERNAL_SERVER_ERROR,
    ] {
        let mut fixture = Fixture::start(
            status,
            "application/json",
            json!({
                "error": "provider-internal",
                "inputKey": STT_KEY,
                "outputKey": TTS_KEY,
            })
            .to_string()
            .into_bytes(),
        )
        .await;

        let result = timeout(WAIT, transcribe_provider(&fixture.env, TURN, &pcm))
            .await
            .unwrap();

        assert_error(result, StatusCode::BAD_GATEWAY).await;
        let request = fixture.request().await;
        assert_request(&request, STT_PATH, STT_KEY);
        fixture.assert_no_retry();

        let result = timeout(WAIT, synthesize_provider(&fixture.env, TURN, TEXT))
            .await
            .unwrap();

        assert_error(result, StatusCode::BAD_GATEWAY).await;
        let request = fixture.request().await;
        assert_request(&request, TTS_PATH, TTS_KEY);
        fixture.assert_no_retry();
    }
}

#[tokio::test]
async fn redirect_is_rejected_without_forwarding_credentials() {
    let mut fixture = Fixture::serve(|| {
        (
            StatusCode::TEMPORARY_REDIRECT,
            [(header::LOCATION, STT_PATH)],
            "provider-internal",
        )
            .into_response()
    })
    .await;

    let result = timeout(WAIT, synthesize_provider(&fixture.env, TURN, TEXT))
        .await
        .unwrap();

    assert_error(result, StatusCode::BAD_GATEWAY).await;
    let request = fixture.request().await;
    assert_request(&request, TTS_PATH, TTS_KEY);
    fixture.assert_no_retry();
}

#[tokio::test]
async fn streamed_response_enforces_limit_without_content_length() {
    let mut fixture = Fixture::serve(|| {
        let stream = futures_util::stream::iter([
            Ok::<_, std::io::Error>(Bytes::from_static(&[1, 2, 3, 4])),
            Ok(Bytes::from_static(&[5, 6])),
        ]);

        Response::builder()
            .header(header::CONTENT_TYPE, "audio/pcm")
            .body(Body::from_stream(stream))
            .unwrap()
    })
    .await;

    let config = provider(&fixture.env, Direction::Output).unwrap();
    let request = provider_request(&config).unwrap().body("{}");

    let error = timeout(WAIT, bounded_response(request, 4, true))
        .await
        .unwrap()
        .unwrap_err();

    assert_error(Err(error), StatusCode::BAD_GATEWAY).await;
    let request = fixture.request().await;
    assert_request(&request, TTS_PATH, TTS_KEY);
    fixture.assert_no_retry();
}

#[tokio::test]
async fn stalled_provider_body_maps_to_gateway_timeout() {
    let mut fixture = Fixture::serve(|| {
        let stream = futures_util::stream::pending::<Result<Bytes, std::io::Error>>();

        Response::builder()
            .header(header::CONTENT_TYPE, "audio/pcm")
            .body(Body::from_stream(stream))
            .unwrap()
    })
    .await;

    let config = provider(&fixture.env, Direction::Output).unwrap();
    let request = provider_request(&config)
        .unwrap()
        .timeout(Duration::from_secs(1))
        .body("{}");

    let error = timeout(WAIT, bounded_response(request, MAX_OUTPUT_BYTES, true))
        .await
        .unwrap()
        .unwrap_err();

    assert_error(Err(error), StatusCode::GATEWAY_TIMEOUT).await;
    let request = fixture.request().await;
    assert_request(&request, TTS_PATH, TTS_KEY);
    fixture.assert_no_retry();
}

#[tokio::test]
async fn cancelled_synthesis_drops_the_pending_provider_stream() {
    struct PendingAudio(Option<tokio::sync::oneshot::Sender<()>>);

    impl Drop for PendingAudio {
        fn drop(&mut self) {
            if let Some(sender) = self.0.take() {
                let _ = sender.send(());
            }
        }
    }

    let (dropped_tx, dropped_rx) = tokio::sync::oneshot::channel();
    let sender = std::sync::Mutex::new(Some(dropped_tx));

    let mut fixture = Fixture::serve(move || {
        let guard = PendingAudio(sender.lock().unwrap().take());

        let stream = futures_util::stream::once(async move {
            let _guard = guard;
            std::future::pending::<Result<Bytes, std::io::Error>>().await
        });

        Response::builder()
            .header(header::CONTENT_TYPE, "audio/pcm")
            .body(Body::from_stream(stream))
            .unwrap()
    })
    .await;

    let env = fixture.env.clone();
    let task = tokio::spawn(async move { synthesize_provider(&env, TURN, TEXT).await });

    let request = fixture.request().await;
    assert_request(&request, TTS_PATH, TTS_KEY);

    task.abort();
    let error = timeout(WAIT, task)
        .await
        .expect("Abbruch wurde nicht abgeschlossen")
        .unwrap_err();

    assert!(error.is_cancelled());

    timeout(WAIT, dropped_rx)
        .await
        .expect("Providerstream blieb nach Abbruch offen")
        .expect("Abbruchsignal fehlt");

    fixture.assert_no_retry();
}
