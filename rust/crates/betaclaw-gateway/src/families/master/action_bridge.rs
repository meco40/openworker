//! The S6 bridge seam of the Master runtime: `bridgeMasterAction` and
//! `runCanonicalMasterAction` (`toolRunner.ts:29-68`) over the core
//! `world_model::services::master_action_bridge`, with the idempotency ledger of
//! `actionLedger.ts` around each effect.
//!
//! The gateway shares its lazy PostgreSQL pool with canonical memory. An enabled
//! World Model must acquire its executor before the action can run.
//!
//! The World Model owns durable attempt arbitration. The local ledger preserves
//! results across restarts and supplies results missing from replay receipts.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, OnceLock, Weak};

use betaclaw_core::master::execution::action_ledger::MasterActionLedgerService;
use betaclaw_core::master::execution::idempotency::build_idempotency_key;
use betaclaw_core::master::orchestrator::{
    ActionLedgerPort, BuildIdempotencyKeyInput, ExecuteExactlyOnceInput,
};
use betaclaw_core::master::repository::MasterRepository;
use betaclaw_core::master::types::WorkspaceScope;
use betaclaw_core::world_model::config::WorldModelConfig;
use betaclaw_core::world_model::db::{PgExecutor, UnconfiguredPgExecutor};
use betaclaw_core::world_model::services::master_action_bridge::{
    bridge_master_action, MasterActionBridgeInput, MasterActionBridgeResult, MasterActionRunOutput,
};
use serde_json::Value;
use tokio::sync::Mutex as AsyncMutex;

use crate::state::WorldModelPgPool;

enum Executor {
    Ready(Arc<dyn PgExecutor>),
    Lazy(Arc<WorldModelPgPool>),
}

/// The bridge configuration and the executor behind it.
pub struct ActionBridge {
    config: WorldModelConfig,
    executor: Executor,
}

/// One ledgered effect: the repository it is recorded in and its identity.
pub struct LedgeredAction<'a> {
    pub repo: &'a dyn MasterRepository,
    pub scope: &'a WorkspaceScope,
    pub run_id: &'a str,
    pub step_id: &'a str,
    pub action_type: &'a str,
    pub idempotency_key: &'a str,
}

/// `buildIdempotencyKey` — `idempotency.ts:3-11`.
pub fn ledger_key(run_id: &str, step_id: &str, action_type: &str, payload: &str) -> String {
    build_idempotency_key(&BuildIdempotencyKeyInput {
        run_id,
        step_id,
        action_type,
        action_payload: payload,
    })
}

impl ActionBridge {
    /// The World Model is off, so every action runs directly.
    pub fn direct() -> Self {
        Self::new(
            WorldModelConfig::default(),
            Arc::new(UnconfiguredPgExecutor),
        )
    }

    pub fn new(config: WorldModelConfig, executor: Arc<dyn PgExecutor>) -> Self {
        Self {
            config,
            executor: Executor::Ready(executor),
        }
    }

    pub(crate) fn lazy(config: WorldModelConfig, pool: Arc<WorldModelPgPool>) -> Self {
        if !config.enabled && !config.e2e_enabled {
            return Self::new(config, Arc::new(UnconfiguredPgExecutor));
        }
        Self {
            config,
            executor: Executor::Lazy(pool),
        }
    }

    async fn executor(&self) -> Result<Arc<dyn PgExecutor>, String> {
        match &self.executor {
            Executor::Ready(executor) => Ok(Arc::clone(executor)),
            Executor::Lazy(pool) => pool
                .get(&self.config)
                .await
                .map_err(|_| "Master action: World Model PostgreSQL unavailable".to_string()),
        }
    }

    /// `bridgeMasterAction(input)`: runs `run` once for this idempotency key and
    /// mirrors the attempt. An `Err` is a bridge failure, not a failed action.
    pub async fn run<Fut>(
        &self,
        input: &MasterActionBridgeInput,
        run: impl FnOnce() -> Fut,
    ) -> Result<MasterActionBridgeResult<Value>, String>
    where
        Fut: Future<Output = MasterActionRunOutput<Value>>,
    {
        let executor = self.executor().await?;
        bridge_master_action(executor.as_ref(), &self.config, input, run)
            .await
            .map_err(|error| error.into_message())
    }

    /// `runCanonicalMasterAction` — `toolRunner.ts:29-68`: one ledgered effect inside
    /// the bridge. A failed effect is an `Err` with its message, and so is a `null`
    /// result, which has nothing to report.
    pub async fn run_ledgered(
        &self,
        action: &LedgeredAction<'_>,
        input: &MasterActionBridgeInput,
        fallback: &str,
        effect: impl Future<Output = Result<Value, String>>,
    ) -> Result<Value, String> {
        if action.idempotency_key.trim().is_empty()
            || action.idempotency_key != input.idempotency_key
            || action.action_type != input.action_type
        {
            return Err("Master action: inconsistent action identity".to_string());
        }

        let mut bridged = self
            .run(input, || async {
                match ledger_once(action, effect).await {
                    Ok(value) => MasterActionRunOutput {
                        ok: true,
                        error: None,
                        result: value,
                        receipt: None,
                    },
                    Err(error) => MasterActionRunOutput {
                        ok: false,
                        error: Some(error),
                        result: Value::Null,
                        receipt: None,
                    },
                }
            })
            .await?;
        if needs_ledger_replay(&bridged) {
            bridged.result = committed_result(action)?;
        }
        settle(bridged, fallback)
    }
}

fn needs_ledger_replay(bridged: &MasterActionBridgeResult<Value>) -> bool {
    bridged.succeeded && bridged.replayed && matches!(bridged.result, None | Some(Value::Null))
}

/// Serialize concurrent local read/effect/write sequences for the same key.
/// PostgreSQL remains responsible for arbitration across gateway processes.
type ActionLocks = Mutex<HashMap<String, Weak<AsyncMutex<()>>>>;

fn action_lock(key: &str) -> Arc<AsyncMutex<()>> {
    static LOCKS: OnceLock<ActionLocks> = OnceLock::new();
    let mut locks = LOCKS
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(lock) = locks.get(key).and_then(Weak::upgrade) {
        return lock;
    }
    locks.retain(|_, lock| lock.strong_count() > 0);
    let lock = Arc::new(AsyncMutex::new(()));
    locks.insert(key.to_owned(), Arc::downgrade(&lock));
    lock
}

/// `executeExactlyOnce` for an awaited effect: a committed key answers from the
/// ledger; otherwise the effect runs once and its result is recorded.
pub async fn ledger_once(
    action: &LedgeredAction<'_>,
    effect: impl Future<Output = Result<Value, String>>,
) -> Result<Value, String> {
    if action.idempotency_key.trim().is_empty() {
        return Err("Master action: missing idempotency key".to_string());
    }
    let lock = action_lock(action.idempotency_key);
    let _guard = lock.lock().await;
    if let Some(value) = committed_result(action)? {
        return Ok(value);
    }
    let value = effect.await?;
    let recorded = record(action, value);
    match committed_result(action)? {
        Some(stored) if stored == recorded => Ok(stored),
        _ => Err("Master action: ledger commit could not be verified".to_string()),
    }
}

/// A storage failure or unreadable committed result must never authorize a retry.
fn committed_result(action: &LedgeredAction<'_>) -> Result<Option<Value>, String> {
    let entry = action
        .repo
        .get_action_ledger_by_key(action.scope, action.idempotency_key)
        .map_err(|_| "Master action: ledger lookup failed".to_string())?;
    let Some(entry) = entry else {
        return Ok(None);
    };
    if entry.state != "committed" {
        return Err("Master action: unresolved ledger entry".to_string());
    }
    decode_committed_result(entry.result_payload.as_deref()).map(Some)
}

fn decode_committed_result(payload: Option<&str>) -> Result<Value, String> {
    let payload = payload.ok_or_else(|| "Master action: missing committed result".to_string())?;
    serde_json::from_str(payload).map_err(|_| "Master action: invalid committed result".to_string())
}

/// Records a fresh result and returns what the ledger then holds.
fn record(action: &LedgeredAction<'_>, value: Value) -> Value {
    MasterActionLedgerService::new(action.repo)
        .execute_exactly_once(ExecuteExactlyOnceInput {
            scope: action.scope,
            run_id: action.run_id,
            step_id: action.step_id,
            action_type: action.action_type,
            idempotency_key: action.idempotency_key,
            execute: Box::new(move || value),
        })
        .result
}

/// The bridge outcome as the `runCanonicalMasterAction` result.
fn settle(bridged: MasterActionBridgeResult<Value>, fallback: &str) -> Result<Value, String> {
    if !bridged.succeeded {
        return Err(bridged.error.unwrap_or_else(|| fallback.to_string()));
    }
    match bridged.result {
        None | Some(Value::Null) => Err(fallback.to_string()),
        Some(value) => Ok(value),
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;
    use std::sync::Arc;

    use betaclaw_core::world_model::config::WorldModelConfig;
    use betaclaw_core::world_model::db::{drive_sync, UnconfiguredPgExecutor};
    use betaclaw_core::world_model::services::master_action_bridge::{
        MasterActionBridgeInput, MasterActionBridgeResult, MasterActionRunOutput,
    };
    use serde_json::{json, Value};

    use super::{action_lock, decode_committed_result, needs_ledger_replay, settle, ActionBridge};
    use crate::state::WorldModelPgPool;

    fn input() -> MasterActionBridgeInput {
        MasterActionBridgeInput {
            user_id: "u1".to_string(),
            persona_id: Some("p1".to_string()),
            workspace_id: Some("w1".to_string()),
            task_id: "run-1".to_string(),
            action_type: "notes".to_string(),
            idempotency_key: "run-1:step-1:notes:abc".to_string(),
            correlation_id: Some("run-1".to_string()),
        }
    }

    #[test]
    fn disabled_lazy_bridge_never_initializes_postgres() {
        let pool = Arc::new(WorldModelPgPool::default());
        let bridge = ActionBridge::lazy(WorldModelConfig::default(), Arc::clone(&pool));
        assert!(!pool.initialized());
        let result = drive_sync(bridge.run(&input(), || async {
            MasterActionRunOutput {
                ok: true,
                error: None,
                result: json!({"id": "local"}),
                receipt: None,
            }
        }))
        .expect("runtime")
        .expect("direct execution");
        assert!(result.succeeded);
        assert_eq!(result.result, Some(json!({"id": "local"})));
        assert!(!pool.initialized());
    }

    #[test]
    fn enabled_and_e2e_bridges_share_the_executor_without_direct_fallback() {
        for (enabled, e2e_enabled) in [(true, false), (false, true), (true, true)] {
            let pool = Arc::new(WorldModelPgPool::default());
            let config = WorldModelConfig {
                enabled,
                e2e_enabled,
                ..WorldModelConfig::default()
            };
            let bridge = ActionBridge::lazy(config, Arc::clone(&pool));
            assert!(!pool.initialized());
            let executor: Arc<dyn betaclaw_core::world_model::db::PgExecutor> =
                Arc::new(UnconfiguredPgExecutor);
            pool.install(Arc::clone(&executor));
            let resolved = drive_sync(bridge.executor())
                .expect("runtime")
                .expect("shared executor");
            assert!(Arc::ptr_eq(&executor, &resolved));

            let ran = Cell::new(0);
            for _ in 0..2 {
                let outcome = drive_sync(bridge.run(&input(), || async {
                    ran.set(ran.get() + 1);
                    MasterActionRunOutput {
                        ok: true,
                        error: None,
                        result: json!({"id": "unsafe"}),
                        receipt: None,
                    }
                }))
                .expect("runtime");
                assert!(!matches!(outcome, Ok(result) if result.succeeded));
            }
            assert_eq!(ran.get(), 0);
        }
    }

    #[test]
    fn failed_lazy_connection_is_retryable_and_never_runs_the_effect() {
        let pool = Arc::new(WorldModelPgPool::default());
        let config = WorldModelConfig {
            enabled: true,
            database_url: "invalid-postgres-url".into(),
            ..WorldModelConfig::default()
        };
        let bridge = ActionBridge::lazy(config, Arc::clone(&pool));
        let ran = Cell::new(false);
        for _ in 0..2 {
            let outcome = drive_sync(bridge.run(&input(), || async {
                ran.set(true);
                MasterActionRunOutput {
                    ok: true,
                    error: None,
                    result: Value::Null,
                    receipt: None,
                }
            }))
            .expect("runtime");
            assert_eq!(
                outcome.expect_err("connection must fail"),
                "Master action: World Model PostgreSQL unavailable"
            );
            assert!(!pool.initialized());
            assert!(!ran.get());
        }
        pool.install(Arc::new(UnconfiguredPgExecutor));
        assert!(drive_sync(bridge.executor()).expect("runtime").is_ok());
    }

    #[test]
    #[ignore = "Erfordert eine isolierte M3-App-Datenbank und den PostgreSQL-Testcontroller"]
    fn postgres_restart_preserves_action_idempotency() {
        use std::fs::{self, OpenOptions};
        use std::io::Write;
        use std::path::Path;
        use std::time::{Duration, Instant};

        fn synchronize(directory: &Path, request: &str, confirmation: &str) {
            fs::write(directory.join(request), b"1").expect("Testmarker schreiben");
            let deadline = Instant::now() + Duration::from_secs(90);
            while !directory.join(confirmation).is_file() {
                assert!(
                    Instant::now() < deadline,
                    "Zeitüberschreitung beim Warten auf {confirmation}"
                );
                std::thread::sleep(Duration::from_millis(100));
            }
        }

        let database_url = std::env::var("M3_TEST_DATABASE_URL")
            .expect("Explizite isolierte M3-Testdatenbank erforderlich");
        let password = database_url
            .strip_prefix("postgresql://world_model_app:")
            .and_then(|value| value.strip_suffix("@m3-postgres:5432/m3_recovery_test"))
            .expect("Nur die isolierte M3-Datenbank mit App-Rolle ist zulässig");
        assert!(
            !password.is_empty() && password.bytes().all(|byte| byte.is_ascii_alphanumeric()),
            "Für den Test ist ein eigenes alphanumerisches Passwort erforderlich"
        );

        let run_id = std::env::var("M3_TEST_RUN_ID").expect("M3_TEST_RUN_ID fehlt");
        assert!(
            run_id.len() == 32 && run_id.bytes().all(|byte| byte.is_ascii_hexdigit()),
            "M3_TEST_RUN_ID muss eine UUID ohne Bindestriche sein"
        );
        let directory = Path::new("/m3-control").join(&run_id);
        fs::create_dir(&directory).expect("Neues, leeres Testverzeichnis erforderlich");
        let effects = directory.join("effects.log");

        let make_bridge = || {
            ActionBridge::lazy(
                WorldModelConfig {
                    enabled: true,
                    e2e_enabled: false,
                    database_url: database_url.clone(),
                    ..WorldModelConfig::default()
                },
                Arc::new(WorldModelPgPool::default()),
            )
        };
        let make_input = |step: &str| {
            let mut action = input();
            action.user_id = format!("m3-user-{run_id}");
            action.persona_id = Some(format!("m3-persona-{run_id}"));
            action.workspace_id = Some(format!("m3-workspace-{run_id}"));
            action.task_id = format!("m3-run-{run_id}");
            action.correlation_id = Some(action.task_id.clone());
            action.idempotency_key =
                super::ledger_key(&action.task_id, step, &action.action_type, "{}");
            action
        };
        let effect = |name: &'static str| {
            let path = &effects;
            async move {
                let mut file = OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(path)
                    .expect("Externes Testprotokoll öffnen");
                writeln!(file, "{name}").expect("Externe Wirkung protokollieren");
                file.sync_all()
                    .expect("Externe Wirkung dauerhaft speichern");
                MasterActionRunOutput {
                    ok: true,
                    error: None,
                    result: json!({"id": name}),
                    receipt: None,
                }
            }
        };
        let assert_effects = |expected: &str| {
            assert_eq!(
                fs::read_to_string(&effects).expect("Externes Testprotokoll lesen"),
                expected,
                "Unerwartete oder doppelte externe Wirkung"
            );
        };

        drive_sync(async {
            let bridge = make_bridge();
            let committed = make_input("before-outage");
            let pending = make_input("during-outage");

            let first = bridge
                .run(&committed, || effect("before"))
                .await
                .expect("Erste Aktion bei erreichbarem PostgreSQL");
            assert!(first.succeeded && first.created && !first.replayed);
            assert_eq!(first.result, Some(json!({"id": "before"})));
            assert!(!first.attempt_id.is_empty());
            assert!(!first.attempt_id.starts_with("direct-"));
            assert_effects("before\n");

            synchronize(&directory, "stop.request", "stopped");

            for action in [&committed, &pending] {
                let outcome = bridge.run(action, || effect("offline")).await;
                assert!(
                    !matches!(outcome, Ok(result) if result.succeeded),
                    "Bei ausgefallenem PostgreSQL darf keine Aktion erfolgreich sein"
                );
                assert_effects("before\n");
            }

            let cold = make_bridge();
            let offline = cold.run(&pending, || effect("cold-offline")).await;
            assert_eq!(
                offline.expect_err("Neue Verbindung muss während des Ausfalls scheitern"),
                "Master action: World Model PostgreSQL unavailable"
            );
            assert_effects("before\n");

            synchronize(&directory, "start.request", "ready");

            let replay = bridge
                .run(&committed, || effect("duplicate-before"))
                .await
                .expect("Bestehender Pool muss sich nach dem Ausfall erholen");
            assert!(replay.succeeded && replay.replayed && !replay.created);
            assert_eq!(replay.attempt_id, first.attempt_id);
            assert_effects("before\n");

            let recovered = cold
                .run(&pending, || effect("after"))
                .await
                .expect("Fehlgeschlagene Poolinitialisierung muss wiederholbar sein");
            assert!(recovered.succeeded && recovered.created && !recovered.replayed);
            assert_eq!(recovered.result, Some(json!({"id": "after"})));
            assert_ne!(recovered.attempt_id, first.attempt_id);
            assert_effects("before\nafter\n");

            drop(bridge);
            drop(cold);

            let restarted = make_bridge();
            for (action, attempt_id) in [
                (&committed, &first.attempt_id),
                (&pending, &recovered.attempt_id),
            ] {
                let retry = restarted
                    .run(action, || effect("duplicate-after-restart"))
                    .await
                    .expect("Gespeicherter Versuch muss im neuen Pool abrufbar sein");
                assert!(retry.succeeded && retry.replayed && !retry.created);
                assert_eq!(&retry.attempt_id, attempt_id);
                assert_effects("before\nafter\n");
            }
        })
        .expect("Tokio-Laufzeit");
    }

    #[test]
    fn only_successful_replays_without_a_result_read_the_local_ledger() {
        let mut replay = MasterActionBridgeResult {
            attempt_id: "attempt-1".to_string(),
            succeeded: true,
            created: false,
            error: None,
            replayed: true,
            result: None,
            receipt: None,
        };
        assert!(needs_ledger_replay(&replay));
        replay.result = Some(Value::Null);
        assert!(needs_ledger_replay(&replay));
        replay.result = Some(json!({"id": "persisted"}));
        assert!(!needs_ledger_replay(&replay));
        assert_eq!(
            settle(replay.clone(), "missing"),
            Ok(json!({"id": "persisted"}))
        );
        replay.result = None;
        replay.succeeded = false;
        replay.error = Some("action failed".to_string());
        assert!(!needs_ledger_replay(&replay));
        assert_eq!(
            settle(replay.clone(), "missing"),
            Err("action failed".to_string())
        );
        replay.succeeded = true;
        replay.replayed = false;
        replay.created = true;
        assert!(!needs_ledger_replay(&replay));
    }

    #[test]
    fn committed_results_survive_replay_and_corruption_blocks_execution() {
        let value = json!({"id": "note-1", "count": 3});
        let payload = value.to_string();
        assert_eq!(decode_committed_result(Some(&payload)), Ok(value));
        assert_eq!(decode_committed_result(Some("null")), Ok(Value::Null));
        assert!(decode_committed_result(None).is_err());
        assert!(decode_committed_result(Some("{")).is_err());
    }

    #[test]
    fn equal_keys_share_a_lock_and_different_actions_remain_independent() {
        let first = action_lock("lock-test:run-1:step-1");
        let retry = action_lock("lock-test:run-1:step-1");
        let other = action_lock("lock-test:run-1:step-2");
        assert!(Arc::ptr_eq(&first, &retry));
        assert!(!Arc::ptr_eq(&first, &other));
        let guard = first.try_lock().expect("first execution");
        assert!(retry.try_lock().is_err());
        assert!(other.try_lock().is_ok());
        drop(guard);
        assert!(retry.try_lock().is_ok());
        let weak = Arc::downgrade(&first);
        drop(first);
        drop(retry);
        assert!(weak.upgrade().is_none());
    }

    #[test]
    fn with_the_world_model_off_the_action_runs_directly() {
        let bridge = ActionBridge::direct();
        let ran = Cell::new(false);
        let result = drive_sync(bridge.run(&input(), || async {
            ran.set(true);
            MasterActionRunOutput {
                ok: true,
                error: None,
                result: json!({ "id": "note-1" }),
                receipt: None,
            }
        }))
        .expect("runtime")
        .expect("bridge runs");
        assert!(ran.get());
        assert!(result.succeeded);
        assert_eq!(result.result, Some(json!({ "id": "note-1" })));
        assert_eq!(result.attempt_id, "direct-run-1:step-1:notes:abc");
    }

    #[test]
    fn a_failed_action_reports_its_error() {
        let bridge = ActionBridge::direct();
        let result = drive_sync(bridge.run(&input(), || async {
            MasterActionRunOutput::<Value> {
                ok: false,
                error: Some("disk full".to_string()),
                result: Value::Null,
                receipt: None,
            }
        }))
        .expect("runtime")
        .expect("bridge runs");
        assert!(!result.succeeded);
        assert_eq!(result.error.as_deref(), Some("disk full"));
    }

    #[test]
    fn an_enabled_world_model_without_an_executor_does_not_run_the_action() {
        let config = WorldModelConfig {
            enabled: true,
            ..WorldModelConfig::default()
        };
        let bridge = ActionBridge::new(config, Arc::new(UnconfiguredPgExecutor));
        let ran = Cell::new(false);
        let outcome = drive_sync(bridge.run(&input(), || async {
            ran.set(true);
            MasterActionRunOutput {
                ok: true,
                error: None,
                result: Value::Null,
                receipt: None,
            }
        }))
        .expect("runtime");
        assert!(!ran.get(), "the action must not run unmirrored");
        if let Ok(result) = outcome {
            assert!(!result.succeeded);
        }
    }
}
