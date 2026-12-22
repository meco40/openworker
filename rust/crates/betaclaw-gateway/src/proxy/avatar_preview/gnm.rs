//! Private Windows development preview. One offline renderer owns one turn at a time.
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use std::{io, path::Path, process::Stdio, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

const MODEL: &str = ".local/creator20/10/StudioKopf";
const TOKEN: usize = 16;
const HEADER: usize = TOKEN + 4;
const BATCH: usize = 6;
const IDLE: usize = 96;
const LEAD: usize = 6;
const TAIL: usize = 8;
const MAX_PCM: usize = 24_000 * 120 * 2;
pub(super) const LIMIT: usize = HEADER + 2 + 4 + 48000 * 4 + MAX_PCM;

pub(super) fn available() -> bool {
    [
        "live",
        "splats",
        "detail",
        "turn",
        "turn_hair",
        "voice",
        "alignment",
        "expression",
        "actor_shader",
        "mouth",
        "enamel",
        "oral",
        "tongue",
        "eyelids",
        "performance",
    ]
    .iter()
    .all(|name| {
        Path::new(MODEL)
            .join(format!("{name}.safetensors"))
            .is_file()
    })
}

fn word(bytes: &[u8]) -> usize {
    u32::from_le_bytes(bytes[..4].try_into().expect("checked four-byte field")) as usize
}

// Control byte:
// - 2-byte idle: 0..8 = legacy from(0..2) + 3*target(0..2); 9..57 = 9 + from(0..6)*7 + target(0..6)
// - speech: 0..20 = legacy from(0..2) + 3*expr(0..6); 21..69 = 21 + from(0..6)*7 + expr(0..6)
// The local worker receives no chat text. Speech follows the two pose bytes.
fn start_frames(data: &[u8]) -> Option<usize> {
    if data.is_empty() {
        return Some(IDLE);
    }
    let limit = if data.len() == 2 { 58 } else { 70 };
    if data.len() < 2 || data[0] as usize >= IDLE || data[1] >= limit {
        return None;
    }
    if data.len() == 2 {
        let changed = if data[1] < 9 {
            data[1] % 3 != data[1] / 3
        } else {
            let ext = data[1] - 9;
            ext / 7 != ext % 7
        };
        return Some(IDLE + if changed { LEAD } else { 0 });
    }
    if data.len() < 8 {
        return None;
    }
    let count = word(&data[2..]);
    if count > 48000 || !count.is_multiple_of(3) {
        return None;
    }
    let end = 6 + count * 4;
    let size = data.len().checked_sub(end)?;
    if size == 0 || size > MAX_PCM || !size.is_multiple_of(2) {
        return None;
    }
    for mark in data[6..end].chunks_exact(12) {
        if word(mark).checked_add(word(&mark[4..]))? > size / 2 || word(&mark[8..]) > 21 {
            return None;
        }
    }
    Some((size / 2).div_ceil(1000) + LEAD + TAIL)
}

struct Worker {
    child: Child,
    owner: [u8; TOKEN],
    cursor: usize,
    end: usize,
}

impl Worker {
    async fn start() -> io::Result<Self> {
        if !available() {
            return Err(io::Error::other("Incomplete Studio model"));
        }
        // Reuse the CLI's read-only mounts, offline flags and CUDA kernel cache.
        let mut setup = Command::new("pwsh.exe");
        #[cfg(windows)]
        setup.creation_flags(0x08000000);
        let options = setup
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-File",
                "avatar-engine/gnm-head/studio_gpu.ps1",
                "-Preview",
            ])
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output()
            .await?;
        if !options.status.success() {
            return Err(io::Error::other("Invalid local Studio mounts"));
        }
        let args: Vec<String> = serde_json::from_slice(&options.stdout)?;
        let mut command = Command::new("docker");
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        let mut child = command
            .args(args)
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        // Drain stderr so the worker never blocks on a full pipe. It carries model
        // and CUDA diagnostics only; the worker receives no chat text.
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    tracing::info!(target: "gnm_worker", "{line}");
                }
            });
        }
        Ok(Self {
            child,
            owner: [0; TOKEN],
            cursor: 0,
            end: 0,
        })
    }

    async fn frames(&mut self, data: &[u8]) -> io::Result<Vec<u8>> {
        let input = self.child.stdin.as_mut().expect("piped input");
        let output = self.child.stdout.as_mut().expect("piped output");
        input.write_u32_le(data.len() as u32).await?;
        input.write_all(data).await?;
        let size = output.read_u32_le().await? as usize;
        if !(5..=BATCH * 1024 * 1024).contains(&size) {
            return Err(io::Error::other("Invalid GNM frame batch"));
        }
        let mut frames = vec![0; size];
        output.read_exact(&mut frames).await?;
        let count = BATCH.min(self.end - self.cursor);
        if !valid_frames(&frames, count) {
            return Err(io::Error::other("Incomplete GNM frame batch"));
        }
        self.cursor += count;
        Ok(frames)
    }
}

fn valid_frames(mut data: &[u8], count: usize) -> bool {
    for _ in 0..count {
        if data.len() < 4 {
            return false;
        }
        let size = word(data);
        if size < 4
            || size > data.len() - 4
            || !data[4..].starts_with(&[0xff, 0xd8])
            || !data[4..4 + size].ends_with(&[0xff, 0xd9])
        {
            return false;
        }
        data = &data[4 + size..];
    }
    data.is_empty()
}

static GPU: Mutex<Option<Worker>> = Mutex::const_new(None);
static QUEUE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(3);

async fn batch(data: Bytes) -> Result<Vec<u8>, StatusCode> {
    let cursor = word(&data[TOKEN..]);
    let body = &data[HEADER..];
    let mut slot = GPU.lock().await;
    if slot
        .as_mut()
        .is_some_and(|worker| !matches!(worker.child.try_wait(), Ok(None)))
    {
        *slot = None;
    }
    if cursor == 0 {
        let end = start_frames(body).ok_or(StatusCode::BAD_REQUEST)?;
        if slot.is_none() {
            *slot = Some(Worker::start().await.map_err(|error| {
                tracing::warn!(%error, "GNM worker did not start");
                StatusCode::SERVICE_UNAVAILABLE
            })?);
        }
        let worker = slot.as_mut().expect("started");
        worker.owner.copy_from_slice(&data[..TOKEN]);
        worker.cursor = 0;
        worker.end = end;
    } else if !body.is_empty()
        || slot.as_ref().is_none_or(|worker| {
            worker.owner != data[..TOKEN] || worker.cursor != cursor || cursor >= worker.end
        })
    {
        return Err(StatusCode::CONFLICT);
    }
    // A timeout must discard both pipes. Never reuse unread images for another turn.
    let mut worker = slot.take().expect("matching worker");
    let payload = if cursor == 0 && body.is_empty() {
        &[0_u8, 0][..]
    } else {
        body
    };
    let frames = worker.frames(payload).await.map_err(|error| {
        tracing::warn!(%error, "GNM worker batch failed");
        StatusCode::SERVICE_UNAVAILABLE
    })?;
    *slot = Some(worker);
    Ok(frames)
}

pub(super) async fn animate(data: Bytes) -> Result<Response, StatusCode> {
    if !(HEADER..=LIMIT).contains(&data.len()) {
        return Err(StatusCode::BAD_REQUEST);
    }
    // Drain only the current six frames on disconnect.
    let permit = QUEUE
        .try_acquire()
        .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
    let frames = tokio::spawn(async move {
        let _guard = permit;
        tokio::time::timeout(Duration::from_secs(90), batch(data)).await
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
    fn speech_has_one_audio_clock_and_bounded_marks() {
        assert_eq!(start_frames(&[]), Some(96));
        assert_eq!(start_frames(&[51, 3]), Some(102));
        assert_eq!(start_frames(&[24, 8]), Some(96));
        assert_eq!(start_frames(&[96, 0]), None);
        assert_eq!(start_frames(&[5, 58]), None);
        assert_eq!(start_frames(&[5, 9]), Some(96)); // extended 0 -> 0
        assert_eq!(start_frames(&[5, 15]), Some(102)); // extended 0 -> 6
        let mut packet = vec![0; 6 + 12 + 2002];
        packet[1] = 7;
        packet[2] = 3;
        packet[6] = 20;
        packet[10] = 200;
        packet[14] = 21;
        assert_eq!(start_frames(&packet), Some(16));
        assert_eq!(start_frames(&packet[..2018]), Some(15));
        assert_eq!(start_frames(&packet[..2019]), None);
        for (at, value) in [
            (0, 96),
            (1, 70),
            (2, 4),
            (3, 255),
            (9, 255),
            (13, 255),
            (14, 22),
        ] {
            let mut bad = packet.clone();
            bad[at] = value;
            assert_eq!(start_frames(&bad), None);
        }
        assert_eq!(start_frames(&[0; 8]), Some(15));
        assert_eq!(start_frames(&[0; 7]), None);
    }

    #[tokio::test]
    async fn invalid_cursor_cannot_start_or_replay_a_turn() {
        for n in [0, HEADER - 1, HEADER + 1] {
            assert_eq!(
                animate(vec![0; n].into()).await.unwrap_err(),
                StatusCode::BAD_REQUEST
            );
        }
        assert_eq!(
            animate(vec![1; HEADER].into()).await.unwrap_err(),
            StatusCode::CONFLICT
        );
    }

    #[test]
    fn truncated_or_excess_frames_are_rejected() {
        let frame = [4, 0, 0, 0, 255, 216, 255, 217];
        assert!(valid_frames(&frame, 1));
        assert!(!valid_frames(&frame[..7], 1));
        assert!(!valid_frames(&frame, 2));
        assert!(!valid_frames(&frame.repeat(2), 1));
    }
}
