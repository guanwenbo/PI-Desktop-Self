//! `settings.moa` persistence: the single transactional read-compare-write
//! shared by `moa_config_update` and the `setAsGlobalDefault` half of
//! `session.setMoaGroup` (design 6.3).
//!
//! Every write runs inside one `BEGIN IMMEDIATE` transaction: the whole
//! settings document is read, the stored `revision` is checked against the
//! caller's expectation, the next `settings.moa` value is produced, `revision`
//! advances by one and the document is written back before commit. A
//! concurrent settings writer therefore cannot be overwritten between a read
//! and a write, and a caller holding an older revision gets `CONFLICT`.

use std::fmt;

use rusqlite::{Transaction, TransactionBehavior};
use serde_json::{json, Value};

use crate::db::Database;

/// The settings document key; `settings.moa` lives inside its JSON blob.
pub const APP_SETTINGS_KEY: &str = "app";

/// Stored `settings.moa.revision` (0 when absent or malformed).
pub fn stored_revision(moa: &Value) -> i64 {
    moa.get("revision")
        .and_then(Value::as_i64)
        .filter(|revision| *revision >= 0)
        .unwrap_or(0)
}

/// Why a `settings.moa` write was refused.
#[derive(Debug)]
pub enum MoaConfigError {
    /// The caller's `expectedRevision` does not match the stored revision.
    Conflict { expected: i64, actual: i64 },
    /// The settings document, `settings.moa`, or the produced value is not a
    /// JSON object.
    Malformed(String),
    /// The transaction or the settings write failed.
    Persist(String),
}

impl fmt::Display for MoaConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Conflict { expected, actual } => {
                write!(f, "revision conflict: expected {expected}, stored {actual}")
            }
            Self::Malformed(message) => write!(f, "{message}"),
            Self::Persist(message) => write!(f, "{message}"),
        }
    }
}

impl std::error::Error for MoaConfigError {}

/// How the stored `settings.moa.revision` is checked before a write.
#[derive(Debug, Clone, Copy)]
pub enum RevisionCheck {
    /// Optimistic lock: fail with [`MoaConfigError::Conflict`] unless the
    /// stored revision equals this value.
    Expect(i64),
    /// Take the stored revision as-is (read-compare-write in the same
    /// transaction), for writers that own the whole read-modify-write step.
    Current,
}

/// Read the settings document, let `apply` produce the next `settings.moa`
/// value from the stored one, stamp `revision`, and persist — all inside one
/// `IMMEDIATE` transaction. Returns the persisted `settings.moa` value with
/// its new `revision`.
///
/// `apply` receives the stored `settings.moa` (`None` when absent/null) and
/// returns the value to persist, or an error message for malformed input.
pub fn write_moa<F>(db: &Database, check: RevisionCheck, apply: F) -> Result<Value, MoaConfigError>
where
    F: FnOnce(Option<&Value>) -> Result<Value, String>,
{
    let tx = Transaction::new_unchecked(db.conn(), TransactionBehavior::Immediate)
        .map_err(|error| MoaConfigError::Persist(error.to_string()))?;
    let mut document = db
        .get_setting(APP_SETTINGS_KEY)
        .map_err(|error| MoaConfigError::Persist(error.to_string()))?
        .unwrap_or_else(|| json!({}));
    let settings = document.as_object_mut().ok_or_else(|| {
        MoaConfigError::Malformed("settings document is not an object".to_string())
    })?;
    let current_moa = settings.get("moa").filter(|moa| !moa.is_null());
    let current_revision = current_moa.map(stored_revision).unwrap_or_default();
    if let RevisionCheck::Expect(expected) = check {
        if current_revision != expected {
            return Err(MoaConfigError::Conflict {
                expected,
                actual: current_revision,
            });
        }
    }
    let next_revision = current_revision.saturating_add(1);
    let mut next = apply(current_moa).map_err(MoaConfigError::Malformed)?;
    let next_object = next
        .as_object_mut()
        .ok_or_else(|| MoaConfigError::Malformed("settings.moa is not an object".to_string()))?;
    next_object.insert("revision".to_string(), json!(next_revision));
    settings.insert("moa".to_string(), next.clone());
    db.set_setting(APP_SETTINGS_KEY, &document)
        .map_err(|error| MoaConfigError::Persist(error.to_string()))?;
    tx.commit()
        .map_err(|error| MoaConfigError::Persist(error.to_string()))?;
    Ok(next)
}

/// Group id of the single group synthesized in memory from the legacy
/// `strategyReference` setting (design 6.4).
pub const LEGACY_STRATEGY_GROUP_ID: &str = "legacy-strategy-reference";

/// Record the one-time legacy migration marker on the first persisted config
/// that carries the migrated group. Pure read paths (launch resolution) never
/// call this; the marker is written only when the config is actually written
/// back through `moa_config_update`.
///
/// An explicit `legacyMigration` from the caller is kept, and a marker
/// already recorded on the stored `settings.moa` is carried over so repeated
/// edits of the migrated group never rewrite `migratedAt`.
pub fn stamp_legacy_migration(config: &mut Value, stored: Option<&Value>, now: i64) {
    let Some(object) = config.as_object_mut() else {
        return;
    };
    if object
        .get("legacyMigration")
        .is_some_and(|marker| !marker.is_null())
    {
        return;
    }
    let has_migrated_group = object
        .get("modelGroups")
        .and_then(Value::as_array)
        .is_some_and(|groups| {
            groups.iter().any(|group| {
                group.get("id").and_then(Value::as_str) == Some(LEGACY_STRATEGY_GROUP_ID)
            })
        });
    if !has_migrated_group {
        return;
    }
    if let Some(existing) = stored
        .and_then(|moa| moa.get("legacyMigration"))
        .filter(|marker| !marker.is_null())
    {
        object.insert("legacyMigration".to_string(), existing.clone());
        return;
    }
    object.insert(
        "legacyMigration".to_string(),
        json!({
            "from": "strategyReference",
            "migratedAt": now,
            "groupId": LEGACY_STRATEGY_GROUP_ID,
        }),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_db() -> (tempfile::TempDir, Database) {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        (dir, db)
    }

    #[test]
    fn expect_revision_conflicts_and_leaves_the_document_alone() {
        let (_dir, db) = test_db();
        db.set_setting(APP_SETTINGS_KEY, &json!({ "moa": { "revision": 4 } }))
            .unwrap();

        let error = write_moa(&db, RevisionCheck::Expect(1), |_| {
            Ok(json!({ "revision": 0, "modelGroups": [] }))
        })
        .unwrap_err();
        assert!(matches!(
            error,
            MoaConfigError::Conflict {
                expected: 1,
                actual: 4
            }
        ));
        assert_eq!(
            db.get_setting(APP_SETTINGS_KEY).unwrap().unwrap()["moa"]["revision"],
            json!(4)
        );
    }

    #[test]
    fn write_moa_stamps_the_next_revision_inside_the_transaction() {
        let (_dir, db) = test_db();
        db.set_setting(
            APP_SETTINGS_KEY,
            &json!({ "theme": "dark", "moa": { "revision": 4, "modelGroups": [] } }),
        )
        .unwrap();

        let next = write_moa(&db, RevisionCheck::Expect(4), |_| {
            Ok(json!({ "modelGroups": [{ "id": "g" }] }))
        })
        .unwrap();
        assert_eq!(next["revision"], json!(5));
        let stored = db.get_setting(APP_SETTINGS_KEY).unwrap().unwrap();
        assert_eq!(stored["theme"], json!("dark"));
        assert_eq!(stored["moa"]["revision"], json!(5));
        assert_eq!(stored["moa"]["modelGroups"], json!([{ "id": "g" }]));
    }

    #[test]
    fn current_check_takes_the_stored_revision_and_rejects_malformed_documents() {
        let (_dir, db) = test_db();
        db.set_setting(APP_SETTINGS_KEY, &json!("not-an-object"))
            .unwrap();
        let error = write_moa(&db, RevisionCheck::Current, |_| {
            Ok(json!({ "modelGroups": [] }))
        })
        .unwrap_err();
        assert!(matches!(error, MoaConfigError::Malformed(_)));

        // A pristine database starts at revision 0 -> first write is 1.
        let (_dir2, db2) = test_db();
        let next = write_moa(&db2, RevisionCheck::Current, |_| {
            Ok(json!({ "modelGroups": [] }))
        })
        .unwrap();
        assert_eq!(next["revision"], json!(1));
    }

    #[test]
    fn stamp_legacy_migration_marks_the_migrated_group_once() {
        let mut config = json!({
            "modelGroups": [{ "id": LEGACY_STRATEGY_GROUP_ID, "name": "Migrated", "routes": [] }],
            "revision": 0
        });
        stamp_legacy_migration(&mut config, None, 1_700_000_000_000);
        assert_eq!(
            config["legacyMigration"],
            json!({
                "from": "strategyReference",
                "migratedAt": 1_700_000_000_000i64,
                "groupId": LEGACY_STRATEGY_GROUP_ID
            })
        );

        // A later edit that omits the marker keeps the stored one verbatim.
        let stored = config.clone();
        let mut edit = config.clone();
        edit.as_object_mut().unwrap().remove("legacyMigration");
        stamp_legacy_migration(&mut edit, Some(&stored), 1_800_000_000_000);
        assert_eq!(edit["legacyMigration"], stored["legacyMigration"]);

        // An explicit marker from the caller wins; unrelated configs get none.
        let mut explicit = json!({
            "modelGroups": [{ "id": LEGACY_STRATEGY_GROUP_ID }],
            "legacyMigration": { "from": "strategyReference", "migratedAt": 5 }
        });
        stamp_legacy_migration(&mut explicit, None, 99);
        assert_eq!(explicit["legacyMigration"]["migratedAt"], json!(5));
        let mut plain = json!({ "modelGroups": [{ "id": "group-a" }] });
        stamp_legacy_migration(&mut plain, None, 99);
        assert!(plain.get("legacyMigration").is_none());
    }

    #[test]
    fn current_check_waits_for_a_concurrent_writer_and_keeps_its_changes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("concurrent.sqlite");
        let db = Database::open(&path).unwrap();
        db.set_setting(
            APP_SETTINGS_KEY,
            &json!({ "moa": { "revision": 4, "modelGroups": [{ "id": "a" }] } }),
        )
        .unwrap();

        // Another connection holds the write lock and adds a group + bumps the
        // revision; the write below must wait for it and build on its result.
        let writer = Database::open(&path).unwrap();
        let tx = Transaction::new_unchecked(writer.conn(), TransactionBehavior::Immediate).unwrap();
        writer
            .set_setting(
                APP_SETTINGS_KEY,
                &json!({ "moa": { "revision": 10, "modelGroups": [{ "id": "a" }, { "id": "b" }] } }),
            )
            .unwrap();

        let handle = std::thread::spawn(move || {
            write_moa(&db, RevisionCheck::Current, |current| {
                let mut moa = current.cloned().unwrap_or_else(|| json!({}));
                moa.as_object_mut()
                    .unwrap()
                    .insert("defaultGroupId".into(), json!("g"));
                Ok(moa)
            })
        });
        std::thread::sleep(std::time::Duration::from_millis(150));
        tx.commit().unwrap();

        let next = handle.join().unwrap().unwrap();
        assert_eq!(next["revision"], json!(11));
        assert_eq!(next["defaultGroupId"], json!("g"));
        assert_eq!(next["modelGroups"], json!([{ "id": "a" }, { "id": "b" }]));
        let stored = writer.get_setting(APP_SETTINGS_KEY).unwrap().unwrap();
        assert_eq!(stored["moa"]["revision"], json!(11));
        assert_eq!(
            stored["moa"]["modelGroups"],
            json!([{ "id": "a" }, { "id": "b" }])
        );
    }
}
