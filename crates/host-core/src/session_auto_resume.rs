//! Restart-interrupted sessions: what the previous host run looked like, which
//! sessions it left unfinished, and the policy the user set.
//!
//! The decision itself lives on the TypeScript side
//! (`packages/host-runtime/src/session-auto-resume.ts`) so there is exactly one
//! implementation of the policy matrix. This module supplies the three inputs:
//! the previous run, the candidates, and the settings.

use anyhow::{Context, Result};
use serde_json::{json, Value};

use crate::db::Database;

/// Settings key holding the marker of the host run that started last.
pub const RUN_MARKER_KEY: &str = "session.autoResume.run";
/// Settings key holding the user's auto-resume policy.
pub const SETTINGS_KEY: &str = "session.autoResume";

/// Matches `DEFAULT_AUTO_RESUME_SETTINGS.settleMs` on the TypeScript side. Used
/// only to classify the previous run, never to change the stored setting.
const DEFAULT_SETTLE_MS: i64 = 60_000;

/// Read the previous run, rotate the marker, and list the sessions a restart
/// left unfinished.
///
/// `now` is supplied by the caller so the classification is testable without a
/// clock. Rotating here — rather than at process start — keeps the marker and
/// the answer to "what did the previous run look like" in one transaction of
/// reasoning: after this call the marker describes *this* run.
pub fn state(db: &Database, now: i64) -> Result<Value> {
    let settings = db.get_setting(SETTINGS_KEY)?.unwrap_or(Value::Null);
    let settle_ms = settings
        .get("settleMs")
        .and_then(Value::as_i64)
        .filter(|value| *value >= 0)
        .unwrap_or(DEFAULT_SETTLE_MS);
    let previous_run = db
        .get_setting(RUN_MARKER_KEY)?
        .and_then(|value| classify_previous_run(&value, now, settle_ms));

    // The process answering this call is the current run; when the next launch
    // asks, this is what it will see as "previous".
    db.set_setting(RUN_MARKER_KEY, &json!({ "startedAt": now }))?;

    Ok(json!({
        "previousRun": previous_run,
        "settings": settings,
        "candidates": candidates(db)?,
    }))
}

/// A run that started less than `settle_ms` before this boot died inside its
/// settle window, which is what a crash loop looks like. A run that outlived
/// the window is reported as settled, so the ordinary policy applies.
fn classify_previous_run(value: &Value, now: i64, settle_ms: i64) -> Option<Value> {
    let started_at = value.get("startedAt")?.as_i64()?;
    let survived = now.saturating_sub(started_at) >= settle_ms;
    Some(if survived {
        json!({
            "startedAt": started_at,
            "settledAt": started_at.saturating_add(settle_ms),
        })
    } else {
        json!({ "startedAt": started_at })
    })
}

/// One entry per session whose *latest* turn is `running` or `interrupted`.
///
/// A session that was interrupted and then ran a later turn has moved on; it is
/// not a candidate. `rowid` orders turns by insertion, which is the order they
/// started in for a single writer.
fn candidates(db: &Database) -> Result<Vec<Value>> {
    let mut stmt = db
        .conn()
        .prepare_cached(
            "SELECT t.session_id, t.status
               FROM turns t
               JOIN sessions s ON s.id = t.session_id AND s.deleted_at IS NULL
              WHERE t.status IN ('running', 'interrupted')
                AND NOT EXISTS (
                      SELECT 1 FROM turns later
                       WHERE later.session_id = t.session_id
                         AND later.rowid > t.rowid
                    )
              ORDER BY t.rowid",
        )
        .context("prepare auto-resume candidates")?;
    let rows = stmt
        .query_map([], |row| {
            Ok(json!({
                "sessionId": row.get::<_, String>(0)?,
                // `running` here means a turn this process already started;
                // the planner treats it as live work and skips it.
                "latestTurn": row.get::<_, String>(1)?,
            }))
        })
        .context("query auto-resume candidates")?
        .collect::<rusqlite::Result<Vec<_>>>()
        .context("collect auto-resume candidates")?;
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn seed(db: &Database, session: &str, turn_status: &[&str]) {
        db.conn()
            .execute(
                "INSERT INTO sessions (id, created_at, updated_at) VALUES (?1, 1, 1)",
                [session],
            )
            .unwrap();
        for (index, status) in turn_status.iter().enumerate() {
            db.conn()
                .execute(
                    "INSERT INTO turns (id, session_id, status, started_at)
                     VALUES (?1, ?2, ?3, ?4)",
                    rusqlite::params![
                        format!("{session}-turn-{index}"),
                        session,
                        status,
                        1 + index as i64
                    ],
                )
                .unwrap();
        }
    }

    fn state_at(db: &Database, now: i64) -> Value {
        state(db, now).unwrap()
    }

    #[test]
    fn lists_only_sessions_whose_latest_turn_is_unfinished() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        seed(&db, "interrupted", &["interrupted"]);
        seed(&db, "finished", &["aborted"]);
        // Interrupted, then a later turn that ended: the session moved on.
        seed(&db, "moved-on", &["interrupted", "completed"]);

        let state = state_at(&db, 1_000_000);
        let ids: Vec<&str> = state["candidates"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["sessionId"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["interrupted"]);
    }

    #[test]
    fn a_fresh_install_has_no_previous_run() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        assert!(state_at(&db, 5_000)["previousRun"].is_null());
    }

    #[test]
    fn a_run_that_died_inside_its_settle_window_is_unsettled() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        state(&db, 1_000).unwrap();
        // Second launch 3s later: the first never reached 60s.
        let previous = state_at(&db, 4_000)["previousRun"].clone();
        assert_eq!(previous["startedAt"], json!(1_000));
        assert!(previous.get("settledAt").is_none());
    }

    #[test]
    fn a_run_that_outlived_its_settle_window_is_settled() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        state(&db, 1_000).unwrap();
        let previous = state_at(&db, 1_000 + DEFAULT_SETTLE_MS)["previousRun"].clone();
        assert_eq!(previous["settledAt"], json!(1_000 + DEFAULT_SETTLE_MS));
    }

    #[test]
    fn reports_the_stored_policy_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        db.set_setting(SETTINGS_KEY, &json!({ "policy": "resume", "settleMs": 5 }))
            .unwrap();
        // The settle window comes from the stored settings, not the default.
        state(&db, 1_000).unwrap();
        let state = state_at(&db, 1_003);
        assert_eq!(state["settings"]["policy"], json!("resume"));
        assert!(state["previousRun"].get("settledAt").is_none());
    }
}