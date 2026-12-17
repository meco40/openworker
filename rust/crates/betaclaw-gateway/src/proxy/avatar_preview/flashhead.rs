//! Windows dev preview only. A single worker owns the GPU and one turn at a time.
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use std::{io, path::Path, process::Stdio, time::Duration};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

const ROOT: &str = ".local/lam-test/history/2026-12-16-flashhead-01";
const CONTAINER: &str = "master-flashhead-01";
const PCM_BYTES: usize = 24 * 960 * 2;
const TOKEN: usize = 16;

pub(super) fn calibrated() -> bool {
    Path::new(ROOT).join("study2/graph4.rgb").is_file()
}

pub(super) fn smile_level(headers: &HeaderMap) -> Result<u8, StatusCode> {
    match headers.get("x-master-smile").map(|v| v.as_bytes()) {
        None | Some(b"0") => Ok(0),
        Some([digit @ b'1'..=b'9']) => Ok(*digit - b'0'),
        Some(b"10") => Ok(10),
        _ => Err(StatusCode::BAD_REQUEST),
    }
}

pub(super) fn available() -> bool {
    [
        "input.png",
        "pro-motion/flashhead_pro.py",
        "models/SoulX-FlashHead-1_3B",
    ]
    .iter()
    .all(|file| Path::new(ROOT).join(file).exists())
}

fn docker() -> Command {
    let mut command = Command::new("docker");
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    command.kill_on_drop(true);
    command
}

struct Worker {
    child: Child,
    owner: [u8; TOKEN],
}

impl Worker {
    async fn start() -> io::Result<Self> {
        let start = docker().args(["start", CONTAINER]).output().await?;
        if !start.status.success() {
            return Err(io::Error::other("FlashHead container unavailable"));
        }
        let script = tokio::fs::read_to_string("scripts/avatar/flashhead_live.py").await?;
        let child = docker()
            .args([
                "exec",
                "-i",
                "-e",
                "HF_HUB_OFFLINE=1",
                "-e",
                "FLASHHEAD_LOSSY_ACCEL=0",
                "-w",
                "/data/src",
                CONTAINER,
                "python",
                "-Bu",
                "-c",
                &script,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        Ok(Self {
            child,
            owner: [0; TOKEN],
        })
    }

    async fn frames(&mut self, data: &[u8], smile: u8) -> io::Result<Vec<u8>> {
        let input = self.child.stdin.as_mut().expect("piped input");
        let output = self.child.stdout.as_mut().expect("piped output");
        // Only the private worker pipe packs the level into the reset byte.
        input.write_u8(data[TOKEN] | (smile << 1)).await?;
        input.write_all(&data[TOKEN + 1..]).await?;
        let size = output.read_u32_le().await? as usize;
        if !(24 * 4..=8 * 1024 * 1024).contains(&size) {
            return Err(io::Error::other("invalid frame batch"));
        }
        let mut result = vec![0; size];
        output.read_exact(&mut result).await?;
        self.owner.copy_from_slice(&data[..TOKEN]);
        Ok(result)
    }
}

static GPU: Mutex<Option<Worker>> = Mutex::const_new(None);
static QUEUE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(3);

async fn batch(data: Bytes, smile: u8) -> Result<Vec<u8>, StatusCode> {
    let mut slot = GPU.lock().await;
    if slot
        .as_mut()
        .is_some_and(|current| !matches!(current.child.try_wait(), Ok(None)))
    {
        *slot = None;
    }
    if data[TOKEN] == 0
        && slot
            .as_ref()
            .is_none_or(|worker| worker.owner != data[..TOKEN])
    {
        return Err(StatusCode::CONFLICT);
    }
    if smile > 0 && !calibrated() {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    let mut worker = match slot.take() {
        Some(current) => current,
        _ => Worker::start()
            .await
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?,
    };
    let frames = worker
        .frames(&data, smile)
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    *slot = Some(worker);
    Ok(frames)
}

pub(super) async fn animate(data: Bytes, smile: u8) -> Result<Response, StatusCode> {
    if data.len() != TOKEN + 1 + PCM_BYTES || data[TOKEN] > 1 {
        return Err(StatusCode::BAD_REQUEST);
    }
    // Drain a started batch on disconnect so that its frames cannot leak into the next reply.
    let permit = QUEUE
        .try_acquire()
        .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
    let frames = tokio::spawn(async move {
        let _guard = permit;
        tokio::time::timeout(Duration::from_secs(180), batch(data, smile)).await
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    .map_err(|_| StatusCode::GATEWAY_TIMEOUT)??;
    Ok((
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::CACHE_CONTROL, "private, no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        frames,
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn smile_is_optional_and_bounded() {
        let mut headers = HeaderMap::new();
        assert_eq!(smile_level(&headers), Ok(0));
        for n in 0..=10 {
            headers.insert("x-master-smile", n.to_string().parse().unwrap());
            assert_eq!(smile_level(&headers), Ok(n));
        }
        for bad in ["-1", "11", "1.5", "255", ""] {
            headers.insert("x-master-smile", bad.parse().unwrap());
            assert_eq!(smile_level(&headers), Err(StatusCode::BAD_REQUEST));
        }
    }

    #[tokio::test]
    async fn invalid_pcm_never_starts_the_gpu() {
        assert_eq!(
            animate(vec![0; TOKEN + 1 + PCM_BYTES].into(), 9)
                .await
                .unwrap_err(),
            StatusCode::CONFLICT
        );
        for data in [vec![], vec![0; PCM_BYTES], vec![2; TOKEN + 1 + PCM_BYTES]] {
            assert_eq!(
                animate(data.into(), 0).await.unwrap_err(),
                StatusCode::BAD_REQUEST
            );
        }
    }
}
