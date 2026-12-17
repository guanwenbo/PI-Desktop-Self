//! Per-session MoA model-group override (`session.setMoaGroup`).
//!
//! `sessions.moa_group_id` stores an optional model-group id; `NULL` means the
//! session follows `settings.moa.defaultGroupId` (design 5.2 / 6.3). Making a
//! group the global default is a second write: the session row commits first,
//! then `settings.moa.defaultGroupId` through the same single-transaction
//! read-compare-write as `moa_config_update` (`crate::moa_config::write_moa`,
//! revision incremented). The two writes are not atomic with each other, so a
//! failed second step leaves the session override effective and reports
//! `PARTIAL_FAILURE` carrying what did take effect.

use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::db::{now_ms, Database};

/// The `settings` key of the application settings document.
const APP_SETTINGS_KEY: &str = "app";

/// `session.setMoaGroup` input (design 6.3).
///
/// `group_id: None` means "follow the global default"; `set_as_global_default`
/// additionally writes `settings.moa.defaultGroupId`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetMoaGroupInput {
    pub session_id: String,
    #[serde(default)]
    pub group_id: Option<String>,
    #[serde(default)]
    pub set_as_global_default: bool,
}

/// `session.setMoaGroup` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoaGroupUpdate {
    pub session_id: String,
    /// The session's override after the call; `None` follows the default.
    pub group_id: Option<String>,
    /// `settings.moa.defaultGroupId` after the call, present only when the
    /// caller asked for the group to become the global default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_group_id: Option<String>,
}

/// Every failure `session.setMoaGroup` can report (design 6.3).
#[derive(Debug, thiserror::Error)]
pub enum SetMoaGroupError {
    #[error("session not found: {session_id}")]
    SessionNotFound { session_id: String },
    #[error("model group not found: {group_id}")]
    GroupNotFound { group_id: String },
    #[error("model group is disabled: {group_id}")]
    GroupDisabled { group_id: String },
    /// The session row changed underneath the write.
    #[error("session changed during the write: {detail}")]
    Conflict { detail: String },
    /// The session override committed; the global default did not.
    #[error("session override applied, global default not updated: {cause}")]
    PartialFailure {
        applied: MoaGroupUpdate,
        cause: String,
    },
    #[error("{0}")]
    Internal(#[from] anyhow::Error),
}

impl SetMoaGroupError {
    /// The structured error code the RPC layer returns.
    pub fn code(&self) -> &'static str {
        match self {
            Self::SessionNotFound { .. } => "SESSION_NOT_FOUND",
            Self::GroupNotFound { .. } => "GROUP_NOT_FOUND",
            Self::GroupDisabled { .. } => "GROUP_DISABLED",
            Self::Conflict { .. } => "CONFLICT",
            Self::PartialFailure { .. } => "PARTIAL_FAILURE",
            Self::Internal(_) => "INTERNAL",
        }
    }

    /// The response body `PARTIAL_FAILURE` carries: the part that took effect.
    pub fn applied(&self) -> Option<&MoaGroupUpdate> {
        match self {
            Self::PartialFailure { applied, .. } => Some(applied),
            _ => None,
        }
    }
}

/// Apply `session.setMoaGroup` (design 6.3).
///
/// Order is deliberate: the session row is written first, then the global
/// default. Both steps are idempotent, so retrying after `PARTIAL_FAILURE`
/// repeats only the step that failed.
pub fn set_moa_group(
    db: &Database,
    input: SetMoaGroupInput,
) -> Result<MoaGroupUpdate, SetMoaGroupError> {
    set_moa_group_with(db, input, &write_default_group_id)
}

/// The implementation with the second write injected, so the non-atomic
/// compensation path is testable without corrupting a real settings document.
fn set_moa_group_with(
    db: &Database,
    input: SetMoaGroupInput,
    write_default: &dyn Fn(&Database, &str) -> Result<()>,
) -> Result<MoaGroupUpdate, SetMoaGroupError> {
    let session_id = input.session_id;
    // The renderer spells "no override" as `null`; an empty id is treated the
    // same way instead of becoming an unreachable group id.
    let target = input
        .group_id
        .filter(|group_id| !group_id.trim().is_empty());

    let Some(current) = current_session_group(db, &session_id)? else {
        return Err(SetMoaGroupError::SessionNotFound { session_id });
    };

    if let Some(group_id) = target.as_deref() {
        ensure_selectable_group(db, group_id)?;
    }

    // Idempotency: an unchanged override never rewrites or touches the row,
    // which is what makes retrying the failed half safe.
    if current.as_deref() != target.as_deref() {
        let changed = db
            .conn()
            .prepare_cached("UPDATE sessions SET moa_group_id = ?2, updated_at = ?3 WHERE id = ?1")
            .map_err(|error| SetMoaGroupError::Internal(error.into()))?
            .execute(params![session_id, target, now_ms()])
            .map_err(|error| SetMoaGroupError::Internal(error.into()))?;
        if changed == 0 {
            return Err(SetMoaGroupError::Conflict {
                detail: format!("session {session_id} disappeared during the write"),
            });
        }
    }

    let mut default_group_id = None;
    if input.set_as_global_default {
        default_group_id = default_group(db).map_err(SetMoaGroupError::Internal)?;
        // `groupId: null` follows the default, so there is no group to promote.
        if let Some(group_id) = target.as_deref() {
            if default_group_id.as_deref() != Some(group_id) {
                match write_default(db, group_id) {
                    Ok(()) => default_group_id = Some(group_id.to_string()),
                    Err(error) => {
                        return Err(SetMoaGroupError::PartialFailure {
                            applied: MoaGroupUpdate {
                                session_id,
                                group_id: target,
                                default_group_id,
                            },
                            cause: error.to_string(),
                        });
                    }
                }
            }
        }
    }

    Ok(MoaGroupUpdate {
        session_id,
        group_id: target,
        default_group_id,
    })
}

/// The session's stored override, or `None` when no such session exists.
///
/// The outer `Option` is existence; the inner one is `moa_group_id IS NULL`.
fn current_session_group(db: &Database, session_id: &str) -> Result<Option<Option<String>>> {
    Ok(db
        .conn()
        .prepare_cached("SELECT moa_group_id FROM sessions WHERE id = ?1")?
        .query_row(params![session_id], |row| row.get::<_, Option<String>>(0))
        .optional()?)
}

/// A group must exist and be enabled to be selected; a stored draft with
/// `enabled: false` is configuration, not a choice (design 7).
fn ensure_selectable_group(db: &Database, group_id: &str) -> Result<(), SetMoaGroupError> {
    let settings = db
        .get_setting(APP_SETTINGS_KEY)
        .map_err(SetMoaGroupError::Internal)?;
    let group = settings
        .as_ref()
        .and_then(|settings| settings.get("moa"))
        .and_then(|moa| moa.get("modelGroups"))
        .and_then(Value::as_array)
        .and_then(|groups| {
            groups
                .iter()
                .find(|group| group.get("id").and_then(Value::as_str) == Some(group_id))
        });
    let Some(group) = group else {
        return Err(SetMoaGroupError::GroupNotFound {
            group_id: group_id.to_string(),
        });
    };
    // Absent means enabled (design 6.4).
    if group
        .get("enabled")
        .and_then(Value::as_bool)
        .is_some_and(|enabled| !enabled)
    {
        return Err(SetMoaGroupError::GroupDisabled {
            group_id: group_id.to_string(),
        });
    }
    Ok(())
}

/// `settings.moa.defaultGroupId`: the group a session without an override uses.
fn default_group(db: &Database) -> Result<Option<String>> {
    Ok(db
        .get_setting(APP_SETTINGS_KEY)?
        .as_ref()
        .and_then(|settings| settings.get("moa"))
        .and_then(|moa| moa.get("defaultGroupId"))
        .and_then(Value::as_str)
        .map(str::to_string))
}

/// Second half of the double write: `settings.moa.defaultGroupId`.
///
/// Runs the same single `IMMEDIATE` read-compare-write transaction as
/// `moa_config_update` (`crate::moa_config::write_moa`): the stored
/// `settings.moa` is read inside the transaction, only `defaultGroupId` is
/// changed, `revision` advances by one, and the document is written back
/// before commit. A concurrent model-group edit is therefore never lost, and
/// a settings page holding an older revision gets `CONFLICT` on its next save.
fn write_default_group_id(db: &Database, group_id: &str) -> Result<()> {
    crate::moa_config::write_moa(
        db,
        crate::moa_config::RevisionCheck::Current,
        |current| {
            let mut moa = match current {
                Some(value) if value.is_object() => value.clone(),
                Some(_) => return Err("settings.moa is not an object".to_string()),
                None => json!({ "modelGroups": [], "revision": 0 }),
            };
            let object = moa
                .as_object_mut()
                .ok_or_else(|| "settings.moa is not an object".to_string())?;
            object.insert(
                "defaultGroupId".to_string(),
                Value::String(group_id.to_string()),
            );
            Ok(moa)
        },
    )
    .map(|_| ())
    .map_err(|error| anyhow!("{error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions;
    use rusqlite::TransactionBehavior;

    fn test_db() -> (tempfile::TempDir, Database) {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        (dir, db)
    }

    /// Two selectable groups and one disabled draft, plus a stored default.
    fn seed(db: &Database) {
        db.set_setting(
            APP_SETTINGS_KEY,
            &json!({
                "theme": "dark",
                "moa": {
                    "revision": 4,
                    "defaultGroupId": "group-a",
                    "modelGroups": [
                        { "id": "group-a", "name": "A", "routes": [] },
                        { "id": "group-b", "name": "B", "routes": [] },
                        { "id": "draft", "name": "Draft", "routes": [], "enabled": false }
                    ]
                }
            }),
        )
        .unwrap();
    }

    fn input(session_id: &str, group_id: Option<&str>, global: bool) -> SetMoaGroupInput {
        SetMoaGroupInput {
            session_id: session_id.to_string(),
            group_id: group_id.map(str::to_string),
            set_as_global_default: global,
        }
    }

    fn settings_moa(db: &Database) -> Value {
        db.get_setting(APP_SETTINGS_KEY).unwrap().unwrap()["moa"].clone()
    }

    #[test]
    fn the_session_override_and_the_global_default_are_both_written() {
        let (_dir, db) = test_db();
        seed(&db);
        let session = sessions::create_session(&db, None, None, None, None, None).unwrap();

        let update = set_moa_group(&db, input(&session.id, Some("group-b"), true)).unwrap();

        assert_eq!(update.session_id, session.id);
        assert_eq!(update.group_id.as_deref(), Some("group-b"));
        assert_eq!(update.default_group_id.as_deref(), Some("group-b"));

        let stored = sessions::session_summary(&db, &session.id)
            .unwrap()
            .unwrap();
        assert_eq!(stored.moa_group_id.as_deref(), Some("group-b"));
        // The renderer-facing summary carries the override.
        assert_eq!(
            serde_json::to_value(&stored).unwrap()["moaGroupId"],
            json!("group-b")
        );

        let moa = settings_moa(&db);
        assert_eq!(moa["defaultGroupId"], json!("group-b"));
        // Same semantics as `moa_config_update`: the revision advances.
        assert_eq!(moa["revision"], json!(5));
        // Unrelated settings survive the rewrite.
        assert_eq!(
            db.get_setting(APP_SETTINGS_KEY).unwrap().unwrap()["theme"],
            json!("dark")
        );
    }

    #[test]
    fn a_session_without_an_override_reads_and_serializes_as_follow_default() {
        let (_dir, db) = test_db();
        seed(&db);
        let session = sessions::create_session(&db, None, None, None, None, None).unwrap();

        let wire = serde_json::to_value(&session).unwrap();
        assert_eq!(wire["moaGroupId"], Value::Null);

        // A payload written before the field existed reads as "follow default".
        let mut legacy = wire.clone();
        legacy.as_object_mut().unwrap().remove("moaGroupId");
        let summary: sessions::SessionSummary = serde_json::from_value(legacy).unwrap();
        assert_eq!(summary.moa_group_id, None);

        // Clearing the override returns the session to the global default.
        set_moa_group(&db, input(&session.id, Some("group-b"), false)).unwrap();
        let cleared = set_moa_group(&db, input(&session.id, None, false)).unwrap();
        assert_eq!(cleared.group_id, None);
        assert_eq!(cleared.default_group_id, None);
        assert_eq!(settings_moa(&db)["defaultGroupId"], json!("group-a"));
    }

    #[test]
    fn a_failed_default_write_reports_partial_failure() {
        let (_dir, db) = test_db();
        seed(&db);
        let session = sessions::create_session(&db, None, None, None, None, None).unwrap();

        let error = set_moa_group_with(&db, input(&session.id, Some("group-b"), true), &|_, _| {
            Err(anyhow!("settings write failed"))
        })
        .unwrap_err();

        assert_eq!(error.code(), "PARTIAL_FAILURE");
        let applied = error.applied().expect("partial failure carries a body");
        assert_eq!(applied.session_id, session.id);
        assert_eq!(applied.group_id.as_deref(), Some("group-b"));
        // The default still holds the old value.
        assert_eq!(applied.default_group_id.as_deref(), Some("group-a"));

        // Step 1 stays effective...
        let stored = sessions::session_summary(&db, &session.id)
            .unwrap()
            .unwrap();
        assert_eq!(stored.moa_group_id.as_deref(), Some("group-b"));
        // ...and the settings document was not touched.
        let moa = settings_moa(&db);
        assert_eq!(moa["defaultGroupId"], json!("group-a"));
        assert_eq!(moa["revision"], json!(4));
    }

    #[test]
    fn retrying_after_a_partial_failure_only_repeats_the_failed_half() {
        let (_dir, db) = test_db();
        seed(&db);
        let session = sessions::create_session(&db, None, None, None, None, None).unwrap();
        let request = || input(&session.id, Some("group-b"), true);

        let error = set_moa_group_with(&db, request(), &|_, _| Err(anyhow!("locked"))).unwrap_err();
        assert_eq!(error.code(), "PARTIAL_FAILURE");

        // A sentinel row timestamp proves the retry leaves the session row alone.
        db.conn()
            .execute(
                "UPDATE sessions SET updated_at = 1 WHERE id = ?1",
                params![session.id],
            )
            .unwrap();

        let retried = set_moa_group(&db, request()).unwrap();
        assert_eq!(retried.group_id.as_deref(), Some("group-b"));
        assert_eq!(retried.default_group_id.as_deref(), Some("group-b"));
        assert_eq!(settings_moa(&db)["defaultGroupId"], json!("group-b"));

        let after_retry = sessions::session_summary(&db, &session.id)
            .unwrap()
            .unwrap();
        assert_eq!(after_retry.moa_group_id.as_deref(), Some("group-b"));
        assert_eq!(after_retry.updated_at, crate::db::ms_to_ts(1));

        // A third call is a no-op: neither row nor settings change again.
        let revision = settings_moa(&db)["revision"].clone();
        let again = set_moa_group(&db, request()).unwrap();
        assert_eq!(again.default_group_id.as_deref(), Some("group-b"));
        assert_eq!(settings_moa(&db)["revision"], revision);
    }

    #[test]
    fn the_default_write_shares_one_immediate_transaction_with_concurrent_settings_writers() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("concurrent.sqlite");
        let db = Database::open(&path).unwrap();
        seed(&db);
        let session = sessions::create_session(&db, None, None, None, None, None).unwrap();
        // Pin the session override first so the retry skips the session row and
        // goes straight to the global-default write.
        set_moa_group(&db, input(&session.id, Some("group-b"), false)).unwrap();

        // Another connection holds the settings write lock and adds a group,
        // bumping revision 4 -> 10. The default write must wait for it and
        // build on its document instead of overwriting it with a stale read.
        let writer = Database::open(&path).unwrap();
        let tx = rusqlite::Transaction::new_unchecked(writer.conn(), TransactionBehavior::Immediate)
            .unwrap();
        let mut document = writer.get_setting(APP_SETTINGS_KEY).unwrap().unwrap();
        document["moa"]["revision"] = json!(10);
        document["moa"]["modelGroups"]
            .as_array_mut()
            .unwrap()
            .push(json!({ "id": "group-c", "name": "C", "routes": [] }));
        writer.set_setting(APP_SETTINGS_KEY, &document).unwrap();

        let handle = std::thread::spawn(move || set_moa_group(&db, input(&session.id, Some("group-b"), true)));
        std::thread::sleep(std::time::Duration::from_millis(150));
        tx.commit().unwrap();
        let update = handle.join().unwrap().unwrap();

        assert_eq!(update.default_group_id.as_deref(), Some("group-b"));
        let document = writer.get_setting(APP_SETTINGS_KEY).unwrap().unwrap();
        let moa = &document["moa"];
        assert_eq!(moa["defaultGroupId"], json!("group-b"));
        // Revision advanced from the concurrent writer's 10, not from a stale 4.
        assert_eq!(moa["revision"], json!(11));
        let ids: Vec<&str> = moa["modelGroups"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|group| group.get("id").and_then(Value::as_str))
            .collect();
        assert!(ids.contains(&"group-c"), "concurrent modelGroups edit must survive: {ids:?}");
        assert_eq!(document["theme"], json!("dark"));
    }

    #[test]
    fn unknown_sessions_unknown_groups_and_drafts_are_rejected() {
        let (_dir, db) = test_db();
        seed(&db);
        let session = sessions::create_session(&db, None, None, None, None, None).unwrap();

        assert_eq!(
            set_moa_group(&db, input("no-such-session", Some("group-a"), false))
                .unwrap_err()
                .code(),
            "SESSION_NOT_FOUND"
        );
        assert_eq!(
            set_moa_group(&db, input(&session.id, Some("group-z"), false))
                .unwrap_err()
                .code(),
            "GROUP_NOT_FOUND"
        );
        assert_eq!(
            set_moa_group(&db, input(&session.id, Some("draft"), false))
                .unwrap_err()
                .code(),
            "GROUP_DISABLED"
        );
        // A rejected call writes nothing.
        let stored = sessions::session_summary(&db, &session.id)
            .unwrap()
            .unwrap();
        assert_eq!(stored.moa_group_id, None);
        assert_eq!(settings_moa(&db)["defaultGroupId"], json!("group-a"));
    }
}
