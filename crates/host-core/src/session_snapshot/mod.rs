//! Session snapshots — a bounded, encrypted summary of a conversation that can
//! cross devices.
//!
//! A full transcript is gigabytes on a working machine and one session can be
//! 560 MB, so it is not the unit of transfer. What travels is what a person
//! actually needs on the other device: the newest model-generated summary when
//! one exists (a `compaction` line — reusing it costs nothing), otherwise the
//! first user prompt plus the newest 20 messages, with images, thinking, and
//! tool arguments/results dropped.
//!
//! This is a snapshot, not a backup: the other device gets a readable session it
//! can continue from as a *new* session, and the original transcript never
//! leaves this machine.
//!
//! Layout under the vault prefix:
//!
//! ```text
//! sessions/<vaultId>/index              encrypted index, one CAS publication
//! sessions/<vaultId>/objects/<objectId> immutable encrypted snapshots
//! ```

use std::collections::BTreeMap;
use std::path::Path;

use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::config_sync::{self, VaultAccess};
use crate::db::{ms_to_ts, now_ms, Database};
use crate::sessions::{self, SessionSummary};
use crate::transcripts::{self, MessageRecord};

pub(crate) const INDEX_FORMAT: &str = "pi-desktop-session-snapshot-index";
pub(crate) const SNAPSHOT_FORMAT: &str = "pi-desktop-session-snapshot";
const FORMAT_VERSION: u32 = 1;
const INDEX_PURPOSE: &str = "sessions-index";
const SNAPSHOT_PURPOSE: &str = "sessions-snapshot";

/// Newest messages carried by one snapshot.
pub(crate) const TAIL_MESSAGES: usize = 20;
/// Longest text kept from one message, in bytes.
const MESSAGE_TEXT_LIMIT: usize = 4096;
/// Longest summary kept, in bytes.
const SUMMARY_LIMIT: usize = 6144;

/// One session as the remote index remembers it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IndexEntry {
    pub object: String,
    pub title: String,
    pub message_count: i64,
    pub updated_at: String,
    pub device_id: String,
    /// The session's MoA model-group override when it was published; absent for
    /// snapshots and sessions written before the field existed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moa_group_id: Option<String>,
}

/// The remote index of published snapshots.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SnapshotIndex {
    pub format: String,
    pub version: u32,
    pub updated_at: String,
    #[serde(default)]
    pub sessions: BTreeMap<String, IndexEntry>,
}

impl SnapshotIndex {
    fn empty() -> Self {
        Self {
            format: INDEX_FORMAT.to_string(),
            version: FORMAT_VERSION,
            updated_at: config_sync::now_ts(),
            sessions: BTreeMap::new(),
        }
    }
}

/// Which summary a snapshot carries, and why.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SummarySource {
    /// Reused from a `compaction` checkpoint: free.
    Compaction,
    /// First user prompt plus a message count: no model call.
    HeadTail,
    /// The session is short enough that the tail is the whole story.
    None,
}

/// One carried message, already trimmed.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SnapshotMessage {
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default)]
    pub is_error: bool,
    pub text: String,
    pub created_at: String,
}

/// The snapshot document.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionSnapshot {
    pub format: String,
    pub version: u32,
    pub session_id: String,
    pub title: String,
    pub message_count: i64,
    /// The publishing session's MoA model-group override; absent reads as
    /// "follow the local default" (a group id is device-local configuration).
    #[serde(default)]
    pub moa_group_id: Option<String>,
    pub summary_source: SummarySource,
    pub summary: String,
    pub tail: Vec<SnapshotMessage>,
    pub dropped_images: i64,
    pub dropped_tool_results: i64,
    pub device_id: String,
    pub created_at: String,
}

/// What a publish run did.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublishOutcome {
    pub published: Vec<String>,
    pub unchanged: Vec<String>,
}

/// What the other device sees in the index.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteSnapshot {
    pub session_id: String,
    pub title: String,
    pub message_count: i64,
    /// The publishing device's MoA model-group override; absent means the
    /// snapshot was published without one, or by a build that predates it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moa_group_id: Option<String>,
    pub updated_at: String,
    pub device_id: String,
    pub imported: bool,
}

fn index_path(vault_id: &str) -> String {
    format!("sessions/{vault_id}/index")
}

fn object_path(vault_id: &str, object: &str) -> String {
    format!("sessions/{vault_id}/objects/{object}")
}

async fn load_index(access: &VaultAccess) -> Result<Option<(SnapshotIndex, Option<String>)>> {
    let Some((bytes, etag)) = access.transport.get(&index_path(&access.vault_id)).await? else {
        return Ok(None);
    };
    let plain = config_sync::decrypt_object(&access.key, INDEX_PURPOSE, &access.vault_id, &bytes)?;
    let index: SnapshotIndex = serde_json::from_slice(&plain)
        .map_err(|_| anyhow::anyhow!("SYNC_SESSIONS_UNSUPPORTED: malformed session index"))?;
    if index.format != INDEX_FORMAT || index.version != FORMAT_VERSION {
        bail!("SYNC_SESSIONS_UNSUPPORTED: unrecognized session index");
    }
    Ok(Some((index, etag)))
}

/// Publish snapshots for every live session of this device.
///
/// A session whose message count and title already match the index is left
/// alone, so a repeated publish costs one index read.
pub(crate) async fn publish(
    access: &VaultAccess,
    sessions: &[SessionSummary],
    data_dir: &Path,
) -> Result<PublishOutcome> {
    let mut outcome = PublishOutcome::default();
    let (mut index, etag) = match load_index(access).await? {
        Some((index, etag)) => (index, etag),
        None => (SnapshotIndex::empty(), None),
    };

    for summary in sessions {
        if summary.message_count <= 0 {
            continue;
        }
        // A session whose transcript vanished between the listing and the read
        // is skipped; it must not fail the whole publication.
        let Ok(snapshot) = build(data_dir, summary, &access.device_id) else {
            continue;
        };
        let unchanged = index.sessions.get(&summary.id).is_some_and(|entry| {
            entry.message_count == snapshot.message_count
                && entry.title == snapshot.title
                && entry.moa_group_id == snapshot.moa_group_id
        });
        if unchanged {
            outcome.unchanged.push(summary.id.clone());
            continue;
        }
        let plain = serde_json::to_vec(&snapshot)?;
        let object = config_sync::object_id(&access.key, &plain);
        let path = object_path(&access.vault_id, &object);
        if access.transport.get(&path).await?.is_none() {
            let body = config_sync::encrypt_object(
                &access.key,
                SNAPSHOT_PURPOSE,
                &access.vault_id,
                &plain,
            )?;
            access.transport.put_if_none(&path, body).await?;
        }
        index.sessions.insert(
            summary.id.clone(),
            IndexEntry {
                object,
                title: summary.title.clone(),
                message_count: snapshot.message_count,
                updated_at: config_sync::now_ts(),
                device_id: access.device_id.clone(),
                moa_group_id: snapshot.moa_group_id.clone(),
            },
        );
        outcome.published.push(summary.id.clone());
    }

    if outcome.published.is_empty() {
        return Ok(outcome);
    }
    index.updated_at = config_sync::now_ts();
    let body = config_sync::encrypt_object(
        &access.key,
        INDEX_PURPOSE,
        &access.vault_id,
        &serde_json::to_vec(&index)?,
    )?;
    let path = index_path(&access.vault_id);
    let published = match etag.as_deref() {
        Some(etag) => access.transport.put_if_match(&path, etag, body).await?,
        None => access.transport.put_if_none(&path, body).await?,
    };
    if !published {
        bail!("SYNC_SESSIONS_CAS_LOST: another device published the index first; retry");
    }
    Ok(outcome)
}

/// List the sessions other devices published.
pub(crate) async fn list(
    access: &VaultAccess,
    local_sessions: &std::collections::HashSet<String>,
) -> Result<Vec<RemoteSnapshot>> {
    let Some((index, _)) = load_index(access).await? else {
        return Ok(Vec::new());
    };
    Ok(index
        .sessions
        .into_iter()
        .map(|(session_id, entry)| RemoteSnapshot {
            imported: local_sessions.contains(&session_id),
            session_id,
            title: entry.title,
            message_count: entry.message_count,
            moa_group_id: entry.moa_group_id,
            updated_at: entry.updated_at,
            device_id: entry.device_id,
        })
        .collect())
}

/// Fetch and decrypt one published snapshot. Never touches the database, so a
/// caller can run it outside the host state lock.
pub(crate) async fn fetch(access: &VaultAccess, session_id: &str) -> Result<SessionSnapshot> {
    let Some((index, _)) = load_index(access).await? else {
        bail!("SYNC_SESSIONS_NOT_FOUND: no snapshots are published");
    };
    let Some(entry) = index.sessions.get(session_id).cloned() else {
        bail!("SYNC_SESSIONS_NOT_FOUND: that snapshot is not published");
    };
    let Some((bytes, _)) = access
        .transport
        .get(&object_path(&access.vault_id, &entry.object))
        .await?
    else {
        bail!("SYNC_SESSIONS_NOT_FOUND: the snapshot object is missing");
    };
    let plain =
        config_sync::decrypt_object(&access.key, SNAPSHOT_PURPOSE, &access.vault_id, &bytes)?;
    let snapshot: SessionSnapshot = serde_json::from_slice(&plain)
        .map_err(|_| anyhow::anyhow!("SYNC_SESSIONS_UNSUPPORTED: malformed snapshot"))?;
    if snapshot.format != SNAPSHOT_FORMAT || snapshot.version != FORMAT_VERSION {
        bail!("SYNC_SESSIONS_UNSUPPORTED: unrecognized snapshot");
    }

    Ok(snapshot)
}

/// Apply a fetched snapshot as a new local session.
pub(crate) fn apply(db: &Database, data_dir: &Path, snapshot: &SessionSnapshot) -> Result<String> {
    let created =
        sessions::create_session(db, Some(snapshot_title(snapshot)), None, None, None, None)?;
    let created_at = ms_to_ts(now_ms());
    for (position, message) in snapshot.tail.iter().enumerate() {
        let blocks = if message.tool_name.is_some() {
            vec![json!({
                "type": "tool_call",
                "toolName": message.tool_name,
                "status": if message.is_error { "error" } else { "success" },
            })]
        } else {
            vec![json!({ "type": "text", "text": message.text })]
        };
        let record = MessageRecord {
            id: format!("snap-{}-{position}", created.id),
            role: message.role.clone(),
            tool_name: message.tool_name.clone(),
            is_error: message.is_error,
            blocks: Value::Array(blocks),
            meta: None,
            created_at: created_at.clone(),
        };
        transcripts::append_message(data_dir, &created.id, &created_at, &record)?;
    }
    Ok(created.id)
}

fn snapshot_title(snapshot: &SessionSnapshot) -> String {
    let base = snapshot.title.trim();
    if base.is_empty() {
        "Snapshot".to_string()
    } else {
        format!("{base} (snapshot)")
    }
}

/// Build one snapshot from a session's transcript.
pub(crate) fn build(
    data_dir: &Path,
    summary: &SessionSummary,
    device_id: &str,
) -> Result<SessionSnapshot> {
    let layout = crate::transcripts::layout::session_layout(data_dir, &summary.id)?;
    let total = layout.message_count();
    let start = total.saturating_sub(TAIL_MESSAGES);
    let read = transcripts::read_transcript_window_with_layout(
        data_dir,
        &summary.id,
        &layout,
        start,
        Some(TAIL_MESSAGES),
    )?;

    let mut dropped_images = 0i64;
    let mut dropped_tool_results = 0i64;
    let mut tail = Vec::new();
    for record in &read.messages {
        let (text, images, tool_results) = trim_blocks(&record.blocks, record.tool_name.as_deref());
        dropped_images += images;
        dropped_tool_results += tool_results;
        tail.push(SnapshotMessage {
            role: record.role.clone(),
            tool_name: record.tool_name.clone(),
            is_error: record.is_error,
            text,
            created_at: record.created_at.clone(),
        });
    }

    // The newest compaction summary is already model-generated; reuse it rather
    // than paying for another call.
    let (summary_source, summary_text) = match read.compactions.last() {
        Some(compaction) => (
            SummarySource::Compaction,
            truncate(&compaction.summary, SUMMARY_LIMIT),
        ),
        None if total > TAIL_MESSAGES => {
            // The first prompt lives outside the tail window, so read exactly one
            // message from the head rather than the whole file.
            let head = transcripts::read_transcript_window_with_layout(
                data_dir,
                &summary.id,
                &layout,
                0,
                Some(1),
            )
            .ok()
            .and_then(|head| {
                head.messages
                    .into_iter()
                    .find(|record| record.role == "user")
            })
            .map(|record| truncate(&plain_text(&record.blocks), MESSAGE_TEXT_LIMIT))
            .unwrap_or_default();
            let omitted = total.saturating_sub(read.messages.len());
            (
                SummarySource::HeadTail,
                format!(
                    "{head}\n\n({total} messages in total; {omitted} in the middle were not carried)"
                ),
            )
        }
        None => (SummarySource::None, String::new()),
    };

    Ok(SessionSnapshot {
        format: SNAPSHOT_FORMAT.to_string(),
        version: FORMAT_VERSION,
        session_id: summary.id.clone(),
        title: summary.title.clone(),
        message_count: total as i64,
        moa_group_id: summary.moa_group_id.clone(),
        summary_source,
        summary: summary_text,
        tail,
        dropped_images,
        dropped_tool_results,
        device_id: device_id.to_string(),
        created_at: config_sync::now_ts(),
    })
}

/// Flatten one message's blocks into display text, dropping what does not
/// travel: images, thinking, tool arguments, and tool results.
fn trim_blocks(blocks: &Value, tool_name: Option<&str>) -> (String, i64, i64) {
    let mut text = String::new();
    let mut images = 0i64;
    let mut tool_results = 0i64;
    let Some(blocks) = blocks.as_array() else {
        return (text, images, tool_results);
    };
    for block in blocks {
        match block.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(value) = block.get("text").and_then(Value::as_str) {
                    if !text.is_empty() {
                        text.push('\n');
                    }
                    text.push_str(value);
                }
            }
            Some("attachment") | Some("image") => images += 1,
            Some("tool_call") => {
                if block.get("result").is_some() {
                    tool_results += 1;
                }
                if let Some(name) = block.get("toolName").and_then(Value::as_str).or(tool_name) {
                    let status = block
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("success");
                    if text.is_empty() {
                        text = format!("[{name} · {status}]");
                    }
                }
            }
            // thinking and unknown block kinds never travel.
            _ => {}
        }
    }
    (truncate(&text, MESSAGE_TEXT_LIMIT), images, tool_results)
}

fn plain_text(blocks: &Value) -> String {
    trim_blocks(blocks, None).0
}

fn truncate(value: &str, limit: usize) -> String {
    if value.len() <= limit {
        return value.to_string();
    }
    let mut cut = limit;
    while cut > 0 && !value.is_char_boundary(cut) {
        cut -= 1;
    }
    value[..cut].to_string()
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
