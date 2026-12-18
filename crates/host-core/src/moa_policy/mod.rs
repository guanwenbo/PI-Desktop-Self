//! MoA consultation policy store: immutable revisions, atomic publish, and
//! rollback.
//!
//! `moa_policy_revision` is owned by host-core SQLite. Each row is an immutable
//! `(policy_key, revision)` snapshot; only its `status` moves between `draft`,
//! `active`, and `archived`. The partial unique index `ux_moa_policy_active`
//! guarantees at most one `active` row per `policy_key`, so a publish or
//! rollback is a single transaction that archives the current active row and
//! activates the target row. No `rolled_back` status exists: rolling back
//! reactivates the archived target.
//!
//! Interrupted publication recovery follows the `publication.pending`
//! semantics of the design: a staged revision is written as `draft` first and
//! the activation happens in its own transaction. [`recover_pending`]
//! reconciles a draft left behind by a crash by completing (or rejecting) the
//! switch. Because activation is itself atomic, recovery is idempotent and a
//! crash can never leave two active revisions.
mod publish;
mod rollback;
#[cfg(test)]
mod tests;

// Re-exported at the original `crate::moa_policy::*` paths; the draft and
// recovery helpers are exercised by the repository tests.
#[allow(unused_imports)]
pub use publish::{
    create_draft, delete_draft, import_approved, publish, recover_pending, update_draft,
};
pub use rollback::rollback;

use anyhow::Result;
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::audit;
use crate::db::Database;

/// The single consultation policy key owned by this product.
// Used by the RPC contract tests and reserved as the product policy key.
#[allow(dead_code)]
pub const POLICY_KEY_CONSULT_REFERENCE_MODELS: &str = "consult-reference-models";

/// Upper bound on one policy body, matching `moa.trajectory.maxBytes`
/// (256 KiB) so a policy never exceeds one trajectory-sized blob.
pub const MAX_POLICY_CONTENT_BYTES: usize = 256 * 1024;

// Draft staging is covered by the crash-recovery tests; retained in the store API.
#[allow(dead_code)]
pub const STATUS_DRAFT: &str = "draft";
pub const STATUS_ACTIVE: &str = "active";
pub const STATUS_ARCHIVED: &str = "archived";

pub const SOURCE_MANUAL: &str = "manual";
pub const SOURCE_IMPORT_APPROVED: &str = "import_approved";
pub const SOURCE_OPTIMIZER: &str = "optimizer";

pub const SOURCES: [&str; 3] = [SOURCE_MANUAL, SOURCE_IMPORT_APPROVED, SOURCE_OPTIMIZER];

/// Why a policy write was refused. Each variant maps to one wire error code;
/// a refusal never mutates the store.
#[derive(Debug)]
pub enum PolicyError {
    /// `moa_policy_get` / publish / rollback could not find the policy.
    #[allow(dead_code)] // constructed by the RPC layer's `moa_policy_get` mapping
    NotFound,
    /// The requested target revision does not exist for this policy key.
    RevisionNotFound,
    /// `expectedRevision` does not match the current active revision.
    RevisionConflict { expected: i64, actual: i64 },
    /// Rollback target is already the active revision.
    AlreadyActive,
    /// The stored content no longer hashes to the recorded `content_hash`.
    HashMismatch,
    /// Publish/import payload was rejected before touching the database.
    InvalidContent(String),
    /// The operation is not allowed for the target row (e.g. editing an
    /// active revision, or an unsupported source value).
    ValidationFailed(String),
    /// Unexpected database failure.
    Database(anyhow::Error),
}

impl PolicyError {
    /// Stable wire error code for the RPC layer.
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound => "NOT_FOUND",
            Self::RevisionNotFound => "REVISION_NOT_FOUND",
            Self::RevisionConflict { .. } => "REVISION_CONFLICT",
            Self::AlreadyActive => "ALREADY_ACTIVE",
            Self::HashMismatch => "HASH_MISMATCH",
            Self::InvalidContent(_) => "INVALID_CONTENT",
            Self::ValidationFailed(_) => "VALIDATION_FAILED",
            Self::Database(_) => "DB_ERROR",
        }
    }
}

impl std::fmt::Display for PolicyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound => write!(f, "no active policy revision"),
            Self::RevisionNotFound => write!(f, "policy revision not found"),
            Self::RevisionConflict { expected, actual } => {
                write!(
                    f,
                    "revision conflict: expected {expected}, active is {actual}"
                )
            }
            Self::AlreadyActive => write!(f, "target revision is already active"),
            Self::HashMismatch => write!(f, "policy content hash mismatch"),
            Self::InvalidContent(reason) => write!(f, "invalid policy content: {reason}"),
            Self::ValidationFailed(reason) => write!(f, "policy validation failed: {reason}"),
            Self::Database(error) => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for PolicyError {}

impl From<rusqlite::Error> for PolicyError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error.into())
    }
}

impl From<anyhow::Error> for PolicyError {
    fn from(error: anyhow::Error) -> Self {
        Self::Database(error)
    }
}

/// One immutable policy revision. `content` is returned only by the detail
/// reads; list callers receive it too because revisions are small and bounded.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PolicyRevision {
    pub id: i64,
    pub policy_key: String,
    pub revision: i64,
    pub content_hash: String,
    pub content: String,
    pub status: String,
    pub source: String,
    pub published_at: Option<i64>,
    pub created_at: i64,
}

/// Input for creating a new staged (draft) revision.
#[derive(Debug, Clone)]
// Staged revision input exercised by the draft/recovery tests.
#[allow(dead_code)]
pub struct NewRevision<'a> {
    pub policy_key: &'a str,
    pub content: &'a str,
    pub source: &'a str,
}

/// Result of an atomic publish. `created` is false when the same content hash
/// was already active and the existing revision was returned unchanged.
#[derive(Debug, Clone)]
pub struct PublishOutcome {
    pub revision: PolicyRevision,
    // Read by tests; true distinguishes a new revision from an idempotent replay.
    #[allow(dead_code)]
    pub created: bool,
}

const COLUMNS: &str = "id, policy_key, revision, content_hash, content, status, source, \
                       published_at, created_at";

fn row_to_revision(row: &rusqlite::Row<'_>) -> rusqlite::Result<PolicyRevision> {
    Ok(PolicyRevision {
        id: row.get(0)?,
        policy_key: row.get(1)?,
        revision: row.get(2)?,
        content_hash: row.get(3)?,
        content: row.get(4)?,
        status: row.get(5)?,
        source: row.get(6)?,
        published_at: row.get(7)?,
        created_at: row.get(8)?,
    })
}

/// SHA-256 of the exact stored content, hex encoded. This is the only hash
/// definition; publish, rollback, and recovery all verify against it.
pub fn content_hash(content: &str) -> String {
    hex::encode(Sha256::digest(content.as_bytes()))
}

fn validate_policy_key(policy_key: &str) -> Result<(), PolicyError> {
    if policy_key.trim().is_empty() {
        return Err(PolicyError::ValidationFailed(
            "policyKey must not be empty".to_string(),
        ));
    }
    if policy_key.contains('\0') {
        return Err(PolicyError::ValidationFailed(
            "policyKey must not contain NUL".to_string(),
        ));
    }
    Ok(())
}

fn validate_content(content: &str) -> Result<(), PolicyError> {
    if content.trim().is_empty() {
        return Err(PolicyError::InvalidContent(
            "content must not be empty".to_string(),
        ));
    }
    if content.contains('\0') {
        return Err(PolicyError::InvalidContent(
            "content must not contain NUL".to_string(),
        ));
    }
    if content.len() > MAX_POLICY_CONTENT_BYTES {
        return Err(PolicyError::InvalidContent(format!(
            "content exceeds {MAX_POLICY_CONTENT_BYTES} bytes"
        )));
    }
    Ok(())
}

fn validate_source(source: &str) -> Result<(), PolicyError> {
    if SOURCES.contains(&source) {
        Ok(())
    } else {
        Err(PolicyError::ValidationFailed(format!(
            "unsupported policy source: {source}"
        )))
    }
}

fn begin_immediate(conn: &rusqlite::Connection) -> Result<Transaction<'_>, PolicyError> {
    // A real `BEGIN IMMEDIATE`: take the write lock up front so a concurrent
    // writer is waited out before any read, instead of reading a stale
    // snapshot in a DEFERRED transaction and failing the upgrade with BUSY.
    rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)
        .map_err(PolicyError::from)
}

fn active_in_tx(
    tx: &Transaction<'_>,
    policy_key: &str,
) -> Result<Option<PolicyRevision>, PolicyError> {
    let sql = format!(
        "SELECT {COLUMNS} FROM moa_policy_revision WHERE policy_key = ?1 AND status = 'active'"
    );
    Ok(tx
        .query_row(&sql, params![policy_key], row_to_revision)
        .optional()?)
}

fn revision_in_tx(
    tx: &Transaction<'_>,
    policy_key: &str,
    revision: i64,
) -> Result<Option<PolicyRevision>, PolicyError> {
    let sql = format!(
        "SELECT {COLUMNS} FROM moa_policy_revision WHERE policy_key = ?1 AND revision = ?2"
    );
    Ok(tx
        .query_row(&sql, params![policy_key, revision], row_to_revision)
        .optional()?)
}

fn max_revision_in_tx(tx: &Transaction<'_>, policy_key: &str) -> Result<i64, PolicyError> {
    let max: Option<i64> = tx.query_row(
        "SELECT MAX(revision) FROM moa_policy_revision WHERE policy_key = ?1",
        params![policy_key],
        |row| row.get(0),
    )?;
    Ok(max.unwrap_or(0))
}

/// Flip the active pointer inside an open transaction: archive whatever is
/// currently active (except the target itself) and activate `target`.
fn switch_active_in_tx(
    tx: &Transaction<'_>,
    policy_key: &str,
    target_revision: i64,
    now: i64,
) -> Result<(), PolicyError> {
    tx.execute(
        "UPDATE moa_policy_revision SET status = 'archived'
         WHERE policy_key = ?1 AND status = 'active' AND revision <> ?2",
        params![policy_key, target_revision],
    )?;
    tx.execute(
        "UPDATE moa_policy_revision SET status = 'active', published_at = ?3
         WHERE policy_key = ?1 AND revision = ?2",
        params![policy_key, target_revision, now],
    )?;
    Ok(())
}

/// Read the active revision for `policy_key`.
pub fn get_active(db: &Database, policy_key: &str) -> Result<Option<PolicyRevision>, PolicyError> {
    validate_policy_key(policy_key)?;
    let sql = format!(
        "SELECT {COLUMNS} FROM moa_policy_revision WHERE policy_key = ?1 AND status = 'active'"
    );
    Ok(db
        .conn()
        .query_row(&sql, params![policy_key], row_to_revision)
        .optional()?)
}

/// Read one revision regardless of status.
// Retained query helper exercised by tests (revision listing/detail).
#[allow(dead_code)]
pub fn get_revision(
    db: &Database,
    policy_key: &str,
    revision: i64,
) -> Result<Option<PolicyRevision>, PolicyError> {
    validate_policy_key(policy_key)?;
    let sql = format!(
        "SELECT {COLUMNS} FROM moa_policy_revision WHERE policy_key = ?1 AND revision = ?2"
    );
    Ok(db
        .conn()
        .query_row(&sql, params![policy_key, revision], row_to_revision)
        .optional()?)
}

/// All revisions for a policy key, oldest first.
// Retained query helper exercised by tests (revision listing/detail).
#[allow(dead_code)]
pub fn list_revisions(db: &Database, policy_key: &str) -> Result<Vec<PolicyRevision>, PolicyError> {
    validate_policy_key(policy_key)?;
    let sql = format!(
        "SELECT {COLUMNS} FROM moa_policy_revision WHERE policy_key = ?1 ORDER BY revision ASC"
    );
    let mut stmt = db.conn().prepare(&sql)?;
    let rows = stmt.query_map(params![policy_key], row_to_revision)?;
    let mut revisions = Vec::new();
    for row in rows {
        revisions.push(row?);
    }
    Ok(revisions)
}

/// Highest revision number for a key, or `0` when none exists.
// Retained query helper exercised by tests (revision listing/detail).
#[allow(dead_code)]
pub fn latest_revision_number(db: &Database, policy_key: &str) -> Result<i64, PolicyError> {
    validate_policy_key(policy_key)?;
    let tx = begin_immediate(db.conn())?;
    let max = max_revision_in_tx(&tx, policy_key)?;
    tx.commit()?;
    Ok(max)
}

/// Commit helper used by tests: asserts the DB-level invariant that a policy
/// key has at most one active row.
// Retained policy-store helper used by the repository tests and the
// single-active invariant check.
#[allow(dead_code)]
pub fn active_count(db: &Database, policy_key: &str) -> Result<i64, PolicyError> {
    let count: i64 = db.conn().query_row(
        "SELECT COUNT(*) FROM moa_policy_revision WHERE policy_key = ?1 AND status = 'active'",
        params![policy_key],
        |row| row.get(0),
    )?;
    Ok(count)
}

/// Audit event names written to `audit_log` for policy state changes.
const POLICY_EVENT_PUBLISHED: &str = "moa.policy.published";
const POLICY_EVENT_ROLLED_BACK: &str = "moa.policy.rolled_back";

/// Append the policy audit row inside the publish/rollback transaction so the
/// audit record commits or rolls back together with the policy pointer.
fn append_policy_audit(
    tx: &Transaction<'_>,
    event: &str,
    revision: &PolicyRevision,
) -> Result<(), PolicyError> {
    audit::append_tx(
        tx,
        event,
        None,
        json!({
            "event": event,
            "policyKey": revision.policy_key,
            "revision": revision.revision,
            "contentHash": revision.content_hash,
            "source": revision.source,
        }),
    )?;
    Ok(())
}

/// Application-log counterpart of the audit row; emitted only after commit.
fn log_policy_audit(event: &str, revision: &PolicyRevision) {
    tracing::info!(
        event = event,
        policy_key = %revision.policy_key,
        revision = revision.revision,
        content_hash = %revision.content_hash,
        source = %revision.source,
        "MoA policy audit event"
    );
}
