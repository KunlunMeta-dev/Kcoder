//! Read-only facts and views of a [`super::GroupProjection`]. They belong to State and stay
//! out of the wire contract: none is serializable, and `#[non_exhaustive]` keeps them from
//! being assembled outside this crate. `Debug` shows positions and flags, never content.
use kcoder_types::group_chat::{
    AcceptedMemberMessage, BallotsRevealed, BidsClearReason, CallSettled, CallStarted, Charter,
    DecisionDraft, DecisionRevisionRef, FloorGrant, FloorRevokeReason, FloorToken, GroupCallId,
    GroupEvidenceCheck, GroupMemberId, GroupPhase, GroupPhaseSnapshot, PhaseChangeReason,
    PlanAction, PlanAudit, PlanConverted, PlanDecisionCoverage, PlanVoidReason,
    SealedBallotReceipt, SealedBallotRef, UserMessage, VotingOpened, VotingVoidReason,
};
use std::fmt;
use std::sync::Arc;

/// Writes a `Debug` that names the type and the listed non-content fields.
macro_rules! positions_debug {
    ($($name:ident $(<$lifetime:lifetime>)? { $($field:ident),* }),+ $(,)?) => {
        $(impl fmt::Debug for $name $(<$lifetime>)? {
            fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter
                    .debug_struct(stringify!($name))
                    $(.field(stringify!($field), &self.$field))*
                    .finish_non_exhaustive()
            }
        })+
    };
}

/// A charter revision, kept for call snapshots that still name it.
#[derive(Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupCharterFact {
    pub sequence: u64,
    pub revision: u32,
    pub charter: Arc<Charter>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[non_exhaustive]
pub struct GroupPhaseFact {
    pub sequence: u64,
    pub from: GroupPhase,
    pub snapshot: GroupPhaseSnapshot,
    pub reason: PhaseChangeReason,
}

/// The live plan when a phase began, by version and digest.
#[derive(Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupPhasePlan {
    pub version: u32,
    pub sha256: Arc<str>,
}

/// Who and what a phase began with, derived at its `PhaseChanged` row and never written to a
/// log. Later member, author or plan rows leave it as it is, so a quorum cannot shrink or a
/// roster grow after the phase started. It is evidence for policy and grants nothing.
#[derive(Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupPhaseEntry {
    /// The `PhaseChanged` row, the same one as the matching [`GroupPhaseFact`].
    pub sequence: u64,
    pub snapshot: GroupPhaseSnapshot,
    /// Members online at that row, in join order.
    pub participants: Arc<[GroupMemberId]>,
    pub author: GroupMemberId,
    pub plan: Option<GroupPhasePlan>,
}

/// The row that established the current bid generation: `RoomCreated` for the first one, and
/// after that only an actual `BidsCleared`. Anything newer than `sequence` has not been cleared
/// for, which an empty queue cannot show. It is derived, grants nothing, and is never decoded.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[non_exhaustive]
pub struct GroupBidGenerationFact {
    pub sequence: u64,
    pub generation: u64,
    /// `None` for the generation `RoomCreated` established.
    pub reason: Option<BidsClearReason>,
}

/// How a floor token stopped being held.
#[derive(Clone, PartialEq, Eq, Debug)]
pub enum GroupFloorTokenEnd {
    /// An accepted message or pass used it. The contract has no revocation for this.
    Spent { sequence: u64, call_id: GroupCallId },
    Revoked {
        sequence: u64,
        reason: FloorRevokeReason,
    },
}

#[derive(Clone, PartialEq, Eq, Debug)]
#[non_exhaustive]
pub struct GroupFloorTokenFact {
    pub grant: FloorGrant,
    pub end: Option<GroupFloorTokenEnd>,
}

#[derive(Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupCallSettlement {
    pub sequence: u64,
    pub settled: Arc<CallSettled>,
}

/// One call: its exact immutable start and, once written, its only settlement.
#[derive(Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupCallFact {
    pub started_sequence: u64,
    pub start: Arc<CallStarted>,
    pub settlement: Option<GroupCallSettlement>,
}

impl GroupCallFact {
    pub fn is_settled(&self) -> bool {
        self.settlement.is_some()
    }
}

/// Accepted content attributed to the call that produced it, borrowed from that settlement.
#[non_exhaustive]
pub struct GroupAccepted<'a, T> {
    /// The settlement's event sequence.
    pub sequence: u64,
    pub call_id: &'a GroupCallId,
    pub member_id: &'a GroupMemberId,
    pub content: &'a T,
}

impl<'a, T> GroupAccepted<'a, T> {
    pub(super) fn new(
        sequence: u64,
        call_id: &'a GroupCallId,
        member_id: &'a GroupMemberId,
        content: &'a T,
    ) -> Self {
        Self {
            sequence,
            call_id,
            member_id,
            content,
        }
    }
}

impl<T> Clone for GroupAccepted<'_, T> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<T> Copy for GroupAccepted<'_, T> {}

impl<T> fmt::Debug for GroupAccepted<'_, T> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("GroupAccepted")
            .field("sequence", &self.sequence)
            .finish_non_exhaustive()
    }
}

/// `evidence_checks` is the coordinator's result, in reference order, kept with its message.
/// A model reference in `accepted.content` stays unverified whatever a check says about it.
#[derive(Clone, Copy)]
#[non_exhaustive]
pub struct GroupMemberMessage<'a> {
    pub accepted: GroupAccepted<'a, AcceptedMemberMessage>,
    pub floor_token: &'a FloorToken,
    pub evidence_checks: &'a [GroupEvidenceCheck],
    /// The `QuestionSkipped` event that dismissed this message's question.
    pub question_skipped_at: Option<u64>,
}

#[derive(Clone, Copy)]
#[non_exhaustive]
pub struct GroupUserMessage<'a> {
    pub sequence: u64,
    pub message: &'a UserMessage,
}

#[derive(Clone, Copy, Debug)]
pub enum GroupMessage<'a> {
    User(GroupUserMessage<'a>),
    Member(GroupMemberMessage<'a>),
}

impl GroupMessage<'_> {
    pub fn sequence(&self) -> u64 {
        match self {
            Self::User(message) => message.sequence,
            Self::Member(message) => message.accepted.sequence,
        }
    }
}

/// Where a resent client message stands against the rows this projection has understood.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupClientMessageMatch {
    /// Not among the rows through `observed_through`, all of them understood. Rows after
    /// that, including a pending append, are not covered: this is no receipt of absence
    /// until a refresh has reached the confirmed tail with nothing pending.
    New,
    /// Not among the rows that were understood, and some rows were not: nothing was folded
    /// yet, or the projection is frozen and later rows went unread. The message may exist.
    /// Do not send it again on this answer.
    Indeterminate,
    /// The same message: answer with this original row.
    Original { sequence: u64 },
    /// The identity is taken by a different message.
    Conflict { sequence: u64 },
}

#[derive(Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupDecisionRevision {
    pub sequence: u64,
    pub draft: Arc<DecisionDraft>,
}

/// Every revision of one decision. The current value is in the room's `decisions`.
#[derive(Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupDecisionFact {
    /// The `ListDecisions` call that created it.
    pub source_call: GroupCallId,
    pub revisions: Vec<GroupDecisionRevision>,
    pub removed_at: Option<u64>,
}

#[derive(Clone, PartialEq, Eq, Debug)]
#[non_exhaustive]
pub struct GroupDecisionConfirmation {
    pub sequence: u64,
    pub decisions: Vec<DecisionRevisionRef>,
}

#[derive(Clone, PartialEq, Eq)]
pub enum GroupVotingEnd {
    Voided {
        sequence: u64,
        reason: VotingVoidReason,
    },
    /// The only ballot content in a projection, present once `BallotsRevealed` published it.
    Revealed {
        sequence: u64,
        reveal: Arc<BallotsRevealed>,
    },
}

/// One round as opened. `opened` keeps its roster and revisions whatever happens to the
/// members and decisions later.
#[derive(Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupVotingRound {
    pub opened_sequence: u64,
    pub opened: Arc<VotingOpened>,
    /// Receipts accepted in this round, in acceptance order.
    pub receipts: Vec<SealedBallotRef>,
    pub end: Option<GroupVotingEnd>,
}

/// A public receipt and its successful call. It has no ballot content to expose.
#[derive(Clone, PartialEq, Eq, Debug)]
#[non_exhaustive]
pub struct GroupBallotReceiptFact {
    pub sequence: u64,
    pub call_id: GroupCallId,
    pub receipt: SealedBallotReceipt,
    /// The `VotingVoided` event that took this receipt out of the count.
    pub voided_at: Option<u64>,
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub enum GroupPlanOrigin {
    Call {
        call_id: GroupCallId,
        member_id: GroupMemberId,
    },
    User {
        previous_version: u32,
    },
}

#[derive(Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupPlanAuditFact {
    pub sequence: u64,
    pub audit: Arc<PlanAudit>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[non_exhaustive]
pub struct GroupPlanVoid {
    pub sequence: u64,
    pub reason: PlanVoidReason,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[non_exhaustive]
pub struct GroupPlanFinalization {
    pub sequence: u64,
    pub edited_by_user_after_audit: bool,
    pub baseline_changed: bool,
}

/// One immutable version. A later version never moves or rewrites these audits.
#[derive(Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupPlanFact {
    pub sequence: u64,
    pub version: u32,
    pub sha256: String,
    pub markdown: Arc<str>,
    pub decision_coverage: Arc<[PlanDecisionCoverage]>,
    /// The host's conclusion and actions; a user edit of the text keeps them.
    pub conclusion: Arc<str>,
    pub actions: Arc<[PlanAction]>,
    pub origin: GroupPlanOrigin,
    pub audits: Vec<GroupPlanAuditFact>,
    pub edited_by_user_after_audit: bool,
    pub voided: Option<GroupPlanVoid>,
    pub finalized: Option<GroupPlanFinalization>,
}

#[derive(Clone, PartialEq, Eq, Debug)]
#[non_exhaustive]
pub struct GroupPlanConversion {
    pub sequence: u64,
    pub conversion: PlanConverted,
}

positions_debug!(
    GroupCharterFact { sequence, revision },
    GroupPhasePlan { version },
    GroupPhaseEntry { sequence, snapshot },
    GroupCallSettlement { sequence },
    GroupCallFact {
        started_sequence,
        settlement
    },
    GroupMemberMessage<'_> {
        accepted,
        question_skipped_at
    },
    GroupUserMessage<'_> { sequence },
    GroupDecisionRevision { sequence },
    GroupDecisionFact { removed_at },
    GroupVotingRound { opened_sequence },
    GroupPlanAuditFact { sequence },
    GroupPlanFact {
        sequence,
        version,
        voided,
        finalized
    },
);

impl fmt::Debug for GroupVotingEnd {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let (name, sequence) = match self {
            Self::Voided { sequence, .. } => ("Voided", sequence),
            Self::Revealed { sequence, .. } => ("Revealed", sequence),
        };
        formatter
            .debug_struct(name)
            .field("sequence", sequence)
            .finish_non_exhaustive()
    }
}
