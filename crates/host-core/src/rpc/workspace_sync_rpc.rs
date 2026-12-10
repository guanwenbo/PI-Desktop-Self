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
use crate::workspace_sync::{self, Direction, Resolution, RunRequest, ScanLimits};

pub(crate) async fn handle(
    state: Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    match method {
        "syncWorkspace.roots.get" => roots_get(state, params).await,
        "syncWorkspace.roots.set" => roots_set(state, params).await,
        "syncWorkspace.changes" => changes(state, params).await,
        "syncWorkspace.run" => run_sync(state, params).await,
        "syncWorkspace.remoteList" => remote_list(state, params).await,
        "syncWorkspace.adopt" => adopt(state, params).await,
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
    let (project_path, roots, baselines, access) = {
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
        // Without an unlocked vault the listing still shows the local half: a
        // locked vault must not hide what this machine changed.
        let access = crate::config_sync::vault_access(&st).ok();
        (project.path, roots, baselines, access)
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
        let remote = match access.as_ref() {
            Some(access) => {
                let store = workspace_sync::Store::Vault(access);
                match store
                    .load_manifest(&access.key, &access.vault_id, &root.remote_id)
                    .await
                {
                    Ok(Some((manifest, _))) => manifest
                        .files
                        .iter()
                        .map(|(rel_path, entry)| workspace_sync::RemoteFile {
                            rel_path: rel_path.clone(),
                            size: entry.size,
                            etag: entry.object.clone(),
                        })
                        .collect(),
                    Ok(None) => Vec::new(),
                    Err(error) => {
                        // A failed read is reported against this root only, so
                        // one broken scope cannot hide the rest of the project.
                        roots_json.push(json!({
                            "root": root,
                            "projectPath": project_path,
                            "error": error.to_string(),
                        }));
                        continue;
                    }
                }
            }
            None => Vec::new(),
        };
        let report = workspace_sync::plan(&scan.files, baseline, &remote);
        let blocked = report.is_blocked();
        roots_json.push(json!({
            "root": root,
            "projectPath": project_path,
            "report": report,
            "blocked": blocked,
            "skipped": scan.skipped,
            "unreadableDirs": scan.unreadable_dirs,
            "offline": access.is_none(),
        }));
    }

    Ok(json!({
        "projectId": project_id,
        "projectPath": project_path,
        "roots": roots_json,
    }))
}

/// `syncWorkspace.run`: push local edits or pull remote ones, applying every
/// conflict decision the caller supplied. The vault, the filesystem, and the
/// ledger are touched in that order, and only the ledger writes happen under the
/// host state lock.
async fn run_sync(state: Arc<Mutex<AppState>>, params: Value) -> Result<Value, JsonRpcError> {
    let project_id = project_id_param(&params)?;
    let scope = scope_param(&params).to_string();
    let direction = match params.get("direction").and_then(Value::as_str) {
        Some("push") => Direction::Push,
        Some("pull") => Direction::Pull,
        _ => {
            return Err(rpc_err(
                1002,
                "direction must be push or pull",
                "INVALID_ARGUMENT",
            ))
        }
    };
    let resolutions: Vec<Resolution> = match params.get("resolutions") {
        Some(value) => serde_json::from_value(value.clone()).map_err(|_| {
            rpc_err(
                1002,
                "resolutions must be a list of { relPath, action }",
                "INVALID_ARGUMENT",
            )
        })?,
        None => Vec::new(),
    };

    let (project_path, root, baseline, access, data_dir) = {
        let st = state.lock().await;
        let project = st
            .db
            .get_project(project_id)
            .map_err(mapped)?
            .ok_or_else(|| rpc_err(1007, "project not found", "SYNC_WORKSPACE_NOT_FOUND"))?;
        let roots = workspace_sync::all_roots(&st.db, project_id).map_err(mapped)?;
        let root = roots
            .into_iter()
            .find(|root| root.rel_scope == scope && root.enabled)
            .ok_or_else(|| {
                rpc_err(
                    1007,
                    "this directory is not enabled for sync",
                    "SYNC_WORKSPACE_NOT_FOUND",
                )
            })?;
        let baseline = workspace_sync::baseline(&st.db, &root.id).map_err(mapped)?;
        let access = crate::config_sync::vault_access(&st).map_err(mapped)?;
        (project.path, root, baseline, access, st.data_dir.clone())
    };

    // The walk and every network round-trip happen outside the state lock.
    let limits = ScanLimits::default();
    let project_root = Path::new(&project_path);
    let scan = workspace_sync::scan_root(project_root, &root.rel_scope, &limits).map_err(mapped)?;
    let store = workspace_sync::Store::Vault(&access);
    let quarantine = workspace_sync::quarantine_root(&data_dir);
    let outcome = workspace_sync::run(RunRequest {
        store: &store,
        key: &access.key,
        vault_id: &access.vault_id,
        device_id: &access.device_id,
        project_root,
        quarantine_root: &quarantine,
        root: &root,
        direction,
        resolutions: &resolutions,
        scan: &scan,
        baseline: &baseline,
        limits: &limits,
    })
    .await
    .map_err(mapped)?;

    {
        let st = state.lock().await;
        workspace_sync::apply_updates(&st.db, &root.id, &outcome.updates).map_err(mapped)?;
    }
    // Publish the vault's index entry so another device can find this project by
    // name. The manifest already carries the files, so a failure here costs the
    // listing, not the data — say so instead of failing a completed sync.
    if direction == Direction::Push {
        let display_name = {
            let st = state.lock().await;
            st.db
                .get_project(project_id)
                .map_err(mapped)?
                .map(|project| project.name)
                .unwrap_or_default()
        };
        if let Ok(Some((manifest, _))) = store
            .load_manifest(&access.key, &access.vault_id, &root.remote_id)
            .await
        {
            let entry = workspace_sync::IndexEntry {
                remote_id: root.remote_id.clone(),
                logical_id: crate::workspace_identity::logical_project_id(&display_name),
                display_name,
                scope: root.rel_scope.clone(),
                files: manifest.files.len() as i64,
                bytes: manifest.files.values().map(|file| file.size).sum(),
                updated_at: manifest.updated_at.clone(),
                device_id: access.device_id.clone(),
            };
            if let Err(error) =
                workspace_sync::publish_index_entry(&store, &access.key, &access.vault_id, entry)
                    .await
            {
                tracing::warn!(%error, "workspace index entry was not published");
            }
        }
    }
    serde_json::to_value(&outcome).map_err(|error| mapped(error.into()))
}

/// `syncWorkspace.remoteList`: what the vault holds, and which of those roots
/// this device already maps. This is the whole reason a project can be restored
/// on a machine that never had it: the index carries the name and the counts,
/// the manifest carries the files.
async fn remote_list(state: Arc<Mutex<AppState>>, _params: Value) -> Result<Value, JsonRpcError> {
    let (access, adopted) = {
        let st = state.lock().await;
        let access = crate::config_sync::vault_access(&st).map_err(mapped)?;
        let adopted = workspace_sync::adopted_remote_ids(&st.db).map_err(mapped)?;
        (access, adopted)
    };
    let store = workspace_sync::Store::Vault(&access);
    let index = store
        .load_index(&access.key, &access.vault_id)
        .await
        .map_err(mapped)?;
    let roots: Vec<Value> = index
        .map(|(index, _)| index.roots)
        .unwrap_or_default()
        .into_iter()
        .map(|entry| {
            let project_id = adopted.get(&entry.remote_id).copied();
            json!({ "root": entry, "projectId": project_id })
        })
        .collect();
    Ok(json!({ "roots": roots }))
}

/// `syncWorkspace.adopt { path, remoteId, scope }`: bind a local folder to a
/// root another device published, registering the project if that folder is new.
async fn adopt(state: Arc<Mutex<AppState>>, params: Value) -> Result<Value, JsonRpcError> {
    let path = params
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .ok_or_else(|| rpc_err(1002, "a local folder is required", "INVALID_ARGUMENT"))?;
    let remote_id = params
        .get("remoteId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| rpc_err(1002, "remoteId is required", "INVALID_ARGUMENT"))?
        .to_string();
    let scope = scope_param(&params).to_string();
    let st = state.lock().await;
    let project_id = st.db.ensure_project(path, false).map_err(mapped)?;
    let root =
        workspace_sync::adopt_root(&st.db, project_id, &scope, &remote_id, true).map_err(mapped)?;
    Ok(json!({ "projectId": project_id, "root": root }))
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
