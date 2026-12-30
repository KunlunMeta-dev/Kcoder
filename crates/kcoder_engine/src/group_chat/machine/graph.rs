//! The phase graph and the trigger table, the only place either is written down.
//!
//! | Phase | `Automatic` | `UserStart` | `UserAdvance` |
//! | --- | --- | --- | --- |
//! | `Configuring` | await start | `Proposing` | illegal |
//! | `Proposing` | `Reviewing`, or pause | illegal | `Reviewing`, or `Discussing` under two |
//! | `Reviewing` | `Discussing`, or pause | illegal | `Discussing` |
//! | `Discussing` | needs floor policy | illegal | `ListingDecisions` |
//! | `ListingDecisions` | human gate | illegal | same as `Automatic` |
//! | `Voting` | reveal, or pause | illegal | reveal without quorum |
//! | `UserResolving` | human gate | illegal | same as `Automatic` |
//! | `Drafting` | `Auditing` on a live plan | illegal | same as `Automatic` |
//! | `Auditing` | `AwaitingFinal` or `Drafting`, or pause | illegal | also without quorum |
//! | `AwaitingFinal` | human gate | illegal | redraft an unedited rejected plan, otherwise human gate |
//! | `Finalized`, `Closed` | terminal | rejected | rejected |
use super::{GroupMachineError, GroupProgressionTrigger};
use GroupProgressionTrigger::{Automatic, UserAdvance, UserStart};
use PhaseChangeReason::{
    CharterRevised, Completed, DecisionEdited, PlanReturned, Skipped, UserAbandoned, UserAdvanced,
};
use kcoder_types::group_chat::{GroupCallPurpose, GroupPhase, PauseReason, PhaseChangeReason};

use GroupPhase as Phase;

/// A legal `PhaseChanged`: the edge, and the reasons it may record. Any other row is impossible
/// for this product whatever the fold allowed, so reading one fails.
pub(super) struct Edge {
    pub(super) from: Phase,
    pub(super) to: Phase,
    pub(super) reasons: &'static [PhaseChangeReason],
}

const fn edge(from: Phase, to: Phase, reasons: &'static [PhaseChangeReason]) -> Edge {
    Edge { from, to, reasons }
}

const FORWARD: &[PhaseChangeReason] = &[Completed, UserAdvanced];
const SKIP: &[PhaseChangeReason] = &[Skipped, UserAdvanced];
/// Written by later command planning, and legal here so that replay can read them.
const RETREAT: &[PhaseChangeReason] = &[UserAbandoned, CharterRevised];

pub(super) const EDGES: &[Edge] = &[
    edge(Phase::Configuring, Phase::Proposing, FORWARD),
    edge(Phase::Proposing, Phase::Reviewing, FORWARD),
    edge(Phase::Proposing, Phase::Discussing, SKIP),
    edge(Phase::Reviewing, Phase::Discussing, FORWARD),
    edge(Phase::Discussing, Phase::ListingDecisions, FORWARD),
    edge(Phase::ListingDecisions, Phase::Voting, FORWARD),
    edge(Phase::ListingDecisions, Phase::UserResolving, SKIP),
    edge(Phase::Voting, Phase::ListingDecisions, &[DecisionEdited]),
    edge(Phase::Voting, Phase::UserResolving, FORWARD),
    edge(Phase::UserResolving, Phase::Drafting, FORWARD),
    edge(Phase::Drafting, Phase::Auditing, FORWARD),
    edge(Phase::Auditing, Phase::AwaitingFinal, FORWARD),
    edge(Phase::Auditing, Phase::Drafting, &[PlanReturned]),
    edge(Phase::AwaitingFinal, Phase::Drafting, FORWARD),
    edge(Phase::Proposing, Phase::Discussing, RETREAT),
    edge(Phase::Reviewing, Phase::Discussing, RETREAT),
    edge(Phase::ListingDecisions, Phase::Discussing, RETREAT),
    edge(Phase::Voting, Phase::Discussing, RETREAT),
    edge(Phase::UserResolving, Phase::Discussing, RETREAT),
    edge(Phase::Drafting, Phase::Discussing, RETREAT),
    edge(Phase::Auditing, Phase::Discussing, RETREAT),
    edge(Phase::AwaitingFinal, Phase::Discussing, RETREAT),
    edge(Phase::Finalized, Phase::Discussing, &[CharterRevised]),
    edge(Phase::Closed, Phase::Discussing, &[CharterRevised]),
];

pub(super) fn is_legal_edge(from: Phase, to: Phase, reason: PhaseChangeReason) -> bool {
    EDGES
        .iter()
        .any(|edge| edge.from == from && edge.to == to && edge.reasons.contains(&reason))
}

pub(super) fn is_terminal(phase: Phase) -> bool {
    matches!(phase, Phase::Finalized | Phase::Closed)
}

/// The phases whose calls all share the frozen phase snapshot.
pub(super) fn has_frozen_input(phase: Phase) -> bool {
    matches!(
        phase,
        Phase::Proposing | Phase::Reviewing | Phase::Voting | Phase::Auditing
    )
}

/// Whether a trigger means anything here. `Ok(false)` is a terminal phase asked to look at
/// itself, which is an answer rather than an error.
pub(super) fn check_trigger(
    phase: Phase,
    trigger: GroupProgressionTrigger,
) -> Result<bool, GroupMachineError> {
    match (phase, trigger) {
        (phase, GroupProgressionTrigger::HostCheckIn) if phase.permits_partial_check() => Ok(true),
        (_, GroupProgressionTrigger::HostCheckIn) => {
            Err(GroupMachineError::IllegalTrigger { trigger, phase })
        }
        (Phase::Finalized | Phase::Closed, Automatic) => Ok(false),
        (Phase::Finalized | Phase::Closed, UserStart | UserAdvance) => {
            Err(GroupMachineError::Terminal(phase))
        }
        (Phase::Configuring, Automatic | UserStart) => Ok(true),
        (Phase::Configuring, UserAdvance) | (_, UserStart) => {
            Err(GroupMachineError::IllegalTrigger { trigger, phase })
        }
        (_, Automatic | UserAdvance) => Ok(true),
    }
}

/// A user may explicitly accept incomplete work after the corresponding pause.
/// Discussion can leave a spent discussion allocation and enter the closing stages.
pub(super) fn advances_through_pause(phase: Phase, reason: PauseReason) -> bool {
    match reason {
        PauseReason::InsufficientResults => has_frozen_input(phase),
        PauseReason::BudgetReached => phase == Phase::Discussing || has_frozen_input(phase),
        _ => false,
    }
}

/// The purposes a phase can contain. A summary condenses what exists, so it fits anywhere.
pub(super) fn purpose_fits_phase(phase: Phase, purpose: &GroupCallPurpose) -> bool {
    use GroupCallPurpose as Purpose;
    match purpose {
        Purpose::Summary {}
        | Purpose::RecorderAnswer { .. }
        | Purpose::ConsultAnswer { .. }
        | Purpose::MessageSummary { .. }
        | Purpose::Minutes {} => true,
        Purpose::Proposal {} => phase == Phase::Proposing,
        Purpose::Review {} => phase == Phase::Reviewing,
        Purpose::FloorBid { .. } | Purpose::Speak { .. } => phase == Phase::Discussing,
        Purpose::ListDecisions {} => phase == Phase::ListingDecisions,
        Purpose::Ballot { .. } => phase == Phase::Voting,
        Purpose::Draft { .. } => phase == Phase::Drafting,
        Purpose::Audit { .. } => phase == Phase::Auditing,
        Purpose::Arbitrate {} => phase == Phase::UserResolving,
        Purpose::Converge { .. } => phase == Phase::Discussing || phase.permits_partial_check(),
    }
}
