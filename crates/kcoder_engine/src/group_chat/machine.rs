//! Pure phase evidence and progression policy over a confirmed [`GroupProjection`].
//!
//! # What this is
//!
//! Two read-only functions. [`read_phase_progress`] says what a phase has and still lacks, and
//! [`evaluate_progression`] turns that and one trigger into a single proposal. Neither reads a
//! clock, file or Provider, generates an identifier, writes a row or changes the projection.
//! A proposal is not a receipt, not authorization and not a fact: it is bound to the sequence
//! and phase generation in its [`GroupPhaseBinding`], and the future coordinator still has to
//! append it with a checked sequence. This covers plan task 1.4a only. User command planning,
//! resource cancellation, retry scheduling, budget, timers and floor integration come later,
//! so no input for them exists here: a variant that did nothing would look like success.
//!
//! The projection itself is required, not a `GroupRoomState`: that state decodes from any
//! client's JSON, while a projection can only be folded from the log's first row. A frozen
//! projection is refused, because its unread rows may settle a call or end a round.
//!
//! # Evidence
//!
//! Only a committed `Submitted` settlement counts as a result. Model text, a running call and a
//! private ballot record do not. Work is logical, one slot per member and purpose in the exact
//! phase generation, so a retry fills the same slot and cannot count twice:
//!
//! | Last attempt | Status |
//! | --- | --- |
//! | any attempt `Submitted` | done, once, whatever else happened in that slot |
//! | unsettled | running |
//! | `Cancelled`, `RateLimited`, `NoSubmission` or `ProviderError` with `NotCounted` | awaiting retry |
//! | `ProviderError` that is a rejected credential | unavailable |
//! | `Timeout`, or `NoSubmission` or `ProviderError` with `Missed` | exhausted |
//! | no attempt, or awaiting retry while offline or removed | unavailable, or not started if online |
//!
//! Rosters are frozen, never the current members: [`GroupPhaseEntry`] holds who was online at the
//! phase row, `VotingOpened` holds the voters. Current status only says whether new work can
//! start, and an accepted result stays counted after its member leaves. A history that cannot
//! be read one way, such as two accepted results in a slot, is an error and not a choice.
//!
//! # Outcomes that are easy to confuse
//!
//! - The automatic trigger pauses with `InsufficientResults` when finished work is too thin. An
//!   explicit user advance accepts the same work, skips `Reviewing` under two proposals and
//!   lists who is missing. It may do this from that pause, and it never passes a human gate.
//! - [`GroupProgressionDecision::Drain`] means calls or a floor token must end first. The phase
//!   has not advanced, and the trigger is evaluated again afterwards.
//! - [`GroupProgressionDecision::NeedBallotReveal`] asks for reconciliation through State. No
//!   ballot content is read here, and only a matching `BallotsRevealed` row leaves `Voting`.
//! - An open round must still pin active decisions at their exact revision, or it can never be
//!   revealed: it gets no work and no reveal until a `VotingVoided` row ends it. A round that
//!   was revealed stays evidence, and a member leaving is no reason to doubt either kind.
//! - A phase row past the list proves nothing about the list. Every phase checks one rule: the
//!   latest confirmation came after the accepted list of the latest listing generation and
//!   names every open decision at its current revision. What the user already resolved stays
//!   bound and is not open. Falling short is an error, and no decision is dropped to pass.
//! - A usable vote response includes an abstention, which a receipt cannot tell apart anyway,
//!   while the tally's `valid_ballots` still leaves abstentions out.
//! - Audit quorum is two, or every auditor when fewer are eligible. No auditor at all is not a
//!   pass. The revision budget counts `PlanReturned` rows of the draft lineage that began at the
//!   last `UserResolving` to `Drafting` row, never plan version numbers.
//!
//! # Charter
//!
//! A snapshot naming an older charter stops everything except `Discussing`. The floor policy
//! fences that phase itself with `BidsCleared`, and no row exists that could renew its entry.
//! Every other phase has to be left by an explicit transition, which is later command planning.
mod decide;
mod evidence;
mod graph;
mod progress;
mod work;

use evidence::Evidence;
#[cfg(doc)]
use kcoder_state::group_chat::GroupPhaseEntry;
use kcoder_state::group_chat::GroupProjection;
use kcoder_types::group_chat::{
    DecisionRevisionRef, FloorToken, GroupCallId, GroupMemberId, GroupPhase, GroupPhaseSnapshot,
    PauseReason, PhaseChangeReason, PlanVoidReason,
};
use std::fmt;

/// What asks for an evaluation. Each one is implemented for every phase.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupProgressionTrigger {
    /// The room looks at its own evidence. This may never pass a user decision.
    Automatic,
    /// Host reporting window elapsed. Only a parallel phase with usable evidence may close.
    HostCheckIn,
    /// The user starts a configured room.
    UserStart,
    /// The user accepts the current phase as it stands.
    UserAdvance,
}

/// Why no decision can be made. Every case fails closed, and none holds content.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum GroupMachineError {
    MissingRoom,
    /// Frozen at an unknown or future row: the later rows are unread, not absent.
    IncompleteProjection,
    /// A folded fact contradicts the phase facts, or a recorded edge is not in the graph.
    InconsistentProjection(&'static str),
    /// The phase snapshot names an older charter than the room's. See the module documentation.
    ObsoleteCharter {
        snapshot: u32,
        current: u32,
    },
    /// Accepted evidence cannot be read one way. It is reported, never resolved here.
    ConflictingHistory(&'static str),
    /// The trigger has no meaning in this phase.
    IllegalTrigger {
        trigger: GroupProgressionTrigger,
        phase: GroupPhase,
    },
    Terminal(GroupPhase),
    /// An explicit trigger met a pause it may not act through.
    BlockedByPause(PauseReason),
    /// A room needs this many online members to start.
    TooFewOnlineMembers {
        online: usize,
        required: usize,
    },
    /// The plan under audit is no longer the live one, and no void explains it as a return.
    AuditPlanChanged,
    /// A round from an earlier phase generation is still open and must be voided first.
    StaleVotingRound {
        ballot_revision: u32,
    },
    /// This phase's open round pins a decision that was removed or changed since, so it can
    /// never be revealed. An explicit `VotingVoided` has to end it.
    ObsoleteVotingRound {
        ballot_revision: u32,
    },
    /// A phase past the list lacks a confirmation: of an accepted list in the latest listing
    /// generation, written after it, covering every open decision at its current revision.
    MissingDecisionConfirmation,
    /// The phase needs the plan it accepted, and the room's live plan is a different one.
    PlanNotCurrent,
    /// `Auditing` was reached with no `UserResolving` to `Drafting` row before it.
    MissingDraftLineage,
    /// `phase_generation` cannot be advanced.
    GenerationExhausted,
    /// `ballot_revision` cannot be advanced.
    BallotRevisionExhausted,
    /// The count of returned plans does not fit.
    RevisionCountOverflow,
}

impl fmt::Display for GroupMachineError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingRoom => formatter.write_str("no room has been folded"),
            Self::IncompleteProjection => {
                formatter.write_str("the projection stopped at an unsupported row")
            }
            Self::InconsistentProjection(problem) => {
                write!(formatter, "inconsistent group projection: {problem}")
            }
            Self::ObsoleteCharter { snapshot, current } => write!(
                formatter,
                "phase snapshot names charter {snapshot}, the room is at {current}"
            ),
            Self::ConflictingHistory(problem) => {
                write!(formatter, "conflicting group history: {problem}")
            }
            Self::IllegalTrigger { trigger, phase } => {
                write!(
                    formatter,
                    "trigger {trigger:?} is illegal in phase {phase:?}"
                )
            }
            Self::Terminal(phase) => write!(formatter, "phase {phase:?} is terminal"),
            Self::BlockedByPause(reason) => {
                write!(formatter, "the room is paused: {reason:?}")
            }
            Self::TooFewOnlineMembers { online, required } => {
                write!(formatter, "{online} members online, {required} required")
            }
            Self::AuditPlanChanged => {
                formatter.write_str("the audited plan is no longer the live plan")
            }
            Self::StaleVotingRound { ballot_revision } => {
                write!(formatter, "ballot revision {ballot_revision} is still open")
            }
            Self::ObsoleteVotingRound { ballot_revision } => write!(
                formatter,
                "ballot revision {ballot_revision} pins decisions that no longer stand"
            ),
            Self::MissingDecisionConfirmation => {
                formatter.write_str("no confirmation of the decision list exists")
            }
            Self::PlanNotCurrent => formatter.write_str("the accepted plan is not the live plan"),
            Self::MissingDraftLineage => {
                formatter.write_str("the plan has no draft lineage from user resolution")
            }
            Self::GenerationExhausted => formatter.write_str("phase generation is exhausted"),
            Self::BallotRevisionExhausted => formatter.write_str("ballot revision is exhausted"),
            Self::RevisionCountOverflow => formatter.write_str("plan return count overflowed"),
        }
    }
}

impl std::error::Error for GroupMachineError {}

/// The position a result was computed from. Act on it only while these still hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupPhaseBinding {
    /// The last folded row. The projection is complete, so nothing understood is later.
    pub based_on_sequence: u64,
    pub phase: GroupPhase,
    pub phase_generation: u64,
    /// The room's charter, which `snapshot` may trail only in `Discussing`.
    pub charter_revision: u32,
    /// `None` before the first `PhaseChanged`. In a terminal phase, the last phase that ran.
    pub snapshot: Option<GroupPhaseSnapshot>,
    /// The voting round this phase's evidence belongs to, once one was opened.
    pub ballot_revision: Option<u32>,
}

/// A plan by exact identity. `Debug` leaves the digest out.
#[derive(Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupPlanIdentity {
    pub version: u32,
    pub sha256: String,
}

impl fmt::Debug for GroupPlanIdentity {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("GroupPlanIdentity")
            .field("version", &self.version)
            .finish_non_exhaustive()
    }
}

/// What one logical slot exists to produce.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupWorkPurpose {
    Proposal,
    Review,
    ListDecisions,
    Ballot { ballot_revision: u32 },
    Draft,
    Audit { plan_version: u32 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupRetryCause {
    NoSubmission,
    ProviderError,
    RateLimited,
    AuditTimeout,
    UserResumed,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupUnavailableCause {
    Offline,
    Removed,
    /// The Provider rejected the credential. An explicit `MemberOffline` row follows.
    CredentialRejected,
}

/// Where a slot stands. Scheduling and backoff of a retry are not decided here.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GroupWorkStatus {
    NotStarted,
    Running {
        call_id: GroupCallId,
    },
    AwaitingRetry {
        call_id: GroupCallId,
        cause: GroupRetryCause,
    },
    Submitted {
        call_id: GroupCallId,
        /// The settlement's event sequence.
        sequence: u64,
    },
    Exhausted {
        call_id: GroupCallId,
    },
    Unavailable(GroupUnavailableCause),
}

impl GroupWorkStatus {
    /// Whether this slot can change without a new decision to retry or restore.
    pub fn is_terminal(&self) -> bool {
        matches!(
            self,
            Self::Submitted { .. } | Self::Exhausted { .. } | Self::Unavailable(_)
        )
    }

    pub fn is_submitted(&self) -> bool {
        matches!(self, Self::Submitted { .. })
    }
}

/// One member's slot. `attempts` counts every call in it, and is not a count of results.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupLogicalWork {
    pub member_id: GroupMemberId,
    pub status: GroupWorkStatus,
    pub attempts: usize,
}

/// The slots of a phase whose members work side by side, in frozen roster order.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupParallelWork {
    pub purpose: GroupWorkPurpose,
    pub work: Vec<GroupLogicalWork>,
    pub usable_results: usize,
    pub required_results: usize,
}

impl GroupParallelWork {
    pub fn all_terminal(&self) -> bool {
        self.work.iter().all(|item| item.status.is_terminal())
    }

    /// Slots that can still produce something.
    pub fn outstanding(&self) -> impl Iterator<Item = &GroupLogicalWork> {
        self.work.iter().filter(|item| !item.status.is_terminal())
    }

    /// Roster members with no accepted result, whatever the reason.
    pub fn missing(&self) -> impl Iterator<Item = &GroupMemberId> {
        self.work
            .iter()
            .filter(|item| !item.status.is_submitted())
            .map(|item| &item.member_id)
    }
}

/// The single slot of an author phase. An accepted result stays this phase's result even if the
/// room's author changed after it, so `status` then names the member who submitted.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupAuthorWork {
    pub purpose: GroupWorkPurpose,
    /// The author when the phase began.
    pub phase_author: GroupMemberId,
    /// The room's author now, who owns the slot until a result is accepted.
    pub work: GroupLogicalWork,
    /// Online members in join order who have not already failed here. A later executor may hand
    /// the slot to the first of them with `AuthorChanged`; nothing here chooses to.
    pub fallback_candidates: Vec<GroupMemberId>,
}

/// The audit of one exact plan version.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupAuditProgress {
    pub work: GroupParallelWork,
    pub plan: GroupPlanIdentity,
    /// The member who actually submitted the plan's text, through any user edits.
    pub plan_author: GroupMemberId,
    pub unfaithful_reports: usize,
    /// `PlanReturned` rows of the current draft lineage.
    pub returned_revisions: u32,
    pub max_plan_revisions: u32,
    /// The `AuditReturned` void is already written, and only the phase row is left to follow.
    pub plan_voided: bool,
}

/// The confirmed decision list and what it still lacks.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupDecisionConfirmationProgress {
    /// A confirmation covers the current list. An empty list needs one as much as any other.
    pub confirmed: bool,
    /// Unresolved decisions at the revision a confirmation has to name.
    pub decisions: Vec<DecisionRevisionRef>,
}

/// What a phase has and lacks.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum GroupPhaseWork {
    /// A valid state before the room started, with no phase row to describe.
    PreStart {
        online_members: usize,
    },
    /// `Proposing` or `Reviewing`.
    Parallel(GroupParallelWork),
    /// Whose outcome the accepted floor and budget policies have to integrate.
    Discussion,
    /// `ListingDecisions` or `Drafting` without an accepted result.
    Author(GroupAuthorWork),
    /// `ListingDecisions` with an accepted list.
    DecisionConfirmation(GroupDecisionConfirmationProgress),
    /// `Voting` with no live or revealed round for this exact snapshot.
    VotingNotOpened {
        /// Frozen participants still allowed on a roster, offline included.
        roster: Vec<GroupMemberId>,
        decisions: Vec<DecisionRevisionRef>,
        next_ballot_revision: u32,
    },
    /// An open round, over its own roster.
    Voting(GroupParallelWork),
    /// The round of this exact snapshot was really revealed.
    VotesRevealed {
        work: GroupParallelWork,
        revealed_at: u64,
    },
    /// `UserResolving`. Every open decision is here, at the revision a confirmation named.
    DecisionResolution {
        pending: Vec<DecisionRevisionRef>,
    },
    /// `Drafting` with its plan accepted and live.
    PlanAccepted {
        plan: GroupPlanIdentity,
    },
    Audit(Box<GroupAuditProgress>),
    Finalization {
        plan: GroupPlanIdentity,
    },
    Terminal,
}

/// Read-only evidence for one phase generation.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupPhaseProgress {
    pub binding: GroupPhaseBinding,
    pub paused: Option<PauseReason>,
    /// Unsettled calls of this generation in call-id order. Calls of an earlier generation can
    /// no longer submit, so they are no evidence for this phase.
    pub unresolved_calls: Vec<GroupCallId>,
    pub work: GroupPhaseWork,
}

/// A row the transition needs before its `PhaseChanged`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupPlanVoidRequirement {
    pub version: u32,
    pub reason: PlanVoidReason,
}

/// A valid next phase. The coordinator chooses the input watermark when it writes the row.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupPhaseTransition {
    pub from: GroupPhase,
    pub to: GroupPhase,
    pub reason: PhaseChangeReason,
    pub next_generation: u64,
    pub charter_revision: u32,
    /// The phase this edge jumps over, to be shown to the user.
    pub skipped: Option<GroupPhase>,
    /// Must be written first. The version and its audits stay in the history.
    pub plan_void: Option<GroupPlanVoidRequirement>,
    /// Roster members whose result this phase goes on without, to be shown as missing.
    pub missing: Vec<GroupMemberId>,
}

/// What has to end before a transition can be proposed. Nothing was cancelled by saying so.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupDrainRequirement {
    /// Unsettled calls of this generation, in call-id order.
    pub calls: Vec<GroupCallId>,
    pub floor_token: Option<FloorToken>,
}

/// Ask State to reconcile and reveal this round. The fields are public receipt facts.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupBallotRevealRequest {
    pub ballot_revision: u32,
    pub snapshot: GroupPhaseSnapshot,
    pub responded: Vec<GroupMemberId>,
    pub no_response: Vec<GroupMemberId>,
}

/// The one thing to do next. Invalid input or state is the `Err` of [`evaluate_progression`].
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum GroupProgressionDecision {
    /// A configured room, which only an explicit start moves.
    AwaitingStart,
    /// Logical work is outstanding. Whether and when to run it is for the later executor.
    Waiting {
        outstanding: Vec<GroupLogicalWork>,
        fallback_candidates: Vec<GroupMemberId>,
    },
    EnterPhase(GroupPhaseTransition),
    /// The trigger is valid and something must end first. Evaluate again afterwards, because a
    /// call that is still running can change the result.
    Drain(GroupDrainRequirement),
    /// Propose this pause. The state stays as it is until a `Paused` row exists.
    Pause(PauseReason),
    /// The room is paused, and nothing is dispatched.
    Paused(PauseReason),
    /// `Discussing` ends through the floor and budget policies, which are not integrated here.
    NeedFloorPolicy,
    NeedDecisionConfirmation {
        decisions: Vec<DecisionRevisionRef>,
    },
    NeedVotingOpened {
        roster: Vec<GroupMemberId>,
        decisions: Vec<DecisionRevisionRef>,
        ballot_revision: u32,
    },
    NeedBallotReveal(GroupBallotRevealRequest),
    NeedDecisionResolution {
        pending: Vec<DecisionRevisionRef>,
    },
    NeedFinalization {
        plan: GroupPlanIdentity,
    },
    /// The narrowed answer still failed independent audit; no plan is approved.
    EndWithoutConsensus,
    /// Nothing is ever scheduled here.
    Terminal(GroupPhase),
}

/// A proposal, bound to the position it was computed from.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct GroupProgression {
    pub binding: GroupPhaseBinding,
    pub trigger: GroupProgressionTrigger,
    /// An explicit advance taken from this pause: `Resumed` must name it before acting.
    pub resume_first: Option<PauseReason>,
    pub decision: GroupProgressionDecision,
}

/// What this phase generation has and lacks.
pub fn read_phase_progress(
    projection: &GroupProjection,
) -> Result<GroupPhaseProgress, GroupMachineError> {
    Evidence::read(projection)?.progress()
}

/// Allow one fresh audit attempt on timeout, or another after an explicit insufficient-results resume.
pub(crate) fn audit_timeout_retry(
    projection: &GroupProjection,
    call: &kcoder_state::group_chat::GroupCallFact,
) -> bool {
    use kcoder_types::group_chat::{GroupCallOutcome, GroupCallPurpose};
    let (Some(room), Some(end)) = (projection.room(), call.settlement.as_ref()) else {
        return false;
    };
    matches!(call.start.purpose, GroupCallPurpose::Audit { .. })
        && room.phase == GroupPhase::Auditing
        && room.phase_generation == call.start.snapshot.phase_generation
        && end.settled.outcome == GroupCallOutcome::Timeout
        && ((room.policy.automatic_workflow && call.start.retry_of.is_none())
            || projection.last_resumed().is_some_and(|(sequence, reason)| {
                reason == PauseReason::InsufficientResults && sequence > end.sequence
            }))
}

/// A manual resume authorizes one more attempt for a missed participant or author slot.
pub(crate) fn resumed_missed_call(
    projection: &GroupProjection,
    call: &kcoder_state::group_chat::GroupCallFact,
) -> bool {
    use kcoder_types::ProviderFailureCategory::{AuthenticationError, Forbidden};
    use kcoder_types::group_chat::{GroupCallOutcome, GroupCallPurpose, GroupResponseEffect};
    let (Some(room), Some(end)) = (projection.room(), call.settlement.as_ref()) else {
        return false;
    };
    let pause_reason = match call.start.purpose {
        GroupCallPurpose::Proposal {}
        | GroupCallPurpose::Review {}
        | GroupCallPurpose::Ballot { .. }
        | GroupCallPurpose::Audit { .. } => PauseReason::InsufficientResults,
        GroupCallPurpose::ListDecisions {} | GroupCallPurpose::Draft { .. } => {
            PauseReason::AuthorUnavailable
        }
        _ => return false,
    };
    room.phase_generation == call.start.snapshot.phase_generation
        && end.settled.response_effect == Some(GroupResponseEffect::Missed)
        && matches!(
            end.settled.outcome,
            GroupCallOutcome::ProviderError
                | GroupCallOutcome::NoSubmission
                | GroupCallOutcome::Timeout
        )
        && !matches!(
            end.settled.provider_failure,
            Some(AuthenticationError | Forbidden)
        )
        && projection
            .last_resumed()
            .is_some_and(|(sequence, reason)| reason == pause_reason && sequence > end.sequence)
}

/// Require positive audits on the current version before automatically finalizing.
pub(crate) fn automatic_finalization_ready(
    projection: &GroupProjection,
) -> Result<bool, GroupMachineError> {
    Evidence::read(projection)?.automatic_finalization_ready()
}

/// Evaluates one trigger against the current evidence. See the module documentation.
pub fn evaluate_progression(
    projection: &GroupProjection,
    trigger: GroupProgressionTrigger,
) -> Result<GroupProgression, GroupMachineError> {
    let mut evidence = Evidence::read(projection)?;
    let progress = evidence.progress()?;
    if trigger == GroupProgressionTrigger::HostCheckIn
        && evidence.room.paused.is_none()
        && evidence.room.policy.model_auto_arbitration()
    {
        let work = match &progress.work {
            GroupPhaseWork::Parallel(work)
            | GroupPhaseWork::Voting(work)
            | GroupPhaseWork::VotesRevealed { work, .. } => Some(work),
            _ => None,
        };
        // Preserve the actual roster/results used for the tally. Only its barrier
        // may ignore outstanding parallel requests, never their vote or audit.
        use kcoder_types::group_chat::{AcceptedSubmission, GroupCallPurpose};
        evidence.host_has_results = work.is_some_and(|work| {
            work.usable_results > 0
                && evidence
                    .calls
                    .iter()
                    .filter(|call| {
                        call.start.member_id == evidence.room.author
                            && call.start.snapshot.charter_revision
                                == evidence.room.charter_revision
                            && matches!(call.start.purpose, GroupCallPurpose::Converge { .. })
                    })
                    .max_by_key(|call| call.started_sequence)
                    .is_some_and(|call| {
                        matches!(call.start.purpose, GroupCallPurpose::Converge { after_messages }
                        if after_messages as usize == work.usable_results)
                            && call.settlement.as_ref().is_some_and(|end| {
                                matches!(&end.settled.submission,
                        Some(AcceptedSubmission::ConvergenceJudged(judgment)) if judgment.close)
                            })
                    })
        });
    }
    let (decision, resume_first) = decide::decide(&evidence, &progress, trigger)?;
    Ok(GroupProgression {
        binding: progress.binding,
        trigger,
        resume_first,
        decision,
    })
}

/// The floor policy proved that quiet elapsed, or the message limit was
/// reached. The phase graph still requires all current work to drain.
pub(super) fn finish_discussion(
    projection: &GroupProjection,
) -> Result<GroupProgression, GroupMachineError> {
    let evidence = Evidence::read(projection)?;
    let decision = decide::finish_discussion(&evidence)?;
    Ok(GroupProgression {
        binding: evidence.binding(None),
        trigger: GroupProgressionTrigger::Automatic,
        resume_first: None,
        decision,
    })
}

#[cfg(test)]
#[path = "machine/tests.rs"]
mod tests;
