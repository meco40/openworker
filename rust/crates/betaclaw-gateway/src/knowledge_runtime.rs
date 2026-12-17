//! Process composition for the S7 Knowledge ingestion loop.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use crate::model_hub_transport::ReqwestTransport;
use crate::state::SharedState;
use betaclaw_core::knowledge::config::{resolve_knowledge_config, KnowledgeConfig};
use betaclaw_core::knowledge::extractor::{
    ExtractionModel, ExtractionModelError, KnowledgeExtractor,
};
use betaclaw_core::knowledge::ingestion::service::{
    KnowledgeIngestionDeps, KnowledgeIngestionService,
};
use betaclaw_core::knowledge::ingestion::types::{
    ExistingFactNode, FactStoreInput, MemoryFactError, MemoryFactService, MessageMemoryMarker,
};
use betaclaw_core::knowledge::ingestion::world_model_adapter::PgWorldModelPort;
use betaclaw_core::knowledge::ingestion::world_model_port::{
    ObservationRecord, ProjectWindowRequest, ProjectWindowResult, ProjectionPendingInput,
    WorldModelCheckpointInput, WorldModelConfigView, WorldModelPort, WorldModelPortError,
    WorldModelProjection, WorldModelScope,
};
use betaclaw_core::knowledge::ingestion_cursor::{
    IngestionMessageSource, KnowledgeIngestionCursor, KnowledgeIngestionCursorOptions,
};
use betaclaw_core::knowledge::runtime::{
    run_cleanup_pass, run_reconciliation_pass, MemorySnapshot, SnapshotEntry,
    MAINTENANCE_EVERY_NTH_TICK,
};
use betaclaw_core::knowledge::runtime_loop::{
    KnowledgeRuntimeLoop, KnowledgeRuntimeLoopOptions, LoopTask,
};
use betaclaw_core::knowledge::sqlite_knowledge_repository::{
    default_knowledge_db_path, SqliteKnowledgeRepository,
};
use betaclaw_core::memory::lifecycle::MemoryLifecycleBus;
use betaclaw_core::memory::mem0::{create_mem0_client_from_env, Mem0HttpClient};
use betaclaw_core::memory::runtime::{configured_provider, ConfiguredProvider};
use betaclaw_core::memory::service::{
    Mem0PolicyConfig, MemoryPageRequest, MemoryService, MemoryServiceDependencies,
    MemoryStoreInput, MemoryUpdateInput,
};
use betaclaw_core::memory::sqlite::client::SqliteMemoryClient;
use betaclaw_core::memory::types::{Mem0Client, MemoryType};
use betaclaw_core::messages_store::{
    Conversation, MessageRepositoryError, MessagesStore, StoredMessage,
};
use betaclaw_core::model_hub::env::EnvOverrides;
use betaclaw_core::model_hub::http::{
    BoxFuture, HttpError, HttpRequest, HttpResponse, HttpTransport,
};
use betaclaw_core::model_hub::openai_compatible::NOOP_ATTACHMENT_STORE;
use betaclaw_core::model_hub::runtime::{get_model_hub_encryption_key, get_model_hub_service};
use betaclaw_core::model_hub::service::gateway::NoopObserver;
use betaclaw_core::model_hub::service::refresh::NoCodexRefresh;
use betaclaw_core::model_hub::service::ServiceDependencies;
use betaclaw_core::model_hub::sqlite::SqliteModelHubRepository;
use betaclaw_core::model_hub::types::{
    GatewayAuditContext, GatewayAuditKind, GatewayMessage, GatewayRequest,
};
use betaclaw_core::personas::repository::PersonaRepository;
use betaclaw_core::personas::PersonaWorkspace;
use betaclaw_core::world_model::config::{resolve_world_model_config, WorldModelConfig};
use betaclaw_core::world_model::db::PgExecutor;
use betaclaw_core::world_model::mem0_policy::is_mem0_factual_write_blocked;
use tracing::warn;

const MODEL_HUB_DB_FALLBACK: &str = "model-hub.db";
const EXTRACTION_TIMEOUT_MS: u64 = 120_000;
type KnowledgeTaskFuture =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send>>;
type KnowledgeTask = fn(SharedState) -> KnowledgeTaskFuture;

/// Builds the process-owned loop using the TypeScript runtime's enable gate and interval.
pub fn build_knowledge_runtime_loop(state: SharedState) -> KnowledgeRuntimeLoop {
    let config = resolve_knowledge_config(&process_env());
    KnowledgeRuntimeLoop::new(KnowledgeRuntimeLoopOptions {
        enabled: knowledge_loop_enabled(&config),
        interval: Duration::from_millis(config.ingest_interval_ms.max(1) as u64),
        run_ingestion: task(state.clone(), run_ingestion_once),
        run_cleanup: Some(task(state.clone(), run_cleanup_once)),
        run_reconciliation: Some(task(state, run_reconciliation_once)),
        run_summarization: None,
        maintenance_every_nth_tick: MAINTENANCE_EVERY_NTH_TICK,
    })
}

fn knowledge_loop_enabled(config: &KnowledgeConfig) -> bool {
    config.layer_enabled && (config.episode_enabled || config.ledger_enabled)
}

fn task(state: SharedState, run: KnowledgeTask) -> LoopTask {
    Arc::new(move || run(Arc::clone(&state)))
}

fn run_ingestion_once(state: SharedState) -> KnowledgeTaskFuture {
    Box::pin(async move {
        let env = process_env();
        let config = resolve_knowledge_config(&env);
        if !knowledge_loop_enabled(&config) {
            return Ok(());
        }

        let pass = IngestionPass::open(&state.config.messages_db_path, &config)?;
        let result = pass.run_once(&state, &env).await?;
        for error in result.errors {
            warn!(
                conversation_id = %error.conversation_id,
                persona_id = %error.persona_id,
                reason = %error.reason,
                "[knowledge] ingestion window failed"
            );
        }
        Ok(())
    })
}

/// The stores of one ingestion pass. The cursor borrows the message store and the
/// checkpoint store, so the pass owns them and builds its cursor and service from
/// them. The scheduler loop and the `knowledge-ingest` subcommand both use it.
pub struct IngestionPass {
    messages_db_path: String,
    message_source: SyncMessagesStore,
    cursor_repository: SqliteKnowledgeRepository,
    min_messages_per_batch: f64,
}

/// The service of one pass, borrowing the stores of its [`IngestionPass`].
type PassService<'a> = KnowledgeIngestionService<
    KnowledgeIngestionCursor<'a, SyncMessagesStore, SqliteKnowledgeRepository>,
    KnowledgeExtractor<KnowledgeModelHubExtractor>,
    SqliteKnowledgeRepository,
    GatewayWorldModelPort,
    KnowledgeMemoryAdapter,
    SyncMessagesStore,
>;

impl IngestionPass {
    /// Opens the message store and the checkpoint store of the pass.
    pub fn open(messages_db_path: &str, config: &KnowledgeConfig) -> Result<Self, String> {
        Ok(Self {
            messages_db_path: messages_db_path.to_string(),
            message_source: SyncMessagesStore(Mutex::new(
                MessagesStore::open(messages_db_path).map_err(|error| error.to_string())?,
            )),
            cursor_repository: SqliteKnowledgeRepository::open(&default_knowledge_db_path())
                .map_err(|error| error.to_string())?,
            min_messages_per_batch: config.min_messages_per_batch as f64,
        })
    }

    fn cursor(&self) -> KnowledgeIngestionCursor<'_, SyncMessagesStore, SqliteKnowledgeRepository> {
        KnowledgeIngestionCursor::new(
            &self.message_source,
            &self.cursor_repository,
            KnowledgeIngestionCursorOptions {
                min_messages_per_batch: Some(self.min_messages_per_batch),
            },
        )
    }

    /// `getPendingWindows(limit)` of the cursor.
    pub fn pending_windows(
        &self,
        limit: i64,
    ) -> Result<Vec<betaclaw_core::knowledge::ingestion_cursor::IngestionWindow>, String> {
        self.cursor()
            .get_pending_windows(limit)
            .map_err(|error| error.to_string())
    }

    /// `service.runOnce()`: every pending window, with the global Mem0 circuit breaker.
    pub async fn run_once(
        &self,
        state: &SharedState,
        env: &HashMap<String, String>,
    ) -> Result<betaclaw_core::knowledge::ingestion::types::KnowledgeIngestionRunResult, String>
    {
        let service = self.service(state, env).await?;
        service.run_once().await.map_err(|error| error.to_string())
    }

    /// `ingestConversationWindow` and `markWindowProcessed` for each window, in batches
    /// of `concurrency` windows that run together. The outcome of each window is returned
    /// in the order of `windows`.
    pub async fn ingest_windows(
        &self,
        state: &SharedState,
        env: &HashMap<String, String>,
        windows: &[betaclaw_core::knowledge::ingestion_cursor::IngestionWindow],
        concurrency: usize,
    ) -> Result<Vec<Result<(), String>>, String> {
        let service = self.service(state, env).await?;
        let cursor = self.cursor();
        let mut outcomes = Vec::with_capacity(windows.len());
        for batch in windows.chunks(concurrency.max(1)) {
            let results = futures_util::future::join_all(batch.iter().map(|window| {
                let service = &service;
                let cursor = &cursor;
                async move {
                    service
                        .ingest_conversation_window(
                            betaclaw_core::knowledge::ingestion::types::IngestConversationWindowInput {
                                conversation_id: window.conversation_id.clone(),
                                user_id: window.user_id.clone(),
                                persona_id: window.persona_id.clone(),
                                workspace_id: None,
                                messages: window.messages.clone(),
                                summary_text: None,
                                persona_context: None,
                            },
                        )
                        .await
                        .map_err(|error| error.to_string())?;
                    cursor
                        .mark_window_processed(window)
                        .map_err(|error| error.to_string())
                }
            }))
            .await;
            outcomes.extend(results);
        }
        Ok(outcomes)
    }

    /// The service of one pass: the executor, the memory adapter, the persona names and
    /// the extraction model, built as the scheduler loop always built them.
    async fn service(
        &self,
        state: &SharedState,
        env: &HashMap<String, String>,
    ) -> Result<PassService<'_>, String> {
        let world_model_config = resolve_world_model_config(env);
        let world_model_active = world_model_config.enabled || world_model_config.e2e_enabled;
        let executor =
            if world_model_active || configured_provider(env) == ConfiguredProvider::Postgres {
                Some(
                    state
                        .get_world_model_pg_executor(&world_model_config)
                        .await
                        .map_err(|error| error.to_string())?,
                )
            } else {
                None
            };
        let world_model = match (&executor, world_model_active) {
            (Some(executor), true) => {
                GatewayWorldModelPort::Postgres(PgWorldModelPort::new(Arc::clone(executor)))
            }
            _ => GatewayWorldModelPort::Disabled(world_model_config.clone()),
        };

        let message_marker = SyncMessagesStore(Mutex::new(
            MessagesStore::open(&self.messages_db_path).map_err(|error| error.to_string())?,
        ));
        let knowledge_repository = SqliteKnowledgeRepository::open(&default_knowledge_db_path())
            .map_err(|error| error.to_string())?;
        let memory_service = build_memory_adapter(state, env, &world_model_config, executor).await;
        let resolve_persona_name = PersonaRepository::open_with_workspace(
            &state.config.personas_db_path,
            PersonaWorkspace::new(state.config.personas_root_path.clone()),
        )
        .ok()
        .map(|repository| {
            let repository = Mutex::new(repository);
            Box::new(move |id: &str| {
                repository
                    .lock()
                    .ok()?
                    .get_persona(id)
                    .ok()
                    .flatten()
                    .map(|persona| persona.name)
            }) as betaclaw_core::knowledge::ingestion::service::PersonaNameResolver
        });

        let model = KnowledgeModelHubExtractor {
            canonical: world_model_config.mode.is_canonical(),
            transport: ReqwestTransport::with_client(state.upstream.clone()),
            env: EnvOverrides::new(),
        };
        Ok(KnowledgeIngestionService::new(
            KnowledgeIngestionDeps {
                cursor: self.cursor(),
                extractor: KnowledgeExtractor::with_model(model)
                    .require_evidence(world_model_config.mode.is_canonical()),
                knowledge_repository,
                world_model,
                memory_service,
                message_marker: Some(message_marker),
                resolve_persona_name,
            },
            betaclaw_core::knowledge::ingestion::types::KnowledgeIngestionServiceOptions {
                min_messages_per_batch: Some(self.min_messages_per_batch),
            },
        ))
    }
}

fn run_cleanup_once(_state: SharedState) -> KnowledgeTaskFuture {
    Box::pin(async move {
        let repository = SqliteKnowledgeRepository::open(&default_knowledge_db_path())
            .map_err(|error| error.to_string())?;
        run_cleanup_pass(&repository, chrono::Utc::now().timestamp_millis())
            .map(|_| ())
            .map_err(|error| error.to_string())
    })
}

fn run_reconciliation_once(state: SharedState) -> KnowledgeTaskFuture {
    Box::pin(async move {
        let env = process_env();
        let world_model_config = resolve_world_model_config(&env);
        let repository = SqliteKnowledgeRepository::open(&default_knowledge_db_path())
            .map_err(|error| error.to_string())?;
        let memory = build_memory_adapter(&state, &env, &world_model_config, None).await;
        run_reconciliation_pass(&repository, memory.as_deref())
            .await
            .map(|_| ())
            .map_err(|error| error.to_string())
    })
}

fn process_env() -> HashMap<String, String> {
    std::env::vars().collect()
}

async fn build_memory_adapter(
    state: &SharedState,
    env: &HashMap<String, String>,
    world_model_config: &WorldModelConfig,
    executor: Option<Arc<dyn PgExecutor>>,
) -> Option<Arc<KnowledgeMemoryAdapter>> {
    let transport: Arc<dyn betaclaw_core::model_hub::http::HttpTransport> =
        Arc::new(ReqwestTransport::with_client(state.upstream.clone()));
    let client: Result<Box<dyn Mem0Client + Send>, String> = match configured_provider(env) {
        ConfiguredProvider::Postgres => {
            let executor = match executor {
                Some(executor) => executor,
                None => match state.get_world_model_pg_executor(world_model_config).await {
                    Ok(executor) => executor,
                    Err(error) => return unavailable_memory(error.to_string()),
                },
            };
            Ok(Box::new(
                crate::model_hub_embedding::canonical_memory_client(executor),
            ))
        }
        ConfiguredProvider::Mem0 => create_mem0_client_from_env(env, transport)
            .map(|client| {
                client.map(|client: Mem0HttpClient| Box::new(client) as Box<dyn Mem0Client + Send>)
            })
            .map_err(|error| error.to_string())
            .and_then(|client| client.ok_or_else(|| "Mem0 provider is not configured".to_string())),
        ConfiguredProvider::Sqlite => SqliteMemoryClient::new()
            .map(|client| Box::new(client) as Box<dyn Mem0Client + Send>)
            .map_err(|error| error.to_string()),
    };
    match client {
        Ok(client) => Some(Arc::new(KnowledgeMemoryAdapter {
            client: Arc::new(Mutex::new(client)),
            lifecycle: state.memory_lifecycle_bus.clone(),
            policy: if world_model_config.mode.is_canonical() {
                Mem0PolicyConfig::canonical()
            } else if world_model_config.mem0_preferences_only {
                Mem0PolicyConfig::preferences_only()
            } else {
                Mem0PolicyConfig::legacy()
            },
        })),
        Err(error) => unavailable_memory(error),
    }
}

fn unavailable_memory<T>(reason: String) -> Option<T> {
    warn!(error = %reason, "[knowledge] memory provider unavailable; ingestion will use its degraded path");
    None
}

struct SyncMessagesStore(Mutex<MessagesStore>);

impl SyncMessagesStore {
    fn lock(&self) -> Result<MutexGuard<'_, MessagesStore>, MessageRepositoryError> {
        self.0
            .lock()
            .map_err(|_| MessageRepositoryError::Validation("messages store lock poisoned"))
    }
}

impl IngestionMessageSource for SyncMessagesStore {
    fn conversations_for_ingestion(
        &self,
        limit: i64,
    ) -> Result<Vec<Conversation>, MessageRepositoryError> {
        self.lock()?.list_conversations(limit, None)
    }

    fn messages_after_seq(
        &self,
        conversation_id: &str,
        after_seq: i64,
        limit: i64,
        user_id: &str,
    ) -> Result<Vec<StoredMessage>, MessageRepositoryError> {
        self.lock()?
            .list_messages_after_seq(conversation_id, after_seq, limit, Some(user_id))
    }
}

impl MessageMemoryMarker for SyncMessagesStore {
    fn mark_messages_memory_pending(
        &self,
        message_ids: &[&str],
        pending: bool,
        error_message: Option<&str>,
    ) -> Result<(), MessageRepositoryError> {
        self.lock()?
            .mark_messages_memory_pending(message_ids, pending, error_message)
    }
}

struct KnowledgeMemoryAdapter {
    client: Arc<Mutex<Box<dyn Mem0Client + Send>>>,
    lifecycle: MemoryLifecycleBus,
    policy: Mem0PolicyConfig,
}

impl MemoryFactService for KnowledgeMemoryAdapter {
    async fn store_fact(&self, input: FactStoreInput) -> Result<Option<String>, MemoryFactError> {
        let client = Arc::clone(&self.client);
        let lifecycle = self.lifecycle.clone();
        let policy = self.policy;
        tokio::task::spawn_blocking(move || {
            let dependencies = MemoryServiceDependencies::for_test()
                .with_publisher(&lifecycle)
                .with_policy(&policy);
            let client = client
                .lock()
                .map_err(|_| MemoryFactError("memory client lock poisoned".to_string()))?;
            let service = MemoryService::new(client.as_ref(), dependencies);
            service
                .store_memory(&MemoryStoreInput {
                    persona_id: input.persona_id,
                    workspace_id: None,
                    node_type: MemoryType::Fact,
                    content: input.content,
                    importance: input.importance as f64,
                    user_id: Some(input.user_id),
                    metadata: input.metadata,
                })
                .map(|node| Some(node.id))
                .map_err(|error| MemoryFactError(error.to_string()))
        })
        .await
        .map_err(|error| MemoryFactError(error.to_string()))?
    }

    async fn list_fact_nodes(
        &self,
        persona_id: &str,
        user_id: &str,
        page_size: usize,
    ) -> Result<Vec<ExistingFactNode>, MemoryFactError> {
        let client = Arc::clone(&self.client);
        let lifecycle = self.lifecycle.clone();
        let policy = self.policy;
        let persona_id = persona_id.to_string();
        let user_id = user_id.to_string();
        tokio::task::spawn_blocking(move || {
            let dependencies = MemoryServiceDependencies::for_test()
                .with_publisher(&lifecycle)
                .with_policy(&policy);
            let client = client
                .lock()
                .map_err(|_| MemoryFactError("memory client lock poisoned".to_string()))?;
            let service = MemoryService::new(client.as_ref(), dependencies);
            service
                .list_page(
                    &persona_id,
                    &MemoryPageRequest {
                        page: 1,
                        page_size: page_size.min(i64::MAX as usize) as i64,
                        query: None,
                        node_type: Some(MemoryType::Fact),
                    },
                    Some(&user_id),
                    None,
                )
                .map(|page| {
                    page.nodes
                        .into_iter()
                        .map(|node| ExistingFactNode {
                            id: node.id,
                            content: node.content,
                            metadata: node.metadata,
                        })
                        .collect()
                })
                .map_err(|error| MemoryFactError(error.to_string()))
        })
        .await
        .map_err(|error| MemoryFactError(error.to_string()))?
    }

    async fn update_memory_metadata(
        &self,
        persona_id: &str,
        memory_id: &str,
        user_id: &str,
        metadata: serde_json::Map<String, serde_json::Value>,
    ) -> Result<(), MemoryFactError> {
        let client = Arc::clone(&self.client);
        let lifecycle = self.lifecycle.clone();
        let policy = self.policy;
        let persona_id = persona_id.to_string();
        let memory_id = memory_id.to_string();
        let user_id = user_id.to_string();
        tokio::task::spawn_blocking(move || {
            let dependencies = MemoryServiceDependencies::for_test()
                .with_publisher(&lifecycle)
                .with_policy(&policy);
            let client = client
                .lock()
                .map_err(|_| MemoryFactError("memory client lock poisoned".to_string()))?;
            let service = MemoryService::new(client.as_ref(), dependencies);
            service
                .update(
                    &persona_id,
                    &memory_id,
                    &MemoryUpdateInput {
                        metadata,
                        ..MemoryUpdateInput::default()
                    },
                    Some(&user_id),
                    None,
                )
                .map(|_| ())
                .map_err(|error| MemoryFactError(error.to_string()))
        })
        .await
        .map_err(|error| MemoryFactError(error.to_string()))?
    }
}

impl MemorySnapshot for KnowledgeMemoryAdapter {
    async fn snapshot(
        &self,
        persona_id: &str,
        user_id: &str,
    ) -> Result<Vec<SnapshotEntry>, MemoryFactError> {
        let client = Arc::clone(&self.client);
        let lifecycle = self.lifecycle.clone();
        let policy = self.policy;
        let persona_id = persona_id.to_string();
        let user_id = user_id.to_string();
        tokio::task::spawn_blocking(move || {
            let dependencies = MemoryServiceDependencies::for_test()
                .with_publisher(&lifecycle)
                .with_policy(&policy);
            let client = client
                .lock()
                .map_err(|_| MemoryFactError("memory client lock poisoned".to_string()))?;
            let service = MemoryService::new(client.as_ref(), dependencies);
            service
                .snapshot(Some(&persona_id), Some(&user_id), None)
                .map(|nodes| {
                    nodes
                        .into_iter()
                        .map(|node| SnapshotEntry {
                            id: node.id,
                            content: node.content,
                        })
                        .collect()
                })
                .map_err(|error| MemoryFactError(error.to_string()))
        })
        .await
        .map_err(|error| MemoryFactError(error.to_string()))?
    }
}

struct KnowledgeModelHubExtractor {
    canonical: bool,
    transport: ReqwestTransport,
    env: EnvOverrides,
}

/// Applies the Knowledge extraction deadline to each provider attempt.
pub(crate) struct ExtractionTransport<'a>(pub &'a dyn HttpTransport);

impl HttpTransport for ExtractionTransport<'_> {
    fn send<'a>(&'a self, request: HttpRequest) -> BoxFuture<'a, Result<HttpResponse, HttpError>> {
        self.0.send(request.timeout_ms(EXTRACTION_TIMEOUT_MS))
    }
}

impl ExtractionModel for KnowledgeModelHubExtractor {
    async fn run_extraction_model(&self, prompt: &str) -> Result<String, ExtractionModelError> {
        let db_path = self
            .env
            .get("MODEL_HUB_DB_PATH")
            .filter(|path| !path.is_empty())
            .unwrap_or_else(|| MODEL_HUB_DB_FALLBACK.to_string());
        let repository = SqliteModelHubRepository::open(&db_path)
            .map_err(|error| ExtractionModelError(error.to_string()))?;
        let encryption_key = get_model_hub_encryption_key(&self.env)
            .map_err(|error| ExtractionModelError(error.to_string()))?;
        let transport = ExtractionTransport(&self.transport);
        let dependencies = ServiceDependencies {
            transport: &transport,
            attachments: &NOOP_ATTACHMENT_STORE,
            observer: &NoopObserver,
            env: &self.env,
            codex: &NoCodexRefresh,
        };
        let service = get_model_hub_service(&repository, dependencies);
        dispatch_extraction(&service, &encryption_key, prompt, self.canonical).await
    }
}

pub(crate) async fn dispatch_extraction(
    service: &betaclaw_core::model_hub::service::ModelHubService<'_>,
    encryption_key: &str,
    prompt: &str,
    canonical: bool,
) -> Result<String, ExtractionModelError> {
    let mut request = GatewayRequest::new("", vec![GatewayMessage::user(prompt)]);
    // Both canonical extraction stages must use the JSON profile, including
    // its reasoning setting. The chat profile may spend the budget on reasoning.
    let profile = if canonical {
        request.response_mime_type = Some("application/json".into());
        request.temperature = Some(0.0);
        request.max_tokens = Some(8192);
        "p1-graphiti"
    } else {
        "p1"
    };
    request.audit_context = Some(GatewayAuditContext {
        kind: GatewayAuditKind::KnowledgeExtraction,
        conversation_id: None,
        turn_seq: None,
        memory_context: None,
        task_id: None,
        step_id: None,
        node_id: None,
    });
    let response = service
        .dispatch_with_fallback(profile, encryption_key, &request, None)
        .await
        .map_err(|error| ExtractionModelError(error.to_string()))?;
    if !response.ok {
        return Err(ExtractionModelError(format!(
            "Knowledge extraction model call failed: {}",
            response.error.as_deref().unwrap_or("unknown")
        )));
    }
    Ok(response.text)
}

enum GatewayWorldModelPort {
    Postgres(PgWorldModelPort),
    Disabled(WorldModelConfig),
}

impl WorldModelPort for GatewayWorldModelPort {
    fn config(&self) -> WorldModelConfigView {
        match self {
            Self::Postgres(port) => port.config(),
            Self::Disabled(config) => WorldModelConfigView {
                enabled: config.enabled,
                e2e_enabled: config.e2e_enabled,
                required: config.mode.is_required(),
            },
        }
    }

    fn is_mem0_factual_write_blocked(&self) -> bool {
        match self {
            Self::Postgres(port) => port.is_mem0_factual_write_blocked(),
            Self::Disabled(config) => is_mem0_factual_write_blocked(config),
        }
    }

    async fn recent_facts(
        &self,
        scope: &WorldModelScope,
        conversation_id: &str,
    ) -> Result<Vec<(String, String)>, WorldModelPortError> {
        match self {
            Self::Postgres(port) => port.recent_facts(scope, conversation_id).await,
            Self::Disabled(_) => Ok(Vec::new()),
        }
    }

    fn normalize_extraction(
        &self,
        result: &betaclaw_core::knowledge::extractor::KnowledgeExtractionResult,
        scope: &WorldModelScope,
    ) -> Result<WorldModelProjection, WorldModelPortError> {
        match self {
            Self::Postgres(port) => port.normalize_extraction(result, scope),
            Self::Disabled(_) => Err(WorldModelPortError("World Model is disabled".to_string())),
        }
    }

    async fn project_window(
        &self,
        request: ProjectWindowRequest<'_>,
    ) -> Result<ProjectWindowResult, WorldModelPortError> {
        match self {
            Self::Postgres(port) => port.project_window(request).await,
            Self::Disabled(_) => Err(WorldModelPortError("World Model is disabled".to_string())),
        }
    }

    async fn enqueue_projection_pending(
        &self,
        input: ProjectionPendingInput,
    ) -> Result<(), WorldModelPortError> {
        match self {
            Self::Postgres(port) => port.enqueue_projection_pending(input).await,
            Self::Disabled(_) => Ok(()),
        }
    }

    async fn process_incoming_standing_intents(
        &self,
        scope: &WorldModelScope,
        text: &str,
    ) -> Result<(), WorldModelPortError> {
        match self {
            Self::Postgres(port) => port.process_incoming_standing_intents(scope, text).await,
            Self::Disabled(_) => Ok(()),
        }
    }

    async fn get_observation_by_id(
        &self,
        observation_id: &str,
        scope: &WorldModelScope,
    ) -> Result<Option<ObservationRecord>, WorldModelPortError> {
        match self {
            Self::Postgres(port) => port.get_observation_by_id(observation_id, scope).await,
            Self::Disabled(_) => Ok(None),
        }
    }

    async fn match_standing_intents(
        &self,
        observation: &ObservationRecord,
    ) -> Result<(), WorldModelPortError> {
        match self {
            Self::Postgres(port) => port.match_standing_intents(observation).await,
            Self::Disabled(_) => Ok(()),
        }
    }

    async fn upsert_ingestion_checkpoint(
        &self,
        input: WorldModelCheckpointInput,
    ) -> Result<(), WorldModelPortError> {
        match self {
            Self::Postgres(port) => port.upsert_ingestion_checkpoint(input).await,
            Self::Disabled(_) => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn canonical_extraction_uses_the_json_profile_even_for_the_same_chat_model() {
        use betaclaw_core::model_hub::service::types::ConnectProviderAccountInput;
        use betaclaw_core::model_hub::types::{
            CreatePipelineModelInput, PipelineReasoningEffort, ProviderAuthMethod,
        };
        use serde_json::json;

        struct CheckRequest;
        impl HttpTransport for CheckRequest {
            fn send<'a>(
                &'a self,
                request: HttpRequest,
            ) -> BoxFuture<'a, Result<HttpResponse, HttpError>> {
                let body: serde_json::Value = serde_json::from_str(&request.body.unwrap()).unwrap();
                assert_eq!(body["reasoning_effort"], "none");
                assert_eq!(body["response_format"]["type"], "json_object");
                assert_eq!(body["max_tokens"], 8192);
                Box::pin(async {
                    Ok(HttpResponse::json(
                        axum::http::StatusCode::OK,
                        &json!({"choices":[{"message":{"content":"{}"}}]}),
                    ))
                })
            }
        }

        let repo = SqliteModelHubRepository::in_memory().unwrap();
        let service = get_model_hub_service(
            &repo,
            ServiceDependencies::for_test(&CheckRequest, &NOOP_ATTACHMENT_STORE),
        );
        let key = "test-only-encryption-key-32bytes";
        let account = service
            .connect_account(ConnectProviderAccountInput {
                provider_id: "refuseless".into(),
                label: "fixture".into(),
                auth_method: ProviderAuthMethod::ApiKey,
                secret: "test-key".into(),
                refresh_token: None,
                encryption_key: key.into(),
            })
            .unwrap();
        for (profile, effort) in [
            ("p1", PipelineReasoningEffort::Medium),
            ("p1-graphiti", PipelineReasoningEffort::Off),
        ] {
            service
                .replace_pipeline(
                    profile,
                    &[CreatePipelineModelInput {
                        profile_id: profile.into(),
                        account_id: account.id.clone(),
                        provider_id: "refuseless".into(),
                        model_name: "deepseek-v4.1-flash-abliterated".into(),
                        reasoning_effort: Some(effort),
                        priority: 1,
                    }],
                )
                .unwrap();
        }
        assert_eq!(
            dispatch_extraction(&service, key, "Return JSON", true)
                .await
                .unwrap(),
            "{}"
        );
    }

    #[tokio::test]
    async fn extraction_passes_a_120_second_deadline_to_the_http_transport() {
        struct CheckDeadline;

        impl HttpTransport for CheckDeadline {
            fn send<'a>(
                &'a self,
                request: HttpRequest,
            ) -> BoxFuture<'a, Result<HttpResponse, HttpError>> {
                assert_eq!(request.timeout_ms, 120_000);
                Box::pin(async { Err(HttpError::Timeout) })
            }
        }

        let transport = ExtractionTransport(&CheckDeadline);
        let result = transport
            .send(HttpRequest::get("https://example.invalid").timeout_ms(60_000))
            .await;
        assert_eq!(result.unwrap_err(), HttpError::Timeout);
    }

    #[test]
    fn knowledge_worker_requires_layer_and_an_ingestion_target() {
        let defaults = KnowledgeConfig::default();
        assert!(!knowledge_loop_enabled(&defaults));
        assert!(!knowledge_loop_enabled(&KnowledgeConfig {
            layer_enabled: true,
            ..defaults.clone()
        }));
        assert!(knowledge_loop_enabled(&KnowledgeConfig {
            layer_enabled: true,
            episode_enabled: true,
            ..defaults
        }));
    }
}
