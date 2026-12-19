//! Port of `src/server/world-model/mem0Policy.ts` — the factual-write block.
//!
//! The predicate reads `getWorldModelConfig()` (`mem0Policy.ts:23`), which
//! resolves the environment on every call. The port makes the resolved
//! [`WorldModelConfig`] a parameter, so the policy is a pure function of the
//! configuration. The other predicates of the source (`isMem0PrimaryMemory`,
//! `isMem0PreferencesOnly`, `allowedMem0Types`, `isMem0TypeAllowed`) only served
//! the removed Mem0 provider.

use crate::world_model::config::WorldModelConfig;

/// `isMem0FactualWriteBlocked` (`mem0Policy.ts:22-25`): in the canonical mode facts
/// belong to the World Model only.
pub fn is_factual_memory_write_blocked(config: &WorldModelConfig) -> bool {
    config.mode.is_canonical()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_default_config_allows_factual_writes() {
        assert!(!is_factual_memory_write_blocked(
            &WorldModelConfig::default()
        ));
    }

    #[test]
    fn canonical_mode_blocks_factual_writes() {
        let config = WorldModelConfig {
            mode: crate::world_model::mode::WorldModelMode::Canonical,
            ..WorldModelConfig::default()
        };
        assert!(is_factual_memory_write_blocked(&config));
    }
}
