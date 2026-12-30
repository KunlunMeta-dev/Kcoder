//! From progress and one trigger to one proposal. The table is in `graph.rs`.
use super::evidence::Evidence;
use super::graph;
use super::{
    GroupAuditProgress, GroupAuthorWork, GroupBallotRevealRequest,
    GroupDecisionConfirmationProgress, GroupDrainRequirement, GroupMachineError, GroupParallelWork,
    GroupPhaseProgress, GroupPhaseTransition, GroupPhaseWork, GroupPlanVoidRequirement,
    GroupProgressionDecision, GroupProgressionTrigger, GroupWorkPurpose,
};
use kcoder_types::group_chat::{
    GROUP_MIN_MEMBERS, GroupMemberId, GroupPhase, PauseReason, PhaseChangeReason, PlanVoidReason,
};

use GroupMachineError as Error;
use GroupPhase as Phase;
use GroupProgressionDecision as Decision;
use GroupProgressionTrigger as Trigger;
use PhaseChangeReason as Reason;

type Decided = Result<Decision, Error>;

/// One edge to propose, before the checks every edge has in common.
struct Step {
    to: Phase,
    reason: Reason,
    skipped: Option<Phase>,
    plan_void: Option<GroupPlanVoidRequirement>,
    missing: Vec<GroupMemberId>,
}

impl Step {
    fn to(to: Phase, reason: Reason) -> Self {
        Self {
            to,
            reason,
            skipped: None,
            plan_void: None,
            missing: Vec::new(),
        }
    }

    fn missing(mut self, work: &GroupParallelWork) -> Self {
        self.missing = work.missing().cloned().collect();
        self
    }

    fn skipping(mut self, phase: Phase) -> Self {
        self.skipped = Some(phase);
        self
    }
}

pub(super) fn decide(
    evidence: &Evidence<'_>,
    progress: &GroupPhaseProgress,
    trigger: Trigger,
) -> Result<(Decision, Option<PauseReason>), Error> {
    let phase = evidence.room.phase;
    if !graph::check_trigger(phase, trigger)? {
        return Ok((Decision::Terminal(phase), None));
    }
    let Some(reason) = evidence.room.paused else {
        return Ok((decide_running(evidence, progress, trigger)?, None));
    };
    if matches!(trigger, Trigger::Automatic | Trigger::HostCheckIn) {
        return Ok((Decision::Paused(reason), None));
    }
    if !graph::advances_through_pause(phase, reason) {
        return Err(Error::BlockedByPause(reason));
    }
    // A second `Paused` row would be refused, so a room that cannot go on stays as it is.
    match decide_running(evidence, progress, trigger)? {
        Decision::Pause(_) => Ok((Decision::Paused(reason), None)),
        decision => Ok((decision, Some(reason))),
    }
}

fn decide_running(
    evidence: &Evidence<'_>,
    progress: &GroupPhaseProgress,
    trigger: Trigger,
) -> Decided {
    match &progress.work {
        GroupPhaseWork::PreStart { online_members } => start(evidence, *online_members, trigger),
        GroupPhaseWork::Parallel(work) => parallel(evidence, work, trigger),
        GroupPhaseWork::Discussion => match trigger {
            Trigger::UserAdvance => enter(
                evidence,
                Step::to(Phase::ListingDecisions, Reason::UserAdvanced),
            ),
            _ => Ok(Decision::NeedFloorPolicy),
        },
        GroupPhaseWork::Author(work) => Ok(author(work, progress.unresolved_calls.is_empty())),
        GroupPhaseWork::DecisionConfirmation(gate) => confirmation(evidence, gate),
        // `VotingOpened` needs a voter, and every frozen participant has been removed.
        GroupPhaseWork::VotingNotOpened { roster, .. } if roster.is_empty() => {
            Ok(Decision::Pause(PauseReason::InsufficientResults))
        }
        GroupPhaseWork::VotingNotOpened {
            roster,
            decisions,
            next_ballot_revision,
        } => Ok(Decision::NeedVotingOpened {
            roster: roster.clone(),
            decisions: decisions.clone(),
            ballot_revision: *next_ballot_revision,
        }),
        GroupPhaseWork::Voting(work) => voting(evidence, progress, work, trigger),
        GroupPhaseWork::VotesRevealed { work, .. } => {
            let step = Step::to(Phase::UserResolving, forward_reason(trigger)).missing(work);
            enter(evidence, step)
        }
        GroupPhaseWork::DecisionResolution { pending } if pending.is_empty() => {
            enter(evidence, Step::to(Phase::Drafting, forward_reason(trigger)))
        }
        GroupPhaseWork::DecisionResolution { pending } => Ok(Decision::NeedDecisionResolution {
            pending: pending.clone(),
        }),
        GroupPhaseWork::PlanAccepted { .. } => {
            enter(evidence, Step::to(Phase::Auditing, forward_reason(trigger)))
        }
        GroupPhaseWork::Audit(audit) => audit_phase(evidence, audit, trigger),
        GroupPhaseWork::Finalization { .. }
            if trigger == Trigger::UserAdvance
                && evidence.room.plan.as_ref().is_some_and(|plan| {
                    !plan.edited_by_user_after_audit
                        && (plan.audits.is_empty()
                            || plan.audits.iter().any(|audit| !audit.report.faithful))
                }) =>
        {
            enter(evidence, Step::to(Phase::Drafting, Reason::UserAdvanced))
        }
        GroupPhaseWork::Finalization { .. }
            if trigger == Trigger::Automatic
                && evidence.room.policy.automatic_workflow
                && evidence.room.policy.model_auto_arbitration()
                && evidence.room.plan.as_ref().is_some_and(|plan| {
                    !plan.edited_by_user_after_audit
                        && plan.audits.iter().any(|audit| !audit.report.faithful)
                })
                && (review_made_progress(evidence)
                    || super::super::context::use_fresh_outline(evidence.projection, false)
                    || evidence
                        .projection
                        .phase_history()
                        .iter()
                        .rev()
                        .take_while(|phase| {
                            !(phase.from == Phase::UserResolving
                                && phase.snapshot.phase == Phase::Drafting)
                        })
                        .filter(|phase| {
                            phase.from == Phase::AwaitingFinal
                                && phase.snapshot.phase == Phase::Drafting
                                && phase.reason == Reason::Completed
                        })
                        .take(3)
                        .count()
                        < if evidence.room.plan.as_ref().is_some_and(|plan| {
                            super::super::context::better_reviewed_predecessor(
                                evidence.projection,
                                plan,
                            )
                            .is_some()
                        }) {
                            3
                        } else if evidence.room.plan.as_ref().is_some_and(|plan| {
                            plan.audits.iter().any(|audit| audit.report.faithful)
                        }) {
                            2
                        } else {
                            1
                        }) =>
        {
            // A regressing rewrite gets one bounded repair using the better baseline.
            enter(evidence, Step::to(Phase::Drafting, Reason::Completed))
        }
        GroupPhaseWork::Finalization { .. }
            if trigger == Trigger::Automatic
                && evidence.room.policy.automatic_workflow
                && evidence.room.policy.model_auto_arbitration()
                && evidence.room.plan.as_ref().is_some_and(|plan| {
                    !plan.edited_by_user_after_audit
                        && plan.audits.iter().any(|audit| !audit.report.faithful)
                }) =>
        {
            Ok(Decision::EndWithoutConsensus)
        }
        GroupPhaseWork::Finalization { plan } => {
            Ok(Decision::NeedFinalization { plan: plan.clone() })
        }
        GroupPhaseWork::Terminal => Err(Error::Terminal(evidence.room.phase)),
    }
}

// After the fixed repair budget, allow another independent audit only when this
// version strictly beats every comparable review in the current decision round.
// Rewording the same objection or alternating between two versions cannot loop.
fn review_made_progress(evidence: &Evidence<'_>) -> bool {
    let Some(plan) = &evidence.room.plan else {
        return false;
    };
    let Some(lineage) = evidence
        .projection
        .phase_history()
        .iter()
        .rev()
        .find(|phase| {
            phase.from == Phase::UserResolving && phase.snapshot.phase == Phase::Drafting
        })
    else {
        return false;
    };
    let Some(current) = evidence.projection.plan_version(plan.version) else {
        return false;
    };
    let score = |fact: &kcoder_state::group_chat::GroupPlanFact| {
        let approvals = fact
            .audits
            .iter()
            .filter(|audit| audit.audit.report.faithful)
            .count();
        let issues = fact
            .audits
            .iter()
            .map(|audit| audit.audit.report.issues.len())
            .sum::<usize>();
        (approvals, std::cmp::Reverse(issues))
    };
    let best = evidence
        .projection
        .plan_versions()
        .filter(|old| {
            old.sequence > lineage.sequence
                && old.version < current.version
                && old.audits.len() == current.audits.len()
                && old.audits.iter().all(|review| {
                    current
                        .audits
                        .iter()
                        .any(|latest| latest.audit.member_id == review.audit.member_id)
                })
        })
        .map(score)
        .max();
    best.is_some_and(|best| score(current) > best)
}

fn forward_reason(trigger: Trigger) -> Reason {
    if trigger == Trigger::UserAdvance {
        Reason::UserAdvanced
    } else {
        Reason::Completed
    }
}

pub(super) fn finish_discussion(evidence: &Evidence<'_>) -> Decided {
    if evidence.room.phase != Phase::Discussing || evidence.room.paused.is_some() {
        return Err(Error::InconsistentProjection(
            "discussion completion requires a running discussion",
        ));
    }
    enter(
        evidence,
        Step::to(Phase::ListingDecisions, Reason::Completed),
    )
}

fn start(evidence: &Evidence<'_>, online: usize, trigger: Trigger) -> Decided {
    if trigger != Trigger::UserStart {
        return Ok(Decision::AwaitingStart);
    }
    if online < GROUP_MIN_MEMBERS {
        return Err(Error::TooFewOnlineMembers {
            online,
            required: GROUP_MIN_MEMBERS,
        });
    }
    enter(evidence, Step::to(Phase::Proposing, Reason::UserAdvanced))
}

fn waiting(work: &GroupParallelWork) -> Decision {
    Decision::Waiting {
        outstanding: work.outstanding().cloned().collect(),
        fallback_candidates: Vec::new(),
    }
}

fn parallel(evidence: &Evidence<'_>, work: &GroupParallelWork, trigger: Trigger) -> Decided {
    let proposing = work.purpose == GroupWorkPurpose::Proposal;
    let next = if proposing {
        Phase::Reviewing
    } else {
        Phase::Discussing
    };
    if trigger == Trigger::UserAdvance {
        if let Some(drain) = drain_requirement(evidence) {
            return Ok(drain);
        }
        if proposing && work.usable_results < work.required_results {
            let step = Step::to(Phase::Discussing, Reason::Skipped)
                .skipping(Phase::Reviewing)
                .missing(work);
            return enter(evidence, step);
        }
        return enter(evidence, Step::to(next, Reason::UserAdvanced).missing(work));
    }
    if !work.all_terminal() && !evidence.host_has_results {
        return Ok(waiting(work));
    }
    if work.usable_results < work.required_results {
        // Model auto arbitration goes on with what exists: one proposal or one review is
        // enough to discuss. With nothing usable every call failed, which stays a pause.
        if auto_arbitrates(evidence) && work.usable_results > 0 {
            let step = if proposing {
                Step::to(Phase::Discussing, Reason::Skipped).skipping(Phase::Reviewing)
            } else {
                Step::to(Phase::Discussing, Reason::Completed)
            };
            return enter(evidence, step.missing(work));
        }
        return Ok(Decision::Pause(PauseReason::InsufficientResults));
    }
    enter(evidence, Step::to(next, Reason::Completed).missing(work))
}

/// Whether the host settles what the members could not, instead of the user.
fn auto_arbitrates(evidence: &Evidence<'_>) -> bool {
    evidence.room.policy.model_auto_arbitration()
}

/// A slot nobody can fill any more pauses the room. Otherwise the slot waits, with the members
/// who could still take it over. A former author's unsettled call may yet be accepted, so
/// nothing has run out while one is live.
fn author(work: &GroupAuthorWork, nothing_running: bool) -> Decision {
    let spent = work.work.status.is_terminal() && work.fallback_candidates.is_empty();
    if spent && nothing_running {
        return Decision::Pause(PauseReason::AuthorUnavailable);
    }
    Decision::Waiting {
        outstanding: if work.work.status.is_terminal() {
            Vec::new()
        } else {
            vec![work.work.clone()]
        },
        fallback_candidates: work.fallback_candidates.clone(),
    }
}

fn confirmation(evidence: &Evidence<'_>, gate: &GroupDecisionConfirmationProgress) -> Decided {
    if !gate.confirmed {
        return Ok(Decision::NeedDecisionConfirmation {
            decisions: gate.decisions.clone(),
        });
    }
    if gate.decisions.is_empty() {
        let step = Step::to(Phase::UserResolving, Reason::Skipped).skipping(Phase::Voting);
        return enter(evidence, step);
    }
    enter(evidence, Step::to(Phase::Voting, Reason::Completed))
}

fn voting(
    evidence: &Evidence<'_>,
    progress: &GroupPhaseProgress,
    work: &GroupParallelWork,
    trigger: Trigger,
) -> Decided {
    if trigger != Trigger::UserAdvance {
        if !work.all_terminal() && !evidence.host_has_results {
            return Ok(waiting(work));
        }
        // Too few ballots: with model auto arbitration the votes are revealed as they are
        // and the host arbitrates whatever they leave open.
        if work.usable_results < work.required_results && !auto_arbitrates(evidence) {
            return Ok(Decision::Pause(PauseReason::InsufficientResults));
        }
    }
    if let Some(drain) = drain_requirement(evidence) {
        return Ok(drain);
    }
    let (Some(snapshot), Some(ballot_revision)) =
        (progress.binding.snapshot, progress.binding.ballot_revision)
    else {
        return Err(Error::InconsistentProjection(
            "an open round has no binding",
        ));
    };
    Ok(Decision::NeedBallotReveal(GroupBallotRevealRequest {
        ballot_revision,
        snapshot,
        responded: work
            .work
            .iter()
            .filter(|item| item.status.is_submitted())
            .map(|item| item.member_id.clone())
            .collect(),
        no_response: work.missing().cloned().collect(),
    }))
}

fn audit_phase(evidence: &Evidence<'_>, audit: &GroupAuditProgress, trigger: Trigger) -> Decided {
    let work = &audit.work;
    let quorum = !work.work.is_empty() && work.usable_results >= work.required_results;
    if trigger == Trigger::UserAdvance {
        if let Some(drain) = drain_requirement(evidence) {
            return Ok(drain);
        }
        if !quorum {
            return final_step(evidence, audit, Reason::UserAdvanced);
        }
    } else if !work.work.is_empty() && !work.all_terminal() {
        return Ok(waiting(work));
    } else if !quorum {
        return Ok(Decision::Pause(PauseReason::InsufficientResults));
    }
    if audit.unfaithful_reports > 0 && audit.returned_revisions < audit.max_plan_revisions {
        let mut step = Step::to(Phase::Drafting, Reason::PlanReturned).missing(work);
        step.plan_void = (!audit.plan_voided).then_some(GroupPlanVoidRequirement {
            version: audit.plan.version,
            reason: PlanVoidReason::AuditReturned,
        });
        return enter(evidence, step);
    }
    final_step(evidence, audit, forward_reason(trigger))
}

/// `AwaitingFinal` needs the plan its audits are about, so a written return cannot go there.
fn final_step(evidence: &Evidence<'_>, audit: &GroupAuditProgress, reason: Reason) -> Decided {
    if audit.plan_voided {
        return Err(Error::ConflictingHistory(
            "the plan was returned and the audits do not return it",
        ));
    }
    enter(
        evidence,
        Step::to(Phase::AwaitingFinal, reason).missing(&audit.work),
    )
}

fn drain_requirement(evidence: &Evidence<'_>) -> Option<Decision> {
    let calls = evidence.unresolved_calls();
    let floor_token = evidence
        .room
        .floor
        .holder
        .as_ref()
        .map(|holder| holder.token.clone());
    if calls.is_empty() && floor_token.is_none() {
        return None;
    }
    Some(Decision::Drain(GroupDrainRequirement {
        calls,
        floor_token,
    }))
}

/// Every proposal comes through here, so none can leave the graph, skip a drain or reuse a
/// generation.
fn enter(evidence: &Evidence<'_>, step: Step) -> Decided {
    if let Some(drain) = drain_requirement(evidence) {
        return Ok(drain);
    }
    let room = evidence.room;
    if !graph::is_legal_edge(room.phase, step.to, step.reason) {
        return Err(Error::InconsistentProjection(
            "the proposed phase change is not in the graph",
        ));
    }
    let next_generation = room
        .phase_generation
        .checked_add(1)
        .ok_or(Error::GenerationExhausted)?;
    Ok(Decision::EnterPhase(GroupPhaseTransition {
        from: room.phase,
        to: step.to,
        reason: step.reason,
        next_generation,
        charter_revision: room.charter_revision,
        skipped: step.skipped,
        plan_void: step.plan_void,
        missing: step.missing,
    }))
}
