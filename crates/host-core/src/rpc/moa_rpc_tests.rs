//! RPC-level tests for the MoA surface (REQ-20261217-pi-moa-mode, T-21).

use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex};

use super::moa_rpc::map_set_moa_group_error;
use super::{handle_request, JsonRpcError};
use crate::sessions::{self, MoaGroupUpdate, SetMoaGroupError};
use crate::state::AppState;

fn fixture() -> (
    tempfile::TempDir,
    Arc<Mutex<AppState>>,
    mpsc::UnboundedSender<String>,
) {
    let data = tempfile::tempdir().unwrap();
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    (data, Arc::new(Mutex::new(app)), mpsc::unbounded_channel().0)
}

async fn call(
    state: &Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    handle_request(state.clone(), method, params, tx.clone()).await
}

fn error_code(error: &JsonRpcError) -> String {
    error
        .data
        .as_ref()
        .and_then(|data| data.get("errorCode"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn valid_config() -> Value {
    json!({
        "modelGroups": [
            {
                "id": "group-a",
                "name": "Group A",
                "routes": [
                    { "id": "primary", "providerId": "p1", "modelId": "m1" },
                    { "id": "reference", "providerId": "p1", "modelId": "m2", "thinkingLevel": "high" }
                ]
            },
            {
                "id": "group-b",
                "name": "Group B",
                "routes": [{ "id": "primary", "providerId": "p1", "modelId": "m3" }]
            },
            {
                "id": "draft",
                "name": "Draft",
                "enabled": false,
                "routes": [{ "id": "primary", "providerId": "p1", "modelId": "m4" }]
            }
        ],
        "defaultGroupId": "group-a",
        "decisionModel": { "mode": "follow-primary" },
        "thresholds": {
            "executionScoreThreshold": 0.5,
            "proposalScoreThreshold": 0.7,
            "persistReferenceProposals": true
        },
        "verifier": { "interval": 10 },
        "revision": 0
    })
}

#[tokio::test]
async fn settings_set_strips_moa_and_preserves_stored_moa_and_revision() {
    let (_data, state, tx) = fixture();
    let updated = call(
        &state,
        &tx,
        "moa_config_update",
        json!({ "config": valid_config(), "expectedRevision": 0 }),
    )
    .await
    .unwrap();
    assert_eq!(updated["revision"], 1);

    // A generic settings write that carries a `moa` key must succeed, keep the
    // other settings, and leave `settings.moa` untouched.
    let result = call(
        &state,
        &tx,
        "settings.set",
        json!({
            "theme": "light",
            "moa": { "modelGroups": [], "revision": 99 },
        }),
    )
    .await
    .unwrap();
    assert_eq!(result, json!({ "ok": true }));

    let settings = call(&state, &tx, "settings.get", json!({})).await.unwrap();
    assert_eq!(settings["theme"], "light");
    assert_eq!(settings["moa"], updated["config"]);
    assert_eq!(settings["moa"]["revision"], 1);
    let groups = settings["moa"]["modelGroups"].as_array().unwrap();
    assert_eq!(groups.len(), 3);
}

#[tokio::test]
async fn config_get_update_round_trip_and_optimistic_lock() {
    let (_data, state, tx) = fixture();

    let empty = call(&state, &tx, "moa_config_get", json!({}))
        .await
        .unwrap();
    assert_eq!(empty, json!({ "config": null, "revision": 0 }));

    let first = call(
        &state,
        &tx,
        "moa_config_update",
        json!({ "config": valid_config(), "expectedRevision": 0 }),
    )
    .await
    .unwrap();
    assert_eq!(first["revision"], 1);
    assert_eq!(first["config"]["revision"], 1);

    let fetched = call(&state, &tx, "moa_config_get", json!({}))
        .await
        .unwrap();
    assert_eq!(fetched["revision"], 1);
    assert_eq!(fetched["config"], first["config"]);

    // Replaying the stale revision must conflict and leave the store alone.
    let stale = call(
        &state,
        &tx,
        "moa_config_update",
        json!({ "config": valid_config(), "expectedRevision": 0 }),
    )
    .await
    .unwrap_err();
    assert_eq!(error_code(&stale), "CONFLICT");

    let mut next = valid_config();
    next["defaultGroupId"] = json!("group-b");
    let second = call(
        &state,
        &tx,
        "moa_config_update",
        json!({ "config": next, "expectedRevision": 1 }),
    )
    .await
    .unwrap();
    assert_eq!(second["revision"], 2);
    assert_eq!(second["config"]["defaultGroupId"], "group-b");
    assert_eq!(second["config"]["revision"], 2);

    // Structural validation failures never bump the revision.
    let mut duplicate_route = valid_config();
    duplicate_route["modelGroups"][0]["routes"][1]["id"] = json!("primary");
    let duplicate = call(
        &state,
        &tx,
        "moa_config_update",
        json!({ "config": duplicate_route, "expectedRevision": 2 }),
    )
    .await
    .unwrap_err();
    assert_eq!(error_code(&duplicate), "VALIDATION_FAILED");

    let mut no_primary = valid_config();
    for route in no_primary["modelGroups"][0]["routes"]
        .as_array_mut()
        .unwrap()
    {
        route["enabled"] = json!(false);
    }
    let no_primary_err = call(
        &state,
        &tx,
        "moa_config_update",
        json!({ "config": no_primary, "expectedRevision": 2 }),
    )
    .await
    .unwrap_err();
    assert_eq!(error_code(&no_primary_err), "VALIDATION_FAILED");

    let mut bad_enum = valid_config();
    bad_enum["decisionModel"] = json!({ "mode": "bogus" });
    let bad_enum_err = call(
        &state,
        &tx,
        "moa_config_update",
        json!({ "config": bad_enum, "expectedRevision": 2 }),
    )
    .await
    .unwrap_err();
    assert_eq!(error_code(&bad_enum_err), "VALIDATION_FAILED");

    let stored = call(&state, &tx, "moa_config_get", json!({}))
        .await
        .unwrap();
    assert_eq!(stored["revision"], 2);
}

#[tokio::test]
async fn config_update_persists_the_legacy_migration_marker_on_first_write() {
    let (_data, state, tx) = fixture();

    // Pure reads never create or rewrite the marker.
    let before = call(&state, &tx, "moa_config_get", json!({}))
        .await
        .unwrap();
    assert_eq!(before, json!({ "config": null, "revision": 0 }));

    let migrated = json!({
        "modelGroups": [{
            "id": "legacy-strategy-reference",
            "name": "Migrated strategy profile",
            "routes": [
                { "id": "primary", "providerId": "p1", "modelId": "m1" },
                { "id": "reference", "providerId": "p1", "modelId": "m2" }
            ]
        }],
        "defaultGroupId": "legacy-strategy-reference",
        "decisionModel": { "mode": "follow-primary" },
        "revision": 0
    });
    let first = call(
        &state,
        &tx,
        "moa_config_update",
        json!({ "config": migrated, "expectedRevision": 0 }),
    )
    .await
    .unwrap();
    let marker = &first["config"]["legacyMigration"];
    assert_eq!(marker["from"], "strategyReference");
    assert_eq!(marker["groupId"], "legacy-strategy-reference");
    let migrated_at = marker["migratedAt"].as_i64().expect("migratedAt is set");
    assert!(migrated_at >= 0);
    assert_eq!(first["revision"], 1);

    let stored = call(&state, &tx, "moa_config_get", json!({}))
        .await
        .unwrap();
    assert_eq!(stored["config"]["legacyMigration"], *marker);

    // A later edit that omits the marker keeps the stored migratedAt.
    let mut edited = first["config"].clone();
    edited.as_object_mut().unwrap().remove("legacyMigration");
    edited["modelGroups"][0]["name"] = json!("Renamed");
    let second = call(
        &state,
        &tx,
        "moa_config_update",
        json!({ "config": edited, "expectedRevision": 1 }),
    )
    .await
    .unwrap();
    assert_eq!(second["revision"], 2);
    assert_eq!(second["config"]["legacyMigration"], *marker);

    // A config that never came from the legacy reference gets no marker.
    let mut plain = valid_config();
    plain["revision"] = json!(2);
    let third = call(
        &state,
        &tx,
        "moa_config_update",
        json!({ "config": plain, "expectedRevision": 2 }),
    )
    .await
    .unwrap();
    assert_eq!(third["revision"], 3);
    assert!(third["config"].get("legacyMigration").is_none());
}

#[tokio::test]
async fn experience_rpcs_route_and_map_errors() {
    let (_data, state, tx) = fixture();

    let summary = call(&state, &tx, "moa_experience_summary", json!({}))
        .await
        .unwrap();
    assert_eq!(summary["total"], 0);
    assert_eq!(summary["timing"]["normal"], 0);

    let record = json!({
        "consultationId": "c1",
        "sessionId": "s1",
        "round": 1,
        "seq": 1,
        "triggerSource": "main_requested",
        "triggerReason": "uncertainty",
        "candidateCount": 2,
        "injected": true,
        "tokensReference": 100,
        "tokensDecision": 20,
        "costUsd": 0.01,
        "latencyMs": 50
    });
    let first = call(&state, &tx, "moa_experience_record", record.clone())
        .await
        .unwrap();
    assert_eq!(first, json!({ "inserted": true }));
    let replay = call(&state, &tx, "moa_experience_record", record)
        .await
        .unwrap();
    assert_eq!(replay, json!({ "inserted": false }));

    let finalized = call(
        &state,
        &tx,
        "moa_experience_finalize",
        json!({
            "consultationId": "c1",
            "adopted": true,
            "outcome": "success",
            "timingClass": "normal"
        }),
    )
    .await
    .unwrap();
    assert_eq!(finalized, json!({ "finalized": true }));

    let summary = call(
        &state,
        &tx,
        "moa_experience_summary",
        json!({ "sessionId": "s1" }),
    )
    .await
    .unwrap();
    assert_eq!(summary["total"], 1);
    assert_eq!(summary["successRate"], 1.0);
    assert_eq!(summary["p95LatencyMs"], 50);
    assert_eq!(summary["timing"]["normal"], 1);

    let list = call(
        &state,
        &tx,
        "moa_experience_list",
        json!({ "limit": 10, "sessionId": "s1" }),
    )
    .await
    .unwrap();
    assert_eq!(list["rows"].as_array().unwrap().len(), 1);
    assert_eq!(list["rows"][0]["consultationId"], "c1");
    assert!(list["nextCursor"].is_null());

    let invalid_record = call(
        &state,
        &tx,
        "moa_experience_record",
        json!({
            "consultationId": "c2",
            "sessionId": "s1",
            "round": 1,
            "seq": 2,
            "triggerSource": "bogus"
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(error_code(&invalid_record), "VALIDATION_FAILED");

    let invalid_list = call(&state, &tx, "moa_experience_list", json!({ "limit": 500 }))
        .await
        .unwrap_err();
    assert_eq!(error_code(&invalid_list), "VALIDATION_FAILED");
}

#[tokio::test]
async fn policy_rpcs_route_and_map_errors() {
    let (_data, state, tx) = fixture();
    let key = crate::moa_policy::POLICY_KEY_CONSULT_REFERENCE_MODELS;

    let missing = call(&state, &tx, "moa_policy_get", json!({ "policyKey": key }))
        .await
        .unwrap_err();
    assert_eq!(error_code(&missing), "NOT_FOUND");

    let published = call(
        &state,
        &tx,
        "moa_policy_publish",
        json!({
            "policyKey": key,
            "content": "{\"rules\":[\"v1\"]}",
            "expectedRevision": 0,
            "source": "manual"
        }),
    )
    .await
    .unwrap();
    assert_eq!(published["revision"], 1);
    assert_eq!(published["status"], "active");
    assert_eq!(
        published["contentHash"].as_str().unwrap().len(),
        64,
        "contentHash is a SHA-256 hex digest"
    );

    let active = call(&state, &tx, "moa_policy_get", json!({ "policyKey": key }))
        .await
        .unwrap();
    assert_eq!(active["revision"], 1);
    assert_eq!(active["content"], "{\"rules\":[\"v1\"]}");
    assert_eq!(active["contentHash"], published["contentHash"]);

    let stale = call(
        &state,
        &tx,
        "moa_policy_publish",
        json!({
            "policyKey": key,
            "content": "{\"rules\":[\"v2\"]}",
            "expectedRevision": 0,
            "source": "manual"
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(error_code(&stale), "REVISION_CONFLICT");

    let second = call(
        &state,
        &tx,
        "moa_policy_publish",
        json!({
            "policyKey": key,
            "content": "{\"rules\":[\"v2\"]}",
            "expectedRevision": 1,
            "source": "manual"
        }),
    )
    .await
    .unwrap();
    assert_eq!(second["revision"], 2);

    let already_active = call(
        &state,
        &tx,
        "moa_policy_rollback",
        json!({ "policyKey": key, "targetRevision": 2 }),
    )
    .await
    .unwrap_err();
    assert_eq!(error_code(&already_active), "ALREADY_ACTIVE");

    let rolled_back = call(
        &state,
        &tx,
        "moa_policy_rollback",
        json!({ "policyKey": key, "targetRevision": 1 }),
    )
    .await
    .unwrap();
    assert_eq!(rolled_back["revision"], 1);
    assert_eq!(rolled_back["status"], "active");

    let missing_revision = call(
        &state,
        &tx,
        "moa_policy_rollback",
        json!({ "policyKey": key, "targetRevision": 99 }),
    )
    .await
    .unwrap_err();
    assert_eq!(error_code(&missing_revision), "REVISION_NOT_FOUND");

    let imported = call(
        &state,
        &tx,
        "moa_policy_import_approved",
        json!({
            "policyKey": key,
            "content": "{\"rules\":[\"v3\"]}",
            "approvedBy": "admin"
        }),
    )
    .await
    .unwrap();
    assert_eq!(imported["revision"], 3);
    assert_eq!(imported["status"], "active");

    let invalid = call(
        &state,
        &tx,
        "moa_policy_publish",
        json!({
            "policyKey": key,
            "content": "   ",
            "expectedRevision": 3,
            "source": "manual"
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(error_code(&invalid), "INVALID_CONTENT");
}

#[tokio::test]
async fn set_moa_group_rpc_routes_and_maps_errors() {
    let (_data, state, tx) = fixture();
    let session_id = {
        let st = state.lock().await;
        sessions::create_session(&st.db, None, None, None, None, None)
            .unwrap()
            .id
    };

    // No settings.moa yet: the group cannot be resolved.
    let no_groups = call(
        &state,
        &tx,
        "session.setMoaGroup",
        json!({ "sessionId": session_id, "groupId": "group-a" }),
    )
    .await
    .unwrap_err();
    assert_eq!(error_code(&no_groups), "GROUP_NOT_FOUND");

    let mut config = valid_config();
    config["defaultGroupId"] = json!("group-b");
    call(
        &state,
        &tx,
        "moa_config_update",
        json!({ "config": config, "expectedRevision": 0 }),
    )
    .await
    .unwrap();

    let unknown_session = call(
        &state,
        &tx,
        "session.setMoaGroup",
        json!({ "sessionId": "missing-session", "groupId": "group-a" }),
    )
    .await
    .unwrap_err();
    assert_eq!(error_code(&unknown_session), "SESSION_NOT_FOUND");

    let unknown_group = call(
        &state,
        &tx,
        "session.setMoaGroup",
        json!({ "sessionId": session_id, "groupId": "missing-group" }),
    )
    .await
    .unwrap_err();
    assert_eq!(error_code(&unknown_group), "GROUP_NOT_FOUND");

    let disabled_group = call(
        &state,
        &tx,
        "session.setMoaGroup",
        json!({ "sessionId": session_id, "groupId": "draft" }),
    )
    .await
    .unwrap_err();
    assert_eq!(error_code(&disabled_group), "GROUP_DISABLED");

    let selected = call(
        &state,
        &tx,
        "session.setMoaGroup",
        json!({ "sessionId": session_id, "groupId": "group-a" }),
    )
    .await
    .unwrap();
    assert_eq!(
        selected,
        json!({ "sessionId": session_id, "groupId": "group-a" })
    );

    let as_default = call(
        &state,
        &tx,
        "session.setMoaGroup",
        json!({
            "sessionId": session_id,
            "groupId": "group-a",
            "setAsGlobalDefault": true
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        as_default,
        json!({
            "sessionId": session_id,
            "groupId": "group-a",
            "defaultGroupId": "group-a"
        })
    );
    let config = call(&state, &tx, "moa_config_get", json!({}))
        .await
        .unwrap();
    assert_eq!(config["config"]["defaultGroupId"], "group-a");
    assert_eq!(
        config["revision"], 2,
        "the default write bumps the revision"
    );

    // `null` returns the session to following the global default.
    let cleared = call(
        &state,
        &tx,
        "session.setMoaGroup",
        json!({ "sessionId": session_id, "groupId": null }),
    )
    .await
    .unwrap();
    assert_eq!(cleared, json!({ "sessionId": session_id, "groupId": null }));
}

#[test]
fn partial_failure_maps_applied_override_into_error_data() {
    let error = SetMoaGroupError::PartialFailure {
        applied: MoaGroupUpdate {
            session_id: "s1".to_string(),
            group_id: Some("group-a".to_string()),
            default_group_id: Some("old-default".to_string()),
        },
        cause: "settings blob is not an object".to_string(),
    };
    let mapped = map_set_moa_group_error(error);
    assert_eq!(mapped.code, 1008);
    let data = mapped.data.expect("PARTIAL_FAILURE carries applied fields");
    assert_eq!(data["errorCode"], "PARTIAL_FAILURE");
    assert_eq!(data["sessionId"], "s1");
    assert_eq!(data["groupId"], "group-a");
    assert_eq!(data["defaultGroupId"], "old-default");
}

#[test]
fn other_set_moa_group_errors_keep_their_wire_code() {
    let mapped = map_set_moa_group_error(SetMoaGroupError::GroupDisabled {
        group_id: "draft".to_string(),
    });
    assert_eq!(error_code(&mapped), "GROUP_DISABLED");
    let mapped = map_set_moa_group_error(SetMoaGroupError::Conflict {
        detail: "gone".to_string(),
    });
    assert_eq!(error_code(&mapped), "CONFLICT");
}

#[tokio::test]
async fn moa_config_update_validates_scoring_guidance_type_and_length_and_round_trips() {
    let (_data, state, tx) = fixture();

    // A valid custom guidance survives the write and read.
    let mut with_guidance = valid_config();
    with_guidance["scoringGuidance"] = json!("  Prefer concrete steps.  ");
    let saved = call(
        &state,
        &tx,
        "moa_config_update",
        json!({ "config": with_guidance, "expectedRevision": 0 }),
    )
    .await
    .unwrap();
    assert_eq!(
        saved["config"]["scoringGuidance"],
        "  Prefer concrete steps.  "
    );

    // Empty and over-long-but-trimmed inputs are accepted (empty clears).
    let mut cleared = saved["config"].clone();
    cleared["scoringGuidance"] = json!("");
    call(
        &state,
        &tx,
        "moa_config_update",
        json!({ "config": cleared, "expectedRevision": 1 }),
    )
    .await
    .unwrap();

    // Non-string and over-long values are rejected before the write.
    let mut non_string = valid_config();
    non_string["scoringGuidance"] = json!(42);
    let err = call(
        &state,
        &tx,
        "moa_config_update",
        json!({ "config": non_string, "expectedRevision": 2 }),
    )
    .await
    .unwrap_err();
    assert_eq!(error_code(&err), "VALIDATION_FAILED");

    let mut too_long = valid_config();
    too_long["scoringGuidance"] = json!("x".repeat(4001));
    let err = call(
        &state,
        &tx,
        "moa_config_update",
        json!({ "config": too_long, "expectedRevision": 2 }),
    )
    .await
    .unwrap_err();
    assert_eq!(error_code(&err), "VALIDATION_FAILED");

    let mut limit = valid_config();
    limit["scoringGuidance"] = json!("x".repeat(4000));
    call(
        &state,
        &tx,
        "moa_config_update",
        json!({ "config": limit, "expectedRevision": 2 }),
    )
    .await
    .unwrap();
}
