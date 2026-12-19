//! Port of `src/server/channels/messages/sqliteMessageRepository.ts`.
//!
//! The TypeScript file is a facade over the nine query classes: it opens the
//! database, runs the migrations and forwards every method. This module keeps
//! that shape — [`MessagesStore`] owns the `Connection`, each query module is a
//! thin borrowed view over it — but Rust has no reason to keep nine long-lived
//! members, so they are constructed per call. The borrow is what a TypeScript
//! closure was doing.
//!
//! [`MessagesStore::get_conversation_context`] and
//! [`MessagesStore::upsert_conversation_context`] are the composition point for
//! the `getConversation` callback that `ContextQueries` cannot take directly; see
//! [`context`](crate::messages_store::context).
//!
//! # Which database this opens
//!
//! The constructor argument defaults to
//! `process.env.MESSAGES_DB_PATH || '.local/messages.db'`. This port resolves the
//! same two-step, but anchors the relative path at `WORKSPACE_ROOT/.local`
//! through [`db::default_db_path`] so the gateway and the scheduler agree on the
//! file when they run from different working directories.
//!
//! **`.local/messages.db` is a shared file, not a private one.** The memory,
//! knowledge, proactive and security stores each fall back to it:
//!
//! | Consumer                                      | Resolution chain                                          |
//! | --------------------------------------------- | --------------------------------------------------------- |
//! | `memory/sqliteMemoryRepository.ts:55`          | `MEMORY_DB_PATH \|\| MESSAGES_DB_PATH \|\| '.local/messages.db'` |
//! | `knowledge/sqliteKnowledgeRepository.ts:36`   | `KNOWLEDGE_DB_PATH \|\| MESSAGES_DB_PATH \|\| '.local/messages.db'` |
//! | `proactive/sqliteProactiveRepository.ts:39`    | `PROACTIVE_DB_PATH \|\| MESSAGES_DB_PATH \|\| '.local/messages.db'` |
//! | `security/status.ts:43`                        | `MESSAGES_DB_PATH \|\| '.local/messages.db'`              |
//! | `channels/credentials/credentialStore.ts:17`   | `MESSAGES_DB_PATH \|\| '.local/messages.db'`              |
//! | `agent-v2/repository/index.ts:60`              | `MESSAGES_DB_PATH \|\| '.local/messages.db'`              |
//! | `personas/personaWorkspaceMigration.ts:33`     | `MESSAGES_DB_PATH \|\| '.local/messages.db'`              |
//! | `world-model/runtime/scopeDiscovery.ts:27`     | `MESSAGES_DB_PATH \|\| resolve('.local/messages.db')`     |
//!
//! Three consequences bind this module:
//!
//! 1. It owns exactly the seven tables of its own migration and must never drop,
//!    rename or repurpose a column — the TypeScript backend and the other slices
//!    read the same file.
//! 2. It tolerates foreign tables. The migration only ever adds, the queries
//!    only ever name their own tables, and
//!    [`delete_conversation`](crate::messages_store::delete::DeleteQueries::delete_conversation)
//!    ignores failures on the S7 tables instead of requiring them.
//! 3. The `MESSAGES_DB_PATH` fallback is **not** resolved on the Rust side for
//!    those consumers yet. `MEMORY_DB_PATH`, `KNOWLEDGE_DB_PATH`,
//!    `PROACTIVE_DB_PATH` and the security/agent-v2/credential specialisations
//!    belong to S5, S7 and S12; porting them here would duplicate work that those
//!    slices own. Until they land, those stores keep running in TypeScript.

use rusqlite::Connection;

use crate::db::{default_db_path, open, OpenOptions};

use super::channel_bindings::ChannelBindingQueries;
use super::context::ContextQueries;
use super::conversations::ConversationQueries;
use super::delete::DeleteQueries;
use super::inbox::InboxQueries;
use super::messages::MessageQueries;
use super::migrations::run_migrations;
use super::projects::ProjectQueries;
use super::search::SearchQueries;
use super::types::{
    ChannelBinding, Conversation, ConversationContextState, ConversationProjectState,
    CreateConversationInput, CreateProjectInput, InboxItemRecord, InboxListInput, InboxListResult,
    MessageRepositoryError, PersonaProjectRecord, SaveMessageInput, SearchMessagesOptions,
    StoredMessage, UpsertChannelBindingInput,
};

/// SQLite-backed messages / conversations / inbox store.
pub struct MessagesStore {
    connection: Connection,
    db_path: String,
}

impl MessagesStore {
    /// `new SqliteMessageRepository(dbPath)` from `sqliteMessageRepository.ts:53`.
    pub fn open(db_path: &str) -> Result<Self, MessageRepositoryError> {
        let connection = open(OpenOptions::new(db_path))?;
        run_migrations(&connection)?;
        Ok(Self {
            connection,
            db_path: db_path.to_string(),
        })
    }

    /// Resolves `MESSAGES_DB_PATH || .local/messages.db` and opens it.
    pub fn open_default() -> Result<Self, MessageRepositoryError> {
        Self::open(&default_messages_db_path())
    }

    /// `close()` from `sqliteMessageRepository.ts:398-400`. Dropping the
    /// connection has the same effect; this exists so the lifecycle reads like the
    /// source.
    pub fn close(self) {
        drop(self.connection);
    }

    pub fn db_path(&self) -> &str {
        &self.db_path
    }

    /// Read-only access for the migration and parity checks.
    pub fn connection(&self) -> &Connection {
        &self.connection
    }

    fn conversations(&self) -> ConversationQueries<'_> {
        ConversationQueries::new(&self.connection)
    }

    fn message_queries(&self) -> MessageQueries<'_> {
        MessageQueries::new(&self.connection)
    }

    fn contexts(&self) -> ContextQueries<'_> {
        ContextQueries::new(&self.connection)
    }

    fn channel_bindings(&self) -> ChannelBindingQueries<'_> {
        ChannelBindingQueries::new(&self.connection)
    }

    fn search_queries(&self) -> SearchQueries<'_> {
        SearchQueries::new(&self.connection)
    }

    fn deletes(&self) -> DeleteQueries<'_> {
        DeleteQueries::new(&self.connection)
    }

    fn projects(&self) -> ProjectQueries<'_> {
        ProjectQueries::new(&self.connection)
    }

    fn inbox(&self) -> InboxQueries<'_> {
        InboxQueries::new(&self.connection)
    }

    // ─── Conversations ─────────────────────────────────────────────────────

    /// `createConversation` — `sqliteMessageRepository.ts:83-85`.
    pub fn create_conversation(
        &self,
        input: &CreateConversationInput<'_>,
    ) -> Result<Conversation, MessageRepositoryError> {
        self.conversations().create_conversation(input)
    }

    /// `getConversation` — `sqliteMessageRepository.ts:87-89`.
    pub fn get_conversation(
        &self,
        id: &str,
        user_id: Option<&str>,
    ) -> Result<Option<Conversation>, MessageRepositoryError> {
        self.conversations().get_conversation(id, user_id)
    }

    /// `getConversationByExternalChat` — `sqliteMessageRepository.ts:91-101`.
    pub fn get_conversation_by_external_chat(
        &self,
        channel_type: &str,
        external_chat_id: &str,
        user_id: Option<&str>,
    ) -> Result<Option<Conversation>, MessageRepositoryError> {
        self.conversations().get_conversation_by_external_chat(
            channel_type,
            external_chat_id,
            user_id,
        )
    }

    /// `getOrCreateConversation` — `sqliteMessageRepository.ts:103-115`.
    pub fn get_or_create_conversation(
        &self,
        channel_type: &str,
        external_chat_id: &str,
        title: Option<&str>,
        user_id: Option<&str>,
    ) -> Result<Conversation, MessageRepositoryError> {
        self.conversations().get_or_create_conversation(
            channel_type,
            external_chat_id,
            title,
            user_id,
        )
    }

    /// `listConversations` — `sqliteMessageRepository.ts:117-119`.
    pub fn list_conversations(
        &self,
        limit: i64,
        user_id: Option<&str>,
    ) -> Result<Vec<Conversation>, MessageRepositoryError> {
        self.conversations().list_conversations(limit, user_id)
    }

    /// `listConversationsByPersona` — `sqliteMessageRepository.ts:121-123`.
    pub fn list_conversations_by_persona(
        &self,
        persona_id: &str,
        user_id: &str,
        limit: i64,
    ) -> Result<Vec<Conversation>, MessageRepositoryError> {
        self.conversations()
            .list_conversations_by_persona(persona_id, user_id, limit)
    }

    pub fn list_master_chats(
        &self,
        persona_id: &str,
        user_id: &str,
        limit: i64,
    ) -> Result<Vec<Conversation>, MessageRepositoryError> {
        self.conversations()
            .list_master_chats(persona_id, user_id, limit)
    }

    pub fn list_scoped_master_chats(
        &self,
        persona_id: &str,
        user_id: &str,
        workspace_id: Option<&str>,
        limit: i64,
    ) -> Result<Vec<Conversation>, MessageRepositoryError> {
        self.conversations()
            .list_scoped_master_chats(persona_id, user_id, workspace_id, limit)
    }

    pub fn create_master_project_chat(
        &self,
        user_id: &str,
        persona_id: &str,
        workspace_id: &str,
        title: &str,
    ) -> Result<Option<Conversation>, MessageRepositoryError> {
        self.conversations()
            .create_master_project_chat(user_id, persona_id, workspace_id, title)
    }

    pub fn update_master_model(
        &self,
        id: &str,
        user_id: &str,
        persona_id: &str,
        workspace_id: Option<&str>,
        model_override: Option<&str>,
    ) -> Result<bool, MessageRepositoryError> {
        self.conversations().update_master_model(
            id,
            user_id,
            persona_id,
            workspace_id,
            model_override,
        )
    }

    pub fn update_conversation_title(
        &self,
        id: &str,
        title: &str,
        user_id: &str,
    ) -> Result<bool, MessageRepositoryError> {
        self.conversations()
            .update_conversation_title(id, title, user_id)
    }

    /// `getDefaultWebChatConversation` — `sqliteMessageRepository.ts:129-131`.
    pub fn get_default_webchat_conversation(
        &self,
        user_id: Option<&str>,
    ) -> Result<Conversation, MessageRepositoryError> {
        self.conversations()
            .get_default_webchat_conversation(user_id)
    }

    // ─── Messages ──────────────────────────────────────────────────────────

    /// `saveMessage` — `sqliteMessageRepository.ts:135-137`.
    pub fn save_message(
        &self,
        input: &SaveMessageInput<'_>,
    ) -> Result<StoredMessage, MessageRepositoryError> {
        self.message_queries().save_message(input)
    }

    /// `markMessagesMemoryPending` — `sqliteMessageRepository.ts:139-141`.
    pub fn mark_messages_memory_pending(
        &self,
        message_ids: &[&str],
        pending: bool,
        error_message: Option<&str>,
    ) -> Result<(), MessageRepositoryError> {
        self.message_queries()
            .mark_messages_memory_pending(message_ids, pending, error_message)
    }

    /// `getMessage` — `sqliteMessageRepository.ts:143-145`.
    pub fn get_message(
        &self,
        id: &str,
        user_id: Option<&str>,
    ) -> Result<Option<StoredMessage>, MessageRepositoryError> {
        self.message_queries().get_message(id, user_id)
    }

    /// `listMessages` — `sqliteMessageRepository.ts:147-155`.
    pub fn list_messages(
        &self,
        conversation_id: &str,
        limit: i64,
        before: Option<&str>,
        user_id: Option<&str>,
    ) -> Result<Vec<StoredMessage>, MessageRepositoryError> {
        self.message_queries()
            .list_messages(conversation_id, limit, before, user_id)
    }

    /// `listMessagesAfterSeq` — `sqliteMessageRepository.ts:157-163`.
    pub fn list_messages_after_seq(
        &self,
        conversation_id: &str,
        after_seq: i64,
        limit: i64,
        user_id: Option<&str>,
    ) -> Result<Vec<StoredMessage>, MessageRepositoryError> {
        self.message_queries()
            .list_messages_after_seq(conversation_id, after_seq, limit, user_id)
    }

    // ─── Context ───────────────────────────────────────────────────────────

    /// `getConversationContext` — `sqliteMessageRepository.ts:167-173`.
    ///
    /// An unknown or foreign conversation is `None`, exactly like the source,
    /// which returns early when `getConversation` yields nothing.
    pub fn get_conversation_context(
        &self,
        conversation_id: &str,
        user_id: Option<&str>,
    ) -> Result<Option<ConversationContextState>, MessageRepositoryError> {
        if self.get_conversation(conversation_id, user_id)?.is_none() {
            return Ok(None);
        }
        self.contexts().get_conversation_context(conversation_id)
    }

    /// `upsertConversationContext` — `sqliteMessageRepository.ts:175-188`.
    pub fn upsert_conversation_context(
        &self,
        conversation_id: &str,
        summary_text: &str,
        summary_upto_seq: i64,
        user_id: Option<&str>,
    ) -> Result<ConversationContextState, MessageRepositoryError> {
        if self.get_conversation(conversation_id, user_id)?.is_none() {
            return Err(MessageRepositoryError::ConversationNotFoundForContext);
        }
        self.contexts()
            .upsert_conversation_context(conversation_id, summary_text, summary_upto_seq)
    }

    // ─── Delete ────────────────────────────────────────────────────────────

    /// `deleteConversation` — `sqliteMessageRepository.ts:192-198`.
    pub fn delete_conversation(
        &self,
        id: &str,
        user_id: &str,
    ) -> Result<bool, MessageRepositoryError> {
        // `delete.ts:84-85` normalises the id before the ownership lookup.
        let user_id = super::types::normalize_user_id(Some(user_id));
        if self.get_conversation(id, Some(user_id.as_str()))?.is_none() {
            return Ok(false);
        }
        self.deletes().delete_conversation(id, &user_id)
    }

    /// `deleteMessage` — `sqliteMessageRepository.ts:200-206`.
    pub fn delete_message(&self, id: &str, user_id: &str) -> Result<bool, MessageRepositoryError> {
        // `delete.ts:113-114` normalises the id before the ownership lookup.
        let user_id = super::types::normalize_user_id(Some(user_id));
        let Some(message) = self.get_message(id, Some(user_id.as_str()))? else {
            return Ok(false);
        };
        self.deletes()
            .delete_message(id, &user_id, &message.conversation_id)
    }

    // ─── Model override / persona ──────────────────────────────────────────

    /// `updateModelOverride` — `sqliteMessageRepository.ts:210-212`.
    pub fn update_model_override(
        &self,
        id: &str,
        model_override: Option<&str>,
        user_id: &str,
    ) -> Result<(), MessageRepositoryError> {
        self.conversations()
            .update_model_override(id, model_override, user_id)
    }

    /// `updatePersonaId` — `sqliteMessageRepository.ts:214-216`.
    pub fn update_persona_id(
        &self,
        id: &str,
        persona_id: Option<&str>,
        user_id: &str,
    ) -> Result<(), MessageRepositoryError> {
        self.conversations()
            .update_persona_id(id, persona_id, user_id)
    }

    pub fn switch_channel_persona(
        &self,
        conversation: &Conversation,
        persona_id: Option<&str>,
    ) -> Result<(), MessageRepositoryError> {
        let tx = self.connection.unchecked_transaction()?;
        let user = &conversation.user_id;
        let channel = &conversation.channel_type;
        if conversation.persona_id.as_deref() != persona_id {
            let external = conversation
                .external_chat_id
                .as_deref()
                .filter(|s| !s.is_empty())
                .ok_or(MessageRepositoryError::Validation(
                    "Persona change requires a new chat.",
                ))?;
            if channel == "WebChat"
                || tx.execute(
                    "UPDATE conversations SET external_chat_id=NULL
                 WHERE id=?1 AND user_id=?2 AND channel_type=?3 AND external_chat_id=?4
                   AND persona_id IS ?5 AND master_workspace_id IS NULL",
                    rusqlite::params![
                        conversation.id,
                        user,
                        channel,
                        external,
                        conversation.persona_id
                    ],
                )? != 1
            {
                return Err(MessageRepositoryError::Validation(
                    "Persona change requires a new chat.",
                ));
            }
            self.create_conversation(&CreateConversationInput {
                channel_type: channel,
                external_chat_id: Some(external),
                user_id: Some(user),
                persona_id,
                title: None,
            })?;
        }
        self.update_channel_binding_persona(user, channel, persona_id)?;
        tx.commit()?;
        Ok(())
    }

    // ─── Idempotency ───────────────────────────────────────────────────────

    /// `findMessageByClientId` — `sqliteMessageRepository.ts:220-222`.
    pub fn find_message_by_client_id(
        &self,
        conversation_id: &str,
        client_message_id: &str,
    ) -> Result<Option<StoredMessage>, MessageRepositoryError> {
        self.message_queries()
            .find_message_by_client_id(conversation_id, client_message_id)
    }

    // ─── Channel bindings ──────────────────────────────────────────────────

    /// `upsertChannelBinding` — `sqliteMessageRepository.ts:226-228`.
    pub fn upsert_channel_binding(
        &self,
        input: &UpsertChannelBindingInput<'_>,
    ) -> Result<ChannelBinding, MessageRepositoryError> {
        self.channel_bindings().upsert_channel_binding(input)
    }

    /// `listChannelBindings` — `sqliteMessageRepository.ts:230-232`.
    pub fn list_channel_bindings(
        &self,
        user_id: &str,
    ) -> Result<Vec<ChannelBinding>, MessageRepositoryError> {
        self.channel_bindings().list_channel_bindings(user_id)
    }

    /// `getChannelBinding` — `sqliteMessageRepository.ts:234-238`.
    pub fn get_channel_binding(
        &self,
        user_id: &str,
        channel: &str,
    ) -> Result<Option<ChannelBinding>, MessageRepositoryError> {
        self.channel_bindings()
            .get_channel_binding(user_id, channel)
    }

    /// `updateChannelBindingPersona` — `sqliteMessageRepository.ts:240-241`.
    pub fn update_channel_binding_persona(
        &self,
        user_id: &str,
        channel: &str,
        persona_id: Option<&str>,
    ) -> Result<(), MessageRepositoryError> {
        self.channel_bindings()
            .update_channel_binding_persona(user_id, channel, persona_id)
    }

    /// `touchChannelLastSeen` — `sqliteMessageRepository.ts:242-247`.
    ///
    /// `at_iso` defaults to "now" and `status` to `connected`, matching the
    /// TypeScript default parameters.
    pub fn touch_channel_last_seen(
        &self,
        user_id: &str,
        channel: &str,
        at_iso: Option<&str>,
        status: Option<&str>,
    ) -> Result<(), MessageRepositoryError> {
        let now = super::types::now_iso();
        self.channel_bindings().touch_channel_last_seen(
            user_id,
            channel,
            at_iso.unwrap_or(&now),
            status.unwrap_or("connected"),
        )
    }

    // ─── Full-text search ──────────────────────────────────────────────────

    /// `searchMessages` — `sqliteMessageRepository.ts:253-255`.
    pub fn search_messages(
        &self,
        query: &str,
        options: &SearchMessagesOptions<'_>,
    ) -> Result<Vec<StoredMessage>, MessageRepositoryError> {
        self.search_queries().search_messages(query, options)
    }

    // ─── Inbox ─────────────────────────────────────────────────────────────

    /// `listInbox` — `sqliteMessageRepository.ts:257-259`.
    pub fn list_inbox(
        &self,
        input: &InboxListInput<'_>,
    ) -> Result<InboxListResult, MessageRepositoryError> {
        self.inbox().list_inbox(input)
    }

    /// `getInboxItem` — `sqliteMessageRepository.ts:261-263`.
    pub fn get_inbox_item(
        &self,
        conversation_id: &str,
        user_id: &str,
    ) -> Result<Option<InboxItemRecord>, MessageRepositoryError> {
        self.inbox().get_inbox_item(conversation_id, user_id)
    }

    // ─── Projects ──────────────────────────────────────────────────────────

    /// `createProject` — `sqliteMessageRepository.ts:265-273`.
    pub fn create_project(
        &self,
        input: &CreateProjectInput<'_>,
    ) -> Result<PersonaProjectRecord, MessageRepositoryError> {
        self.projects().create_project(input)
    }

    /// `listProjectsByPersona` — `sqliteMessageRepository.ts:275-277`.
    pub fn list_projects_by_persona(
        &self,
        persona_id: &str,
        user_id: &str,
    ) -> Result<Vec<PersonaProjectRecord>, MessageRepositoryError> {
        self.projects()
            .list_projects_by_persona(persona_id, user_id)
    }

    /// `getProjectByIdOrSlug` — `sqliteMessageRepository.ts:279-281`.
    pub fn get_project_by_id_or_slug(
        &self,
        persona_id: &str,
        user_id: &str,
        id_or_slug: &str,
    ) -> Result<Option<PersonaProjectRecord>, MessageRepositoryError> {
        self.projects()
            .get_project_by_id_or_slug(persona_id, user_id, id_or_slug)
    }

    /// `deleteProjectByIdOrSlug` — `sqliteMessageRepository.ts:283-285`.
    pub fn delete_project_by_id_or_slug(
        &self,
        persona_id: &str,
        user_id: &str,
        id_or_slug: &str,
    ) -> Result<Option<PersonaProjectRecord>, MessageRepositoryError> {
        self.projects()
            .delete_project_by_id_or_slug(persona_id, user_id, id_or_slug)
    }

    /// `setActiveProjectForConversation` — `sqliteMessageRepository.ts:287-293`.
    pub fn set_active_project_for_conversation(
        &self,
        conversation_id: &str,
        user_id: &str,
        project_id: Option<&str>,
    ) -> Result<(), MessageRepositoryError> {
        self.projects()
            .set_active_project_for_conversation(conversation_id, user_id, project_id)
    }

    /// `getConversationProjectState` — `sqliteMessageRepository.ts:295-297`.
    pub fn get_conversation_project_state(
        &self,
        conversation_id: &str,
        user_id: &str,
    ) -> Result<ConversationProjectState, MessageRepositoryError> {
        self.projects()
            .get_conversation_project_state(conversation_id, user_id)
    }

    /// `setConversationProjectGuardApproved` — `sqliteMessageRepository.ts:299-305`.
    pub fn set_conversation_project_guard_approved(
        &self,
        conversation_id: &str,
        user_id: &str,
        approved: bool,
    ) -> Result<(), MessageRepositoryError> {
        self.projects()
            .set_conversation_project_guard_approved(conversation_id, user_id, approved)
    }

    pub fn is_agent_room_conversation(
        &self,
        conversation_id: &str,
        user_id: Option<&str>,
    ) -> Result<bool, MessageRepositoryError> {
        let normalized_user_id = super::types::scoped_user_id(user_id);
        // Old rooms may be linked to ordinary chats. Keep them out of memory.
        self.connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM agent_room_swarms
             WHERE conversation_id = ?1 AND (?2 IS NULL OR user_id = ?2))",
                rusqlite::params![conversation_id.trim(), normalized_user_id],
                |row| row.get(0),
            )
            .map_err(Into::into)
    }
}

/// `MESSAGES_DB_PATH || '.local/messages.db'`, with the relative part anchored at
/// `WORKSPACE_ROOT` by [`db::default_db_path`].
/// `MESSAGES_DB_PATH || '.local/messages.db'`, with the relative part anchored at
/// `WORKSPACE_ROOT` by [`db::default_db_path`].
pub fn default_messages_db_path() -> String {
    std::env::var("MESSAGES_DB_PATH")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| default_db_path("messages.db"))
}

#[cfg(test)]
#[path = "repository_tests.rs"]
mod tests;
