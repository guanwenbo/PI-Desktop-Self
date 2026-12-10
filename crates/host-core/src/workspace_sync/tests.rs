//! Unit tests for the read-only half of workspace sync.

use std::fs;
use std::path::Path;

use super::plan::{plan, ChangeKind, PlanReport};
use super::roots::{adopt_root, adopted_remote_ids, normalize_scope, set_root, BaselineFile};
use super::scan::{scan_root, ScanLimits, SkipReason};
use super::{enabled_roots, LocalFile, RemoteFile};

use crate::db::Database;

fn write(root: &Path, rel: &str, bytes: &str) {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, bytes).unwrap();
}

fn project() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir_all(dir.path()).unwrap();
    dir
}

fn rel_paths(files: &[LocalFile]) -> Vec<&str> {
    files.iter().map(|file| file.rel_path.as_str()).collect()
}

// ---- scan ---------------------------------------------------------------

#[test]
fn scan_honors_ignore_layers_and_the_denylist() {
    let dir = project();
    let root = dir.path();
    write(root, "src/a.txt", "a");
    write(root, ".pi/skills/review.md", "skill");
    write(root, ".env", "SECRET=1");
    write(root, "id_rsa", "key");
    write(root, "node_modules/pkg/index.js", "x");
    write(root, "dist/out.js", "x");
    write(root, ".git/config", "x");
    write(root, "secret.txt", "x");
    write(root, ".gitignore", "secret.txt\n");

    let output = scan_root(root, "", &ScanLimits::default()).unwrap();

    let paths = rel_paths(&output.files);
    assert!(paths.contains(&".pi/skills/review.md"), "{paths:?}");
    assert!(paths.contains(&"src/a.txt"), "{paths:?}");
    assert!(!paths.contains(&".env"), "{paths:?}");
    assert!(!paths.contains(&"id_rsa"), "{paths:?}");
    assert!(!paths.contains(&"node_modules/pkg/index.js"), "{paths:?}");
    assert!(!paths.contains(&"dist/out.js"), "{paths:?}");
    assert!(!paths.contains(&".git/config"), "{paths:?}");
    assert!(
        !paths.contains(&"secret.txt"),
        "gitignored file leaked: {paths:?}"
    );
}

#[cfg(unix)]
#[test]
fn scan_reports_a_symlink_instead_of_following_it() {
    let dir = project();
    let root = dir.path();
    write(root, "target.txt", "content");
    std::os::unix::fs::symlink(root.join("target.txt"), root.join("link.txt")).unwrap();

    let output = scan_root(root, "", &ScanLimits::default()).unwrap();

    assert!(rel_paths(&output.files).contains(&"target.txt"));
    assert!(!rel_paths(&output.files).contains(&"link.txt"));
    assert!(output
        .skipped
        .iter()
        .any(|skipped| skipped.rel_path == "link.txt" && skipped.reason == SkipReason::Symlink));
}

#[test]
fn scan_reports_a_file_above_the_limit() {
    let dir = project();
    let root = dir.path();
    write(root, "small.txt", "ok");
    write(root, "big.bin", "0123456789");

    let limits = ScanLimits {
        max_files: 100,
        max_bytes: 4,
    };
    let output = scan_root(root, "", &limits).unwrap();

    assert_eq!(rel_paths(&output.files), vec!["small.txt"]);
    assert!(output
        .skipped
        .iter()
        .any(|skipped| skipped.rel_path == "big.bin" && skipped.reason == SkipReason::TooLarge));
}

#[test]
fn scan_refuses_to_escape_the_project() {
    let dir = project();
    let root = dir.path();
    write(root, "a.txt", "a");

    let error = scan_root(root, "../outside", &ScanLimits::default()).unwrap_err();
    assert!(
        error.to_string().contains("SYNC_WORKSPACE_INVALID_SCOPE"),
        "{error}"
    );

    let missing = scan_root(root, "nope", &ScanLimits::default()).unwrap_err();
    assert!(
        missing.to_string().contains("SYNC_WORKSPACE_NOT_FOUND"),
        "{missing}"
    );
}

#[test]
fn scan_uses_the_selected_scope_only() {
    let dir = project();
    let root = dir.path();
    write(root, "docs/a.md", "a");
    write(root, "src/b.rs", "b");

    let output = scan_root(root, "docs", &ScanLimits::default()).unwrap();
    assert_eq!(rel_paths(&output.files), vec!["docs/a.md"]);
}

// ---- plan ---------------------------------------------------------------

fn local(path: &str, size: i64, mtime_ms: i64) -> LocalFile {
    LocalFile {
        rel_path: path.to_string(),
        size,
        mtime_ms,
    }
}

fn baseline(path: &str, size: i64, mtime_ms: i64, etag: &str) -> BaselineFile {
    BaselineFile {
        rel_path: path.to_string(),
        size,
        mtime_ms,
        remote_digest: Some(etag.to_string()),
    }
}

fn remote(path: &str, size: i64, etag: &str) -> RemoteFile {
    RemoteFile {
        rel_path: path.to_string(),
        size,
        etag: etag.to_string(),
    }
}

fn kinds(report: &PlanReport) -> Vec<(String, ChangeKind)> {
    report
        .changes
        .iter()
        .map(|change| (change.rel_path.clone(), change.kind))
        .collect()
}

#[test]
fn plan_classifies_every_state() {
    let local_files = vec![
        local("added.txt", 1, 10),
        local("both-added.txt", 2, 10),
        local("remote-deleted.txt", 3, 10),
        local("local-only-edit.txt", 4, 20),
        local("remote-only-edit.txt", 5, 10),
        local("both-edited.txt", 6, 20),
    ];
    let baseline_files = vec![
        baseline("remote-deleted.txt", 3, 10, "e1"),
        baseline("local-only-edit.txt", 4, 10, "e1"),
        baseline("remote-only-edit.txt", 5, 10, "e1"),
        baseline("both-edited.txt", 6, 10, "e1"),
        baseline("deleted-locally.txt", 7, 10, "e1"),
        baseline("deleted-both.txt", 8, 10, "e1"),
        baseline("conflict-delete-vs-edit.txt", 9, 10, "e1"),
    ];
    let remote_files = vec![
        remote("both-added.txt", 2, "r1"),
        remote("local-only-edit.txt", 4, "e1"),
        remote("remote-only-edit.txt", 5, "e2"),
        remote("both-edited.txt", 6, "e2"),
        remote("deleted-locally.txt", 7, "e1"),
        remote("remote-added.txt", 10, "r1"),
        remote("conflict-delete-vs-edit.txt", 9, "e2"),
    ];

    let report = plan(&local_files, &baseline_files, &remote_files);

    assert_eq!(
        kinds(&report),
        vec![
            ("added.txt".to_string(), ChangeKind::LocalAdded),
            ("both-added.txt".to_string(), ChangeKind::ConflictBothAdded),
            (
                "both-edited.txt".to_string(),
                ChangeKind::ConflictBothModified
            ),
            (
                "conflict-delete-vs-edit.txt".to_string(),
                ChangeKind::ConflictDeleteVsModify
            ),
            ("deleted-locally.txt".to_string(), ChangeKind::LocalDeleted),
            ("local-only-edit.txt".to_string(), ChangeKind::LocalModified),
            ("remote-added.txt".to_string(), ChangeKind::RemoteAdded),
            ("remote-deleted.txt".to_string(), ChangeKind::RemoteDeleted),
            (
                "remote-only-edit.txt".to_string(),
                ChangeKind::RemoteModified
            ),
        ]
    );
    // Converged rows produce no row at all.
    assert!(!kinds(&report)
        .iter()
        .any(|(path, _)| path == "deleted-both.txt"));
    assert_eq!(report.push_count, 3);
    assert_eq!(report.pull_count, 3);
    assert_eq!(report.conflict_count, 3);
    assert!(report.is_blocked());
}

#[test]
fn plan_reports_nothing_when_both_sides_are_unchanged() {
    let report = plan(
        &[local("a.txt", 5, 10)],
        &[baseline("a.txt", 5, 10, "e1")],
        &[remote("a.txt", 5, "e1")],
    );
    assert!(report.changes.is_empty());
    assert!(!report.is_blocked());
}

#[test]
fn plan_treats_an_unpublished_baseline_as_a_remote_change() {
    let report = plan(
        &[local("a.txt", 5, 10)],
        &[BaselineFile {
            rel_path: "a.txt".into(),
            size: 5,
            mtime_ms: 10,
            remote_digest: None,
        }],
        &[remote("a.txt", 5, "e1")],
    );
    assert_eq!(
        kinds(&report),
        vec![("a.txt".to_string(), ChangeKind::RemoteModified)]
    );
}

// ---- roots --------------------------------------------------------------

fn test_db() -> (tempfile::TempDir, Database, i64) {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let project_id = db
        .ensure_project(dir.path().to_str().unwrap(), false)
        .unwrap();
    (dir, db, project_id)
}

#[test]
fn normalize_scope_rejects_escapes_and_git() {
    assert_eq!(normalize_scope("").unwrap(), "");
    assert_eq!(normalize_scope("./docs//").unwrap(), "docs");
    assert_eq!(normalize_scope("docs\\notes").unwrap(), "docs/notes");
    for bad in [
        "../x",
        "docs/../../x",
        "/etc",
        "C:/tmp",
        ".git",
        "docs/.git/x",
    ] {
        let error = normalize_scope(bad).unwrap_err().to_string();
        assert!(
            error.contains("SYNC_WORKSPACE_INVALID_SCOPE"),
            "{bad} -> {error}"
        );
    }
}

#[test]
fn set_root_is_idempotent_and_keeps_one_row() {
    let (_dir, db, project_id) = test_db();
    let first = set_root(&db, project_id, "docs", true).unwrap();
    let second = set_root(&db, project_id, "./docs", true).unwrap();
    assert_eq!(first.id, second.id);
    assert_eq!(first.rel_scope, "docs");
    assert!(second.enabled);

    let disabled = set_root(&db, project_id, "docs", false).unwrap();
    assert_eq!(disabled.id, first.id);
    assert!(enabled_roots(&db, project_id).unwrap().is_empty());
}

#[test]
fn enabled_roots_are_sorted_by_scope() {
    let (_dir, db, project_id) = test_db();
    set_root(&db, project_id, "zeta", true).unwrap();
    set_root(&db, project_id, "", true).unwrap();
    set_root(&db, project_id, "alpha", true).unwrap();

    let scopes: Vec<String> = enabled_roots(&db, project_id)
        .unwrap()
        .into_iter()
        .map(|root| root.rel_scope)
        .collect();
    assert_eq!(scopes, vec!["".to_string(), "alpha".into(), "zeta".into()]);
}

#[test]
fn set_root_rejects_an_unknown_project() {
    let (_dir, db, _project_id) = test_db();
    let error = set_root(&db, 9999, "", true).unwrap_err().to_string();
    assert!(error.contains("SYNC_WORKSPACE_NOT_FOUND"), "{error}");
}

#[test]
fn baseline_omits_tombstones() {
    let (_dir, db, project_id) = test_db();
    let root = set_root(&db, project_id, "", true).unwrap();
    db.conn()
        .execute(
            "INSERT INTO sync_workspace_files (root_id, rel_path, size, mtime_ms, remote_etag)
             VALUES (?1, 'live.txt', 3, 10, 'e1'),
                    (?1, 'gone.txt', 4, 10, 'e2')",
            crate::db::params![root.id],
        )
        .unwrap();
    db.conn()
        .execute(
            "UPDATE sync_workspace_files SET deleted_at = 1 WHERE rel_path = 'gone.txt'",
            [],
        )
        .unwrap();

    let rows = super::baseline(&db, &root.id).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].rel_path, "live.txt");
    assert_eq!(rows[0].remote_digest.as_deref(), Some("e1"));
}

#[test]
fn set_root_derives_the_id_the_other_device_will_compute() {
    let (dir, db, project_id) = test_db();
    let name = db.get_project(project_id).unwrap().unwrap().name;
    let logical = crate::workspace_identity::logical_project_id(&name);
    // One project, two scopes: the whole project and one folder are different
    // roots, so they must not share a remote directory.
    let whole = set_root(&db, project_id, "", true).unwrap();
    let docs = set_root(&db, project_id, "docs", true).unwrap();
    assert_eq!(
        whole.remote_id,
        crate::workspace_identity::remote_root_id(&logical, "")
    );
    assert_eq!(
        docs.remote_id,
        crate::workspace_identity::remote_root_id(&logical, "docs")
    );
    assert_ne!(whole.remote_id, docs.remote_id);
    assert!(!whole.remote_id.is_empty());
    drop(dir);
}

#[test]
fn an_adopted_remote_id_survives_a_later_set_root() {
    let (dir, db, project_id) = test_db();
    let derived = set_root(&db, project_id, "", true).unwrap();
    let claimed = "0123456789abcdef0123456789abcdef01234567";
    assert_ne!(derived.remote_id, claimed);

    let adopted = adopt_root(&db, project_id, "", claimed, true).unwrap();
    assert_eq!(adopted.remote_id, claimed);
    assert_eq!(adopted.id, derived.id, "adoption must reuse the row");

    // Re-enabling the same scope recomputes the derived id; the claimed one wins.
    let again = set_root(&db, project_id, "", true).unwrap();
    assert_eq!(again.remote_id, claimed);
    assert_eq!(
        adopted_remote_ids(&db).unwrap().get(claimed),
        Some(&project_id)
    );
    drop(dir);
}

#[test]
fn adopt_root_refuses_an_empty_remote_id() {
    let (dir, db, project_id) = test_db();
    let error = adopt_root(&db, project_id, "", "", true)
        .unwrap_err()
        .to_string();
    assert!(error.contains("SYNC_WORKSPACE_INVALID"), "{error}");
    assert!(adopted_remote_ids(&db).unwrap().is_empty());
    drop(dir);
}
