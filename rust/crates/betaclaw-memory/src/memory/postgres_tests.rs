use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::json;

/// The recorded work of the fake pool.
#[derive(Default)]
struct FakeState {
    statements: Mutex<Vec<PgStatement>>,
    releases: AtomicUsize,
}

/// The scripted answer of one statement: a result or the failure the driver
/// would report, which the provider converts to `MemoryError::Storage`.
type Reply = Box<dyn Fn(&PgStatement) -> Result<PgQueryResult, PgError> + Send + Sync>;

struct FakeSession {
    state: Arc<FakeState>,
    reply: Arc<Reply>,
}

impl PgSession for FakeSession {
    fn query<'a>(
        &'a self,
        statement: PgStatement,
    ) -> BoxFuture<'a, Result<PgQueryResult, PgError>> {
        let state = Arc::clone(&self.state);
        let reply = Arc::clone(&self.reply);
        Box::pin(async move {
            let result = reply(&statement);
            state
                .statements
                .lock()
                .expect("statement log")
                .push(statement);
            result
        })
    }

    fn release(&self) {
        self.state.releases.fetch_add(1, Ordering::SeqCst);
    }
}

/// A pool that records every statement and answers from a script.
struct FakeExecutor {
    state: Arc<FakeState>,
    reply: Arc<Reply>,
}

impl FakeExecutor {
    fn new(
        reply: impl Fn(&PgStatement) -> Result<PgQueryResult, PgError> + Send + Sync + 'static,
    ) -> Self {
        Self {
            state: Arc::new(FakeState::default()),
            reply: Arc::new(Box::new(reply)),
        }
    }

    /// Answers every statement with an empty result.
    fn empty() -> Self {
        Self::new(|_| Ok(PgQueryResult::empty()))
    }

    fn statements(&self) -> Vec<PgStatement> {
        self.state.statements.lock().expect("statement log").clone()
    }

    fn releases(&self) -> usize {
        self.state.releases.load(Ordering::SeqCst)
    }

    /// Every statement that carries data, i.e. without `BEGIN`, `COMMIT`,
    /// `ROLLBACK` and the scope call.
    fn data(&self) -> Vec<PgStatement> {
        self.statements()
            .into_iter()
            .filter(|statement| !is_control(&statement.sql))
            .collect()
    }

    /// The data statements with collapsed whitespace, for the contract
    /// comparisons of deviation 9.
    fn sql(&self) -> Vec<String> {
        self.data()
            .iter()
            .map(|statement| normalized(&statement.sql))
            .collect()
    }
}

impl PgExecutor for FakeExecutor {
    fn connect<'a>(&'a self) -> BoxFuture<'a, Result<Arc<dyn PgSession>, PgError>> {
        let state = Arc::clone(&self.state);
        let reply = Arc::clone(&self.reply);
        Box::pin(async move { Ok(Arc::new(FakeSession { state, reply }) as Arc<dyn PgSession>) })
    }

    fn query<'a>(
        &'a self,
        statement: PgStatement,
    ) -> BoxFuture<'a, Result<PgQueryResult, PgError>> {
        let state = Arc::clone(&self.state);
        let reply = Arc::clone(&self.reply);
        Box::pin(async move {
            let result = reply(&statement);
            state
                .statements
                .lock()
                .expect("statement log")
                .push(statement);
            result
        })
    }
}

/// A pool that cannot hand out a connection at all.
struct FailingExecutor;

impl PgExecutor for FailingExecutor {
    fn connect<'a>(&'a self) -> BoxFuture<'a, Result<Arc<dyn PgSession>, PgError>> {
        Box::pin(async { Err(PgError::new("connection refused")) })
    }

    fn query<'a>(
        &'a self,
        _statement: PgStatement,
    ) -> BoxFuture<'a, Result<PgQueryResult, PgError>> {
        Box::pin(async { Err(PgError::new("connection refused")) })
    }
}

fn is_control(sql: &str) -> bool {
    sql == SQL_BEGIN || sql == SQL_COMMIT || sql == SQL_ROLLBACK || sql == SQL_SET_SCOPE
}

/// The comparison form of deviation 9: the SQL is compared token for token
/// with collapsed whitespace.
fn normalized(sql: &str) -> String {
    sql.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn row(value: Value) -> PgRow {
    match value {
        Value::Object(map) => map,
        other => panic!("a fixture row must be an object: {other}"),
    }
}

fn rows(values: Vec<Value>) -> PgQueryResult {
    PgQueryResult::from_rows(values.into_iter().map(row).collect())
}

fn affected(row_count: i64) -> PgQueryResult {
    PgQueryResult::affected(row_count)
}

/// `memoryRow()` of `tests/unit/memory/postgres-memory-client.test.ts:30-50`.
fn memory_row() -> Value {
    json!({
        "id": "memory-1",
        "user_id": "user-a",
        "persona_id": "assistant",
        "workspace_id": "workspace-a",
        "memory_type": "fact",
        "content": "A saved fact",
        "importance": 3,
        "confidence": 0.7,
        "lifecycle_status": "confirmed",
        "version": 2,
        "metadata": {"source": "test"},
        "idempotency_key": null,
        "legacy_provider": null,
        "legacy_provider_id": null,
        "created_at": "2026-10-01T00:00:00.000Z",
        "updated_at": "2026-10-02T00:00:00.000Z",
    })
}

fn scope() -> MemoryScope {
    MemoryScope {
        user_id: "user-a".to_string(),
        persona_id: "assistant".to_string(),
        workspace_id: Some("workspace-a".to_string()),
    }
}

fn metadata(entries: Vec<(&str, Value)>) -> MemoryMetadata {
    entries
        .into_iter()
        .map(|(key, value)| (key.to_string(), value))
        .collect()
}

fn memory_input(content: &str, metadata: MemoryMetadata) -> MemoryInput {
    MemoryInput {
        user_id: "user-a".to_string(),
        persona_id: "assistant".to_string(),
        workspace_id: Some("workspace-a".to_string()),
        content: content.to_string(),
        metadata,
    }
}

fn search_input(query: &str, limit: i64) -> MemorySearchInput {
    MemorySearchInput {
        user_id: "user-a".to_string(),
        persona_id: "assistant".to_string(),
        workspace_id: Some("workspace-a".to_string()),
        query: query.to_string(),
        limit,
        filters: None,
    }
}

fn list_input(
    query: Option<&str>,
    node_type: Option<&str>,
    page: i64,
    page_size: i64,
) -> MemoryListInput {
    MemoryListInput {
        user_id: "user-a".to_string(),
        persona_id: Some("assistant".to_string()),
        workspace_id: Some("workspace-a".to_string()),
        page,
        page_size,
        query: query.map(str::to_string),
        node_type: node_type.map(str::to_string),
    }
}

fn text(value: &str) -> PgValue {
    PgValue::Text(value.to_string())
}

/// `postgresMemoryClient.ts:196-202`.
const INSERT_SQL: &str = "INSERT INTO world_model_memory_items (id, user_id, persona_id, \
workspace_id, memory_type, content, importance, confidence, lifecycle_status, version, metadata, \
idempotency_key, legacy_provider, legacy_provider_id, source_observation_id) \
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15) ON CONFLICT DO NOTHING \
RETURNING id";

/// `postgresMemoryClient.ts:314-325`.
const LEXICAL_SQL: &str = "SELECT id, user_id, persona_id, workspace_id, memory_type, content, \
importance, confidence, lifecycle_status, version, metadata, idempotency_key, legacy_provider, \
legacy_provider_id, created_at, updated_at FROM world_model_memory_items WHERE user_id = $1 AND \
persona_id = $2 AND workspace_id = $3 AND deleted_at IS NULL AND lifecycle_status IN ('new', \
'confirmed') AND ($4 = '' OR content ILIKE '%' || $4 || '%' OR to_tsvector('simple', content) @@ \
plainto_tsquery('simple', $4)) ORDER BY updated_at DESC LIMIT $5";

const METADATA_JSON: &str = "{\"type\":\" preference \",\"importance\":8.7,\"confidence\":-2,\
\"version\":0,\"idempotencyKey\":\"stable-key\",\"legacyProvider\":\" mem0 \",\
\"legacyMem0Id\":\" legacy-1 \",\"source_observation_id\":\" observation-1 \"}";

#[tokio::test]
async fn add_memory_writes_the_row_and_the_history_row_in_one_scoped_transaction() {
    let executor = Arc::new(FakeExecutor::new(|statement| {
        if statement.sql == SQL_ADD_MEMORY_INSERT {
            return Ok(rows(vec![json!({ "id": "memory-created" })]));
        }
        Ok(PgQueryResult::empty())
    }));
    let client = PostgresMemoryClient::new(executor.clone());

    let result = client
        .add_memory(&memory_input(
            "Saved content",
            metadata(vec![
                ("type", json!(" preference ")),
                ("importance", json!(8.7)),
                ("confidence", json!(-2)),
                ("version", json!(0)),
                ("idempotencyKey", json!("stable-key")),
                ("legacyProvider", json!(" mem0 ")),
                ("legacyMem0Id", json!(" legacy-1 ")),
                ("source_observation_id", json!(" observation-1 ")),
            ]),
        ))
        .await
        .expect("insert");

    assert!(result.created);
    assert_eq!(result.id.as_deref(), Some("memory-created"));

    // `BEGIN` → `world_model_set_scope` → work → `COMMIT` on one connection.
    let sequence: Vec<String> = executor
        .statements()
        .iter()
        .map(|statement| normalized(&statement.sql))
        .collect();
    assert_eq!(
        sequence,
        vec![
            "BEGIN".to_string(),
            normalized(SQL_SET_SCOPE),
            normalized(SQL_ADD_MEMORY_IDEMPOTENCY),
            normalized(SQL_ADD_MEMORY_LEGACY),
            INSERT_SQL.to_string(),
            normalized(SQL_INSERT_HISTORY_CREATE),
            "COMMIT".to_string(),
        ]
    );
    assert_eq!(executor.releases(), 1);

    let statements = executor.statements();
    assert_eq!(
        statements[1].params,
        vec![text("user-a"), text("assistant"), text("workspace-a")]
    );
    assert_eq!(
        statements[2].params,
        vec![
            text("user-a"),
            text("assistant"),
            text("workspace-a"),
            text("stable-key"),
        ],
        "the idempotency pre-check binds the trimmed key"
    );
    assert_eq!(
        statements[3].params,
        vec![
            text("user-a"),
            text("assistant"),
            text("workspace-a"),
            text("mem0"),
            text("legacy-1"),
        ]
    );

    let insert = &statements[4];
    let id = match &insert.params[0] {
        PgValue::Text(id) => id.clone(),
        other => panic!("$1 must be the generated uuid: {other:?}"),
    };
    assert_eq!(
        Uuid::parse_str(&id).expect("a v4 uuid").get_version_num(),
        4
    );
    assert_eq!(
        insert.params[1..],
        [
            text("user-a"),
            text("assistant"),
            text("workspace-a"),
            text("preference"),
            text("Saved content"),
            PgValue::Int64(5),
            PgValue::Float64(0.1),
            text("new"),
            PgValue::Int64(1),
            text(METADATA_JSON),
            text("stable-key"),
            text("mem0"),
            text("legacy-1"),
            text("observation-1"),
        ]
    );

    let history = &statements[5];
    assert_eq!(history.sql, SQL_INSERT_HISTORY_CREATE);
    assert_eq!(
        history.params,
        vec![
            text(&id),
            text("user-a"),
            text("assistant"),
            text("workspace-a"),
            PgValue::Int64(1),
            text("Saved content"),
            text(METADATA_JSON),
        ]
    );
}

/// A pool whose `INSERT` returns one canonical row and whose other
/// statements return empty results — the happy path of `addMemory`.
fn insert_executor() -> Arc<FakeExecutor> {
    Arc::new(FakeExecutor::new(|statement| {
        if statement.sql == SQL_ADD_MEMORY_INSERT {
            return Ok(rows(vec![json!({ "id": "memory-created" })]));
        }
        Ok(PgQueryResult::empty())
    }))
}

#[tokio::test]
async fn add_memory_returns_the_existing_row_for_an_idempotent_duplicate() {
    let executor = Arc::new(FakeExecutor::new(|statement| {
        if statement.sql == SQL_ADD_MEMORY_IDEMPOTENCY {
            return Ok(rows(vec![json!({ "id": "existing-id" })]));
        }
        Ok(PgQueryResult::empty())
    }));
    let client = PostgresMemoryClient::new(executor.clone());

    let result = client
        .add_memory(&memory_input(
            "duplicate",
            metadata(vec![("idempotencyKey", json!("same-key"))]),
        ))
        .await
        .expect("duplicate");

    assert!(!result.created);
    assert_eq!(result.id.as_deref(), Some("existing-id"));
    assert_eq!(executor.data().len(), 1, "no insert is attempted");
    assert_eq!(
        executor.statements().last().expect("last statement").sql,
        SQL_COMMIT
    );
}

#[tokio::test]
async fn add_memory_deduplicates_a_legacy_provider_id() {
    let executor = Arc::new(FakeExecutor::new(|statement| {
        if statement.sql == SQL_ADD_MEMORY_LEGACY {
            return Ok(rows(vec![json!({ "id": "legacy" })]));
        }
        Ok(PgQueryResult::empty())
    }));
    let client = PostgresMemoryClient::new(executor.clone());

    let result = client
        .add_memory(&memory_input(
            "legacy duplicate",
            metadata(vec![
                ("legacyProvider", json!("mem0")),
                ("legacyProviderId", json!("legacy-id")),
            ]),
        ))
        .await
        .expect("legacy");

    assert!(!result.created);
    assert_eq!(result.id.as_deref(), Some("legacy"));
    assert_eq!(executor.data().len(), 1);
}

#[tokio::test]
async fn add_memory_resolves_an_insert_conflict_and_rejects_an_unknown_one() {
    let executor = Arc::new(FakeExecutor::new(|statement| {
        if statement.sql == SQL_ADD_MEMORY_CONFLICT {
            return Ok(rows(vec![json!({ "id": "race-winner" })]));
        }
        Ok(PgQueryResult::empty())
    }));
    let client = PostgresMemoryClient::new(executor.clone());

    let result = client
        .add_memory(&memory_input(
            "concurrent duplicate",
            metadata(vec![("idempotencyKey", json!("race-key"))]),
        ))
        .await
        .expect("conflict");

    assert!(!result.created);
    assert_eq!(result.id.as_deref(), Some("race-winner"));
    assert_eq!(
        executor.sql(),
        vec![
            normalized(SQL_ADD_MEMORY_IDEMPOTENCY),
            INSERT_SQL.to_string(),
            normalized(SQL_ADD_MEMORY_CONFLICT),
        ]
    );
    assert_eq!(
        executor.data()[2].params,
        vec![
            text("user-a"),
            text("assistant"),
            text("workspace-a"),
            text("race-key"),
            PgValue::Null,
            PgValue::Null,
        ],
        "`$4::text IS NOT NULL` needs a real NULL, not an omitted parameter"
    );
    assert_eq!(executor.releases(), 1);

    // An insert that returned no row and a conflict lookup that found none.
    let executor = Arc::new(FakeExecutor::empty());
    let client = PostgresMemoryClient::new(executor.clone());
    let error = client
        .add_memory(&memory_input("unknown conflict", MemoryMetadata::new()))
        .await
        .expect_err("conflict");

    assert_eq!(error.to_string(), UNKNOWN_INSERT_CONFLICT);
    assert_eq!(
        executor.statements().last().expect("last statement").sql,
        SQL_ROLLBACK
    );
    assert_eq!(executor.releases(), 1);
}

#[tokio::test]
async fn the_scope_statement_carries_the_normalized_tenant_triple() {
    let executor = insert_executor();
    let client = PostgresMemoryClient::new(executor.clone());
    client
        .add_memory(&MemoryInput {
            user_id: " user-a ".to_string(),
            persona_id: " assistant ".to_string(),
            workspace_id: None,
            content: "c".to_string(),
            metadata: metadata(vec![("workspaceId", json!(" workspace-from-metadata "))]),
        })
        .await
        .expect("insert");

    let statements = executor.statements();
    assert_eq!(statements[0].sql, SQL_BEGIN);
    assert_eq!(statements[1].sql, SQL_SET_SCOPE);
    assert_eq!(
        statements[1].params,
        vec![
            text("user-a"),
            text("assistant"),
            text("workspace-from-metadata"),
        ]
    );

    // Without a workspace anywhere the triple carries the empty string that
    // `normalizedScope` fills in (`db.ts:34`).
    let executor = insert_executor();
    let client = PostgresMemoryClient::new(executor.clone());
    client
        .add_memory(&MemoryInput {
            user_id: "user-a".to_string(),
            persona_id: "assistant".to_string(),
            workspace_id: None,
            content: "c".to_string(),
            metadata: MemoryMetadata::new(),
        })
        .await
        .expect("insert");
    assert_eq!(
        executor.statements()[1].params,
        vec![text("user-a"), text("assistant"), text("")]
    );
}

#[tokio::test]
async fn search_memories_uses_the_lexical_statement_and_nullable_scores() {
    let executor = Arc::new(FakeExecutor::new(|_| Ok(rows(vec![memory_row()]))));
    let client = PostgresMemoryClient::new(executor.clone());

    let hits = client
        .search_memories(&search_input("  coffee  ", 10))
        .await
        .expect("search");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, "memory-1");
    assert_eq!(hits[0].content, "A saved fact");
    assert_eq!(hits[0].score, Some(0.5));

    assert_eq!(executor.sql(), vec![LEXICAL_SQL.to_string()]);
    assert_eq!(
        executor.data()[0].params,
        vec![
            text("user-a"),
            text("assistant"),
            text("workspace-a"),
            text("coffee"),
            PgValue::Int64(10),
        ]
    );

    // A blank query is bound as `''` and reported without a score (`:328`),
    // and `safePageSize(0)` is 1.
    let executor = Arc::new(FakeExecutor::new(|_| Ok(rows(vec![memory_row()]))));
    let client = PostgresMemoryClient::new(executor.clone());
    let hits = client
        .search_memories(&search_input("  ", 0))
        .await
        .expect("search");
    assert_eq!(hits[0].score, None);
    assert_eq!(
        executor.data()[0].params,
        vec![
            text("user-a"),
            text("assistant"),
            text("workspace-a"),
            text(""),
            PgValue::Int64(1),
        ]
    );
}

#[test]
fn the_pagination_clamps_follow_the_source() {
    assert_eq!(safe_page(0.0), 1);
    assert_eq!(safe_page(-4.0), 1);
    assert_eq!(safe_page(f64::NAN), 1);
    assert_eq!(safe_page(3.0), 3);
    assert_eq!(safe_page_size(500.0), 200);
    assert_eq!(safe_page_size(0.0), 1);
    assert_eq!(safe_page_size(f64::NAN), 50);
    assert_eq!(safe_page_size(f64::INFINITY), 50);
}

#[tokio::test]
async fn list_memories_applies_the_trimmed_filters_and_clamps_the_page() {
    let executor = Arc::new(FakeExecutor::new(|statement| {
        if statement.sql.starts_with("SELECT count(*)::text AS count") {
            return Ok(rows(vec![json!({ "count": "2" })]));
        }
        if statement.sql.contains("ORDER BY updated_at DESC, id ASC") {
            return Ok(rows(vec![memory_row()]));
        }
        Ok(PgQueryResult::empty())
    }));
    let client = PostgresMemoryClient::new(executor.clone());

    let result = client
        .list_memories(&list_input(Some(" coffee "), Some(" fact "), 0, 500))
        .await
        .expect("list");

    assert_eq!(result.total, 2);
    assert_eq!(result.page, 1);
    assert_eq!(result.page_size, 200);
    assert_eq!(result.memories.len(), 1);
    assert_eq!(result.memories[0].id, "memory-1");
    assert_eq!(result.memories[0].score, None);

    assert_eq!(
        executor.sql()[0],
        "SELECT count(*)::text AS count FROM world_model_memory_items WHERE user_id = $1 AND \
persona_id = $2 AND workspace_id = $3 AND deleted_at IS NULL AND content ILIKE '%' || $4 || \
'%' AND memory_type = $5"
    );
    assert!(
        executor.sql()[1].ends_with("ORDER BY updated_at DESC, id ASC OFFSET $6 LIMIT $7"),
        "{}",
        executor.sql()[1]
    );

    // Deviation 2: the count statement carries the parameters it had at call
    // time, the page statement the extended list.
    assert_eq!(
        executor.data()[0].params,
        vec![
            text("user-a"),
            text("assistant"),
            text("workspace-a"),
            text("coffee"),
            text("fact"),
        ]
    );
    assert_eq!(
        executor.data()[1].params,
        vec![
            text("user-a"),
            text("assistant"),
            text("workspace-a"),
            text("coffee"),
            text("fact"),
            PgValue::Int64(0),
            PgValue::Int64(200),
        ]
    );

    // Each statement is its own scoped transaction (`db.ts:107-110`).
    let statements = executor.statements();
    assert_eq!(statements.len(), 8);
    for index in [1usize, 5] {
        assert_eq!(statements[index].sql, SQL_SET_SCOPE);
        assert_eq!(
            statements[index].params,
            vec![text("user-a"), text("assistant"), text("workspace-a")]
        );
    }
    assert_eq!(executor.releases(), 2);
}

#[tokio::test]
async fn list_memories_uses_the_empty_defaults_of_the_source() {
    let executor = Arc::new(FakeExecutor::empty());
    let client = PostgresMemoryClient::new(executor.clone());

    let result = client
        .list_memories(&MemoryListInput {
            user_id: "user-a".to_string(),
            persona_id: None,
            workspace_id: None,
            page: 1,
            page_size: 50,
            query: None,
            node_type: None,
        })
        .await
        .expect("list");

    assert_eq!(result.total, 0);
    assert_eq!(result.page, 1);
    assert_eq!(result.page_size, 50);
    assert_eq!(
        executor.data()[0].params,
        vec![text("user-a"), text(""), text("")]
    );
    assert_eq!(
        executor.data()[1].params,
        vec![
            text("user-a"),
            text(""),
            text(""),
            PgValue::Int64(0),
            PgValue::Int64(50),
        ],
        "without optional filters `next` stays 4, so the offset is $4"
    );
    assert!(executor.sql()[1].ends_with("ORDER BY updated_at DESC, id ASC OFFSET $4 LIMIT $5"));
}

#[tokio::test]
async fn get_memory_reads_scoped_and_unscoped_rows() {
    let executor = Arc::new(FakeExecutor::new(|_| Ok(rows(vec![memory_row()]))));
    let client = PostgresMemoryClient::new(executor.clone());

    let record = client
        .get_memory("memory-1", Some(&scope()))
        .await
        .expect("get")
        .expect("row");
    assert_eq!(record.id, "memory-1");
    assert_eq!(record.content, "A saved fact");
    assert_eq!(
        record.created_at.as_deref(),
        Some("2026-10-01T00:00:00.000Z")
    );
    assert_eq!(
        record.updated_at.as_deref(),
        Some("2026-10-02T00:00:00.000Z")
    );
    assert_eq!(record.metadata.get("type"), Some(&json!("fact")));
    assert_eq!(record.metadata.get("source"), Some(&json!("test")));
    assert_eq!(
        record.metadata.get("memoryProvider"),
        Some(&json!("postgres"))
    );
    assert_eq!(record.metadata.get("memoryId"), Some(&json!("memory-1")));
    assert_eq!(
        record.metadata.get("workspaceId"),
        Some(&json!("workspace-a"))
    );
    assert_eq!(
        record.metadata.get("lastVerified"),
        Some(&json!("2026-10-02T00:00:00.000Z"))
    );

    let statements = executor.statements();
    assert_eq!(statements.len(), 4);
    assert_eq!(statements[0].sql, SQL_BEGIN);
    assert_eq!(statements[1].sql, SQL_SET_SCOPE);
    assert_eq!(
        statements[2].params,
        vec![
            text("memory-1"),
            text("user-a"),
            text("assistant"),
            text("workspace-a"),
        ]
    );
    assert!(normalized(&statements[2].sql)
        .contains("WHERE id = $1 AND user_id = $2 AND persona_id = $3 AND workspace_id = $4"));
    assert_eq!(statements[3].sql, SQL_COMMIT);

    // No scope: `pool.query` — no `BEGIN`, no scope call.
    let executor = Arc::new(FakeExecutor::empty());
    let client = PostgresMemoryClient::new(executor.clone());
    assert!(client
        .get_memory("missing", None)
        .await
        .expect("get")
        .is_none());

    let statements = executor.statements();
    assert_eq!(statements.len(), 1);
    assert_eq!(statements[0].params, vec![text("missing")]);
    assert!(!normalized(&statements[0].sql).contains("AND user_id"));
    assert_eq!(executor.releases(), 0, "the pool owns the connection");
}

#[tokio::test]
async fn get_memory_history_maps_scoped_and_unscoped_rows() {
    let history_row = json!({
        "action": "update",
        "version": "3",
        "content": "Updated fact",
        "metadata": {"source": "import"},
        "created_at": "2026-10-03T00:00:00.000Z",
    });
    let executor = Arc::new(FakeExecutor::new(move |_| {
        Ok(rows(vec![history_row.clone()]))
    }));
    let client = PostgresMemoryClient::new(executor.clone());

    let entries = client
        .get_memory_history("memory-1", Some(&scope()))
        .await
        .expect("history");
    assert_eq!(entries.len(), 1);
    let entry = &entries[0];
    assert_eq!(entry.action, "update");
    assert_eq!(entry.content.as_deref(), Some("Updated fact"));
    assert_eq!(entry.timestamp.as_deref(), Some("2026-10-03T00:00:00.000Z"));
    assert_eq!(entry.metadata.get("source"), Some(&json!("import")));
    assert_eq!(entry.metadata.get("version"), Some(&json!(3)));
    assert_eq!(entry.raw.get("action"), Some(&json!("update")));
    assert_eq!(entry.raw.get("version"), Some(&json!(3)));
    assert_eq!(entry.raw.get("content"), Some(&json!("Updated fact")));
    assert_eq!(
        entry.raw.get("metadata"),
        Some(&json!({"source": "import"}))
    );

    let statements = executor.statements();
    assert_eq!(
        statements[2].params,
        vec![
            text("memory-1"),
            text("user-a"),
            text("assistant"),
            text("workspace-a"),
        ]
    );
    assert!(normalized(&statements[2].sql).ends_with("ORDER BY version ASC, created_at ASC"));

    // Unscoped, the clause disappears and `pool.query` runs it directly.
    let executor = Arc::new(FakeExecutor::empty());
    let client = PostgresMemoryClient::new(executor.clone());
    assert!(client
        .get_memory_history("memory-1", None)
        .await
        .expect("history")
        .is_empty());
    let statements = executor.statements();
    assert_eq!(statements.len(), 1);
    assert_eq!(statements[0].params, vec![text("memory-1")]);
    assert!(!normalized(&statements[0].sql).contains("AND user_id"));
}

#[tokio::test]
async fn update_memory_preserves_the_canonical_defaults_and_writes_a_new_version() {
    let executor = Arc::new(FakeExecutor::new(|statement| {
        if statement.sql == SQL_SELECT_MEMORY_ITEM_FOR_UPDATE {
            return Ok(rows(vec![memory_row()]));
        }
        if statement.sql == SQL_VERIFY_MEMORY_VERSION {
            return Ok(affected(1));
        }
        Ok(PgQueryResult::empty())
    }));
    let client = PostgresMemoryClient::new(executor.clone());

    client
        .update_memory(
            "memory-1",
            &memory_input("Revised fact", MemoryMetadata::new()),
            Some(&scope()),
        )
        .await
        .expect("update");

    assert_eq!(
        executor.sql(),
        vec![
            normalized(SQL_SELECT_MEMORY_ITEM_FOR_UPDATE),
            normalized(SQL_UPDATE_MEMORY_ITEM),
            normalized(SQL_VERIFY_MEMORY_VERSION),
            normalized(SQL_INSERT_HISTORY_UPDATE),
        ]
    );
    assert_eq!(
            executor.data()[1].params,
            vec![
                text("fact"),
                text("Revised fact"),
                PgValue::Int64(3),
                PgValue::Float64(0.7),
                text("confirmed"),
                PgValue::Int64(3),
                text("{}"),
                text("memory-1"),
                PgValue::Int64(2),
            ],
            "an empty metadata bag keeps the stored columns and an absent expectedVersion reads the stored version"
        );
    assert_eq!(
        executor.data()[2].params,
        vec![
            text("memory-1"),
            text("user-a"),
            text("assistant"),
            text("workspace-a"),
            PgValue::Int64(3),
        ]
    );
    assert_eq!(
        executor.data()[3].params,
        vec![
            text("memory-1"),
            text("user-a"),
            text("assistant"),
            text("workspace-a"),
            PgValue::Int64(3),
            text("Revised fact"),
            text("{}"),
        ]
    );
    assert_eq!(executor.releases(), 1);
}

#[tokio::test]
async fn update_memory_strips_the_expected_version_and_rejects_stale_ones() {
    // A stale expectation fails before any write.
    let executor = Arc::new(FakeExecutor::new(|statement| {
        if statement.sql == SQL_SELECT_MEMORY_ITEM_FOR_UPDATE {
            return Ok(rows(vec![memory_row()]));
        }
        Ok(PgQueryResult::empty())
    }));
    let client = PostgresMemoryClient::new(executor.clone());
    let error = client
        .update_memory(
            "memory-1",
            &memory_input("revised", metadata(vec![("expectedVersion", json!(9))])),
            Some(&scope()),
        )
        .await
        .expect_err("conflict");

    assert_eq!(error.version_conflict(), Some(2));
    assert_eq!(executor.data().len(), 1);
    assert_eq!(
        executor.statements().last().expect("last statement").sql,
        SQL_ROLLBACK
    );
    assert_eq!(executor.releases(), 1);

    // A missing row is reported before the version check (`:438-439`).
    let executor = Arc::new(FakeExecutor::empty());
    let client = PostgresMemoryClient::new(executor.clone());
    let error = client
        .update_memory(
            "missing",
            &memory_input("revised", MemoryMetadata::new()),
            Some(&scope()),
        )
        .await
        .expect_err("not found");
    assert_eq!(error.to_string(), "Memory node not found: missing");

    // The metadata that is written has no `expectedVersion` key (`:458-459`).
    let executor = Arc::new(FakeExecutor::new(|statement| {
        if statement.sql == SQL_SELECT_MEMORY_ITEM_FOR_UPDATE {
            return Ok(rows(vec![memory_row()]));
        }
        if statement.sql == SQL_VERIFY_MEMORY_VERSION {
            return Ok(affected(1));
        }
        Ok(PgQueryResult::empty())
    }));
    let client = PostgresMemoryClient::new(executor.clone());
    client
        .update_memory(
            "memory-1",
            &memory_input(
                "revised",
                metadata(vec![
                    ("source", json!("import")),
                    ("expectedVersion", json!(2)),
                ]),
            ),
            Some(&scope()),
        )
        .await
        .expect("update");
    assert_eq!(
        executor.data()[1].params[6],
        text("{\"source\":\"import\"}")
    );
    assert_eq!(executor.data()[1].params[8], PgValue::Int64(2));
}

#[tokio::test]
async fn update_memory_reports_a_lost_optimistic_race() {
    let executor = Arc::new(FakeExecutor::new(|statement| {
        if statement.sql == SQL_SELECT_MEMORY_ITEM_FOR_UPDATE {
            return Ok(rows(vec![memory_row()]));
        }
        if statement.sql == SQL_VERIFY_MEMORY_VERSION {
            return Ok(affected(0));
        }
        Ok(PgQueryResult::empty())
    }));
    let client = PostgresMemoryClient::new(executor.clone());

    let error = client
        .update_memory(
            "memory-1",
            &memory_input("revised", metadata(vec![("expectedVersion", json!(2))])),
            Some(&scope()),
        )
        .await
        .expect_err("conflict");

    assert_eq!(error.version_conflict(), Some(2));
    assert_eq!(
        executor.data().len(),
        3,
        "the history row of :486-499 is not reached"
    );
}

fn filter_input(workspace_id: Option<&str>) -> MemoryDeleteByFilterInput {
    MemoryDeleteByFilterInput {
        user_id: "user-a".to_string(),
        persona_id: "assistant".to_string(),
        workspace_id: workspace_id.map(str::to_string),
    }
}

#[tokio::test]
async fn delete_memory_requires_a_scope_and_removes_the_vector() {
    let executor = Arc::new(FakeExecutor::empty());
    let client = PostgresMemoryClient::new(executor.clone());
    let error = client
        .delete_memory("memory-1", None)
        .await
        .expect_err("scope");
    assert_eq!(error.to_string(), SCOPED_DELETION_REQUIRED);
    assert!(
        executor.statements().is_empty(),
        "the guard of :505-507 runs before any statement"
    );

    let executor = Arc::new(FakeExecutor::empty());
    let client = PostgresMemoryClient::new(executor.clone());
    let error = client
        .delete_memory("missing", Some(&scope()))
        .await
        .expect_err("not found");
    assert_eq!(error.to_string(), "Memory node not found: missing");
    assert_eq!(executor.data().len(), 1);
    assert_eq!(
        executor.statements().last().expect("last statement").sql,
        SQL_ROLLBACK
    );

    let executor = Arc::new(FakeExecutor::new(|statement| {
        if statement.sql == SQL_SELECT_MEMORY_ITEM_FOR_UPDATE {
            return Ok(rows(vec![memory_row()]));
        }
        Ok(PgQueryResult::empty())
    }));
    let client = PostgresMemoryClient::new(executor.clone());
    client
        .delete_memory("memory-1", Some(&scope()))
        .await
        .expect("delete");

    assert_eq!(
        executor.sql(),
        vec![
            normalized(SQL_SELECT_MEMORY_ITEM_FOR_UPDATE),
            normalized(SQL_SOFT_DELETE_MEMORY_ITEM),
            normalized(SQL_INSERT_HISTORY_DELETE),
            normalized(SQL_DELETE_EMBEDDING_BY_TARGET),
        ]
    );
    let deleted = "{\"source\":\"test\",\"lifecycleStatus\":\"deleted\",\"version\":3}";
    assert_eq!(
        executor.data()[1].params,
        vec![
            PgValue::Int64(3),
            text(deleted),
            text("memory-1"),
            text("user-a"),
            text("assistant"),
            text("workspace-a"),
        ]
    );
    assert_eq!(
        executor.data()[2].params,
        vec![
            text("memory-1"),
            text("user-a"),
            text("assistant"),
            text("workspace-a"),
            PgValue::Int64(3),
            text("A saved fact"),
            text(deleted),
        ]
    );
    assert_eq!(
        executor.data()[3].params,
        vec![
            text("memory-1"),
            text("user-a"),
            text("assistant"),
            text("workspace-a"),
        ]
    );
    assert_eq!(executor.releases(), 1);
}

#[tokio::test]
async fn delete_memories_by_filter_writes_history_per_row_and_skips_empty_scopes() {
    let executor = Arc::new(FakeExecutor::new(|statement| {
        if statement.sql == SQL_SELECT_MEMORY_ITEMS_IN_SCOPE_FOR_UPDATE {
            return Ok(rows(vec![
                memory_row(),
                json!({
                    "id": "memory-2",
                    "version": 4,
                    "content": "second",
                    "metadata": {},
                }),
            ]));
        }
        Ok(PgQueryResult::empty())
    }));
    let client = PostgresMemoryClient::new(executor.clone());

    let deleted = client
        .delete_memories_by_filter(&filter_input(Some("workspace-a")))
        .await
        .expect("delete");

    assert_eq!(deleted, 2);
    assert_eq!(
        executor.data().len(),
        6,
        "one read, two writes each, one cleanup"
    );
    assert_eq!(
        executor.data()[0].sql,
        SQL_SELECT_MEMORY_ITEMS_IN_SCOPE_FOR_UPDATE
    );
    assert_eq!(executor.data()[1].params[0], PgValue::Int64(3));
    assert_eq!(executor.data()[3].params[0], PgValue::Int64(5));
    assert_eq!(executor.data()[5].sql, SQL_DELETE_EMBEDDINGS_IN_SCOPE);
    assert_eq!(
        executor.data()[5].params,
        vec![text("user-a"), text("assistant"), text("workspace-a")]
    );
    assert_eq!(
        executor
            .sql()
            .iter()
            .filter(|sql| sql.as_str() == normalized(SQL_DELETE_EMBEDDINGS_IN_SCOPE))
            .count(),
        1,
        "the cleanup runs once for the whole scope, not per row"
    );

    // An empty scope does not touch the embeddings at all (`:622`).
    let executor = Arc::new(FakeExecutor::empty());
    let client = PostgresMemoryClient::new(executor.clone());
    let deleted = client
        .delete_memories_by_filter(&filter_input(None))
        .await
        .expect("delete");
    assert_eq!(deleted, 0);
    assert_eq!(executor.data().len(), 1);
}

#[tokio::test]
async fn count_memories_guards_the_user_id_and_switches_the_scope() {
    let executor = Arc::new(FakeExecutor::new(|_| {
        Ok(rows(vec![json!({ "count": "7" })]))
    }));
    let client = PostgresMemoryClient::new(executor.clone());

    assert_eq!(
        client
            .count_memories(&MemoryCountInput {
                user_id: Some("  ".to_string()),
                persona_id: None,
                workspace_id: None,
            })
            .await
            .expect("count"),
        0
    );
    assert!(
        executor.statements().is_empty(),
        "a blank id does not reach the database (`:637-638`)"
    );

    assert_eq!(
        client
            .count_memories(&MemoryCountInput {
                user_id: Some("user-a".to_string()),
                persona_id: Some(" assistant ".to_string()),
                workspace_id: Some("workspace-a".to_string()),
            })
            .await
            .expect("count"),
        7
    );
    let statements = executor.statements();
    assert_eq!(statements[0].sql, SQL_BEGIN);
    assert_eq!(statements[1].sql, SQL_SET_SCOPE);
    assert_eq!(
        statements[1].params,
        vec![text("user-a"), text("assistant"), text("workspace-a")]
    );
    assert_eq!(statements[2].sql, SQL_COUNT_MEMORY_ITEMS);
    assert_eq!(
        statements[2].params,
        vec![text("user-a"), text("assistant"), text("workspace-a")]
    );
    assert_eq!(statements[3].sql, SQL_COMMIT);

    // Without a persona the statement runs unscoped on the pool (`:649`).
    let executor = Arc::new(FakeExecutor::empty());
    let client = PostgresMemoryClient::new(executor.clone());
    assert_eq!(
        client
            .count_memories(&MemoryCountInput {
                user_id: Some("user-a".to_string()),
                persona_id: None,
                workspace_id: None,
            })
            .await
            .expect("count"),
        0
    );
    let statements = executor.statements();
    assert_eq!(statements.len(), 1);
    assert_eq!(statements[0].sql, SQL_COUNT_MEMORY_ITEMS);
    assert_eq!(
        statements[0].params,
        vec![text("user-a"), PgValue::Null, PgValue::Null],
        "`?.trim() || null` sends a real NULL"
    );
}

#[test]
fn row_mapping_reproduces_the_metadata_bag() {
    let stored = json!({
        "id": "memory-1",
        "workspace_id": "workspace-a",
        "memory_type": "fact",
        "content": "A saved fact",
        "importance": 3,
        "confidence": 0.7,
        "lifecycle_status": "confirmed",
        "version": 2,
        "metadata": [],
        "legacy_provider_id": "legacy-1",
        "created_at": "not a timestamp",
        "updated_at": "2026-10-02T00:00:00.000Z",
    });
    let record = to_record(&row(stored), None);

    assert_eq!(record.metadata.get("type"), Some(&json!("fact")));
    assert_eq!(
        record.metadata.get("importance"),
        Some(&json!(3)),
        "an integral number keeps the JavaScript spelling (deviation 6)"
    );
    assert_eq!(record.metadata.get("confidence"), Some(&json!(0.7)));
    assert_eq!(
        record.metadata.get("lifecycleStatus"),
        Some(&json!("confirmed"))
    );
    assert_eq!(record.metadata.get("version"), Some(&json!(2)));
    assert_eq!(
        record.metadata.get("source"),
        Some(&json!("postgres")),
        "an array metadata bag is discarded and the provider label applies"
    );
    assert_eq!(
        record.metadata.get("memoryProvider"),
        Some(&json!("postgres"))
    );
    assert_eq!(record.metadata.get("memoryId"), Some(&json!("memory-1")));
    assert_eq!(
        record.metadata.get("workspaceId"),
        Some(&json!("workspace-a"))
    );
    assert_eq!(
        record.metadata.get("legacyProviderId"),
        Some(&json!("legacy-1"))
    );
    assert_eq!(
        record.metadata.get("lastVerified"),
        Some(&json!("2026-10-02T00:00:00.000Z"))
    );
    let created_at = record.created_at.clone().expect("stamp");
    assert_ne!(created_at, "not a timestamp", "an unparsable stamp is now");
    assert!(created_at.ends_with('Z'), "{created_at}");
    assert_eq!(record.score, None);

    // A stored `source` wins, the two conditional keys disappear when their
    // columns are empty, and the score is carried through.
    let stored = json!({
        "id": "memory-2",
        "workspace_id": "",
        "memory_type": "lesson",
        "content": "c",
        "importance": 1,
        "confidence": 0.1,
        "lifecycle_status": "new",
        "version": 1,
        "metadata": {"source": "import"},
        "legacy_provider_id": null,
        "created_at": "2026-10-01T00:00:00.000Z",
        "updated_at": "2026-10-01T00:00:00.000Z",
    });
    let record = to_record(&row(stored), Some(0.91));
    assert_eq!(record.metadata.get("source"), Some(&json!("import")));
    assert_eq!(record.metadata.get("workspaceId"), None);
    assert_eq!(record.metadata.get("legacyProviderId"), None);
    assert_eq!(record.score, Some(0.91));
    assert_eq!(record.created_at, record.updated_at);
}

#[tokio::test]
async fn a_failing_statement_rolls_back_and_releases_the_connection() {
    let executor = Arc::new(FakeExecutor::new(|statement| {
        if statement.sql == SQL_ADD_MEMORY_INSERT {
            return Err(PgError::new(
                "duplicate key value violates unique constraint",
            ));
        }
        Ok(PgQueryResult::empty())
    }));
    let client = PostgresMemoryClient::new(executor.clone());

    let error = client
        .add_memory(&memory_input("c", MemoryMetadata::new()))
        .await
        .expect_err("insert");

    assert_eq!(
        error.to_string(),
        "duplicate key value violates unique constraint"
    );
    let sequence: Vec<String> = executor
        .statements()
        .iter()
        .map(|statement| normalized(&statement.sql))
        .collect();
    assert_eq!(sequence.last().map(String::as_str), Some("ROLLBACK"));
    assert!(!sequence.iter().any(|sql| sql == "COMMIT"));
    assert_eq!(executor.releases(), 1);

    // A pool that cannot hand out a connection fails before the first
    // statement and asks for no second one.
    let client: PostgresMemoryClient = PostgresMemoryClient::new(Arc::new(FailingExecutor));
    let error = client
        .get_memory("memory-1", Some(&scope()))
        .await
        .expect_err("connect");
    assert_eq!(error.to_string(), "connection refused");
}

#[tokio::test]
async fn an_unconfigured_executor_reports_itself() {
    let client = PostgresMemoryClient::new(Arc::new(UnconfiguredPgExecutor));
    let error = client
        .get_memory("memory-1", None)
        .await
        .expect_err("executor");
    assert_eq!(error.to_string(), UNCONFIGURED_EXECUTOR_MESSAGE);
}

/// Outside any runtime [`drive_sync`] builds a current-thread runtime, which
/// is the path a plain `#[test]` and a blocking gateway thread take.
#[test]
fn the_sync_contract_drives_the_async_methods() {
    let executor = Arc::new(FakeExecutor::new(|_| Ok(rows(vec![memory_row()]))));
    let client = PostgresMemoryClient::new(executor.clone());

    assert_eq!(
        MemoryClient::provider(&client),
        Some(MemoryProviderKind::Postgres)
    );
    let record = MemoryClient::get_memory(&client, "memory-1", None)
        .expect("get")
        .expect("row");
    assert_eq!(record.id, "memory-1");
    assert!(
        MemoryClient::get_memory(&client, "memory-1", Some(&scope()))
            .expect("get")
            .is_some()
    );
    assert_eq!(
        MemoryClient::get_memory_history(&client, "memory-1", None)
            .expect("history")
            .len(),
        1
    );
}

/// A current-thread runtime cannot be blocked: the bridge refuses instead of
/// dead-locking the driver thread.
#[tokio::test(flavor = "current_thread")]
async fn the_sync_bridge_refuses_a_current_thread_runtime() {
    let executor = Arc::new(FakeExecutor::empty());
    let client = PostgresMemoryClient::new(executor.clone());

    let error = MemoryClient::get_memory(&client, "memory-1", None).expect_err("bridge");
    assert_eq!(error.to_string(), SYNC_BRIDGE_MESSAGE);
    assert!(executor.statements().is_empty());
}
