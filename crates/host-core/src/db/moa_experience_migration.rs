//! Schema v36: MoA experience facts and versioned consultation policy.
//!
//! `moa_experience` stores one fact per consultation (first segment `INSERT`,
//! terminal `UPSERT` keyed by `consultation_id`), and `moa_policy_revision`
//! stores the immutable revisions of the consultation policy with a single
//! `active` pointer per `policy_key`. Raw telemetry stays in the JSONL files
//! under `<dataDir>/logs`, so nothing here holds prompt text.
//!
//! The step is purely additive: two `CREATE TABLE IF NOT EXISTS` blocks plus
//! their indexes and one nullable `sessions.moa_group_id` column (NULL follows
//! `settings.moa.defaultGroupId`). Existing rows are never rewritten, which is
//! why the same routine serves fresh initialization and the v35 -> v36 upgrade.

use super::{create_migration_backup, Connection, Context, Path, Result};
use rusqlite::Transaction;

/// Shared by fresh initialization and the additive v35 -> v36 migration.
pub(crate) const MOA_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS moa_experience (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  consultation_id  TEXT NOT NULL,
  session_id       TEXT NOT NULL,
  task_id          TEXT,
  turn_index       INTEGER NOT NULL,
  consultation_seq INTEGER NOT NULL,
  trigger_source   TEXT NOT NULL
                   CHECK (trigger_source IN ('main_requested', 'verifier', 'missed_scan')),
  trigger_reason   TEXT
                   CHECK (trigger_reason IS NULL OR trigger_reason IN (
                     'decision_choice', 'evidence_conflict', 'uncertainty',
                     'off_track', 'no_progress'
                   )),
  candidate_count  INTEGER NOT NULL DEFAULT 0 CHECK (candidate_count >= 0),
  injected         INTEGER NOT NULL DEFAULT 0 CHECK (injected IN (0, 1)),
  adopted          INTEGER CHECK (adopted IS NULL OR adopted IN (0, 1)),
  outcome          TEXT NOT NULL DEFAULT 'pending'
                   CHECK (outcome IN ('success', 'failure', 'abandoned', 'unknown', 'pending')),
  timing_class     TEXT
                   CHECK (timing_class IS NULL OR timing_class IN (
                     'too_early', 'too_late', 'missed', 'duplicate', 'normal'
                   )),
  tokens_reference INTEGER NOT NULL DEFAULT 0 CHECK (tokens_reference >= 0),
  tokens_decision  INTEGER NOT NULL DEFAULT 0 CHECK (tokens_decision >= 0),
  cost_usd         REAL DEFAULT 0,
  latency_ms       INTEGER NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
  policy_revision  INTEGER,
  created_at       INTEGER NOT NULL,
  finalized_at     INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_moa_experience_consultation
  ON moa_experience(consultation_id);
CREATE INDEX IF NOT EXISTS idx_moa_experience_session_created
  ON moa_experience(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_moa_experience_created
  ON moa_experience(created_at);
CREATE INDEX IF NOT EXISTS idx_moa_experience_timing_created
  ON moa_experience(timing_class, created_at);

CREATE TABLE IF NOT EXISTS moa_policy_revision (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  policy_key   TEXT NOT NULL,
  revision     INTEGER NOT NULL CHECK (revision >= 1),
  content_hash TEXT NOT NULL,
  content      TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('draft', 'active', 'archived')),
  source       TEXT NOT NULL CHECK (source IN ('manual', 'import_approved', 'optimizer')),
  published_at INTEGER,
  created_at   INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_moa_policy_revision
  ON moa_policy_revision(policy_key, revision);
CREATE UNIQUE INDEX IF NOT EXISTS ux_moa_policy_active
  ON moa_policy_revision(policy_key) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_moa_policy_status_created
  ON moa_policy_revision(policy_key, status, created_at);
"#;

/// NULL means the session follows the global default model group.
const SESSION_MOA_GROUP_COLUMN: &str = "ALTER TABLE sessions ADD COLUMN moa_group_id TEXT;";

/// Replay-safe: table/index creation is `IF NOT EXISTS` and the session column
/// is added only when `PRAGMA table_info` does not report it yet.
pub(super) fn initialize(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(MOA_SCHEMA)?;
    let has_column: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'moa_group_id')",
        [],
        |row| row.get(0),
    )?;
    if !has_column {
        tx.execute_batch(SESSION_MOA_GROUP_COLUMN)?;
    }
    Ok(())
}

pub(crate) fn migrate_v35_to_v36(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 35)?;
    let tx = conn.unchecked_transaction()?;
    initialize(&tx)?;
    tx.pragma_update(None, "user_version", 36i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v35 to v36 MoA migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{migration_backup_path, Database, SCHEMA_VERSION};

    fn database_path(dir: &tempfile::TempDir) -> std::path::PathBuf {
        dir.path().join("pi.sqlite")
    }

    fn user_version(conn: &Connection) -> i64 {
        conn.query_row("PRAGMA user_version", [], |row| row.get(0))
            .expect("read user_version")
    }

    fn has_object(conn: &Connection, kind: &str, name: &str) -> bool {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = ?1 AND name = ?2)",
            [kind, name],
            |row| row.get(0),
        )
        .expect("inspect sqlite_master")
    }

    fn session_has_moa_group_id(conn: &Connection) -> bool {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'moa_group_id')",
            [],
            |row| row.get(0),
        )
        .expect("inspect sessions columns")
    }

    fn insert_session(conn: &Connection, id: &str) {
        conn.execute(
            "INSERT INTO sessions (id, created_at, updated_at) VALUES (?1, 0, 0)",
            [id],
        )
        .expect("insert session");
    }

    const MOA_INDEXES: [&str; 7] = [
        "ux_moa_experience_consultation",
        "idx_moa_experience_session_created",
        "idx_moa_experience_created",
        "idx_moa_experience_timing_created",
        "ux_moa_policy_revision",
        "ux_moa_policy_active",
        "idx_moa_policy_status_created",
    ];

    #[test]
    fn an_empty_database_gets_the_moa_schema() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = database_path(&dir);
        let db = Database::open(&path).expect("open empty database");

        assert_eq!(user_version(db.conn()), SCHEMA_VERSION);
        assert!(has_object(db.conn(), "table", "moa_experience"));
        assert!(has_object(db.conn(), "table", "moa_policy_revision"));
        for index in MOA_INDEXES {
            assert!(
                has_object(db.conn(), "index", index),
                "missing index {index}"
            );
        }
        assert!(session_has_moa_group_id(db.conn()));
        // A unique index over `timing_class` would reject NULL rows, so the
        // only uniqueness the contract needs is on the two natural keys.
        assert!(has_object(
            db.conn(),
            "index",
            "ux_moa_experience_consultation"
        ));
    }

    #[test]
    fn a_database_stamped_35_migrates_through_the_open_path() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = database_path(&dir);
        {
            let db = Database::open(&path).expect("open database");
            insert_session(db.conn(), "session-kept");
            // Shape the file like a v35 database: no MoA tables, no session
            // column, old version stamp.
            db.conn()
                .execute_batch(
                    "DROP TABLE moa_experience;
                     DROP TABLE moa_policy_revision;
                     ALTER TABLE sessions DROP COLUMN moa_group_id;
                     PRAGMA user_version = 35;",
                )
                .expect("downgrade fixture to v35");
            assert_eq!(user_version(db.conn()), 35);
            assert!(!has_object(db.conn(), "table", "moa_experience"));
        }

        // Opening again is the upgrade a real user goes through.
        let db = Database::open(&path).expect("open v35 database");
        assert_eq!(user_version(db.conn()), SCHEMA_VERSION);
        assert!(has_object(db.conn(), "table", "moa_experience"));
        assert!(has_object(db.conn(), "table", "moa_policy_revision"));
        for index in MOA_INDEXES {
            assert!(
                has_object(db.conn(), "index", index),
                "missing index {index}"
            );
        }
        assert!(session_has_moa_group_id(db.conn()));
        let kept: i64 = db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM sessions WHERE id = 'session-kept'",
                [],
                |row| row.get(0),
            )
            .expect("count preserved session");
        assert_eq!(kept, 1);
        // The upgrade is only allowed because the pre-migration copy exists.
        assert!(
            migration_backup_path(&path, 35).exists(),
            "v35 backup must survive the migration"
        );
        let null_group: Option<String> = db
            .conn()
            .query_row(
                "SELECT moa_group_id FROM sessions WHERE id = 'session-kept'",
                [],
                |row| row.get(0),
            )
            .expect("read moa_group_id");
        assert_eq!(null_group, None);
    }

    #[test]
    fn the_schema_step_can_be_replayed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = database_path(&dir);
        let db = Database::open(&path).expect("open database");
        {
            let tx = db
                .conn()
                .unchecked_transaction()
                .expect("begin transaction");
            initialize(&tx).expect("first replay");
            initialize(&tx).expect("second replay");
            tx.commit().expect("commit replay");
        }
        for index in MOA_INDEXES {
            assert!(has_object(db.conn(), "index", index));
        }
        assert!(session_has_moa_group_id(db.conn()));
    }

    #[test]
    fn reopening_a_migrated_database_keeps_its_experience_rows() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = database_path(&dir);
        {
            let db = Database::open(&path).expect("open database");
            db.conn()
                .execute(
                    "INSERT INTO moa_experience
                       (consultation_id, session_id, turn_index, consultation_seq,
                        trigger_source, created_at)
                     VALUES ('s:1:1:verifier', 's', 1, 1, 'verifier', 0)",
                    [],
                )
                .expect("insert experience row");
        }
        let db = Database::open(&path).expect("reopen migrated database");
        assert_eq!(user_version(db.conn()), SCHEMA_VERSION);
        let rows: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM moa_experience", [], |row| row.get(0))
            .expect("count experience rows");
        assert_eq!(rows, 1);
        // The partial unique index keeps a single active policy revision.
        db.conn()
            .execute(
                "INSERT INTO moa_policy_revision
                   (policy_key, revision, content_hash, content, status, source, created_at)
                 VALUES ('consult-reference-models', 1, 'hash-1', 'body', 'active', 'manual', 0)",
                [],
            )
            .expect("insert active policy");
        let second = db.conn().execute(
            "INSERT INTO moa_policy_revision
               (policy_key, revision, content_hash, content, status, source, created_at)
             VALUES ('consult-reference-models', 2, 'hash-2', 'body', 'active', 'manual', 0)",
            [],
        );
        assert!(
            second.is_err(),
            "a second active revision for the same policy key must be rejected"
        );
    }

    #[test]
    fn a_newer_schema_version_refuses_to_open() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = database_path(&dir);
        {
            let db = Database::open(&path).expect("open database");
            db.conn()
                .execute_batch(&format!("PRAGMA user_version = {};", SCHEMA_VERSION + 1))
                .expect("stamp newer version");
        }
        let error = match Database::open(&path) {
            Ok(_) => panic!("a newer schema must be refused"),
            Err(error) => error,
        };
        assert!(
            error.to_string().contains("is newer than supported"),
            "unexpected error: {error}"
        );
    }

    /// Shape an opened database like a real v35 file: no MoA schema, no
    /// session column, old version stamp, plus one preserved session row.
    fn downgrade_fixture_to_v35(path: &std::path::Path) {
        {
            let db = Database::open(path).expect("open database");
            insert_session(db.conn(), "session-kept");
            db.conn()
                .execute_batch(
                    "DROP TABLE moa_experience;
                     DROP TABLE moa_policy_revision;
                     ALTER TABLE sessions DROP COLUMN moa_group_id;
                     PRAGMA user_version = 35;",
                )
                .expect("downgrade fixture to v35");
        }
    }

    #[test]
    fn a_failed_v35_to_v36_migration_rolls_back_and_keeps_version_35() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = database_path(&dir);
        downgrade_fixture_to_v35(&path);
        // Make the additive DDL fail part-way through the batch: the first
        // index succeeds against this pre-existing table, the second index
        // references a missing column. The first index must be rolled back.
        {
            let conn = Connection::open(&path).expect("open raw fixture");
            conn.execute_batch(
                "CREATE TABLE moa_experience (id INTEGER PRIMARY KEY, consultation_id TEXT);
                 PRAGMA user_version = 35;",
            )
            .expect("create conflicting table");
        }

        let result = Database::open(&path);
        assert!(
            result.is_err(),
            "a failing v35 -> v36 migration must return an error"
        );

        let conn = Connection::open(&path).expect("reopen raw database");
        assert_eq!(user_version(&conn), 35);
        assert!(!has_object(&conn, "table", "moa_policy_revision"));
        assert!(
            !has_object(&conn, "index", "ux_moa_experience_consultation"),
            "index created before the failing statement must roll back"
        );
        assert!(!has_object(&conn, "index", "ux_moa_policy_active"));
        assert!(!session_has_moa_group_id(&conn));
        let kept: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sessions WHERE id = 'session-kept'",
                [],
                |row| row.get(0),
            )
            .expect("count preserved session");
        assert_eq!(kept, 1);
        assert!(migration_backup_path(&path, 35).exists());
    }

    #[test]
    fn a_failed_migration_backup_aborts_before_any_schema_change() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = database_path(&dir);
        downgrade_fixture_to_v35(&path);
        // Deterministic backup failure: the backup install cannot replace a
        // directory sitting at the backup path.
        let backup_dir = migration_backup_path(&path, 35);
        std::fs::create_dir(&backup_dir).expect("create blocking backup directory");
        let temporary = dir.path().join("pi.sqlite.v35.bak.tmp");

        let result = Database::open(&path);
        let error = match result {
            Ok(_) => panic!("backup failure must abort the migration"),
            Err(error) => error,
        };
        assert!(
            error.to_string().contains("migration backup"),
            "unexpected error: {error}"
        );

        let conn = Connection::open(&path).expect("reopen raw database");
        assert_eq!(user_version(&conn), 35);
        assert!(!has_object(&conn, "table", "moa_policy_revision"));
        assert!(!has_object(&conn, "table", "moa_experience"));
        assert!(!session_has_moa_group_id(&conn));
        for index in MOA_INDEXES {
            assert!(
                !has_object(&conn, "index", index),
                "unexpected index {index}"
            );
        }
        let kept: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sessions WHERE id = 'session-kept'",
                [],
                |row| row.get(0),
            )
            .expect("count preserved session");
        assert_eq!(kept, 1);
        assert!(
            !temporary.exists(),
            "no half-written backup temporary file may remain"
        );
        assert!(backup_dir.is_dir(), "blocking directory stays untouched");
    }
}
