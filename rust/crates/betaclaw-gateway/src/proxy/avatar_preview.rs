//! Private development preview. Never serve the working directory or input portrait.
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, MethodRouter};

mod gnm;

pub(super) fn routes<S>(port: u16) -> MethodRouter<S> {
    get(serve).post(speak).with_state(port)
}

// Independent timelines avoid repeating a single full-body clip. Times are
// seconds relative to the preceding event, angles are in degrees.
fn motion_plan(mut seed: u32) -> serde_json::Value {
    let mut sample = |low: f32, high: f32| {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        low + (high - low) * ((seed >> 8) as f32 / 16777216.0)
    };
    let mut breaths = Vec::new();
    let mut blinks = Vec::new();
    let mut targets = Vec::new();
    for i in 0..79 {
        breaths.push(serde_json::json!({
            "inhale":sample(1.25,1.8),"exhale":sample(1.85,2.65),
            "rest":sample(0.1,0.55),"depth":sample(0.64,1.0)
        }));
        blinks.push(serde_json::json!({
            "wait":sample(2.4,6.1),"close":sample(0.075,0.105),"open":sample(0.12,0.19)
        }));
        let away = i > 0 && sample(0., 1.) < 0.19;
        targets.push(serde_json::json!({
            "hold":if away {sample(0.32,0.65)} else {sample(1.1,2.75)},
            "x": if away {sample(-5.0,5.0)} else {sample(-0.88,0.88)},
            "y": if away {sample(-3.2,-1.7)} else {sample(-0.5,0.42)},
            "yaw":sample(-2.2,2.2),"pitch":sample(-1.3,1.1),"roll":sample(-1.5,1.5)
        }));
    }
    serde_json::json!({"breaths":breaths,"blinks":blinks,"targets":targets})
}

fn allowed(headers: &HeaderMap, port: u16) -> bool {
    crate::auth_gate::request_is_loopback(headers)
        && headers
            .get(header::HOST)
            .is_some_and(|v| v == format!("betaclaw.localhost:{port}").as_str())
        && headers
            .get("sec-fetch-site")
            .is_some_and(|v| v == "same-origin")
}

fn sarah_command() -> tokio::process::Command {
    let mut command = tokio::process::Command::new("docker");
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    command
        .args(["exec", "-i", "betaclaw-sarah"])
        .kill_on_drop(true);
    command
}

async fn sarah_ready() -> bool {
    let mut probe = sarah_command();
    let check = probe.args(["test", "-S", "/tmp/sarah.sock"]).output();
    matches!(
        tokio::time::timeout(std::time::Duration::from_secs(3), check).await,
        Ok(Ok(result)) if result.status.success()
    )
}

// Local development only. Language is an allow-listed switch; text is always
// stdin data and is never part of a command line, log, or temporary file.
async fn speak(
    State(port): State<u16>,
    headers: HeaderMap,
    Path(name): Path<String>,
    body: axum::body::Body,
) -> Result<Response, StatusCode> {
    if !cfg!(windows)
        || !allowed(&headers, port)
        || headers
            .get(header::ORIGIN)
            .is_none_or(|v| v != format!("http://betaclaw.localhost:{port}").as_str())
    {
        return Err(StatusCode::NOT_FOUND);
    }
    if name == "gnm" {
        let request = axum::body::to_bytes(body, gnm::LIMIT)
            .await
            .map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;
        return gnm::animate(request).await;
    }
    let language = match name.as_str() {
        "voice-de" | "voice-sarah" => "de",
        "voice-en" => "en",
        _ => return Err(StatusCode::NOT_FOUND),
    };
    let body = axum::body::to_bytes(body, 4000 * 4)
        .await
        .map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;
    let text = std::str::from_utf8(&body).map_err(|_| StatusCode::BAD_REQUEST)?;
    if text.trim().is_empty() || text.chars().count() > 4000 || text.contains('\0') {
        return Err(StatusCode::BAD_REQUEST);
    }
    use std::process::Stdio;
    use tokio::io::AsyncWriteExt;
    static BUSY: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let _permit = tokio::time::timeout(std::time::Duration::from_secs(15), BUSY.acquire())
        .await
        .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let run = async {
        let mut command = tokio::process::Command::new("pwsh.exe");
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        let mut process = command
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-File",
                "scripts/avatar/windows-voice.ps1",
                language,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        if let Some(mut stdin) = process.stdin.take() {
            stdin.write_all(text.as_bytes()).await?;
        }
        if name != "voice-sarah" {
            return process.wait_with_output().await;
        }
        // Overlap Sarah synthesis with SAPI timing guide generation: send the
        // text prefix immediately so Sarah starts while Hedda computes marks.
        let mut worker = sarah_command()
            .args(["python", "-B", "/sarah.py", "request"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let mut worker_stdin = worker.stdin.take();
        if let Some(stdin) = worker_stdin.as_mut() {
            stdin.write_u32_le(text.len() as u32).await?;
            stdin.write_all(text.as_bytes()).await?;
            stdin.flush().await?;
        }
        let guide = process.wait_with_output().await?;
        if !guide.status.success() || guide.stdout.len() < 6 {
            drop(worker_stdin);
            let _ = worker.kill().await;
            return Ok::<_, std::io::Error>(guide);
        }
        if let Some(mut stdin) = worker_stdin {
            stdin.write_all(&guide.stdout).await?;
        }
        worker.wait_with_output().await
    };
    let timeout = if name == "voice-sarah" { 60 } else { 20 };
    let result = tokio::time::timeout(std::time::Duration::from_secs(timeout), run)
        .await
        .map_err(|_| StatusCode::GATEWAY_TIMEOUT)?
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    if !result.status.success() || result.stdout.len() < 6 || result.stdout.len() > 6_000_000 {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    Ok((
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        result.stdout,
    )
        .into_response())
}

async fn serve(
    State(port): State<u16>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> Result<Response, StatusCode> {
    if !allowed(&headers, port) {
        return Err(StatusCode::NOT_FOUND);
    }
    if name == "voice-sarah" && cfg!(windows) && sarah_ready().await {
        return Ok((
            [("x-master-voice", "sarah"), ("cache-control", "no-store")],
            "",
        )
            .into_response());
    }
    if name == "gnm" && cfg!(windows) && gnm::available() {
        return Ok((
            [("x-master-avatar", "gnm"), ("cache-control", "no-store")],
            "",
        )
            .into_response());
    }
    if name == "motion.json" {
        let seed = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .subsec_nanos();
        return Ok(axum::Json(motion_plan(seed)).into_response());
    }
    if name != "hybrid.bin" {
        return Err(StatusCode::NOT_FOUND);
    }
    use tokio::io::AsyncReadExt;
    let file = tokio::fs::File::open(".local/lam-test/result/hybrid.bin")
        .await
        .map_err(|_| StatusCode::NOT_FOUND)?;
    let body = axum::body::Body::from_stream(futures_util::stream::try_unfold(
        file,
        |mut file| async move {
            let mut chunk = Vec::with_capacity(256 * 1024);
            let size = file.read_buf(&mut chunk).await?;
            Ok::<_, std::io::Error>((size != 0).then_some((chunk, file)))
        },
    ));
    Ok((
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (
                header::HeaderName::from_static("cross-origin-resource-policy"),
                "same-origin",
            ),
        ],
        body,
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replayable_motion_stays_in_frontal_range() {
        let plan = motion_plan(28);
        assert_eq!(plan, motion_plan(28));
        assert_ne!(plan, motion_plan(29));
        for target in plan["targets"].as_array().unwrap() {
            assert!(target["yaw"].as_f64().unwrap().abs() < 2.3);
            assert!(target["hold"].as_f64().unwrap() > 0.3);
        }
        for breath in plan["breaths"].as_array().unwrap() {
            assert!(breath["inhale"].as_f64().unwrap() < breath["exhale"].as_f64().unwrap());
        }
    }
    #[test]
    fn preview_requires_local_peer_and_same_origin() {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, "betaclaw.localhost:3002".parse().unwrap());
        h.insert("sec-fetch-site", "same-origin".parse().unwrap());
        assert!(!allowed(&h, 3002));
        h.insert(
            betaclaw_core::auth::policy::CLIENT_LOOPBACK_HEADER,
            "1".parse().unwrap(),
        );
        assert!(allowed(&h, 3002));
        assert!(!allowed(&h, 3000));
        h.insert("sec-fetch-site", "cross-site".parse().unwrap());
        assert!(!allowed(&h, 3002));
    }

    #[tokio::test]
    async fn private_preview_never_serves_inputs_or_other_assets() {
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, "betaclaw.localhost:3002".parse().unwrap());
        headers.insert("sec-fetch-site", "same-origin".parse().unwrap());
        headers.insert(
            betaclaw_core::auth::policy::CLIENT_LOOPBACK_HEADER,
            "1".parse().unwrap(),
        );
        for name in [
            "../reference.png",
            "reference.png",
            "other.js",
            "../de.pcm",
            "ort.wasm",
            "Master.zip",
            "bust.rgba",
            "avatarz.js",
            "wav2arkit_cpu.onnx",
            "performance.safetensors",
        ] {
            assert_eq!(
                serve(State(3002), headers.clone(), Path(name.into()))
                    .await
                    .unwrap_err(),
                StatusCode::NOT_FOUND
            );
        }
    }
}
