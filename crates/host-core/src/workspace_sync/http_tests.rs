//! Workspace sync over the real HTTP transport.
//!
//! `run_tests` proves the logic against `MemoryStore`. That is not enough for
//! the part users actually hit first: the manifest and the vault index are
//! published with conditional writes, and a backend that refuses those headers
//! (Aliyun OSS answers `400 NotImplemented`) has to fall back to a lease. Both
//! modes are exercised here against the same in-process S3 subset the transport
//! tests use, including signature verification, ETags, and refusals — so an ETag
//! that does not round-trip, or a listing that silently fails to publish, fails
//! a test instead of a user's first cross-device pull.

use crate::config_sync::{
    create_vault, fixture, S3Config, S3Transport, VaultAccess, VaultKey, WriteCompat,
};

use super::apply::{quarantine_root, run, Direction, Resolution, RunOutcome, RunRequest};
use super::remote::{index_path, publish_index_entry, IndexEntry, Store};
use super::roots::BaselineFile;
use super::{scan_root, ScanLimits, SyncRoot};

const VAULT_ID: &str = "vault-http";
const PREFIX: &str = "vault-http-prefix";

fn config(endpoint: &str, write_compat: WriteCompat) -> S3Config {
    S3Config {
        endpoint: endpoint.into(),
        region: "us-east-1".into(),
        bucket: "fixture-bucket".into(),
        access_key_id: "fixture-access".into(),
        secret_access_key: "fixture-secret".into(),
        session_token: None,
        prefix: PREFIX.into(),
        path_style: true,
        allow_insecure_http: true,
        write_compat,
    }
}

/// One machine: its own project directory, its own data directory, its own
/// transport, and the remote id both machines derived from the project name.
struct Device {
    project: tempfile::TempDir,
    data: tempfile::TempDir,
    config: S3Config,
    key: VaultKey,
    device_id: String,
    root: SyncRoot,
}

impl Device {
    fn new(
        endpoint: &str,
        write_compat: WriteCompat,
        key: &VaultKey,
        root_id: &str,
        remote_id: &str,
        device_id: &str,
    ) -> Self {
        Self {
            project: tempfile::tempdir().unwrap(),
            data: tempfile::tempdir().unwrap(),
            config: config(endpoint, write_compat),
            key: key.clone(),
            device_id: device_id.into(),
            root: SyncRoot {
                id: root_id.into(),
                project_id: 1,
                rel_scope: String::new(),
                enabled: true,
                remote_id: remote_id.into(),
            },
        }
    }

    fn access(&self) -> VaultAccess {
        VaultAccess {
            transport: S3Transport::new(&self.config).unwrap(),
            key: self.key.clone(),
            vault_id: VAULT_ID.into(),
            device_id: self.device_id.clone(),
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
    ) -> anyhow::Result<RunOutcome> {
        let access = self.access();
        let store = Store::Vault(&access);
        let limits = ScanLimits::default();
        let scan = scan_root(self.project.path(), "", &limits)?;
        let quarantine = quarantine_root(self.data.path());
        run(RunRequest {
            store: &store,
            key: &access.key,
            vault_id: VAULT_ID,
            device_id: &self.device_id,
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

    /// Publish this machine's root into the shared vault index.
    async fn publish_index(&self, files: i64) -> anyhow::Result<()> {
        let access = self.access();
        let store = Store::Vault(&access);
        publish_index_entry(
            &store,
            &access.key,
            VAULT_ID,
            IndexEntry {
                remote_id: self.root.remote_id.clone(),
                logical_id: "pi-desktop".into(),
                display_name: format!("Pi Desktop ({})", self.root.remote_id),
                scope: self.root.rel_scope.clone(),
                files,
                bytes: files * 5,
                updated_at: crate::config_sync::now_ts(),
                device_id: self.device_id.clone(),
            },
        )
        .await
    }

    async fn listed_remotes(&self) -> Vec<IndexEntry> {
        let access = self.access();
        let store = Store::Vault(&access);
        let (index, _) = store
            .load_index(&access.key, VAULT_ID)
            .await
            .unwrap()
            .expect("the vault index must be readable from a second machine");
        index.roots
    }

    fn baseline_from(outcome: &RunOutcome) -> Vec<BaselineFile> {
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

fn remote_id() -> String {
    let logical = crate::workspace_identity::logical_project_id("Pi Desktop");
    crate::workspace_identity::remote_root_id(&logical, "")
}

async fn two_devices(write_compat: WriteCompat) -> anyhow::Result<()> {
    let fixture = fixture(false).await;
    let (_, key) = create_vault("password", VAULT_ID).unwrap();
    let remote = remote_id();

    let device_a = Device::new(
        &fixture.endpoint,
        write_compat,
        &key,
        "root-a",
        &remote,
        "dev-a",
    );
    device_a.write("src/main.rs", "fn main() {}");
    device_a.write("README.md", "hello");
    let pushed = device_a.attempt(Direction::Push, &[], &[]).await?;
    assert_eq!(pushed.pushed, vec!["README.md", "src/main.rs"]);
    device_a.publish_index(2).await?;

    // A second machine that never had the project: it learns the remote id from
    // the index, then pulls.
    let device_b = Device::new(
        &fixture.endpoint,
        write_compat,
        &key,
        "root-b",
        &remote,
        "dev-b",
    );
    let listed = device_b.listed_remotes().await;
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].remote_id, remote);
    assert_eq!(listed[0].files, 2);

    let pulled = device_b.attempt(Direction::Pull, &[], &[]).await?;
    assert_eq!(pulled.pulled, vec!["README.md", "src/main.rs"]);
    assert_eq!(device_b.read("src/main.rs"), "fn main() {}");
    assert_eq!(device_b.read("README.md"), "hello");
    Ok(())
}

/// The plain S3 path: conditional headers are honoured.
#[tokio::test]
async fn two_devices_share_a_project_over_http() {
    two_devices(WriteCompat::ConditionalHeaders).await.unwrap();
}

/// The Aliyun path: the same flow when the backend refuses `If-None-Match`
/// and `If-Match` outright and publication has to go through a lease.
#[tokio::test]
async fn two_devices_share_a_project_on_a_backend_without_conditional_writes() {
    two_devices(WriteCompat::OssExclusiveCreate).await.unwrap();
}

/// A second push on the lease path replaces the manifest it read, which is the
/// step that has to prove the ETag round-trips through the wire.
#[tokio::test]
async fn a_second_push_replaces_the_manifest_through_the_lease() {
    let fixture = fixture(false).await;
    let (_, key) = create_vault("password", VAULT_ID).unwrap();
    let remote = remote_id();
    let device = Device::new(
        &fixture.endpoint,
        WriteCompat::OssExclusiveCreate,
        &key,
        "root-a",
        &remote,
        "dev-a",
    );
    device.write("a.txt", "one");
    let first = device.attempt(Direction::Push, &[], &[]).await.unwrap();
    assert_eq!(first.revision, 1);
    let baseline = Device::baseline_from(&first);

    device.write("a.txt", "two");
    let second = device
        .attempt(Direction::Push, &baseline, &[])
        .await
        .unwrap();
    assert_eq!(second.pushed, vec!["a.txt"]);
    assert_eq!(second.revision, 2);

    // A device that never synced reads the replaced manifest.
    let other = Device::new(
        &fixture.endpoint,
        WriteCompat::OssExclusiveCreate,
        &key,
        "root-b",
        &remote,
        "dev-b",
    );
    other.attempt(Direction::Pull, &[], &[]).await.unwrap();
    assert_eq!(other.read("a.txt"), "two");
}

/// Both machines list their own roots in one index. A lost write here would
/// show the user an empty "restore a project" list, so it is asserted directly.
#[tokio::test]
async fn both_machines_share_one_index() {
    let fixture = fixture(false).await;
    let (_, key) = create_vault("password", VAULT_ID).unwrap();
    let whole = remote_id();
    let docs = crate::workspace_identity::remote_root_id(
        &crate::workspace_identity::logical_project_id("Pi Desktop"),
        "docs",
    );

    let device_a = Device::new(
        &fixture.endpoint,
        WriteCompat::ConditionalHeaders,
        &key,
        "root-a",
        &whole,
        "dev-a",
    );
    device_a.write("a.txt", "alpha");
    device_a.attempt(Direction::Push, &[], &[]).await.unwrap();
    device_a.publish_index(1).await.unwrap();

    let mut device_b = Device::new(
        &fixture.endpoint,
        WriteCompat::ConditionalHeaders,
        &key,
        "root-b",
        &docs,
        "dev-b",
    );
    device_b.root.rel_scope = "docs".into();
    device_b.write("docs/b.md", "beta");
    device_b.attempt(Direction::Push, &[], &[]).await.unwrap();
    device_b.publish_index(1).await.unwrap();

    let listed = device_a.listed_remotes().await;
    let remotes: Vec<&str> = listed
        .iter()
        .map(|entry| entry.remote_id.as_str())
        .collect();
    assert_eq!(remotes.len(), 2, "{remotes:?}");
    assert!(remotes.contains(&whole.as_str()));
    assert!(remotes.contains(&docs.as_str()));

    // The index lives at one path per vault, never per root.
    assert_eq!(index_path(VAULT_ID), format!("workspace/{VAULT_ID}/index"));
}
