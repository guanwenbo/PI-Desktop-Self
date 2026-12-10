//! Schema v35: a workspace root gets a device-independent remote id.
//!
//! Before this, a root's vault directory was named after the row id the
//! registering device generated, so two devices that opted the same project in
//! published into two different directories and could never read each other.
//! `remote_id` is derived from the project name and the scope — values both
//! devices can agree on — and existing rows are backfilled with the same
//! derivation the engine now uses.
//!
//! The column is added defensively: a database created by the current build
//! already gets it from the table DDL, so the migration checks first and then
//! only fills the rows that have no id yet.

use super::{create_migration_backup, Connection, Context, Path, Result};
use rusqlite::Transaction;

fn column_exists(tx: &Transaction<'_>, table: &str, column: &str) -> Result<bool> {
    let mut stmt = tx.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let name: String = row.get(1)?;
        if name == column {
            return Ok(true);
        }
    }
    Ok(false)
}

fn migrate_tx(tx: &Transaction<'_>) -> Result<()> {
    if !column_exists(tx, "sync_workspace_roots", "remote_id")? {
        tx.execute_batch(
            "ALTER TABLE sync_workspace_roots ADD COLUMN remote_id TEXT NOT NULL DEFAULT '';",
        )?;
    }
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_sync_workspace_roots_remote
           ON sync_workspace_roots(remote_id);",
    )?;
    let pending = {
        let mut stmt = tx.prepare(
            "SELECT r.id, r.rel_scope, p.name
               FROM sync_workspace_roots r
               JOIN projects p ON p.id = r.project_id
              WHERE r.remote_id = ''",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    for (id, scope, name) in pending {
        let logical = crate::workspace_identity::logical_project_id(&name);
        let remote = crate::workspace_identity::remote_root_id(&logical, &scope);
        tx.execute(
            "UPDATE sync_workspace_roots SET remote_id = ?1 WHERE id = ?2",
            rusqlite::params![remote, id],
        )?;
    }
    tx.pragma_update(None, "user_version", 35i64)?;
    Ok(())
}

pub(crate) fn migrate_v34_to_v35(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 34)?;
    let tx = conn.unchecked_transaction()?;
    migrate_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v34 to v35 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}
