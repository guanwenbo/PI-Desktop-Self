use rusqlite::params;
use serde::{Deserialize, Serialize};

use super::{
    invalid, validate_cost, validate_non_empty, validate_non_negative, validate_optional_enum,
    validate_policy_revision, MoaExperienceError, OUTCOMES, TIMING_CLASSES, TRIGGER_REASONS,
    TRIGGER_SOURCES,
};
use crate::db::{now_ms, Database};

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
