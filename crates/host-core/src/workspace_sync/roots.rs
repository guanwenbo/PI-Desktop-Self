//! Root registration and the last-synced ledger.
//!
//! A root is `(logical id, project-relative scope)`. The id is what the vault
//! publishes so another device maps the same logical directory onto its own
//! folder; the project path never leaves this database.

use anyhow::bail;

use crate::db::{now_ms, params, Database, OptionalExtension, Result};

/// Longest accepted relative scope, in bytes. Long enough for any real folder
/// chain and short enough that a hostile value cannot become a path bomb.
pub(crate) const MAX_REL_SCOPE_LEN: usize = 512;

/// A directory a project opted into, addressed by logical id + relative scope.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SyncRoot {
    pub id: String,
    pub project_id: i64,
    pub rel_scope: String,
    pub enabled: bool,
    /// Where this root lives in the vault. Derived from the logical project id
    /// and the scope, so every device publishes and reads the same directory.
    pub remote_id: String,
}

/// One row of the last-synced ledger.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BaselineFile {
    pub rel_path: String,
    pub size: i64,
    pub mtime_ms: i64,
    /// The remote's identity for these bytes (the object id in the vault);
    /// `None` means the row exists but no publication was confirmed yet.
    pub remote_digest: Option<String>,
}

/// Normalize and validate a user-supplied project-relative scope.
///
/// Empty is the project root, which is the common case. Everything else is a
/// forward-slash relative path with no `.` / `..` component, no drive or
/// leading root, and no `.git` internals — the walk filters those anyway, but a
/// scope that names them is a user mistake worth reporting.
pub(crate) fn normalize_scope(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.contains('\0') {
        bail!("SYNC_WORKSPACE_INVALID_SCOPE: scope contains a NUL byte");
    }
    if trimmed.starts_with('/') || trimmed.contains(":/") {
        bail!("SYNC_WORKSPACE_INVALID_SCOPE: scope must be relative to the project");
    }
    let mut out = String::new();
    for segment in trimmed.replace('\\', "/").split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            bail!("SYNC_WORKSPACE_INVALID_SCOPE: scope may not step outside the project");
        }
        if segment == ".git" {
            bail!("SYNC_WORKSPACE_INVALID_SCOPE: git internals are never synchronized");
        }
        if !out.is_empty() {
            out.push('/');
        }
        out.push_str(segment);
    }
    if out.len() > MAX_REL_SCOPE_LEN {
        bail!("SYNC_WORKSPACE_INVALID_SCOPE: scope is longer than {MAX_REL_SCOPE_LEN} bytes");
    }
    Ok(out)
}

fn row_to_root(row: &rusqlite::Row<'_>) -> rusqlite::Result<SyncRoot> {
    Ok(SyncRoot {
        id: row.get(0)?,
        project_id: row.get(1)?,
        rel_scope: row.get(2)?,
        enabled: row.get::<_, i64>(3)? != 0,
        remote_id: row.get(4)?,
    })
}

/// Enabled roots of one project, ordered by scope.
pub(crate) fn enabled_roots(db: &Database, project_id: i64) -> Result<Vec<SyncRoot>> {
    let mut stmt = db.conn().prepare_cached(
        "SELECT id, project_id, rel_scope, enabled, remote_id
           FROM sync_workspace_roots
          WHERE project_id = ?1 AND enabled = 1
          ORDER BY rel_scope ASC",
    )?;
    let rows = stmt.query_map([project_id], row_to_root)?;
    let mut roots = Vec::new();
    for row in rows {
        roots.push(row?);
    }
    Ok(roots)
}

/// Create or re-enable one root. Disabling keeps the ledger, so re-enabling the
/// same scope resumes from the previous baseline instead of re-uploading.
pub(crate) fn set_root(
    db: &Database,
    project_id: i64,
    rel_scope: &str,
    enabled: bool,
) -> Result<SyncRoot> {
    let scope = normalize_scope(rel_scope)?;
    if db.get_project(project_id)?.is_none() {
        bail!("SYNC_WORKSPACE_NOT_FOUND: project {project_id} does not exist");
    }
    let logical = logical_id_for(db, project_id)?;
    let remote_id = crate::workspace_identity::remote_root_id(&logical, &scope);
    db.conn().execute(
        "INSERT INTO sync_workspace_roots
                (id, project_id, rel_scope, enabled, remote_id, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
         ON CONFLICT(project_id, rel_scope) DO UPDATE SET
           enabled = excluded.enabled,
           remote_id = CASE
             WHEN sync_workspace_roots.remote_id = '' THEN excluded.remote_id
             ELSE sync_workspace_roots.remote_id
           END,
           updated_at = excluded.updated_at",
        params![
            uuid::Uuid::new_v4().to_string(),
            project_id,
            scope,
            i64::from(enabled),
            remote_id,
            now_ms()
        ],
    )?;
    root_by_scope(db, project_id, &scope)
}

/// Bind a local directory to a root another device already published. The
/// remote id comes from the vault, so this device reads what the other one
/// wrote instead of publishing into a directory of its own.
pub(crate) fn adopt_root(
    db: &Database,
    project_id: i64,
    rel_scope: &str,
    remote_id: &str,
    enabled: bool,
) -> Result<SyncRoot> {
    let scope = normalize_scope(rel_scope)?;
    if db.get_project(project_id)?.is_none() {
        bail!("SYNC_WORKSPACE_NOT_FOUND: project {project_id} does not exist");
    }
    if remote_id.is_empty() {
        bail!("SYNC_WORKSPACE_INVALID: a remote root without an id cannot be adopted");
    }
    db.conn().execute(
        "INSERT INTO sync_workspace_roots
                (id, project_id, rel_scope, enabled, remote_id, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
         ON CONFLICT(project_id, rel_scope) DO UPDATE SET
           enabled = excluded.enabled,
           remote_id = excluded.remote_id,
           updated_at = excluded.updated_at",
        params![
            uuid::Uuid::new_v4().to_string(),
            project_id,
            scope,
            i64::from(enabled),
            remote_id,
            now_ms()
        ],
    )?;
    root_by_scope(db, project_id, &scope)
}

/// The logical project id both devices must agree on: the normalized name.
pub(crate) fn logical_id_for(db: &Database, project_id: i64) -> Result<String> {
    let project = db.get_project(project_id)?.ok_or_else(|| {
        anyhow::anyhow!("SYNC_WORKSPACE_NOT_FOUND: project {project_id} does not exist")
    })?;
    Ok(crate::workspace_identity::logical_project_id(&project.name))
}

fn root_by_scope(db: &Database, project_id: i64, scope: &str) -> Result<SyncRoot> {
    db.conn()
        .query_row(
            "SELECT id, project_id, rel_scope, enabled, remote_id
               FROM sync_workspace_roots
              WHERE project_id = ?1 AND rel_scope = ?2",
            params![project_id, scope],
            row_to_root,
        )
        .optional()?
        .ok_or_else(|| anyhow::anyhow!("SYNC_WORKSPACE_NOT_FOUND: root was not created"))
}

/// The last-synced ledger for one root, ordered by path. Tombstoned rows are
/// omitted: they carry a deletion that has not been published yet, not a file
/// the ledger still claims exists.
pub(crate) fn baseline(db: &Database, root_id: &str) -> Result<Vec<BaselineFile>> {
    let mut stmt = db.conn().prepare_cached(
        "SELECT rel_path, size, mtime_ms, remote_etag
           FROM sync_workspace_files
          WHERE root_id = ?1 AND deleted_at IS NULL
          ORDER BY rel_path ASC",
    )?;
    let rows = stmt.query_map([root_id], |row| {
        Ok(BaselineFile {
            rel_path: row.get(0)?,
            size: row.get(1)?,
            mtime_ms: row.get(2)?,
            remote_digest: row.get(3)?,
        })
    })?;
    let mut files = Vec::new();
    for row in rows {
        files.push(row?);
    }
    Ok(files)
}

/// Every registered root of one project, enabled or not, ordered by scope.

/// Which remote roots this device already maps, and to which project.
pub(crate) fn adopted_remote_ids(db: &Database) -> Result<std::collections::BTreeMap<String, i64>> {
    let mut stmt = db.conn().prepare_cached(
        "SELECT remote_id, project_id
           FROM sync_workspace_roots
          WHERE remote_id <> ''",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
    })?;
    let mut adopted = std::collections::BTreeMap::new();
    for row in rows {
        let (remote_id, project_id) = row?;
        adopted.insert(remote_id, project_id);
    }
    Ok(adopted)
}
pub(crate) fn all_roots(db: &Database, project_id: i64) -> Result<Vec<SyncRoot>> {
    let mut stmt = db.conn().prepare_cached(
        "SELECT id, project_id, rel_scope, enabled, remote_id
           FROM sync_workspace_roots
          WHERE project_id = ?1
          ORDER BY rel_scope ASC",
    )?;
    let rows = stmt.query_map([project_id], row_to_root)?;
    let mut roots = Vec::new();
    for row in rows {
        roots.push(row?);
    }
    Ok(roots)
}

/// Apply a run's ledger rows in one transaction, so an interrupted push cannot
/// leave the ledger claiming a state the disk or the remote does not have.
pub(crate) fn apply_updates(
    db: &Database,
    root_id: &str,
    updates: &[crate::workspace_sync::apply::LedgerUpdate],
) -> Result<()> {
    use crate::workspace_sync::apply::LedgerUpdate;
    let tx = db.conn().unchecked_transaction()?;
    let stamp = now_ms();
    for update in updates {
        match update {
            LedgerUpdate::Upsert {
                rel_path,
                size,
                mtime_ms,
                sha256,
                remote_digest,
            } => {
                tx.execute(
                    "INSERT INTO sync_workspace_files
                       (root_id, rel_path, size, mtime_ms, sha256, remote_etag, last_synced_at, deleted_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL)
                     ON CONFLICT(root_id, rel_path) DO UPDATE SET
                       size = excluded.size,
                       mtime_ms = excluded.mtime_ms,
                       sha256 = excluded.sha256,
                       remote_etag = excluded.remote_etag,
                       last_synced_at = excluded.last_synced_at,
                       deleted_at = NULL",
                    params![root_id, rel_path, size, mtime_ms, sha256, remote_digest, stamp],
                )?;
            }
            LedgerUpdate::Remove { rel_path } => {
                tx.execute(
                    "DELETE FROM sync_workspace_files WHERE root_id = ?1 AND rel_path = ?2",
                    params![root_id, rel_path],
                )?;
            }
        }
    }
    tx.commit()?;
    Ok(())
}
