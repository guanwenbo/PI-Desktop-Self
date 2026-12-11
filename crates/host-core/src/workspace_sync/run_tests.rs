//! End-to-end tests for push, pull, and conflict resolution.
//!
//! These run against `MemoryStore`, which behaves like a bucket under one rule
//! that matters: a conditional write whose version moved is refused. The
//! encryption, manifest format, planning, and ledger updates are the real ones.

use std::path::Path;

use super::apply::{quarantine_root, run, Direction, Resolution, ResolutionAction, RunRequest};
use super::remote::{manifest_path, MemoryStore, Store};
use super::{scan_root, BaselineFile, ScanLimits, SyncRoot};
use crate::config_sync::{create_vault, VaultKey};

const VAULT_ID: &str = "vault-test";
const DEVICE: &str = "device-aaaa-bbbb";

struct Fixture {
    project: tempfile::TempDir,
    data_dir: tempfile::TempDir,
    store: std::sync::Arc<MemoryStore>,
    key: VaultKey,
    root: SyncRoot,
}

impl Fixture {
    /// A second machine: its own project directory, its own ledger root id, but
    /// the same vault and the same derived remote id — the two devices a real
    /// user has.
    fn sharing(
        store: std::sync::Arc<MemoryStore>,
        key: VaultKey,
        root_id: &str,
        remote_id: &str,
    ) -> Self {
        Self {
            project: tempfile::tempdir().unwrap(),
            data_dir: tempfile::tempdir().unwrap(),
            store,
            key,
            root: SyncRoot {
                id: root_id.into(),
                project_id: 1,
                rel_scope: String::new(),
                enabled: true,
                remote_id: remote_id.into(),
            },
        }
    }
}

impl Fixture {
    fn new() -> Self {
        let (_, key) = create_vault("password", VAULT_ID).unwrap();
        Self {
            project: tempfile::tempdir().unwrap(),
            data_dir: tempfile::tempdir().unwrap(),
            store: std::sync::Arc::new(MemoryStore::new()),
            key,
            root: SyncRoot {
                id: "root-1".into(),
                project_id: 1,
                rel_scope: String::new(),
                enabled: true,
                remote_id: "root-1".into(),
            },
        }
    }

    fn write(&self, rel: &str, content: &str) {
        let path = self.project.path().join(rel);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, content).unwrap();
    }

    fn read(&self, rel: &str) -> String {
        std::fs::read_to_string(self.project.path().join(rel)).unwrap()
    }

    async fn attempt(
        &self,
        direction: Direction,
        baseline: &[BaselineFile],
        resolutions: &[Resolution],
    ) -> anyhow::Result<super::apply::RunOutcome> {
        let limits = ScanLimits::default();
        let scan = scan_root(self.project.path(), "", &limits)?;
        let store = Store::Memory(&self.store);
        let quarantine = quarantine_root(self.data_dir.path());
        run(RunRequest {
            store: &store,
            key: &self.key,
            vault_id: VAULT_ID,
            device_id: DEVICE,
            project_root: self.project.path(),
            quarantine_root: &quarantine,
            root: &self.root,
            direction,
            resolutions,
            scan: &scan,
            baseline,
            limits: &limits,
        })
        .await
    }

    /// Baseline rows equivalent to "the run's updates were applied".
    fn baseline_from(outcome: &super::apply::RunOutcome) -> Vec<BaselineFile> {
        use super::apply::LedgerUpdate;
        let mut rows = Vec::new();
        for update in &outcome.updates {
            match update {
                LedgerUpdate::Upsert {
                    rel_path,
                    size,
                    mtime_ms,
                    remote_digest,
                    ..
                } => rows.push(BaselineFile {
                    rel_path: rel_path.clone(),
                    size: *size,
                    mtime_ms: *mtime_ms,
                    remote_digest: Some(remote_digest.clone()),
                }),
                LedgerUpdate::Remove { rel_path } => rows.retain(|row| &row.rel_path != rel_path),
            }
        }
        rows
    }
}

/// Publish a remote edit of one path, as another device would.
async fn publish_remote(fixture: &Fixture, rel_path: &str, bytes: &[u8]) {
    let store = Store::Memory(&fixture.store);
    let (mut manifest, etag) = store
        .load_manifest(&fixture.key, VAULT_ID, &fixture.root.id)
        .await
        .unwrap()
        .unwrap();
    let entry = store
        .put_object(&fixture.key, VAULT_ID, &fixture.root.id, bytes)
        .await
        .unwrap();
    manifest.files.insert(rel_path.to_string(), entry);
    store
        .save_manifest(
            &fixture.key,
            VAULT_ID,
            &fixture.root.id,
            &manifest,
            etag.as_deref(),
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn push_publishes_local_files_and_reports_them() {
    let fixture = Fixture::new();
    fixture.write("a.txt", "alpha");
    fixture.write("docs/b.md", "beta");

    let outcome = fixture.attempt(Direction::Push, &[], &[]).await.unwrap();

    assert_eq!(outcome.pushed, vec!["a.txt", "docs/b.md"]);
    assert_eq!(outcome.revision, 1);
    let store = Store::Memory(&fixture.store);
    let (manifest, etag) = store
        .load_manifest(&fixture.key, VAULT_ID, &fixture.root.id)
        .await
        .unwrap()
        .unwrap();
    assert!(etag.is_some());
    assert_eq!(manifest.files.len(), 2);
    assert_eq!(manifest.files["a.txt"].size, 5);
    assert_eq!(Fixture::baseline_from(&outcome).len(), 2);
}

#[tokio::test]
async fn a_pull_restores_a_deleted_file_from_the_vault() {
    let fixture = Fixture::new();
    fixture.write("a.txt", "alpha");
    let pushed = fixture.attempt(Direction::Push, &[], &[]).await.unwrap();
    let baseline = Fixture::baseline_from(&pushed);

    // A device that has never synchronized this root: no ledger rows, no file.
    // (A file deleted locally while the ledger still lists it is a *push*
    // deletion, which a pull must not silently undo.)
    std::fs::remove_file(fixture.project.path().join("a.txt")).unwrap();
    let fresh_device: Vec<BaselineFile> = Vec::new();
    assert!(baseline.len() == 1);

    let pulled = fixture
        .attempt(Direction::Pull, &fresh_device, &[])
        .await
        .unwrap();
    assert!(pulled.pulled.contains(&"a.txt".to_string()));
    assert_eq!(fixture.read("a.txt"), "alpha");
}

#[tokio::test]
async fn a_conflict_without_a_decision_is_refused() {
    let fixture = Fixture::new();
    fixture.write("a.txt", "v1");
    let pushed = fixture.attempt(Direction::Push, &[], &[]).await.unwrap();
    let baseline = Fixture::baseline_from(&pushed);

    // The remote changes (another device) and the file changes locally.
    fixture.write("a.txt", "v2-local");
    let store = Store::Memory(&fixture.store);
    let mut remote = store
        .load_manifest(&fixture.key, VAULT_ID, &fixture.root.id)
        .await
        .unwrap()
        .unwrap()
        .0;
    let entry = store
        .put_object(&fixture.key, VAULT_ID, &fixture.root.id, b"v2-remote")
        .await
        .unwrap();
    remote.files.insert("a.txt".into(), entry);
    let etag = store
        .load_manifest(&fixture.key, VAULT_ID, &fixture.root.id)
        .await
        .unwrap()
        .unwrap()
        .1;
    store
        .save_manifest(
            &fixture.key,
            VAULT_ID,
            &fixture.root.id,
            &remote,
            etag.as_deref(),
        )
        .await
        .unwrap();

    let error = fixture
        .attempt(Direction::Push, &baseline, &[])
        .await
        .unwrap_err();
    assert!(
        error.to_string().contains("SYNC_WORKSPACE_CONFLICT"),
        "{error}"
    );

    // `useRemote` makes the file match the remote.
    let outcome = fixture
        .attempt(
            Direction::Pull,
            &baseline,
            &[Resolution {
                rel_path: "a.txt".into(),
                action: ResolutionAction::UseRemote,
            }],
        )
        .await
        .unwrap();
    assert!(outcome.pulled.contains(&"a.txt".to_string()));
    assert_eq!(fixture.read("a.txt"), "v2-remote");
}

#[tokio::test]
async fn keep_both_publishes_the_local_copy_under_a_conflict_name() {
    let fixture = Fixture::new();
    fixture.write("notes.md", "v1");
    let pushed = fixture.attempt(Direction::Push, &[], &[]).await.unwrap();
    let baseline = Fixture::baseline_from(&pushed);

    fixture.write("notes.md", "local-edit");
    publish_remote(&fixture, "notes.md", b"remote-edit").await;
    let outcome = fixture
        .attempt(
            Direction::Push,
            &baseline,
            &[Resolution {
                rel_path: "notes.md".into(),
                action: ResolutionAction::KeepBoth,
            }],
        )
        .await
        .unwrap();

    assert_eq!(outcome.conflict_copies.len(), 1);
    let copy = &outcome.conflict_copies[0];
    assert!(copy.contains(".conflict-"), "{copy}");
    let store = Store::Memory(&fixture.store);
    let manifest = store
        .load_manifest(&fixture.key, VAULT_ID, &fixture.root.id)
        .await
        .unwrap()
        .unwrap()
        .0;
    assert!(manifest.files.contains_key(copy));
    assert!(manifest.files.contains_key("notes.md"));
}

#[tokio::test]
async fn a_stale_publication_is_refused_instead_of_overwritten() {
    let fixture = Fixture::new();
    fixture.write("a.txt", "one");
    fixture.attempt(Direction::Push, &[], &[]).await.unwrap();

    let store = Store::Memory(&fixture.store);
    let (manifest, etag) = store
        .load_manifest(&fixture.key, VAULT_ID, &fixture.root.id)
        .await
        .unwrap()
        .unwrap();
    // Another device publishes between our read and our write.
    fixture
        .store
        .bump_elsewhere(&manifest_path(VAULT_ID, &fixture.root.id))
        .await;

    let published = store
        .save_manifest(
            &fixture.key,
            VAULT_ID,
            &fixture.root.id,
            &manifest,
            etag.as_deref(),
        )
        .await
        .unwrap();
    assert!(!published, "a stale ETag must not be accepted");
}

#[tokio::test]
async fn a_remote_deletion_parks_the_file_instead_of_destroying_it() {
    let fixture = Fixture::new();
    fixture.write("a.txt", "alpha");
    let pushed = fixture.attempt(Direction::Push, &[], &[]).await.unwrap();
    let baseline = Fixture::baseline_from(&pushed);

    // Publish an empty manifest, as another device deleting the file would.
    let store = Store::Memory(&fixture.store);
    let (mut manifest, etag) = store
        .load_manifest(&fixture.key, VAULT_ID, &fixture.root.id)
        .await
        .unwrap()
        .unwrap();
    manifest.files.clear();
    store
        .save_manifest(
            &fixture.key,
            VAULT_ID,
            &fixture.root.id,
            &manifest,
            etag.as_deref(),
        )
        .await
        .unwrap();

    let outcome = fixture
        .attempt(Direction::Pull, &baseline, &[])
        .await
        .unwrap();
    assert_eq!(outcome.removed_local, vec!["a.txt"]);
    assert!(!fixture.project.path().join("a.txt").exists());
    let parked = Path::new(&outcome.quarantine_dir);
    assert!(parked.exists(), "quarantine directory missing");
}

/// The point of the whole feature: a machine that never had the project reads
/// what the first one published. Both derive the same remote id from the name
/// they share, even though their own row ids differ.
#[tokio::test]
async fn another_device_pulls_what_this_one_published() {
    let (_, key) = create_vault("password", VAULT_ID).unwrap();
    let store = std::sync::Arc::new(MemoryStore::new());
    let logical = crate::workspace_identity::logical_project_id("Pi Desktop");
    let remote = crate::workspace_identity::remote_root_id(&logical, "");

    let device_a = Fixture::sharing(store.clone(), key.clone(), "root-a", &remote);
    device_a.write("src/main.rs", "fn main() {}");
    let pushed = device_a.attempt(Direction::Push, &[], &[]).await.unwrap();
    assert_eq!(pushed.pushed, vec!["src/main.rs"]);

    let device_b = Fixture::sharing(store, key, "root-b", &remote);
    assert_ne!(device_a.root.id, device_b.root.id);
    let pulled = device_b.attempt(Direction::Pull, &[], &[]).await.unwrap();
    assert_eq!(pulled.pulled, vec!["src/main.rs"]);
    assert_eq!(device_b.read("src/main.rs"), "fn main() {}");
    assert!(!device_a.project.path().join("missing.rs").exists());
}

#[tokio::test]
async fn a_local_deletion_reaches_the_vault_on_the_next_push() {
    let fixture = Fixture::new();
    fixture.write("keep.txt", "keep");
    fixture.write("gone.txt", "gone");
    let pushed = fixture.attempt(Direction::Push, &[], &[]).await.unwrap();
    let baseline = Fixture::baseline_from(&pushed);

    std::fs::remove_file(fixture.project.path().join("gone.txt")).unwrap();
    let second = fixture
        .attempt(Direction::Push, &baseline, &[])
        .await
        .unwrap();

    assert_eq!(second.removed_remote, vec!["gone.txt"]);
    let store = Store::Memory(&fixture.store);
    let manifest = store
        .load_manifest(&fixture.key, VAULT_ID, &fixture.root.id)
        .await
        .unwrap()
        .unwrap()
        .0;
    assert!(!manifest.files.contains_key("gone.txt"));
    assert!(manifest.files.contains_key("keep.txt"));
}

#[tokio::test]
async fn pushing_an_unchanged_tree_does_not_republish() {
    let fixture = Fixture::new();
    fixture.write("a.txt", "alpha");
    let first = fixture.attempt(Direction::Push, &[], &[]).await.unwrap();
    let baseline = Fixture::baseline_from(&first);

    let second = fixture
        .attempt(Direction::Push, &baseline, &[])
        .await
        .unwrap();

    assert!(second.pushed.is_empty(), "{:?}", second.pushed);
    assert!(second.removed_remote.is_empty());
    assert_eq!(second.revision, first.revision);
}

/// Transfers now run a few at a time. The run must still report them in plan
/// order and publish one manifest containing every file, so this pins the whole
/// path for more files than the concurrency limit.
#[tokio::test]
async fn a_large_push_publishes_every_file_in_plan_order() {
    let fixture = Fixture::new();
    let mut names = Vec::new();
    for index in 0..40 {
        let name = format!("dir{:02}/file{:02}.txt", index % 5, index);
        fixture.write(&name, &format!("body {index}"));
        names.push(name);
    }
    names.sort();

    let outcome = fixture.attempt(Direction::Push, &[], &[]).await.unwrap();

    assert_eq!(outcome.pushed, names, "reported order must follow the plan");
    assert_eq!(Fixture::baseline_from(&outcome).len(), 40);
    let store = Store::Memory(&fixture.store);
    let manifest = store
        .load_manifest(&fixture.key, VAULT_ID, &fixture.root.id)
        .await
        .unwrap()
        .unwrap()
        .0;
    assert_eq!(manifest.files.len(), 40);
    assert!(manifest.files.contains_key("dir00/file00.txt"));
    assert!(manifest.files.contains_key("dir04/file39.txt"));
}

/// A transfer that fails still fails the run: the manifest is only replaced
/// once every object is published, so a half-published tree is never visible to
/// another device.
#[cfg(unix)]
#[tokio::test]
async fn a_failed_transfer_leaves_the_manifest_unpublished() {
    use std::os::unix::fs::PermissionsExt;

    let fixture = Fixture::new();
    fixture.write("readable.txt", "alpha");
    fixture.write("locked.txt", "beta");
    let locked = fixture.project.path().join("locked.txt");
    let original = std::fs::metadata(&locked).unwrap().permissions();
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();

    let error = fixture
        .attempt(Direction::Push, &[], &[])
        .await
        .unwrap_err();
    std::fs::set_permissions(&locked, original).unwrap();

    assert!(error.to_string().contains("SYNC_WORKSPACE_IO"), "{error}");
    let store = Store::Memory(&fixture.store);
    assert!(
        store
            .load_manifest(&fixture.key, VAULT_ID, &fixture.root.id)
            .await
            .unwrap()
            .is_none(),
        "a failed run must not publish a manifest"
    );
}
