use super::*;
use serde_json::json;

struct TempDir(std::path::PathBuf);

impl TempDir {
    fn new(label: &str) -> Self {
        let unique = uuid::Uuid::new_v4().simple().to_string();
        let path = std::env::temp_dir().join(format!("betaclaw-s5-sqlite-{label}-{unique}"));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }

    fn join(&self, name: &str) -> String {
        self.0.join(name).to_string_lossy().into_owned()
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn open(dir: &TempDir) -> SqliteMemoryRepository {
    SqliteMemoryRepository::open(&dir.join("messages.db")).expect("open the repository")
}

fn node(id: &str, node_type: MemoryType, content: &str) -> MemoryNode {
    MemoryNode {
        id: id.to_string(),
        node_type,
        content: content.to_string(),
        embedding: vec![0.1, 0.2, 0.3],
        importance: 3.0,
        confidence: 0.3,
        timestamp: "10:00".to_string(),
        metadata: Some(MemoryMetadata::from_iter([(
            "source".to_string(),
            json!("test"),
        )])),
    }
}

fn ids(nodes: &[MemoryNode]) -> Vec<String> {
    nodes.iter().map(|entry| entry.id.clone()).collect()
}

/// Pins `importance`, the first `ORDER BY` key, so a listing order is a
/// statement of the query rather than of the insertion timing.
fn with_importance(mut node: MemoryNode, importance: f64) -> MemoryNode {
    node.importance = importance;
    node
}

#[test]
fn the_database_is_created_and_starts_empty() {
    let dir = TempDir::new("empty");
    let repository = open(&dir);

    assert!(repository
        .list_nodes("persona-a", None)
        .expect("list")
        .is_empty());
    assert!(repository
        .list_all_nodes_with_scope(None)
        .expect("list all")
        .is_empty());

    let snapshot = repository
        .get_storage_snapshot(None, None)
        .expect("snapshot");
    assert_eq!(snapshot.summary, MemoryStorageSummary::default());
    assert!(snapshot.by_type.is_empty());
    assert!(snapshot.largest_nodes.is_empty());
}

#[test]
fn the_json_columns_round_trip_through_the_row_mapper() {
    let dir = TempDir::new("round-trip");
    let repository = open(&dir);
    repository
        .insert_node("persona-a", &node("mem-1", MemoryType::Fact, "alpha"), None)
        .expect("insert");

    let nodes = repository.list_nodes("persona-a", None).expect("list");
    assert_eq!(nodes.len(), 1);
    let stored = &nodes[0];
    assert_eq!(stored.id, "mem-1");
    assert_eq!(stored.node_type, MemoryType::Fact);
    assert_eq!(stored.content, "alpha");
    assert_eq!(stored.embedding, vec![0.1, 0.2, 0.3]);
    assert_eq!(stored.importance, 3.0);
    assert_eq!(stored.confidence, 0.3);
    assert_eq!(stored.timestamp, "10:00");
    let metadata = stored.metadata.as_ref().expect("metadata");
    assert_eq!(metadata["source"], "test");
    assert!(metadata.get("type").is_none(), "the bag is stored verbatim");
}

#[test]
fn every_read_is_scoped_by_user_and_persona() {
    let dir = TempDir::new("scope");
    let repository = open(&dir);
    repository
        .insert_node(
            "persona-a",
            &with_importance(node("user-a-node", MemoryType::Fact, "a"), 5.0),
            Some("user-a"),
        )
        .expect("insert");
    repository
        .insert_node(
            "persona-a",
            &with_importance(node("user-b-node", MemoryType::Fact, "b"), 4.0),
            Some("user-b"),
        )
        .expect("insert");
    repository
        .insert_node(
            "persona-b",
            &with_importance(node("persona-b-node", MemoryType::Fact, "c"), 3.0),
            Some("user-a"),
        )
        .expect("insert");

    // listNodes is persona *and* user scoped.
    assert_eq!(
        ids(&repository
            .list_nodes("persona-a", Some("user-a"))
            .expect("list")),
        vec!["user-a-node".to_string()]
    );
    assert_eq!(
        ids(&repository
            .list_nodes("persona-a", Some("user-b"))
            .expect("list")),
        vec!["user-b-node".to_string()]
    );
    // An absent user resolves to the legacy id, which owns no row here.
    assert!(repository
        .list_nodes("persona-b", None)
        .expect("list")
        .is_empty());

    // listAllNodesWithScope branches on the raw argument's truthiness.
    assert_eq!(
        repository
            .list_all_nodes_with_scope(None)
            .expect("all rows")
            .len(),
        3
    );
    assert_eq!(
        repository
            .list_all_nodes_with_scope(Some(""))
            .expect("the empty string is falsy")
            .len(),
        3
    );
    assert_eq!(
        repository
            .list_all_nodes_with_scope(Some("user-a"))
            .expect("scoped")
            .len(),
        2
    );
    assert!(
        repository
            .list_all_nodes_with_scope(Some("   "))
            .expect("whitespace is truthy")
            .is_empty(),
        "a whitespace id resolves to the legacy user, not to every row"
    );
    assert_eq!(
        ids(&repository.list_all_nodes(Some("user-a")).expect("flat")),
        vec!["user-a-node".to_string(), "persona-b-node".to_string()]
    );

    // deleteByPersona removes one tenant only.
    assert_eq!(
        repository
            .delete_by_persona("persona-a", Some("user-a"))
            .expect("delete"),
        1
    );
    assert!(repository
        .list_nodes("persona-a", Some("user-a"))
        .expect("list")
        .is_empty());
    assert_eq!(
        repository
            .list_nodes("persona-a", Some("user-b"))
            .expect("list")
            .len(),
        1
    );
}

#[test]
fn a_blank_user_id_resolves_to_the_legacy_local_user() {
    let dir = TempDir::new("legacy-user");
    let repository = open(&dir);
    repository
        .insert_node(
            "persona-a",
            &with_importance(node("mem-legacy", MemoryType::Fact, "a"), 5.0),
            Some(""),
        )
        .expect("insert blank");
    repository
        .insert_node(
            "persona-a",
            &with_importance(node("mem-ws", MemoryType::Fact, "b"), 1.0),
            Some("   "),
        )
        .expect("insert whitespace");

    assert_eq!(
        ids(&repository.list_nodes("persona-a", Some("")).expect("list")),
        vec!["mem-legacy".to_string(), "mem-ws".to_string()]
    );
    let scoped = repository
        .get_node_by_id("mem-legacy")
        .expect("get")
        .expect("found");
    assert_eq!(scoped.user_id, crate::memory::types::LEGACY_LOCAL_USER_ID);
    assert_eq!(scoped.persona_id, "persona-a");
    assert!(repository.get_node_by_id("missing").expect("get").is_none());
}

#[test]
fn the_page_listing_filters_by_type_and_query_and_clamps_the_bounds() {
    let dir = TempDir::new("page");
    let repository = open(&dir);
    repository
        .insert_node(
            "persona-a",
            &with_importance(node("page-fact", MemoryType::Fact, "alpha"), 5.0),
            None,
        )
        .expect("insert");
    repository
        .insert_node(
            "persona-a",
            &with_importance(node("page-preference", MemoryType::Preference, "beta"), 3.0),
            None,
        )
        .expect("insert");
    repository
        .insert_node(
            "persona-a",
            &with_importance(node("page-lesson", MemoryType::Lesson, "gamma"), 1.0),
            None,
        )
        .expect("insert");

    // A page of 0 is normalised to 1 and a page size of 500 to 200, which
    // still returns the whole ordered list.
    let clamped = repository
        .list_nodes_page(
            "persona-a",
            &MemoryListPageInput {
                page: 0,
                page_size: 500,
                ..MemoryListPageInput::default()
            },
            None,
        )
        .expect("page");
    assert_eq!(clamped.total, 3);
    assert_eq!(
        ids(&clamped.nodes),
        vec![
            "page-fact".to_string(),
            "page-preference".to_string(),
            "page-lesson".to_string()
        ]
    );

    // LIMIT/OFFSET walk the same ordered list: the second page of two holds
    // the third node, and one page further on is empty.
    let last = repository
        .list_nodes_page(
            "persona-a",
            &MemoryListPageInput {
                page: 2,
                page_size: 2,
                ..MemoryListPageInput::default()
            },
            None,
        )
        .expect("page");
    assert_eq!(last.total, 3);
    assert_eq!(ids(&last.nodes), vec!["page-lesson".to_string()]);

    let beyond = repository
        .list_nodes_page(
            "persona-a",
            &MemoryListPageInput {
                page: 4,
                page_size: 2,
                ..MemoryListPageInput::default()
            },
            None,
        )
        .expect("page");
    assert_eq!(beyond.total, 3);
    assert!(beyond.nodes.is_empty());

    // The query is trimmed before it becomes a LIKE pattern, and the pattern
    // also matches the type column.
    let filtered = repository
        .list_nodes_page(
            "persona-a",
            &MemoryListPageInput {
                page: 0,
                page_size: 500,
                query: Some("  ALPHA  ".to_string()),
                node_type: Some(MemoryType::Fact),
            },
            None,
        )
        .expect("filtered");
    assert_eq!(filtered.total, 1);
    assert_eq!(ids(&filtered.nodes), vec!["page-fact".to_string()]);

    let by_type_text = repository
        .list_nodes_page(
            "persona-a",
            &MemoryListPageInput {
                page: 1,
                page_size: 10,
                query: Some("preference".to_string()),
                node_type: None,
            },
            None,
        )
        .expect("by type text");
    assert_eq!(by_type_text.total, 1);

    let whitespace_query = repository
        .list_nodes_page(
            "persona-a",
            &MemoryListPageInput {
                page: 1,
                page_size: 10,
                query: Some("   ".to_string()),
                node_type: None,
            },
            None,
        )
        .expect("whitespace query");
    assert_eq!(whitespace_query.total, 3, "a blank query is ignored");

    let unmatched = repository
        .list_nodes_page(
            "persona-a",
            &MemoryListPageInput {
                page: 1,
                page_size: 10,
                query: Some("missing".to_string()),
                node_type: None,
            },
            None,
        )
        .expect("unmatched");
    assert_eq!(unmatched.total, 0);
    assert!(unmatched.nodes.is_empty());

    // The trait object proves the contract is object safe and wired.
    let repository_ref: &dyn MemoryRepository = &repository;
    assert_eq!(
        repository_ref
            .list_nodes_page(
                "persona-a",
                &MemoryListPageInput {
                    page: 1,
                    page_size: 10,
                    ..MemoryListPageInput::default()
                },
                None,
            )
            .expect("trait call")
            .total,
        3
    );
}

/// Pins the two `ORDER BY` keys of every listing: importance descending,
/// then `updated_at` descending. The stamps are set explicitly because four
/// inserts inside one millisecond would tie and leave the order to SQLite.
#[test]
fn the_listing_order_is_importance_then_updated_at() {
    let dir = TempDir::new("order");
    let repository = open(&dir);
    for id in ["first", "second", "third"] {
        repository
            .insert_node("persona-a", &node(id, MemoryType::Fact, id), None)
            .expect("insert");
    }
    repository
            .connection()
            .execute_batch(
                "UPDATE memory_nodes SET importance = 3;
                 UPDATE memory_nodes SET updated_at = '2026-01-01T00:00:00.000Z';
                 UPDATE memory_nodes SET updated_at = '2026-01-03T00:00:00.000Z' WHERE id = 'third';
                 UPDATE memory_nodes SET updated_at = '2026-01-02T00:00:00.000Z' WHERE id = 'second';",
            )
            .expect("pin the stamps");

    assert_eq!(
        ids(&repository.list_nodes("persona-a", None).expect("list")),
        vec![
            "third".to_string(),
            "second".to_string(),
            "first".to_string()
        ],
        "equal importance orders by updated_at descending"
    );

    repository
        .connection()
        .execute(
            "UPDATE memory_nodes SET importance = 5 WHERE id = 'first'",
            [],
        )
        .expect("bump the importance");
    assert_eq!(
        ids(&repository.list_nodes("persona-a", None).expect("list")),
        vec![
            "first".to_string(),
            "third".to_string(),
            "second".to_string()
        ],
        "importance outranks the stamp"
    );
}

#[test]
fn the_bulk_mutations_deduplicate_ids_and_sum_the_affected_rows() {
    let dir = TempDir::new("bulk");
    let repository = open(&dir);
    for id in ["p1", "p2", "p3"] {
        repository
            .insert_node("persona-a", &node(id, MemoryType::Fact, id), None)
            .expect("insert");
    }

    assert_eq!(
        repository
            .update_many(
                "persona-a",
                &[
                    "p1".to_string(),
                    "  p1  ".to_string(),
                    String::new(),
                    "   ".to_string(),
                ],
                &MemoryNodeUpdates {
                    node_type: Some(MemoryType::Avoidance),
                    importance: Some(5.0),
                },
                None,
            )
            .expect("update"),
        1,
        "the trimmed duplicates collapse into one candidate"
    );

    let after = repository.list_nodes("persona-a", None).expect("list");
    let p1 = after.iter().find(|entry| entry.id == "p1").expect("p1");
    assert_eq!(p1.node_type, MemoryType::Avoidance);
    assert_eq!(p1.importance, 5.0);

    // A type-only update leaves the importance alone.
    assert_eq!(
        repository
            .update_many(
                "persona-a",
                &["p2".to_string(), "p3".to_string()],
                &MemoryNodeUpdates {
                    node_type: Some(MemoryType::Lesson),
                    importance: None,
                },
                None,
            )
            .expect("update"),
        2
    );

    // No candidates, no update keys, or no matching rows: zero changes.
    assert_eq!(
        repository
            .update_many(
                "persona-a",
                &[],
                &MemoryNodeUpdates {
                    node_type: Some(MemoryType::Fact),
                    importance: None,
                },
                None,
            )
            .expect("empty ids"),
        0
    );
    assert_eq!(
        repository
            .update_many(
                "persona-a",
                &["missing".to_string()],
                &MemoryNodeUpdates::default(),
                None,
            )
            .expect("no keys"),
        0
    );
    assert_eq!(
        repository
            .update_many(
                "persona-a",
                &["missing".to_string()],
                &MemoryNodeUpdates {
                    node_type: Some(MemoryType::Fact),
                    importance: None,
                },
                None,
            )
            .expect("unmatched"),
        0
    );

    // deleteMany mirrors the same normalisation and the same zero cases.
    assert_eq!(
        repository
            .delete_many("persona-a", &["  p1 ".to_string(), "p1".to_string()], None)
            .expect("delete"),
        1
    );
    assert_eq!(
        repository
            .delete_many("persona-a", &["".to_string(), "   ".to_string()], None)
            .expect("blank ids"),
        0
    );
    assert_eq!(
        repository
            .delete_many("persona-a", &["missing".to_string()], None)
            .expect("unmatched"),
        0
    );
    assert_eq!(
        repository
            .delete_node("persona-a", "missing", None)
            .expect("delete node"),
        0
    );
    assert_eq!(
        repository
            .delete_by_persona("persona-a", None)
            .expect("delete persona"),
        2
    );
    assert!(repository
        .list_nodes("persona-a", None)
        .expect("list")
        .is_empty());
}

#[test]
fn the_history_records_add_and_update_for_matching_rows_only() {
    let dir = TempDir::new("history");
    let repository = open(&dir);
    repository
        .insert_node("persona-a", &node("p1", MemoryType::Fact, "first"), None)
        .expect("insert");

    let added = repository.list_node_history("p1").expect("history");
    assert_eq!(added.len(), 1);
    assert_eq!(added[0].action, "add");
    assert_eq!(added[0].content, "first");
    assert_eq!(added[0].metadata["source"], "test");
    assert!(!added[0].timestamp.is_empty());

    let mut updated = node("p1", MemoryType::Preference, "second");
    updated.metadata = None;
    repository
        .update_node("persona-a", &updated, None)
        .expect("update");

    let entries = repository.list_node_history("p1").expect("history");
    assert_eq!(
        entries
            .iter()
            .map(|entry| entry.action.as_str())
            .collect::<Vec<_>>(),
        vec!["add", "update"],
        "the entries are ordered by the autoincrement id"
    );
    assert_eq!(entries[1].content, "second");
    assert!(
        entries[1].metadata.is_empty(),
        "an absent bag is stored as an empty object"
    );

    // An update that touches nothing appends nothing.
    repository
        .update_node("persona-a", &node("missing", MemoryType::Fact, "x"), None)
        .expect("unmatched update is a no-op");
    assert!(repository
        .list_node_history("missing")
        .expect("history")
        .is_empty());
}

#[test]
fn the_storage_snapshot_accounts_the_stored_bytes_per_node_and_type() {
    let dir = TempDir::new("storage");
    let repository = open(&dir);

    let mut large = node("fact-large", MemoryType::Fact, &"A".repeat(300));
    large.embedding = (0..128).map(|index| f64::from(index) / 100.0).collect();
    let mut medium = node("pref-medium", MemoryType::Preference, &"B".repeat(150));
    medium.embedding = (0..64).map(|index| f64::from(index) / 100.0).collect();
    repository
        .insert_node("persona-a", &large, None)
        .expect("insert");
    repository
        .insert_node("persona-a", &medium, None)
        .expect("insert");
    repository
        .insert_node(
            "persona-b",
            &node("other-persona", MemoryType::Fact, "c"),
            None,
        )
        .expect("insert");

    // The expected sizes are read back from the columns the snapshot measures,
    // so the test pins the arithmetic instead of a magic number.
    let measure = |id: &str| -> (i64, i64, i64) {
        repository
            .connection()
            .query_row(
                "SELECT
                       LENGTH(CAST(content AS BLOB)),
                       LENGTH(CAST(embedding_json AS BLOB)),
                       LENGTH(CAST(COALESCE(metadata_json, '') AS BLOB))
                     FROM memory_nodes WHERE id = ?",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("measure")
    };
    let (large_content, large_embedding, large_metadata) = measure("fact-large");
    let (medium_content, medium_embedding, medium_metadata) = measure("pref-medium");
    let (other_content, other_embedding, other_metadata) = measure("other-persona");

    let snapshot = repository
        .get_storage_snapshot(Some(1.0), None)
        .expect("snapshot");
    assert_eq!(snapshot.summary.total_nodes, 3);
    assert_eq!(
        snapshot.summary.content_bytes,
        large_content + medium_content + other_content
    );
    assert_eq!(
        snapshot.summary.embedding_bytes,
        large_embedding + medium_embedding + other_embedding
    );
    assert_eq!(
        snapshot.summary.metadata_bytes,
        large_metadata + medium_metadata + other_metadata
    );
    assert_eq!(
        snapshot.summary.total_bytes,
        snapshot.summary.content_bytes
            + snapshot.summary.embedding_bytes
            + snapshot.summary.metadata_bytes
    );

    assert_eq!(snapshot.by_type.len(), 2, "one row per stored type");
    let fact = snapshot
        .by_type
        .iter()
        .find(|entry| entry.node_type == "fact")
        .expect("fact row");
    assert_eq!(fact.count, 2);
    assert_eq!(fact.content_bytes, large_content + other_content);
    assert_eq!(
        fact.total_bytes,
        fact.content_bytes + fact.embedding_bytes + fact.metadata_bytes
    );
    assert_eq!(
        snapshot.by_type[0].node_type, "fact",
        "the type rows order by total bytes descending"
    );

    assert_eq!(snapshot.largest_nodes.len(), 1, "the limit is applied");
    assert_eq!(snapshot.largest_nodes[0].id, "fact-large");
    assert_eq!(snapshot.largest_nodes[0].content_bytes, large_content);
    assert_eq!(
        snapshot.largest_nodes[0].total_bytes,
        large_content + large_embedding + large_metadata
    );

    // A non-finite limit falls back to 5, so both personas fit again.
    let all = repository
        .get_storage_snapshot(Some(f64::NAN), None)
        .expect("snapshot");
    assert_eq!(all.largest_nodes.len(), 3);
    let one = repository
        .get_storage_snapshot(Some(0.0), None)
        .expect("snapshot");
    assert_eq!(one.largest_nodes.len(), 1, "the limit is clamped to one");

    // The persona filter is applied to all three statements.
    let scoped = repository
        .get_storage_snapshot(None, Some("persona-b"))
        .expect("snapshot");
    assert_eq!(scoped.summary.total_nodes, 1);
    assert_eq!(scoped.summary.content_bytes, other_content);
    assert_eq!(scoped.by_type.len(), 1);
    assert_eq!(scoped.largest_nodes.len(), 1);

    let unknown = repository
        .get_storage_snapshot(None, Some("persona-missing"))
        .expect("snapshot");
    assert_eq!(unknown.summary, MemoryStorageSummary::default());
    assert!(unknown.by_type.is_empty());
    assert!(unknown.largest_nodes.is_empty());
}

#[test]
fn empty_legacy_json_columns_read_back_as_the_javascript_defaults() {
    let dir = TempDir::new("legacy-json");
    let repository = open(&dir);
    let mut empty = node("empty-legacy", MemoryType::Fact, "");
    empty.embedding = Vec::new();
    empty.metadata = None;
    repository
        .insert_node("persona-a", &empty, None)
        .expect("insert");

    // The TypeScript test does the same: it rewrites the JSON columns to the
    // empty string a pre-JSON release left behind.
    repository
        .connection()
        .execute(
            "UPDATE memory_nodes SET embedding_json = ?, metadata_json = ? WHERE id = ?",
            params!["", "", "empty-legacy"],
        )
        .expect("blank the columns");
    repository
        .connection()
        .execute(
            "UPDATE memory_node_history SET metadata_json = ? WHERE node_id = ?",
            params!["", "empty-legacy"],
        )
        .expect("blank the history");

    let stored = repository.list_nodes("persona-a", None).expect("list");
    assert_eq!(stored.len(), 1);
    assert!(stored[0].embedding.is_empty());
    assert!(
        stored[0].metadata.is_none(),
        "an empty metadata column is `undefined`, not `{{}}`"
    );

    let history = repository
        .list_node_history("empty-legacy")
        .expect("history");
    assert_eq!(history.len(), 1);
    assert!(history[0].metadata.is_empty());

    let snapshot = repository
        .get_storage_snapshot(Some(5.0), Some("persona-a"))
        .expect("snapshot");
    assert_eq!(snapshot.summary.total_nodes, 1);
    assert_eq!(snapshot.summary.total_bytes, 0);
    assert_eq!(snapshot.by_type[0].total_bytes, 0);
    assert_eq!(snapshot.largest_nodes[0].id, "empty-legacy");
    assert_eq!(snapshot.largest_nodes[0].total_bytes, 0);
}

#[test]
fn an_unknown_type_spelling_reads_back_as_fact() {
    let dir = TempDir::new("type-coercion");
    let repository = open(&dir);
    repository
        .insert_node("persona-a", &node("typed", MemoryType::Fact, "x"), None)
        .expect("insert");
    repository
        .connection()
        .execute(
            "UPDATE memory_nodes SET type = ? WHERE id = ?",
            params!["nonsense", "typed"],
        )
        .expect("retype");

    assert_eq!(
        repository.list_nodes("persona-a", None).expect("list")[0].node_type,
        MemoryType::Fact,
        "an unknown spelling lands on the closed enum's fallback"
    );
}

#[test]
fn a_broken_json_column_is_reported_instead_of_silently_coerced() {
    let dir = TempDir::new("broken-json");
    let repository = open(&dir);
    repository
        .insert_node("persona-a", &node("broken", MemoryType::Fact, "x"), None)
        .expect("insert");
    repository
        .connection()
        .execute(
            "UPDATE memory_nodes SET embedding_json = ? WHERE id = ?",
            params!["not json", "broken"],
        )
        .expect("break the embedding");

    let error = repository
        .list_nodes("persona-a", None)
        .expect_err("the JSON parse must fail");
    assert!(
        matches!(error, MemoryError::Storage(_)),
        "expected a storage error, got {error:?}"
    );
}

#[test]
fn rows_persist_across_repository_instances() {
    let dir = TempDir::new("persist");
    let path = dir.join("messages.db");
    {
        let first = SqliteMemoryRepository::open(&path).expect("open");
        first
            .insert_node(
                "persona-a",
                &node("mem-persist", MemoryType::Fact, "x"),
                None,
            )
            .expect("insert");
    }

    let second = SqliteMemoryRepository::open(&path).expect("reopen");
    assert_eq!(second.db_path(), path);
    assert_eq!(
        ids(&second.list_nodes("persona-a", None).expect("list")),
        vec!["mem-persist".to_string()]
    );
    // The migration ladder is idempotent on the second open.
    assert_eq!(
        second
            .list_node_history("mem-persist")
            .expect("history")
            .len(),
        1
    );
}

#[test]
fn a_legacy_table_without_the_scope_columns_is_upgraded_on_open() {
    let dir = TempDir::new("legacy-table");
    let path = dir.join("messages.db");
    {
        let connection = crate::db::open(OpenOptions::new(&path)).expect("open raw");
        connection
            .execute_batch(
                r#"
                    CREATE TABLE memory_nodes (
                      id TEXT PRIMARY KEY,
                      type TEXT NOT NULL,
                      content TEXT NOT NULL,
                      embedding_json TEXT NOT NULL DEFAULT '[]',
                      importance INTEGER NOT NULL,
                      confidence REAL NOT NULL,
                      timestamp TEXT NOT NULL,
                      metadata_json TEXT,
                      created_at TEXT NOT NULL,
                      updated_at TEXT NOT NULL
                    );
                    INSERT INTO memory_nodes (
                      id, type, content, embedding_json, importance, confidence, timestamp,
                      metadata_json, created_at, updated_at
                    ) VALUES ('legacy-memory', 'fact', 'legacy content', '[]', 3, 0.5,
                      '2026-01-01', NULL, '2026-01-01', '2026-01-01');
                    "#,
            )
            .expect("seed the legacy schema");
    }

    let repository = SqliteMemoryRepository::open(&path).expect("migrate on open");
    let records = repository.list_all_nodes_with_scope(None).expect("list");
    assert_eq!(records.len(), 1);
    assert_eq!(
        records[0].user_id,
        crate::memory::types::LEGACY_LOCAL_USER_ID
    );
    assert_eq!(records[0].persona_id, "persona-default");
    assert_eq!(records[0].node.id, "legacy-memory");
    assert_eq!(records[0].node.content, "legacy content");
}

#[test]
fn the_database_path_follows_the_two_environment_variables() {
    fn env_of<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |name: &str| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value).to_string())
        }
    }

    assert_eq!(
        resolve_memory_db_path(env_of(&[
            ("MEMORY_DB_PATH", "/tmp/memory.db"),
            ("MESSAGES_DB_PATH", "/tmp/messages.db"),
        ])),
        "/tmp/memory.db"
    );
    assert_eq!(
        resolve_memory_db_path(env_of(&[
            ("MEMORY_DB_PATH", ""),
            ("MESSAGES_DB_PATH", "/tmp/messages.db"),
        ])),
        "/tmp/messages.db",
        "an empty variable is falsy in JavaScript"
    );
    assert_eq!(
        resolve_memory_db_path(env_of(&[("MEMORY_DB_PATH", "   ")])),
        default_db_path("messages.db"),
        "a whitespace-only path falls back to the shared default file"
    );
    assert_eq!(
        resolve_memory_db_path(env_of(&[])),
        default_db_path("messages.db")
    );
    assert_eq!(
        resolve_memory_db_path(env_of(&[("MEMORY_DB_PATH", "  /tmp/memory.db  ")])),
        "/tmp/memory.db",
        "the resolved path is trimmed"
    );
    assert!(default_memory_db_path().ends_with("messages.db"));
}
#[test]
fn a_duplicate_id_is_rejected_and_the_first_row_stays() {
    let dir = TempDir::new("duplicate-id");
    let repository = open(&dir);
    repository
        .insert_node("persona-a", &node("mem-1", MemoryType::Fact, "first"), None)
        .expect("insert");

    let second = repository.insert_node(
        "persona-a",
        &node("mem-1", MemoryType::Fact, "second"),
        None,
    );

    assert!(second.is_err(), "the primary key refuses the second row");
    let nodes = repository.list_nodes("persona-a", None).expect("list");
    assert_eq!(nodes.len(), 1);
    assert_eq!(nodes[0].content, "first");
}

#[test]
fn long_special_and_large_values_round_trip_unchanged() {
    let dir = TempDir::new("large-values");
    let repository = open(&dir);
    let content = format!("Zeile \"eins\"\nzwei \\ drei 🙂 {}", "lang ".repeat(2_000));
    let mut big = node("mem-big", MemoryType::Lesson, &content);
    // Binary fractions, so the check does not depend on the float parser's
    // last-bit rounding (see the report: serde_json without `float_roundtrip`).
    big.embedding = (0..1536).map(|index| (index % 64) as f64 * 0.5).collect();
    big.importance = 5.0;
    big.confidence = 1.0;
    big.metadata = None;
    repository
        .insert_node("persona-a", &big, None)
        .expect("insert");

    let stored = repository.list_nodes("persona-a", None).expect("list");
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].content, content);
    assert_eq!(stored[0].embedding, big.embedding);
    assert_eq!(stored[0].importance, 5.0);
    assert_eq!(stored[0].confidence, 1.0);
    assert!(stored[0].metadata.is_none());
}
#[test]
fn empty_content_is_stored_and_read_back_as_given() {
    let dir = TempDir::new("empty-content");
    let repository = open(&dir);
    repository
        .insert_node("persona-a", &node("mem-empty", MemoryType::Fact, ""), None)
        .expect("insert");

    let nodes = repository.list_nodes("persona-a", None).expect("list");
    assert_eq!(nodes.len(), 1);
    assert_eq!(nodes[0].content, "");
}
