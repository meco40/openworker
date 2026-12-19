//! Port of `src/server/channels/messages/service/recall/index.ts` (`RecallService`).
//!
//! `build_recall_context` runs the knowledge and memory recalls in parallel. Chat
//! recall is synchronous. Both recalls catch their own errors. This service serves
//! the `off` mode with its local stores; the canonical mode recalls through
//! Hindsight in the gateway and never reaches it.
//!
//! Deviations:
//! - The optional `searchMessagesOverride` argument of `recallFromChat` is not
//!   ported. Nothing in the TypeScript tree passes it.
//! - The configuration comes from [`RecallSettings`], filled in by the caller,
//!   and not from process env inside this module.
//! - The trace log keeps the stage names and the slow and failure escalation.
//!   The full `chatRecallTrace` payload belongs to the diagnostics slice.

use std::time::Instant;

use futures_util::future::join;

use crate::memory::service::{RecallMode, RecallRequest};
use crate::messages_store::{ChannelType, Conversation, StoredMessage};

use super::evidence::{build_strict_evidence_reply, EvidenceReply};
use super::fusion::{fuse_recall_sources, RecallSourcesInput};
use super::ports::{RecallChatSearch, RecallKnowledge, RecallMemory};
use super::search::{recall_from_knowledge, KnowledgeRecallOptions};
use super::service_types::RecallSettings;
use super::utils::memory_user_ids;
use crate::channels::messages::service::types::{
    is_explicit_recall_command, normalize_memory_context, should_recall_memory_for_input,
    MEMORY_RECALL_LIMIT,
};

/// Gate for "may memory be recalled in this conversation". The default is
/// `channelType !== AGENT_ROOM`.
type MemoryGate = Box<dyn Fn(&Conversation) -> bool + Send + Sync>;

/// `RecallService`. `chat` is `None` where the TypeScript constructor leaves
/// `searchMessages` undefined. The recall then returns no chat hits.
pub struct RecallService<K, M, C> {
    knowledge: K,
    memory: M,
    chat: Option<C>,
    settings: RecallSettings,
    memory_gate: Option<MemoryGate>,
}

impl<K, M, C> RecallService<K, M, C>
where
    K: RecallKnowledge,
    M: RecallMemory,
    C: RecallChatSearch,
{
    pub fn new(knowledge: K, memory: M, chat: Option<C>, settings: RecallSettings) -> Self {
        Self {
            knowledge,
            memory,
            chat,
            settings,
            memory_gate: None,
        }
    }

    /// Replaces the default gate, as the `isMemoryEnabledForConversation`
    /// constructor argument does.
    pub fn with_memory_gate(
        mut self,
        gate: impl Fn(&Conversation) -> bool + Send + Sync + 'static,
    ) -> Self {
        self.memory_gate = Some(Box::new(gate));
        self
    }

    fn is_memory_enabled(&self, conversation: &Conversation) -> bool {
        match &self.memory_gate {
            Some(gate) => gate(conversation),
            None => conversation.channel_type != ChannelType::AgentRoom.as_str(),
        }
    }

    /// `buildRecallContext`: the fused context for one user turn, or `None`.
    pub async fn build_recall_context(
        &self,
        conversation: &Conversation,
        user_input: &str,
    ) -> Option<String> {
        if !self.is_memory_enabled(conversation) {
            return None;
        }
        let persona_id = conversation.persona_id.as_deref()?;
        if !should_recall_memory_for_input(user_input) {
            return None;
        }

        let settings = self.settings;
        let user_ids = memory_user_ids(conversation);
        let explicit = is_explicit_recall_command(user_input);
        let knowledge_active =
            settings.knowledge_layer_enabled && settings.knowledge_retrieval_enabled;
        let knowledge = knowledge_active.then_some(&self.knowledge);

        let memory_mode = if explicit {
            RecallMode::Lexical
        } else {
            RecallMode::Semantic
        };
        let knowledge_options = KnowledgeRecallOptions {
            skip_pre_ingest: explicit,
            include_semantic: !explicit,
            pre_ingest_on_recall: settings.knowledge_pre_ingest_on_recall,
        };

        let started = Instant::now();
        let (knowledge_context, memory_context) = join(
            recall_from_knowledge(
                knowledge,
                &user_ids,
                &conversation.id,
                persona_id,
                user_input,
                knowledge_options,
            ),
            self.recall_from_memory(conversation, persona_id, &user_ids, user_input, memory_mode),
        )
        .await;
        let chat_hits = self.recall_from_chat(conversation, user_input);

        let fused = fuse_recall_sources(&RecallSourcesInput {
            knowledge: knowledge_context.as_deref(),
            memory: memory_context.as_deref(),
            chat_hits: &chat_hits,
            computed_answer: None,
        });

        let duration_ms = started.elapsed().as_millis() as i64;
        let slow = duration_ms >= settings.slow_threshold_ms;
        if slow {
            tracing::warn!(
                duration_ms,
                chat_hits = chat_hits.len(),
                fused = fused.is_some(),
                "chat recall context completed"
            );
        } else {
            tracing::debug!(
                duration_ms,
                chat_hits = chat_hits.len(),
                fused = fused.is_some(),
                "chat recall context completed"
            );
        }
        fused
    }

    /// `buildStrictEvidenceReply`. The chat search runs first, as in TypeScript,
    /// even when strict recall is off.
    pub async fn build_strict_evidence_reply(
        &self,
        conversation: &Conversation,
        user_input: &str,
    ) -> Option<EvidenceReply> {
        let memory_enabled = self.is_memory_enabled(conversation);
        let chat_hits = self.recall_from_chat(conversation, user_input);
        build_strict_evidence_reply(
            &self.memory,
            conversation,
            user_input,
            memory_enabled,
            &chat_hits,
            self.settings.strict_evidence_enabled,
        )
        .await
    }

    /// `recallFromChat`.
    pub fn recall_from_chat(
        &self,
        conversation: &Conversation,
        user_input: &str,
    ) -> Vec<StoredMessage> {
        super::search::recall_from_chat(self.chat.as_ref(), conversation, user_input)
    }

    /// `recallFromMemory`. Errors are logged and the next user id is tried. The
    /// empty-scope cache and the feedback state of the source served only the
    /// removed Mem0 provider.
    async fn recall_from_memory(
        &self,
        conversation: &Conversation,
        persona_id: &str,
        user_ids: &[String],
        user_input: &str,
        mode: RecallMode,
    ) -> Option<String> {
        for user_id in user_ids {
            let started = Instant::now();
            let request = RecallRequest {
                mode,
                memory_types: None,
                workspace_id: conversation.workspace_id.clone(),
            };
            let recalled = match self
                .memory
                .recall_detailed(
                    persona_id,
                    user_input,
                    MEMORY_RECALL_LIMIT,
                    user_id,
                    &request,
                )
                .await
            {
                Ok(recalled) => recalled,
                Err(error) => {
                    tracing::error!(
                        error = %crate::safe_error_message(&error),
                        "Memory recall failed"
                    );
                    continue;
                }
            };

            let normalized = normalize_memory_context(&recalled.context);
            tracing::debug!(
                duration_ms = started.elapsed().as_millis() as i64,
                matches = recalled.matches.len(),
                context_length = normalized.as_ref().map_or(0, String::len),
                "memory scope completed"
            );
            if let Some(normalized) = normalized {
                return Some(normalized);
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::channels::messages::service::recall::testing::{
        conversation, memory_result, no_memory, settings, stored, FakeChat, FakeKnowledge,
        FakeMemory,
    };

    type TestService = RecallService<FakeKnowledge, FakeMemory, FakeChat>;

    fn service(
        knowledge: FakeKnowledge,
        memory: FakeMemory,
        chat: FakeChat,
        settings: RecallSettings,
    ) -> TestService {
        RecallService::new(knowledge, memory, Some(chat), settings)
    }

    fn default_service(memory: FakeMemory, chat: FakeChat) -> TestService {
        service(FakeKnowledge::with_context(""), memory, chat, settings())
    }

    #[tokio::test]
    async fn agent_room_has_no_recall() {
        let svc = default_service(
            FakeMemory::answering(Ok(no_memory())),
            FakeChat::returning(vec![]),
        );
        let room = conversation("AgentRoom", Some("p1"));
        assert_eq!(
            svc.build_recall_context(&room, "Was haben wir gestern besprochen?")
                .await,
            None
        );
    }

    #[tokio::test]
    async fn memory_and_chat_are_fused() {
        let svc = service(
            FakeKnowledge::with_context(""),
            FakeMemory::answering(Ok(memory_result("Mag kein Obst", vec![]))),
            FakeChat::returning(vec![stored(
                "m1",
                "user",
                "Ich wollte Yoga machen",
                "2026-10-05T09:00:00.000Z",
            )]),
            settings(),
        );
        let conv = conversation("WebChat", Some("p1"));
        let fused = svc
            .build_recall_context(&conv, "Was haben wir gestern besprochen?")
            .await
            .expect("fused context");
        assert!(fused.contains("[Memory]\nMag kein Obst"), "{fused}");
        assert!(fused.contains("[Chat History]"), "{fused}");
        assert_eq!(
            svc.chat
                .as_ref()
                .unwrap()
                .queries
                .lock()
                .unwrap()
                .as_slice(),
            ["Was haben wir gestern besprochen?"]
        );
        let requests = svc.memory.requests.lock().unwrap().clone();
        assert_eq!(requests[0].mode, RecallMode::Semantic);
        assert_eq!(requests[0].memory_types, None);
    }

    #[tokio::test]
    async fn strict_reply_uses_the_chat_hits_and_the_flag() {
        let mut strict = settings();
        strict.strict_evidence_enabled = true;
        let svc = service(
            FakeKnowledge::with_context(""),
            FakeMemory::answering(Ok(no_memory())),
            FakeChat::returning(vec![stored(
                "m1",
                "user",
                "Ich wollte heute Yoga machen",
                "2026-10-05T09:00:00.000Z",
            )]),
            strict,
        );
        let conv = conversation("WebChat", Some("p1"));
        let reply = svc
            .build_strict_evidence_reply(&conv, "Was wollte ich heute machen?")
            .await
            .expect("strict reply");
        assert!(reply.content.contains("Yoga"), "{}", reply.content);
        assert_eq!(reply.metadata["strictRecall"], true);
    }
}
