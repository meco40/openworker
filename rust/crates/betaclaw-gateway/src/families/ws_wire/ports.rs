//! Ports for the WS methods that have no core port yet.

use betaclaw_core::channels::ws::helpers::HandlerError;
use betaclaw_core::messages_store::{InboxListInput, InboxListResult};
/// `service.listInbox(...)`: one page of the user's conversations.
pub trait InboxStore: Send + Sync {
    fn list_inbox(&self, input: InboxListInput<'_>) -> Result<InboxListResult, HandlerError>;
}

/// `consumeInboxRateLimit(transport, key)` from `channels/inbox/rateLimit.ts`.
pub trait InboxRateLimit: Send + Sync {
    /// `true` when the request is allowed.
    fn allow(&self, transport: &str, key: &str) -> bool;
}
