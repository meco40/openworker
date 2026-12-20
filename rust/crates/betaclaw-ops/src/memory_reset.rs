//! `betaclaw-scheduler memory-reset` replaces `pnpm run memory:reset`
//! (`scripts/memory-reset.ts`).
//!
//! It deletes every row of `memory_nodes` in the messages database
//! (`MESSAGES_DB_PATH`). The Mem0 pass of the script is gone with the Mem0 provider.
//! Like the script it has no confirmation flag and no dry run: running the command is
//! the reset. The arguments are ignored.
//!
//! Output: one JSON report on stdout (exit 0). A failure prints
//! `{ "ok": false, "error": ... }` on stderr (exit 1), as the script does.

use std::path::Path;

use rusqlite::Connection;
use serde_json::{json, Value as Json};

use super::{has_table, messages_db_path};

/// `busy_timeout = 8000` of the script's writable connection.
const BUSY_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(8_000);

/// Runs the reset. Returns the exit status.
pub async fn run(_args: &[String]) -> i32 {
    match reset() {
        Ok(report) => {
            println!("{}", pretty(&report));
            0
        }
        Err(message) => {
            eprintln!("{}", error_json(&message));
            1
        }
    }
}

/// `JSON.stringify(value, null, 2)`.
pub fn pretty(value: &Json) -> String {
    serde_json::to_string_pretty(value).unwrap_or_default()
}

/// `JSON.stringify({ ok: false, error }, null, 2)`.
pub fn error_json(message: &str) -> String {
    pretty(&json!({ "ok": false, "error": message }))
}

/// `reset()` of the script without the Mem0 pass.
fn reset() -> Result<Json, String> {
    let messages_path = messages_db_path();
    let local = reset_local_memory(&messages_path)?;
    Ok(json!({
        "ok": true,
        "messagesDbPath": messages_path,
        "local": { "before": local.before, "deleted": local.deleted, "remaining": local.remaining },
    }))
}

/// Counts of `resetLocalMemory`.
#[derive(Debug, PartialEq)]
pub struct LocalResetSummary {
    pub before: i64,
    pub deleted: i64,
    pub remaining: i64,
}

/// `resetLocalMemory` (`memory-reset.ts:102-125`): a missing file or table counts as empty.
pub fn reset_local_memory(messages_path: &str) -> Result<LocalResetSummary, String> {
    let empty = LocalResetSummary {
        before: 0,
        deleted: 0,
        remaining: 0,
    };
    if !Path::new(messages_path).exists() {
        return Ok(empty);
    }

    let db = Connection::open(messages_path).map_err(|error| error.to_string())?;
    db.busy_timeout(BUSY_TIMEOUT)
        .map_err(|error| error.to_string())?;
    if !has_table(&db, "memory_nodes") {
        return Ok(empty);
    }

    let count = |db: &Connection| -> Result<i64, String> {
        db.query_row("SELECT COUNT(*) FROM memory_nodes", [], |row| row.get(0))
            .map_err(|error| error.to_string())
    };
    let before = count(&db)?;
    let deleted = db
        .execute("DELETE FROM memory_nodes", [])
        .map_err(|error| error.to_string())? as i64;
    let remaining = count(&db)?;
    Ok(LocalResetSummary {
        before,
        deleted,
        remaining,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn database(statements: &[&str]) -> tempfile_path::TempDb {
        let db = tempfile_path::TempDb::new();
        let connection = Connection::open(&db.path).unwrap();
        for statement in statements {
            connection.execute_batch(statement).unwrap();
        }
        db
    }

    /// A throwaway database file in the system temp directory.
    mod tempfile_path {
        use std::path::PathBuf;

        pub struct TempDb {
            pub path: String,
        }

        impl TempDb {
            pub fn new() -> Self {
                let name = format!("betaclaw-memory-reset-{}.db", uuid::Uuid::new_v4());
                let path: PathBuf = std::env::temp_dir().join(name);
                Self {
                    path: path.to_string_lossy().into_owned(),
                }
            }
        }

        impl Drop for TempDb {
            fn drop(&mut self) {
                let _ = std::fs::remove_file(&self.path);
            }
        }
    }

    #[test]
    fn a_missing_file_gives_empty_local_counts() {
        let missing = "/nonexistent-betaclaw-dir/none.db";
        assert_eq!(
            reset_local_memory(missing).unwrap(),
            LocalResetSummary {
                before: 0,
                deleted: 0,
                remaining: 0
            }
        );
    }

    #[test]
    fn local_reset_counts_before_and_after() {
        let messages = database(&["CREATE TABLE memory_nodes (id TEXT);
             INSERT INTO memory_nodes VALUES ('a'), ('b'), ('c');"]);
        assert_eq!(
            reset_local_memory(&messages.path).unwrap(),
            LocalResetSummary {
                before: 3,
                deleted: 3,
                remaining: 0
            }
        );
    }

    #[test]
    fn the_error_report_has_the_script_shape() {
        assert_eq!(
            error_json("boom"),
            "{\n  \"ok\": false,\n  \"error\": \"boom\"\n}"
        );
    }
}
