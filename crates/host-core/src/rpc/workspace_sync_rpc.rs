//! `syncWorkspace.*` — the read-only listing surface for workspace file sync.
//!
//! The handler owns wire shapes and validation only. It deliberately does the
//! filesystem walk **outside** the `AppState` mutex: a scan of a large project
//! must not block turns, IPC, or any other host work, so everything the walk
//! needs is copied out first and the plan is computed from owned data.

use std::path::Path;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::Mutex;

use super::{rpc_err, AppState, JsonRpcError};
use crate::workspace_sync::{self, ScanLimits};

pub(crate) async fn handle(
    state: Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    match method {
        "syncWorkspace.roots.get" => roots_get(state, params).await,
        "syncWorkspace.roots.set" => roots_set(state, params).await,
        "syncWorkspace.changes" => changes(state, params).await,
        _ => Err(rpc_err(
            1002,
            format!("unknown workspace sync method: {method}"),
            "INVALID_ARGUMENT",
        )),
    }
}

fn project_id_param(params: &Value) -> Result<i64, JsonRpcError> {
    params
        .get("projectId")
        .and_then(Value::as_i64)
        .filter(|id| *id > 0)
        .ok_or_else(|| rpc_err(1002, "projectId is required", "INVALID_ARGUMENT"))
}

fn scope_param(params: &Value) -> &str {
    params.get("scope").and_then(Value::as_str).unwrap_or("")
}

fn enabled_param(params: &Value) -> bool {
    params
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

fn mapped(error: anyhow::Error) -> JsonRpcError {
    let message = error.to_string();
    let error_code = message
        .split_once(':')
        .map(|(code, _)| code.trim())
        .unwrap_or("INTERNAL")
        .to_string();
    let code = match error_code.as_str() {
        "SYNC_WORKSPACE_INVALID_SCOPE" | "SYNC_WORKSPACE_LIMIT_EXCEEDED" => 1002,
        "SYNC_WORKSPACE_NOT_FOUND" => 1007,
        _ => 1000,
    };
    rpc_err(code, message, &error_code)
}

/// `syncWorkspace.roots.get`: every registered root of one project, enabled or
/// not, so the settings view can render a checkbox for each.
async fn roots_get(state: Arc<Mutex<AppState>>, params: Value) -> Result<Value, JsonRpcError> {
    let project_id = project_id_param(&params)?;
    let st = state.lock().await;
    let roots = workspace_sync::all_roots(&st.db, project_id).map_err(mapped)?;
    Ok(json!({ "projectId": project_id, "roots": roots }))
}

/// `syncWorkspace.roots.set`: opt one directory in or out.
async fn roots_set(state: Arc<Mutex<AppState>>, params: Value) -> Result<Value, JsonRpcError> {
    let project_id = project_id_param(&params)?;
    let scope = scope_param(&params);
    let enabled = enabled_param(&params);
    let st = state.lock().await;
    let root = workspace_sync::set_root(&st.db, project_id, scope, enabled).map_err(mapped)?;
    Ok(json!({ "root": root }))
}

/// `syncWorkspace.changes`: what a push or a pull would change, per enabled
/// root. Read-only — nothing in this path writes a user file.
///
/// The remote manifest is empty in this stage: no vault transport exists yet, so
/// every classification is derived from the local filesystem and the ledger. The
/// planning rules that consume a remote manifest are implemented and tested
/// against synthetic manifests, so wiring the transport later changes no rule.
async fn changes(state: Arc<Mutex<AppState>>, params: Value) -> Result<Value, JsonRpcError> {
    let project_id = project_id_param(&params)?;
    let limits = ScanLimits::default();
    let (project_path, roots, baselines) = {
        let st = state.lock().await;
        let project = st
            .db
            .get_project(project_id)
            .map_err(mapped)?
            .ok_or_else(|| rpc_err(1007, "project not found", "SYNC_WORKSPACE_NOT_FOUND"))?;
        let roots = workspace_sync::enabled_roots(&st.db, project_id).map_err(mapped)?;
        let mut baselines = Vec::with_capacity(roots.len());
        for root in &roots {
            baselines.push(workspace_sync::baseline(&st.db, &root.id).map_err(mapped)?);
        }
        (project.path, roots, baselines)
    };

    let project_root = Path::new(&project_path);
    let mut roots_json = Vec::with_capacity(roots.len());
    for (root, baseline) in roots.iter().zip(baselines.iter()) {
        let scan = match workspace_sync::scan_root(project_root, &root.rel_scope, &limits) {
            Ok(scan) => scan,
            Err(error) => {
                // One unreadable or missing scope must not hide the others.
                roots_json.push(json!({
                    "root": root,
                    "projectPath": project_path,
                    "error": error.to_string(),
                }));
                continue;
            }
        };
        let report = workspace_sync::plan(&scan.files, baseline, &[]);
        let blocked = report.is_blocked();
        roots_json.push(json!({
            "root": root,
            "projectPath": project_path,
            "report": report,
            "blocked": blocked,
            "skipped": scan.skipped,
            "unreadableDirs": scan.unreadable_dirs,
        }));
    }

    Ok(json!({
        "projectId": project_id,
        "projectPath": project_path,
        "roots": roots_json,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn project_id_is_required_and_positive() {
        assert!(project_id_param(&json!({})).is_err());
        assert!(project_id_param(&json!({ "projectId": 0 })).is_err());
        assert!(project_id_param(&json!({ "projectId": "7" })).is_err());
        assert_eq!(project_id_param(&json!({ "projectId": 7 })).unwrap(), 7);
    }

    #[test]
    fn scope_and_enabled_default_to_root_and_on() {
        assert_eq!(scope_param(&json!({})), "");
        assert_eq!(scope_param(&json!({ "scope": "docs" })), "docs");
        assert!(enabled_param(&json!({})));
        assert!(!enabled_param(&json!({ "enabled": false })));
    }
}
