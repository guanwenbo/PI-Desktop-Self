//! Device-independent identity for a synchronized workspace root.
//!
//! A root used to be addressed by the row id the registering device happened to
//! generate, so two devices that opted the same project in published into two
//! different remote directories and could never read each other. The vault path
//! is now derived from what both devices can agree on: the project's name and
//! the project-relative scope.
//!
//! This module is pure — no database, no filesystem — so the schema migration
//! that backfills existing roots and the sync engine that publishes them compute
//! exactly the same value.

use sha2::{Digest, Sha256};

/// How many hex characters of the digest the remote directory keeps. 40 hex
/// characters is 160 bits: collision-free in practice and still a short path.
const REMOTE_ID_LEN: usize = 40;

/// The portable identity of a project: its display name, normalized.
///
/// Names are what a person keeps the same across machines; paths and row ids are
/// not. Case and spacing are folded so "Pi Desktop" and "pi-desktop" match.
pub(crate) fn logical_project_id(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut last_dash = true;
    for character in name.trim().chars() {
        if character.is_whitespace() || character == '-' || character == '_' {
            if !last_dash {
                out.push('-');
                last_dash = true;
            }
            continue;
        }
        for lowered in character.to_lowercase() {
            out.push(lowered);
        }
        last_dash = false;
    }
    while out.ends_with('-') {
        out.pop();
    }
    out
}

/// The remote directory name for one logical project and one relative scope.
pub(crate) fn remote_root_id(logical_id: &str, scope: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"pi-desktop-workspace-root:v1\0");
    hasher.update(logical_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(scope.as_bytes());
    hex::encode(hasher.finalize())
        .chars()
        .take(REMOTE_ID_LEN)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_fold_case_and_spacing() {
        assert_eq!(logical_project_id("  Pi Desktop  "), "pi-desktop");
        assert_eq!(logical_project_id("omni_tech  app"), "omni-tech-app");
        assert_eq!(logical_project_id("大数据"), "大数据");
        assert_eq!(logical_project_id("---"), "");
    }

    #[test]
    fn the_same_project_and_scope_derive_the_same_remote_id() {
        let logical = logical_project_id("pi-dekstop-self");
        assert_eq!(
            remote_root_id(&logical, ""),
            remote_root_id(&logical_project_id("PI  Dekstop Self"), "")
        );
        assert_ne!(
            remote_root_id(&logical, ""),
            remote_root_id(&logical, "docs")
        );
        assert_eq!(remote_root_id(&logical, "docs").len(), REMOTE_ID_LEN);
    }
}
