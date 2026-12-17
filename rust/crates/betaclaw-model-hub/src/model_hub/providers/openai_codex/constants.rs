//! Port of `src/server/model-hub/Models/openai-codex/constants.ts`.
//!
//! | Rust | TypeScript |
//! | --- | --- |
//! | [`CODEX_BASE_URL`] | `'https://chatgpt.com/backend-api'` (`constants.ts:1`) |
//! | [`CODEX_RESPONSES_PATH`] | `'/codex/responses'` (`constants.ts:2`) |
//! | [`CODEX_REQUEST_TIMEOUT_MS`] | `60_000` (`constants.ts:3`) |
//! | [`OPENAI_CODEX_AUTH_CLAIM_HINT`] | `'chatgpt_account_id'` (`constants.ts:4`) |
//! | [`DEFAULT_CODEX_INSTRUCTIONS`] | `'You are a helpful coding assistant.'` (`constants.ts:5`) |
pub use crate::model_hub::provider_catalog::CODEX_MODEL_SEED;

/// `CODEX_BASE_URL` from `constants.ts:1`.
pub const CODEX_BASE_URL: &str = "https://chatgpt.com/backend-api";
/// `CODEX_RESPONSES_PATH` from `constants.ts:2`.
pub const CODEX_RESPONSES_PATH: &str = "/codex/responses";
/// `CODEX_REQUEST_TIMEOUT_MS` from `constants.ts:3`.
pub const CODEX_REQUEST_TIMEOUT_MS: u64 = 60_000;
/// `OPENAI_CODEX_AUTH_CLAIM_HINT` from `constants.ts:4` — the JWT claim the
/// header builders require and name in their error message.
pub const OPENAI_CODEX_AUTH_CLAIM_HINT: &str = "chatgpt_account_id";
/// `DEFAULT_CODEX_INSTRUCTIONS` from `constants.ts:5`.
pub const DEFAULT_CODEX_INSTRUCTIONS: &str = "You are a helpful coding assistant.";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_excludes_retired_chatgpt_models() {
        for id in [
            "gpt-5.4",
            "gpt-5.4-mini",
            "gpt-5.5",
            "gpt-5.6-sol",
            "gpt-5.6-terra",
        ] {
            assert!(!CODEX_MODEL_SEED.contains(&id));
        }
    }

    #[test]
    fn codex_replacements_are_listed_once() {
        for id in ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"] {
            assert_eq!(
                CODEX_MODEL_SEED
                    .iter()
                    .filter(|model| **model == id)
                    .count(),
                1
            );
        }
    }
}
