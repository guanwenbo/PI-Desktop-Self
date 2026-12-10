//! The remote side of workspace file sync.
//!
//! Layout under the configured bucket prefix:
//!
//! ```text
//! workspace/<vaultId>/<rootId>/manifest
//! workspace/<vaultId>/<rootId>/objects/<objectId>
//! ```
//!
//! One manifest per root, one immutable object per file content. The manifest is
//! the single point of publication, so a push is atomic: prepare objects, then
//! replace the manifest with a compare-and-swap. A lost race is a refused write
//! (`false`), never a clobbered history — the same publication rule configuration
//! sync already uses.
//!
//! Everything crosses the wire encrypted with the configuration vault's key, so
//! project files inherit the encryption, password, and unlock state the user
//! already set up; there is no second secret to manage. Object ids are keyed
//! content identifiers, so the remote never learns a plaintext hash.

use std::collections::BTreeMap;

use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::config_sync::{self, VaultAccess, VaultKey};

pub(crate) const MANIFEST_FORMAT: &str = "pi-desktop-workspace-manifest";
const MANIFEST_VERSION: u32 = 1;
const MANIFEST_PURPOSE: &str = "workspace-manifest";
const OBJECT_PURPOSE: &str = "workspace-object";

/// One file as the remote remembers it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManifestEntry {
    pub size: i64,
    /// Plaintext SHA-256, hex. Used to verify a download and to decide whether
    /// two sides really hold the same bytes.
    pub digest: String,
    /// Keyed content id of the stored ciphertext.
    pub object: String,
}

/// The whole remote state of one root.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceManifest {
    pub format: String,
    pub version: u32,
    pub revision: u64,
    pub device_id: String,
    pub updated_at: String,
    #[serde(default)]
    pub files: BTreeMap<String, ManifestEntry>,
}

impl WorkspaceManifest {
    pub(crate) fn new(device_id: &str) -> Self {
        Self {
            format: MANIFEST_FORMAT.to_string(),
            version: MANIFEST_VERSION,
            revision: 0,
            device_id: device_id.to_string(),
            updated_at: config_sync::now_ts(),
            files: BTreeMap::new(),
        }
    }

    /// Validate a manifest that came off the wire before trusting its paths.
    pub(crate) fn validate(&self) -> Result<()> {
        if self.format != MANIFEST_FORMAT || self.version != MANIFEST_VERSION {
            bail!("SYNC_WORKSPACE_UNSUPPORTED: unrecognized remote manifest");
        }
        for (path, entry) in &self.files {
            if path.is_empty()
                || path.starts_with('/')
                || path.contains('\0')
                || path
                    .split('/')
                    .any(|segment| segment == ".." || segment.is_empty())
            {
                bail!("SYNC_WORKSPACE_UNSUPPORTED: remote manifest holds an unsafe path");
            }
            if entry.object.is_empty() || entry.size < 0 || entry.digest.is_empty() {
                bail!("SYNC_WORKSPACE_UNSUPPORTED: remote manifest holds an invalid entry");
            }
        }
        Ok(())
    }
}

/// How a root is stored. The vault implementation is the real one; the memory
/// implementation exists so push, pull, and conflict handling can be tested
/// end-to-end without a network or a bucket.
pub(crate) enum Store<'a> {
    Vault(&'a VaultAccess),
    #[cfg(test)]
    Memory(&'a MemoryStore),
}

impl Store<'_> {
    async fn read(&self, relative: &str) -> Result<Option<(Vec<u8>, Option<String>)>> {
        match self {
            Self::Vault(access) => access.transport.get(relative).await,
            #[cfg(test)]
            Self::Memory(memory) => Ok(memory.read(relative).await),
        }
    }

    async fn create(&self, relative: &str, body: Vec<u8>) -> Result<bool> {
        match self {
            Self::Vault(access) => access.transport.put_if_none(relative, body).await,
            #[cfg(test)]
            Self::Memory(memory) => Ok(memory.create(relative, body).await),
        }
    }

    async fn replace(&self, relative: &str, etag: &str, body: Vec<u8>) -> Result<bool> {
        match self {
            Self::Vault(access) => access.transport.put_if_match(relative, etag, body).await,
            #[cfg(test)]
            Self::Memory(memory) => Ok(memory.replace(relative, etag, body).await),
        }
    }

    /// Load a root's manifest with the ETag the next publication must match.
    pub(crate) async fn load_manifest(
        &self,
        key: &VaultKey,
        vault_id: &str,
        root_id: &str,
    ) -> Result<Option<(WorkspaceManifest, Option<String>)>> {
        let path = manifest_path(vault_id, root_id);
        let Some((bytes, etag)) = self.read(&path).await? else {
            return Ok(None);
        };
        let plain = config_sync::decrypt_object(key, MANIFEST_PURPOSE, vault_id, &bytes)?;
        let manifest: WorkspaceManifest = serde_json::from_slice(&plain).map_err(|_| {
            anyhow::anyhow!("SYNC_WORKSPACE_UNSUPPORTED: malformed remote manifest")
        })?;
        manifest.validate()?;
        Ok(Some((manifest, etag)))
    }

    /// Publish a manifest. `etag` is `None` for the first publication of a root,
    /// which must then not already exist. `false` means another device won the
    /// race and the caller has to re-plan instead of overwriting.
    pub(crate) async fn save_manifest(
        &self,
        key: &VaultKey,
        vault_id: &str,
        root_id: &str,
        manifest: &WorkspaceManifest,
        etag: Option<&str>,
    ) -> Result<bool> {
        let plain = serde_json::to_vec(manifest)?;
        let body = config_sync::encrypt_object(key, MANIFEST_PURPOSE, vault_id, &plain)?;
        let path = manifest_path(vault_id, root_id);
        match etag {
            Some(etag) => self.replace(&path, etag, body).await,
            None => self.create(&path, body).await,
        }
    }

    /// Store one file's bytes. Returns the id, digest, and ciphertext length.
    /// Uploading an object that already exists is a no-op, so a retried push
    /// costs a request and nothing else.
    pub(crate) async fn put_object(
        &self,
        key: &VaultKey,
        vault_id: &str,
        root_id: &str,
        plaintext: &[u8],
    ) -> Result<ManifestEntry> {
        let object = config_sync::object_id(key, plaintext);
        let body = config_sync::encrypt_object(key, OBJECT_PURPOSE, vault_id, plaintext)?;
        let path = object_path(vault_id, root_id, &object);
        if self.read(&path).await?.is_none() {
            self.create(&path, body).await?;
        }
        Ok(ManifestEntry {
            size: plaintext.len() as i64,
            digest: digest_hex(plaintext),
            object,
        })
    }

    /// Fetch one object and prove it holds the bytes the manifest promised.
    pub(crate) async fn get_object(
        &self,
        key: &VaultKey,
        vault_id: &str,
        root_id: &str,
        entry: &ManifestEntry,
    ) -> Result<Vec<u8>> {
        let path = object_path(vault_id, root_id, &entry.object);
        let Some((bytes, _)) = self.read(&path).await? else {
            bail!("SYNC_WORKSPACE_REMOTE: remote object is missing");
        };
        let plain = config_sync::decrypt_object(key, OBJECT_PURPOSE, vault_id, &bytes)?;
        if digest_hex(&plain) != entry.digest || plain.len() as i64 != entry.size {
            bail!("SYNC_WORKSPACE_REMOTE: remote object failed verification");
        }
        Ok(plain)
    }
}

pub(crate) fn manifest_path(vault_id: &str, root_id: &str) -> String {
    format!("workspace/{vault_id}/{root_id}/manifest")
}

pub(crate) fn object_path(vault_id: &str, root_id: &str, object: &str) -> String {
    format!("workspace/{vault_id}/{root_id}/objects/{object}")
}

pub(crate) fn digest_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// In-memory stand-in for a bucket: opaque ciphertext plus a per-path version
/// counter that plays the role of a strong ETag and, like a real bucket, refuses
/// a conditional write whose version has moved.
#[cfg(test)]
#[derive(Default)]
pub(crate) struct MemoryStore {
    entries: tokio::sync::Mutex<BTreeMap<String, (Vec<u8>, u64)>>,
}

#[cfg(test)]
impl MemoryStore {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    async fn read(&self, path: &str) -> Option<(Vec<u8>, Option<String>)> {
        let guard = self.entries.lock().await;
        guard
            .get(path)
            .map(|(body, version)| (body.clone(), Some(format!("v{version}"))))
    }

    async fn create(&self, path: &str, body: Vec<u8>) -> bool {
        let mut guard = self.entries.lock().await;
        if guard.contains_key(path) {
            return false;
        }
        guard.insert(path.to_string(), (body, 1));
        true
    }

    async fn replace(&self, path: &str, etag: &str, body: Vec<u8>) -> bool {
        let mut guard = self.entries.lock().await;
        let Some((_, version)) = guard.get_mut(path) else {
            return false;
        };
        if format!("v{version}") != etag {
            return false;
        }
        *version += 1;
        let next = *version;
        guard.insert(path.to_string(), (body, next));
        true
    }

    /// Simulate another device publishing between a read and a write.
    pub(crate) async fn bump_elsewhere(&self, path: &str) {
        let mut guard = self.entries.lock().await;
        if let Some((_, version)) = guard.get_mut(path) {
            *version += 1;
        }
    }
}

/// The vault's own record of which projects it holds. Without it another device
/// only sees opaque directories and cannot offer to restore one.
pub(crate) const INDEX_FORMAT: &str = "pi-desktop-workspace-index";
const INDEX_VERSION: u32 = 1;
const INDEX_PURPOSE: &str = "workspace-index";

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IndexEntry {
    pub remote_id: String,
    pub logical_id: String,
    pub display_name: String,
    pub scope: String,
    pub files: i64,
    pub bytes: i64,
    pub updated_at: String,
    pub device_id: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceIndex {
    pub format: String,
    pub version: u32,
    #[serde(default)]
    pub roots: Vec<IndexEntry>,
}

impl WorkspaceIndex {
    fn new() -> Self {
        Self {
            format: INDEX_FORMAT.to_string(),
            version: INDEX_VERSION,
            roots: Vec::new(),
        }
    }

    fn upsert(&mut self, entry: IndexEntry) {
        self.roots.retain(|held| held.remote_id != entry.remote_id);
        self.roots.push(entry);
        self.roots.sort_by(|left, right| {
            left.display_name
                .cmp(&right.display_name)
                .then(left.scope.cmp(&right.scope))
        });
    }
}

pub(crate) fn index_path(vault_id: &str) -> String {
    format!("workspace/{vault_id}/index")
}

impl Store<'_> {
    /// Read the vault index with the ETag its next publication must match.
    pub(crate) async fn load_index(
        &self,
        key: &VaultKey,
        vault_id: &str,
    ) -> Result<Option<(WorkspaceIndex, Option<String>)>> {
        let path = index_path(vault_id);
        let Some((bytes, etag)) = self.read(&path).await? else {
            return Ok(None);
        };
        let plain = config_sync::decrypt_object(key, INDEX_PURPOSE, vault_id, &bytes)?;
        let index: WorkspaceIndex = serde_json::from_slice(&plain).map_err(|_| {
            anyhow::anyhow!("SYNC_WORKSPACE_UNSUPPORTED: malformed workspace index")
        })?;
        if index.format != INDEX_FORMAT {
            anyhow::bail!("SYNC_WORKSPACE_UNSUPPORTED: unexpected workspace index format");
        }
        Ok(Some((index, etag)))
    }

    async fn save_index(
        &self,
        key: &VaultKey,
        vault_id: &str,
        index: &WorkspaceIndex,
        etag: Option<&str>,
    ) -> Result<bool> {
        let plain = serde_json::to_vec(index)?;
        let body = config_sync::encrypt_object(key, INDEX_PURPOSE, vault_id, &plain)?;
        let path = index_path(vault_id);
        match etag {
            Some(etag) => self.replace(&path, etag, body).await,
            None => self.create(&path, body).await,
        }
    }
}

/// Record one published root in the vault index. The manifest is still the
/// source of truth for the files, so a lost index race is retried and then
/// reported rather than silently leaving the listing wrong.
pub(crate) async fn publish_index_entry(
    store: &Store<'_>,
    key: &VaultKey,
    vault_id: &str,
    entry: IndexEntry,
) -> Result<()> {
    for _ in 0..3 {
        let (mut index, etag) = match store.load_index(key, vault_id).await? {
            Some((index, etag)) => (index, etag),
            None => (WorkspaceIndex::new(), None),
        };
        index.upsert(entry.clone());
        if store
            .save_index(key, vault_id, &index, etag.as_deref())
            .await?
        {
            return Ok(());
        }
    }
    anyhow::bail!("SYNC_WORKSPACE_CAS_LOST: the workspace index kept changing")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config_sync::create_vault;

    const VAULT_ID: &str = "vault-index";

    fn entry(remote_id: &str, name: &str, files: i64) -> IndexEntry {
        IndexEntry {
            remote_id: remote_id.into(),
            logical_id: crate::workspace_identity::logical_project_id(name),
            display_name: name.into(),
            scope: String::new(),
            files,
            bytes: files * 10,
            updated_at: config_sync::now_ts(),
            device_id: "device-aaaa-bbbb".into(),
        }
    }

    #[tokio::test]
    async fn the_index_lists_every_root_sorted_by_name() {
        let (_, key) = create_vault("password", VAULT_ID).unwrap();
        let memory = MemoryStore::new();
        let store = Store::Memory(&memory);

        publish_index_entry(&store, &key, VAULT_ID, entry("r-zeta", "zeta", 2))
            .await
            .unwrap();
        publish_index_entry(&store, &key, VAULT_ID, entry("r-alpha", "alpha", 1))
            .await
            .unwrap();

        let (index, etag) = store.load_index(&key, VAULT_ID).await.unwrap().unwrap();
        assert!(etag.is_some());
        let names: Vec<&str> = index
            .roots
            .iter()
            .map(|root| root.display_name.as_str())
            .collect();
        assert_eq!(names, vec!["alpha", "zeta"]);
    }

    /// The index is shared by every device on the vault, so publishing one
    /// root must merge into what is already there instead of replacing it.
    #[tokio::test]
    async fn republishing_a_root_keeps_what_another_device_listed() {
        let (_, key) = create_vault("password", VAULT_ID).unwrap();
        let memory = MemoryStore::new();
        let store = Store::Memory(&memory);

        publish_index_entry(&store, &key, VAULT_ID, entry("r-1", "alpha", 1))
            .await
            .unwrap();
        // Another device lists its own root between our two pushes.
        let (mut index, etag) = store.load_index(&key, VAULT_ID).await.unwrap().unwrap();
        index.upsert(entry("r-2", "beta", 4));
        assert!(store
            .save_index(&key, VAULT_ID, &index, etag.as_deref())
            .await
            .unwrap());

        publish_index_entry(&store, &key, VAULT_ID, entry("r-1", "alpha", 9))
            .await
            .unwrap();

        let (index, _) = store.load_index(&key, VAULT_ID).await.unwrap().unwrap();
        assert_eq!(index.roots.len(), 2);
        assert_eq!(index.roots[0].remote_id, "r-1");
        assert_eq!(index.roots[0].files, 9, "our own counts must be refreshed");
        assert_eq!(index.roots[1].remote_id, "r-2");
    }

    #[tokio::test]
    async fn an_unrecognized_index_is_refused_instead_of_trusted() {
        let (_, key) = create_vault("password", VAULT_ID).unwrap();
        let memory = MemoryStore::new();
        let store = Store::Memory(&memory);
        let bogus = br#"{"format":"something-else","version":1,"roots":[]}"#.to_vec();
        let body = config_sync::encrypt_object(&key, INDEX_PURPOSE, VAULT_ID, &bogus).unwrap();
        assert!(memory.create(&index_path(VAULT_ID), body).await);

        let error = store
            .load_index(&key, VAULT_ID)
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("SYNC_WORKSPACE_UNSUPPORTED"), "{error}");
    }
}
