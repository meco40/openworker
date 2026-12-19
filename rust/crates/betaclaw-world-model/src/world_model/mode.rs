//! The World-Model mode. Only two modes remain: `off` for tests and local stores, and
//! `canonical`, where PostgreSQL is the system of record and Hindsight ranks recall.
//! The rollout modes `shadow` and `required` and the legacy switches that derived a
//! mode were removed; [`removed_world_model_setting`](crate::world_model::config::removed_world_model_setting)
//! refuses them at startup instead of silently turning the World Model off.

/// `WorldModelMode`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WorldModelMode {
    Off,
    Canonical,
}

/// The mode of an empty or unknown `WORLD_MODEL_MODE`.
pub const WORLD_MODEL_DEFAULT_MODE: WorldModelMode = WorldModelMode::Off;

/// Values that selected a removed rollout mode.
pub const REMOVED_WORLD_MODEL_MODES: [&str; 2] = ["shadow", "required"];

impl WorldModelMode {
    pub fn as_str(self) -> &'static str {
        match self {
            WorldModelMode::Off => "off",
            WorldModelMode::Canonical => "canonical",
        }
    }

    pub fn is_canonical(self) -> bool {
        matches!(self, WorldModelMode::Canonical)
    }
}

/// `off`, `disabled` and `canonical`, case and surrounding blanks ignored. Every
/// other value is `off`; removed values never get here because startup refuses them.
pub fn parse_world_model_mode(value: Option<&str>) -> WorldModelMode {
    match value.map(|v| v.trim().to_lowercase()).as_deref() {
        Some("canonical") => WorldModelMode::Canonical,
        _ => WORLD_MODEL_DEFAULT_MODE,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_canonical_selects_the_world_model() {
        assert_eq!(parse_world_model_mode(None), WorldModelMode::Off);
        assert_eq!(parse_world_model_mode(Some("  ")), WorldModelMode::Off);
        assert_eq!(
            parse_world_model_mode(Some(" DISABLED ")),
            WorldModelMode::Off
        );
        assert_eq!(
            parse_world_model_mode(Some("toString")),
            WorldModelMode::Off
        );
        assert_eq!(
            parse_world_model_mode(Some(" Canonical ")),
            WorldModelMode::Canonical
        );
        assert!(WorldModelMode::Canonical.is_canonical());
        assert!(!WorldModelMode::Off.is_canonical());
    }
}
