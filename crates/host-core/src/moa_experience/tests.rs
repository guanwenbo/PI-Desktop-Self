use super::summary::{row_from_sql, ROW_COLUMNS};
use super::*;
use crate::db::Database;
use rusqlite::params;

fn test_db() -> (tempfile::TempDir, Database) {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
    (dir, db)
}

fn record_input(consultation_id: &str, session_id: &str) -> MoaExperienceRecordInput {
    MoaExperienceRecordInput {
        consultation_id: consultation_id.to_string(),
        session_id: session_id.to_string(),
        task_id: Some("task-1".to_string()),
        round: 3,
        seq: 1,
        trigger_source: "verifier".to_string(),
        trigger_reason: Some("uncertainty".to_string()),
        candidate_count: 2,
        injected: true,
        tokens_reference: 120,
        tokens_decision: 30,
        cost_usd: Some(0.25),
        latency_ms: 400,
        policy_revision: Some(1),
        created_at: Some(1_000),
    }
}

fn empty_finalize(consultation_id: &str) -> MoaExperienceFinalizeInput {
    MoaExperienceFinalizeInput {
        consultation_id: consultation_id.to_string(),
        adopted: None,
        outcome: None,
        timing_class: None,
        tokens_reference: None,
        tokens_decision: None,
        cost_usd: None,
        finalized_at: None,
        session_id: None,
        task_id: None,
        round: None,
        seq: None,
        trigger_source: None,
        trigger_reason: None,
        candidate_count: None,
        injected: None,
        latency_ms: None,
        policy_revision: None,
        created_at: None,
    }
}

fn fetch(db: &Database, consultation_id: &str) -> MoaExperienceRecord {
    db.conn()
        .prepare(&format!(
            "SELECT {ROW_COLUMNS} FROM moa_experience WHERE consultation_id = ?1"
        ))
        .unwrap()
        .query_row(params![consultation_id], row_from_sql)
        .unwrap()
}

fn count_rows(db: &Database) -> i64 {
    db.conn()
        .query_row("SELECT COUNT(*) FROM moa_experience", [], |row| row.get(0))
        .unwrap()
}

#[test]
fn record_inserts_first_stage_with_server_fixed_fields() {
    let (_dir, db) = test_db();
    let result = record(&db, record_input("s:1:1:verifier", "s")).unwrap();
    assert!(result.inserted);

    let row = fetch(&db, "s:1:1:verifier");
    assert_eq!(row.session_id, "s");
    assert_eq!(row.task_id.as_deref(), Some("task-1"));
    assert_eq!(row.turn_index, 3);
    assert_eq!(row.consultation_seq, 1);
    assert_eq!(row.trigger_source, "verifier");
    assert_eq!(row.trigger_reason.as_deref(), Some("uncertainty"));
    assert_eq!(row.candidate_count, 2);
    assert!(row.injected);
    assert_eq!(row.adopted, None);
    assert_eq!(row.outcome, "pending");
    assert_eq!(row.timing_class, None);
    assert_eq!(row.tokens_reference, 120);
    assert_eq!(row.tokens_decision, 30);
    assert_eq!(row.cost_usd, Some(0.25));
    assert_eq!(row.latency_ms, 400);
    assert_eq!(row.policy_revision, Some(1));
    assert_eq!(row.created_at, 1_000);
    assert_eq!(row.finalized_at, None);
}

#[test]
fn record_is_idempotent_and_never_modifies_an_existing_row() {
    let (_dir, db) = test_db();
    assert!(
        record(&db, record_input("s:1:1:verifier", "s"))
            .unwrap()
            .inserted
    );

    // Same consultation with different payload: ignored entirely.
    let mut replay = record_input("s:1:1:verifier", "other-session");
    replay.candidate_count = 99;
    replay.created_at = Some(5_000);
    let second = record(&db, replay).unwrap();
    assert!(!second.inserted);
    assert_eq!(count_rows(&db), 1);
    let row = fetch(&db, "s:1:1:verifier");
    assert_eq!(row.session_id, "s");
    assert_eq!(row.candidate_count, 2);
    assert_eq!(row.created_at, 1_000);
}

#[test]
fn finalize_updates_only_supplied_fields_and_keeps_adopted() {
    let (_dir, db) = test_db();
    record(&db, record_input("s:1:1:verifier", "s")).unwrap();

    // Adoption observer writes adopted=1 only.
    let mut observe = empty_finalize("s:1:1:verifier");
    observe.adopted = Some(true);
    observe.finalized_at = Some(2_000);
    assert!(finalize(&db, observe).unwrap().finalized);
    let row = fetch(&db, "s:1:1:verifier");
    assert_eq!(row.adopted, Some(true));
    assert_eq!(row.outcome, "pending");
    assert_eq!(row.finalized_at, Some(2_000));

    // Outcome scan supplies outcome/timingClass but not adopted (TC-051).
    let mut scan = empty_finalize("s:1:1:verifier");
    scan.outcome = Some("success".to_string());
    scan.timing_class = Some("normal".to_string());
    scan.finalized_at = Some(3_000);
    assert!(finalize(&db, scan.clone()).unwrap().finalized);
    let row = fetch(&db, "s:1:1:verifier");
    assert_eq!(row.adopted, Some(true), "adopted must survive the scan");
    assert_eq!(row.outcome, "success");
    assert_eq!(row.timing_class.as_deref(), Some("normal"));
    assert_eq!(row.finalized_at, Some(3_000));
    assert_eq!(row.tokens_reference, 120);
    assert_eq!(row.tokens_decision, 30);
    assert_eq!(row.cost_usd, Some(0.25));
    assert_eq!(count_rows(&db), 1);

    // Replaying the same scan changes nothing (idempotent).
    assert!(finalize(&db, scan).unwrap().finalized);
    let replayed = fetch(&db, "s:1:1:verifier");
    assert_eq!(replayed, row);

    // Explicit adopted=0 is applied when supplied.
    let mut explicit = empty_finalize("s:1:1:verifier");
    explicit.adopted = Some(false);
    finalize(&db, explicit).unwrap();
    assert_eq!(fetch(&db, "s:1:1:verifier").adopted, Some(false));
    assert_eq!(count_rows(&db), 1);
}

#[test]
fn finalize_inserts_missed_synthetic_record_without_first_stage() {
    let (_dir, db) = test_db();
    let mut input = empty_finalize("s:9:4:missed");
    input.session_id = Some("s".to_string());
    input.round = Some(4);
    input.seq = Some(9);
    input.trigger_source = Some("missed_scan".to_string());
    input.trigger_reason = Some("no_progress".to_string());
    input.outcome = Some("failure".to_string());
    input.timing_class = Some("missed".to_string());
    input.finalized_at = Some(7_000);
    assert!(finalize(&db, input.clone()).unwrap().finalized);

    let row = fetch(&db, "s:9:4:missed");
    assert_eq!(row.session_id, "s");
    assert_eq!(row.turn_index, 4);
    assert_eq!(row.consultation_seq, 9);
    assert_eq!(row.trigger_source, "missed_scan");
    assert_eq!(row.trigger_reason.as_deref(), Some("no_progress"));
    assert_eq!(row.candidate_count, 0);
    assert!(!row.injected);
    assert_eq!(row.adopted, None);
    assert_eq!(row.outcome, "failure");
    assert_eq!(row.timing_class.as_deref(), Some("missed"));
    assert_eq!(row.tokens_reference, 0);
    assert_eq!(row.tokens_decision, 0);
    assert_eq!(row.cost_usd, None);
    assert_eq!(row.latency_ms, 0);
    assert_eq!(row.created_at, 7_000);
    assert_eq!(row.finalized_at, Some(7_000));

    // Re-running the scan upserts the same row instead of duplicating it.
    assert!(finalize(&db, input).unwrap().finalized);
    assert_eq!(count_rows(&db), 1);
    assert_eq!(fetch(&db, "s:9:4:missed"), row);
}

#[test]
fn finalize_without_first_stage_requires_first_stage_fields() {
    let (_dir, db) = test_db();
    let mut input = empty_finalize("s:9:4:missed");
    input.outcome = Some("failure".to_string());
    let error = finalize(&db, input).unwrap_err();
    assert_eq!(error.code(), "VALIDATION_FAILED");
    assert!(error.to_string().contains("sessionId"));
    assert_eq!(count_rows(&db), 0);
}

#[test]
fn validation_rejects_unknown_enums_and_out_of_range_numbers() {
    let (_dir, db) = test_db();

    let mut bad_source = record_input("c1", "s");
    bad_source.trigger_source = "manual".to_string();
    assert_eq!(
        record(&db, bad_source).unwrap_err().code(),
        "VALIDATION_FAILED"
    );

    let mut bad_reason = record_input("c2", "s");
    bad_reason.trigger_reason = Some("bored".to_string());
    assert_eq!(
        record(&db, bad_reason).unwrap_err().code(),
        "VALIDATION_FAILED"
    );

    let mut bad_round = record_input("c3", "s");
    bad_round.round = -1;
    assert_eq!(
        record(&db, bad_round).unwrap_err().code(),
        "VALIDATION_FAILED"
    );

    let mut bad_cost = record_input("c4", "s");
    bad_cost.cost_usd = Some(f64::NAN);
    assert_eq!(
        record(&db, bad_cost).unwrap_err().code(),
        "VALIDATION_FAILED"
    );

    let mut bad_revision = record_input("c5", "s");
    bad_revision.policy_revision = Some(0);
    assert_eq!(
        record(&db, bad_revision).unwrap_err().code(),
        "VALIDATION_FAILED"
    );

    record(&db, record_input("c6", "s")).unwrap();
    let mut bad_outcome = empty_finalize("c6");
    bad_outcome.outcome = Some("done".to_string());
    assert_eq!(
        finalize(&db, bad_outcome).unwrap_err().code(),
        "VALIDATION_FAILED"
    );
    let mut bad_timing = empty_finalize("c6");
    bad_timing.timing_class = Some("late".to_string());
    assert_eq!(
        finalize(&db, bad_timing).unwrap_err().code(),
        "VALIDATION_FAILED"
    );
    let mut bad_tokens = empty_finalize("c6");
    bad_tokens.tokens_reference = Some(-5);
    assert_eq!(
        finalize(&db, bad_tokens).unwrap_err().code(),
        "VALIDATION_FAILED"
    );

    // Invalid calls wrote nothing.
    assert_eq!(count_rows(&db), 1);
    assert_eq!(fetch(&db, "c6").outcome, "pending");
}

#[test]
fn summary_aggregates_totals_success_cost_p95_and_timing() {
    let (_dir, db) = test_db();
    // 4 rows: 2 success, 1 failure, 1 pending.
    let seed = |id: &str, session: &str, created_at: i64, latency: i64, cost: Option<f64>| {
        let mut input = record_input(id, session);
        input.created_at = Some(created_at);
        input.latency_ms = latency;
        input.cost_usd = cost;
        record(&db, input).unwrap();
    };
    seed("c1", "s1", 100, 100, Some(1.0));
    seed("c2", "s1", 200, 200, Some(2.0));
    seed("c3", "s2", 300, 300, None);
    seed("c4", "s2", 400, 400, Some(3.0));

    let mut f = empty_finalize("c1");
    f.outcome = Some("success".to_string());
    f.timing_class = Some("normal".to_string());
    finalize(&db, f).unwrap();
    let mut f = empty_finalize("c2");
    f.outcome = Some("success".to_string());
    f.timing_class = Some("too_early".to_string());
    finalize(&db, f).unwrap();
    let mut f = empty_finalize("c3");
    f.outcome = Some("failure".to_string());
    f.timing_class = Some("too_late".to_string());
    finalize(&db, f).unwrap();
    // c4 stays pending with no timing class.

    let all = summary(&db, MoaExperienceSummaryQuery::default()).unwrap();
    assert_eq!(all.total, 4);
    assert!((all.success_rate - 0.5).abs() < 1e-9);
    // AVG ignores the NULL cost: (1 + 2 + 3) / 3 = 2.0.
    assert_eq!(all.avg_cost_usd, Some(2.0));
    // Nearest-rank P95 over [100, 200, 300, 400]: rank ceil(3.8) = 4 -> 400.
    assert_eq!(all.p95_latency_ms, 400);
    assert_eq!(
        all.timing,
        MoaTimingBreakdown {
            too_early: 1,
            too_late: 1,
            missed: 0,
            duplicate: 0,
            normal: 1,
        }
    );

    let s1 = summary(
        &db,
        MoaExperienceSummaryQuery {
            session_id: Some("s1".to_string()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(s1.total, 2);
    assert_eq!(s1.success_rate, 1.0);
    assert_eq!(s1.avg_cost_usd, Some(1.5));
    // P95 over [100, 200]: rank ceil(1.9) = 2 -> 200.
    assert_eq!(s1.p95_latency_ms, 200);

    let window = summary(
        &db,
        MoaExperienceSummaryQuery {
            since: Some(200),
            until: Some(300),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(window.total, 2);
    assert_eq!(window.timing.too_early, 1);
    assert_eq!(window.timing.too_late, 1);

    let empty = summary(
        &db,
        MoaExperienceSummaryQuery {
            since: Some(10_000),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(empty.total, 0);
    assert_eq!(empty.success_rate, 0.0);
    assert_eq!(empty.avg_cost_usd, None);
    assert_eq!(empty.p95_latency_ms, 0);
    assert_eq!(empty.timing, MoaTimingBreakdown::default());

    let bad = summary(
        &db,
        MoaExperienceSummaryQuery {
            since: Some(300),
            until: Some(200),
            ..Default::default()
        },
    )
    .unwrap_err();
    assert_eq!(bad.code(), "VALIDATION_FAILED");
}

#[test]
fn summary_counts_all_timing_classes() {
    let (_dir, db) = test_db();
    for (index, class) in ["too_early", "too_late", "missed", "duplicate", "normal"]
        .iter()
        .enumerate()
    {
        let id = format!("c{index}");
        record(&db, record_input(&id, "s")).unwrap();
        let mut f = empty_finalize(&id);
        f.timing_class = Some(class.to_string());
        finalize(&db, f).unwrap();
    }
    let all = summary(&db, MoaExperienceSummaryQuery::default()).unwrap();
    assert_eq!(
        all.timing,
        MoaTimingBreakdown {
            too_early: 1,
            too_late: 1,
            missed: 1,
            duplicate: 1,
            normal: 1,
        }
    );
}

#[test]
fn list_paginates_with_cursor_and_respects_filters() {
    let (_dir, db) = test_db();
    // 5 rows, two share created_at to exercise the (created_at, id) tiebreak.
    for (id, session, created_at) in [
        ("c1", "s1", 100),
        ("c2", "s1", 200),
        ("c3", "s2", 200),
        ("c4", "s2", 300),
        ("c5", "s1", 400),
    ] {
        let mut input = record_input(id, session);
        input.created_at = Some(created_at);
        record(&db, input).unwrap();
    }

    let first = list(
        &db,
        MoaExperienceListQuery {
            limit: Some(2),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        first
            .rows
            .iter()
            .map(|r| r.consultation_id.as_str())
            .collect::<Vec<_>>(),
        vec!["c5", "c4"]
    );
    let cursor = first.next_cursor.clone().expect("more pages exist");

    let second = list(
        &db,
        MoaExperienceListQuery {
            limit: Some(2),
            cursor: Some(cursor),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        second
            .rows
            .iter()
            .map(|r| r.consultation_id.as_str())
            .collect::<Vec<_>>(),
        vec!["c3", "c2"]
    );
    let cursor = second.next_cursor.clone().expect("last page has one row");

    let third = list(
        &db,
        MoaExperienceListQuery {
            limit: Some(2),
            cursor: Some(cursor),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        third
            .rows
            .iter()
            .map(|r| r.consultation_id.as_str())
            .collect::<Vec<_>>(),
        vec!["c1"]
    );
    assert_eq!(third.next_cursor, None);

    // Session filter.
    let s2 = list(
        &db,
        MoaExperienceListQuery {
            limit: Some(200),
            session_id: Some("s2".to_string()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        s2.rows
            .iter()
            .map(|r| r.consultation_id.as_str())
            .collect::<Vec<_>>(),
        vec!["c4", "c3"]
    );
    assert_eq!(s2.next_cursor, None);

    // Time range filter (inclusive bounds).
    let window = list(
        &db,
        MoaExperienceListQuery {
            since: Some(200),
            until: Some(300),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        window
            .rows
            .iter()
            .map(|r| r.consultation_id.as_str())
            .collect::<Vec<_>>(),
        vec!["c4", "c3", "c2"]
    );

    // Default limit applies when omitted.
    let default_page = list(&db, MoaExperienceListQuery::default()).unwrap();
    assert_eq!(default_page.rows.len(), 5);
    assert_eq!(default_page.next_cursor, None);
}

#[test]
fn list_rejects_invalid_limit_cursor_and_range() {
    let (_dir, db) = test_db();
    for limit in [0, -1, 201] {
        let error = list(
            &db,
            MoaExperienceListQuery {
                limit: Some(limit),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(error.code(), "VALIDATION_FAILED", "limit {limit}");
    }
    let bad_cursor = list(
        &db,
        MoaExperienceListQuery {
            cursor: Some("not-a-cursor".to_string()),
            ..Default::default()
        },
    )
    .unwrap_err();
    assert_eq!(bad_cursor.code(), "VALIDATION_FAILED");
    let bad_range = list(
        &db,
        MoaExperienceListQuery {
            since: Some(10),
            until: Some(5),
            ..Default::default()
        },
    )
    .unwrap_err();
    assert_eq!(bad_range.code(), "VALIDATION_FAILED");
}
