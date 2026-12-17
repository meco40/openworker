//! Family migrations_wire: runs the SQLite migration runner once at startup.
//!
//! The integrator calls [`build`] before any repository is opened. It migrates
//! every database and returns [`Services`], which keeps the resolved paths for
//! the rest of the process.

use betaclaw_core::migration_runner::{migrate_for_startup, DbPaths, MigrationError, StartupGuard};

/// Database paths of a process whose databases have been migrated.
pub struct Services {
    pub paths: DbPaths,
}

/// Keep the guard until startup completes, never in the long-lived services.
pub fn build(paths: DbPaths) -> Result<(Services, StartupGuard), MigrationError> {
    let guard = migrate_for_startup(&paths)?;
    Ok((Services { paths }, guard))
}
