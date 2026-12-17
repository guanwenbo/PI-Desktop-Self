use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rusqlite::params;
use serde::{Deserialize, Serialize};

use super::{
    invalid, validate_non_empty, validate_non_negative, MoaExperienceError, DEFAULT_LIST_LIMIT,
    MAX_LIST_LIMIT,
};
use crate::db::Database;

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

pub(super) const ROW_COLUMNS: &str = "id, consultation_id, session_id, task_id, turn_index,
     consultation_seq, trigger_source, trigger_reason, candidate_count, injected,
     adopted, outcome, timing_class, tokens_reference, tokens_decision, cost_usd,
     latency_ms, policy_revision, created_at, finalized_at";

pub(super) fn row_from_sql(row: &rusqlite::Row<'_>) -> rusqlite::Result<MoaExperienceRecord> {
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
