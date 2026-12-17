//! MoA experience facts repository (`moa_experience`, design 5.2 / 5.2.1 / 6.3).
//!
//! One fact per consultation, written in two stages keyed by `consultation_id`:
//!
//! 1. `record` (first stage): `INSERT OR IGNORE`, server-fixed `adopted = NULL`,
//!    `outcome = 'pending'`, `timing_class = NULL`, `finalized_at = NULL`.
//!    Replaying the same consultation never changes the existing row.
//! 2. `finalize` (terminal stage): `INSERT ... ON CONFLICT DO UPDATE` that only
//!    touches the columns supplied by this call. Omitted or `null` fields keep
//!    their stored value, so a later outcome/timing scan never erases an
//!    `adopted` already observed. Without a first-stage row it inserts directly
//!    (the synthetic `missed` record, `trigger_source = 'missed_scan'`).
//!
//! `summary` and `list` are read-only aggregates over the same table. Every
//! enum and numeric bound is validated up front and reported as
//! `VALIDATION_FAILED`; storage failures surface as `DB_ERROR`.

use std::fmt;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rusqlite::params;
use serde::{Deserialize, Serialize};

use crate::db::{now_ms, Database};

const TRIGGER_SOURCES: [&str; 3] = ["main_requested", "verifier", "missed_scan"];
const TRIGGER_REASONS: [&str; 5] = [
    "decision_choice",
    "evidence_conflict",
    "uncertainty",
    "off_track",
    "no_progress",
];
const OUTCOMES: [&str; 5] = ["pending", "success", "failure", "abandoned", "unknown"];
const TIMING_CLASSES: [&str; 5] = ["too_early", "too_late", "missed", "duplicate", "normal"];

const DEFAULT_LIST_LIMIT: i64 = 50;
const MAX_LIST_LIMIT: i64 = 200;

/// Structured failure of an experience repository call (design 6.3).
#[derive(Debug)]
pub enum MoaExperienceError {
    /// Invalid input: the RPC layer maps this to `VALIDATION_FAILED`.
    Validation(String),
    /// Storage failure: the RPC layer maps this to `DB_ERROR`.
    Db(anyhow::Error),
}

impl MoaExperienceError {
    /// The structured error code the RPC layer returns.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Validation(_) => "VALIDATION_FAILED",
            Self::Db(_) => "DB_ERROR",
        }
    }
}

impl fmt::Display for MoaExperienceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Validation(message) => write!(f, "{message}"),
            Self::Db(error) => write!(f, "{error:#}"),
        }
    }
}

impl std::error::Error for MoaExperienceError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Validation(_) => None,
            Self::Db(error) => Some(error.as_ref()),
        }
    }
}

impl From<rusqlite::Error> for MoaExperienceError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Db(error.into())
    }
}

impl From<anyhow::Error> for MoaExperienceError {
    fn from(error: anyhow::Error) -> Self {
        Self::Db(error)
    }
}

fn invalid(message: impl Into<String>) -> MoaExperienceError {
    MoaExperienceError::Validation(message.into())
}

fn validate_enum(field: &str, value: &str, allowed: &[&str]) -> Result<(), MoaExperienceError> {
    if allowed.contains(&value) {
        Ok(())
    } else {
        Err(invalid(format!(
            "{field} must be one of: {}",
            allowed.join(", ")
        )))
    }
}

fn validate_optional_enum(
    field: &str,
    value: Option<&str>,
    allowed: &[&str],
) -> Result<(), MoaExperienceError> {
    match value {
        Some(value) => validate_enum(field, value, allowed),
        None => Ok(()),
    }
}

fn validate_non_empty(field: &str, value: &str) -> Result<(), MoaExperienceError> {
    if value.trim().is_empty() {
        return Err(invalid(format!("{field} must be a non-empty string")));
    }
    Ok(())
}

fn validate_non_negative(field: &str, value: i64) -> Result<(), MoaExperienceError> {
    if value < 0 {
        return Err(invalid(format!("{field} must be >= 0")));
    }
    Ok(())
}

fn validate_cost(value: Option<f64>) -> Result<(), MoaExperienceError> {
    if let Some(cost) = value {
        if !cost.is_finite() || cost < 0.0 {
            return Err(invalid("costUsd must be a finite number >= 0"));
        }
    }
    Ok(())
}

fn validate_policy_revision(value: Option<i64>) -> Result<(), MoaExperienceError> {
    if let Some(revision) = value {
        if revision < 1 {
            return Err(invalid("policyRevision must be >= 1"));
        }
    }
    Ok(())
}

/// First-stage write (`moa_experience_record`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoaExperienceRecordInput {
    pub consultation_id: String,
    pub session_id: String,
    #[serde(default)]
    pub task_id: Option<String>,
    /// Request-boundary round (`round`); stored as `turn_index`.
    pub round: i64,
    /// Session-scoped consultation sequence (`seq`).
    pub seq: i64,
    pub trigger_source: String,
    #[serde(default)]
    pub trigger_reason: Option<String>,
    #[serde(default)]
    pub candidate_count: i64,
    #[serde(default)]
    pub injected: bool,
    #[serde(default)]
    pub tokens_reference: i64,
    #[serde(default)]
    pub tokens_decision: i64,
    #[serde(default)]
    pub cost_usd: Option<f64>,
    #[serde(default)]
    pub latency_ms: i64,
    #[serde(default)]
    pub policy_revision: Option<i64>,
    /// Server clock when omitted.
    #[serde(default)]
    pub created_at: Option<i64>,
}

/// Result of `moa_experience_record`; `inserted = false` on an idempotent replay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoaExperienceRecordResult {
    pub inserted: bool,
}

/// Terminal write (`moa_experience_finalize`).
///
/// Only supplied (non-null) fields are applied to an existing row. The
/// first-stage fields (`session_id`, `round`, `seq`, `trigger_source`, ...)
/// are required only when no first-stage row exists and the call inserts a
/// synthetic `missed` record directly.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoaExperienceFinalizeInput {
    pub consultation_id: String,
    #[serde(default)]
    pub adopted: Option<bool>,
    #[serde(default)]
    pub outcome: Option<String>,
    #[serde(default)]
    pub timing_class: Option<String>,
    #[serde(default)]
    pub tokens_reference: Option<i64>,
    #[serde(default)]
    pub tokens_decision: Option<i64>,
    #[serde(default)]
    pub cost_usd: Option<f64>,
    /// Defaults to the server clock.
    #[serde(default)]
    pub finalized_at: Option<i64>,
    // First-stage fields, required only for a synthetic insert.
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub round: Option<i64>,
    #[serde(default)]
    pub seq: Option<i64>,
    #[serde(default)]
    pub trigger_source: Option<String>,
    #[serde(default)]
    pub trigger_reason: Option<String>,
    #[serde(default)]
    pub candidate_count: Option<i64>,
    #[serde(default)]
    pub injected: Option<bool>,
    #[serde(default)]
    pub latency_ms: Option<i64>,
    #[serde(default)]
    pub policy_revision: Option<i64>,
    #[serde(default)]
    pub created_at: Option<i64>,
}

/// Result of `moa_experience_finalize`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoaExperienceFinalizeResult {
    pub finalized: bool,
}

/// One `moa_experience` row on the wire (design 6.3 / shared `MoaExperienceRecord`).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoaExperienceRecord {
    pub id: i64,
    pub consultation_id: String,
    pub session_id: String,
    pub task_id: Option<String>,
    pub turn_index: i64,
    pub consultation_seq: i64,
    pub trigger_source: String,
    pub trigger_reason: Option<String>,
    pub candidate_count: i64,
    pub injected: bool,
    pub adopted: Option<bool>,
    pub outcome: String,
    pub timing_class: Option<String>,
    pub tokens_reference: i64,
    pub tokens_decision: i64,
    pub cost_usd: Option<f64>,
    pub latency_ms: i64,
    pub policy_revision: Option<i64>,
    pub created_at: i64,
    pub finalized_at: Option<i64>,
}

/// Timing-class counts (`moa_experience_summary.timing`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoaTimingBreakdown {
    pub too_early: i64,
    pub too_late: i64,
    pub missed: i64,
    pub duplicate: i64,
    pub normal: i64,
}

/// Aggregate returned by `moa_experience_summary`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoaExperienceSummary {
    pub total: i64,
    /// `success / total`; `0.0` when there are no rows.
    pub success_rate: f64,
    /// Average over rows whose `cost_usd` is not NULL; `None` when none has one.
    pub avg_cost_usd: Option<f64>,
    /// Nearest-rank 95th percentile of `latency_ms`; `0` when there are no rows.
    pub p95_latency_ms: i64,
    pub timing: MoaTimingBreakdown,
}

/// Query input for `moa_experience_summary`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoaExperienceSummaryQuery {
    /// Inclusive lower bound on `created_at`, unix ms.
    #[serde(default)]
    pub since: Option<i64>,
    /// Inclusive upper bound on `created_at`, unix ms.
    #[serde(default)]
    pub until: Option<i64>,
    #[serde(default)]
    pub session_id: Option<String>,
}

/// Page input for `moa_experience_list`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoaExperienceListQuery {
    #[serde(default)]
    pub limit: Option<i64>,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    /// Inclusive lower bound on `created_at`, unix ms.
    #[serde(default)]
    pub since: Option<i64>,
    /// Inclusive upper bound on `created_at`, unix ms.
    #[serde(default)]
    pub until: Option<i64>,
}

/// One page returned by `moa_experience_list`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoaExperienceListResult {
    pub rows: Vec<MoaExperienceRecord>,
    pub next_cursor: Option<String>,
}

/// First-stage write: `INSERT OR IGNORE` keyed by `consultation_id`.
///
/// The server fixes `adopted = NULL`, `outcome = 'pending'`,
/// `timing_class = NULL`, `finalized_at = NULL`. An existing row is never
/// modified, so replaying the call returns `inserted = false`.
pub fn record(
    db: &Database,
    input: MoaExperienceRecordInput,
) -> Result<MoaExperienceRecordResult, MoaExperienceError> {
    validate_non_empty("consultationId", &input.consultation_id)?;
    validate_non_empty("sessionId", &input.session_id)?;
    validate_non_negative("round", input.round)?;
    validate_non_negative("seq", input.seq)?;
    validate_enum("triggerSource", &input.trigger_source, &TRIGGER_SOURCES)?;
    validate_optional_enum(
        "triggerReason",
        input.trigger_reason.as_deref(),
        &TRIGGER_REASONS,
    )?;
    validate_non_negative("candidateCount", input.candidate_count)?;
    validate_non_negative("tokensReference", input.tokens_reference)?;
    validate_non_negative("tokensDecision", input.tokens_decision)?;
    validate_cost(input.cost_usd)?;
    validate_non_negative("latencyMs", input.latency_ms)?;
    validate_policy_revision(input.policy_revision)?;

    let created_at = input.created_at.unwrap_or_else(now_ms);
    let inserted = db
        .conn()
        .prepare_cached(
            "INSERT OR IGNORE INTO moa_experience (
             consultation_id, session_id, task_id, turn_index, consultation_seq,
             trigger_source, trigger_reason, candidate_count, injected,
             adopted, outcome, timing_class, tokens_reference, tokens_decision,
             cost_usd, latency_ms, policy_revision, created_at, finalized_at
         ) VALUES (
             ?1, ?2, ?3, ?4, ?5,
             ?6, ?7, ?8, ?9,
             NULL, 'pending', NULL, ?10, ?11,
             ?12, ?13, ?14, ?15, NULL
         )",
        )?
        .execute(params![
            input.consultation_id,
            input.session_id,
            input.task_id,
            input.round,
            input.seq,
            input.trigger_source,
            input.trigger_reason,
            input.candidate_count,
            i64::from(input.injected),
            input.tokens_reference,
            input.tokens_decision,
            input.cost_usd,
            input.latency_ms,
            input.policy_revision,
            created_at,
        ])?;
    Ok(MoaExperienceRecordResult {
        inserted: inserted > 0,
    })
}

/// Terminal write: update only the supplied columns, or insert a synthetic
/// record when no first-stage row exists.
///
/// Supplied columns keep their stored value when the call omits them or passes
/// `null`. In particular a scan that finalizes `outcome`/`timingClass` never
/// overwrites an `adopted` already written by the adoption observer. Replaying
/// the same call changes nothing and still returns `finalized = true`.
pub fn finalize(
    db: &Database,
    input: MoaExperienceFinalizeInput,
) -> Result<MoaExperienceFinalizeResult, MoaExperienceError> {
    validate_non_empty("consultationId", &input.consultation_id)?;
    validate_optional_enum("outcome", input.outcome.as_deref(), &OUTCOMES)?;
    validate_optional_enum(
        "timingClass",
        input.timing_class.as_deref(),
        &TIMING_CLASSES,
    )?;
    if let Some(tokens) = input.tokens_reference {
        validate_non_negative("tokensReference", tokens)?;
    }
    if let Some(tokens) = input.tokens_decision {
        validate_non_negative("tokensDecision", tokens)?;
    }
    validate_cost(input.cost_usd)?;
    if let Some(finalized_at) = input.finalized_at {
        validate_non_negative("finalizedAt", finalized_at)?;
    }
    if let Some(round) = input.round {
        validate_non_negative("round", round)?;
    }
    if let Some(seq) = input.seq {
        validate_non_negative("seq", seq)?;
    }
    if let Some(count) = input.candidate_count {
        validate_non_negative("candidateCount", count)?;
    }
    if let Some(latency) = input.latency_ms {
        validate_non_negative("latencyMs", latency)?;
    }
    validate_optional_enum(
        "triggerSource",
        input.trigger_source.as_deref(),
        &TRIGGER_SOURCES,
    )?;
    validate_optional_enum(
        "triggerReason",
        input.trigger_reason.as_deref(),
        &TRIGGER_REASONS,
    )?;
    validate_policy_revision(input.policy_revision)?;

    let finalized_at = input.finalized_at.unwrap_or_else(now_ms);
    let conn = db.conn();
    let tx = conn.unchecked_transaction()?;

    // UPDATE first: it takes the write lock even when no row matches, so the
    // existence check and the synthetic INSERT below cannot interleave.
    let updated = tx
        .prepare_cached(
            "UPDATE moa_experience SET
                 adopted          = COALESCE(?2, adopted),
                 outcome          = COALESCE(?3, outcome),
                 timing_class     = COALESCE(?4, timing_class),
                 tokens_reference = COALESCE(?5, tokens_reference),
                 tokens_decision  = COALESCE(?6, tokens_decision),
                 cost_usd         = COALESCE(?7, cost_usd),
                 finalized_at     = COALESCE(?8, finalized_at)
             WHERE consultation_id = ?1",
        )?
        .execute(params![
            input.consultation_id,
            input.adopted.map(i64::from),
            input.outcome,
            input.timing_class,
            input.tokens_reference,
            input.tokens_decision,
            input.cost_usd,
            finalized_at,
        ])?;

    if updated == 0 {
        // No first-stage row: insert the synthetic record directly. The
        // first-stage fields must be present for the NOT NULL columns.
        let session_id = input
            .session_id
            .as_deref()
            .ok_or_else(|| invalid("sessionId is required when no experience row exists"))?;
        validate_non_empty("sessionId", session_id)?;
        let round = input
            .round
            .ok_or_else(|| invalid("round is required when no experience row exists"))?;
        let seq = input
            .seq
            .ok_or_else(|| invalid("seq is required when no experience row exists"))?;
        let trigger_source = input
            .trigger_source
            .as_deref()
            .ok_or_else(|| invalid("triggerSource is required when no experience row exists"))?;
        let created_at = input.created_at.unwrap_or(finalized_at);

        tx.prepare_cached(
            "INSERT INTO moa_experience (
                 consultation_id, session_id, task_id, turn_index, consultation_seq,
                 trigger_source, trigger_reason, candidate_count, injected,
                 adopted, outcome, timing_class, tokens_reference, tokens_decision,
                 cost_usd, latency_ms, policy_revision, created_at, finalized_at
             ) VALUES (
                 ?1, ?2, ?3, ?4, ?5,
                 ?6, ?7, ?8, ?9,
                 ?10, COALESCE(?11, 'pending'), ?12, ?13, ?14,
                 ?15, ?16, ?17, ?18, ?19
             )",
        )?
        .execute(params![
            input.consultation_id,
            session_id,
            input.task_id,
            round,
            seq,
            trigger_source,
            input.trigger_reason,
            input.candidate_count.unwrap_or(0),
            i64::from(input.injected.unwrap_or(false)),
            input.adopted.map(i64::from),
            input.outcome,
            input.timing_class,
            input.tokens_reference.unwrap_or(0),
            input.tokens_decision.unwrap_or(0),
            input.cost_usd,
            input.latency_ms.unwrap_or(0),
            input.policy_revision,
            created_at,
            finalized_at,
        ])?;
    }

    tx.commit()?;
    Ok(MoaExperienceFinalizeResult { finalized: true })
}

/// Shared time/session filter validation for the two read queries.
fn validate_range(
    since: Option<i64>,
    until: Option<i64>,
    session_id: Option<&str>,
) -> Result<(), MoaExperienceError> {
    if let Some(since) = since {
        validate_non_negative("since", since)?;
    }
    if let Some(until) = until {
        validate_non_negative("until", until)?;
    }
    if let (Some(since), Some(until)) = (since, until) {
        if since > until {
            return Err(invalid("since must be <= until"));
        }
    }
    if let Some(session_id) = session_id {
        validate_non_empty("sessionId", session_id)?;
    }
    Ok(())
}

/// Aggregate the experience table (design 6.3).
pub fn summary(
    db: &Database,
    query: MoaExperienceSummaryQuery,
) -> Result<MoaExperienceSummary, MoaExperienceError> {
    validate_range(query.since, query.until, query.session_id.as_deref())?;
    let conn = db.conn();
    let filter = "WHERE (?1 IS NULL OR session_id = ?1)
                    AND (?2 IS NULL OR created_at >= ?2)
                    AND (?3 IS NULL OR created_at <= ?3)";

    let (total, successes, avg_cost_usd): (i64, i64, Option<f64>) = conn
        .prepare_cached(&format!(
            "SELECT COUNT(*),
                    COALESCE(SUM(CASE WHEN outcome = 'success' THEN 1 ELSE 0 END), 0),
                    AVG(cost_usd)
             FROM moa_experience {filter}"
        ))?
        .query_row(params![query.session_id, query.since, query.until], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?;

    let mut timing = MoaTimingBreakdown::default();
    {
        let mut stmt = conn.prepare_cached(&format!(
            "SELECT timing_class, COUNT(*)
             FROM moa_experience {filter}
             GROUP BY timing_class"
        ))?;
        let mut rows = stmt.query(params![query.session_id, query.since, query.until])?;
        while let Some(row) = rows.next()? {
            let class: Option<String> = row.get(0)?;
            let count: i64 = row.get(1)?;
            match class.as_deref() {
                Some("too_early") => timing.too_early = count,
                Some("too_late") => timing.too_late = count,
                Some("missed") => timing.missed = count,
                Some("duplicate") => timing.duplicate = count,
                Some("normal") => timing.normal = count,
                _ => {}
            }
        }
    }

    // Nearest-rank P95: the value at 0-based rank ceil(total * 0.95) - 1.
    let p95_latency_ms = if total == 0 {
        0
    } else {
        let rank = ((total as i128 * 95 + 99) / 100).max(1) as i64 - 1;
        conn.prepare_cached(&format!(
            "SELECT latency_ms FROM moa_experience {filter}
             ORDER BY latency_ms ASC, id ASC
             LIMIT 1 OFFSET ?4"
        ))?
        .query_row(
            params![query.session_id, query.since, query.until, rank],
            |row| row.get(0),
        )?
    };

    Ok(MoaExperienceSummary {
        total,
        success_rate: if total == 0 {
            0.0
        } else {
            successes as f64 / total as f64
        },
        avg_cost_usd,
        p95_latency_ms,
        timing,
    })
}

/// Cursor for `moa_experience_list`: the `(created_at, id)` of the last row of
/// the previous page. Rows are ordered newest first.
fn encode_cursor(created_at: i64, id: i64) -> String {
    URL_SAFE_NO_PAD.encode(format!("v1:{created_at}:{id}"))
}

fn decode_cursor(raw: &str) -> Result<(i64, i64), MoaExperienceError> {
    let invalid_cursor = || invalid("cursor is invalid");
    let text = URL_SAFE_NO_PAD
        .decode(raw)
        .ok()
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .ok_or_else(invalid_cursor)?;
    let rest = text.strip_prefix("v1:").ok_or_else(invalid_cursor)?;
    let (created, id) = rest.split_once(':').ok_or_else(invalid_cursor)?;
    let created = created.parse::<i64>().map_err(|_| invalid_cursor())?;
    let id = id.parse::<i64>().map_err(|_| invalid_cursor())?;
    Ok((created, id))
}

const ROW_COLUMNS: &str = "id, consultation_id, session_id, task_id, turn_index,
     consultation_seq, trigger_source, trigger_reason, candidate_count, injected,
     adopted, outcome, timing_class, tokens_reference, tokens_decision, cost_usd,
     latency_ms, policy_revision, created_at, finalized_at";

fn row_from_sql(row: &rusqlite::Row<'_>) -> rusqlite::Result<MoaExperienceRecord> {
    Ok(MoaExperienceRecord {
        id: row.get(0)?,
        consultation_id: row.get(1)?,
        session_id: row.get(2)?,
        task_id: row.get(3)?,
        turn_index: row.get(4)?,
        consultation_seq: row.get(5)?,
        trigger_source: row.get(6)?,
        trigger_reason: row.get(7)?,
        candidate_count: row.get(8)?,
        injected: row.get::<_, i64>(9)? != 0,
        adopted: row.get::<_, Option<i64>>(10)?.map(|value| value != 0),
        outcome: row.get(11)?,
        timing_class: row.get(12)?,
        tokens_reference: row.get(13)?,
        tokens_decision: row.get(14)?,
        cost_usd: row.get(15)?,
        latency_ms: row.get(16)?,
        policy_revision: row.get(17)?,
        created_at: row.get(18)?,
        finalized_at: row.get(19)?,
    })
}

/// List experience rows, newest first, keyset-paginated by `nextCursor`.
///
/// `limit` defaults to 50 and must be within 1..=200. `nextCursor` is `None`
/// on the last page and otherwise an opaque token for the next call.
pub fn list(
    db: &Database,
    query: MoaExperienceListQuery,
) -> Result<MoaExperienceListResult, MoaExperienceError> {
    let limit = query.limit.unwrap_or(DEFAULT_LIST_LIMIT);
    if !(1..=MAX_LIST_LIMIT).contains(&limit) {
        return Err(invalid(format!(
            "limit must be an integer between 1 and {MAX_LIST_LIMIT}"
        )));
    }
    validate_range(query.since, query.until, query.session_id.as_deref())?;
    let cursor = match query.cursor.as_deref() {
        Some(raw) => Some(decode_cursor(raw)?),
        None => None,
    };
    let cursor_created = cursor.map(|(created_at, _)| created_at);
    let cursor_id = cursor.map(|(_, id)| id);

    let conn = db.conn();
    // Fetch one extra row to learn whether another page exists without a
    // second query.
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {ROW_COLUMNS}
         FROM moa_experience
         WHERE (?1 IS NULL OR session_id = ?1)
           AND (?2 IS NULL OR created_at >= ?2)
           AND (?3 IS NULL OR created_at <= ?3)
           AND (?4 IS NULL OR created_at < ?4 OR (created_at = ?4 AND id < ?5))
         ORDER BY created_at DESC, id DESC
         LIMIT ?6"
    ))?;
    let mut rows = stmt.query(params![
        query.session_id,
        query.since,
        query.until,
        cursor_created,
        cursor_id,
        limit + 1,
    ])?;
    let mut page: Vec<MoaExperienceRecord> = Vec::new();
    while let Some(row) = rows.next()? {
        page.push(row_from_sql(row)?);
    }
    let has_more = page.len() as i64 > limit;
    if has_more {
        page.truncate(limit as usize);
    }
    let next_cursor = if has_more {
        page.last()
            .map(|last| encode_cursor(last.created_at, last.id))
    } else {
        None
    };

    Ok(MoaExperienceListResult {
        rows: page,
        next_cursor,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
