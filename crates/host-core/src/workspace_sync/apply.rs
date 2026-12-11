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
use futures_util::stream::{self, StreamExt};

/// How many objects one run moves at once. Every upload holds its file in
/// memory and the scan already caps one file at 48 MiB, so this trades
/// throughput against the worst-case resident set: a first push of a large
/// project used to open one connection at a time, which made a few thousand
/// files take longer than any user would wait.
const TRANSFER_CONCURRENCY: usize = 4;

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

    /// One file to publish. `Copy` keeps the local bytes under a conflict-copy
    /// path while the remote keeps the original.
    enum Upload {
        Same,
        Copy { record_as: String },
    }

    // Decide every transfer first, then run them. Each transfer touches its own
    // path — planning produced one change per path — so they are independent.
    // Only the order the results are recorded in has to stay deterministic,
    // which is what the index is for; recording therefore happens in plan
    // order, so the reported lists and the ledger never depend on which
    // transfer happened to finish first.
    let mut uploads: Vec<(String, Upload)> = Vec::new();
    let mut downloads: Vec<(String, ManifestEntry)> = Vec::new();

    for change in &report.changes {
        let path = change.rel_path.as_str();
        match change.kind {
            ChangeKind::LocalAdded | ChangeKind::LocalModified => {
                if request.direction == Direction::Push {
                    uploads.push((path.to_string(), Upload::Same));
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
                        downloads.push((path.to_string(), entry));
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
                            uploads.push((path.to_string(), Upload::Same));
                        } else if files.remove(path).is_some() {
                            outcome.ledger_remove(path);
                            outcome.removed_remote.push(path.to_string());
                        }
                    }
                    Some(ResolutionAction::UseRemote) => {
                        match files.get(path).cloned() {
                            Some(entry) => downloads.push((path.to_string(), entry)),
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
                        uploads.push((
                            path.to_string(),
                            Upload::Copy {
                                record_as: copy,
                            },
                        ));
                        if let Some(remote_entry) = files.get(path).cloned() {
                            downloads.push((path.to_string(), remote_entry));
                        }
                    }
                    None => bail!(
                        "SYNC_WORKSPACE_CONFLICT: every conflicting path needs a decision before this run"
                    ),
                }
            }
        }
    }

    // A run is all-or-nothing at the manifest, not at the objects: whatever was
    // published stays published (objects are immutable and content addressed),
    // and the manifest is only replaced once every transfer succeeded.
    if !uploads.is_empty() {
        // Build the futures before polling them: the borrow has to live in the
        // async blocks themselves, otherwise the spawned request task cannot
        // prove it is `Send`.
        let vault = &context;
        let mut pending = Vec::with_capacity(uploads.len());
        for (index, (source, _)) in uploads.iter().enumerate() {
            pending.push(async move { (index, vault.upload(source).await) });
        }
        let mut results = stream::iter(pending)
            .buffer_unordered(TRANSFER_CONCURRENCY)
            .collect::<Vec<_>>()
            .await;
        results.sort_by_key(|(index, _)| *index);
        for (index, entry) in results {
            let entry = entry?;
            let (source, kind) = &uploads[index];
            match kind {
                Upload::Same => {
                    outcome.ledger_upsert(source, &entry, project_root);
                    files.insert(source.clone(), entry);
                    outcome.pushed.push(source.clone());
                }
                Upload::Copy { record_as } => {
                    outcome.ledger_upsert(record_as, &entry, project_root);
                    files.insert(record_as.clone(), entry);
                    outcome.conflict_copies.push(record_as.clone());
                }
            }
        }
    }

    if !downloads.is_empty() {
        let mut pending = Vec::with_capacity(downloads.len());
        for (index, (path, entry)) in downloads.iter().enumerate() {
            pending.push(async move {
                let written = async {
                    let bytes = context
                        .store
                        .get_object(context.key, context.vault_id, context.root_id, entry)
                        .await?;
                    write_atomic(&project_root.join(path), &bytes)
                }
                .await;
                (index, written)
            });
        }
        let mut results = stream::iter(pending)
            .buffer_unordered(TRANSFER_CONCURRENCY)
            .collect::<Vec<_>>()
            .await;
        results.sort_by_key(|(index, _)| *index);
        for (index, written) in results {
            written?;
            let (path, entry) = &downloads[index];
            outcome.ledger_upsert(path, entry, project_root);
            outcome.pulled.push(path.clone());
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
