//! Public values of the private ballot store. Everything here is safe to log: identifiers,
//! positions and fixed reasons. Nothing holds a choice, a ranking, a reason, whether a member
//! abstained, or a digest of any of those. The one exception is [`GroupPreparedBallots`],
//! which carries records for the trusted coordinator and has a `Debug` that shows only a count.
use super::super::{GroupLogError, GroupProjectionRefreshError};
use kcoder_types::group_chat::{PrivateBallotRecord, SealedBallotReceipt, SealedBallotRef};
use std::fmt;
use std::io::ErrorKind;

/// Why a request was refused before any record was written, or why the public source no
/// longer admits what was written. Each names a broken rule and nothing about the ballot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum GroupBallotRejection {
    /// A pending append, an unconfirmed suffix, a torn tail, unsupported rows or a frozen
    /// projection leave the public facts open, so a miss proves nothing.
    #[error("the public group log has unresolved rows")]
    PublicLogUnresolved,
    #[error("the public group log has no room yet")]
    RoomNotCreated,
    #[error("the call was never started")]
    UnknownCall,
    #[error("the call is already settled")]
    CallAlreadySettled,
    #[error("the call is not a ballot call")]
    NotBallotCall,
    #[error("that ballot revision was never opened")]
    RoundUnknown,
    #[error("that ballot revision is not open")]
    RoundNotOpen,
    #[error("that ballot revision was voided")]
    RoundVoided,
    #[error("that ballot revision was already revealed")]
    RoundRevealed,
    /// The phase, its generation or the charter moved on, and no void was recorded yet.
    #[error("the room no longer matches the opened voting snapshot")]
    RoundStale,
    #[error("the call does not use the opened voting snapshot")]
    SnapshotChanged,
    #[error("the member is not on the frozen voting roster")]
    MemberNotEligible,
    #[error("the member was removed")]
    MemberRemoved,
    #[error("a seal needs at least one ballot")]
    EmptyBatch,
    #[error("the batch holds more ballots than the round has decisions")]
    BatchTooLarge,
    #[error("a private ballot record is malformed")]
    InvalidRecord,
    #[error("a private ballot record names another call")]
    WrongCall,
    #[error("a private ballot record names another member")]
    WrongMember,
    #[error("a private ballot record names another ballot revision")]
    WrongRevision,
    #[error("a private ballot record names no opened decision revision")]
    DecisionNotOpened,
    #[error("an opened decision no longer stands at its opened revision")]
    DecisionChanged,
    /// A ranked ballot is not a full permutation of the opened options.
    #[error("a private ballot record does not fit the opened options")]
    InvalidChoice,
    #[error("the batch repeats a reference or a decision")]
    DuplicateInBatch,
    #[error("the reference already has a public receipt")]
    ReferenceAccepted,
    #[error("the member already has an accepted ballot for that decision")]
    SlotAccepted,
    #[error("a private ballot record exceeds its size limit")]
    RecordTooLarge,
}

/// Why a stored private record cannot be used. It never says what the record contains.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum GroupBallotRecordProblem {
    #[error("the private record is missing")]
    Missing,
    /// A link, a hard-link alias, a special file, or an owner or mode that is not private.
    #[error("the private record is not a safe private file")]
    UnsafeEntry,
    #[error("the private record exceeds its size limit")]
    Oversized,
    #[error("the private record could not be read")]
    Unreadable,
    #[error("the private record is corrupt")]
    Corrupt,
    #[error("the private record uses an unsupported version")]
    UnsupportedVersion,
    /// Its envelope binds another private store, room or public log.
    #[error("the private record belongs to another store")]
    ForeignStore,
    #[error("the private record holds another reference")]
    WrongReference,
    #[error("the private record names another call than its public receipt")]
    CallMismatch,
    /// Member, decision, option revision or ballot revision differ from the public receipt.
    #[error("the private record does not match its public receipt")]
    ReceiptMismatch,
    #[error("the private record does not fit the opened options")]
    InvalidChoice,
    #[error("retained copies of the private record disagree")]
    Ambiguous,
}

/// Why a write has no authoritative answer. Nothing was removed or overwritten.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupBallotUnresolvedReason {
    /// The exact bytes are visible, and this call could not establish that they are durable.
    /// Sealing the same record again re-publishes them.
    DurabilityUnconfirmed,
    /// Only a retained copy holds the exact bytes, and publishing them again failed.
    RetainedCopyOnly,
    /// A link, an alias such as an interrupted publication's hard link, or an unsafe mode.
    UnsafeEntry,
    /// The entry at this reference cannot be decoded, or its retained copies disagree.
    InvalidEntry,
    /// The entry at this reference belongs to another store.
    ForeignEntry,
    /// Every bounded retained slot for this reference is taken.
    RetentionExhausted,
    /// The store no longer matches its bound objects.
    StoreChanged,
}

/// What happened to one reference. Only `Written` and `Reestablished` are authoritative.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[must_use]
pub enum GroupBallotWriteOutcome {
    /// Published by this call: complete bytes, file and directory syncs, final identity check.
    Written,
    /// The exact bytes already existed. This call wrote them again, synchronized them and
    /// retained the earlier entry. Reading the old file proves nothing and was not relied on.
    Reestablished,
    /// The reference holds a different valid record of this store. Nothing changed.
    Conflict,
    /// No entry exists after a failed publication. Repeating the same record is safe.
    NotPublished,
    Unresolved(GroupBallotUnresolvedReason),
    /// An earlier reference in the batch stopped the batch before this one.
    NotAttempted,
}

impl GroupBallotWriteOutcome {
    pub fn is_durable(self) -> bool {
        matches!(self, Self::Written | Self::Reestablished)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupBallotWriteResult {
    pub ballot_ref: SealedBallotRef,
    pub outcome: GroupBallotWriteOutcome,
}

/// Whether a seal may be followed by a public settlement. No answer here is acceptance:
/// only a committed `CallSettled` carrying the receipts is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[must_use]
pub enum GroupBallotSealDisposition {
    /// Every record is durable and the public source still admits them.
    Ready,
    /// At least one record has no authoritative receipt. See the per-reference results.
    Incomplete,
    /// The source no longer admits these records. Whatever was written stays as an orphan.
    SourceChanged(GroupBallotRejection),
    /// The source could not be checked again, so nothing can be claimed.
    SourceUnconfirmed,
}

/// The exact result of one batch, in request order. Partial success stays partial: receipts
/// are available only for [`GroupBallotSealDisposition::Ready`], for the whole batch at once.
#[derive(Debug, Clone, PartialEq, Eq)]
#[must_use]
pub struct GroupBallotSealReport {
    pub(super) results: Vec<GroupBallotWriteResult>,
    pub(super) disposition: GroupBallotSealDisposition,
    pub(super) receipts: Vec<SealedBallotReceipt>,
    pub(super) source_sequence: Option<u64>,
}

impl GroupBallotSealReport {
    pub fn results(&self) -> &[GroupBallotWriteResult] {
        &self.results
    }

    pub fn disposition(&self) -> GroupBallotSealDisposition {
        self.disposition
    }

    /// The receipts for one `CallSettled`, or `None` unless the batch is ready as a whole.
    pub fn settlement_receipts(&self) -> Option<&[SealedBallotReceipt]> {
        (self.disposition == GroupBallotSealDisposition::Ready).then_some(self.receipts.as_slice())
    }

    /// The confirmed public sequence the final check ran against, if it ran and passed.
    pub fn source_sequence(&self) -> Option<u64> {
        self.source_sequence
    }
}

/// A read-only answer for one exact record. It never repairs and never settles anything.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[must_use]
pub enum GroupBallotReconciliation {
    /// A confirmed receipt names this exact record, and every confirmed row was understood
    /// with nothing open after them, so none of them voided its round.
    Accepted { settled_sequence: u64 },
    /// Accepted once, then taken out of the count by `VotingVoided`, with the public log
    /// fully understood.
    Voided {
        settled_sequence: u64,
        voided_sequence: u64,
    },
    /// A confirmed receipt names this exact record, and the public log has rows that were not
    /// understood or are not settled, any of which could change the round. The acceptance is
    /// a historical fact, so this is neither absent nor an orphan, and the vote must not be
    /// written again. Whether it counts now is unknown. `known_voided_sequence` is a void
    /// among the rows that were understood; `None` is not evidence that no void exists.
    AcceptedUnconfirmed {
        settled_sequence: u64,
        known_voided_sequence: Option<u64>,
    },
    /// The exact bytes exist with no public receipt. This is not a vote, and it is not proof
    /// of durability either: a failed sync can leave exactly this behind.
    Orphan,
    /// No private entry and no public receipt, on a public log with nothing unresolved.
    Absent,
    /// The reference is taken by other content, privately or publicly.
    Conflict,
    /// The public log has unresolved rows and no understood row holds a receipt for this
    /// record, so a miss proves nothing.
    Indeterminate,
    /// The private entry cannot be used, or a public receipt has no private record.
    Unreadable(GroupBallotRecordProblem),
}

/// Records behind every accepted receipt of one open round, in acceptance order, for the
/// trusted coordinator to tally before it records `BallotsRevealed`. Holding this value is not
/// reveal permission. It is deliberately not `Clone` or `Serialize`, and has no conversion
/// into any public payload.
///
/// ```compile_fail
/// fn leak(prepared: kcoder_state::group_chat::GroupPreparedBallots) {
///     let _ = serde_json::to_string(&prepared);
/// }
/// ```
pub struct GroupPreparedBallots {
    pub(super) ballot_revision: u32,
    pub(super) through_sequence: u64,
    pub(super) records: Vec<PrivateBallotRecord>,
}

impl GroupPreparedBallots {
    pub fn ballot_revision(&self) -> u32 {
        self.ballot_revision
    }

    /// The confirmed public sequence this set accounts for. The set says nothing about rows
    /// after it, and it does not claim that no ballot call is still running.
    pub fn through_sequence(&self) -> u64 {
        self.through_sequence
    }

    pub fn records(&self) -> &[PrivateBallotRecord] {
        &self.records
    }

    pub fn into_records(self) -> Vec<PrivateBallotRecord> {
        self.records
    }
}

impl fmt::Debug for GroupPreparedBallots {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("GroupPreparedBallots")
            .field("ballot_revision", &self.ballot_revision)
            .field("through_sequence", &self.through_sequence)
            .field("records", &self.records.len())
            .finish()
    }
}

/// Work this handle has done, for verifying the cost of warm paths. The store has no
/// operation that lists its records, so there is no counter for one.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct GroupBallotIoCounters {
    /// Record files opened and read, retained copies included.
    pub record_reads: u64,
    pub record_bytes_read: u64,
    /// Attempts to publish a record.
    pub record_writes: u64,
    pub manifest_reads: u64,
    pub identity_checks: u64,
}

/// A failure of the store or the source. It holds a fixed reason, a public reference or an
/// I/O kind. Nothing here is built from a private record or from the text of a lower error.
#[derive(Debug, thiserror::Error)]
pub enum GroupBallotError {
    #[error("private ballot store does not exist")]
    StoreMissing,
    #[error("private ballot store name is already occupied")]
    StoreExists,
    /// `group/ballots.jsonl` from the earlier layout. It is preserved and never adopted.
    #[error("unsupported ballots.jsonl storage is present and was not adopted")]
    LegacyStorePresent,
    #[error("private ballot store lock is busy")]
    Busy,
    /// The handle no longer matches the namespace. Reopen; it stays unusable.
    #[error("private ballot store handle is stale: {reason}")]
    Stale { reason: &'static str },
    /// The manifest or layout is missing, malformed, unsafe or unsupported.
    #[error("private ballot store is invalid: {0}")]
    InvalidStore(&'static str),
    /// The manifest binds another room, public log or set of objects.
    #[error("private ballot store belongs to another source: {0}")]
    ForeignStore(&'static str),
    /// The projection reader and the private store hold different public logs, even if both
    /// name the same room. Their facts must not be combined. Reopen.
    #[error("the projection reader and the private store hold different public logs")]
    SourceMismatch,
    #[error("private ballot store {operation} failed ({kind:?})")]
    Storage {
        operation: &'static str,
        kind: Option<ErrorKind>,
    },
    #[error(transparent)]
    Source(GroupProjectionRefreshError),
    /// Refused before any record was written.
    #[error(transparent)]
    Rejected(#[from] GroupBallotRejection),
    /// A confirmed public receipt could not be resolved to its private record. Never read
    /// this as an abstention or a missing response.
    #[error("accepted ballot {} cannot be prepared: {problem}", ballot_ref.as_str())]
    AcceptedRecord {
        ballot_ref: SealedBallotRef,
        problem: GroupBallotRecordProblem,
    },
    /// The projection's receipts do not account for each accepted ballot exactly once.
    #[error("accepted receipts do not reconcile: {0}")]
    AcceptanceMismatch(&'static str),
}

impl From<GroupProjectionRefreshError> for GroupBallotError {
    fn from(error: GroupProjectionRefreshError) -> Self {
        match error {
            GroupProjectionRefreshError::Log(GroupLogError::Busy) => Self::Busy,
            GroupProjectionRefreshError::Log(GroupLogError::Stale { reason }) => {
                Self::Stale { reason }
            }
            other => Self::Source(other),
        }
    }
}

impl From<GroupLogError> for GroupBallotError {
    fn from(error: GroupLogError) -> Self {
        GroupProjectionRefreshError::Log(error).into()
    }
}

/// Keeps the I/O kind and drops the text, so a lower layer's message cannot reach a caller.
pub(super) fn storage(operation: &'static str) -> impl FnOnce(anyhow::Error) -> GroupBallotError {
    move |error| GroupBallotError::Storage {
        operation,
        kind: error
            .chain()
            .find_map(|cause| cause.downcast_ref::<std::io::Error>())
            .map(std::io::Error::kind),
    }
}
