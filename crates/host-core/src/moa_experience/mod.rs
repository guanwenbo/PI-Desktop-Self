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
//!
//! The repository is split by responsibility: `record` for the first-stage
//! write, `finalize` for the terminal upsert, `summary` for the read queries
//! and aggregates, and `tests` for the contract suite. Shared validation and
//! the structured error live here; `mod.rs` re-exports the same public API the
//! module had as a single file.

mod finalize;
mod record;
mod summary;
#[cfg(test)]
mod tests;

// Re-exported at the original `crate::moa_experience::*` paths; the RPC
// adapter and tests reach some of these only through inference or cfg(test).
#[allow(unused_imports)]
pub use finalize::{finalize, MoaExperienceFinalizeInput, MoaExperienceFinalizeResult};
#[allow(unused_imports)]
pub use record::{record, MoaExperienceRecordInput, MoaExperienceRecordResult};
#[allow(unused_imports)]
pub use summary::{
    list, summary, MoaExperienceListQuery, MoaExperienceListResult, MoaExperienceRecord,
    MoaExperienceSummary, MoaExperienceSummaryQuery, MoaTimingBreakdown,
};

use std::fmt;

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
