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

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    /// A database as 0.28.x left it: roots exist, none of them has a shared id.
    fn legacy_db() -> (tempfile::TempDir, Connection, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "PRAGMA user_version = 34;
             CREATE TABLE projects (
               id INTEGER PRIMARY KEY,
               path TEXT NOT NULL UNIQUE,
               name TEXT NOT NULL
             );
             CREATE TABLE sync_workspace_roots (
               id          TEXT PRIMARY KEY,
               project_id  INTEGER NOT NULL,
               rel_scope   TEXT NOT NULL DEFAULT '',
               enabled     INTEGER NOT NULL DEFAULT 1,
               created_at  INTEGER NOT NULL,
               updated_at  INTEGER NOT NULL,
               UNIQUE (project_id, rel_scope)
             );
             INSERT INTO projects (id, path, name) VALUES (1, '/tmp/demo', 'Pi  Desktop');
             INSERT INTO sync_workspace_roots
               (id, project_id, rel_scope, enabled, created_at, updated_at)
               VALUES ('root-1', 1, '', 1, 0, 0);",
        )
        .unwrap();
        (dir, conn, path)
    }

    #[test]
    fn an_existing_root_gains_the_identity_both_devices_derive() {
        let (_dir, conn, path) = legacy_db();
        migrate_v34_to_v35(&conn, &path).unwrap();
        let remote: String = conn
            .query_row(
                "SELECT remote_id FROM sync_workspace_roots WHERE id = 'root-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let expected = crate::workspace_identity::remote_root_id(
            &crate::workspace_identity::logical_project_id("Pi  Desktop"),
            "",
        );
        assert_eq!(remote, expected);
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 35);
    }

    #[test]
    fn a_table_that_already_has_the_column_is_only_backfilled() {
        let (_dir, conn, path) = legacy_db();
        conn.execute_batch(
            "ALTER TABLE sync_workspace_roots ADD COLUMN remote_id TEXT NOT NULL DEFAULT '';",
        )
        .unwrap();
        migrate_v34_to_v35(&conn, &path).unwrap();
        let remote: String = conn
            .query_row(
                "SELECT remote_id FROM sync_workspace_roots WHERE id = 'root-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(remote.len(), 40);
    }
}

/// The chain, not the step: 0.28.4 stamped `user_version = 34`, and a
/// database carrying that stamp must migrate instead of being turned away
/// before the v34 step is ever reached.
#[test]
fn a_database_stamped_34_migrates_through_the_open_path() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let name;
    {
        let db = crate::db::Database::open(&path).unwrap();
        let project = db.ensure_project("/tmp/stamped", false).unwrap();
        name = db.get_project(project).unwrap().unwrap().name;
        db.conn()
            .execute(
                "INSERT INTO sync_workspace_roots
                       (id, project_id, rel_scope, enabled, remote_id, created_at, updated_at)
                     VALUES ('root-stamped', ?1, '', 1, '', 0, 0)",
                crate::db::params![project],
            )
            .unwrap();
        db.conn()
            .execute_batch("PRAGMA user_version = 34;")
            .unwrap();
    }

    // Opening again is the upgrade a real user goes through.
    let db = crate::db::Database::open(&path).unwrap();
    let version: i64 = db
        .conn()
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    // Each later step runs in the same launch, so the file lands on the
    // current version rather than the one this step produces.
    assert_eq!(version, crate::db::SCHEMA_VERSION);
    let remote: String = db
        .conn()
        .query_row(
            "SELECT remote_id FROM sync_workspace_roots WHERE id = 'root-stamped'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        remote,
        crate::workspace_identity::remote_root_id(
            &crate::workspace_identity::logical_project_id(&name),
            ""
        )
    );
}
