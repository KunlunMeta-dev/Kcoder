use crate::history_store::{committed_source_stamp, observation_source_stamp};
use anyhow::{Context, Result, ensure};
use kcoder_config::{PortableLeaseIdentity, PrivateDirectory};
use kcoder_types::Message;
use sha2::{Digest, Sha256};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

const MAX_STEER_RECEIPT_READ_BYTES: u64 = 4 * 1024 * 1024;

/// Stable correlation of a native steer with its host thread and original client request.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(transparent)]
pub struct SteerReceiptKey(String);

impl SteerReceiptKey {
    pub fn new(thread_id: &str, client_message_id: &str) -> Self {
        let mut digest = Sha256::new();
        digest.update(b"kcoder-steer-receipt-v1");
        digest.update((thread_id.len() as u64).to_le_bytes());
        digest.update(thread_id.as_bytes());
        digest.update(client_message_id.as_bytes());
        Self(format!("{:x}", digest.finalize()))
    }
}

/// Observe a known committed original user row within the recent history window.
/// Absence or uncertainty grants no permission to replay the input.
pub fn observe_committed_steer(
    path: &Path,
    thread_id: &str,
    key: &SteerReceiptKey,
) -> Result<Option<String>> {
    let source = observation_source_stamp(path)?;
    let Some(end) = source.known_committed_bytes().filter(|end| *end != 0) else {
        return Ok(None);
    };
    let parent = path.parent().context("steer history parent is missing")?;
    let name = path.file_name().context("steer history name is missing")?;
    let directory = PrivateDirectory::open_existing(parent)?;
    let mut file = directory.open_single_link_regular_file(name)?;
    let identity = PortableLeaseIdentity::from_regular_handle(&file)?;
    let metadata = file.metadata()?;
    ensure!(metadata.len() == end, "steer history boundary changed");

    let start = end.saturating_sub(MAX_STEER_RECEIPT_READ_BYTES);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = vec![0; (end - start) as usize];
    file.read_exact(&mut bytes)?;
    ensure!(
        bytes.last() == Some(&b'\n'),
        "steer history has an incomplete tail"
    );
    let rows = if start == 0 {
        bytes.as_slice()
    } else {
        let first_newline = bytes
            .iter()
            .position(|byte| *byte == b'\n')
            .unwrap_or(bytes.len() - 1);
        &bytes[first_newline + 1..]
    };
    let mut found = None;
    for line in std::str::from_utf8(rows)?
        .lines()
        .filter(|line| line.contains(r#""steerReceiptKey":"#) && line.contains(&key.0))
    {
        let row: crate::HistoryEntry = serde_json::from_str(line)?;
        if row.steer_receipt_key.as_ref() != Some(key) {
            continue;
        }
        let Some(attempt) = row.history_attempt else {
            anyhow::bail!("steer receipt is missing original turn identity");
        };
        ensure!(
            row.session_id == thread_id
                && row.uuid.is_some()
                && matches!(
                    row.message,
                    Message::User {
                        origin: kcoder_types::MessageOrigin::User,
                        agent_message: None,
                        ..
                    }
                )
                && found.is_none(),
            "steer receipt is invalid or ambiguous"
        );
        found = Some(attempt.turn_id);
    }
    if found.is_some() {
        let current =
            PrivateDirectory::open_existing(parent)?.open_single_link_regular_file(name)?;
        let current_metadata = current.metadata()?;
        ensure!(
            PortableLeaseIdentity::from_regular_handle(&current)? == identity
                && current_metadata.len() == end
                && current_metadata.modified()? == metadata.modified()?
                && committed_source_stamp(path)?.same_committed_body(&source),
            "steer history changed during receipt lookup"
        );
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::history_store::HistorySource;
    use serde_json::json;
    use std::io::Write;

    #[test]
    fn steer_receipt_bounds_reads_to_recent_complete_committed_rows() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let path = temp.path().join("thread.jsonl");
        let thread = "thread";
        let source = HistorySource::bind(&path)?;
        let older_key = SteerReceiptKey::new(thread, "older-client-id");
        let recent_key = SteerReceiptKey::new(thread, "recent-client-id");
        let entry = |key: &SteerReceiptKey, turn: &str| {
            json!({
                "session_id": thread,
                "timestamp_ms": 1,
                "uuid": turn,
                "historyAttempt": {"threadId": thread, "turnId": turn, "attemptId": "attempt"},
                "steerReceiptKey": key,
                "role": "user",
                "origin": "user",
                "content": [{"type": "text", "text": "same text"}]
            })
        };
        let padding = json!({"session_id": thread, "timestamp_ms": 2, "role": "user", "content": [
            {"type": "text", "text": "界".repeat(MAX_STEER_RECEIPT_READ_BYTES as usize / 3 + 1)}
        ]});
        source.append(
            format!(
                "{}\n{padding}\n{}\n",
                entry(&older_key, "old"),
                entry(&recent_key, "recent")
            )
            .as_bytes(),
        )?;
        assert_eq!(observe_committed_steer(&path, thread, &older_key)?, None);
        assert_eq!(
            observe_committed_steer(&path, thread, &recent_key)?.as_deref(),
            Some("recent")
        );
        std::fs::OpenOptions::new()
            .append(true)
            .open(&path)?
            .write_all(b"partial")?;
        assert!(observe_committed_steer(&path, thread, &recent_key).is_err());
        Ok(())
    }
}
