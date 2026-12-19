//! Port of `src/server/world-model/config.ts`.
//!
//! # What the resolver must reproduce exactly
//!
//! * The legacy switches are read through `parseBoolean` (`config.ts:59-65`),
//!   which accepts only `1`, `true`, `yes` and `on` (case-insensitive, trimmed).
//!   Anything else — including `false` and `0` — is `false`, and only an absent or
//!   empty value falls back.
//! * `parseNumber` (`config.ts:67-76`) is `Number(value)`, a finiteness check and
//!   `Math.min(max, Math.max(min, Math.round(parsed)))`. `Number('')` is `0`, so an
//!   empty variable clamps to the minimum instead of falling back;
//!   `Number('abc')` is `NaN` and does fall back.
//! * `quietHours` is **not** rounded (`config.ts:182-189`): `22.5-6` yields
//!   `{start: 22.5, end: 6}`. The port keeps `f64` for both bounds.
//! * `enabled` follows the mode alone: the World Model runs exactly in `canonical`.
//!   The legacy activators are refused by [`removed_world_model_setting`].

use std::collections::HashMap;

use crate::js::{js_number_str, js_round};
use crate::world_model::mode::{parse_world_model_mode, WorldModelMode, REMOVED_WORLD_MODEL_MODES};

/// `DEFAULT_DATABASE_URL` from `config.ts:34`.
pub const WORLD_MODEL_DEFAULT_DATABASE_URL: &str =
    "postgresql://clawtest:clawtest@127.0.0.1:5434/clawtest";

/// `runtimeRole: 'app' | 'worker'` from `config.ts:11`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeRole {
    App,
    Worker,
}

impl RuntimeRole {
    pub fn as_str(self) -> &'static str {
        match self {
            RuntimeRole::App => "app",
            RuntimeRole::Worker => "worker",
        }
    }

    pub fn is_worker(self) -> bool {
        matches!(self, RuntimeRole::Worker)
    }
}

/// `quietHours: { start: number; end: number } | null` from `config.ts:28`.
///
/// Both bounds are `f64` because the TypeScript does not round them.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct QuietHours {
    pub start: f64,
    pub end: f64,
}

/// `WorldModelConfig` from `config.ts:9-30`.
#[derive(Debug, Clone, PartialEq)]
pub struct WorldModelConfig {
    pub enabled: bool,
    pub runtime_role: RuntimeRole,
    pub database_url: String,
    pub pool_max: i64,
    pub pool_idle_timeout_ms: i64,
    pub outbox_poll_interval_ms: i64,
    pub outbox_batch_size: i64,
    pub heartbeat_interval_ms: i64,
    pub mode: WorldModelMode,
    pub prospective_interval_ms: i64,
    pub user_active_window_ms: i64,
    pub daily_proactive_budget: i64,
    pub quiet_hours: Option<QuietHours>,
    pub canary_scopes: Vec<String>,
}

/// `WORLD_MODEL_DEFAULT_CONFIG` from `config.ts:36-57`.
impl Default for WorldModelConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            runtime_role: RuntimeRole::App,
            database_url: WORLD_MODEL_DEFAULT_DATABASE_URL.to_string(),
            pool_max: 10,
            pool_idle_timeout_ms: 30_000,
            outbox_poll_interval_ms: 10_000,
            outbox_batch_size: 100,
            heartbeat_interval_ms: 60_000,
            mode: WorldModelMode::Off,
            prospective_interval_ms: 60_000,
            user_active_window_ms: 300_000,
            daily_proactive_budget: 10,
            quiet_hours: None,
            canary_scopes: Vec::new(),
        }
    }
}

/// `parseBoolean` (`config.ts:59-65`).
///
/// `String(value || '').trim().toLowerCase()` — an absent *or* empty value falls
/// back, every other value answers `true` only for the four spellings below.
pub fn parse_boolean(value: Option<&str>, fallback: bool) -> bool {
    let normalized = value.unwrap_or("").trim().to_lowercase();
    if normalized.is_empty() {
        return fallback;
    }
    matches!(normalized.as_str(), "1" | "true" | "yes" | "on")
}

/// `parseNumber` (`config.ts:67-76`).
pub fn parse_number(value: Option<&str>, fallback: i64, min: i64, max: i64) -> i64 {
    let parsed = match value {
        Some(text) => js_number_str(text),
        None => f64::NAN,
    };
    if !parsed.is_finite() {
        return fallback;
    }
    let clamped = js_round(parsed).max(min as f64).min(max as f64);
    clamped as i64
}

/// `parseCanaryScopes` (`config.ts:78-83`).
pub fn parse_canary_scopes(value: Option<&str>) -> Vec<String> {
    value
        .unwrap_or("")
        .split(',')
        .map(|part| part.trim())
        .filter(|part| !part.is_empty())
        .map(|part| part.to_string())
        .collect()
}

/// `parseQuietHours` (`config.ts:182-189`).
///
/// The two bounds are *not* rounded and the range check accepts a fractional
/// hour, exactly like the TypeScript.
pub fn parse_quiet_hours(value: Option<&str>) -> Option<QuietHours> {
    let value = value?;
    if value.is_empty() {
        return None;
    }
    let parts: Vec<f64> = value.split('-').map(js_number_str).collect();
    if parts.len() != 2 || parts.iter().any(|part| !part.is_finite()) {
        return None;
    }
    let (start, end) = (parts[0], parts[1]);
    if !(0.0..=23.0).contains(&start) || !(0.0..=23.0).contains(&end) {
        return None;
    }
    Some(QuietHours { start, end })
}

/// `value || fallback` over environment strings (`config.ts:111-115`).
fn first_non_empty<'a>(values: &[Option<&'a str>]) -> Option<&'a str> {
    values
        .iter()
        .flatten()
        .find(|value| !value.is_empty())
        .copied()
}

/// `resolveWorldModelConfig` (`config.ts:85-180`).
pub fn resolve_world_model_config(env: &HashMap<String, String>) -> WorldModelConfig {
    let get = |key: &str| env.get(key).map(String::as_str);
    let defaults = WorldModelConfig::default();

    let mode = parse_world_model_mode(get("WORLD_MODEL_MODE"));
    let runtime_role = if get("WORLD_MODEL_RUNTIME_ROLE") == Some("worker") {
        RuntimeRole::Worker
    } else {
        RuntimeRole::App
    };
    // `roleDatabaseUrl` (`config.ts:103-106`), then the three-step `||` chain of
    // `config.ts:111-115`.
    let role_database_url = if runtime_role.is_worker() {
        get("WORLD_MODEL_WORKER_DATABASE_URL")
    } else {
        get("WORLD_MODEL_APP_DATABASE_URL")
    };

    WorldModelConfig {
        enabled: mode.is_canonical(),
        runtime_role,
        database_url: first_non_empty(&[
            role_database_url,
            get("CANONICAL_DATABASE_URL"),
            get("DATABASE_URL"),
        ])
        .unwrap_or(WORLD_MODEL_DEFAULT_DATABASE_URL)
        .to_string(),
        pool_max: parse_number(get("WORLD_MODEL_POOL_MAX"), defaults.pool_max, 1, 100),
        pool_idle_timeout_ms: parse_number(
            get("WORLD_MODEL_POOL_IDLE_TIMEOUT_MS"),
            defaults.pool_idle_timeout_ms,
            1_000,
            300_000,
        ),
        outbox_poll_interval_ms: parse_number(
            get("WORLD_MODEL_OUTBOX_POLL_INTERVAL_MS"),
            defaults.outbox_poll_interval_ms,
            1_000,
            300_000,
        ),
        outbox_batch_size: parse_number(
            get("WORLD_MODEL_OUTBOX_BATCH_SIZE"),
            defaults.outbox_batch_size,
            1,
            5_000,
        ),
        heartbeat_interval_ms: parse_number(
            get("WORLD_MODEL_HEARTBEAT_INTERVAL_MS"),
            defaults.heartbeat_interval_ms,
            5_000,
            3_600_000,
        ),
        mode,
        prospective_interval_ms: parse_number(
            get("WORLD_MODEL_PROSPECTIVE_INTERVAL_MS"),
            defaults.prospective_interval_ms,
            1_000,
            3_600_000,
        ),
        user_active_window_ms: parse_number(
            get("WORLD_MODEL_USER_ACTIVE_WINDOW_MS"),
            defaults.user_active_window_ms,
            1_000,
            3_600_000,
        ),
        daily_proactive_budget: parse_number(
            get("WORLD_MODEL_DAILY_PROACTIVE_BUDGET"),
            defaults.daily_proactive_budget,
            0,
            10_000,
        ),
        quiet_hours: parse_quiet_hours(get("WORLD_MODEL_QUIET_HOURS")),
        canary_scopes: parse_canary_scopes(get("WORLD_MODEL_CANARY_SCOPES")),
    }
}

/// Switches that selected a non-canonical World Model. They were removed; a set value
/// stops the process at startup with this message instead of changing the behaviour.
const REMOVED_SWITCHES: [&str; 3] = [
    "WORLD_MODEL_INGESTION_BRIDGE",
    "WORLD_MODEL_E2E",
    "WORLD_MODEL_MEM0_PREFERENCES_ONLY",
];

/// The message for a removed World-Model setting, or `None` when the environment uses
/// only `off` and `canonical`.
pub fn removed_world_model_setting(env: &HashMap<String, String>) -> Option<String> {
    let get = |key: &str| env.get(key).map(String::as_str);
    let mode = get("WORLD_MODEL_MODE").unwrap_or("").trim().to_lowercase();
    if REMOVED_WORLD_MODEL_MODES.contains(&mode.as_str()) {
        return Some(format!(
            "WORLD_MODEL_MODE={mode} was removed. Use WORLD_MODEL_MODE=canonical or off."
        ));
    }
    if let Some(name) = REMOVED_SWITCHES
        .into_iter()
        .find(|name| parse_boolean(get(name), false))
    {
        return Some(format!(
            "{name} was removed. Use WORLD_MODEL_MODE=canonical or off."
        ));
    }
    if parse_boolean(get("WORLD_MODEL_ENABLED"), false) && mode != "canonical" {
        return Some("WORLD_MODEL_ENABLED=true requires WORLD_MODEL_MODE=canonical.".to_string());
    }
    None
}

/// `getWorldModelConfig` (`config.ts:191-193`).
pub fn get_world_model_config() -> WorldModelConfig {
    world_model_config_from_process_env()
}

/// `getWorldModelConfig()` against `process.env`.
pub fn world_model_config_from_process_env() -> WorldModelConfig {
    let env: HashMap<String, String> = std::env::vars().collect();
    resolve_world_model_config(&env)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(key, value)| ((*key).to_string(), (*value).to_string()))
            .collect()
    }

    #[test]
    fn defaults_match_the_typescript_table() {
        let defaults = WorldModelConfig::default();
        assert!(!defaults.enabled);
        assert_eq!(defaults.runtime_role, RuntimeRole::App);
        assert_eq!(defaults.database_url, WORLD_MODEL_DEFAULT_DATABASE_URL);
        assert_eq!(defaults.pool_max, 10);
        assert_eq!(defaults.pool_idle_timeout_ms, 30_000);
        assert_eq!(defaults.outbox_poll_interval_ms, 10_000);
        assert_eq!(defaults.outbox_batch_size, 100);
        assert_eq!(defaults.heartbeat_interval_ms, 60_000);
        assert_eq!(defaults.mode, WorldModelMode::Off);
        assert_eq!(defaults.prospective_interval_ms, 60_000);
        assert_eq!(defaults.user_active_window_ms, 300_000);
        assert_eq!(defaults.daily_proactive_budget, 10);
        assert_eq!(defaults.quiet_hours, None);
        assert!(defaults.canary_scopes.is_empty());
        // An empty environment resolves to the default table.
        assert_eq!(resolve_world_model_config(&env(&[])), defaults);
    }

    #[test]
    fn parse_boolean_only_accepts_the_four_spellings() {
        assert!(parse_boolean(Some("1"), false));
        assert!(parse_boolean(Some("TRUE"), false));
        assert!(parse_boolean(Some(" yes "), false));
        assert!(parse_boolean(Some("On"), false));
        // Everything else is false, including the fallback spelling.
        assert!(!parse_boolean(Some("false"), true));
        assert!(!parse_boolean(Some("0"), true));
        assert!(!parse_boolean(Some("no"), true));
        assert!(!parse_boolean(Some("enabled"), true));
        // Absent or empty falls back.
        assert!(parse_boolean(None, true));
        assert!(parse_boolean(Some(""), true));
        assert!(parse_boolean(Some("   "), true));
    }

    #[test]
    fn parse_number_follows_number_and_math_round() {
        assert_eq!(parse_number(Some("25"), 10, 1, 100), 25);
        assert_eq!(parse_number(Some("12.5"), 10, 1, 100), 13);
        assert_eq!(parse_number(Some("12.4"), 10, 1, 100), 12);
        assert_eq!(parse_number(Some("500"), 10, 1, 100), 100, "clamped to max");
        assert_eq!(parse_number(Some("0"), 10, 1, 100), 1, "clamped to min");
        // `Number('')` is 0, which clamps instead of falling back.
        assert_eq!(parse_number(Some(""), 10, 1, 100), 1);
        // `Number('abc')` is NaN, which falls back.
        assert_eq!(parse_number(Some("abc"), 10, 1, 100), 10);
        assert_eq!(parse_number(None, 10, 1, 100), 10);
        assert_eq!(parse_number(Some("0x10"), 10, 1, 100), 16);
    }

    #[test]
    fn canary_scopes_split_trim_and_drop_empties() {
        assert_eq!(
            parse_canary_scopes(Some(" u1:p1 , ,, u2:p2 ")),
            vec!["u1:p1".to_string(), "u2:p2".to_string()]
        );
        assert!(parse_canary_scopes(Some("")).is_empty());
        assert!(parse_canary_scopes(None).is_empty());
    }

    #[test]
    fn quiet_hours_keep_fractional_bounds_and_reject_bad_input() {
        assert_eq!(
            parse_quiet_hours(Some("22-6")),
            Some(QuietHours {
                start: 22.0,
                end: 6.0
            })
        );
        // Not rounded, like `config.ts:182-189`.
        assert_eq!(
            parse_quiet_hours(Some("22.5-6")),
            Some(QuietHours {
                start: 22.5,
                end: 6.0
            })
        );
        assert_eq!(parse_quiet_hours(Some("22-6-1")), None);
        assert_eq!(parse_quiet_hours(Some("-1-5")), None, "three parts");
        assert_eq!(parse_quiet_hours(Some("abc-6")), None);
        assert_eq!(parse_quiet_hours(Some("24-6")), None);
        assert_eq!(parse_quiet_hours(Some("22-24")), None);
        assert_eq!(parse_quiet_hours(Some("")), None);
        assert_eq!(parse_quiet_hours(None), None);
    }

    #[test]
    fn only_the_canonical_mode_enables_the_world_model() {
        let canonical = resolve_world_model_config(&env(&[("WORLD_MODEL_MODE", "canonical")]));
        assert_eq!(canonical.mode, WorldModelMode::Canonical);
        assert!(canonical.enabled);
        let legacy = resolve_world_model_config(&env(&[("WORLD_MODEL_ENABLED", "true")]));
        assert!(!legacy.enabled);
    }

    #[test]
    fn removed_settings_are_refused_instead_of_ignored() {
        for pairs in [
            vec![("WORLD_MODEL_MODE", " Shadow ")],
            vec![("WORLD_MODEL_MODE", "required")],
            vec![("WORLD_MODEL_E2E", "true")],
            vec![("WORLD_MODEL_INGESTION_BRIDGE", "1")],
            vec![("WORLD_MODEL_MEM0_PREFERENCES_ONLY", "yes")],
            vec![("WORLD_MODEL_ENABLED", "true")],
            vec![("WORLD_MODEL_ENABLED", "true"), ("WORLD_MODEL_MODE", "off")],
        ] {
            assert!(
                removed_world_model_setting(&env(&pairs)).is_some(),
                "{pairs:?}"
            );
        }
        for pairs in [
            vec![],
            vec![
                ("WORLD_MODEL_MODE", "off"),
                ("WORLD_MODEL_ENABLED", "false"),
            ],
            vec![
                ("WORLD_MODEL_E2E", "false"),
                ("WORLD_MODEL_INGESTION_BRIDGE", "false"),
            ],
            vec![
                ("WORLD_MODEL_MODE", "canonical"),
                ("WORLD_MODEL_ENABLED", "true"),
            ],
        ] {
            assert_eq!(removed_world_model_setting(&env(&pairs)), None, "{pairs:?}");
        }
    }

    #[test]
    fn the_database_url_follows_the_role_and_the_fallback_chain() {
        let worker = resolve_world_model_config(&env(&[
            ("WORLD_MODEL_RUNTIME_ROLE", "worker"),
            ("WORLD_MODEL_WORKER_DATABASE_URL", "postgres://worker"),
            ("WORLD_MODEL_APP_DATABASE_URL", "postgres://app"),
        ]));
        assert_eq!(worker.runtime_role, RuntimeRole::Worker);
        assert_eq!(worker.database_url, "postgres://worker");

        let app = resolve_world_model_config(&env(&[
            ("WORLD_MODEL_APP_DATABASE_URL", "postgres://app"),
            ("CANONICAL_DATABASE_URL", "postgres://canonical"),
        ]));
        assert_eq!(app.runtime_role, RuntimeRole::App);
        assert_eq!(app.database_url, "postgres://app");

        // The role is compared with `===`, so it is not trimmed.
        let untrimmed = resolve_world_model_config(&env(&[
            ("WORLD_MODEL_RUNTIME_ROLE", " worker "),
            ("WORLD_MODEL_APP_DATABASE_URL", "postgres://app"),
        ]));
        assert_eq!(untrimmed.runtime_role, RuntimeRole::App);

        let canonical =
            resolve_world_model_config(&env(&[("CANONICAL_DATABASE_URL", "postgres://canonical")]));
        assert_eq!(canonical.database_url, "postgres://canonical");

        // An empty role URL is falsy and falls through.
        let empty_role = resolve_world_model_config(&env(&[
            ("WORLD_MODEL_APP_DATABASE_URL", ""),
            ("DATABASE_URL", "postgres://legacy"),
        ]));
        assert_eq!(empty_role.database_url, "postgres://legacy");
    }

    #[test]
    fn scoped_values_are_read_from_the_matching_keys() {
        let config = resolve_world_model_config(&env(&[
            ("WORLD_MODEL_POOL_MAX", "25"),
            ("WORLD_MODEL_DAILY_PROACTIVE_BUDGET", "3"),
            ("WORLD_MODEL_CANARY_SCOPES", "u:p,w:q"),
            ("WORLD_MODEL_QUIET_HOURS", "23-7"),
        ]));
        assert_eq!(config.pool_max, 25);
        assert_eq!(config.daily_proactive_budget, 3);
        assert_eq!(
            config.canary_scopes,
            vec!["u:p".to_string(), "w:q".to_string()]
        );
        assert_eq!(
            config.quiet_hours,
            Some(QuietHours {
                start: 23.0,
                end: 7.0
            })
        );
    }
}
