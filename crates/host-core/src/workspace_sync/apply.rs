//! Push, pull, and conflict resolution for one root.
//!
//! Direction only decides what happens to *unconflicting* changes: a push
//! publishes local edits, a pull writes remote edits to disk. A conflict always
//! needs an explicit decision, and that decision's own effects run in either
//! direction — `useLocal` makes the remote match the file, `useRemote` makes the
//! file match the remote, `keepBoth` keeps the remote at its path and publishes
//! the local content as a conflict copy.
//!
//! Publication is one compare-and-swap on the root's manifest, so a lost race is
//! a refusal (`SYNC_WORKSPACE_CAS_LOST`) rather than a silent overwrite.
//!
//! Nothing here touches the database: the outcome carries `LedgerUpdate`s the
//! caller applies under the host state lock, which keeps network and disk I/O
//! out of that lock. Removals never destroy a file — a path the remote deleted
//! is moved into a quarantine directory under the data root and reported.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use anyhow::{bail, Context, Result};

use super::plan::{plan, ChangeKind, PlanReport, DIRECTION_CONFLICT};
use super::remote::{ManifestEntry, Store, WorkspaceManifest};
use super::scan::ScanOutput;
use super::{BaselineFile, RemoteFile, ScanLimits, SyncRoot};
use crate::config_sync::VaultKey;
use crate::db::{ms_to_ts, now_ms};

/// Which side the user asked to move.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Direction {
    Push,
    Pull,
}

/// What the user decided about one conflicting path.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ResolutionAction {
    UseLocal,
    UseRemote,
    KeepBoth,
}

/// One decision from the change listing's conflict resolver.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Resolution {
    pub rel_path: String,
    pub action: ResolutionAction,
}

/// A ledger row change the caller applies under the state lock.
#[derive(Debug, Clone)]
pub(crate) enum LedgerUpdate {
    Upsert {
        rel_path: String,
        size: i64,
        mtime_ms: i64,
        sha256: String,
        remote_digest: String,
    },
    Remove {
        rel_path: String,
    },
}

/// Everything one run did, in a shape the renderer can show.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RunOutcome {
    pub direction: Direction,
    pub revision: u64,
    pub pushed: Vec<String>,
    pub pulled: Vec<String>,
    pub removed_remote: Vec<String>,
    pub removed_local: Vec<String>,
    /// Conflict copies published for a `keepBoth` decision.
    pub conflict_copies: Vec<String>,
    /// Where removed files were parked, so nothing is destroyed silently.
    pub quarantine_dir: String,
    #[serde(skip)]
    pub updates: Vec<LedgerUpdate>,
}

/// Everything one run depends on.
pub(crate) struct RunRequest<'a> {
    pub store: &'a Store<'a>,
    pub key: &'a VaultKey,
    pub vault_id: &'a str,
    pub device_id: &'a str,
    pub project_root: &'a Path,
    pub quarantine_root: &'a Path,
    pub root: &'a SyncRoot,
    pub direction: Direction,
    pub resolutions: &'a [Resolution],
    pub scan: &'a ScanOutput,
    pub baseline: &'a [BaselineFile],
    pub limits: &'a ScanLimits,
}

pub(crate) async fn run(request: RunRequest<'_>) -> Result<RunOutcome> {
    let root = request.root;
    let store = request.store;
    let key = request.key;
    let vault_id = request.vault_id;
    let project_root = request.project_root;
    let quarantine_root = request.quarantine_root;

    let (mut manifest, etag) = match store.load_manifest(key, vault_id, &root.remote_id).await? {
        Some((manifest, etag)) => (manifest, etag),
        None => (WorkspaceManifest::new(request.device_id), None),
    };
    let remote: Vec<RemoteFile> = manifest
        .files
        .iter()
        .map(|(rel_path, entry)| RemoteFile {
            rel_path: rel_path.clone(),
            size: entry.size,
            etag: entry.object.clone(),
        })
        .collect();
    let report = plan(&request.scan.files, request.baseline, &remote);
    let decisions = decisions_for(&report, request.resolutions)?;

    let mut files = manifest.files.clone();
    let mut outcome = OutcomeBuilder::default();
    let quarantine_base = quarantine_root.join(&root.id);
    let context = SideContext {
        store,
        key,
        vault_id,
        root_id: &root.remote_id,
        project_root,
        limits: request.limits,
    };

    for change in &report.changes {
        let path = change.rel_path.as_str();
        match change.kind {
            ChangeKind::LocalAdded | ChangeKind::LocalModified => {
                if request.direction == Direction::Push {
                    let entry = context.upload(path).await?;
                    outcome.ledger_upsert(path, &entry, project_root);
                    files.insert(path.to_string(), entry);
                    outcome.pushed.push(path.to_string());
                }
            }
            ChangeKind::LocalDeleted => {
                if request.direction == Direction::Push {
                    files.remove(path);
                    outcome.ledger_remove(path);
                    outcome.removed_remote.push(path.to_string());
                }
            }
            ChangeKind::RemoteAdded | ChangeKind::RemoteModified => {
                if request.direction == Direction::Pull {
                    if let Some(entry) = files.get(path).cloned() {
                        outcome.pull(&context, path, &entry).await?;
                    }
                }
            }
            ChangeKind::RemoteDeleted => {
                if request.direction == Direction::Pull {
                    quarantine(project_root, &quarantine_base, path)?;
                    outcome.ledger_remove(path);
                    outcome.removed_local.push(path.to_string());
                }
            }
            ChangeKind::ConflictBothAdded
            | ChangeKind::ConflictBothModified
            | ChangeKind::ConflictDeleteVsModify => {
                match decisions.get(path).copied() {
                    Some(ResolutionAction::UseLocal) => {
                        if project_root.join(path).is_file() {
                            let entry = context.upload(path).await?;
                            outcome.ledger_upsert(path, &entry, project_root);
                            files.insert(path.to_string(), entry);
                            outcome.pushed.push(path.to_string());
                        } else if files.remove(path).is_some() {
                            outcome.ledger_remove(path);
                            outcome.removed_remote.push(path.to_string());
                        }
                    }
                    Some(ResolutionAction::UseRemote) => {
                        match files.get(path).cloned() {
                            Some(entry) => outcome.pull(&context, path, &entry).await?,
                            None => {
                                quarantine(project_root, &quarantine_base, path)?;
                                outcome.ledger_remove(path);
                                outcome.removed_local.push(path.to_string());
                            }
                        }
                    }
                    Some(ResolutionAction::KeepBoth) => {
                        // The local bytes move to a copy, and the remote keeps
                        // the original path, so neither side loses content.
                        let copy = conflict_copy_path(path, request.device_id);
                        let entry = context.upload(path).await?;
                        outcome.ledger_upsert(&copy, &entry, project_root);
                        files.insert(copy.clone(), entry);
                        outcome.conflict_copies.push(copy);
                        if let Some(remote_entry) = files.get(path).cloned() {
                            outcome.pull(&context, path, &remote_entry).await?;
                        }
                    }
                    None => bail!(
                        "SYNC_WORKSPACE_CONFLICT: every conflicting path needs a decision before this run"
                    ),
                }
            }
        }
    }

    let manifest_changed = files != manifest.files;
    let revision = if manifest_changed {
        manifest.files = files;
        manifest.revision += 1;
        manifest.device_id = request.device_id.to_string();
        manifest.updated_at = ms_to_ts(now_ms());
        if !store
            .save_manifest(key, vault_id, &root.remote_id, &manifest, etag.as_deref())
            .await?
        {
            bail!("SYNC_WORKSPACE_CAS_LOST: another device published first; re-read and retry");
        }
        manifest.revision
    } else {
        manifest.revision
    };

    Ok(outcome.finish(
        request.direction,
        revision,
        quarantine_base.display().to_string(),
    ))
}

/// Shared per-run context, so the effect helpers do not each take eight
/// parameters.
struct SideContext<'a> {
    store: &'a Store<'a>,
    key: &'a VaultKey,
    vault_id: &'a str,
    root_id: &'a str,
    project_root: &'a Path,
    limits: &'a ScanLimits,
}

impl SideContext<'_> {
    async fn upload(&self, rel_path: &str) -> Result<ManifestEntry> {
        let absolute = self.project_root.join(rel_path);
        let metadata = std::fs::metadata(&absolute)
            .with_context(|| format!("SYNC_WORKSPACE_IO: stat {}", absolute.display()))?;
        if metadata.len() > self.limits.max_bytes {
            bail!(
                "SYNC_WORKSPACE_LIMIT_EXCEEDED: {rel_path} is larger than {} bytes",
                self.limits.max_bytes
            );
        }
        let bytes = std::fs::read(&absolute)
            .with_context(|| format!("SYNC_WORKSPACE_IO: read {}", absolute.display()))?;
        self.store
            .put_object(self.key, self.vault_id, self.root_id, &bytes)
            .await
    }
}

#[derive(Default)]
struct OutcomeBuilder {
    pushed: Vec<String>,
    pulled: Vec<String>,
    removed_remote: Vec<String>,
    removed_local: Vec<String>,
    conflict_copies: Vec<String>,
    updates: Vec<LedgerUpdate>,
}

impl OutcomeBuilder {
    fn ledger_upsert(&mut self, rel_path: &str, entry: &ManifestEntry, project_root: &Path) {
        let mtime_ms = file_mtime_ms(&project_root.join(rel_path));
        self.updates.push(LedgerUpdate::Upsert {
            rel_path: rel_path.to_string(),
            size: entry.size,
            mtime_ms,
            sha256: entry.digest.clone(),
            remote_digest: entry.object.clone(),
        });
    }

    fn ledger_remove(&mut self, rel_path: &str) {
        self.updates.push(LedgerUpdate::Remove {
            rel_path: rel_path.to_string(),
        });
    }

    async fn pull(
        &mut self,
        context: &SideContext<'_>,
        rel_path: &str,
        entry: &ManifestEntry,
    ) -> Result<()> {
        let bytes = context
            .store
            .get_object(context.key, context.vault_id, context.root_id, entry)
            .await?;
        write_atomic(&context.project_root.join(rel_path), &bytes)?;
        self.ledger_upsert(rel_path, entry, context.project_root);
        self.pulled.push(rel_path.to_string());
        Ok(())
    }

    fn finish(self, direction: Direction, revision: u64, quarantine_dir: String) -> RunOutcome {
        RunOutcome {
            direction,
            revision,
            pushed: self.pushed,
            pulled: self.pulled,
            removed_remote: self.removed_remote,
            removed_local: self.removed_local,
            conflict_copies: self.conflict_copies,
            quarantine_dir,
            updates: self.updates,
        }
    }
}

fn decisions_for(
    report: &PlanReport,
    resolutions: &[Resolution],
) -> Result<BTreeMap<String, ResolutionAction>> {
    let conflicting: BTreeSet<&str> = report
        .changes
        .iter()
        .filter(|change| change.kind.direction() == DIRECTION_CONFLICT)
        .map(|change| change.rel_path.as_str())
        .collect();
    let mut decisions = BTreeMap::new();
    for resolution in resolutions {
        if !conflicting.contains(resolution.rel_path.as_str()) {
            bail!(
                "SYNC_WORKSPACE_INVALID_SCOPE: {} is not a conflict",
                resolution.rel_path
            );
        }
        decisions.insert(resolution.rel_path.clone(), resolution.action);
    }
    Ok(decisions)
}

/// Write beside the target and rename, so an interrupted pull never leaves a
/// half-written file in the project.
fn write_atomic(target: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("SYNC_WORKSPACE_IO: mkdir {}", parent.display()))?;
    }
    let temporary = target.with_extension(format!("pi-sync-{}.tmp", uuid::Uuid::new_v4()));
    std::fs::write(&temporary, bytes)
        .with_context(|| format!("SYNC_WORKSPACE_IO: write {}", temporary.display()))?;
    std::fs::rename(&temporary, target)
        .with_context(|| format!("SYNC_WORKSPACE_IO: replace {}", target.display()))
}

/// Park a file the remote deleted instead of destroying it.
fn quarantine(project_root: &Path, quarantine_root: &Path, rel_path: &str) -> Result<()> {
    let source = project_root.join(rel_path);
    if !source.exists() {
        return Ok(());
    }
    let stamped = quarantine_root.join(now_ms().to_string()).join(rel_path);
    if let Some(parent) = stamped.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("SYNC_WORKSPACE_IO: mkdir {}", parent.display()))?;
    }
    if std::fs::rename(&source, &stamped).is_ok() {
        return Ok(());
    }
    std::fs::copy(&source, &stamped)
        .with_context(|| format!("SYNC_WORKSPACE_IO: park {}", source.display()))?;
    std::fs::remove_file(&source)
        .with_context(|| format!("SYNC_WORKSPACE_IO: remove {}", source.display()))
}

fn file_mtime_ms(path: &Path) -> i64 {
    std::fs::metadata(path)
        .ok()
        .and_then(|metadata| metadata.modified().ok())
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or_else(now_ms)
}

/// `name.conflict-<device>-<stamp>.<ext>` — the same shape a git user expects.
fn conflict_copy_path(rel_path: &str, device_id: &str) -> String {
    let device: String = device_id.chars().take(8).collect();
    let stamp = ms_to_ts(now_ms()).replace([':', '-', '.'], "");
    match rel_path.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() && !stem.ends_with('/') => {
            format!("{stem}.conflict-{device}-{stamp}.{extension}")
        }
        _ => format!("{rel_path}.conflict-{device}-{stamp}"),
    }
}

/// Directory under the data root where removed files are parked.
pub(crate) fn quarantine_root(data_dir: &Path) -> PathBuf {
    data_dir.join("workspace-sync-trash")
}
