//! The two small records that decide what is committed.
//!
//! `events.commit` holds the durable committed prefix: its sequence, length and a chain
//! digest over every row in it. `events.intent` exists from before the first log byte of an
//! append until after its commit is durable, and retains the exact row. Both are published
//! whole by atomic replacement, so neither can be observed torn. They bind a store id and
//! the log's file identity, so a record cannot be carried to another log. They are storage
//! transaction evidence, not a UI projection, and they grant nothing.
use super::MAX_GROUP_EVENT_BYTES;
use super::binding::is_missing;
use super::fault::{self, FaultPoint};
use super::model::{
    GroupEventIdentity, GroupLogError, GroupPendingAppend, io_storage, is_sha256_hex, storage,
};
use kcoder_config::{PortableLeaseIdentity, PrivateDirectory};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::fs::File;
use std::io::Read;

pub(super) const CHECKPOINT_FILE: &str = "events.commit";
pub(super) const INTENT_FILE: &str = "events.intent";

const CONTROL_VERSION: u32 = 1;
/// A checkpoint, or the header line of an intent, is far smaller than this.
const MAX_CONTROL_BYTES: u64 = 4096;

fn invalid(problem: &'static str) -> GroupLogError {
    GroupLogError::InvalidControlRecord(problem)
}

/// A durable prefix of the log. `chain_sha256` commits to every row byte in it, so a cold
/// scan proves the prefix is the one that was committed, not merely well formed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct CommitPrefix {
    pub(super) sequence: u64,
    pub(super) length: u64,
    pub(super) chain_sha256: String,
}

impl CommitPrefix {
    pub(super) fn genesis() -> Self {
        Self {
            sequence: 0,
            length: 0,
            chain_sha256: "0".repeat(64),
        }
    }

    /// The prefix after one more row, or `None` if a control record's values leave no room
    /// for it. Those values are untrusted until a scan has matched them to real rows.
    pub(super) fn next(&self, row: &[u8]) -> Option<Self> {
        let sequence = self.sequence.checked_add(1)?;
        let length = self.length.checked_add(row.len() as u64)?.checked_add(1)?;
        let mut chain = Sha256::new();
        chain.update(self.chain_sha256.as_bytes());
        chain.update(row);
        Some(Self {
            sequence,
            length,
            chain_sha256: format!("{:x}", chain.finalize()),
        })
    }

    fn is_well_formed(&self) -> bool {
        is_sha256_hex(&self.chain_sha256) && (self.sequence == 0) == (self.length == 0)
    }
}

/// What ties a control record to one store and one log file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ControlBinding {
    pub(super) store_id: String,
    pub(super) log_identity: PortableLeaseIdentity,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CheckpointRecord {
    version: u32,
    store_id: String,
    log_identity: PortableLeaseIdentity,
    prefix: CommitPrefix,
}

/// The header line of `events.intent`. The retained row follows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct IntentRecord {
    version: u32,
    store_id: String,
    log_identity: PortableLeaseIdentity,
    pub(super) pending: GroupPendingAppend,
    pub(super) baseline: CommitPrefix,
}

impl IntentRecord {
    /// Whether `checkpoint` already covers this intent's row. Length is checked here; the
    /// chain is checked against the actual row before anything relies on it.
    pub(super) fn is_covered_by(&self, checkpoint: &CommitPrefix) -> bool {
        let end = self
            .pending
            .offset
            .checked_add(self.pending.identity.byte_length())
            .and_then(|end| end.checked_add(1));
        checkpoint.sequence == self.pending.identity.sequence() && end == Some(checkpoint.length)
    }
}

fn open_control(
    group: &PrivateDirectory,
    name: &str,
    operation: &'static str,
) -> Result<Option<File>, GroupLogError> {
    let name = OsStr::new(name);
    let file = match group.open_single_link_regular_file(name) {
        Ok(file) => file,
        Err(error) if is_missing(&error) => return Ok(None),
        Err(error) => return Err(storage(operation)(error)),
    };
    // The private owner and mode checks, not only the link count.
    group
        .portable_regular_handle_identity(&file)
        .map_err(storage(operation))?;
    Ok(Some(file))
}

/// Reads the checkpoint. `expected` is absent only on a cold open, which adopts the binding
/// after checking the actual log. A missing checkpoint never means "everything committed".
pub(super) fn read_checkpoint(
    group: &PrivateDirectory,
    expected: Option<&ControlBinding>,
) -> Result<(ControlBinding, CommitPrefix), GroupLogError> {
    let file = open_control(group, CHECKPOINT_FILE, "read commit checkpoint")?
        .ok_or(invalid("commit checkpoint is missing"))?;
    let mut bytes = Vec::new();
    file.take(MAX_CONTROL_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(io_storage("read commit checkpoint"))?;
    if bytes.len() as u64 > MAX_CONTROL_BYTES {
        return Err(invalid("commit checkpoint exceeds its size limit"));
    }
    let record: CheckpointRecord =
        serde_json::from_slice(&bytes).map_err(|_| invalid("commit checkpoint is malformed"))?;
    if record.version != CONTROL_VERSION {
        return Err(invalid("commit checkpoint version is unsupported"));
    }
    if !record.prefix.is_well_formed() {
        return Err(invalid("commit checkpoint prefix is malformed"));
    }
    let binding = ControlBinding {
        store_id: record.store_id,
        log_identity: record.log_identity,
    };
    if expected.is_some_and(|expected| *expected != binding) {
        return Err(GroupLogError::Stale {
            reason: "commit checkpoint belongs to another store",
        });
    }
    Ok((binding, record.prefix))
}

fn checkpoint_bytes(
    binding: &ControlBinding,
    prefix: &CommitPrefix,
) -> Result<Vec<u8>, anyhow::Error> {
    Ok(serde_json::to_vec(&CheckpointRecord {
        version: CONTROL_VERSION,
        store_id: binding.store_id.clone(),
        log_identity: binding.log_identity.clone(),
        prefix: prefix.clone(),
    })?)
}

/// Publishes a checkpoint durably. An error does not prove the old one is still current:
/// the rename can succeed and the directory sync fail, so the caller keeps the intent.
pub(super) fn write_checkpoint(
    group: &PrivateDirectory,
    binding: &ControlBinding,
    prefix: &CommitPrefix,
) -> anyhow::Result<()> {
    if fault::hit(FaultPoint::CheckpointNotPublished) {
        anyhow::bail!("injected failure before checkpoint publication");
    }
    let bytes = checkpoint_bytes(binding, prefix)?;
    group.atomic_replace(OsStr::new(CHECKPOINT_FILE), &bytes)?;
    if fault::hit(FaultPoint::CheckpointPublishedUnconfirmed) {
        anyhow::bail!("injected failure after checkpoint rename");
    }
    Ok(())
}

/// Reads only the bounded header, so polling never pays for the retained row.
pub(super) fn read_intent(
    group: &PrivateDirectory,
    expected: &ControlBinding,
) -> Result<Option<IntentRecord>, GroupLogError> {
    let Some(file) = open_control(group, INTENT_FILE, "read append intent")? else {
        return Ok(None);
    };
    let mut bytes = Vec::new();
    file.take(MAX_CONTROL_BYTES)
        .read_to_end(&mut bytes)
        .map_err(io_storage("read append intent"))?;
    let header = bytes
        .iter()
        .position(|byte| *byte == b'\n')
        .ok_or(invalid("append intent has no header line"))?;
    let record: IntentRecord = serde_json::from_slice(&bytes[..header])
        .map_err(|_| invalid("append intent is malformed"))?;
    if record.version != CONTROL_VERSION {
        return Err(invalid("append intent version is unsupported"));
    }
    if record.store_id != expected.store_id || record.log_identity != expected.log_identity {
        return Err(GroupLogError::Stale {
            reason: "append intent belongs to another store",
        });
    }
    let identity = &record.pending.identity;
    if !identity.is_well_formed()
        || !record.baseline.is_well_formed()
        || record.pending.offset != record.baseline.length
        || record.baseline.sequence.checked_add(1) != Some(identity.sequence())
    {
        return Err(invalid("append intent does not follow its baseline"));
    }
    Ok(Some(record))
}

/// The retained row, or `None` when the record no longer authenticates it. That is
/// insufficient evidence, which the caller reports instead of repairing around it.
pub(super) fn read_intent_row(
    group: &PrivateDirectory,
    record: &IntentRecord,
) -> Result<Option<Vec<u8>>, GroupLogError> {
    let Some(file) = open_control(group, INTENT_FILE, "read append intent")? else {
        return Ok(None);
    };
    let limit = MAX_CONTROL_BYTES + MAX_GROUP_EVENT_BYTES as u64 + 2;
    let mut bytes = Vec::new();
    file.take(limit)
        .read_to_end(&mut bytes)
        .map_err(io_storage("read append intent"))?;
    let Some(header) = bytes.iter().position(|byte| *byte == b'\n') else {
        return Ok(None);
    };
    let Some((b'\n', row)) = bytes[header + 1..]
        .split_last()
        .map(|(last, row)| (*last, row))
    else {
        return Ok(None);
    };
    let identity = &record.pending.identity;
    Ok((GroupEventIdentity::of(identity.sequence(), row) == *identity).then(|| row.to_vec()))
}

/// Publishes the intent durably. On error the caller must not touch the log; the record may
/// or may not be visible, and either is safe because no log byte follows it.
pub(super) fn write_intent(
    group: &PrivateDirectory,
    binding: &ControlBinding,
    pending: &GroupPendingAppend,
    baseline: &CommitPrefix,
    row: &[u8],
) -> anyhow::Result<IntentRecord> {
    if fault::hit(FaultPoint::IntentNotPublished) {
        anyhow::bail!("injected failure before intent publication");
    }
    let record = IntentRecord {
        version: CONTROL_VERSION,
        store_id: binding.store_id.clone(),
        log_identity: binding.log_identity.clone(),
        pending: pending.clone(),
        baseline: baseline.clone(),
    };
    let mut bytes = serde_json::to_vec(&record)?;
    anyhow::ensure!(
        bytes.len() < MAX_CONTROL_BYTES as usize,
        "append intent header exceeds its size limit"
    );
    bytes.push(b'\n');
    bytes.extend_from_slice(row);
    bytes.push(b'\n');
    group.atomic_replace(OsStr::new(INTENT_FILE), &bytes)?;
    if fault::hit(FaultPoint::IntentPublishedUnconfirmed) {
        anyhow::bail!("injected failure after intent rename");
    }
    Ok(record)
}

/// Removes the intent. Call only after its outcome is durable: the checkpoint, or a
/// confirmation under the lock that no byte of the row exists.
pub(super) fn remove_intent(group: &PrivateDirectory) -> anyhow::Result<()> {
    if fault::hit(FaultPoint::IntentRemoval) {
        anyhow::bail!("injected failure removing the intent");
    }
    group.remove_regular_file(OsStr::new(INTENT_FILE))
}
