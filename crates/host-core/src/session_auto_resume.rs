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
/// Settings key holding the report of the last launch's decision, so a reload
/// or the next restart can still show what became of each session.
pub const REPORT_KEY: &str = "session.autoResume.report";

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
        // The last launch's decision, so a reload still shows outcomes and a
        // session the user dismissed is not offered again.
        "report": db.get_setting(REPORT_KEY)?.unwrap_or(Value::Null),
    }))
}

/// Persist the report of one launch's decision.
///
/// It doubles as the "already answered" record: the reader treats `dismissed`
/// and `failed` entries as sessions it must not offer again. Settings storage
/// rather than a table of its own — it is one small document per launch, not
/// queryable index data.
pub fn set_report(db: &Database, report: &Value) -> Result<()> {
    db.set_setting(REPORT_KEY, report)
}

/// The user's policy, read without touching the run marker.
///
/// `state()` rotates the marker because it answers "what did the previous run
/// look like"; a settings page asks the same stored value at any time and must
/// not disturb that, or the next launch would classify this one incorrectly.
pub fn settings(db: &Database) -> Result<Value> {
    Ok(db.get_setting(SETTINGS_KEY)?.unwrap_or(Value::Null))
}

/// The policy keys a settings write may set. Anything else is refused rather
/// than stored: an unknown key would sit in the document unnoticed and never
/// take effect.
const POLICY_KEYS: [&str; 5] = [
    "policy",
    "unsettledPolicy",
    "settleMs",
    "concurrency",
    "selectionLimit",
];

/// Write the policy, keeping any stored value the caller did not name.
///
/// Merging instead of replacing means one writer cannot erase a sibling key it
/// never knew about, and the policy itself is validated here so a typo cannot
/// disable the guard by accident.
pub fn set_settings(db: &Database, patch: &Value) -> Result<Value> {
    let object = patch
        .as_object()
        .context("auto-resume settings must be an object")?;
    if let Some(key) = object
        .keys()
        .find(|key| !POLICY_KEYS.contains(&key.as_str()))
    {
        anyhow::bail!("unknown auto-resume setting: {key}");
    }
    for key in ["policy", "unsettledPolicy"] {
        if let Some(value) = object.get(key) {
            if !matches!(value.as_str(), Some("resume" | "ask" | "off")) {
                anyhow::bail!("{key} must be resume, ask, or off");
            }
        }
    }
    for key in ["settleMs", "concurrency", "selectionLimit"] {
        if let Some(value) = object.get(key) {
            match value.as_i64() {
                Some(number) if number >= 0 => {}
                _ => anyhow::bail!("{key} must be a non-negative integer"),
            }
        }
    }
    let mut next = db
        .get_setting(SETTINGS_KEY)?
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    for (key, value) in object {
        next.insert(key.clone(), value.clone());
    }
    let next = Value::Object(next);
    db.set_setting(SETTINGS_KEY, &next)?;
    Ok(next)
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
///
/// The join on `sessions` is what keeps this to sessions this host owns: a
/// remote session lives in the paired host's database, and a native Pi session
/// has no row here at all, so neither can be offered — or resumed — by a local
/// launch. Offering them would need the owning side to decide.
fn candidates(db: &Database) -> Result<Vec<Value>> {
    let mut stmt = db
        .conn()
        .prepare_cached(
            "SELECT t.session_id, t.status, s.title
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
            // The card names a session by its title; an untitled one keeps the
            // placeholder the sidebar shows, so the reader decides the label.
            let title: Option<String> = row.get(2)?;
            Ok(json!({
                "sessionId": row.get::<_, String>(0)?,
                // `running` here means a turn this process already started;
                // the planner treats it as live work and skips it.
                "latestTurn": row.get::<_, String>(1)?,
                "title": title,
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

    #[test]
    fn candidates_carry_the_session_title() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        seed(&db, "titled", &["interrupted"]);
        db.conn()
            .execute(
                "UPDATE sessions SET title = 'Fix the flaky test' WHERE id = 'titled'",
                [],
            )
            .unwrap();

        let state = state_at(&db, 1_000_000);
        let candidate = &state["candidates"][0];
        // The card names a session by its title instead of asking for it
        // separately, so the plan arrives with everything it displays.
        assert_eq!(candidate["title"], json!("Fix the flaky test"));
    }

    #[test]
    fn the_launch_report_round_trips_through_the_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let report = json!({
            "runId": "run-3",
            "startedAt": "2026-01-01T00:00:00Z",
            "finishedAt": "2026-01-01T00:00:05Z",
            "entries": [{ "sessionId": "s1", "outcome": "dismissed", "at": "2026-01-01T00:00:04Z" }],
        });
        set_report(&db, &report).unwrap();
        // Read back with the next launch's snapshot: the reader needs it to know
        // which sessions were already answered for.
        assert_eq!(state_at(&db, 1_000)["report"], report);
    }

    #[test]
    fn a_policy_write_merges_and_refuses_what_it_cannot_apply() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let stored = set_settings(&db, &json!({ "policy": "resume" })).unwrap();
        assert_eq!(stored["policy"], json!("resume"));

        // Writing one key must not erase a sibling the caller never named.
        let stored = set_settings(&db, &json!({ "settleMs": 5 })).unwrap();
        assert_eq!(stored["policy"], json!("resume"));
        assert_eq!(stored["settleMs"], json!(5));
        assert_eq!(settings(&db).unwrap(), stored);

        // A typo would otherwise sit in the document and never take effect.
        assert!(set_settings(&db, &json!({ "policies": "resume" })).is_err());
        assert!(set_settings(&db, &json!({ "policy": "always" })).is_err());
        assert!(set_settings(&db, &json!({ "concurrency": "two" })).is_err());
        assert_eq!(settings(&db).unwrap()["policy"], json!("resume"));
    }

    #[test]
    fn reading_the_policy_leaves_the_run_marker_alone() {
        // A settings visit must not change how the next launch classifies this
        // one; only `state()` rotates the marker.
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        state(&db, 1_000).unwrap();
        set_settings(&db, &json!({ "policy": "resume" })).unwrap();
        assert_eq!(settings(&db).unwrap()["policy"], json!("resume"));
        let previous = state_at(&db, 1_500)["previousRun"].clone();
        assert_eq!(previous["startedAt"], json!(1_000));
    }
}
