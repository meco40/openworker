//! Conversation summaries and knowledge ingestion: the `SummaryPort`.
//!
//! Port of `src/server/channels/messages/summary.ts` (fallback text and the AI-mode switch),
//! `summaryService.ts` (the refresh is scheduled on the service) and the knowledge config.
//! The inline ingestion after a summary runs through [`Knowledge::ingest_window`], the path
//! of the recall pre-ingest. The regex heuristic of `autoMemory.ts` is not ported: the
//! knowledge extraction stores the facts of a chat.

use std::collections::HashMap;
use std::sync::{Arc, OnceLock, Weak};

use betaclaw_core::channels::messages::service::execution::ports::PortResult;
use betaclaw_core::channels::messages::service::ports::{
    BoxFuture, ConversationWindowInput, KnowledgeLayerFlags, SummaryPort,
};
use betaclaw_core::channels::messages::service::summary_service::SummaryService;
use betaclaw_core::knowledge::config::resolve_knowledge_config;
use betaclaw_core::knowledge::ingestion::types::IngestConversationWindowInput;
use betaclaw_core::knowledge::inline_ingestion_policy::is_inline_knowledge_ingestion_enabled;
use betaclaw_core::memory::service::{resolve_memory_scoped_user_id, MemoryScopeInput};
use betaclaw_core::messages_store::types::Conversation;

use super::recall::Knowledge;
use super::{failed, BuildError};

/// `summary.ts`: the fallback text keeps at most this many characters of the new chunk.
const FALLBACK_CHUNK_LIMIT: usize = 2500;
/// `summary.ts` and `summaryService.ts`: the stored summary keeps its last characters.
const SUMMARY_LIMIT: usize = 5000;

pub struct SummaryAdapter {
    ai_summary_enabled: bool,
    inline_ingestion: bool,
    layers: KnowledgeLayerFlags,
    knowledge: Knowledge,
    /// Set once the summary service exists. A weak handle, because the service owns this port.
    service: OnceLock<Weak<SummaryService>>,
}

impl SummaryAdapter {
    /// Reads the flags from the environment at start-up.
    pub fn from_env(
        env: &HashMap<String, String>,
        knowledge: Knowledge,
    ) -> Result<Self, BuildError> {
        reject_auto_session_memory(env)?;
        let config = resolve_knowledge_config(env);
        Ok(Self {
            ai_summary_enabled: is_ai_summary_enabled(env),
            inline_ingestion: is_inline_knowledge_ingestion_enabled(env),
            layers: KnowledgeLayerFlags {
                layer_enabled: config.layer_enabled,
                episode_enabled: config.episode_enabled,
                ledger_enabled: config.ledger_enabled,
            },
            knowledge,
            service: OnceLock::new(),
        })
    }

    /// Connects the summary service that owns this port. Called once, after construction.
    pub fn bind(&self, service: &Arc<SummaryService>) {
        // The first bind wins. A second bind is a start-up mistake and is ignored.
        let _ = self.service.set(Arc::downgrade(service));
    }

    fn bound_service(&self) -> Option<Arc<SummaryService>> {
        self.service.get().and_then(Weak::upgrade)
    }
}

/// `isAiSummaryEnabled` (`summary.ts:16-19`): every mode except `fallback` and `concat`.
fn is_ai_summary_enabled(env: &HashMap<String, String>) -> bool {
    let mode = env
        .get("CHAT_SUMMARY_MODE")
        .map(|value| value.to_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "ai".to_string());
    mode != "fallback" && mode != "concat"
}

/// `CHAT_AUTO_SESSION_MEMORY` switched the removed regex heuristic on. A start-up with it
/// on fails, so the setting is never ignored without notice.
fn reject_auto_session_memory(env: &HashMap<String, String>) -> Result<(), BuildError> {
    let mode = env
        .get("CHAT_AUTO_SESSION_MEMORY")
        .map(|value| value.trim().to_lowercase())
        .unwrap_or_default();
    if matches!(mode.as_str(), "" | "off" | "false" | "0" | "no") {
        return Ok(());
    }
    Err(BuildError::Unported(
        "CHAT_AUTO_SESSION_MEMORY is removed; inline knowledge ingestion (KNOWLEDGE_INLINE_INGESTION_ENABLED, on by default) replaces it",
    ))
}

fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The last `count` characters. TypeScript counts UTF-16 units, so the two differ only
/// for characters outside the basic plane.
fn last_chars(text: &str, count: usize) -> String {
    let total = text.chars().count();
    text.chars().skip(total.saturating_sub(count)).collect()
}

/// `buildFallbackSummary` (`summary.ts:3-14`).
fn fallback_summary(previous: &str, messages: &[(String, String)]) -> String {
    let chunk: String = messages
        .iter()
        .map(|(role, content)| format!("[{role}] {}", collapse_whitespace(content)))
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(FALLBACK_CHUNK_LIMIT)
        .collect();
    if chunk.is_empty() {
        return last_chars(previous, SUMMARY_LIMIT);
    }
    if previous.is_empty() {
        return chunk;
    }
    last_chars(&format!("{previous}\n{chunk}"), SUMMARY_LIMIT)
}

impl SummaryPort for SummaryAdapter {
    fn is_ai_summary_enabled(&self) -> bool {
        self.ai_summary_enabled
    }

    fn build_fallback_summary(&self, previous: &str, messages: &[(String, String)]) -> String {
        fallback_summary(previous, messages)
    }

    fn resolve_memory_user_id(&self, conversation: &Conversation) -> String {
        resolve_memory_scoped_user_id(MemoryScopeInput {
            user_id: Some(&conversation.user_id),
            channel_type: Some(&conversation.channel_type),
            external_chat_id: conversation.external_chat_id.as_deref(),
        })
    }

    fn is_inline_knowledge_ingestion_enabled(&self) -> bool {
        self.inline_ingestion
    }

    fn knowledge_layer_flags(&self) -> KnowledgeLayerFlags {
        self.layers
    }

    fn ingest_conversation_window(
        &self,
        input: ConversationWindowInput,
    ) -> BoxFuture<'_, PortResult<()>> {
        Box::pin(async move {
            self.knowledge
                .ingest_window(IngestConversationWindowInput {
                    conversation_id: input.conversation_id,
                    user_id: input.user_id,
                    persona_id: input.persona_id,
                    workspace_id: None,
                    messages: input.messages,
                    summary_text: Some(input.summary_text),
                    persona_context: None,
                })
                .await
                .map_err(failed)
        })
    }

    fn clear_in_flight(&self, conversation_id: &str) {
        if let Some(service) = self.bound_service() {
            service.clear_in_flight(conversation_id);
        }
    }

    fn schedule_summary_refresh(&self, conversation: Conversation) {
        let Some(service) = self.bound_service() else {
            return;
        };
        // summaryService.ts: the refresh is started and not awaited by its callers.
        tokio::spawn(async move {
            if let Err(error) = service
                .maybe_refresh_conversation_summary(&conversation)
                .await
            {
                tracing::warn!(%error, "conversation summary refresh failed");
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fallback_summary_collapses_whitespace_and_appends_to_the_previous_text() {
        let messages = vec![
            ("user".to_string(), "  hallo \n welt ".to_string()),
            ("agent".to_string(), "ja".to_string()),
        ];
        assert_eq!(
            fallback_summary("", &messages),
            "[user] hallo welt [agent] ja"
        );
        assert_eq!(
            fallback_summary("alt", &messages),
            "alt\n[user] hallo welt [agent] ja"
        );
        assert_eq!(fallback_summary("alt", &[]), "alt");
    }

    #[test]
    fn ai_summary_is_on_unless_the_mode_is_fallback_or_concat() {
        let mut env = HashMap::new();
        assert!(is_ai_summary_enabled(&env));
        env.insert("CHAT_SUMMARY_MODE".into(), "Concat".into());
        assert!(!is_ai_summary_enabled(&env));
    }

    #[test]
    fn the_removed_auto_session_memory_setting_fails_the_start_up() {
        let on: HashMap<String, String> = [(
            "CHAT_AUTO_SESSION_MEMORY".to_string(),
            "heuristic".to_string(),
        )]
        .into();
        assert!(matches!(
            reject_auto_session_memory(&on),
            Err(BuildError::Unported(_))
        ));
        let off: HashMap<String, String> =
            [("CHAT_AUTO_SESSION_MEMORY".to_string(), "off".to_string())].into();
        assert!(reject_auto_session_memory(&off).is_ok());
        assert!(reject_auto_session_memory(&HashMap::new()).is_ok());
    }
}
