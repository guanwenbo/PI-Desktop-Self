use rusqlite::params;
use serde::{Deserialize, Serialize};

use super::{
    validate_cost, validate_enum, validate_non_empty, validate_non_negative,
    validate_optional_enum, validate_policy_revision, MoaExperienceError, TRIGGER_REASONS,
    TRIGGER_SOURCES,
};
use crate::db::{now_ms, Database};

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
