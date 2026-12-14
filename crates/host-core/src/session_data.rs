//! Derived session state: the one place that answers "what is this session's
//! latest turn, when was it last active, and what is it called".
//!
//! Every projection is recomputable from `sessions` and `turns`, and is stored
//! per `(session_id, projection, version)` with the revision it was computed at
//! — the transcript's `last_seq` and the session's newest turn — so a read can
//! tell "computed and current" from "behind". A read recomputes whatever it
//! finds missing, stale, or behind its version, for the sessions it was asked
//! about, which is what makes a partially backfilled table safe: a session with
//! no row means "not computed yet", never "no state".
//!
//! Losing this table costs one backfill and nothing else. It is index data, not
//! a second source of truth (see ADR 0349).

use anyhow::{Context, Result};
use rusqlite::OptionalExtension;
use serde_json::{json, Value};

use crate::db::{now_ms, Database};

/// The latest turn's status, exactly as `turns.status` spells it (`none` when
/// the session never ran a turn). Keeping the storage vocabulary means every
/// existing reader of the turn table keeps its meaning.
pub const LATEST_TURN_STATE: &str = "latestTurnState";
/// The session's last activity, in epoch milliseconds.
pub const LAST_ACTIVITY_AT: &str = "lastActivityAt";
/// The session's display title.
pub const TITLE: &str = "title";

/// Bumped when a projection's meaning changes; a mismatch re-backfills that one
/// projection instead of every projection of every session.
pub const PROJECTION_VERSION: i64 = 1;

/// Create the projection table. Idempotent, like the indexes around it: no
/// existing row is rewritten, so this needs no schema-version bump and no
/// migration backup.
pub fn ensure_schema(db: &Database) -> Result<()> {
    db.conn()
        .execute_batch(
            "CREATE TABLE IF NOT EXISTS session_projections (
               session_id TEXT NOT NULL,
               projection TEXT NOT NULL,
               version    INTEGER NOT NULL,
               seq        INTEGER NOT NULL,
               revision   INTEGER NOT NULL,
               nonterminal INTEGER NOT NULL,
               value      TEXT NOT NULL,
               updated_at INTEGER NOT NULL,
               PRIMARY KEY (session_id, projection)
             );
             CREATE INDEX IF NOT EXISTS idx_session_projections_name
               ON session_projections(projection, version);",
        )
        .context("create session projections")
}

/// One session's derived state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionState {
    pub session_id: String,
    pub title: String,
    pub last_activity_at: i64,
    /// `turns.status` of the latest turn; `None` when the session has none.
    pub latest_turn: Option<String>,
    /// `sessions.last_seq` the state describes.
    pub seq: i64,
    /// `turns.rowid` of the latest turn, or 0; part of the staleness key.
    pub revision: i64,
    /// Turns that are still `running` or `interrupted`. A turn finishing moves
    /// neither `last_seq` nor `rowid`, so this is what makes an ended turn
    /// invalidate the cache.
    pub nonterminal: i64,
}

impl SessionState {
    /// True for a session a restart could still resume: its latest turn is the
    /// only one that can be open or interrupted.
    pub fn unfinished(&self) -> bool {
        matches!(self.latest_turn.as_deref(), Some("running" | "interrupted"))
    }

    fn to_value(&self) -> Value {
        json!({
            "sessionId": self.session_id,
            "title": self.title,
            "lastActivityAt": self.last_activity_at,
            "latestTurn": self.latest_turn,
        })
    }
}

struct Stored {
    version: i64,
    seq: i64,
    revision: i64,
    nonterminal: i64,
    value: String,
}

fn write_stored(
    db: &Database,
    session_id: &str,
    projection: &str,
    state: &SessionState,
    value: &Value,
    now: i64,
) -> Result<()> {
    db.conn()
        .execute(
            "INSERT INTO session_projections
               (session_id, projection, version, seq, revision, nonterminal, value, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(session_id, projection) DO UPDATE SET
               version = excluded.version,
               seq = excluded.seq,
               revision = excluded.revision,
               nonterminal = excluded.nonterminal,
               value = excluded.value,
               updated_at = excluded.updated_at",
            rusqlite::params![
                session_id,
                projection,
                PROJECTION_VERSION,
                state.seq,
                state.revision,
                state.nonterminal,
                value.to_string(),
                now
            ],
        )
        .context("write session projection")?;
    Ok(())
}

/// Derive one session's state straight from the tables. This is the only
/// implementation of "latest turn" in host-core.
fn derive(db: &Database, session_id: &str) -> Result<Option<SessionState>> {
    db.conn()
        .query_row(
            "SELECT s.id, s.title, s.updated_at, s.last_seq, t.status, COALESCE(t.rowid, 0),
                    (SELECT COUNT(*) FROM turns live
                      WHERE live.session_id = s.id
                        AND live.status IN ('running', 'interrupted'))
               FROM sessions s
               LEFT JOIN turns t ON t.session_id = s.id
              WHERE s.id = ?1 AND s.deleted_at IS NULL
              ORDER BY t.started_at DESC, t.rowid DESC
              LIMIT 1",
            [session_id],
            |row| {
                Ok(SessionState {
                    session_id: row.get(0)?,
                    title: row.get(1)?,
                    last_activity_at: row.get(2)?,
                    seq: row.get(3)?,
                    latest_turn: row.get(4)?,
                    revision: row.get(5)?,
                    nonterminal: row.get(6)?,
                })
            },
        )
        .optional()
        .context("derive session state")
}

/// Recompute and store every projection for one session. Returns `None` for a
/// session that no longer exists (a deleted session needs no projection).
pub fn refresh(db: &Database, session_id: &str) -> Result<Option<SessionState>> {
    let Some(state) = derive(db, session_id)? else {
        return Ok(None);
    };
    let now = now_ms();
    let latest = match &state.latest_turn {
        Some(status) => json!(status),
        None => json!("none"),
    };
    for (projection, value) in [
        (LATEST_TURN_STATE, latest),
        (LAST_ACTIVITY_AT, json!(state.last_activity_at)),
        (TITLE, json!(state.title)),
    ] {
        write_stored(db, session_id, projection, &state, &value, now)?;
    }
    Ok(Some(state))
}

/// The current staleness key, read without deriving the state: a primary-key
/// lookup plus one indexed aggregate over the session's own turns.
fn current_keys(db: &Database, session_id: &str) -> Result<Option<(i64, i64, i64)>> {
    let seq: Option<i64> = db
        .conn()
        .query_row(
            "SELECT last_seq FROM sessions WHERE id = ?1 AND deleted_at IS NULL",
            [session_id],
            |row| row.get(0),
        )
        .optional()
        .context("read session sequence")?;
    let Some(seq) = seq else {
        return Ok(None);
    };
    let (revision, nonterminal) = db
        .conn()
        .query_row(
            "SELECT COALESCE(MAX(rowid), 0),
                    COALESCE(SUM(status IN ('running', 'interrupted')), 0)
               FROM turns WHERE session_id = ?1",
            [session_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .context("read session turn keys")?;
    Ok(Some((seq, revision, nonterminal)))
}

/// The stored state, if every projection row is present and current for this
/// exact key. Anything else is "not usable", which the caller turns into a
/// derivation — never into an empty answer.
fn stored_state(
    db: &Database,
    session_id: &str,
    seq: i64,
    revision: i64,
    nonterminal: i64,
) -> Result<Option<SessionState>> {
    let mut stmt = db
        .conn()
        .prepare_cached(
            "SELECT projection, version, seq, revision, nonterminal, value
               FROM session_projections WHERE session_id = ?1",
        )
        .context("prepare stored session state")?;
    let rows = stmt
        .query_map([session_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                Stored {
                    version: row.get(1)?,
                    seq: row.get(2)?,
                    revision: row.get(3)?,
                    nonterminal: row.get(4)?,
                    value: row.get(5)?,
                },
            ))
        })
        .context("query stored session state")?
        .collect::<rusqlite::Result<Vec<_>>>()
        .context("collect stored session state")?;

    let (mut latest, mut activity, mut title) = (None, None, None);
    for (projection, stored) in rows {
        if stored.version != PROJECTION_VERSION
            || stored.seq != seq
            || stored.revision != revision
            || stored.nonterminal != nonterminal
        {
            return Ok(None);
        }
        match projection.as_str() {
            LATEST_TURN_STATE => {
                latest = serde_json::from_str::<Value>(&stored.value)
                    .ok()
                    .and_then(|value| match value.as_str() {
                        Some("none") => Some(None),
                        Some(status) => Some(Some(status.to_string())),
                        None => None,
                    });
                if latest.is_none() {
                    return Ok(None);
                }
            }
            LAST_ACTIVITY_AT => activity = serde_json::from_str::<i64>(&stored.value).ok(),
            TITLE => title = serde_json::from_str::<String>(&stored.value).ok(),
            _ => {}
        }
    }
    Ok(match (latest, activity, title) {
        (Some(latest_turn), Some(last_activity_at), Some(title)) => Some(SessionState {
            session_id: session_id.to_string(),
            title,
            last_activity_at,
            latest_turn,
            seq,
            revision,
            nonterminal,
        }),
        _ => None,
    })
}

/// The state of the requested sessions, serving the cache when it is current and
/// deriving only what it is not.
///
/// Unknown ids are skipped rather than reported as empty: a caller that asked
/// about a deleted session must not read that as "this session has no turn".
pub fn session_states(db: &Database, session_ids: &[String]) -> Result<Vec<SessionState>> {
    let mut states = Vec::with_capacity(session_ids.len());
    for session_id in session_ids {
        let Some((seq, revision, nonterminal)) = current_keys(db, session_id)? else {
            continue;
        };
        if let Some(cached) = stored_state(db, session_id, seq, revision, nonterminal)? {
            states.push(cached);
            continue;
        }
        // Behind: derive the truth, then let the write fill the cache. A write
        // that fails only costs the next read its cache, never its answer.
        let Some(state) = derive(db, session_id)? else {
            continue;
        };
        let _ = refresh(db, session_id);
        states.push(state);
    }
    Ok(states)
}

/// Sessions whose *latest* turn can still be resumed: `running` (a turn this
/// process owns) or `interrupted` (the previous process died inside it).
///
/// A session interrupted and then used again has moved on, which is why only
/// the latest turn is considered.
pub fn unfinished_sessions(db: &Database) -> Result<Vec<SessionState>> {
    let mut stmt = db
        .conn()
        .prepare_cached(
            "SELECT DISTINCT t.session_id
               FROM turns t
               JOIN sessions s ON s.id = t.session_id AND s.deleted_at IS NULL
              WHERE t.status IN ('running', 'interrupted')",
        )
        .context("prepare unfinished sessions")?;
    let ids = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .context("query unfinished sessions")?
        .collect::<rusqlite::Result<Vec<_>>>()
        .context("collect unfinished sessions")?;
    Ok(session_states(db, &ids)?
        .into_iter()
        .filter(SessionState::unfinished)
        .collect())
}

/// Bring up to `limit` behind sessions up to date, oldest marker first.
///
/// Bounded per boot so startup stays fast on a large history; the rows it does
/// not reach stay "behind", and the next read or boot finishes them. Returns how
/// many sessions it refreshed, so a caller can log progress.
pub fn backfill(db: &Database, limit: usize) -> Result<usize> {
    let mut stmt = db
        .conn()
        .prepare_cached(
            "SELECT s.id
               FROM sessions s
               LEFT JOIN session_projections p
                 ON p.session_id = s.id AND p.projection = ?1
              WHERE s.deleted_at IS NULL
                AND (p.session_id IS NULL OR p.version <> ?2 OR p.seq <> s.last_seq)
              ORDER BY s.updated_at ASC
              LIMIT ?3",
        )
        .context("prepare projection backfill")?;
    let ids = stmt
        .query_map(
            rusqlite::params![LATEST_TURN_STATE, PROJECTION_VERSION, limit as i64],
            |row| row.get::<_, String>(0),
        )
        .context("query projection backfill")?
        .collect::<rusqlite::Result<Vec<_>>>()
        .context("collect projection backfill")?;
    let mut refreshed = 0;
    for session_id in ids {
        if refresh(db, &session_id)?.is_some() {
            refreshed += 1;
        }
    }
    Ok(refreshed)
}

/// The RPC payload for `session.projections.get`.
pub fn projections_value(db: &Database, session_ids: &[String]) -> Result<Value> {
    let states = session_states(db, session_ids)?;
    Ok(json!({
        "sessions": states.iter().map(SessionState::to_value).collect::<Vec<_>>()
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> (tempfile::TempDir, Database) {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        ensure_schema(&db).unwrap();
        (dir, db)
    }

    fn session(db: &Database, id: &str, title: &str, updated_at: i64, last_seq: i64) {
        db.conn()
            .execute(
                "INSERT INTO sessions (id, title, created_at, updated_at, last_seq)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![id, title, updated_at, updated_at, last_seq],
            )
            .unwrap();
    }

    fn turn(db: &Database, id: &str, session_id: &str, status: &str, started_at: i64) {
        db.conn()
            .execute(
                "INSERT INTO turns (id, session_id, status, started_at)
                 VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![id, session_id, status, started_at],
            )
            .unwrap();
        db.conn()
            .execute(
                "UPDATE sessions SET last_seq = last_seq + 1 WHERE id = ?1",
                [session_id],
            )
            .unwrap();
    }

    #[test]
    fn a_session_without_turns_has_no_latest_turn() {
        let (_dir, db) = db();
        session(&db, "s1", "Fix the flaky test", 1_000, 0);
        let states = session_states(&db, &["s1".to_string()]).unwrap();
        assert_eq!(states[0].latest_turn, None);
        assert_eq!(states[0].title, "Fix the flaky test");
        assert!(!states[0].unfinished());
    }

    #[test]
    fn a_newer_turn_makes_the_cached_state_stale_without_a_writer_hook() {
        let (_dir, db) = db();
        session(&db, "s1", "S", 1_000, 0);
        turn(&db, "t1", "s1", "interrupted", 10);
        assert_eq!(
            session_states(&db, &["s1".to_string()]).unwrap()[0]
                .latest_turn
                .as_deref(),
            Some("interrupted")
        );

        // No notification: the read notices the session moved on.
        turn(&db, "t2", "s1", "completed", 20);
        let states = session_states(&db, &["s1".to_string()]).unwrap();
        assert_eq!(states[0].latest_turn.as_deref(), Some("completed"));
        assert!(!states[0].unfinished());
    }

    #[test]
    fn a_current_projection_is_served_without_rewriting_it() {
        let (_dir, db) = db();
        session(&db, "s1", "S", 1_000, 0);
        turn(&db, "t1", "s1", "interrupted", 10);
        let first = session_states(&db, &["s1".to_string()]).unwrap();

        db.conn()
            .execute("UPDATE session_projections SET updated_at = 42", [])
            .unwrap();
        let second = session_states(&db, &["s1".to_string()]).unwrap();
        assert_eq!(first, second);
        let untouched: i64 = db
            .conn()
            .query_row(
                "SELECT MIN(updated_at) FROM session_projections",
                [],
                |row| row.get(0),
            )
            .unwrap();
        // A cache hit must not fall through to the derivation path.
        assert_eq!(untouched, 42);
    }

    #[test]
    fn a_turn_finishing_invalidates_without_appending_to_the_transcript() {
        let (_dir, db) = db();
        session(&db, "s1", "S", 1_000, 0);
        turn(&db, "t1", "s1", "interrupted", 10);
        assert!(session_states(&db, &["s1".to_string()]).unwrap()[0].unfinished());

        // The host ends the turn: the status flips and nothing is appended, so
        // neither `last_seq` nor `rowid` moves. The cached "interrupted" must
        // not survive that.
        db.conn()
            .execute("UPDATE turns SET status = 'completed' WHERE id = 't1'", [])
            .unwrap();
        let states = session_states(&db, &["s1".to_string()]).unwrap();
        assert_eq!(states[0].latest_turn.as_deref(), Some("completed"));
        assert!(!states[0].unfinished());
    }

    #[test]
    fn a_missing_projection_row_means_not_computed_not_no_state() {
        let (_dir, db) = db();
        session(&db, "s1", "S", 1_000, 0);
        turn(&db, "t1", "s1", "interrupted", 10);
        assert_eq!(
            session_states(&db, &["s1".to_string()]).unwrap()[0]
                .latest_turn
                .as_deref(),
            Some("interrupted")
        );
        db.conn()
            .execute("DELETE FROM session_projections", [])
            .unwrap();
        // Same answer from an empty cache, and the cache is filled again.
        assert_eq!(
            session_states(&db, &["s1".to_string()]).unwrap()[0]
                .latest_turn
                .as_deref(),
            Some("interrupted")
        );
        let rows: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM session_projections", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(rows, 3);
    }

    #[test]
    fn a_projection_version_bump_invalidates_only_that_row() {
        let (_dir, db) = db();
        session(&db, "s1", "S", 1_000, 0);
        session_states(&db, &["s1".to_string()]).unwrap();
        db.conn()
            .execute(
                "UPDATE session_projections SET version = 0 WHERE projection = ?1",
                [LAST_ACTIVITY_AT],
            )
            .unwrap();
        // The stale row is refreshed, so the stored version comes back.
        session_states(&db, &["s1".to_string()]).unwrap();
        let versions: Vec<i64> = db
            .conn()
            .prepare("SELECT version FROM session_projections ORDER BY projection")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(versions, vec![PROJECTION_VERSION; 3]);
    }

    #[test]
    fn only_sessions_whose_latest_turn_is_unfinished_can_resume() {
        let (_dir, db) = db();
        session(&db, "open", "Opening", 1_000, 0);
        turn(&db, "o1", "open", "interrupted", 10);
        session(&db, "moved-on", "Moved on", 1_000, 0);
        turn(&db, "m1", "moved-on", "interrupted", 10);
        turn(&db, "m2", "moved-on", "completed", 20);
        session(&db, "done", "Done", 1_000, 0);
        turn(&db, "d1", "done", "aborted", 10);

        let ids: Vec<String> = unfinished_sessions(&db)
            .unwrap()
            .into_iter()
            .map(|state| state.session_id)
            .collect();
        assert_eq!(ids, vec!["open"]);
    }

    #[test]
    fn backfill_is_bounded_and_resumable() {
        let (_dir, db) = db();
        for index in 0..3 {
            let id = format!("s{index}");
            session(&db, &id, "S", 1_000 + index, 0);
            turn(&db, &format!("t{index}"), &id, "interrupted", 10 + index);
        }
        // Only the first row of a projection counts: a session is current when
        // its latest-turn projection is.
        assert_eq!(backfill(&db, 2).unwrap(), 2);
        assert_eq!(backfill(&db, 2).unwrap(), 1);
        assert_eq!(backfill(&db, 2).unwrap(), 0);
    }

    #[test]
    fn a_deleted_session_is_skipped_rather_than_reported_empty() {
        let (_dir, db) = db();
        session(&db, "gone", "Gone", 1_000, 0);
        db.conn()
            .execute("UPDATE sessions SET deleted_at = 5 WHERE id = 'gone'", [])
            .unwrap();
        // Deleted sessions are not sessions: nothing to backfill and nothing to
        // report, so a caller cannot mistake them for a session with no state.
        assert_eq!(backfill(&db, 10).unwrap(), 0);
        assert!(session_states(&db, &["gone".to_string()])
            .unwrap()
            .is_empty());
        assert!(session_states(&db, &["missing".to_string()])
            .unwrap()
            .is_empty());
    }
}
