//! One bounded walk of a selected root.
//!
//! The walk reuses the shared workspace ignore layers rather than inventing a
//! second rule set, so what a tool may read and what sync may upload cannot
//! drift apart: the security denylist (`.env`, `*.pem`, `id_rsa`,
//! `credentials.json`, `.git/objects`), the default build/dependency directory
//! set, the workspace `.pi-desktopignore`, the user's global ignore file, and
//! the repository's own `.gitignore` all apply.
//!
//! Hidden directories are deliberately *not* skipped here. `.pi/`, `.workflow/`
//! and `.agents/` hold the project's commands, knowledge, and skills — exactly
//! what a user expects to find on the other machine — so the walk shows dot
//! entries and lets the ignore layers decide.
//!
//! Nothing in this module writes: it only reports what exists.

use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use anyhow::{bail, Result};
use ignore::WalkBuilder;

use super::LocalFile;
use crate::tools::ignore_rules;

/// Most files one scan may report. Bounded so a mistaken scope (`/`) cannot
/// turn a change listing into an unbounded memory walk.
pub(crate) const MAX_SCAN_FILES: usize = 50_000;

/// Largest file sync will carry as one object, in bytes. The vault's streamed
/// object cap is 64 MiB; this leaves room for the encryption envelope.
pub(crate) const MAX_FILE_BYTES: u64 = 48 * 1024 * 1024;

/// Limits for one scan.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ScanLimits {
    pub max_files: usize,
    pub max_bytes: u64,
}

impl Default for ScanLimits {
    fn default() -> Self {
        Self {
            max_files: MAX_SCAN_FILES,
            max_bytes: MAX_FILE_BYTES,
        }
    }
}

/// Why one path was left out of a change listing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SkipReason {
    /// Above `ScanLimits::max_bytes`.
    TooLarge,
    /// A symbolic link; sync never follows one.
    Symlink,
    /// On the always-on security denylist.
    Denied,
    /// A path that is not representable as UTF-8, so it has no portable name.
    UnsupportedPath,
    /// The filesystem refused to stat or enter it.
    Unreadable,
}

/// One path that will not synchronize, with the reason the user needs.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SkippedFile {
    pub rel_path: String,
    pub reason: SkipReason,
}

/// Everything one scan found.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScanOutput {
    pub files: Vec<LocalFile>,
    pub skipped: Vec<SkippedFile>,
    /// Directories the walk could not enter. Reported, never fatal: a locked
    /// folder must not block a listing of the rest.
    pub unreadable_dirs: usize,
}

/// Resolve a validated relative scope against the project directory.
///
/// Containment is checked lexically after normalization (no `..` survives
/// `normalize_scope`), so a crafted scope cannot escape the project.
pub(crate) fn resolve_scope(project_root: &Path, rel_scope: &str) -> Result<PathBuf> {
    let scope = super::roots::normalize_scope(rel_scope)?;
    let root = if scope.is_empty() {
        project_root.to_path_buf()
    } else {
        project_root.join(&scope)
    };
    if !root.is_dir() {
        bail!(
            "SYNC_WORKSPACE_NOT_FOUND: {} is not a directory",
            root.display()
        );
    }
    Ok(root)
}

/// Walk one root and report every file it holds.
pub(crate) fn scan_root(
    project_root: &Path,
    rel_scope: &str,
    limits: &ScanLimits,
) -> Result<ScanOutput> {
    let scan_root = resolve_scope(project_root, rel_scope)?;
    let mut builder = WalkBuilder::new(&scan_root);
    builder
        .hidden(false)
        .follow_links(false)
        .require_git(false)
        .parents(true)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .ignore(true);
    ignore_rules::configure_walker(&mut builder, project_root, false);

    let mut files: Vec<LocalFile> = Vec::new();
    let mut skipped: Vec<SkippedFile> = Vec::new();
    let mut unreadable_dirs = 0usize;

    for entry in builder.build() {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                unreadable_dirs += 1;
                if let ignore::Error::WithPath { path, .. } = &error {
                    if let Some(rel) = relative_path(project_root, path) {
                        skipped.push(SkippedFile {
                            rel_path: rel,
                            reason: SkipReason::Unreadable,
                        });
                    }
                }
                continue;
            }
        };
        // Depth 0 is the selected directory itself.
        if entry.depth() == 0 {
            continue;
        }
        let Some(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            continue;
        }
        let Some(rel_path) = relative_path(project_root, entry.path()) else {
            skipped.push(SkippedFile {
                rel_path: entry.path().to_string_lossy().into_owned(),
                reason: SkipReason::UnsupportedPath,
            });
            continue;
        };
        let path = entry.path();
        if file_type.is_symlink() {
            skipped.push(SkippedFile {
                rel_path,
                reason: SkipReason::Symlink,
            });
            continue;
        }
        if ignore_rules::is_sensitive_path(path) {
            skipped.push(SkippedFile {
                rel_path,
                reason: SkipReason::Denied,
            });
            continue;
        }
        let metadata = match entry.metadata() {
            Ok(metadata) if metadata.is_file() => metadata,
            Ok(_) => continue,
            Err(_) => {
                skipped.push(SkippedFile {
                    rel_path,
                    reason: SkipReason::Unreadable,
                });
                continue;
            }
        };
        let size = metadata.len();
        if size > limits.max_bytes {
            skipped.push(SkippedFile {
                rel_path,
                reason: SkipReason::TooLarge,
            });
            continue;
        }
        if files.len() >= limits.max_files {
            bail!(
                "SYNC_WORKSPACE_LIMIT_EXCEEDED: more than {} files under {}",
                limits.max_files,
                scan_root.display()
            );
        }
        let mtime_ms = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|elapsed| elapsed.as_millis() as i64)
            .unwrap_or(0);
        files.push(LocalFile {
            rel_path,
            size: size as i64,
            mtime_ms,
        });
    }

    files.sort_by(|left, right| left.rel_path.cmp(&right.rel_path));
    skipped.sort_by(|left, right| left.rel_path.cmp(&right.rel_path));
    Ok(ScanOutput {
        files,
        skipped,
        unreadable_dirs,
    })
}

/// Project-relative, forward-slash separated path, or `None` for a name that is
/// not UTF-8 or that does not lie under the project.
fn relative_path(project_root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(project_root).ok()?;
    let text = rel.to_str()?;
    let normalized = text.replace('\\', "/");
    if normalized.is_empty() {
        return None;
    }
    Some(normalized)
}
