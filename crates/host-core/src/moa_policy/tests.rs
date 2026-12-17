use super::*;
use crate::db::Database;
use rusqlite::params;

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

fn audit_payloads(db: &Database, kind: &str) -> Vec<serde_json::Value> {
    let mut stmt = db
        .conn()
        .prepare("SELECT payload_json FROM audit_log WHERE kind = ?1 ORDER BY id ASC")
        .expect("prepare audit query");
    let rows = stmt
        .query_map([kind], |row| row.get::<_, String>(0))
        .expect("query audit rows");
    rows.map(|row| serde_json::from_str(&row.expect("audit payload")).expect("audit json"))
        .collect()
}

#[test]
fn publish_and_rollback_write_policy_audit_events() {
    let dir = tempfile::tempdir().unwrap();
    let db = open_db(&dir);
    publish(&db, KEY, "v1 body", 0, SOURCE_MANUAL).unwrap();

    let published = audit_payloads(&db, "moa.policy.published");
    assert_eq!(published.len(), 1);
    assert_eq!(published[0]["event"], "moa.policy.published");
    assert_eq!(published[0]["policyKey"], KEY);
    assert_eq!(published[0]["revision"], 1);
    assert_eq!(published[0]["contentHash"], content_hash("v1 body"));
    assert_eq!(published[0]["source"], SOURCE_MANUAL);

    // Idempotent replay and rejected publishes never add an audit row.
    assert!(
        !publish(&db, KEY, "v1 body", 0, SOURCE_MANUAL)
            .unwrap()
            .created
    );
    assert!(publish(&db, KEY, "v2 body", 0, SOURCE_MANUAL).is_err());
    assert_eq!(audit_payloads(&db, "moa.policy.published").len(), 1);

    publish(&db, KEY, "v2 body", 1, SOURCE_OPTIMIZER).unwrap();
    let published = audit_payloads(&db, "moa.policy.published");
    assert_eq!(published.len(), 2);
    assert_eq!(published[1]["revision"], 2);
    assert_eq!(published[1]["contentHash"], content_hash("v2 body"));
    assert_eq!(published[1]["source"], SOURCE_OPTIMIZER);

    // Rollback logs the target revision and its recorded source.
    rollback(&db, KEY, 1).unwrap();
    let rolled = audit_payloads(&db, "moa.policy.rolled_back");
    assert_eq!(rolled.len(), 1);
    assert_eq!(rolled[0]["event"], "moa.policy.rolled_back");
    assert_eq!(rolled[0]["policyKey"], KEY);
    assert_eq!(rolled[0]["revision"], 1);
    assert_eq!(rolled[0]["contentHash"], content_hash("v1 body"));
    assert_eq!(rolled[0]["source"], SOURCE_MANUAL);

    // Failed rollbacks (already active / tampered content) write nothing.
    let already = rollback(&db, KEY, 1).unwrap_err();
    assert_eq!(already.code(), "ALREADY_ACTIVE");
    db.conn()
        .execute(
            "UPDATE moa_policy_revision SET content = 'tampered' WHERE policy_key = ?1 AND revision = 2",
            params![KEY],
        )
        .unwrap();
    let mismatch = rollback(&db, KEY, 2).unwrap_err();
    assert_eq!(mismatch.code(), "HASH_MISMATCH");
    assert_eq!(audit_payloads(&db, "moa.policy.rolled_back").len(), 1);

    // Admin-approved import logs `published` with its own source.
    import_approved(&db, KEY, "imported body", 1, "admin-1").unwrap();
    let published = audit_payloads(&db, "moa.policy.published");
    assert_eq!(published.len(), 3);
    assert_eq!(published[2]["revision"], 3);
    assert_eq!(published[2]["contentHash"], content_hash("imported body"));
    assert_eq!(published[2]["source"], SOURCE_IMPORT_APPROVED);
}
