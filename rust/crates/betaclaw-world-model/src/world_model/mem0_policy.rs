//! Port of `src/server/world-model/mem0Policy.ts` — the factual-write block.
//!
//! The predicate reads `getWorldModelConfig()` (`mem0Policy.ts:23`), which
//! resolves the environment on every call. The port makes the resolved
//! [`WorldModelConfig`] a parameter, so the policy is a pure function of the
//! configuration. The other predicates of the source (`isMem0PrimaryMemory`,
//! `isMem0PreferencesOnly`, `allowedMem0Types`, `isMem0TypeAllowed`) only served
//! the removed Mem0 provider.

use crate::world_model::config::WorldModelConfig;
use crate::world_model::mode::WorldModelMode;

/// `isMem0FactualWriteBlocked` (`mem0Policy.ts:22-25`).
pub fn is_mem0_factual_write_blocked(config: &WorldModelConfig) -> bool {
    config.mem0_preferences_only || config.mode == WorldModelMode::Canonical
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_default_config_allows_factual_writes() {
        assert!(!is_mem0_factual_write_blocked(&WorldModelConfig::default()));
    }

    #[test]
    fn preferences_only_blocks_factual_writes() {
        let config = WorldModelConfig {
            mem0_preferences_only: true,
            ..WorldModelConfig::default()
        };
        assert!(is_mem0_factual_write_blocked(&config));
    }

    #[test]
    fn canonical_mode_blocks_factual_writes_without_the_flag() {
        let config = WorldModelConfig {
            mode: WorldModelMode::Canonical,
            ..WorldModelConfig::default()
        };
        assert!(!config.mem0_preferences_only);
        assert!(is_mem0_factual_write_blocked(&config));
    }
}
