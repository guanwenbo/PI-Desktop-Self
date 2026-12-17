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

use anyhow::Result;
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::db::{now_ms, Database};

/// The single consultation policy key owned by this product.
pub const POLICY_KEY_CONSULT_REFERENCE_MODELS: &str = "consult-reference-models";

/// Upper bound on one policy body, matching `moa.trajectory.maxBytes`
/// (256 KiB) so a policy never exceeds one trajectory-sized blob.
pub const MAX_POLICY_CONTENT_BYTES: usize = 256 * 1024;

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

fn insert_revision_in_tx(
    tx: &Transaction<'_>,
    policy_key: &str,
    revision: i64,
    content: &str,
    status: &str,
    source: &str,
    published_at: Option<i64>,
    created_at: i64,
) -> Result<PolicyRevision, PolicyError> {
    let hash = content_hash(content);
    tx.execute(
        "INSERT INTO moa_policy_revision
           (policy_key, revision, content_hash, content, status, source, published_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            policy_key,
            revision,
            hash,
            content,
            status,
            source,
            published_at,
            created_at
        ],
    )?;
    let sql = format!(
        "SELECT {COLUMNS} FROM moa_policy_revision WHERE policy_key = ?1 AND revision = ?2"
    );
    Ok(tx.query_row(&sql, params![policy_key, revision], row_to_revision)?)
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
pub fn latest_revision_number(db: &Database, policy_key: &str) -> Result<i64, PolicyError> {
    validate_policy_key(policy_key)?;
    let tx = begin_immediate(db.conn())?;
    let max = max_revision_in_tx(&tx, policy_key)?;
    tx.commit()?;
    Ok(max)
}

/// Stage a new revision as `draft` (the `publication.pending` row). The
/// revision number is `MAX(revision) + 1` for the key, allocated inside the
/// same transaction so concurrent callers never collide.
pub fn create_draft(db: &Database, input: NewRevision<'_>) -> Result<PolicyRevision, PolicyError> {
    validate_policy_key(input.policy_key)?;
    validate_content(input.content)?;
    validate_source(input.source)?;
    let tx = begin_immediate(db.conn())?;
    let next = max_revision_in_tx(&tx, input.policy_key)? + 1;
    let created = insert_revision_in_tx(
        &tx,
        input.policy_key,
        next,
        input.content,
        STATUS_DRAFT,
        input.source,
        None,
        now_ms(),
    )?;
    tx.commit()?;
    Ok(created)
}

/// Replace the content of a `draft` revision. Active and archived revisions
/// are immutable, so any other status is refused without writing.
pub fn update_draft(
    db: &Database,
    policy_key: &str,
    revision: i64,
    content: &str,
) -> Result<PolicyRevision, PolicyError> {
    validate_policy_key(policy_key)?;
    validate_content(content)?;
    let tx = begin_immediate(db.conn())?;
    let existing =
        revision_in_tx(&tx, policy_key, revision)?.ok_or(PolicyError::RevisionNotFound)?;
    if existing.status != STATUS_DRAFT {
        return Err(PolicyError::ValidationFailed(format!(
            "revision {revision} is {}; only draft revisions can be edited",
            existing.status
        )));
    }
    let hash = content_hash(content);
    tx.execute(
        "UPDATE moa_policy_revision SET content = ?3, content_hash = ?4
         WHERE policy_key = ?1 AND revision = ?2 AND status = 'draft'",
        params![policy_key, revision, content, hash],
    )?;
    let updated =
        revision_in_tx(&tx, policy_key, revision)?.ok_or(PolicyError::RevisionNotFound)?;
    tx.commit()?;
    Ok(updated)
}

/// Remove a `draft` revision. Published revisions are never deleted.
pub fn delete_draft(db: &Database, policy_key: &str, revision: i64) -> Result<bool, PolicyError> {
    validate_policy_key(policy_key)?;
    let tx = begin_immediate(db.conn())?;
    let existing =
        revision_in_tx(&tx, policy_key, revision)?.ok_or(PolicyError::RevisionNotFound)?;
    if existing.status != STATUS_DRAFT {
        return Err(PolicyError::ValidationFailed(format!(
            "revision {revision} is {}; only draft revisions can be deleted",
            existing.status
        )));
    }
    let removed = tx.execute(
        "DELETE FROM moa_policy_revision
         WHERE policy_key = ?1 AND revision = ?2 AND status = 'draft'",
        params![policy_key, revision],
    )?;
    tx.commit()?;
    Ok(removed > 0)
}

/// Atomically publish `content` as the active revision.
///
/// The whole switch runs in one `IMMEDIATE` transaction: the current active
/// row becomes `archived`, and the new revision is inserted directly as
/// `active` with `published_at = now`. The partial unique index
/// `ux_moa_policy_active` is the last line of defence against two active rows.
///
/// * If the currently active revision already has the same content hash, the
///   call is idempotent and returns that revision with `created = false`.
/// * Otherwise `expected_revision` must equal the current active revision
///   (`0` when none is active); a mismatch returns [`PolicyError::RevisionConflict`].
pub fn publish(
    db: &Database,
    policy_key: &str,
    content: &str,
    expected_revision: i64,
    source: &str,
) -> Result<PublishOutcome, PolicyError> {
    validate_policy_key(policy_key)?;
    validate_content(content)?;
    validate_source(source)?;
    if expected_revision < 0 {
        return Err(PolicyError::ValidationFailed(
            "expectedRevision must not be negative".to_string(),
        ));
    }
    let hash = content_hash(content);
    let now = now_ms();
    let tx = begin_immediate(db.conn())?;
    let active = active_in_tx(&tx, policy_key)?;
    let actual = active.as_ref().map(|row| row.revision).unwrap_or(0);
    if let Some(current) = active.as_ref() {
        if current.content_hash == hash {
            // Same content already active: return the current revision as-is
            // without touching the pointer or the revision counter.
            tx.commit()?;
            return Ok(PublishOutcome {
                revision: current.clone(),
                created: false,
            });
        }
    }
    if expected_revision != actual {
        return Err(PolicyError::RevisionConflict {
            expected: expected_revision,
            actual,
        });
    }
    let next = max_revision_in_tx(&tx, policy_key)? + 1;
    if let Some(current) = active.as_ref() {
        tx.execute(
            "UPDATE moa_policy_revision SET status = 'archived'
             WHERE policy_key = ?1 AND revision = ?2 AND status = 'active'",
            params![policy_key, current.revision],
        )?;
    }
    let created = insert_revision_in_tx(
        &tx,
        policy_key,
        next,
        content,
        STATUS_ACTIVE,
        source,
        Some(now),
        now,
    )?;
    tx.commit()?;
    Ok(PublishOutcome {
        revision: created,
        created: true,
    })
}

/// Convenience wrapper for the admin-approved import path: identical to
/// [`publish`] with `source = "import_approved"`.
pub fn import_approved(
    db: &Database,
    policy_key: &str,
    content: &str,
    expected_revision: i64,
    _approved_by: &str,
) -> Result<PublishOutcome, PolicyError> {
    publish(
        db,
        policy_key,
        content,
        expected_revision,
        SOURCE_IMPORT_APPROVED,
    )
}

/// Atomically roll back to an archived revision.
///
/// The target must exist (`REVISION_NOT_FOUND`), must not already be active
/// (`ALREADY_ACTIVE`), and its stored content must still hash to the recorded
/// `content_hash` (`HASH_MISMATCH`, nothing is changed). On success the
/// current active row becomes `archived` and the target becomes `active` with
/// `published_at = now`; no new status is introduced.
pub fn rollback(
    db: &Database,
    policy_key: &str,
    target_revision: i64,
) -> Result<PolicyRevision, PolicyError> {
    validate_policy_key(policy_key)?;
    if target_revision < 1 {
        return Err(PolicyError::RevisionNotFound);
    }
    let tx = begin_immediate(db.conn())?;
    let target =
        revision_in_tx(&tx, policy_key, target_revision)?.ok_or(PolicyError::RevisionNotFound)?;
    if target.status == STATUS_ACTIVE {
        return Err(PolicyError::AlreadyActive);
    }
    if target.status != STATUS_ARCHIVED {
        return Err(PolicyError::ValidationFailed(format!(
            "revision {target_revision} is {}; only archived revisions can be rolled back to",
            target.status
        )));
    }
    if content_hash(&target.content) != target.content_hash {
        return Err(PolicyError::HashMismatch);
    }
    switch_active_in_tx(&tx, policy_key, target_revision, now_ms())?;
    let switched =
        revision_in_tx(&tx, policy_key, target_revision)?.ok_or(PolicyError::RevisionNotFound)?;
    tx.commit()?;
    Ok(switched)
}

/// Complete an interrupted publication for `policy_key`.
///
/// Publication is staged as a `draft` row before activation, so a crash
/// between the two steps leaves a pending draft behind. This routine is
/// idempotent and safe to call on startup or before the next publish:
///
/// * No draft row → `Ok(None)`, nothing changes.
/// * Draft row(s) present → the newest draft becomes the target. If its
///   content no longer matches its recorded hash, the call refuses with
///   `HASH_MISMATCH` and leaves every row untouched. Otherwise the current
///   active row and any stale drafts become `archived`, the target becomes
///   `active` with `published_at = now`, and the promoted revision is returned.
pub fn recover_pending(
    db: &Database,
    policy_key: &str,
) -> Result<Option<PolicyRevision>, PolicyError> {
    validate_policy_key(policy_key)?;
    let tx = begin_immediate(db.conn())?;
    let sql = format!(
        "SELECT {COLUMNS} FROM moa_policy_revision
         WHERE policy_key = ?1 AND status = 'draft'
         ORDER BY revision DESC LIMIT 1"
    );
    let pending = tx
        .query_row(&sql, params![policy_key], row_to_revision)
        .optional()?;
    let Some(pending) = pending else {
        tx.commit()?;
        return Ok(None);
    };
    if content_hash(&pending.content) != pending.content_hash {
        return Err(PolicyError::HashMismatch);
    }
    let now = now_ms();
    tx.execute(
        "UPDATE moa_policy_revision SET status = 'archived'
         WHERE policy_key = ?1 AND status = 'draft' AND revision <> ?2",
        params![policy_key, pending.revision],
    )?;
    switch_active_in_tx(&tx, policy_key, pending.revision, now)?;
    let promoted =
        revision_in_tx(&tx, policy_key, pending.revision)?.ok_or(PolicyError::RevisionNotFound)?;
    tx.commit()?;
    Ok(Some(promoted))
}

/// Commit helper used by tests: asserts the DB-level invariant that a policy
/// key has at most one active row.
pub fn active_count(db: &Database, policy_key: &str) -> Result<i64, PolicyError> {
    let count: i64 = db.conn().query_row(
        "SELECT COUNT(*) FROM moa_policy_revision WHERE policy_key = ?1 AND status = 'active'",
        params![policy_key],
        |row| row.get(0),
    )?;
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open_db(dir: &tempfile::TempDir) -> Database {
        Database::open(&dir.path().join("pi.sqlite")).expect("open test database")
    }

    const KEY: &str = POLICY_KEY_CONSULT_REFERENCE_MODELS;

    fn publish_v1(db: &Database, content: &str) -> PolicyRevision {
        publish(db, KEY, content, 0, SOURCE_MANUAL)
            .expect("publish first revision")
            .revision
    }

    #[test]
    fn content_hash_is_sha256_hex() {
        let hash = content_hash("hello");
        assert_eq!(
            hash,
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
        assert_eq!(hash.len(), 64);
    }

    #[test]
    fn publish_creates_revision_one_as_active() {
        let dir = tempfile::tempdir().unwrap();
        let db = open_db(&dir);
        let outcome = publish(&db, KEY, "policy body", 0, SOURCE_MANUAL).unwrap();
        assert!(outcome.created);
        let rev = outcome.revision;
        assert_eq!(rev.revision, 1);
        assert_eq!(rev.status, STATUS_ACTIVE);
        assert_eq!(rev.source, SOURCE_MANUAL);
        assert_eq!(rev.content_hash, content_hash("policy body"));
        assert!(rev.published_at.is_some());
        assert_eq!(active_count(&db, KEY).unwrap(), 1);
        let active = get_active(&db, KEY).unwrap().expect("active exists");
        assert_eq!(active.revision, 1);
    }

    #[test]
    fn publish_with_same_content_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let db = open_db(&dir);
        let first = publish(&db, KEY, "same body", 0, SOURCE_MANUAL).unwrap();
        // Replaying the same publish, even with a stale expectedRevision,
        // returns the existing active revision instead of creating a new one.
        let second = publish(&db, KEY, "same body", 0, SOURCE_MANUAL).unwrap();
        assert!(!second.created);
        assert_eq!(second.revision.revision, first.revision.revision);
        assert_eq!(second.revision.content_hash, first.revision.content_hash);
        let third = publish(&db, KEY, "same body", 7, SOURCE_OPTIMIZER).unwrap();
        assert!(!third.created);
        assert_eq!(third.revision.revision, 1);
        assert_eq!(list_revisions(&db, KEY).unwrap().len(), 1);
        assert_eq!(active_count(&db, KEY).unwrap(), 1);
    }

    #[test]
    fn publish_rejects_stale_expected_revision() {
        let dir = tempfile::tempdir().unwrap();
        let db = open_db(&dir);
        publish_v1(&db, "v1");
        let error = publish(&db, KEY, "v2", 0, SOURCE_MANUAL).unwrap_err();
        assert!(matches!(
            error,
            PolicyError::RevisionConflict {
                expected: 0,
                actual: 1
            }
        ));
        assert_eq!(error.code(), "REVISION_CONFLICT");
        // Nothing changed: still one active revision, revision 2 not created.
        assert_eq!(active_count(&db, KEY).unwrap(), 1);
        assert_eq!(get_active(&db, KEY).unwrap().unwrap().revision, 1);
        assert!(get_revision(&db, KEY, 2).unwrap().is_none());

        // Correct expectedRevision publishes revision 2 and archives 1.
        let second = publish(&db, KEY, "v2", 1, SOURCE_OPTIMIZER).unwrap();
        assert!(second.created);
        assert_eq!(second.revision.revision, 2);
        assert_eq!(second.revision.status, STATUS_ACTIVE);
        let old = get_revision(&db, KEY, 1).unwrap().unwrap();
        assert_eq!(old.status, STATUS_ARCHIVED);
        assert_eq!(active_count(&db, KEY).unwrap(), 1);
        assert_eq!(get_active(&db, KEY).unwrap().unwrap().revision, 2);
    }

    #[test]
    fn publish_waits_for_a_concurrent_writer_and_then_reports_revision_conflict() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("concurrent.sqlite");
        let db = Database::open(&path).unwrap();
        publish_v1(&db, "v1");

        // Another connection holds the write lock and publishes revision 2
        // before committing. `publish` must take the write lock up front
        // (BEGIN IMMEDIATE), wait for that commit, then compare against the
        // fresh active revision: expected 1 vs actual 2 -> REVISION_CONFLICT,
        // not a SQLITE_BUSY failure from a stale DEFERRED snapshot.
        let writer = Database::open(&path).unwrap();
        let tx = rusqlite::Transaction::new_unchecked(
            writer.conn(),
            rusqlite::TransactionBehavior::Immediate,
        )
        .unwrap();
        tx.execute(
            "UPDATE moa_policy_revision SET status = 'archived'
             WHERE policy_key = ?1 AND status = 'active'",
            params![KEY],
        )
        .unwrap();
        tx.execute(
            "INSERT INTO moa_policy_revision
               (policy_key, revision, content_hash, content, status, source, published_at, created_at)
             VALUES (?1, 2, ?2, 'v2', 'active', 'manual', 1, 1)",
            params![KEY, content_hash("v2")],
        )
        .unwrap();

        let handle = std::thread::spawn(move || publish(&db, KEY, "v3", 1, SOURCE_MANUAL));
        std::thread::sleep(std::time::Duration::from_millis(150));
        tx.commit().unwrap();

        let error = handle.join().unwrap().unwrap_err();
        assert!(
            matches!(
                error,
                PolicyError::RevisionConflict {
                    expected: 1,
                    actual: 2
                }
            ),
            "expected REVISION_CONFLICT, got {error:?}"
        );
        assert_eq!(active_count(&writer, KEY).unwrap(), 1);
    }

    #[test]
    fn publish_rejects_invalid_content_and_source() {
        let dir = tempfile::tempdir().unwrap();
        let db = open_db(&dir);
        let empty = publish(&db, KEY, "   ", 0, SOURCE_MANUAL).unwrap_err();
        assert_eq!(empty.code(), "INVALID_CONTENT");
        let huge = "x".repeat(MAX_POLICY_CONTENT_BYTES + 1);
        let too_big = publish(&db, KEY, &huge, 0, SOURCE_MANUAL).unwrap_err();
        assert_eq!(too_big.code(), "INVALID_CONTENT");
        let bad_source = publish(&db, KEY, "body", 0, "rogue").unwrap_err();
        assert_eq!(bad_source.code(), "VALIDATION_FAILED");
        let negative = publish(&db, KEY, "body", -1, SOURCE_MANUAL).unwrap_err();
        assert_eq!(negative.code(), "VALIDATION_FAILED");
        assert!(list_revisions(&db, KEY).unwrap().is_empty());
        // Exactly the byte limit is accepted.
        let exact = "x".repeat(MAX_POLICY_CONTENT_BYTES);
        assert!(publish(&db, KEY, &exact, 0, SOURCE_MANUAL).is_ok());
    }

    #[test]
    fn get_active_is_none_before_first_publish() {
        let dir = tempfile::tempdir().unwrap();
        let db = open_db(&dir);
        assert!(get_active(&db, KEY).unwrap().is_none());
        assert!(list_revisions(&db, KEY).unwrap().is_empty());
        assert_eq!(latest_revision_number(&db, KEY).unwrap(), 0);
    }

    #[test]
    fn rollback_switches_active_pointer_and_archives_previous() {
        let dir = tempfile::tempdir().unwrap();
        let db = open_db(&dir);
        publish_v1(&db, "v1 body");
        publish(&db, KEY, "v2 body", 1, SOURCE_OPTIMIZER).unwrap();
        publish(&db, KEY, "v3 body", 2, SOURCE_MANUAL).unwrap();

        let rolled = rollback(&db, KEY, 1).unwrap();
        assert_eq!(rolled.revision, 1);
        assert_eq!(rolled.status, STATUS_ACTIVE);
        assert_eq!(rolled.content, "v1 body");
        assert!(rolled.published_at.is_some());
        // Old active (3) is archived; 2 stays archived; exactly one active.
        assert_eq!(
            get_revision(&db, KEY, 3).unwrap().unwrap().status,
            STATUS_ARCHIVED
        );
        assert_eq!(
            get_revision(&db, KEY, 2).unwrap().unwrap().status,
            STATUS_ARCHIVED
        );
        assert_eq!(active_count(&db, KEY).unwrap(), 1);
        assert_eq!(get_active(&db, KEY).unwrap().unwrap().revision, 1);

        // Rolling back to the now-archived 3 works the other way.
        let forward = rollback(&db, KEY, 3).unwrap();
        assert_eq!(forward.revision, 3);
        assert_eq!(forward.status, STATUS_ACTIVE);
        assert_eq!(
            get_revision(&db, KEY, 1).unwrap().unwrap().status,
            STATUS_ARCHIVED
        );
        assert_eq!(active_count(&db, KEY).unwrap(), 1);
        // No rolled_back status is ever produced.
        for row in list_revisions(&db, KEY).unwrap() {
            assert!(
                [STATUS_DRAFT, STATUS_ACTIVE, STATUS_ARCHIVED].contains(&row.status.as_str()),
                "unexpected status {}",
                row.status
            );
        }
    }

    #[test]
    fn rollback_errors() {
        let dir = tempfile::tempdir().unwrap();
        let db = open_db(&dir);
        publish_v1(&db, "v1 body");

        let missing = rollback(&db, KEY, 99).unwrap_err();
        assert!(matches!(missing, PolicyError::RevisionNotFound));
        assert_eq!(missing.code(), "REVISION_NOT_FOUND");
        let zero = rollback(&db, KEY, 0).unwrap_err();
        assert!(matches!(zero, PolicyError::RevisionNotFound));

        let already = rollback(&db, KEY, 1).unwrap_err();
        assert!(matches!(already, PolicyError::AlreadyActive));
        assert_eq!(already.code(), "ALREADY_ACTIVE");
        // ALREADY_ACTIVE leaves the pointer untouched.
        assert_eq!(get_active(&db, KEY).unwrap().unwrap().revision, 1);
        assert_eq!(active_count(&db, KEY).unwrap(), 1);
    }

    #[test]
    fn rollback_refuses_tampered_content_with_hash_mismatch() {
        let dir = tempfile::tempdir().unwrap();
        let db = open_db(&dir);
        publish_v1(&db, "v1 body");
        publish(&db, KEY, "v2 body", 1, SOURCE_MANUAL).unwrap();

        // Simulate tampering with the archived revision's stored content.
        db.conn()
            .execute(
                "UPDATE moa_policy_revision SET content = 'tampered' WHERE policy_key = ?1 AND revision = 1",
                params![KEY],
            )
            .unwrap();

        let error = rollback(&db, KEY, 1).unwrap_err();
        assert!(matches!(error, PolicyError::HashMismatch));
        assert_eq!(error.code(), "HASH_MISMATCH");
        // The switch is refused: revision 2 is still the only active row.
        assert_eq!(get_active(&db, KEY).unwrap().unwrap().revision, 2);
        assert_eq!(
            get_revision(&db, KEY, 1).unwrap().unwrap().status,
            STATUS_ARCHIVED
        );
        assert_eq!(active_count(&db, KEY).unwrap(), 1);
    }

    #[test]
    fn rollback_refuses_draft_target() {
        let dir = tempfile::tempdir().unwrap();
        let db = open_db(&dir);
        publish_v1(&db, "v1 body");
        create_draft(
            &db,
            NewRevision {
                policy_key: KEY,
                content: "draft body",
                source: SOURCE_MANUAL,
            },
        )
        .unwrap();
        let error = rollback(&db, KEY, 2).unwrap_err();
        assert_eq!(error.code(), "VALIDATION_FAILED");
        assert_eq!(get_active(&db, KEY).unwrap().unwrap().revision, 1);
    }

    #[test]
    fn draft_crud_and_publish_ignore_drafts() {
        let dir = tempfile::tempdir().unwrap();
        let db = open_db(&dir);
        let draft = create_draft(
            &db,
            NewRevision {
                policy_key: KEY,
                content: "draft one",
                source: SOURCE_MANUAL,
            },
        )
        .unwrap();
        assert_eq!(draft.revision, 1);
        assert_eq!(draft.status, STATUS_DRAFT);
        assert!(draft.published_at.is_none());
        assert!(get_active(&db, KEY).unwrap().is_none());

        let updated = update_draft(&db, KEY, 1, "draft two").unwrap();
        assert_eq!(updated.content, "draft two");
        assert_eq!(updated.content_hash, content_hash("draft two"));

        // Publishing allocates the next number; the draft stays a draft and
        // the new revision becomes active.
        let published = publish(&db, KEY, "v1 body", 0, SOURCE_MANUAL).unwrap();
        assert_eq!(published.revision.revision, 2);
        assert_eq!(
            get_revision(&db, KEY, 1).unwrap().unwrap().status,
            STATUS_DRAFT
        );

        // Published revisions are immutable and cannot be deleted.
        let edit_active = update_draft(&db, KEY, 2, "changed").unwrap_err();
        assert_eq!(edit_active.code(), "VALIDATION_FAILED");
        let delete_active = delete_draft(&db, KEY, 2).unwrap_err();
        assert_eq!(delete_active.code(), "VALIDATION_FAILED");

        assert!(delete_draft(&db, KEY, 1).unwrap());
        assert!(get_revision(&db, KEY, 1).unwrap().is_none());
        let delete_missing = delete_draft(&db, KEY, 1).unwrap_err();
        assert!(matches!(delete_missing, PolicyError::RevisionNotFound));
        let update_missing = update_draft(&db, KEY, 9, "x").unwrap_err();
        assert!(matches!(update_missing, PolicyError::RevisionNotFound));
    }

    #[test]
    fn recover_pending_is_noop_without_a_draft() {
        let dir = tempfile::tempdir().unwrap();
        let db = open_db(&dir);
        assert!(recover_pending(&db, KEY).unwrap().is_none());
        publish_v1(&db, "v1 body");
        assert!(recover_pending(&db, KEY).unwrap().is_none());
        assert_eq!(get_active(&db, KEY).unwrap().unwrap().revision, 1);
        assert_eq!(active_count(&db, KEY).unwrap(), 1);
    }

    #[test]
    fn recover_pending_promotes_the_newest_draft_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let db = open_db(&dir);
        publish_v1(&db, "v1 body");
        let draft_a = create_draft(
            &db,
            NewRevision {
                policy_key: KEY,
                content: "pending v2",
                source: SOURCE_OPTIMIZER,
            },
        )
        .unwrap();
        let draft_b = create_draft(
            &db,
            NewRevision {
                policy_key: KEY,
                content: "pending v3",
                source: SOURCE_OPTIMIZER,
            },
        )
        .unwrap();
        assert_eq!(draft_a.revision, 2);
        assert_eq!(draft_b.revision, 3);

        let promoted = recover_pending(&db, KEY).unwrap().expect("draft promoted");
        assert_eq!(promoted.revision, 3);
        assert_eq!(promoted.status, STATUS_ACTIVE);
        assert_eq!(promoted.content, "pending v3");
        assert!(promoted.published_at.is_some());
        // Old active and the older stale draft are both archived.
        assert_eq!(
            get_revision(&db, KEY, 1).unwrap().unwrap().status,
            STATUS_ARCHIVED
        );
        assert_eq!(
            get_revision(&db, KEY, 2).unwrap().unwrap().status,
            STATUS_ARCHIVED
        );
        assert_eq!(active_count(&db, KEY).unwrap(), 1);

        // Re-running recovery after a crash is idempotent.
        assert!(recover_pending(&db, KEY).unwrap().is_none());
        assert_eq!(get_active(&db, KEY).unwrap().unwrap().revision, 3);
    }

    #[test]
    fn recover_pending_refuses_tampered_draft() {
        let dir = tempfile::tempdir().unwrap();
        let db = open_db(&dir);
        publish_v1(&db, "v1 body");
        create_draft(
            &db,
            NewRevision {
                policy_key: KEY,
                content: "pending v2",
                source: SOURCE_MANUAL,
            },
        )
        .unwrap();
        db.conn()
            .execute(
                "UPDATE moa_policy_revision SET content = 'tampered' WHERE policy_key = ?1 AND revision = 2",
                params![KEY],
            )
            .unwrap();
        let error = recover_pending(&db, KEY).unwrap_err();
        assert!(matches!(error, PolicyError::HashMismatch));
        // Nothing moved: v1 is still active, the draft is still a draft.
        assert_eq!(get_active(&db, KEY).unwrap().unwrap().revision, 1);
        assert_eq!(
            get_revision(&db, KEY, 2).unwrap().unwrap().status,
            STATUS_DRAFT
        );
        assert_eq!(active_count(&db, KEY).unwrap(), 1);
    }

    #[test]
    fn import_approved_records_its_source() {
        let dir = tempfile::tempdir().unwrap();
        let db = open_db(&dir);
        let outcome = import_approved(&db, KEY, "imported body", 0, "admin-1").unwrap();
        assert_eq!(outcome.revision.source, SOURCE_IMPORT_APPROVED);
        assert_eq!(outcome.revision.status, STATUS_ACTIVE);
        assert_eq!(outcome.revision.revision, 1);
        // Same import replayed is idempotent.
        let replay = import_approved(&db, KEY, "imported body", 0, "admin-1").unwrap();
        assert!(!replay.created);
        assert_eq!(replay.revision.revision, 1);
    }

    #[test]
    fn policy_keys_are_isolated() {
        let dir = tempfile::tempdir().unwrap();
        let db = open_db(&dir);
        publish(&db, KEY, "key a body", 0, SOURCE_MANUAL).unwrap();
        publish(&db, "other-policy", "key b body", 0, SOURCE_MANUAL).unwrap();
        assert_eq!(active_count(&db, KEY).unwrap(), 1);
        assert_eq!(active_count(&db, "other-policy").unwrap(), 1);
        let a = get_active(&db, KEY).unwrap().unwrap();
        let b = get_active(&db, "other-policy").unwrap().unwrap();
        assert_eq!(a.content, "key a body");
        assert_eq!(b.content, "key b body");
        assert_eq!(a.revision, 1);
        assert_eq!(b.revision, 1);
    }

    #[test]
    fn partial_unique_index_rejects_a_second_active_row() {
        let dir = tempfile::tempdir().unwrap();
        let db = open_db(&dir);
        publish_v1(&db, "v1 body");
        let result = db.conn().execute(
            "INSERT INTO moa_policy_revision
               (policy_key, revision, content_hash, content, status, source, created_at)
             VALUES (?1, 99, 'h', 'body', 'active', 'manual', 0)",
            params![KEY],
        );
        assert!(
            result.is_err(),
            "a second active row must be rejected by the index"
        );
        assert_eq!(active_count(&db, KEY).unwrap(), 1);
    }

    #[test]
    fn publish_rejects_empty_policy_key() {
        let dir = tempfile::tempdir().unwrap();
        let db = open_db(&dir);
        let error = publish(&db, "  ", "body", 0, SOURCE_MANUAL).unwrap_err();
        assert_eq!(error.code(), "VALIDATION_FAILED");
        assert!(get_active(&db, "").is_err());
    }
}
