//! Schema v34: the workspace file-sync ledger.
//!
//! `sync_workspace_roots` records the directories a project mirrors into the
//! cloud `workspace` category. Only a logical identity and a project-relative
//! scope are stored — never an absolute path, so another device can map the
//! same logical root onto its own folder.
//!
//! `sync_workspace_files` is the three-way comparison base: the `(size,
//! mtime_ms)` pair the local filesystem reported the last time a path was
//! synchronized, plus the remote `etag` observed then. A path whose local stat
//! still matches and whose remote etag still matches is unchanged; anything
//! else is a local change, a remote change, or a conflict. `sha256` stays NULL
//! until a conflict actually needs content comparison, because hashing every
//! file on every scan would cost more than the sync itself.
//!
//! `deleted_at` is the local tombstone: a recorded deletion that has not been
//! published yet. It is never an instruction to delete on another device until
//! the transport layer confirms the publication.
//!
//! The DDL is shared verbatim by the fresh schema and the v33 -> v34 migration;
//! `IF NOT EXISTS` keeps a second run harmless.

use super::{create_migration_backup, Connection, Context, Path, Result};
use rusqlite::Transaction;

pub(crate) const SYNC_WORKSPACE_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS sync_workspace_roots (
  id          TEXT PRIMARY KEY,
  project_id  INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  rel_scope   TEXT NOT NULL DEFAULT '',
  enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  remote_id   TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (project_id, rel_scope)
);
CREATE INDEX IF NOT EXISTS idx_sync_workspace_roots_project
  ON sync_workspace_roots(project_id);
CREATE INDEX IF NOT EXISTS idx_sync_workspace_roots_remote
  ON sync_workspace_roots(remote_id);

CREATE TABLE IF NOT EXISTS sync_workspace_files (
  root_id        TEXT NOT NULL REFERENCES sync_workspace_roots(id) ON DELETE CASCADE,
  rel_path       TEXT NOT NULL,
  size           INTEGER NOT NULL,
  mtime_ms       INTEGER NOT NULL,
  sha256         TEXT,
  remote_etag    TEXT,
  last_synced_at INTEGER,
  deleted_at     INTEGER,
  PRIMARY KEY (root_id, rel_path)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_sync_workspace_files_tombstones
  ON sync_workspace_files(root_id, deleted_at) WHERE deleted_at IS NOT NULL;
"#;

fn migrate_v33_to_v34_tx(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(SYNC_WORKSPACE_DDL)?;
    tx.pragma_update(None, "user_version", 34i64)?;
    Ok(())
}

pub(crate) fn migrate_v33_to_v34(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 33)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v33_to_v34_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v33 to v34 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{Database, SCHEMA_VERSION};
    use rusqlite::Connection;

    fn table_exists(conn: &Connection, name: &str) -> bool {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
            [name],
            |row| row.get(0),
        )
        .unwrap()
    }

    /// The fresh schema creates both tables and stamps the current version.
    #[test]
    fn fresh_schema_creates_the_ledger() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        assert_eq!(SCHEMA_VERSION, 34);
        let version: i64 = db
            .conn()
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        assert!(table_exists(db.conn(), "sync_workspace_roots"));
        assert!(table_exists(db.conn(), "sync_workspace_files"));
    }

    /// A v33 database (simulated by downgrading the stamp and dropping the
    /// tables in place, the fixture every migration test in this crate uses)
    /// upgrades to v34 on the next open without losing its projects.
    #[test]
    fn v33_upgrades_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        {
            let db = Database::open(&path).unwrap();
            db.conn()
                .execute_batch(
                    "DROP TABLE sync_workspace_files;
                     DROP TABLE sync_workspace_roots;
                     PRAGMA user_version = 33;",
                )
                .unwrap();
            db.ensure_project(dir.path().to_str().unwrap(), false)
                .unwrap();
        }
        let db = Database::open(&path).unwrap();
        let version: i64 = db
            .conn()
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        assert!(table_exists(db.conn(), "sync_workspace_roots"));
        assert!(table_exists(db.conn(), "sync_workspace_files"));
        assert_eq!(db.list_projects().unwrap().len(), 1);
    }
}
