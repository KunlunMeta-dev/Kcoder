//! Public values of the event log. Nothing here carries row content except
//! [`GroupLogRow`], whose `Debug` is redacted; errors hold offsets, lengths and digests.
use super::MAX_GROUP_EVENT_BYTES;
use kcoder_types::group_chat::{
    GROUP_CHAT_SCHEMA_VERSION, GroupEvent, GroupEventCompatibility, GroupEventEnvelope,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt;

pub(super) fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(super) fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// The stable identity of one exact row: its sequence and serialized bytes, without the
/// newline. Keep it next to a request to reconcile a lost reply. It is not authorization.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupEventIdentity {
    sequence: u64,
    byte_length: u64,
    sha256: String,
}

impl GroupEventIdentity {
    pub fn of(sequence: u64, bytes: &[u8]) -> Self {
        Self {
            sequence,
            byte_length: bytes.len() as u64,
            sha256: sha256_hex(bytes),
        }
    }

    pub fn sequence(&self) -> u64 {
        self.sequence
    }

    pub fn byte_length(&self) -> u64 {
        self.byte_length
    }

    pub fn sha256(&self) -> &str {
        &self.sha256
    }

    pub(super) fn is_well_formed(&self) -> bool {
        self.sequence > 0
            && self.byte_length > 0
            && self.byte_length <= MAX_GROUP_EVENT_BYTES as u64
            && is_sha256_hex(&self.sha256)
    }
}

/// A validated next event. `expected_sequence` is the tail the caller observed, zero for
/// an empty log. Rebuilding a request from the same envelope gives the same bytes, so a
/// retry after a lost reply is recognizable.
#[derive(Clone)]
pub struct GroupAppendRequest {
    expected_sequence: u64,
    bytes: Vec<u8>,
    identity: GroupEventIdentity,
}

impl GroupAppendRequest {
    /// Accepts only a known current-schema envelope that directly follows
    /// `expected_sequence`. Unknown records can be read, never appended.
    pub fn new(
        expected_sequence: u64,
        envelope: &GroupEventEnvelope,
    ) -> Result<Self, GroupLogError> {
        if envelope.compatibility() != GroupEventCompatibility::Known
            || envelope.schema_version() != GROUP_CHAT_SCHEMA_VERSION
        {
            return Err(GroupLogError::InvalidRequest(
                "only known current-schema public events can be appended",
            ));
        }
        if expected_sequence.checked_add(1) != Some(envelope.sequence()) {
            return Err(GroupLogError::InvalidRequest(
                "event sequence must directly follow the expected sequence",
            ));
        }
        let bytes = serde_json::to_vec(envelope)
            .map_err(|_| GroupLogError::InvalidRequest("event cannot be serialized"))?;
        if bytes.len() > MAX_GROUP_EVENT_BYTES {
            return Err(GroupLogError::EventTooLarge {
                length: bytes.len() as u64,
                limit: MAX_GROUP_EVENT_BYTES as u64,
            });
        }
        // A row the strict decoder refuses, or that spans lines, would corrupt the log.
        let round_trip = serde_json::from_slice::<GroupEventEnvelope>(&bytes)
            .map_err(|_| GroupLogError::InvalidRequest("event does not decode strictly"))?;
        if round_trip != *envelope || bytes.contains(&b'\n') {
            return Err(GroupLogError::InvalidRequest(
                "event bytes do not round-trip as one line",
            ));
        }
        let identity = GroupEventIdentity::of(envelope.sequence(), &bytes);
        Ok(Self {
            expected_sequence,
            bytes,
            identity,
        })
    }

    /// Builds the envelope for `expected_sequence + 1`. `at_ms` is part of the row bytes,
    /// so a retry must reuse it; this never reads a clock.
    pub fn for_event(
        expected_sequence: u64,
        at_ms: u64,
        event: GroupEvent,
    ) -> Result<Self, GroupLogError> {
        let sequence = expected_sequence
            .checked_add(1)
            .ok_or(GroupLogError::InvalidRequest("event sequence overflow"))?;
        let envelope = GroupEventEnvelope::new(sequence, at_ms, event)
            .map_err(GroupLogError::InvalidRequest)?;
        Self::new(expected_sequence, &envelope)
    }

    pub fn expected_sequence(&self) -> u64 {
        self.expected_sequence
    }

    pub fn identity(&self) -> &GroupEventIdentity {
        &self.identity
    }

    /// The exact row bytes, without the newline.
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }
}

impl fmt::Debug for GroupAppendRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("GroupAppendRequest")
            .field("expected_sequence", &self.expected_sequence)
            .field("identity", &self.identity)
            .finish_non_exhaustive()
    }
}

/// Proof that a row is inside the durable committed prefix with exactly these bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupAppendReceipt {
    pub identity: GroupEventIdentity,
    /// Offset of the first row byte.
    pub offset: u64,
}

impl GroupAppendReceipt {
    /// Offset just after the row's newline, or `None` for values no real log can hold.
    pub fn end_offset(&self) -> Option<u64> {
        self.offset
            .checked_add(self.identity.byte_length())?
            .checked_add(1)
    }
}

/// Where an append stopped being certain. Every stage is after the durable intent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupWriteStage {
    /// Writing failed; any prefix of the row may be in the log.
    Write,
    /// All bytes were written and the log sync failed, or could not be trusted.
    Sync,
    /// The log was synchronized and publishing the checkpoint failed. The checkpoint may
    /// be visible without being durable.
    Commit,
    /// The checkpoint is durable and the receipt could not be established: the commit
    /// point has passed, and only the acknowledgement was lost.
    Cleanup,
}

/// An append held open by a durable intent. It blocks all writers until reconciled.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupPendingAppend {
    pub identity: GroupEventIdentity,
    /// The committed length the row was to follow.
    pub offset: u64,
}

/// Bytes may have reached the log and the row may even be committed. This must not be
/// reported as not sent. The durable intent already blocks every writer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupUncertainAppend {
    pub pending: GroupPendingAppend,
    pub stage: GroupWriteStage,
}

/// Why an append wrote nothing. The committed prefix did not change.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GroupAppendRejection {
    /// The tail moved or the caller is ahead of it.
    StaleRevision {
        expected_sequence: u64,
        actual_sequence: u64,
    },
    /// Another committed row owns this sequence.
    SequenceConflict { existing: GroupEventIdentity },
    /// An unresolved append must be reconciled first.
    ReconciliationRequired(GroupPendingAppend),
    /// A final fragment must be repaired first.
    IncompleteTail(GroupIncompleteTail),
    /// Complete rows beyond the committed prefix that no intent explains.
    UnconfirmedSuffix(GroupUnconfirmedSuffix),
    /// Complete rows this build does not support are present.
    ReadOnly { first_sequence: u64 },
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[must_use]
pub enum GroupAppendOutcome {
    Committed(GroupAppendReceipt),
    /// An earlier attempt committed these exact bytes; nothing was written now.
    AlreadyCommitted(GroupAppendReceipt),
    Rejected(GroupAppendRejection),
    /// The intent could not be confirmed durable, so no log byte was attempted and the row
    /// is not committed. The record may still be visible: `status` shows it after a poll,
    /// and [`super::GroupEventLog::reconcile`] then reports the row absent.
    IntentUnconfirmed {
        identity: GroupEventIdentity,
    },
    Uncertain(GroupUncertainAppend),
}

/// Why durable evidence could not settle an outcome.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupUnresolvedReason {
    /// The intent no longer authenticates its retained row.
    IntentEvidenceInvalid,
    /// The bytes after the committed prefix are not the row the intent retained.
    SuffixMismatch,
    /// Complete rows this build does not support forbid the required mutation.
    ReadOnly,
    /// Rewriting the retained row failed.
    RewriteFailed,
    /// The rewritten row could not be synchronized or read back.
    RewriteUnconfirmed,
    /// The checkpoint could not be confirmed durable.
    CheckpointUnconfirmed,
    /// The outcome is durable, but its intent could not be removed.
    CleanupUnconfirmed,
}

/// The outcome cannot be proven. The intent stays, and mutation stays blocked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupUnresolvedDurability {
    pub pending: GroupPendingAppend,
    pub reason: GroupUnresolvedReason,
}

/// The authoritative answer for one identity, taken under the writer lock.
#[derive(Debug, Clone, PartialEq, Eq)]
#[must_use]
pub enum GroupReconciliation {
    /// The row is inside the durable committed prefix with identical bytes.
    Committed(GroupAppendReceipt),
    /// The committed prefix holds different bytes at this sequence.
    Conflicting {
        existing: GroupEventIdentity,
    },
    /// The row is the next one and no byte of it exists. A retry is safe.
    Absent {
        last_sequence: u64,
    },
    /// A fragment occupies the position. Repair it, then reconcile again.
    IncompleteTail(GroupIncompleteTail),
    /// This identity holds no evidence here: its sequence is beyond the next position, or
    /// an intent for different bytes owns the position.
    Unknown {
        last_sequence: u64,
    },
    Unresolved(GroupUnresolvedDurability),
}

/// A final fragment without a newline. It holds the digest, never the content.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupIncompleteTail {
    pub offset: u64,
    pub length: u64,
    pub sha256: String,
}

/// Names the exact fragment to remove and the revision it was observed at.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupTailRepairRequest {
    pub expected_sequence: u64,
    pub tail: GroupIncompleteTail,
}

/// The fragment's exact bytes are preserved in the named artifact, and it is gone from the
/// log. What that proves about durability depends on the [`GroupTailRepairOutcome`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupTailRepairReceipt {
    pub tail: GroupIncompleteTail,
    /// File name under `group/recovery/`.
    pub artifact: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GroupTailRepairRejection {
    StaleRevision {
        expected_sequence: u64,
        actual_sequence: u64,
    },
    /// The current fragment is not the one named by the request.
    TailChanged {
        current: GroupIncompleteTail,
    },
    /// No fragment exists and no artifact was preserved for this one.
    NothingToRepair,
    /// The artifact exists, but the log does not end where the fragment began. A backup
    /// proves preservation, not removal: the bytes may still be there, now complete.
    EndOffsetChanged {
        end_offset: u64,
    },
    /// An intent the checkpoint covers could not be settled.
    ReconciliationRequired(GroupPendingAppend),
    ReadOnly {
        first_sequence: u64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[must_use]
pub enum GroupTailRepairOutcome {
    /// This call truncated the log and synchronized that truncation.
    Repaired(GroupTailRepairReceipt),
    /// At the same revision the log ends where the fragment began, and its artifact is
    /// intact. This is an observation, not a durability claim: nothing was synchronized,
    /// because a sync with nothing new to write proves nothing after an earlier failure. A
    /// crash could bring the fragment back; it is outside the committed prefix, so it would
    /// be reported as a fragment again.
    RemovalObserved(GroupTailRepairReceipt),
    Rejected(GroupTailRepairRejection),
    /// The artifact is durable, but the removal could not be confirmed. Repeat the request.
    Uncertain {
        artifact: String,
    },
}

/// Whether this build may mutate the store.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupLogCompatibility {
    Writable,
    /// Complete unsupported rows are preserved; appends and repairs are refused.
    ReadOnly {
        first_sequence: u64,
        unknown_kinds: u64,
        future_versions: u64,
    },
}

impl GroupLogCompatibility {
    pub fn allows_mutation(self) -> bool {
        self == Self::Writable
    }
}

/// Complete rows after the committed prefix. They are not committed history, whatever
/// their newlines suggest, and reads do not return them as such.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GroupUnconfirmedSuffix {
    pub offset: u64,
    pub length: u64,
    pub rows: u64,
}

/// What a handle knows after its latest refresh. Reading it performs no I/O.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupLogStatus {
    /// The last row of the confirmed prefix, zero when it is empty.
    pub last_sequence: u64,
    /// Length of the confirmed prefix. While an intent exists this is its baseline, even
    /// if a checkpoint for the row is already visible.
    pub committed_length: u64,
    pub compatibility: GroupLogCompatibility,
    /// An append whose outcome is unresolved.
    pub pending: Option<GroupPendingAppend>,
    pub unconfirmed_suffix: Option<GroupUnconfirmedSuffix>,
    pub incomplete_tail: Option<GroupIncompleteTail>,
}

/// The result of a bounded metadata check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupLogPoll {
    /// Rows that joined the confirmed prefix since the previous refresh.
    pub new_rows: u64,
    pub status: GroupLogStatus,
}

/// One complete stored row with its original bytes, which an unknown record needs to stay
/// exact.
#[derive(Clone)]
pub struct GroupLogRow {
    pub(super) offset: u64,
    pub(super) bytes: Vec<u8>,
    pub(super) envelope: GroupEventEnvelope,
}

impl GroupLogRow {
    pub fn offset(&self) -> u64 {
        self.offset
    }

    /// The exact stored bytes, without the newline.
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }

    pub fn envelope(&self) -> &GroupEventEnvelope {
        &self.envelope
    }

    pub fn identity(&self) -> GroupEventIdentity {
        GroupEventIdentity::of(self.envelope.sequence(), &self.bytes)
    }
}

impl fmt::Debug for GroupLogRow {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("GroupLogRow")
            .field("offset", &self.offset)
            .field("length", &self.bytes.len())
            .field("envelope", &self.envelope)
            .finish_non_exhaustive()
    }
}

/// Confirmed rows after `after_sequence`, with the state of everything beyond them.
#[derive(Debug, Clone)]
pub struct GroupLogPage {
    pub rows: Vec<GroupLogRow>,
    pub status: GroupLogStatus,
}

/// Work this handle has done, for verifying the cost of warm paths.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct GroupLogIoCounters {
    /// Reads of `events.jsonl` that started at the beginning of the file.
    pub full_scans: u64,
    pub log_bytes_read: u64,
    /// Writes to `events.jsonl`, including truncation.
    pub log_writes: u64,
    pub log_syncs: u64,
    /// Reads of `events.commit` and of the `events.intent` header.
    pub control_reads: u64,
    /// Publications and removals of those records.
    pub control_writes: u64,
    pub identity_checks: u64,
}

/// Why a complete row was refused, without any of its content.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupRecordProblem {
    /// Not JSON, or JSON cut short.
    Syntax,
    /// Valid JSON that is not a valid event, including repeated keys.
    InvalidEvent,
}

impl fmt::Display for GroupRecordProblem {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::Syntax => "not valid JSON",
            Self::InvalidEvent => "not a valid group event",
        })
    }
}

/// A failure of the store itself. Which side effects it leaves depends on the call; see
/// "Outcomes" in the module documentation.
#[derive(Debug, thiserror::Error)]
pub enum GroupLogError {
    #[error("group event store does not exist")]
    StoreMissing,
    #[error("group event store name is already occupied")]
    StoreExists,
    /// The handle no longer matches the namespace. Reopen; it stays unusable.
    #[error("group event store handle is stale: {reason}")]
    Stale { reason: &'static str },
    #[error("group event store lock is busy")]
    Busy,
    #[error("group event record at offset {offset} exceeds the {limit}-byte limit")]
    OversizedRecord { offset: u64, limit: u64 },
    #[error("group event of {length} bytes exceeds the {limit}-byte limit")]
    EventTooLarge { length: u64, limit: u64 },
    #[error("group event record at offset {offset} of {length} bytes is corrupt: {problem}")]
    CorruptRecord {
        offset: u64,
        length: u64,
        problem: GroupRecordProblem,
    },
    #[error("group event at offset {offset} has sequence {found}, expected {expected}")]
    SequenceBreak {
        offset: u64,
        expected: u64,
        found: u64,
    },
    #[error("invalid group event request: {0}")]
    InvalidRequest(&'static str),
    /// Control evidence is missing, malformed or unsupported. It never defaults to
    /// "every complete row is committed".
    #[error("group event control record is invalid: {0}")]
    InvalidControlRecord(&'static str),
    /// The log does not hold the prefix its checkpoint committed.
    #[error("group event log does not match its commit checkpoint: {0}")]
    CommitMismatch(&'static str),
    #[error("group event recovery artifact is invalid: {0}")]
    InvalidArtifact(&'static str),
    #[error("group event store {operation} failed: {source:#}")]
    Storage {
        operation: &'static str,
        source: anyhow::Error,
    },
}

pub(super) fn storage(operation: &'static str) -> impl FnOnce(anyhow::Error) -> GroupLogError {
    move |source| GroupLogError::Storage { operation, source }
}

pub(super) fn io_storage(operation: &'static str) -> impl FnOnce(std::io::Error) -> GroupLogError {
    move |source| GroupLogError::Storage {
        operation,
        source: source.into(),
    }
}
