//! Unit tests for snapshot trimming, building, and applying.

use serde_json::json;

use super::*;
use crate::sessions;
use crate::transcripts::MessageRecord;

fn fixture() -> (tempfile::TempDir, Database) {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    (dir, db)
}

fn stamp() -> String {
    ms_to_ts(now_ms())
}

fn message(id: &str, role: &str, blocks: Value, created_at: &str) -> MessageRecord {
    MessageRecord {
        id: id.to_string(),
        role: role.to_string(),
        tool_name: None,
        is_error: false,
        blocks,
        meta: None,
        created_at: created_at.to_string(),
    }
}

#[test]
fn trimming_drops_images_thinking_and_tool_results() {
    let blocks = json!([
        { "type": "thinking", "text": "private" },
        { "type": "text", "text": "visible answer" },
        { "type": "attachment", "path": "/tmp/a.png" },
        { "type": "tool_call", "toolName": "Bash", "args": { "cmd": "ls" }, "result": { "stdout": "x" }, "status": "success" }
    ]);
    let (text, images, tool_results) = trim_blocks(&blocks, None);
    assert_eq!(text, "visible answer");
    assert_eq!(images, 1);
    assert_eq!(tool_results, 1);
    assert!(!text.contains("private"));
    assert!(!text.contains("stdout"));
}

#[test]
fn a_tool_only_message_becomes_a_one_line_marker() {
    let blocks = json!([
        { "type": "tool_call", "toolName": "Bash", "result": { "stdout": "x" }, "status": "error" }
    ]);
    let (text, _, tool_results) = trim_blocks(&blocks, Some("Bash"));
    assert_eq!(text, "[Bash · error]");
    assert_eq!(tool_results, 1);
}

#[test]
fn a_short_session_carries_no_summary() {
    let (dir, db) = fixture();
    let created =
        sessions::create_session(&db, Some("short".into()), None, None, None, None).unwrap();
    let at = stamp();
    for index in 0..3 {
        transcripts::append_message(
            dir.path(),
            &created.id,
            &at,
            &message(
                &format!("m{index}"),
                if index % 2 == 0 { "user" } else { "assistant" },
                json!([{ "type": "text", "text": format!("turn {index}") }]),
                &at,
            ),
        )
        .unwrap();
    }
    let summary = sessions::session_summary(&db, &created.id)
        .unwrap()
        .unwrap();
    let snapshot = build(dir.path(), &summary, "device-1").unwrap();
    assert_eq!(snapshot.summary_source, SummarySource::None);
    assert!(snapshot.summary.is_empty());
    assert_eq!(snapshot.tail.len(), 3);
}

#[test]
fn a_long_session_carries_the_newest_twenty_and_a_head_summary() {
    let (dir, db) = fixture();
    let created =
        sessions::create_session(&db, Some("long".into()), None, None, None, None).unwrap();
    let at = stamp();
    for index in 0..25 {
        transcripts::append_message(
            dir.path(),
            &created.id,
            &at,
            &message(
                &format!("m{index}"),
                if index == 0 { "user" } else { "assistant" },
                json!([{ "type": "text", "text": format!("turn {index}") }]),
                &at,
            ),
        )
        .unwrap();
    }
    let summary = sessions::session_summary(&db, &created.id)
        .unwrap()
        .unwrap();
    let snapshot = build(dir.path(), &summary, "device-1").unwrap();

    assert_eq!(snapshot.summary_source, SummarySource::HeadTail);
    assert!(
        snapshot.summary.contains("25 messages in total"),
        "{}",
        snapshot.summary
    );
    assert!(snapshot.summary.contains("turn 0"), "{}", snapshot.summary);
    assert_eq!(snapshot.tail.len(), 20);
    assert_eq!(snapshot.tail.last().unwrap().text, "turn 24");
}

#[test]
fn applying_a_snapshot_creates_a_new_session_with_the_carried_messages() {
    let (dir, db) = fixture();
    let snapshot = SessionSnapshot {
        format: SNAPSHOT_FORMAT.to_string(),
        version: 1,
        session_id: "remote-session".into(),
        title: "remote work".into(),
        message_count: 128,
        moa_group_id: None,
        summary_source: SummarySource::Compaction,
        summary: "a summary".into(),
        tail: vec![
            SnapshotMessage {
                role: "user".into(),
                tool_name: None,
                is_error: false,
                text: "hello".into(),
                created_at: stamp(),
            },
            SnapshotMessage {
                role: "tool".into(),
                tool_name: Some("Bash".into()),
                is_error: false,
                text: "[Bash · success]".into(),
                created_at: stamp(),
            },
        ],
        dropped_images: 0,
        dropped_tool_results: 0,
        device_id: "device-1".into(),
        created_at: stamp(),
    };

    let id = apply(&db, dir.path(), &snapshot).unwrap();
    let created = sessions::session_summary(&db, &id).unwrap().unwrap();
    assert_eq!(created.title, "remote work (snapshot)");
    let messages = transcripts::read_transcript(dir.path(), &id).unwrap();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0].role, "user");
    assert_eq!(messages[1].tool_name.as_deref(), Some("Bash"));
    // The snapshot's own session id never becomes a local id.
    assert_ne!(id, snapshot.session_id);
}

#[test]
fn snapshots_carry_the_model_group_and_older_ones_read_as_follow_default() {
    let (dir, db) = fixture();
    let created =
        sessions::create_session(&db, Some("moa".into()), None, None, None, None).unwrap();
    db.conn()
        .execute(
            "UPDATE sessions SET moa_group_id = 'group-x' WHERE id = ?1",
            rusqlite::params![created.id],
        )
        .unwrap();
    let summary = sessions::session_summary(&db, &created.id)
        .unwrap()
        .unwrap();
    let snapshot = build(dir.path(), &summary, "device-1").unwrap();
    assert_eq!(snapshot.moa_group_id.as_deref(), Some("group-x"));
    let wire = serde_json::to_value(&snapshot).unwrap();
    assert_eq!(wire["moaGroupId"], json!("group-x"));

    // A snapshot published before the field existed reads as "follow default".
    let mut legacy = wire.clone();
    legacy.as_object_mut().unwrap().remove("moaGroupId");
    let legacy: SessionSnapshot = serde_json::from_value(legacy).unwrap();
    assert_eq!(legacy.moa_group_id, None);
}
