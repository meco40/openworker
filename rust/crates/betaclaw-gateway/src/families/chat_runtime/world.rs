//! The world model hooks of the inbound pipeline: the `WorldModelPort`.
//!
//! Port of the flag and response checks of `handleInbound.ts`, wired to the canonical
//! PostgreSQL World Model recall.

use std::sync::{Arc, Mutex, PoisonError};

use betaclaw_core::channels::messages::service::execution::ports::PortResult;
use betaclaw_core::channels::messages::service::ports::{
    BoxFuture, CorrelateInput, RecordObservationInput, WorldModelFlags, WorldModelPort,
};
use betaclaw_core::world_model::config::WorldModelConfig;
use betaclaw_core::world_model::db::{PgError, PgExecutor};
use betaclaw_core::world_model::driver::{PgPoolSettings, SqlxPgExecutor};
use betaclaw_core::world_model::repositories::observation_repository::insert_observation_with_result;
use betaclaw_core::world_model::scope::WorldModelScope;
use betaclaw_core::world_model::services::inbound_response_correlation::{
    correlate_inbound_response as correlate_inbound,
    looks_like_response as text_looks_like_response, InboundConversation, InboundCorrelationInput,
    InboundUserMessageInput,
};
use betaclaw_core::world_model::types::{ObservationInput, ObservationSourceType};

use super::failed;

/// How long one statement waits for a pooled connection (the `sqlx` default).
const POOL_ACQUIRE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// The World-Model PostgreSQL pool, built on first use and shared by the memory, the
/// recall and the inbound hooks. The pool connects per query (`connect_lazy`), so building
/// it never blocks a runtime worker; an unreachable database fails the query that needs it.
pub struct PgHandle {
    settings: PgPoolSettings,
    executor: Mutex<Option<Arc<SqlxPgExecutor>>>,
}

impl PgHandle {
    pub fn new(config: &WorldModelConfig) -> Self {
        Self {
            settings: PgPoolSettings::from_config(config),
            executor: Mutex::new(None),
        }
    }

    /// The executor of the pool. An empty or invalid `database_url` fails here with the
    /// driver's own message, which the callers pass on as the named error. Needs a Tokio
    /// runtime, because the pool spawns its idle reaper.
    pub fn executor(&self) -> Result<Arc<dyn PgExecutor>, PgError> {
        let mut slot = self.executor.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(executor) = slot.as_ref() {
            return Ok(executor.clone() as Arc<dyn PgExecutor>);
        }
        let connected = Arc::new(SqlxPgExecutor::connect_lazy(
            &self.settings,
            POOL_ACQUIRE_TIMEOUT,
        )?);
        *slot = Some(connected.clone());
        Ok(connected as Arc<dyn PgExecutor>)
    }
}

pub struct WorldModel {
    config: WorldModelConfig,
    flags: WorldModelFlags,
    pg: Arc<PgHandle>,
}

impl WorldModel {
    /// `getWorldModelConfig()` together with `isWorldModelRequired(mode)`.
    pub fn new(config: WorldModelConfig, pg: Arc<PgHandle>) -> Self {
        let flags = WorldModelFlags {
            enabled: config.enabled,
            required: config.mode.is_canonical(),
        };
        Self { config, flags, pg }
    }

    #[cfg(test)]
    pub fn from_config(config: &WorldModelConfig) -> Self {
        Self::new(config.clone(), Arc::new(PgHandle::new(config)))
    }
}

impl WorldModelPort for WorldModel {
    fn flags(&self) -> WorldModelFlags {
        self.flags
    }

    fn looks_like_response(&self, content: &str) -> bool {
        text_looks_like_response(content)
    }

    fn record_observation(
        &self,
        input: RecordObservationInput,
    ) -> BoxFuture<'_, PortResult<String>> {
        Box::pin(async move {
            let executor = self.pg.executor().map_err(failed)?;
            let scope = WorldModelScope::new(
                input.user_id.clone(),
                input.persona_id.clone(),
                Some(input.workspace_id.clone()),
            );
            let source_type = match input.source_type {
                "chat_message" => ObservationSourceType::ChatMessage,
                "email" => ObservationSourceType::Email,
                "calendar_event" => ObservationSourceType::CalendarEvent,
                "location_signal" => ObservationSourceType::LocationSignal,
                "tool_execution" => ObservationSourceType::ToolExecution,
                "outbound_message" => ObservationSourceType::OutboundMessage,
                "user_confirmation" => ObservationSourceType::UserConfirmation,
                "automation" => ObservationSourceType::Automation,
                _ => ObservationSourceType::Manual,
            };
            let payload = input.payload.as_object().cloned().unwrap_or_default();
            let obs_input = ObservationInput {
                user_id: input.user_id,
                persona_id: input.persona_id,
                workspace_id: Some(input.workspace_id),
                source_type,
                source_id: input.source_id,
                occurred_at: input.occurred_at,
                payload,
                source_authority: Some(input.source_authority.to_string()),
            };
            let inserted = insert_observation_with_result::<PgError>(
                executor.as_ref(),
                Some(&scope),
                &obs_input,
            )
            .await
            .map_err(failed)?;
            Ok(inserted.observation.id)
        })
    }

    fn correlate_inbound_response(&self, input: CorrelateInput) -> BoxFuture<'_, PortResult<()>> {
        Box::pin(async move {
            let executor = self.pg.executor().map_err(failed)?;
            let persona_id = input.conversation.persona_id.clone().unwrap_or_default();
            let scope = WorldModelScope::new(
                input.conversation.user_id.clone(),
                persona_id,
                Some(String::new()),
            );
            let corr_input = InboundCorrelationInput {
                conversation: InboundConversation {
                    id: input.conversation.id,
                    user_id: input.conversation.user_id,
                    persona_id: input.conversation.persona_id,
                    workspace_id: None,
                    channel_type: input.conversation.channel_type.as_str().to_string(),
                    external_chat_id: input.conversation.external_chat_id,
                },
                user_message: InboundUserMessageInput {
                    text: input.text,
                    received_at: input.received_at,
                    observation_id: input.observation_id,
                    source_id: Some(input.source_id),
                },
            };
            let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            correlate_inbound(
                executor.as_ref(),
                Some(&scope),
                &self.config,
                &corr_input,
                &now,
            )
            .await
            .map(|_| ())
            .map_err(failed)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use betaclaw_core::world_model::config::resolve_world_model_config;
    use std::collections::HashMap;

    #[test]
    fn flags_follow_the_configuration() {
        let config = resolve_world_model_config(&HashMap::new());
        let flags = WorldModel::from_config(&config).flags();
        assert_eq!(flags.enabled, config.enabled);
        assert_eq!(flags.required, config.mode.is_canonical());
    }
}
