use anyhow::Result;
use rusqlite::{params, OptionalExtension, Transaction};

use super::{
    active_in_tx, append_policy_audit, begin_immediate, content_hash, log_policy_audit,
    max_revision_in_tx, revision_in_tx, row_to_revision, switch_active_in_tx, validate_content,
    validate_policy_key, validate_source, NewRevision, PolicyError, PolicyRevision, PublishOutcome,
    COLUMNS, POLICY_EVENT_PUBLISHED, SOURCE_IMPORT_APPROVED, STATUS_ACTIVE, STATUS_DRAFT,
};
use crate::db::{now_ms, Database};
/// Column values for one staged or activated revision row.
struct RevisionInsert<'a> {
    policy_key: &'a str,
    revision: i64,
    content: &'a str,
    status: &'a str,
    source: &'a str,
    published_at: Option<i64>,
    created_at: i64,
}

fn insert_revision_in_tx(
    tx: &Transaction<'_>,
    insert: RevisionInsert<'_>,
) -> Result<PolicyRevision, PolicyError> {
    let hash = content_hash(insert.content);
    tx.execute(
        "INSERT INTO moa_policy_revision
           (policy_key, revision, content_hash, content, status, source, published_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            insert.policy_key,
            insert.revision,
            hash,
            insert.content,
            insert.status,
            insert.source,
            insert.published_at,
            insert.created_at
        ],
    )?;
    let sql = format!(
        "SELECT {COLUMNS} FROM moa_policy_revision WHERE policy_key = ?1 AND revision = ?2"
    );
    Ok(tx.query_row(
        &sql,
        params![insert.policy_key, insert.revision],
        row_to_revision,
    )?)
}

/// Stage a new revision as `draft` (the `publication.pending` row). The
/// revision number is `MAX(revision) + 1` for the key, allocated inside the
/// same transaction so concurrent callers never collide.
// Draft-staging helper exercised by the draft/recovery tests.
#[allow(dead_code)]
pub fn create_draft(db: &Database, input: NewRevision<'_>) -> Result<PolicyRevision, PolicyError> {
    validate_policy_key(input.policy_key)?;
    validate_content(input.content)?;
    validate_source(input.source)?;
    let tx = begin_immediate(db.conn())?;
    let next = max_revision_in_tx(&tx, input.policy_key)? + 1;
    let created = insert_revision_in_tx(
        &tx,
        RevisionInsert {
            policy_key: input.policy_key,
            revision: next,
            content: input.content,
            status: STATUS_DRAFT,
            source: input.source,
            published_at: None,
            created_at: now_ms(),
        },
    )?;
    tx.commit()?;
    Ok(created)
}

/// Replace the content of a `draft` revision. Active and archived revisions
/// are immutable, so any other status is refused without writing.
// Draft-maintenance helper exercised by the draft/recovery tests.
#[allow(dead_code)]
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
// Draft-maintenance helper exercised by the draft/recovery tests.
#[allow(dead_code)]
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
        RevisionInsert {
            policy_key,
            revision: next,
            content,
            status: STATUS_ACTIVE,
            source,
            published_at: Some(now),
            created_at: now,
        },
    )?;
    append_policy_audit(&tx, POLICY_EVENT_PUBLISHED, &created)?;
    tx.commit()?;
    log_policy_audit(POLICY_EVENT_PUBLISHED, &created);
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
// Crash-recovery helper exercised by the draft/recovery tests.
#[allow(dead_code)]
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
