//! MoA RPCs (REQ-20261217-pi-moa-mode, design 6.3 / T-21).
//!
//! `moa_config_update` is the only write path into `settings.moa`: it runs a
//! single `IMMEDIATE` transaction that reads the settings blob, compares
//! `settings.moa.revision` with the caller's `expectedRevision`, and writes the
//! new config with `revision + 1`. The generic `settings.set` path strips the
//! `moa` key before validating/merging, so it can never bypass the lock.
//!
//! Experience and policy calls are thin adapters over `crate::moa_experience`
//! and `crate::moa_policy`; each keeps the structured `code()` of the
//! repository error as the wire `errorCode`.

use std::collections::HashSet;

use rusqlite::{Transaction, TransactionBehavior};
use serde_json::{json, Value};

use super::{rpc_err, JsonRpcError};
use crate::db::Database;
use crate::moa_experience;
use crate::moa_policy;
use crate::sessions::{self, SetMoaGroupError, SetMoaGroupInput};

/// The settings document key; `settings.moa` lives inside its JSON blob.
const APP_SETTINGS_KEY: &str = "app";

const THINKING_LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/// Strip the `moa` key from a generic `settings.set` payload.
///
/// The key is silently dropped (never a validation error); `settings.moa` is
/// only writable through `moa_config_update`.
pub(super) fn strip_moa_setting_key(params: &mut Value) {
    if let Some(object) = params.as_object_mut() {
        object.remove("moa");
    }
}

/// Build a structured MoA error. The wire `errorCode` is the stable contract;
/// the JSON-RPC number follows the repository's existing convention.
fn moa_error(code: &str, message: impl Into<String>) -> JsonRpcError {
    let rpc_code = match code {
        "VALIDATION_FAILED" | "INVALID_CONTENT" | "GROUP_DISABLED" => 1002,
        "NOT_FOUND" | "REVISION_NOT_FOUND" | "SESSION_NOT_FOUND" | "GROUP_NOT_FOUND" => 1007,
        "CONFLICT" | "REVISION_CONFLICT" | "ALREADY_ACTIVE" | "HASH_MISMATCH"
        | "PARTIAL_FAILURE" => 1008,
        _ => 1000,
    };
    rpc_err(rpc_code, message, code)
}

fn validation_failed(message: impl Into<String>) -> JsonRpcError {
    moa_error("VALIDATION_FAILED", message)
}

fn db_error(error: impl ToString) -> JsonRpcError {
    moa_error("DB_ERROR", error.to_string())
}

fn parse_params<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, JsonRpcError> {
    serde_json::from_value(params).map_err(|error| validation_failed(error.to_string()))
}

fn to_value(value: impl serde::Serialize) -> Result<Value, JsonRpcError> {
    serde_json::to_value(value).map_err(|error| moa_error("DB_ERROR", error.to_string()))
}

/// Dispatch one MoA method against the database. `method` is either a
/// `moa_*` RPC name or `session.setMoaGroup`.
pub(super) fn handle(db: &Database, method: &str, params: Value) -> Result<Value, JsonRpcError> {
    match method {
        "moa_config_get" => config_get(db),
        "moa_config_update" => config_update(db, params),
        "moa_experience_record" => experience_record(db, params),
        "moa_experience_finalize" => experience_finalize(db, params),
        "moa_experience_summary" => experience_summary(db, params),
        "moa_experience_list" => experience_list(db, params),
        "moa_policy_get" => policy_get(db, params),
        "moa_policy_publish" => policy_publish(db, params),
        "moa_policy_rollback" => policy_rollback(db, params),
        "moa_policy_import_approved" => policy_import_approved(db, params),
        "session.setMoaGroup" => set_session_moa_group(db, params),
        _ => Err(rpc_err(
            -32601,
            format!("method not found: {method}"),
            "NOT_FOUND",
        )),
    }
}

// ---------------------------------------------------------------------------
// settings.moa config
// ---------------------------------------------------------------------------

fn stored_revision(moa: &Value) -> i64 {
    moa.get("revision")
        .and_then(Value::as_i64)
        .filter(|revision| *revision >= 0)
        .unwrap_or(0)
}

/// `moa_config_get`: `{ config | null, revision }`.
fn config_get(db: &Database) -> Result<Value, JsonRpcError> {
    let stored = db.get_setting(APP_SETTINGS_KEY).map_err(db_error)?;
    let moa = stored
        .as_ref()
        .and_then(|settings| settings.get("moa"))
        .filter(|moa| !moa.is_null());
    match moa {
        Some(moa) => Ok(json!({
            "config": moa,
            "revision": stored_revision(moa),
        })),
        None => Ok(json!({ "config": null, "revision": 0 })),
    }
}

/// `moa_config_update`: the only write path into `settings.moa`.
fn config_update(db: &Database, params: Value) -> Result<Value, JsonRpcError> {
    let Some(object) = params.as_object() else {
        return Err(validation_failed("params must be an object"));
    };
    let expected_revision = object
        .get("expectedRevision")
        .and_then(Value::as_i64)
        .filter(|revision| *revision >= 0)
        .ok_or_else(|| validation_failed("expectedRevision must be an integer >= 0"))?;
    let mut config = object
        .get("config")
        .filter(|config| !config.is_null())
        .cloned()
        .ok_or_else(|| validation_failed("config is required"))?;
    validate_moa_config(&config).map_err(validation_failed)?;

    let tx = Transaction::new_unchecked(db.conn(), TransactionBehavior::Immediate)
        .map_err(|error| moa_error("PERSIST_FAILED", error.to_string()))?;
    let stored = db
        .get_setting(APP_SETTINGS_KEY)
        .map_err(|error| moa_error("PERSIST_FAILED", error.to_string()))?;
    let mut document = stored.unwrap_or_else(|| json!({}));
    if !document.is_object() {
        return Err(moa_error(
            "PERSIST_FAILED",
            "settings document is not an object",
        ));
    }
    let current_revision = document.get("moa").map(stored_revision).unwrap_or_default();
    if current_revision != expected_revision {
        return Err(moa_error(
            "CONFLICT",
            format!("revision conflict: expected {expected_revision}, stored {current_revision}"),
        ));
    }
    let next_revision = current_revision.saturating_add(1);
    if let Some(config_object) = config.as_object_mut() {
        config_object.insert("revision".to_string(), json!(next_revision));
    }
    if let Some(settings) = document.as_object_mut() {
        settings.insert("moa".to_string(), config.clone());
    }
    db.set_setting(APP_SETTINGS_KEY, &document)
        .map_err(|error| moa_error("PERSIST_FAILED", error.to_string()))?;
    tx.commit()
        .map_err(|error| moa_error("PERSIST_FAILED", error.to_string()))?;
    Ok(json!({ "config": config, "revision": next_revision }))
}

fn non_empty_string(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

fn optional_bool(object: &serde_json::Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(()),
        Some(value) if value.is_boolean() => Ok(()),
        Some(_) => Err(format!("{key} must be a boolean")),
    }
}

fn validate_thinking_level(value: &Value, field: &str) -> Result<(), String> {
    match value.as_str() {
        Some(level) if THINKING_LEVELS.contains(&level) => Ok(()),
        _ => Err(format!(
            "{field} must be one of: {}",
            THINKING_LEVELS.join(", ")
        )),
    }
}

fn validate_route(route: &Value, group_id: &str, index: usize) -> Result<String, String> {
    let object = route
        .as_object()
        .ok_or_else(|| format!("modelGroups[{group_id}].routes[{index}] must be an object"))?;
    let route_id = non_empty_string(object.get("id"))
        .ok_or_else(|| format!("route id must be a non-empty string in group {group_id}"))?
        .to_string();
    if non_empty_string(object.get("providerId")).is_none() {
        return Err(format!(
            "route {route_id} in group {group_id} needs a non-empty providerId"
        ));
    }
    if non_empty_string(object.get("modelId")).is_none() {
        return Err(format!(
            "route {route_id} in group {group_id} needs a non-empty modelId"
        ));
    }
    if let Some(level) = object.get("thinkingLevel").filter(|level| !level.is_null()) {
        validate_thinking_level(level, &format!("route {route_id}.thinkingLevel"))
            .map_err(|message| format!("{message} (group {group_id})"))?;
    }
    optional_bool(object, "enabled")?;
    Ok(route_id)
}

fn validate_group(group: &Value, index: usize) -> Result<(), String> {
    let object = group
        .as_object()
        .ok_or_else(|| format!("modelGroups[{index}] must be an object"))?;
    let group_id = non_empty_string(object.get("id"))
        .ok_or_else(|| format!("modelGroups[{index}].id must be a non-empty string"))?;
    if object
        .get("name")
        .and_then(Value::as_str)
        .is_none_or(|name| name.trim().is_empty())
    {
        return Err(format!("model group {group_id} needs a non-empty name"));
    }
    optional_bool(object, "enabled")?;
    if let Some(description) = object.get("description").filter(|value| !value.is_null()) {
        if !description.is_string() {
            return Err(format!(
                "model group {group_id} description must be a string"
            ));
        }
    }
    let routes = object
        .get("routes")
        .and_then(Value::as_array)
        .ok_or_else(|| format!("model group {group_id} routes must be an array"))?;
    if routes.is_empty() {
        return Err(format!("model group {group_id} has no routes"));
    }
    let mut route_ids = HashSet::new();
    for (route_index, route) in routes.iter().enumerate() {
        let route_id = validate_route(route, group_id, route_index)?;
        if !route_ids.insert(route_id.clone()) {
            return Err(format!(
                "duplicate route id {route_id} in model group {group_id}"
            ));
        }
    }
    let has_enabled_route = routes.iter().any(|route| {
        route
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(true)
    });
    if !has_enabled_route {
        return Err(format!(
            "model group {group_id} has no enabled route (no primary model)"
        ));
    }
    Ok(())
}

fn validate_threshold(object: &serde_json::Map<String, Value>, key: &str) -> Result<(), String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(()),
        Some(value) => match value.as_f64() {
            Some(number) if number.is_finite() && (0.0..=1.0).contains(&number) => Ok(()),
            _ => Err(format!("{key} must be a number between 0 and 1")),
        },
    }
}

fn validate_positive_integer(
    object: &serde_json::Map<String, Value>,
    key: &str,
    field: &str,
) -> Result<(), String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(()),
        Some(value) => match value.as_i64() {
            Some(number) if number >= 1 => Ok(()),
            _ => Err(format!("{field} must be a positive integer")),
        },
    }
}

fn validate_moa_config(config: &Value) -> Result<(), String> {
    let object = config
        .as_object()
        .ok_or_else(|| "config must be an object".to_string())?;
    if let Some(revision) = object.get("revision").filter(|value| !value.is_null()) {
        if revision.as_i64().is_none_or(|revision| revision < 0) {
            return Err("revision must be an integer >= 0".to_string());
        }
    }
    let groups = object
        .get("modelGroups")
        .and_then(Value::as_array)
        .ok_or_else(|| "modelGroups must be an array".to_string())?;
    let mut group_ids = HashSet::new();
    for (index, group) in groups.iter().enumerate() {
        validate_group(group, index)?;
        let group_id = group
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        if !group_ids.insert(group_id.clone()) {
            return Err(format!("duplicate model group id {group_id}"));
        }
    }
    if let Some(default_group_id) = object
        .get("defaultGroupId")
        .filter(|value| !value.is_null())
    {
        if non_empty_string(Some(default_group_id)).is_none() {
            return Err("defaultGroupId must be a non-empty string or null".to_string());
        }
    }
    if let Some(decision) = object.get("decisionModel").filter(|value| !value.is_null()) {
        let decision = decision
            .as_object()
            .ok_or_else(|| "decisionModel must be an object".to_string())?;
        match decision.get("mode").and_then(Value::as_str) {
            Some("follow-primary") => {}
            Some("explicit") => {
                if non_empty_string(decision.get("providerId")).is_none() {
                    return Err(
                        "decisionModel.providerId is required for mode explicit".to_string()
                    );
                }
                if non_empty_string(decision.get("modelId")).is_none() {
                    return Err("decisionModel.modelId is required for mode explicit".to_string());
                }
            }
            _ => {
                return Err("decisionModel.mode must be follow-primary or explicit".to_string());
            }
        }
        if let Some(level) = decision
            .get("thinkingLevel")
            .filter(|level| !level.is_null())
        {
            validate_thinking_level(level, "decisionModel.thinkingLevel")?;
        }
    }
    if let Some(thresholds) = object.get("thresholds").filter(|value| !value.is_null()) {
        let thresholds = thresholds
            .as_object()
            .ok_or_else(|| "thresholds must be an object".to_string())?;
        validate_threshold(thresholds, "executionScoreThreshold")?;
        validate_threshold(thresholds, "proposalScoreThreshold")?;
        optional_bool(thresholds, "persistReferenceProposals")?;
    }
    if let Some(verifier) = object.get("verifier").filter(|value| !value.is_null()) {
        let verifier = verifier
            .as_object()
            .ok_or_else(|| "verifier must be an object".to_string())?;
        validate_positive_integer(verifier, "interval", "verifier.interval")?;
    }
    if let Some(limits) = object
        .get("referenceLimits")
        .filter(|value| !value.is_null())
    {
        let limits = limits
            .as_object()
            .ok_or_else(|| "referenceLimits must be an object".to_string())?;
        for key in [
            "totalTimeoutMs",
            "firstOutputTimeoutMs",
            "idleTimeoutMs",
            "maxTokens",
            "transientMaxAttempts",
        ] {
            validate_positive_integer(limits, key, &format!("referenceLimits.{key}"))?;
        }
    }
    if let Some(migration) = object
        .get("legacyMigration")
        .filter(|value| !value.is_null())
    {
        let migration = migration
            .as_object()
            .ok_or_else(|| "legacyMigration must be an object".to_string())?;
        if migration.get("from").and_then(Value::as_str) != Some("strategyReference") {
            return Err("legacyMigration.from must be strategyReference".to_string());
        }
        if migration
            .get("migratedAt")
            .and_then(Value::as_i64)
            .is_none_or(|value| value < 0)
        {
            return Err("legacyMigration.migratedAt must be an integer >= 0".to_string());
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Experience
// ---------------------------------------------------------------------------

fn experience_record(db: &Database, params: Value) -> Result<Value, JsonRpcError> {
    let input = parse_params(params)?;
    let result = moa_experience::record(db, input)
        .map_err(|error| moa_error(error.code(), error.to_string()))?;
    to_value(result)
}

fn experience_finalize(db: &Database, params: Value) -> Result<Value, JsonRpcError> {
    let input = parse_params(params)?;
    let result = moa_experience::finalize(db, input)
        .map_err(|error| moa_error(error.code(), error.to_string()))?;
    to_value(result)
}

fn experience_summary(db: &Database, params: Value) -> Result<Value, JsonRpcError> {
    let query = parse_params(params)?;
    let result = moa_experience::summary(db, query)
        .map_err(|error| moa_error(error.code(), error.to_string()))?;
    to_value(result)
}

fn experience_list(db: &Database, params: Value) -> Result<Value, JsonRpcError> {
    let query = parse_params(params)?;
    let result = moa_experience::list(db, query)
        .map_err(|error| moa_error(error.code(), error.to_string()))?;
    to_value(result)
}

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

fn required_string(params: &Value, field: &str) -> Result<String, JsonRpcError> {
    params
        .get(field)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| validation_failed(format!("{field} is required")))
}

fn required_i64(params: &Value, field: &str) -> Result<i64, JsonRpcError> {
    params
        .get(field)
        .and_then(Value::as_i64)
        .ok_or_else(|| validation_failed(format!("{field} must be an integer")))
}

fn policy_get(db: &Database, params: Value) -> Result<Value, JsonRpcError> {
    let policy_key = required_string(&params, "policyKey")?;
    let active = moa_policy::get_active(db, &policy_key)
        .map_err(|error| moa_error(error.code(), error.to_string()))?
        .ok_or_else(|| moa_error("NOT_FOUND", "no active policy revision"))?;
    Ok(json!({
        "revision": active.revision,
        "contentHash": active.content_hash,
        "content": active.content,
        "publishedAt": active.published_at,
    }))
}

fn policy_publish(db: &Database, params: Value) -> Result<Value, JsonRpcError> {
    let policy_key = required_string(&params, "policyKey")?;
    let content = required_string(&params, "content")?;
    let expected_revision = required_i64(&params, "expectedRevision")?;
    let source = required_string(&params, "source")?;
    let outcome = moa_policy::publish(db, &policy_key, &content, expected_revision, &source)
        .map_err(|error| moa_error(error.code(), error.to_string()))?;
    Ok(json!({
        "revision": outcome.revision.revision,
        "contentHash": outcome.revision.content_hash,
        "status": outcome.revision.status,
    }))
}

fn policy_rollback(db: &Database, params: Value) -> Result<Value, JsonRpcError> {
    let policy_key = required_string(&params, "policyKey")?;
    let target_revision = required_i64(&params, "targetRevision")?;
    let switched = moa_policy::rollback(db, &policy_key, target_revision)
        .map_err(|error| moa_error(error.code(), error.to_string()))?;
    Ok(json!({
        "revision": switched.revision,
        "contentHash": switched.content_hash,
        "status": switched.status,
    }))
}

fn policy_import_approved(db: &Database, params: Value) -> Result<Value, JsonRpcError> {
    let policy_key = required_string(&params, "policyKey")?;
    let content = required_string(&params, "content")?;
    let approved_by = required_string(&params, "approvedBy")?;
    let expected_revision = match params.get("expectedRevision").and_then(Value::as_i64) {
        Some(revision) => revision,
        None => moa_policy::get_active(db, &policy_key)
            .map_err(|error| moa_error(error.code(), error.to_string()))?
            .map(|active| active.revision)
            .unwrap_or(0),
    };
    let outcome =
        moa_policy::import_approved(db, &policy_key, &content, expected_revision, &approved_by)
            .map_err(|error| moa_error(error.code(), error.to_string()))?;
    Ok(json!({
        "revision": outcome.revision.revision,
        "contentHash": outcome.revision.content_hash,
        "status": outcome.revision.status,
    }))
}

// ---------------------------------------------------------------------------
// session.setMoaGroup
// ---------------------------------------------------------------------------

fn set_session_moa_group(db: &Database, params: Value) -> Result<Value, JsonRpcError> {
    let input: SetMoaGroupInput = parse_params(params)?;
    match sessions::set_moa_group(db, input) {
        Ok(update) => to_value(update),
        Err(error) => Err(map_set_moa_group_error(error)),
    }
}

/// Map a `session.setMoaGroup` failure to its wire error. `PARTIAL_FAILURE`
/// carries the applied session override in `data` (with `errorCode`), because
/// the caller must retry only the global-default half.
pub(super) fn map_set_moa_group_error(error: SetMoaGroupError) -> JsonRpcError {
    match error {
        SetMoaGroupError::PartialFailure { .. } => {
            let mut data = error
                .applied()
                .and_then(|applied| serde_json::to_value(applied).ok())
                .unwrap_or_else(|| json!({}));
            if let Some(object) = data.as_object_mut() {
                object.insert("errorCode".to_string(), json!("PARTIAL_FAILURE"));
            }
            JsonRpcError {
                code: 1008,
                message: error.to_string(),
                data: Some(data),
            }
        }
        other => moa_error(other.code(), other.to_string()),
    }
}
