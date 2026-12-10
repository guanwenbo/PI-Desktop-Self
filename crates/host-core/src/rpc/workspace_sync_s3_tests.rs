//! `syncWorkspace.*` against a real backend, through the handlers the renderer
//! actually calls.
//!
//! The unit tests cover the rules and the HTTP tests cover the wire, but the
//! user path is the RPC surface: enable a folder, push, and on the other machine
//! list what the vault holds, adopt it, and pull. That whole sequence runs here
//! over the same in-process S3 subset the transport tests serve, with two
//! independent data directories standing in for two machines.

use std::path::Path;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::Mutex;

use super::workspace_sync_rpc;
use crate::config_sync::engine::tests::{configure_test_device, run_in_isolated_process};
use crate::config_sync::fixture;
use crate::state::AppState;

async fn call(
    state: Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, anyhow::Error> {
    workspace_sync_rpc::handle(state, method, params)
        .await
        .map_err(|error| anyhow::anyhow!("{}", error.message))
}

fn write(root: &Path, rel: &str, content: &str) {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    std::fs::write(path, content).unwrap();
}

/// One machine: its own data directory (the app's storage) and its own project
/// folder (what the user asked to sync). They are separate on purpose — a real
/// user's project is never the data directory.
struct Machine {
    /// Held so the data directory outlives the state that reads it.
    _data: tempfile::TempDir,
    folder: tempfile::TempDir,
    state: Arc<Mutex<AppState>>,
}

impl Machine {
    async fn new(endpoint: &str) -> Self {
        let data = tempfile::tempdir().unwrap();
        let folder = tempfile::tempdir().unwrap();
        let state = configure_test_device(data.path(), endpoint).await.unwrap();
        Self {
            _data: data,
            folder,
            state,
        }
    }

    fn project_id(&self) -> i64 {
        self.state
            .try_lock()
            .unwrap()
            .db
            .ensure_project(self.folder.path().to_str().unwrap(), false)
            .unwrap()
    }

    fn write(&self, rel: &str, content: &str) {
        write(self.folder.path(), rel, content);
    }

    fn read(&self, rel: &str) -> String {
        std::fs::read_to_string(self.folder.path().join(rel)).unwrap()
    }

    fn exists(&self, rel: &str) -> bool {
        self.folder.path().join(rel).is_file()
    }

    async fn call(&self, method: &str, params: Value) -> Value {
        call(self.state.clone(), method, params).await.unwrap()
    }

    async fn enable(&self, project_id: i64) -> String {
        let root = self
            .call(
                "syncWorkspace.roots.set",
                json!({ "projectId": project_id, "scope": "", "enabled": true }),
            )
            .await;
        root["root"]["remoteId"].as_str().unwrap().to_string()
    }

    async fn run(&self, project_id: i64, direction: &str) -> Value {
        self.call(
            "syncWorkspace.run",
            json!({ "projectId": project_id, "scope": "", "direction": direction }),
        )
        .await
    }
}

#[tokio::test]
async fn a_second_machine_restores_the_project_through_the_rpc_surface() {
    if run_in_isolated_process(
        "rpc::workspace_sync_s3_tests::a_second_machine_restores_the_project_through_the_rpc_surface",
    )
    .unwrap()
    {
        return;
    }

    let fixture = fixture(false).await;
    let a = Machine::new(&fixture.endpoint).await;
    let b = Machine::new(&fixture.endpoint).await;

    // Machine A: register the folder, enable it, then push.
    let project_a = a.project_id();
    a.write("notes.md", "hello");
    a.write("src/main.rs", "fn main() {}");
    let remote_id = a.enable(project_a).await;
    assert!(!remote_id.is_empty());

    let pushed = a.run(project_a, "push").await;
    assert_eq!(pushed["pushed"], json!(["notes.md", "src/main.rs"]));
    assert_eq!(pushed["revision"], json!(1));

    // Machine B has nothing yet, but the vault lists what A published.
    let listed = b.call("syncWorkspace.remoteList", json!({})).await;
    let entries = listed["roots"].as_array().unwrap();
    assert_eq!(entries.len(), 1, "{listed}");
    assert_eq!(entries[0]["root"]["remoteId"], json!(remote_id));
    assert_eq!(entries[0]["root"]["files"], json!(2));
    assert!(
        entries[0]["projectId"].is_null(),
        "nothing on B maps this root yet: {listed}"
    );

    // B restores into a folder with a different name; adoption is by remote id,
    // not by name, so the two directories never have to match.
    let adopted = b
        .call(
            "syncWorkspace.adopt",
            json!({
                "path": b.folder.path().to_str().unwrap(),
                "remoteId": remote_id,
                "scope": "",
            }),
        )
        .await;
    let project_b = adopted["projectId"].as_i64().unwrap();
    assert_eq!(adopted["root"]["remoteId"], json!(remote_id));

    // Adopting alone must not write files; the listing still shows work to do.
    assert!(!b.exists("notes.md"));
    let changes = b
        .call("syncWorkspace.changes", json!({ "projectId": project_b }))
        .await;
    let rows = changes["roots"].as_array().unwrap();
    assert_eq!(rows.len(), 1, "{changes}");
    assert_eq!(rows[0]["offline"], json!(false), "the vault is unlocked");
    assert_eq!(rows[0]["blocked"], json!(false));

    let pulled = b.run(project_b, "pull").await;
    assert_eq!(pulled["pulled"], json!(["notes.md", "src/main.rs"]));
    assert_eq!(b.read("notes.md"), "hello");
    assert_eq!(b.read("src/main.rs"), "fn main() {}");

    // The listing now maps the root to B's project, so the panel can stop
    // offering it as something to restore.
    let listed_again = b.call("syncWorkspace.remoteList", json!({})).await;
    assert_eq!(listed_again["roots"][0]["projectId"], json!(project_b));
}

/// A push from a second machine that already pulled must not look like a
/// conflict: the ledger the pull wrote is what makes it a no-op.
#[tokio::test]
async fn a_pull_then_push_is_not_reported_as_a_conflict() {
    if run_in_isolated_process(
        "rpc::workspace_sync_s3_tests::a_pull_then_push_is_not_reported_as_a_conflict",
    )
    .unwrap()
    {
        return;
    }
    let fixture = fixture(false).await;
    let a = Machine::new(&fixture.endpoint).await;
    let b = Machine::new(&fixture.endpoint).await;

    let project_a = a.project_id();
    a.write("a.txt", "alpha");
    let remote_id = a.enable(project_a).await;
    a.run(project_a, "push").await;

    let project_b = b
        .call(
            "syncWorkspace.adopt",
            json!({
                "path": b.folder.path().to_str().unwrap(),
                "remoteId": remote_id,
                "scope": "",
            }),
        )
        .await["projectId"]
        .as_i64()
        .unwrap();
    b.run(project_b, "pull").await;

    // B pushes back what it just pulled: nothing to send, and no conflict.
    let pushed = b.run(project_b, "push").await;
    assert_eq!(pushed["pushed"], json!([]));
    assert_eq!(pushed["removedRemote"], json!([]));

    // ... and it is not reported as blocked either.
    let changes = b
        .call("syncWorkspace.changes", json!({ "projectId": project_b }))
        .await;
    assert_eq!(changes["roots"][0]["blocked"], json!(false), "{changes}");
}
