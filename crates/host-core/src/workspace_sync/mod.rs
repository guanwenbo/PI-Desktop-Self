//! Workspace file sync — the read-only half.
//!
//! This module answers one question without touching user files: *what would a
//! push or a pull change?* It owns three pieces and nothing else:
//!
//! 1. `roots` — the directories a project opted into, stored as a logical id
//!    plus a project-relative scope. No absolute path ever reaches the vault, so
//!    another device can map the same logical root onto its own folder.
//! 2. `scan` — one bounded walk of a root using the shared workspace ignore
//!    layers, so the security denylist (`.env`, `*.pem`, `id_rsa`,
//!    `credentials.json`, `.git/objects`) can never be uploaded and build output
//!    is never mirrored.
//! 3. `plan` — the pure three-way classification of local filesystem, last-synced
//!    ledger, and remote manifest into pushes, pulls, and conflicts.
//!
//! Publication, conflict resolution, and every write path belong to a later
//! stage; a change listed here is a decision the user still has to make. That
//! split is deliberate: the git-shaped model ("show me what would happen, then
//! let me choose") is only trustworthy if the listing stage cannot write.

mod apply;
mod plan;
mod remote;
mod roots;
mod scan;

#[cfg(test)]
#[path = "run_tests.rs"]
mod run_tests;

#[cfg(test)]
#[path = "http_tests.rs"]
mod http_tests;

#[cfg(test)]
mod tests;

pub(crate) use apply::{quarantine_root, run, Direction, Resolution, RunRequest};
pub(crate) use plan::plan;
pub(crate) use remote::{publish_index_entry, IndexEntry, Store};
pub(crate) use roots::{adopt_root, adopted_remote_ids, all_roots, apply_updates, set_root};
pub(crate) use scan::{scan_root, ScanLimits};

use roots::{BaselineFile, SyncRoot};

use crate::db::{Database, Result};

/// A path-level record of what the filesystem currently holds under a root.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalFile {
    /// Project-relative, forward-slash separated, never empty.
    pub rel_path: String,
    pub size: i64,
    pub mtime_ms: i64,
}

/// One entry of the remote manifest. A path another device deleted is absent
/// here instead of carrying a tombstone flag: planning only needs to know the
/// file is gone, and the manifest is already the authority on that.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteFile {
    pub rel_path: String,
    pub size: i64,
    /// Storage ETag the remote reported for the current bytes.
    pub etag: String,
}

/// The enabled roots of a project, ordered by scope so output is stable.
pub(crate) fn enabled_roots(db: &Database, project_id: i64) -> Result<Vec<SyncRoot>> {
    roots::enabled_roots(db, project_id)
}

/// Read the ledger for one root. Kept beside `enabled_roots` because the caller
/// needs both under the same state lock, before the filesystem walk releases it.
pub(crate) fn baseline(db: &Database, root_id: &str) -> Result<Vec<BaselineFile>> {
    roots::baseline(db, root_id)
}
