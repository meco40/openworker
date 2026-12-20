//! Helpers shared by the migrated channel routes.
//!
//! Conversations, messages, inbox and channel state answer with the same error
//! shapes and the same inbox events as their TypeScript originals, so the
//! helpers live in one place.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Instant;

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use betaclaw_core::gateway::broadcast::broadcast_to_user;
use betaclaw_core::gateway::events::INBOX_UPDATED;
use betaclaw_core::messages_store::{now_iso, InboxItemRecord, MessageRepositoryError};
use serde_json::{json, Value};

use crate::state::AppState;

/// `{ ok: false, error }` with the given status, as the TypeScript routes return it.
pub(crate) fn error_response(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "ok": false, "error": message }))).into_response()
}

/// A repository failure. The TypeScript catch blocks answer 500 with the message.
pub(crate) fn failure(error: &MessageRepositoryError) -> Response {
    error_response(StatusCode::INTERNAL_SERVER_ERROR, &error.to_string())
}

/// `parseInt(raw, 10)` for the query values the channel routes read: optional
/// leading whitespace, optional sign, then digits. Trailing text is ignored and
/// overflow saturates, as the JavaScript original does not fail on it either.
pub(crate) fn parse_int_prefix(raw: &str) -> Option<i64> {
    let trimmed = raw.trim_start();
    let (negative, digits) = match trimmed.as_bytes().first() {
        Some(b'-') => (true, &trimmed[1..]),
        Some(b'+') => (false, &trimmed[1..]),
        _ => (false, trimmed),
    };
    let mut value: i64 = 0;
    let mut seen = false;
    for ch in digits.chars() {
        let Some(digit) = ch.to_digit(10) else {
            break;
        };
        seen = true;
        value = value.saturating_mul(10).saturating_add(i64::from(digit));
    }
    if !seen {
        return None;
    }
    Some(if negative { -value } else { value })
}

// ─── Chat-display trace and inbox observability (OP-2) ──────────────────────
//
// Port of `src/server/diagnostics/chatDisplayTrace.ts` and the counters of
// `src/server/channels/inbox/observability.ts`. The TypeScript originals write
// to the Node process (`console.info`, a `globalThis` counter object) and no
// route exposes the counters; the Rust port emits the same structured records
// through `tracing` and keeps the counters in process statics. The metrics
// snapshot endpoint of the TypeScript side (`getInboxObservabilitySnapshot`)
// stays unported and is documented as the remainder of OP-2.

/// `DEFAULT_CHAT_DISPLAY_SLOW_MS` (`chatDisplayTrace.ts:7`).
const DEFAULT_CHAT_DISPLAY_SLOW_MS: u64 = 1000;

/// `isEnabled` from `chatDisplayTrace.ts:10-15`: `1`, `true` and `yes`.
fn is_enabled(value: Option<&str>) -> bool {
    matches!(
        value.map(|text| text.trim().to_lowercase()).as_deref(),
        Some("1") | Some("true") | Some("yes")
    )
}

/// `isChatDisplayTraceEnabled` (`chatDisplayTrace.ts:23-25`).
pub(crate) fn chat_display_trace_enabled() -> bool {
    is_enabled(env_value("CHAT_DISPLAY_LOGS").as_deref())
        || is_enabled(env_value("INBOX_V2_LOGS").as_deref())
}

/// `getChatDisplaySlowThresholdMs` (`chatDisplayTrace.ts:27-29`).
pub(crate) fn get_chat_display_slow_threshold_ms() -> u64 {
    parse_threshold(
        env_value("CHAT_DISPLAY_SLOW_MS").as_deref(),
        DEFAULT_CHAT_DISPLAY_SLOW_MS,
    )
}

/// `parseThreshold` (`chatDisplayTrace.ts:17-21`).
pub(crate) fn parse_threshold(value: Option<&str>, fallback: u64) -> u64 {
    match value.and_then(parse_int_prefix) {
        Some(parsed) if parsed >= 0 => parsed as u64,
        _ => fallback,
    }
}

fn env_value(key: &str) -> Option<String> {
    std::env::var(key).ok()
}

/// `logChatDisplayTrace` (`chatDisplayTrace.ts:58-76`). The record carries the
/// `scope: 'chat.display'` marker and the caller's payload.
pub(crate) fn log_chat_display_trace(stage: &str, payload: &Value, force: bool) {
    let forced = force
        && (is_enabled(env_value("CHAT_DISPLAY_FORCE_LOGS").as_deref())
            || is_enabled(env_value("INBOX_V2_FORCE_LOGS").as_deref()));
    if !chat_display_trace_enabled() && !forced {
        return;
    }
    tracing::info!(
        scope = "chat.display",
        stage,
        payload = %payload,
        "chat display trace"
    );
}

/// `logInboxObservability` (`observability.ts:143-153`).
pub(crate) fn log_inbox_observability(stage: &str, payload: &Value) {
    if !chat_display_trace_enabled() {
        return;
    }
    tracing::info!(
        scope = "inbox.v2",
        stage,
        payload = %payload,
        "inbox observability"
    );
}

/// `InboxObservabilityState` (`observability.ts:6-17`) as process statics.
static QUERIES_HTTP: AtomicU64 = AtomicU64::new(0);
static QUERIES_WS: AtomicU64 = AtomicU64::new(0);
static EVENTS_EMITTED: AtomicU64 = AtomicU64::new(0);
static EVENTS_DROPPED: AtomicU64 = AtomicU64::new(0);
static EVENT_UPSERTS: AtomicU64 = AtomicU64::new(0);
static EVENT_DELETES: AtomicU64 = AtomicU64::new(0);
static RECONNECT_RESYNC: AtomicU64 = AtomicU64::new(0);

/// `MAX_DURATION_SAMPLES`: the latency percentiles are taken over the last 1,000 values.
const MAX_DURATION_SAMPLES: usize = 1_000;

/// The duration samples of the HTTP queries, the WS queries and the event emits.
static SAMPLES: Mutex<[VecDeque<u64>; 3]> =
    Mutex::new([VecDeque::new(), VecDeque::new(), VecDeque::new()]);
const HTTP_SAMPLES: usize = 0;
const WS_SAMPLES: usize = 1;
const EMIT_SAMPLES: usize = 2;

fn push_duration(series: usize, duration_ms: u64) {
    let mut samples = SAMPLES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let target = &mut samples[series];
    target.push_back(duration_ms);
    if target.len() > MAX_DURATION_SAMPLES {
        target.pop_front();
    }
}

/// `percentile(samples, fraction)`: the nearest-rank value, `None` without samples.
fn percentile(samples: &VecDeque<u64>, fraction: f64) -> Option<u64> {
    if samples.is_empty() {
        return None;
    }
    let mut sorted: Vec<u64> = samples.iter().copied().collect();
    sorted.sort_unstable();
    let rank = (sorted.len() as f64 * fraction).ceil() as usize;
    Some(sorted[rank.clamp(1, sorted.len()) - 1])
}

/// Where an inbox query came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InboxSource {
    Http,
    Ws,
}

/// `recordInboxQueryDuration(source, durationMs)` (`observability.ts:57-67`).
pub(crate) fn record_inbox_query_duration(source: InboxSource, duration_ms: u64) {
    match source {
        InboxSource::Http => {
            QUERIES_HTTP.fetch_add(1, Ordering::Relaxed);
            push_duration(HTTP_SAMPLES, duration_ms);
        }
        InboxSource::Ws => {
            QUERIES_WS.fetch_add(1, Ordering::Relaxed);
            push_duration(WS_SAMPLES, duration_ms);
        }
    }
}

/// `resolveBoolean` (`contract.ts:156-163`), for the `resync` flag of both transports.
pub(crate) fn resolve_boolean(value: Option<&str>) -> bool {
    value.is_some_and(|text| matches!(text.trim().to_lowercase().as_str(), "1" | "true" | "yes"))
}

/// `recordInboxReconnectResync` (`observability.ts:86-89`).
pub(crate) fn record_inbox_reconnect_resync() {
    RECONNECT_RESYNC.fetch_add(1, Ordering::Relaxed);
}

/// `recordInboxEventEmission` (`observability.ts:69-74`).
pub(crate) fn record_inbox_event_emission(action: &str) {
    EVENTS_EMITTED.fetch_add(1, Ordering::Relaxed);
    if action == "upsert" {
        EVENT_UPSERTS.fetch_add(1, Ordering::Relaxed);
    }
    if action == "delete" {
        EVENT_DELETES.fetch_add(1, Ordering::Relaxed);
    }
}

/// `recordInboxEventDropped` (`observability.ts:81-84`).
pub(crate) fn record_inbox_event_dropped() {
    EVENTS_DROPPED.fetch_add(1, Ordering::Relaxed);
}

/// The figures of `getInboxObservabilitySnapshot` (`observability.ts:91-137`). The ops
/// family reads them for `GET /api/control-plane/metrics`.
pub(crate) struct InboxObservabilityCounters {
    pub queries_http: u64,
    pub queries_ws: u64,
    /// p95 and p99 of the HTTP queries, the WS queries and the event emits, in ms.
    pub http_latency: [Option<u64>; 2],
    pub ws_latency: [Option<u64>; 2],
    pub emit_latency: [Option<u64>; 2],
    pub events_emitted: u64,
    pub events_dropped: u64,
    pub event_upserts: u64,
    pub event_deletes: u64,
    pub reconnect_resync_count: u64,
}

pub(crate) fn inbox_observability_counters() -> InboxObservabilityCounters {
    let samples = SAMPLES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let tail = |series: usize| {
        [
            percentile(&samples[series], 0.95),
            percentile(&samples[series], 0.99),
        ]
    };
    InboxObservabilityCounters {
        queries_http: QUERIES_HTTP.load(Ordering::Relaxed),
        queries_ws: QUERIES_WS.load(Ordering::Relaxed),
        http_latency: tail(HTTP_SAMPLES),
        ws_latency: tail(WS_SAMPLES),
        emit_latency: tail(EMIT_SAMPLES),
        events_emitted: EVENTS_EMITTED.load(Ordering::Relaxed),
        events_dropped: EVENTS_DROPPED.load(Ordering::Relaxed),
        event_upserts: EVENT_UPSERTS.load(Ordering::Relaxed),
        event_deletes: EVENT_DELETES.load(Ordering::Relaxed),
        reconnect_resync_count: RECONNECT_RESYNC.load(Ordering::Relaxed),
    }
}

/// Port of `emitInboxUpdated` (`src/server/channels/inbox/events.ts:45-77`).
/// Sends `inbox.updated` to every connection of the user, unless the events flag
/// is off. The send time feeds `liveInsertLatencyMs` (`recordInboxEventLatency`).
pub(crate) fn emit_inbox_updated(
    state: &AppState,
    user_id: &str,
    action: &str,
    conversation_id: &str,
    item: Option<InboxItemRecord>,
) {
    if !state.config.inbox_events_enabled {
        record_inbox_event_dropped();
        log_inbox_observability(
            "event.dropped",
            &json!({
                "action": action,
                "conversationId": conversation_id,
                "reason": "events_disabled",
            }),
        );
        return;
    }
    record_inbox_event_emission(action);
    log_inbox_observability(
        "event.emit",
        &json!({ "action": action, "conversationId": conversation_id }),
    );
    let started = Instant::now();
    let payload: Value = json!({
        "version": "v2",
        "action": action,
        "conversationId": conversation_id,
        "item": item,
        "serverTs": now_iso(),
    });
    broadcast_to_user(&state.registry, user_id, INBOX_UPDATED, Some(payload));
    push_duration(EMIT_SAMPLES, started.elapsed().as_millis() as u64);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentile_takes_the_nearest_rank() {
        let samples: VecDeque<u64> = (1..=100).collect();
        assert_eq!(percentile(&samples, 0.95), Some(95));
        assert_eq!(percentile(&samples, 0.99), Some(99));
        assert_eq!(percentile(&VecDeque::from([7]), 0.95), Some(7));
        assert_eq!(percentile(&VecDeque::new(), 0.95), None);
    }

    #[test]
    fn resolve_boolean_follows_the_contract() {
        assert!(resolve_boolean(Some("1")));
        assert!(resolve_boolean(Some(" TRUE ")));
        assert!(resolve_boolean(Some("yes")));
        assert!(!resolve_boolean(Some("0")));
        assert!(!resolve_boolean(Some("no")));
        assert!(!resolve_boolean(None));
    }

    #[test]
    fn parse_int_prefix_follows_parse_int() {
        assert_eq!(parse_int_prefix("42"), Some(42));
        assert_eq!(parse_int_prefix("  7abc"), Some(7));
        assert_eq!(parse_int_prefix("-3"), Some(-3));
        assert_eq!(parse_int_prefix("+5"), Some(5));
        assert_eq!(parse_int_prefix("abc"), None);
        assert_eq!(parse_int_prefix(""), None);
        assert_eq!(parse_int_prefix("99999999999999999999"), Some(i64::MAX));
    }

    #[test]
    fn parse_threshold_follows_chat_display_trace() {
        assert_eq!(parse_threshold(None, 1000), 1000);
        assert_eq!(parse_threshold(Some(""), 1000), 1000);
        assert_eq!(parse_threshold(Some("abc"), 500), 500);
        assert_eq!(parse_threshold(Some("-5"), 500), 500);
        assert_eq!(parse_threshold(Some("250"), 1000), 250);
        assert_eq!(parse_threshold(Some("12abc"), 1000), 12);
    }

    #[test]
    fn is_enabled_accepts_the_documented_spellings() {
        assert!(is_enabled(Some("1")));
        assert!(is_enabled(Some("TRUE")));
        assert!(is_enabled(Some(" yes ")));
        assert!(!is_enabled(Some("0")));
        assert!(!is_enabled(Some("no")));
        assert!(!is_enabled(None));
    }
}
