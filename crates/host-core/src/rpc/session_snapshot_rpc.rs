//! `syncSessions.*` — publish, list, and import conversation snapshots.
//!
//! Every handler follows the same rule: read what the operation needs under the
//! state lock, then do the network work outside it, then take the lock again for
//! the database writes.

use std::collections::HashSet;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::Mutex;

use super::{rpc_err, AppState, JsonRpcError};
use crate::config_sync;
use crate::session_snapshot;
use crate::sessions;

pub(crate) async fn handle(
    state: Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    match method {
        "syncSessions.publish" => publish(state).await,
        "syncSessions.list" => list(state).await,
        "syncSessions.import" => import(state, params).await,
        _ => Err(rpc_err(
            1002,
            format!("unknown session sync method: {method}"),
            "INVALID_ARGUMENT",
        )),
    }
}

fn mapped(error: anyhow::Error) -> JsonRpcError {
    let message = error.to_string();
    let error_code = message
        .split_once(':')
        .map(|(code, _)| code.trim())
        .unwrap_or("INTERNAL")
        .to_string();
    let code = match error_code.as_str() {
        "SYNC_SESSIONS_UNSUPPORTED" => 1002,
        "SYNC_SESSIONS_NOT_FOUND" => 1007,
        "SYNC_SESSIONS_CAS_LOST" => 1008,
        "SYNC_SESSIONS_INVALID" => 1002,
        _ => 1000,
    };
    rpc_err(code, message, &error_code)
}

/// Publish a snapshot for every live session of this device.
async fn publish(state: Arc<Mutex<AppState>>) -> Result<Value, JsonRpcError> {
    let (access, all, data_dir) = {
        let st = state.lock().await;
        let access = config_sync::vault_access(&st).map_err(mapped)?;
        let all = sessions::list_sessions(&st.db).map_err(mapped)?;
        (access, all, st.data_dir.clone())
    };
    let outcome = session_snapshot::publish(&access, &all, &data_dir)
        .await
        .map_err(mapped)?;
    Ok(json!({
        "published": outcome.published,
        "unchanged": outcome.unchanged,
    }))
}

/// List what other devices published, marked by whether this device imported it.
async fn list(state: Arc<Mutex<AppState>>) -> Result<Value, JsonRpcError> {
    let (access, local): (config_sync::VaultAccess, HashSet<String>) = {
        let st = state.lock().await;
        let access = config_sync::vault_access(&st).map_err(mapped)?;
        let local = sessions::list_sessions(&st.db)
            .map_err(mapped)?
            .into_iter()
            .map(|summary| summary.id)
            .collect();
        (access, local)
    };
    let snapshots = session_snapshot::list(&access, &local)
        .await
        .map_err(mapped)?;
    Ok(json!({ "sessions": snapshots }))
}

/// Import one published snapshot as a new local session.
async fn import(state: Arc<Mutex<AppState>>, params: Value) -> Result<Value, JsonRpcError> {
    let session_id = params
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| rpc_err(1002, "sessionId is required", "SYNC_SESSIONS_INVALID"))?
        .to_string();
    let access = {
        let st = state.lock().await;
        config_sync::vault_access(&st).map_err(mapped)?
    };
    let snapshot = session_snapshot::fetch(&access, &session_id)
        .await
        .map_err(mapped)?;
    let created = {
        let st = state.lock().await;
        session_snapshot::apply(&st.db, &st.data_dir, &snapshot).map_err(mapped)?
    };
    Ok(json!({
        "sessionId": created,
        "sourceSessionId": session_id,
        "messageCount": snapshot.tail.len(),
    }))
}
