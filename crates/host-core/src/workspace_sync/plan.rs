//! The three-way classification behind a change listing.
//!
//! Three inputs describe one path: what the filesystem holds now, what the
//! ledger recorded the last time the path was synchronized, and what the remote
//! manifest says. From those, each path is a push, a pull, a conflict, or
//! nothing at all — never a guess, and never an action. Publishing and
//! resolution are a later stage that consumes this decision.
//!
//! Two properties matter for the git-shaped model the product promises:
//!
//! - **Both sides changed is always a conflict.** Neither "newer wins" nor
//!   "larger wins" is applied silently, because a silent winner is exactly the
//!   data loss this model exists to prevent.
//! - **The output is ordered by path.** A listing the user re-reads must not
//!   reshuffle between two scans of the same state.

use std::collections::{BTreeMap, HashMap};

use super::{BaselineFile, LocalFile, RemoteFile};

/// What one path would do. `Local*` is a push, `Remote*` is a pull, and
/// `Conflict*` needs a decision before either direction may run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ChangeKind {
    LocalAdded,
    LocalModified,
    LocalDeleted,
    RemoteAdded,
    RemoteModified,
    RemoteDeleted,
    /// The path exists on both sides with no shared ancestor.
    ConflictBothAdded,
    /// Both sides changed the path since the last synchronization.
    ConflictBothModified,
    /// One side deleted what the other side edited.
    ConflictDeleteVsModify,
}

/// Wire direction of a change: `push`, `pull`, or `conflict`.
pub(crate) const DIRECTION_PUSH: &str = "push";
pub(crate) const DIRECTION_PULL: &str = "pull";
pub(crate) const DIRECTION_CONFLICT: &str = "conflict";

impl ChangeKind {
    pub(crate) fn direction(self) -> &'static str {
        match self {
            Self::LocalAdded | Self::LocalModified | Self::LocalDeleted => DIRECTION_PUSH,
            Self::RemoteAdded | Self::RemoteModified | Self::RemoteDeleted => DIRECTION_PULL,
            Self::ConflictBothAdded | Self::ConflictBothModified | Self::ConflictDeleteVsModify => {
                DIRECTION_CONFLICT
            }
        }
    }
}

/// One row of the change listing.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Change {
    pub kind: ChangeKind,
    pub direction: &'static str,
    pub rel_path: String,
    pub local_size: Option<i64>,
    pub remote_size: Option<i64>,
}

/// The whole listing for one root.
#[derive(Debug, Default, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlanReport {
    pub changes: Vec<Change>,
    pub push_count: usize,
    pub pull_count: usize,
    pub conflict_count: usize,
}

impl PlanReport {
    /// A push or a pull is blocked while any conflict is unresolved, the same
    /// way the gate in front of a git operation stays closed.
    pub(crate) fn is_blocked(&self) -> bool {
        self.conflict_count > 0
    }
}

/// Classify every path mentioned by any of the three inputs.
pub(crate) fn plan(
    local: &[LocalFile],
    baseline: &[BaselineFile],
    remote: &[RemoteFile],
) -> PlanReport {
    let local_by: HashMap<&str, &LocalFile> = local
        .iter()
        .map(|file| (file.rel_path.as_str(), file))
        .collect();
    let base_by: HashMap<&str, &BaselineFile> = baseline
        .iter()
        .map(|file| (file.rel_path.as_str(), file))
        .collect();
    let remote_by: HashMap<&str, &RemoteFile> = remote
        .iter()
        .map(|file| (file.rel_path.as_str(), file))
        .collect();

    // BTreeMap gives sorted, deduplicated paths across all three inputs.
    let mut paths: BTreeMap<&str, ()> = BTreeMap::new();
    for key in local_by
        .keys()
        .chain(base_by.keys())
        .chain(remote_by.keys())
    {
        paths.insert(key, ());
    }

    let mut report = PlanReport::default();
    for path in paths.keys() {
        let local = local_by.get(path).copied();
        let base = base_by.get(path).copied();
        let remote = remote_by.get(path).copied();
        let Some(kind) = classify(local, base, remote) else {
            continue;
        };
        match kind.direction() {
            DIRECTION_PUSH => report.push_count += 1,
            DIRECTION_PULL => report.pull_count += 1,
            _ => report.conflict_count += 1,
        }
        report.changes.push(Change {
            kind,
            direction: kind.direction(),
            rel_path: path.to_string(),
            local_size: local.map(|file| file.size),
            remote_size: remote.map(|file| file.size),
        });
    }
    report
}

fn classify(
    local: Option<&LocalFile>,
    baseline: Option<&BaselineFile>,
    remote: Option<&RemoteFile>,
) -> Option<ChangeKind> {
    match (local, baseline, remote) {
        // Local only.
        (Some(_), None, None) => Some(ChangeKind::LocalAdded),
        // Both sides created the same path with no shared ancestor.
        (Some(_), None, Some(_)) => Some(ChangeKind::ConflictBothAdded),
        // The remote no longer has a path this device synchronized before.
        (Some(local), Some(baseline), None) => Some(if local_changed(local, baseline) {
            ChangeKind::ConflictDeleteVsModify
        } else {
            ChangeKind::RemoteDeleted
        }),
        (Some(local), Some(baseline), Some(remote)) => {
            match (
                local_changed(local, baseline),
                remote_changed(baseline, remote),
            ) {
                (false, false) => None,
                (true, false) => Some(ChangeKind::LocalModified),
                (false, true) => Some(ChangeKind::RemoteModified),
                (true, true) => Some(ChangeKind::ConflictBothModified),
            }
        }
        // Local deletion of a synchronized path.
        (None, Some(baseline), Some(remote)) => Some(if remote_changed(baseline, remote) {
            ChangeKind::ConflictDeleteVsModify
        } else {
            ChangeKind::LocalDeleted
        }),
        // Deleted on both sides: already converged, nothing to show.
        (None, Some(_), None) => None,
        // Remote only.
        (None, None, Some(_)) => Some(ChangeKind::RemoteAdded),
        (None, None, None) => None,
    }
}

/// The ledger remembers the local stat; any difference is a local edit.
fn local_changed(local: &LocalFile, baseline: &BaselineFile) -> bool {
    local.size != baseline.size || local.mtime_ms != baseline.mtime_ms
}

/// The ledger remembers the remote ETag; a different one is a remote edit. A
/// row without an ETag never confirmed a publication, so any remote content is
/// a change.
fn remote_changed(baseline: &BaselineFile, remote: &RemoteFile) -> bool {
    baseline.remote_digest.as_deref() != Some(remote.etag.as_str())
}
