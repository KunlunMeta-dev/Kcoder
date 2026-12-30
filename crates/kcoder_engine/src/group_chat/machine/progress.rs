//! What each phase has and lacks, read from folded evidence.
use super::evidence::Evidence;
use super::work::Slots;
use super::{
    GroupAuditProgress, GroupAuthorWork, GroupDecisionConfirmationProgress, GroupLogicalWork,
    GroupMachineError, GroupParallelWork, GroupPhaseProgress, GroupPhaseWork, GroupPlanIdentity,
    GroupWorkPurpose, GroupWorkStatus,
};
use kcoder_state::group_chat::{
    GroupDecisionConfirmation, GroupPhaseEntry, GroupPlanFact, GroupVotingEnd, GroupVotingRound,
};
use kcoder_types::group_chat::{
    AcceptedSubmission, DecisionRevisionRef, DecisionState, GROUP_MIN_MEMBERS, GroupCallId,
    GroupCallPurpose, GroupMemberId, GroupPhase, MemberStatus, PhaseChangeReason, PlanAuditReport,
    PlanVoidReason,
};

use GroupMachineError as Error;
use GroupPhase as Phase;

impl Evidence<'_> {
    pub(super) fn automatic_finalization_ready(&self) -> Result<bool, Error> {
        if self.room.phase != Phase::AwaitingFinal || self.room.paused.is_some() {
            return Ok(false);
        }
        let (plan, fact) = self.live_plan()?;
        if fact.edited_by_user_after_audit || fact.voided.is_some() {
            return Ok(false);
        }
        let Some(entry) = self.projection.phase_entries().iter().rev().find(|entry| {
            entry.snapshot.phase == Phase::Auditing
                && entry.plan.as_ref().is_some_and(|audited| {
                    audited.version == plan.version && audited.sha256.as_ref() == plan.sha256
                })
        }) else {
            return Ok(false);
        };
        let (_, author) = self.plan_origin(fact)?;
        let auditors: Vec<_> = entry
            .participants
            .iter()
            .filter(|member| *member != author)
            .collect();
        let required = GROUP_MIN_MEMBERS.min(auditors.len());
        let mut accepted = std::collections::BTreeSet::new();
        for audit in &fact.audits {
            let call =
                self.projection
                    .call(&audit.audit.call_id)
                    .ok_or(Error::InconsistentProjection(
                        "an accepted audit has no call",
                    ))?;
            if call.start.snapshot.phase_generation != entry.snapshot.phase_generation {
                continue;
            }
            let report = &audit.audit.report;
            if !auditors.contains(&&audit.audit.member_id)
                || report.plan_version != plan.version
                || report.plan_sha256 != plan.sha256
                || !report.faithful
            {
                return Ok(false);
            }
            accepted.insert(&audit.audit.member_id);
        }
        Ok(required > 0 && accepted.len() >= required)
    }

    pub(super) fn progress(&self) -> Result<GroupPhaseProgress, Error> {
        let (work, ballot_revision) = self.phase_work()?;
        Ok(GroupPhaseProgress {
            binding: self.binding(ballot_revision),
            paused: self.room.paused,
            unresolved_calls: self.unresolved_calls(),
            work,
        })
    }

    fn phase_work(&self) -> Result<(GroupPhaseWork, Option<u32>), Error> {
        let work = match self.room.phase {
            Phase::Finalized | Phase::Closed => GroupPhaseWork::Terminal,
            Phase::Configuring => GroupPhaseWork::PreStart {
                online_members: self.online_participants(),
            },
            Phase::Proposing => self.member_work(GroupWorkPurpose::Proposal, |purpose| {
                matches!(purpose, GroupCallPurpose::Proposal {})
            })?,
            Phase::Reviewing => self.member_work(GroupWorkPurpose::Review, |purpose| {
                matches!(purpose, GroupCallPurpose::Review {})
            })?,
            Phase::Discussing => GroupPhaseWork::Discussion,
            Phase::ListingDecisions => self.listing_work()?,
            Phase::Voting => return self.voting_work(),
            Phase::UserResolving => self.resolution_work()?,
            Phase::Drafting => self.drafting_work()?,
            Phase::Auditing => self.audit_work()?,
            Phase::AwaitingFinal => GroupPhaseWork::Finalization {
                plan: self.live_plan()?.0,
            },
        };
        Ok((work, None))
    }

    /// Every roster member has a slot. A call from anyone else would be a result the frozen
    /// roster never asked for, and dropping it quietly would hide accepted content.
    fn roster_work(
        &self,
        purpose: GroupWorkPurpose,
        slots: &Slots<'_>,
        roster: &[GroupMemberId],
        required_results: usize,
    ) -> Result<GroupParallelWork, Error> {
        if !slots.members().all(|member| roster.contains(member)) {
            return Err(Error::ConflictingHistory(
                "a call came from a member outside the frozen roster",
            ));
        }
        let work = roster
            .iter()
            .map(|member| self.recoverable_slot(slots, member))
            .collect::<Result<Vec<_>, Error>>()?;
        Ok(GroupParallelWork {
            purpose,
            usable_results: work
                .iter()
                .filter(|item| item.status.is_submitted())
                .count(),
            required_results,
            work,
        })
    }

    fn recoverable_slot(
        &self,
        slots: &Slots<'_>,
        member: &GroupMemberId,
    ) -> Result<GroupLogicalWork, Error> {
        let status = self.member_status(member)?;
        let online = matches!(status, MemberStatus::Online {});
        let mut slot = slots.work(member, status)?;
        if online
            && let GroupWorkStatus::Exhausted { call_id } = &slot.status
            && let Some(call) = self.projection.call(call_id)
        {
            let cause = if super::audit_timeout_retry(self.projection, call) {
                Some(super::GroupRetryCause::AuditTimeout)
            } else if super::resumed_missed_call(self.projection, call) {
                Some(super::GroupRetryCause::UserResumed)
            } else {
                None
            };
            if let Some(cause) = cause {
                slot.status = GroupWorkStatus::AwaitingRetry {
                    call_id: call_id.clone(),
                    cause,
                };
            }
        }
        Ok(slot)
    }

    fn member_work(
        &self,
        purpose: GroupWorkPurpose,
        pick: impl Fn(&GroupCallPurpose) -> bool,
    ) -> Result<GroupPhaseWork, Error> {
        let slots = Slots::collect(&self.calls, pick)?;
        let roster = &self.entry()?.participants;
        let work = self.roster_work(purpose, &slots, roster, GROUP_MIN_MEMBERS)?;
        Ok(GroupPhaseWork::Parallel(work))
    }

    /// The slot belongs to the room's author until someone's result is accepted. After that it
    /// belongs to the phase, so changing the author does not ask for the work again.
    fn author_work(
        &self,
        purpose: GroupWorkPurpose,
        entry: &GroupPhaseEntry,
        slots: &Slots<'_>,
    ) -> Result<GroupAuthorWork, Error> {
        let submitted = slots.sole_submission()?;
        let owner = submitted.map_or(&self.room.author, |(member, _)| member);
        let work = self.recoverable_slot(slots, owner)?;
        let mut fallback_candidates = Vec::new();
        for member in self.online_members() {
            let spent = self.recoverable_slot(slots, member)?.status.is_terminal();
            if member != owner && !spent {
                fallback_candidates.push(member.clone());
            }
        }
        Ok(GroupAuthorWork {
            purpose,
            phase_author: entry.author.clone(),
            work,
            fallback_candidates,
        })
    }

    fn listing_work(&self) -> Result<GroupPhaseWork, Error> {
        if self.projection.phase_history().last().is_some_and(|fact| {
            fact.reason == kcoder_types::group_chat::PhaseChangeReason::DecisionEdited
        }) {
            let decisions = self.open_decisions();
            let entry = self.entry()?;
            let accepted_at = self.governing_list_settlement()?;
            return Ok(GroupPhaseWork::DecisionConfirmation(
                GroupDecisionConfirmationProgress {
                    confirmed: self
                        .confirmation_of(entry.sequence.max(accepted_at), &decisions)
                        .is_some(),
                    decisions,
                },
            ));
        }
        let slots = Slots::collect(&self.calls, |purpose| {
            matches!(purpose, GroupCallPurpose::ListDecisions {})
        })?;
        let Some((_, accepted_at)) = slots.sole_submission()? else {
            let work = self.author_work(GroupWorkPurpose::ListDecisions, self.entry()?, &slots)?;
            return Ok(GroupPhaseWork::Author(work));
        };
        let decisions = self.open_decisions();
        Ok(GroupPhaseWork::DecisionConfirmation(
            GroupDecisionConfirmationProgress {
                confirmed: self.confirmation_of(accepted_at, &decisions).is_some(),
                decisions,
            },
        ))
    }

    /// The one rule for a confirmed list, in `ListingDecisions` and every phase after it. The
    /// latest confirmation counts, if it came after the accepted list it answers and names every
    /// open decision at its current revision, so an edit needs a new one. Removing a decision
    /// does not, because what was confirmed still stands without it. A decision the user already
    /// resolved stays bound: it is not open, so it needs no confirmation and no vote.
    fn confirmation_of(
        &self,
        accepted_at: u64,
        open: &[DecisionRevisionRef],
    ) -> Option<&GroupDecisionConfirmation> {
        self.projection
            .decision_confirmations()
            .last()
            .filter(|confirmation| confirmation.sequence > accepted_at)
            .filter(|confirmation| {
                open.iter()
                    .all(|item| confirmation.decisions.contains(item))
            })
    }

    /// Decisions that still need the user, at their current revision.
    fn open_decisions(&self) -> Vec<DecisionRevisionRef> {
        self.room
            .decisions
            .iter()
            .filter(|decision| decision.state != DecisionState::Resolved)
            .map(|decision| DecisionRevisionRef {
                decision_id: decision.draft.decision_id.clone(),
                option_revision: decision.draft.option_revision,
            })
            .collect()
    }

    /// The settlement of the accepted list in the latest `ListingDecisions` generation. A phase
    /// row alone proves nothing: the fold lets a graph-legal prefix reach later phases with no
    /// list, and an earlier generation's list is not the one this cycle went on from.
    fn governing_list_settlement(&self) -> Result<u64, Error> {
        let generation = self
            .projection
            .phase_history()
            .iter()
            .rev()
            .find(|fact| {
                fact.snapshot.phase == Phase::ListingDecisions
                    && fact.reason != kcoder_types::group_chat::PhaseChangeReason::DecisionEdited
            })
            .ok_or(Error::MissingDecisionConfirmation)?
            .snapshot
            .phase_generation;
        let calls: Vec<_> = self
            .projection
            .calls()
            .filter(|call| call.start.snapshot.phase_generation == generation)
            .collect();
        let slots = Slots::collect(&calls, |purpose| {
            matches!(purpose, GroupCallPurpose::ListDecisions {})
        })?;
        let (_, accepted_at) = slots
            .sole_submission()?
            .ok_or(Error::MissingDecisionConfirmation)?;
        Ok(accepted_at)
    }

    /// What every phase past the list rests on. Anything short of it is an error: dropping the
    /// decisions a confirmation left out would make an unconfirmed list look finished.
    fn governing_confirmation(
        &self,
        open: &[DecisionRevisionRef],
    ) -> Result<&GroupDecisionConfirmation, Error> {
        self.confirmation_of(self.governing_list_settlement()?, open)
            .ok_or(Error::MissingDecisionConfirmation)
    }

    fn resolution_work(&self) -> Result<GroupPhaseWork, Error> {
        let pending = self.open_decisions();
        self.governing_confirmation(&pending)?;
        Ok(GroupPhaseWork::DecisionResolution { pending })
    }

    fn drafting_work(&self) -> Result<GroupPhaseWork, Error> {
        let slots = Slots::collect(&self.calls, |purpose| {
            matches!(purpose, GroupCallPurpose::Draft { .. })
        })?;
        let work = self.author_work(GroupWorkPurpose::Draft, self.entry()?, &slots)?;
        let GroupWorkStatus::Submitted { call_id, .. } = &work.work.status else {
            return Ok(GroupPhaseWork::Author(work));
        };
        let (plan, fact) = self.live_plan()?;
        if self.plan_origin(fact)?.0 != call_id {
            return Err(Error::PlanNotCurrent);
        }
        Ok(GroupPhaseWork::PlanAccepted { plan })
    }

    /// The latest round of this exact snapshot, and the highest revision of any phase. Rounds
    /// come in revision order, and a voided one is no longer this phase's evidence.
    fn latest_round(&self, entry: &GroupPhaseEntry) -> (Option<&GroupVotingRound>, u32) {
        let (mut here, mut highest) = (None, 0);
        for round in self.projection.voting_rounds() {
            highest = round.opened.ballot_revision;
            if round.opened.snapshot == entry.snapshot {
                here = Some(round);
            }
        }
        let live = here.filter(|round| !matches!(round.end, Some(GroupVotingEnd::Voided { .. })));
        (live, highest)
    }

    /// An edit or removal may precede the `VotingVoided` it causes, and the fold keeps that round
    /// open while refusing its reveal. No call in it could ever count, so it gets no work: only
    /// a void ends it, and that row is not written here. A revealed round is history and is not
    /// asked this, and a member leaving changes nothing about the decisions.
    fn ensure_open_round_is_current(&self, round: &GroupVotingRound) -> Result<(), Error> {
        let current = round.opened.decisions.iter().all(|pinned| {
            self.room.decisions.iter().any(|decision| {
                decision.draft.decision_id == pinned.decision_id
                    && decision.draft.option_revision == pinned.option_revision
                    && decision.state == DecisionState::Voting
            })
        });
        if current {
            return Ok(());
        }
        Err(Error::ObsoleteVotingRound {
            ballot_revision: round.opened.ballot_revision,
        })
    }

    /// The fold takes any `VotingOpened` whose revisions are current, whatever the user saw, so
    /// a round has to answer the confirmed list exactly: nothing unconfirmed, nothing left out.
    fn ensure_round_is_confirmed(
        round: &GroupVotingRound,
        confirmation: &GroupDecisionConfirmation,
        open: &[DecisionRevisionRef],
    ) -> Result<(), Error> {
        let pinned = &round.opened.decisions;
        if pinned
            .iter()
            .all(|item| confirmation.decisions.contains(item))
            && open.iter().all(|item| pinned.contains(item))
        {
            return Ok(());
        }
        Err(Error::MissingDecisionConfirmation)
    }

    fn voting_work(&self) -> Result<(GroupPhaseWork, Option<u32>), Error> {
        let entry = self.entry()?;
        let (round, highest_revision) = self.latest_round(entry);
        if let Some(round) = round.filter(|round| round.end.is_none()) {
            self.ensure_open_round_is_current(round)?;
        }
        let open = self.open_decisions();
        let confirmation = self.governing_confirmation(&open)?;
        let Some(round) = round else {
            return Ok((self.voting_not_opened(entry, open, highest_revision)?, None));
        };
        Self::ensure_round_is_confirmed(round, confirmation, &open)?;
        let revision = round.opened.ballot_revision;
        let slots = Slots::collect(
            &self.calls,
            |purpose| matches!(purpose, GroupCallPurpose::Ballot { ballot_revision } if *ballot_revision == revision),
        )?;
        let work = self.roster_work(
            GroupWorkPurpose::Ballot {
                ballot_revision: revision,
            },
            &slots,
            &round.opened.eligible_members,
            GROUP_MIN_MEMBERS,
        )?;
        let phase_work = match &round.end {
            Some(GroupVotingEnd::Revealed { sequence, reveal })
                if reveal.ballot_revision == revision =>
            {
                GroupPhaseWork::VotesRevealed {
                    work,
                    revealed_at: *sequence,
                }
            }
            Some(_) => {
                return Err(Error::InconsistentProjection(
                    "a round ended without a matching reveal",
                ));
            }
            None => GroupPhaseWork::Voting(work),
        };
        Ok((phase_work, Some(revision)))
    }

    fn voting_not_opened(
        &self,
        entry: &GroupPhaseEntry,
        decisions: Vec<DecisionRevisionRef>,
        highest_revision: u32,
    ) -> Result<GroupPhaseWork, Error> {
        if decisions.is_empty() {
            return Err(Error::ConflictingHistory(
                "voting has no open decision to put to a vote",
            ));
        }
        let mut roster = Vec::new();
        for member in entry.participants.iter() {
            if !matches!(self.member_status(member)?, MemberStatus::Removed {}) {
                roster.push(member.clone());
            }
        }
        Ok(GroupPhaseWork::VotingNotOpened {
            roster,
            decisions,
            next_ballot_revision: highest_revision
                .checked_add(1)
                .ok_or(Error::BallotRevisionExhausted)?,
        })
    }

    /// The exact plan the phase began with, and whether its return was already written. A crash
    /// can leave `PlanVoided` committed with the phase row still to come, and that is a valid
    /// state to continue from. Any other change of plan left these audits about old text.
    fn audited_plan(
        &self,
        entry: &GroupPhaseEntry,
    ) -> Result<(GroupPlanIdentity, &GroupPlanFact, bool), Error> {
        let frozen = entry.plan.as_ref().ok_or(Error::AuditPlanChanged)?;
        let fact = self
            .projection
            .plan_version(frozen.version)
            .filter(|fact| fact.sha256 == *frozen.sha256)
            .ok_or(Error::AuditPlanChanged)?;
        let live = self.room.plan.as_ref();
        let is_live = live
            .is_some_and(|plan| plan.version == frozen.version && plan.sha256 == *frozen.sha256);
        let returned = live.is_none()
            && fact
                .voided
                .is_some_and(|void| void.reason == PlanVoidReason::AuditReturned);
        if !is_live && !returned {
            return Err(Error::AuditPlanChanged);
        }
        let plan = GroupPlanIdentity {
            version: fact.version,
            sha256: fact.sha256.clone(),
        };
        Ok((plan, fact, returned))
    }

    fn audit_work(&self) -> Result<GroupPhaseWork, Error> {
        let entry = self.entry()?;
        let (plan, fact, plan_voided) = self.audited_plan(entry)?;
        let plan_author = self.plan_origin(fact)?.1;
        let auditors: Vec<GroupMemberId> = entry
            .participants
            .iter()
            .filter(|member| *member != plan_author)
            .cloned()
            .collect();
        if self.calls.iter().any(|call| {
            matches!(call.start.purpose, GroupCallPurpose::Audit { plan_version } if plan_version != plan.version)
        }) {
            return Err(Error::AuditPlanChanged);
        }
        let slots = Slots::collect(&self.calls, |purpose| {
            matches!(purpose, GroupCallPurpose::Audit { .. })
        })?;
        let work = self.roster_work(
            GroupWorkPurpose::Audit {
                plan_version: plan.version,
            },
            &slots,
            &auditors,
            GROUP_MIN_MEMBERS.min(auditors.len()),
        )?;
        Ok(GroupPhaseWork::Audit(Box::new(GroupAuditProgress {
            unfaithful_reports: self.unfaithful_reports(&work, &plan)?,
            returned_revisions: self.returned_revisions()?,
            max_plan_revisions: self.room.policy.max_plan_revisions,
            plan_author: plan_author.clone(),
            plan_voided,
            plan,
            work,
        })))
    }

    fn unfaithful_reports(
        &self,
        work: &GroupParallelWork,
        plan: &GroupPlanIdentity,
    ) -> Result<usize, Error> {
        let mut unfaithful = 0;
        for item in &work.work {
            let GroupWorkStatus::Submitted { call_id, .. } = &item.status else {
                continue;
            };
            let report = self.audit_report(item, call_id)?;
            if report.plan_version != plan.version || report.plan_sha256 != plan.sha256 {
                return Err(Error::AuditPlanChanged);
            }
            if !report.faithful {
                unfaithful += 1;
            }
        }
        Ok(unfaithful)
    }

    fn audit_report(
        &self,
        item: &GroupLogicalWork,
        call_id: &GroupCallId,
    ) -> Result<&PlanAuditReport, Error> {
        let missing = Error::InconsistentProjection("an accepted audit has no report");
        let settlement = self
            .projection
            .call(call_id)
            .filter(|call| call.start.member_id == item.member_id)
            .and_then(|call| call.settlement.as_ref())
            .ok_or(missing)?;
        match &settlement.settled.submission {
            Some(AcceptedSubmission::PlanAudited(report)) => Ok(report),
            _ => Err(missing),
        }
    }

    /// `PlanReturned` rows since this draft lineage began. Plan versions say nothing here: user
    /// edits number them too, and a cycle that was abandoned is not this lineage.
    fn returned_revisions(&self) -> Result<u32, Error> {
        let mut returned = 0_u32;
        for fact in self.projection.phase_history().iter().rev() {
            if fact.from == Phase::UserResolving && fact.snapshot.phase == Phase::Drafting {
                return Ok(returned);
            }
            if fact.reason == PhaseChangeReason::PlanReturned {
                returned = returned
                    .checked_add(1)
                    .ok_or(Error::RevisionCountOverflow)?;
            }
        }
        Err(Error::MissingDraftLineage)
    }
}
