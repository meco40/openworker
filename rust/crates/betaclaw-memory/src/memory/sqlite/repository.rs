//! Port of `src/server/memory/sqliteMemoryRepository.ts`.
//!
//! | TypeScript                                            | Rust |
//! | ----------------------------------------------------- | ---- |
//! | `sqliteMemoryRepository.ts:11-21` (`MemoryRow`)        | the private column readers of [`to_node`] |
//! | `sqliteMemoryRepository.ts:36-49` (`toNode`)           | [`to_node`] |
//! | `sqliteMemoryRepository.ts:51-59` (constructor)        | [`SqliteMemoryRepository::open`], [`SqliteMemoryRepository::open_default`] |
//! | `sqliteMemoryRepository.ts:61-118` (`migrate`)         | [`run_migrations`](super::migrations::run_migrations) |
//! | `sqliteMemoryRepository.ts:120-123` (`resolveUserId`)  | [`resolve_user_id`](crate::memory::validators::resolve_user_id) |
//! | `sqliteMemoryRepository.ts:125-130` (`hasColumn`)      | [`has_column`](super::migrations::has_column) |
//! | `sqliteMemoryRepository.ts:132-140` (`listNodes`)      | [`SqliteMemoryRepository::list_nodes`] |
//! | `sqliteMemoryRepository.ts:142-185` (`listNodesPage`)  | [`SqliteMemoryRepository::list_nodes_page`] |
//! | `sqliteMemoryRepository.ts:187-210` (`listAllNodes*`)  | [`SqliteMemoryRepository::list_all_nodes`], [`SqliteMemoryRepository::list_all_nodes_with_scope`] |
//! | `sqliteMemoryRepository.ts:212-238` (`insertNode`)     | [`SqliteMemoryRepository::insert_node`] |
//! | `sqliteMemoryRepository.ts:240-267` (`updateNode`)     | [`SqliteMemoryRepository::update_node`] |
//! | `sqliteMemoryRepository.ts:269-279` (`getNodeById`)    | [`SqliteMemoryRepository::get_node_by_id`] |
//! | `sqliteMemoryRepository.ts:281-301` (`listNodeHistory`)| [`SqliteMemoryRepository::list_node_history`] |
//! | `sqliteMemoryRepository.ts:303-310` (`appendHistory`)  | [`SqliteMemoryRepository::append_history`] |
//! | `sqliteMemoryRepository.ts:312-318` (`deleteNode`)     | [`SqliteMemoryRepository::delete_node`] |
//! | `sqliteMemoryRepository.ts:320-359` (`updateMany`)     | [`SqliteMemoryRepository::update_many`] |
//! | `sqliteMemoryRepository.ts:361-377` (`deleteMany`)     | [`SqliteMemoryRepository::delete_many`] |
//! | `sqliteMemoryRepository.ts:379-385` (`deleteByPersona`)| [`SqliteMemoryRepository::delete_by_persona`] |
//! | `sqliteMemoryRepository.ts:387-503` (`getStorageSnapshot`) | [`SqliteMemoryRepository::get_storage_snapshot`] |
//! | `sqliteMemoryRepository.ts:54-55` (database path)      | [`default_memory_db_path`] |
//! | `memory/repository.ts:15-34` (`MemoryRepository`)      | [`MemoryRepository`] |
//! | `memory/repository.ts:26-31` (inline update object)    | [`MemoryNodeUpdates`] |
//!
//! The row shapes, the history row and the storage snapshot come from
//! [`crate::memory::types`]; none of them is redefined here.
//!
//! # Statement parity
//!
//! Every statement is the TypeScript string with the same `WHERE` clauses, the
//! same `ORDER BY` and the same `LIMIT`/`OFFSET` binding order, so both
//! implementations keep reading the same `.local/messages.db`. `SELECT *` stays
//! `SELECT *` (the readers address columns by name, exactly like `row.id` does),
//! and the two bulk mutations still run inside one transaction, so a failing
//! member rolls the whole batch back.
//! # Tolerant coercions
//!
//! The columns carry SQLite's dynamic types, not the declared ones, and the
//! TypeScript reader leans on that:
//!
//! | Column | TypeScript | Rust |
//! | --- | --- | --- |
//! | `embedding_json` | `row.embedding_json ? JSON.parse(…) : []` | empty text/`NULL` → `[]`, otherwise `serde_json::from_str::<Vec<f64>>` |
//! | `metadata_json` | `row.metadata_json ? JSON.parse(…) : undefined` | empty text/`NULL` → `None`, otherwise a JSON object |
//! | `importance`, `confidence` | `row.importance` verbatim | `Number()` coercion ([`js_number`]) |
//! | `id`, `type`, `content`, `timestamp`, `user_id`, `persona_id` | `row.x` verbatim | `String()` coercion ([`js_string`]) |
//! | every count/byte column | `Number(x \|\| 0)` | `Option<i64>` with a `0` fallback |
//!
//! # Deviations
//!
//! 1. **Errors instead of exceptions.** The TypeScript throws and the caller sees
//!    a rejected call; the port returns `Result<_, MemoryError>` with the same
//!    messages ([`MemoryError::message`] for the client-level errors, the `From`
//!    conversions of [`crate::memory::errors`] for a failed statement).
//! 2. **`type` is an enum.** `row.type as MemoryNode['type']` is a compile-time
//!    cast through which any text survives. `MemoryNode::node_type` is a closed
//!    [`MemoryType`], so the port reads through
//!    [`as_memory_type`](crate::memory::validators::as_memory_type) and an
//!    unknown spelling becomes `fact` — the fallback every other reader of this
//!    slice applies.
//! 3. **`metadata_json` must hold an object.** The TypeScript returns whatever
//!    `JSON.parse` produced and only fails later, when the value is used as a
//!    bag; [`MemoryMetadata`] *is* a JSON object, so a scalar or an array is a
//!    `MemoryError::Storage` here instead of a silently wrong node.
//! 4. **`embedding_json` must hold a numeric array.** The source casts to
//!    `number[]` and keeps junk; the port parses into `Vec<f64>` and errors.
//! 5. **Blobs.** A `BLOB` in a text column reaches the TypeScript as a `Buffer`
//!    (`JSON.parse` then throws a `SyntaxError`); the port reports
//!    `MemoryError::Storage` naming the value it could not read.
//! 6. **`NaN`/`Infinity` reals.** `serde_json::Number` cannot hold them, so such
//!    a `REAL` reads back as `Number(null)` (`0`) resp. `String(null)` (`''`)
//!    instead of `Number(NaN)`/`String(NaN)`. The repository never writes one on
//!    its own.
//! 7. **`Math.floor` on the page arguments** is the identity function here:
//!    [`MemoryListPageInput`] carries `i64`, and a JavaScript `NaN` page has no
//!    representation at all.
//! 8. **Float rendering in the stored text.** `JSON.stringify([3])` writes `[3]`,
//!    `serde_json` writes `[3.0]`; an integral embedding entry therefore costs
//!    two bytes more and the snapshot byte accounting differs by that amount for
//!    such rows. The parsed value is identical.
//! 9. **Integer-like metadata keys.** `JSON.stringify` emits canonical array
//!    indices (`"0"`, `"1"`, …) in ascending numeric order *before* the other
//!    keys; `serde_json` with `preserve_order` keeps insertion order. The JSON is
//!    equivalent, the byte sequence is not, for a bag that has such a key.
//! 10. **`MEMORY_DB_PATH` whitespace.** `"  "` is truthy in JavaScript and would
//!     become the path verbatim; [`default_memory_db_path`] trims and drops it
//!     like [`default_messages_db_path`](crate::messages_store::default_messages_db_path)
//!     does, because both must resolve to the same file.

use std::collections::HashSet;

use rusqlite::types::Value as SqliteValue;
use rusqlite::{params, params_from_iter, Connection, Row};
use serde_json::Value;

use crate::db::{default_db_path, open, OpenOptions};
use crate::memory::errors::MemoryError;
use crate::memory::types::{
    js_number, js_string, MemoryListPageInput, MemoryListPageResult, MemoryMetadata, MemoryNode,
    MemoryNodeHistoryRow, MemoryNodeWithScope, MemoryStorageByType, MemoryStorageNodeSize,
    MemoryStorageSnapshot, MemoryStorageSummary, MemoryType,
};
use crate::memory::utils::now_iso;
use crate::memory::validators::{as_memory_type, resolve_user_id};

use super::migrations::run_migrations;

/// `toNode(row)` from `sqliteMemoryRepository.ts:36-49`.
fn to_node(row: &Row<'_>) -> Result<MemoryNode, MemoryError> {
    Ok(MemoryNode {
        id: text_column(row, "id")?,
        node_type: memory_type_column(row, "type")?,
        content: text_column(row, "content")?,
        embedding: embedding_column(row, "embedding_json")?,
        importance: number_column(row, "importance")?,
        confidence: number_column(row, "confidence")?,
        timestamp: text_column(row, "timestamp")?,
        metadata: metadata_column(row, "metadata_json")?,
    })
}

/// `{ node: toNode(row), userId: row.user_id, personaId: row.persona_id }` —
/// `sqliteMemoryRepository.ts:202-209` and `:274-278`.
fn to_scoped_node(row: &Row<'_>) -> Result<MemoryNodeWithScope, MemoryError> {
    Ok(MemoryNodeWithScope {
        node: to_node(row)?,
        user_id: text_column(row, "user_id")?,
        persona_id: text_column(row, "persona_id")?,
    })
}

/// Reads a column as the JSON value the TypeScript reader would see.
///
/// SQLite hands back the *stored* type: an `INTEGER` in a `TEXT` column is a
/// number in better-sqlite3 as well, which is why every reader below runs the
/// same `String()`/`Number()` coercion the JavaScript call sites do (see the
/// module header). A `BLOB` is the only value the port refuses: JavaScript would
/// hand out a `Buffer` and only a later use would fail.
fn column_value(row: &Row<'_>, name: &str) -> Result<Value, MemoryError> {
    let value: SqliteValue = row.get(name)?;
    match value {
        SqliteValue::Null => Ok(Value::Null),
        SqliteValue::Integer(number) => Ok(Value::Number(number.into())),
        // `serde_json::Number` has no `NaN`/`Infinity`; the module header lists
        // the resulting (documented) divergence.
        SqliteValue::Real(number) => Ok(serde_json::Number::from_f64(number)
            .map(Value::Number)
            .unwrap_or(Value::Null)),
        SqliteValue::Text(text) => Ok(Value::String(text)),
        SqliteValue::Blob(bytes) => Err(MemoryError::storage(format!(
            "{name} holds a {}-byte BLOB in a text column",
            bytes.len()
        ))),
    }
}

/// `String(row.<name> || '')` through the shared JavaScript coercion.
fn text_column(row: &Row<'_>, name: &str) -> Result<String, MemoryError> {
    Ok(js_string(Some(&column_value(row, name)?)))
}

/// `Number(row.<name>)` through the shared JavaScript coercion.
fn number_column(row: &Row<'_>, name: &str) -> Result<f64, MemoryError> {
    Ok(js_number(Some(&column_value(row, name)?)))
}

/// `row.type as MemoryNode['type']`, reduced to the closed [`MemoryType`].
fn memory_type_column(row: &Row<'_>, name: &str) -> Result<MemoryType, MemoryError> {
    Ok(as_memory_type(Some(&column_value(row, name)?)))
}

/// `row.embedding_json ? JSON.parse(row.embedding_json) : []`.
fn embedding_column(row: &Row<'_>, name: &str) -> Result<Vec<f64>, MemoryError> {
    let text = text_column(row, name)?;
    if text.is_empty() {
        return Ok(Vec::new());
    }
    Ok(serde_json::from_str::<Vec<f64>>(&text)?)
}

/// `row.metadata_json ? JSON.parse(row.metadata_json) : undefined`.
fn metadata_column(row: &Row<'_>, name: &str) -> Result<Option<MemoryMetadata>, MemoryError> {
    let text = text_column(row, name)?;
    if text.is_empty() {
        return Ok(None);
    }
    Ok(Some(parse_metadata_object(&text)?))
}

/// `JSON.parse(text) as Record<string, unknown>` for the object case.
fn parse_metadata_object(text: &str) -> Result<MemoryMetadata, MemoryError> {
    match serde_json::from_str::<Value>(text)? {
        Value::Object(map) => Ok(map),
        other => Err(MemoryError::storage(format!(
            "metadata JSON is not an object: {other}"
        ))),
    }
}

/// `Array.from(new Set(nodeIds.map((id) => id.trim()).filter(Boolean)))`.
///
/// The `Set` keeps the first occurrence's position, which the `Vec` reproduces.
fn normalize_node_ids(node_ids: &[String]) -> Vec<String> {
    let mut seen: HashSet<&str> = HashSet::new();
    let mut normalized = Vec::with_capacity(node_ids.len());
    for raw in node_ids {
        let trimmed = raw.trim();
        if trimmed.is_empty() || !seen.insert(trimmed) {
            continue;
        }
        normalized.push(trimmed.to_string());
    }
    normalized
}

// The provider contract lives in `crate::memory::repository` (open point
// OP-15). It is re-exported here under its original path so existing callers and
// `crate::memory::sqlite::repository` imports keep working unchanged.
pub use crate::memory::repository::{MemoryNodeUpdates, MemoryRepository};

/// `SqliteMemoryRepository` from `sqliteMemoryRepository.ts:51`.
pub struct SqliteMemoryRepository {
    connection: Connection,
    db_path: String,
}

impl SqliteMemoryRepository {
    /// `new SqliteMemoryRepository(dbPath)` — `sqliteMemoryRepository.ts:54-59`.
    ///
    /// Opens through [`crate::db::open`] (the shared pragma set) and runs
    /// [`run_migrations`] immediately, exactly like the constructor.
    pub fn open(db_path: &str) -> Result<Self, MemoryError> {
        let connection = open(OpenOptions::new(db_path))?;
        run_migrations(&connection)?;
        Ok(Self {
            connection,
            db_path: db_path.to_string(),
        })
    }

    /// The constructor's default argument, `sqliteMemoryRepository.ts:55`.
    pub fn open_default() -> Result<Self, MemoryError> {
        Self::open(&default_memory_db_path())
    }

    /// Dropping the connection is what `close()` would do.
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

    // ─── Readers ───────────────────────────────────────────────────────────

    /// `listNodes(personaId, userId?)` — `sqliteMemoryRepository.ts:132-140`.
    pub fn list_nodes(
        &self,
        persona_id: &str,
        user_id: Option<&str>,
    ) -> Result<Vec<MemoryNode>, MemoryError> {
        let scoped_user_id = resolve_user_id(user_id);
        self.query_nodes(
            "SELECT * FROM memory_nodes WHERE user_id = ? AND persona_id = ? ORDER BY importance DESC, updated_at DESC",
            vec![
                SqliteValue::Text(scoped_user_id),
                SqliteValue::Text(persona_id.to_string()),
            ],
        )
    }

    /// `listNodesPage(personaId, input, userId?)` — `sqliteMemoryRepository.ts:142-185`.
    pub fn list_nodes_page(
        &self,
        persona_id: &str,
        input: &MemoryListPageInput,
        user_id: Option<&str>,
    ) -> Result<MemoryListPageResult, MemoryError> {
        let scoped_user_id = resolve_user_id(user_id);
        let page = input.page.max(1);
        let page_size = input.page_size.clamp(1, 200);
        let offset = (page - 1) * page_size;

        let mut conditions = vec!["user_id = ?".to_string(), "persona_id = ?".to_string()];
        let mut values = vec![
            SqliteValue::Text(scoped_user_id),
            SqliteValue::Text(persona_id.to_string()),
        ];

        if let Some(node_type) = input.node_type {
            conditions.push("type = ?".to_string());
            values.push(SqliteValue::Text(node_type.as_str().to_string()));
        }
        if let Some(query) = input.query.as_deref() {
            let trimmed = query.trim();
            if !trimmed.is_empty() {
                conditions.push("(content LIKE ? OR type LIKE ?)".to_string());
                let needle = SqliteValue::Text(format!("%{trimmed}%"));
                values.push(needle.clone());
                values.push(needle);
            }
        }

        let where_clause = format!("WHERE {}", conditions.join(" AND "));
        let count_sql = format!("SELECT COUNT(*) as total FROM memory_nodes {where_clause}");
        let total: Option<i64> =
            self.connection
                .query_row(&count_sql, params_from_iter(values.clone()), |row| {
                    row.get("total")
                })?;

        let list_sql = format!(
            "
      SELECT *
      FROM memory_nodes
      {where_clause}
      ORDER BY importance DESC, updated_at DESC
      LIMIT ? OFFSET ?
    "
        );
        let mut list_values = values;
        list_values.push(SqliteValue::Integer(page_size));
        list_values.push(SqliteValue::Integer(offset));

        Ok(MemoryListPageResult {
            nodes: self.query_nodes(&list_sql, list_values)?,
            total: total.unwrap_or(0),
        })
    }

    /// `listAllNodes(userId?)` — `sqliteMemoryRepository.ts:187-189`.
    pub fn list_all_nodes(&self, user_id: Option<&str>) -> Result<Vec<MemoryNode>, MemoryError> {
        Ok(self
            .list_all_nodes_with_scope(user_id)?
            .into_iter()
            .map(|entry| entry.node)
            .collect())
    }

    /// `listAllNodesWithScope(userId?)` — `sqliteMemoryRepository.ts:191-210`.
    ///
    /// The branch tests the truthiness of the *raw* argument, not of the resolved
    /// user id: `listAllNodesWithScope('')` reads every row, while `'   '` is
    /// truthy in JavaScript and therefore reads the legacy-local rows.
    pub fn list_all_nodes_with_scope(
        &self,
        user_id: Option<&str>,
    ) -> Result<Vec<MemoryNodeWithScope>, MemoryError> {
        let scoped_user_id = resolve_user_id(user_id);
        let scoped = matches!(user_id, Some(value) if !value.is_empty());
        if scoped {
            self.query_scoped_nodes(
                "SELECT * FROM memory_nodes WHERE user_id = ? ORDER BY importance DESC, updated_at DESC",
                vec![SqliteValue::Text(scoped_user_id)],
            )
        } else {
            self.query_scoped_nodes(
                "SELECT * FROM memory_nodes ORDER BY importance DESC, updated_at DESC",
                Vec::new(),
            )
        }
    }

    // ─── Writers ───────────────────────────────────────────────────────────

    /// `insertNode(personaId, node, userId?)` — `sqliteMemoryRepository.ts:212-238`.
    ///
    /// `created_at` and `updated_at` share one `new Date().toISOString()` stamp,
    /// and the row is followed by an `add` history entry.
    pub fn insert_node(
        &self,
        persona_id: &str,
        node: &MemoryNode,
        user_id: Option<&str>,
    ) -> Result<(), MemoryError> {
        let scoped_user_id = resolve_user_id(user_id);
        let now = now_iso();
        self.connection.execute(
            "
        INSERT INTO memory_nodes (
          id, user_id, persona_id, type, content, embedding_json, importance, confidence, timestamp, metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ",
            params![
                node.id,
                scoped_user_id,
                persona_id,
                node.node_type.as_str(),
                node.content,
                embedding_json(node)?,
                node.importance,
                node.confidence,
                node.timestamp,
                metadata_json(node)?,
                now,
                now,
            ],
        )?;
        self.append_history(&node.id, "add", node, &now)
    }

    /// `updateNode(personaId, node, userId?)` — `sqliteMemoryRepository.ts:240-267`.
    ///
    /// The history entry is only appended when the `UPDATE` touched a row; an
    /// unmatched update is a silent no-op, like the source.
    pub fn update_node(
        &self,
        persona_id: &str,
        node: &MemoryNode,
        user_id: Option<&str>,
    ) -> Result<(), MemoryError> {
        let scoped_user_id = resolve_user_id(user_id);
        let now = now_iso();
        let changed = self.connection.execute(
            "
        UPDATE memory_nodes
        SET type = ?, content = ?, embedding_json = ?, importance = ?, confidence = ?, timestamp = ?, metadata_json = ?, updated_at = ?
        WHERE id = ? AND user_id = ? AND persona_id = ?
      ",
            params![
                node.node_type.as_str(),
                node.content,
                embedding_json(node)?,
                node.importance,
                node.confidence,
                node.timestamp,
                metadata_json(node)?,
                now,
                node.id,
                scoped_user_id,
                persona_id,
            ],
        )?;
        if changed > 0 {
            self.append_history(&node.id, "update", node, &now)?;
        }
        Ok(())
    }

    /// `appendHistory(nodeId, action, node, timestamp)` —
    /// `sqliteMemoryRepository.ts:303-310`.
    ///
    /// `JSON.stringify(node.metadata || {})`: an absent bag is stored as `{}`.
    fn append_history(
        &self,
        node_id: &str,
        action: &str,
        node: &MemoryNode,
        timestamp: &str,
    ) -> Result<(), MemoryError> {
        let metadata = node.metadata.clone().unwrap_or_default();
        self.connection.execute(
            "INSERT INTO memory_node_history (node_id, action, timestamp, content, metadata_json)
         VALUES (?, ?, ?, ?, ?)",
            params![
                node_id,
                action,
                timestamp,
                node.content,
                serde_json::to_string(&metadata)?
            ],
        )?;
        Ok(())
    }

    /// `getNodeById(nodeId)` — `sqliteMemoryRepository.ts:269-279`.
    pub fn get_node_by_id(
        &self,
        node_id: &str,
    ) -> Result<Option<MemoryNodeWithScope>, MemoryError> {
        let mut statement = self
            .connection
            .prepare("SELECT * FROM memory_nodes WHERE id = ? LIMIT 1")?;
        let mut rows = statement.query(params![node_id])?;
        match rows.next()? {
            Some(row) => Ok(Some(to_scoped_node(row)?)),
            None => Ok(None),
        }
    }

    /// `listNodeHistory(nodeId)` — `sqliteMemoryRepository.ts:281-301`.
    ///
    /// `JSON.parse(row.metadata_json || '{}')`: an empty or `NULL` column reads
    /// back as an empty bag.
    pub fn list_node_history(
        &self,
        node_id: &str,
    ) -> Result<Vec<MemoryNodeHistoryRow>, MemoryError> {
        let mut statement = self.connection.prepare(
            "SELECT action, timestamp, content, metadata_json
         FROM memory_node_history
         WHERE node_id = ?
         ORDER BY id ASC",
        )?;
        let mut rows = statement.query(params![node_id])?;
        let mut entries = Vec::new();
        while let Some(row) = rows.next()? {
            let raw_metadata = text_column(row, "metadata_json")?;
            entries.push(MemoryNodeHistoryRow {
                action: text_column(row, "action")?,
                timestamp: text_column(row, "timestamp")?,
                content: text_column(row, "content")?,
                metadata: if raw_metadata.is_empty() {
                    MemoryMetadata::new()
                } else {
                    parse_metadata_object(&raw_metadata)?
                },
            });
        }
        Ok(entries)
    }

    /// `deleteNode(personaId, nodeId, userId?)` — `sqliteMemoryRepository.ts:312-318`.
    pub fn delete_node(
        &self,
        persona_id: &str,
        node_id: &str,
        user_id: Option<&str>,
    ) -> Result<i64, MemoryError> {
        let scoped_user_id = resolve_user_id(user_id);
        let changed = self.connection.execute(
            "DELETE FROM memory_nodes WHERE user_id = ? AND persona_id = ? AND id = ?",
            params![scoped_user_id, persona_id, node_id],
        )?;
        Ok(changed as i64)
    }

    /// `updateMany(personaId, nodeIds, updates, userId?)` —
    /// `sqliteMemoryRepository.ts:320-359`.
    ///
    /// The set clause is built from the keys that are present, `updated_at` is
    /// always appended last, and the whole batch runs in one transaction whose
    /// affected-row counts are summed.
    pub fn update_many(
        &self,
        persona_id: &str,
        node_ids: &[String],
        updates: &MemoryNodeUpdates,
        user_id: Option<&str>,
    ) -> Result<i64, MemoryError> {
        let scoped_user_id = resolve_user_id(user_id);
        let ids = normalize_node_ids(node_ids);
        if ids.is_empty() {
            return Ok(0);
        }

        let mut set_clauses: Vec<&str> = Vec::new();
        let mut set_values: Vec<SqliteValue> = Vec::new();
        if let Some(node_type) = updates.node_type {
            set_clauses.push("type = ?");
            set_values.push(SqliteValue::Text(node_type.as_str().to_string()));
        }
        if let Some(importance) = updates.importance {
            set_clauses.push("importance = ?");
            set_values.push(SqliteValue::Real(importance));
        }
        if set_clauses.is_empty() {
            return Ok(0);
        }
        set_clauses.push("updated_at = ?");
        set_values.push(SqliteValue::Text(now_iso()));

        let sql = format!(
            "
      UPDATE memory_nodes
      SET {}
      WHERE user_id = ? AND persona_id = ? AND id = ?
    ",
            set_clauses.join(", ")
        );

        let transaction = self.connection.unchecked_transaction()?;
        let mut changes: i64 = 0;
        {
            let mut statement = transaction.prepare(&sql)?;
            for id in &ids {
                let mut values = set_values.clone();
                values.push(SqliteValue::Text(scoped_user_id.clone()));
                values.push(SqliteValue::Text(persona_id.to_string()));
                values.push(SqliteValue::Text(id.clone()));
                changes += statement.execute(params_from_iter(values))? as i64;
            }
        }
        transaction.commit()?;
        Ok(changes)
    }

    /// `deleteMany(personaId, nodeIds, userId?)` — `sqliteMemoryRepository.ts:361-377`.
    pub fn delete_many(
        &self,
        persona_id: &str,
        node_ids: &[String],
        user_id: Option<&str>,
    ) -> Result<i64, MemoryError> {
        let scoped_user_id = resolve_user_id(user_id);
        let ids = normalize_node_ids(node_ids);
        if ids.is_empty() {
            return Ok(0);
        }

        let transaction = self.connection.unchecked_transaction()?;
        let mut changes: i64 = 0;
        {
            let mut statement = transaction.prepare(
                "DELETE FROM memory_nodes WHERE user_id = ? AND persona_id = ? AND id = ?",
            )?;
            for id in &ids {
                changes += statement.execute(params![scoped_user_id, persona_id, id])? as i64;
            }
        }
        transaction.commit()?;
        Ok(changes)
    }

    /// `deleteByPersona(personaId, userId?)` — `sqliteMemoryRepository.ts:379-385`.
    pub fn delete_by_persona(
        &self,
        persona_id: &str,
        user_id: Option<&str>,
    ) -> Result<i64, MemoryError> {
        let scoped_user_id = resolve_user_id(user_id);
        let changed = self.connection.execute(
            "DELETE FROM memory_nodes WHERE user_id = ? AND persona_id = ?",
            params![scoped_user_id, persona_id],
        )?;
        Ok(changed as i64)
    }

    /// `getStorageSnapshot(limit = 5, personaId?)` —
    /// `sqliteMemoryRepository.ts:387-503`.
    ///
    /// `limit` mirrors the default argument: `None` (argument omitted) means `5`,
    /// a non-finite value also falls back to `5`, and a finite value is floored
    /// and clamped to `1..=50`. The three statements measure bytes with
    /// `LENGTH(CAST(x AS BLOB))` and coalesce the `SUM` of an empty selection to
    /// `0`, like the source.
    pub fn get_storage_snapshot(
        &self,
        limit: Option<f64>,
        persona_id: Option<&str>,
    ) -> Result<MemoryStorageSnapshot, MemoryError> {
        let normalized_limit = match limit {
            Some(value) if value.is_finite() => value.floor().clamp(1.0, 50.0) as i64,
            _ => 5,
        };
        let where_clause = if persona_id.is_some() {
            "WHERE persona_id = ?"
        } else {
            ""
        };
        let where_values: Vec<SqliteValue> = match persona_id {
            Some(persona_id) => vec![SqliteValue::Text(persona_id.to_string())],
            None => Vec::new(),
        };

        let summary_sql = format!(
            "
        SELECT
          COUNT(*) AS total_nodes,
          COALESCE(SUM(LENGTH(CAST(content AS BLOB))), 0) AS content_bytes,
          COALESCE(SUM(LENGTH(CAST(embedding_json AS BLOB))), 0) AS embedding_bytes,
          COALESCE(SUM(LENGTH(CAST(COALESCE(metadata_json, '') AS BLOB))), 0) AS metadata_bytes
        FROM memory_nodes
        {where_clause}
      "
        );
        let (total_nodes, content_bytes, embedding_bytes, metadata_bytes): (
            Option<i64>,
            Option<i64>,
            Option<i64>,
            Option<i64>,
        ) = self.connection.query_row(
            &summary_sql,
            params_from_iter(where_values.clone()),
            |row| {
                Ok((
                    row.get("total_nodes")?,
                    row.get("content_bytes")?,
                    row.get("embedding_bytes")?,
                    row.get("metadata_bytes")?,
                ))
            },
        )?;

        let content_bytes = content_bytes.unwrap_or(0);
        let embedding_bytes = embedding_bytes.unwrap_or(0);
        let metadata_bytes = metadata_bytes.unwrap_or(0);
        let summary = MemoryStorageSummary {
            total_nodes: total_nodes.unwrap_or(0),
            content_bytes,
            embedding_bytes,
            metadata_bytes,
            total_bytes: content_bytes + embedding_bytes + metadata_bytes,
        };

        let by_type_sql = format!(
            "
        SELECT
          type,
          COUNT(*) AS node_count,
          COALESCE(SUM(LENGTH(CAST(content AS BLOB))), 0) AS content_bytes,
          COALESCE(SUM(LENGTH(CAST(embedding_json AS BLOB))), 0) AS embedding_bytes,
          COALESCE(SUM(LENGTH(CAST(COALESCE(metadata_json, '') AS BLOB))), 0) AS metadata_bytes
        FROM memory_nodes
        {where_clause}
        GROUP BY type
        ORDER BY
          (content_bytes + embedding_bytes + metadata_bytes) DESC,
          node_count DESC
      "
        );
        let mut by_type = Vec::new();
        {
            let mut statement = self.connection.prepare(&by_type_sql)?;
            let mut rows = statement.query(params_from_iter(where_values.clone()))?;
            while let Some(row) = rows.next()? {
                let node_count: Option<i64> = row.get("node_count")?;
                let content_bytes: i64 = row.get::<_, Option<i64>>("content_bytes")?.unwrap_or(0);
                let embedding_bytes: i64 =
                    row.get::<_, Option<i64>>("embedding_bytes")?.unwrap_or(0);
                let metadata_bytes: i64 = row.get::<_, Option<i64>>("metadata_bytes")?.unwrap_or(0);
                by_type.push(MemoryStorageByType {
                    node_type: text_column(row, "type")?,
                    count: node_count.unwrap_or(0),
                    content_bytes,
                    embedding_bytes,
                    metadata_bytes,
                    total_bytes: content_bytes + embedding_bytes + metadata_bytes,
                });
            }
        }

        let largest_sql = format!(
            "
        SELECT
          id,
          type,
          LENGTH(CAST(content AS BLOB)) AS content_bytes,
          LENGTH(CAST(embedding_json AS BLOB)) AS embedding_bytes,
          LENGTH(CAST(COALESCE(metadata_json, '') AS BLOB)) AS metadata_bytes
        FROM memory_nodes
        {where_clause}
        ORDER BY
          (content_bytes + embedding_bytes + metadata_bytes) DESC,
          updated_at DESC
        LIMIT ?
      "
        );
        let mut largest_values = where_values;
        largest_values.push(SqliteValue::Integer(normalized_limit));
        let mut largest_nodes = Vec::new();
        {
            let mut statement = self.connection.prepare(&largest_sql)?;
            let mut rows = statement.query(params_from_iter(largest_values))?;
            while let Some(row) = rows.next()? {
                let content_bytes: i64 = row.get::<_, Option<i64>>("content_bytes")?.unwrap_or(0);
                let embedding_bytes: i64 =
                    row.get::<_, Option<i64>>("embedding_bytes")?.unwrap_or(0);
                let metadata_bytes: i64 = row.get::<_, Option<i64>>("metadata_bytes")?.unwrap_or(0);
                largest_nodes.push(MemoryStorageNodeSize {
                    id: text_column(row, "id")?,
                    node_type: text_column(row, "type")?,
                    content_bytes,
                    embedding_bytes,
                    metadata_bytes,
                    total_bytes: content_bytes + embedding_bytes + metadata_bytes,
                });
            }
        }

        Ok(MemoryStorageSnapshot {
            summary,
            by_type,
            largest_nodes,
        })
    }

    // ─── Row readers ───────────────────────────────────────────────────────

    /// `this.db.prepare(sql).all(…).map(toNode)`.
    fn query_nodes(
        &self,
        sql: &str,
        values: Vec<SqliteValue>,
    ) -> Result<Vec<MemoryNode>, MemoryError> {
        let mut statement = self.connection.prepare(sql)?;
        let mut rows = statement.query(params_from_iter(values))?;
        let mut nodes = Vec::new();
        while let Some(row) = rows.next()? {
            nodes.push(to_node(row)?);
        }
        Ok(nodes)
    }

    /// `this.db.prepare(sql).all(…).map((row) => ({ node, userId, personaId }))`.
    fn query_scoped_nodes(
        &self,
        sql: &str,
        values: Vec<SqliteValue>,
    ) -> Result<Vec<MemoryNodeWithScope>, MemoryError> {
        let mut statement = self.connection.prepare(sql)?;
        let mut rows = statement.query(params_from_iter(values))?;
        let mut entries = Vec::new();
        while let Some(row) = rows.next()? {
            entries.push(to_scoped_node(row)?);
        }
        Ok(entries)
    }
}

/// `JSON.stringify(node.embedding ?? [])`.
fn embedding_json(node: &MemoryNode) -> Result<String, MemoryError> {
    Ok(serde_json::to_string(&node.embedding)?)
}

/// `node.metadata ? JSON.stringify(node.metadata) : null`.
fn metadata_json(node: &MemoryNode) -> Result<Option<String>, MemoryError> {
    match &node.metadata {
        Some(metadata) => Ok(Some(serde_json::to_string(metadata)?)),
        None => Ok(None),
    }
}

/// `MEMORY_DB_PATH || MESSAGES_DB_PATH || '.local/messages.db'`, the default
/// argument of `sqliteMemoryRepository.ts:55`.
///
/// The relative default is anchored at `WORKSPACE_ROOT` through
/// [`db::default_db_path`](crate::db::default_db_path), exactly like
/// [`default_messages_db_path`](crate::messages_store::default_messages_db_path),
/// so the gateway and the scheduler agree on the file. JavaScript's `||` treats
/// an empty variable as absent; a whitespace-only variable is dropped as well
/// (module header, deviation 10).
pub fn default_memory_db_path() -> String {
    resolve_memory_db_path(|name| std::env::var(name).ok())
}

/// The injectable core of [`default_memory_db_path`].
///
/// The lookup is passed in so the precedence can be tested without touching the
/// process environment, which `std::env::set_var` would do for the whole test
/// binary — the same seam rationale as [`crate::model_hub::env::EnvOverrides`].
fn resolve_memory_db_path(env: impl Fn(&str) -> Option<String>) -> String {
    for name in ["MEMORY_DB_PATH", "MESSAGES_DB_PATH"] {
        if let Some(value) = env(name) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    default_db_path("messages.db")
}

impl MemoryRepository for SqliteMemoryRepository {
    fn list_nodes(
        &self,
        persona_id: &str,
        user_id: Option<&str>,
    ) -> Result<Vec<MemoryNode>, MemoryError> {
        SqliteMemoryRepository::list_nodes(self, persona_id, user_id)
    }

    fn list_nodes_page(
        &self,
        persona_id: &str,
        input: &MemoryListPageInput,
        user_id: Option<&str>,
    ) -> Result<MemoryListPageResult, MemoryError> {
        SqliteMemoryRepository::list_nodes_page(self, persona_id, input, user_id)
    }

    fn list_all_nodes(&self, user_id: Option<&str>) -> Result<Vec<MemoryNode>, MemoryError> {
        SqliteMemoryRepository::list_all_nodes(self, user_id)
    }

    fn insert_node(
        &self,
        persona_id: &str,
        node: &MemoryNode,
        user_id: Option<&str>,
    ) -> Result<(), MemoryError> {
        SqliteMemoryRepository::insert_node(self, persona_id, node, user_id)
    }

    fn update_node(
        &self,
        persona_id: &str,
        node: &MemoryNode,
        user_id: Option<&str>,
    ) -> Result<(), MemoryError> {
        SqliteMemoryRepository::update_node(self, persona_id, node, user_id)
    }

    fn delete_node(
        &self,
        persona_id: &str,
        node_id: &str,
        user_id: Option<&str>,
    ) -> Result<i64, MemoryError> {
        SqliteMemoryRepository::delete_node(self, persona_id, node_id, user_id)
    }

    fn update_many(
        &self,
        persona_id: &str,
        node_ids: &[String],
        updates: &MemoryNodeUpdates,
        user_id: Option<&str>,
    ) -> Result<i64, MemoryError> {
        SqliteMemoryRepository::update_many(self, persona_id, node_ids, updates, user_id)
    }

    fn delete_many(
        &self,
        persona_id: &str,
        node_ids: &[String],
        user_id: Option<&str>,
    ) -> Result<i64, MemoryError> {
        SqliteMemoryRepository::delete_many(self, persona_id, node_ids, user_id)
    }

    fn delete_by_persona(
        &self,
        persona_id: &str,
        user_id: Option<&str>,
    ) -> Result<i64, MemoryError> {
        SqliteMemoryRepository::delete_by_persona(self, persona_id, user_id)
    }

    fn list_all_nodes_with_scope(
        &self,
        user_id: Option<&str>,
    ) -> Result<Vec<MemoryNodeWithScope>, MemoryError> {
        SqliteMemoryRepository::list_all_nodes_with_scope(self, user_id)
    }

    fn get_node_by_id(&self, node_id: &str) -> Result<Option<MemoryNodeWithScope>, MemoryError> {
        SqliteMemoryRepository::get_node_by_id(self, node_id)
    }

    fn list_node_history(&self, node_id: &str) -> Result<Vec<MemoryNodeHistoryRow>, MemoryError> {
        SqliteMemoryRepository::list_node_history(self, node_id)
    }
}

#[cfg(test)]
#[path = "repository_tests.rs"]
mod tests;
