use anyhow::Result;

use super::{
    append_policy_audit, begin_immediate, content_hash, log_policy_audit, revision_in_tx,
    switch_active_in_tx, validate_policy_key, PolicyError, PolicyRevision,
    POLICY_EVENT_ROLLED_BACK, STATUS_ACTIVE, STATUS_ARCHIVED,
};
use crate::db::{now_ms, Database};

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
    append_policy_audit(&tx, POLICY_EVENT_ROLLED_BACK, &switched)?;
    tx.commit()?;
    log_policy_audit(POLICY_EVENT_ROLLED_BACK, &switched);
    Ok(switched)
}
