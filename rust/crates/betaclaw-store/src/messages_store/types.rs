//! Port of `src/server/channels/messages/repository/types.ts` plus the domain
//! shapes the repositories borrow from four neighbouring TypeScript modules.
//!
//! | TypeScript                                        | Rust                       |
//! | ------------------------------------------------- | -------------------------- |
//! | `repository/types.ts`                             | this module                |
//! | `src/server/channels/messages/channelBindings.ts` | this module                |
//! | `src/server/channels/adapters/types.ts`           | [`ChannelKey`]             |
//! | `src/shared/domain/types.ts`                      | [`Conversation`], [`ChannelType`] |
//!
//! # Unchecked casts
//!
//! `toConversation`, `toMessage` and `toChannelBinding`
//! (`src/server/channels/messages/messageRowMappers.ts`) cast `channel_type`,
//! `platform`, `channel` and `status` without validating them. The port keeps
//! the raw `String` in those record fields so an unknown value is neither
//! rewritten nor rejected. The closed sets are still published as enums
//! ([`ChannelType`], [`ChannelKey`], [`ChannelBindingStatus`]) because callers
//! need a catalogue.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::LEGACY_MESSAGES_USER_ID;

/// `LEGACY_LOCAL_USER_ID` from `src/server/auth/constants.ts:1`.
///
/// **This is deliberately not `crate::auth::LEGACY_LOCAL_USER_ID`.** The Rust
/// constant in `auth/principal.rs:8` carries the value `local-user`, while the
/// TypeScript constant this store actually persists — it is interpolated into
/// the `conversations.user_id` column DEFAULT and used by `normalizeUserId` — is
/// `legacy-local-user`. Using the Rust value would write and query a user id
/// that no TypeScript row ever uses, so the inbox of a pre-multi-tenant install
/// would come back empty. The mismatch is reported in the slice hand-over.
pub const LEGACY_LOCAL_USER_ID: &str = LEGACY_MESSAGES_USER_ID;

/// `SqliteMessageRepository.normalizeUserId` from
/// `src/server/channels/messages/sqliteMessageRepository.ts:71-74`.
///
/// `userId?.trim()` is truthy-checked, so an empty or whitespace-only id falls
/// back to the legacy local user.
pub fn normalize_user_id(user_id: Option<&str>) -> String {
    user_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| LEGACY_LOCAL_USER_ID.to_string())
}

/// `userId ? this.normalizeUserId(userId) : null` as used by the read queries.
///
/// The truthy test runs on the raw value, so `""` means "no user scope" while
/// `"   "` is scoped to the legacy user. `normalize_user_id` alone would scope
/// `""` to the legacy user, which the source never does.
pub fn scoped_user_id(user_id: Option<&str>) -> Option<String> {
    user_id
        .filter(|value| !value.is_empty())
        .map(|value| normalize_user_id(Some(value)))
}

/// `new Date().toISOString()` — millisecond precision, always UTC, `Z` suffix.
pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

// ─── Enumerations ───────────────────────────────────────────────────────────

/// `CHECK(role IN ('user', 'agent', 'system'))` on the `messages` table. Unlike
/// the channel columns the database itself rejects every other value, so this
/// can be a closed enum.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MessageRole {
    User,
    Agent,
    System,
}

impl MessageRole {
    pub fn as_str(self) -> &'static str {
        match self {
            MessageRole::User => "user",
            MessageRole::Agent => "agent",
            MessageRole::System => "system",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "user" => Some(MessageRole::User),
            "agent" => Some(MessageRole::Agent),
            "system" => Some(MessageRole::System),
            _ => None,
        }
    }
}

/// `ChannelType` from `src/shared/domain/types.ts:1-10`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ChannelType {
    #[serde(rename = "WhatsApp")]
    WhatsApp,
    #[serde(rename = "Telegram")]
    Telegram,
    #[serde(rename = "Slack")]
    Slack,
    #[serde(rename = "Discord")]
    Discord,
    #[serde(rename = "WebChat")]
    WebChat,
    #[serde(rename = "iMessage")]
    IMessage,
    #[serde(rename = "AgentRoom")]
    AgentRoom,
}

impl ChannelType {
    pub fn as_str(self) -> &'static str {
        match self {
            ChannelType::WhatsApp => "WhatsApp",
            ChannelType::Telegram => "Telegram",
            ChannelType::Slack => "Slack",
            ChannelType::Discord => "Discord",
            ChannelType::WebChat => "WebChat",
            ChannelType::IMessage => "iMessage",
            ChannelType::AgentRoom => "AgentRoom",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "WhatsApp" => Some(ChannelType::WhatsApp),
            "Telegram" => Some(ChannelType::Telegram),
            "Slack" => Some(ChannelType::Slack),
            "Discord" => Some(ChannelType::Discord),
            "WebChat" => Some(ChannelType::WebChat),
            "iMessage" => Some(ChannelType::IMessage),
            "AgentRoom" => Some(ChannelType::AgentRoom),
            _ => None,
        }
    }
}

/// `ChannelKey` from `src/server/channels/adapters/types.ts:1-8`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChannelKey {
    Webchat,
    Telegram,
    Whatsapp,
    Discord,
    Imessage,
    Slack,
}

impl ChannelKey {
    pub fn as_str(self) -> &'static str {
        match self {
            ChannelKey::Webchat => "webchat",
            ChannelKey::Telegram => "telegram",
            ChannelKey::Whatsapp => "whatsapp",
            ChannelKey::Discord => "discord",
            ChannelKey::Imessage => "imessage",
            ChannelKey::Slack => "slack",
        }
    }
}

/// `ChannelBindingStatus` from `src/server/channels/messages/channelBindings.ts:3-9`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChannelBindingStatus {
    Idle,
    Pairing,
    AwaitingCode,
    Connected,
    Disconnected,
    Error,
}

impl ChannelBindingStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            ChannelBindingStatus::Idle => "idle",
            ChannelBindingStatus::Pairing => "pairing",
            ChannelBindingStatus::AwaitingCode => "awaiting_code",
            ChannelBindingStatus::Connected => "connected",
            ChannelBindingStatus::Disconnected => "disconnected",
            ChannelBindingStatus::Error => "error",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "idle" => Some(ChannelBindingStatus::Idle),
            "pairing" => Some(ChannelBindingStatus::Pairing),
            "awaiting_code" => Some(ChannelBindingStatus::AwaitingCode),
            "connected" => Some(ChannelBindingStatus::Connected),
            "disconnected" => Some(ChannelBindingStatus::Disconnected),
            "error" => Some(ChannelBindingStatus::Error),
            _ => None,
        }
    }
}

// ─── Data shapes ────────────────────────────────────────────────────────────

/// `Conversation` from `src/shared/domain/types.ts:92-104`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Conversation {
    pub id: String,
    /// Unvalidated: `toConversation` casts the column straight to `ChannelType`.
    pub channel_type: String,
    pub external_chat_id: Option<String>,
    pub user_id: String,
    /// Never populated by a query in this slice; absent in TypeScript too, so it
    /// is omitted from the JSON instead of serialised as `null`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub title: String,
    pub model_override: Option<String>,
    pub persona_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// `StoredMessage` from `repository/types.ts:8-19`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredMessage {
    pub id: String,
    pub conversation_id: String,
    pub seq: Option<i64>,
    pub role: String,
    pub content: String,
    /// Unvalidated, like `Conversation::channel_type`.
    pub platform: String,
    pub external_msg_id: Option<String>,
    pub sender_name: Option<String>,
    /// Raw JSON text; the column is nullable and never parsed by this slice
    /// except in [`mark_messages_memory_pending`](super::messages::MessageQueries::mark_messages_memory_pending).
    pub metadata: Option<String>,
    pub created_at: String,
}

/// `CreateConversationInput` from `repository/types.ts:23-29`.
#[derive(Debug, Clone, Default)]
pub struct CreateConversationInput<'a> {
    pub channel_type: &'a str,
    pub external_chat_id: Option<&'a str>,
    pub title: Option<&'a str>,
    pub user_id: Option<&'a str>,
    pub persona_id: Option<&'a str>,
}

/// `SaveMessageInput` from `repository/types.ts:31-40`.
#[derive(Debug, Clone)]
pub struct SaveMessageInput<'a> {
    pub conversation_id: &'a str,
    pub role: MessageRole,
    pub content: &'a str,
    pub platform: &'a str,
    pub external_msg_id: Option<&'a str>,
    pub sender_name: Option<&'a str>,
    pub metadata: Option<&'a Value>,
    pub client_message_id: Option<&'a str>,
}

/// `ConversationContextState` from `repository/types.ts:42-47`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationContextState {
    pub conversation_id: String,
    pub summary_text: String,
    pub summary_upto_seq: i64,
    pub updated_at: String,
}

/// `PersonaProjectRecord` from `repository/types.ts:49-59`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonaProjectRecord {
    pub id: String,
    pub user_id: String,
    pub persona_id: String,
    pub name: String,
    pub slug: String,
    pub workspace_path: String,
    pub workspace_relative_path: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// Argument of `ProjectQueries::create_project`
/// (`repository/queries/projects.ts:14-20`).
#[derive(Debug, Clone)]
pub struct CreateProjectInput<'a> {
    pub user_id: &'a str,
    pub persona_id: &'a str,
    pub name: &'a str,
    pub workspace_path: &'a str,
    pub workspace_relative_path: Option<&'a str>,
}

/// `ConversationProjectState` from `repository/types.ts:61-66`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationProjectState {
    pub conversation_id: String,
    pub active_project_id: Option<String>,
    pub guard_approved_without_project: bool,
    pub updated_at: Option<String>,
}

// ─── Channel bindings ───────────────────────────────────────────────────────

/// `ChannelBinding` from `src/server/channels/messages/channelBindings.ts:11-24`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelBinding {
    pub user_id: String,
    /// Unvalidated, like `Conversation::channel_type`.
    pub channel: String,
    /// Unvalidated, like `Conversation::channel_type`.
    pub status: String,
    pub external_peer_id: Option<String>,
    pub peer_name: Option<String>,
    pub transport: Option<String>,
    pub metadata: Option<String>,
    pub persona_id: Option<String>,
    pub last_seen_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// `UpsertChannelBindingInput` from `channelBindings.ts:26-33`.
#[derive(Debug, Clone, Default)]
pub struct UpsertChannelBindingInput<'a> {
    pub user_id: &'a str,
    pub channel: &'a str,
    pub status: &'a str,
    pub external_peer_id: Option<&'a str>,
    pub peer_name: Option<&'a str>,
    pub transport: Option<&'a str>,
    pub metadata: Option<&'a Value>,
}

// ─── Search ─────────────────────────────────────────────────────────────────

/// `SearchMessagesOptions` from `repository/types.ts:126-132`.
#[derive(Debug, Clone, Default)]
pub struct SearchMessagesOptions<'a> {
    pub user_id: Option<&'a str>,
    pub conversation_id: Option<&'a str>,
    pub persona_id: Option<&'a str>,
    pub role: Option<MessageRole>,
    pub limit: Option<i64>,
}

// ─── Inbox ──────────────────────────────────────────────────────────────────

/// `InboxCursor` from `repository/types.ts:134-137`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxCursor {
    pub updated_at: String,
    pub conversation_id: String,
}

/// `InboxLastMessage` from `repository/types.ts:139-145`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxLastMessage {
    pub id: String,
    pub role: String,
    pub content: String,
    pub created_at: String,
    pub platform: String,
}

/// `InboxItemRecord` from `repository/types.ts:147-153`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxItemRecord {
    pub conversation_id: String,
    pub channel_type: String,
    pub title: String,
    pub updated_at: String,
    pub last_message: Option<InboxLastMessage>,
}

/// `InboxListInput` from `repository/types.ts:155-161`.
#[derive(Debug, Clone, Default)]
pub struct InboxListInput<'a> {
    pub user_id: &'a str,
    pub channel: Option<&'a str>,
    pub query: Option<&'a str>,
    pub limit: Option<i64>,
    pub cursor: Option<InboxCursor>,
}

/// `InboxListResult` from `repository/types.ts:163-169`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxListResult {
    pub items: Vec<InboxItemRecord>,
    pub limit: i64,
    pub has_more: bool,
    pub next_cursor: Option<InboxCursor>,
    pub total_matched: i64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_empty_user_id_is_no_scope_but_a_blank_one_is_the_legacy_user() {
        assert_eq!(scoped_user_id(None), None);
        assert_eq!(scoped_user_id(Some("")), None);
        assert_eq!(
            scoped_user_id(Some("   ")),
            Some(LEGACY_LOCAL_USER_ID.to_string())
        );
        assert_eq!(scoped_user_id(Some(" u-1 ")), Some("u-1".to_string()));
    }

    #[test]
    fn normalize_user_id_falls_back_for_blank_input() {
        assert_eq!(normalize_user_id(None), "legacy-local-user");
        assert_eq!(normalize_user_id(Some("")), "legacy-local-user");
        assert_eq!(normalize_user_id(Some("   ")), "legacy-local-user");
        assert_eq!(normalize_user_id(Some("  u-1  ")), "u-1");
    }

    #[test]
    fn legacy_user_id_matches_the_typescript_constant() {
        // Hard-coded on purpose: this literal is the storage contract.
        assert_eq!(LEGACY_LOCAL_USER_ID, "legacy-local-user");
        assert_ne!(
            LEGACY_LOCAL_USER_ID,
            betaclaw_base::auth::LEGACY_LOCAL_USER_ID,
            "the Rust auth constant still carries the older `local-user` value"
        );
    }

    #[test]
    fn now_iso_has_millisecond_precision_and_a_z_suffix() {
        let stamp = now_iso();
        assert_eq!(stamp.len(), 24, "{stamp}");
        assert!(stamp.ends_with('Z'));
    }

    #[test]
    fn conversation_omits_the_absent_workspace_id() {
        let conversation = Conversation {
            id: "c-1".into(),
            channel_type: "WebChat".into(),
            external_chat_id: None,
            user_id: "u-1".into(),
            workspace_id: None,
            title: "WebChat".into(),
            model_override: None,
            persona_id: None,
            created_at: "t0".into(),
            updated_at: "t0".into(),
        };
        let encoded = serde_json::to_string(&conversation).expect("encode");
        assert!(!encoded.contains("workspaceId"), "{encoded}");
    }
}
/// Errors raised by the messages store.
///
/// The `Validation` variants carry the literal message of the corresponding
/// `throw new Error(...)` in the TypeScript source, so the Next.js route handler
/// that catches them keeps its current response body.
///
/// Defined here rather than in `repository.rs` because every query module in
/// this directory returns it.
#[derive(Debug, thiserror::Error)]
pub enum MessageRepositoryError {
    #[error("database error: {0}")]
    Database(#[from] rusqlite::Error),
    #[error("{0}")]
    Validation(&'static str),
    #[error("JSON error: {0}")]
    Json(String),
    /// The insert succeeded but the follow-up `SELECT` found nothing. This can
    /// only happen if another writer removed the row in between, or if a trigger
    /// suppressed the insert; both are bugs, so the port fails loudly instead of
    /// dereferencing a `null` like the TypeScript non-null assertion does.
    #[error("row vanished after insert into {context}")]
    MissingRow { context: &'static str },
    /// `throw new Error('Conversation not found for context update.')`.
    #[error("Conversation not found for context update.")]
    ConversationNotFoundForContext,
}
