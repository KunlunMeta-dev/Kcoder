//! Private ballot ingestion and the single public reveal per round.
use super::{GroupCommandError, GroupCoordinator, commands};
use crate::group_chat::{
    machine::{GroupProgressionDecision, GroupProgressionTrigger, evaluate_progression},
    voting::{DecisionTallyInput, FrozenVoter, tally_decision},
};
use kcoder_state::group_chat::{
    GroupAppendOutcome, GroupAppendReceipt, GroupAppendRequest, GroupBallotCoordinator,
    GroupBallotSealReport, GroupProjection, GroupVotingEnd, GroupVotingRound,
};
use kcoder_types::group_chat::{
    AcceptedSealedBallots, AcceptedSubmission, BallotsRevealed, CallSettled, DecisionReveal,
    GroupCallId, GroupCallOutcome, GroupCallPurpose, GroupCallUsage, GroupEvent,
    GroupResponseEffect, PrivateBallotRecord,
};
use std::collections::BTreeMap;

/// The worker retains the exact records and reference ids across a retry.
pub struct GroupBallotSubmission<'a> {
    pub call_id: &'a GroupCallId,
    pub records: &'a [PrivateBallotRecord],
    pub usage: GroupCallUsage,
    pub duration_ms: Option<u64>,
}

#[derive(Debug)]
#[must_use]
pub enum GroupSealOutcome {
    /// The private records are durable. Only a confirmed public append gives
    /// them standing in the round.
    Append(GroupAppendOutcome),
    /// A partial write or source change could not establish public receipts.
    Unconfirmed(GroupBallotSealReport),
}

#[derive(Debug)]
#[must_use]
pub enum GroupRevealOutcome {
    Original(GroupAppendReceipt),
    Append(GroupAppendOutcome),
}

impl GroupCoordinator {
    /// Seal the entire call batch before writing the public receipt row.
    pub fn seal_ballots(
        &mut self,
        store: &mut GroupBallotCoordinator,
        expected_sequence: u64,
        at_ms: u64,
        submission: GroupBallotSubmission<'_>,
    ) -> Result<GroupSealOutcome, GroupCommandError> {
        self.writer
            .check_ballot_source(store)
            .map_err(GroupCommandError::Ballot)?;
        commands::check_current(&self.refresh()?, expected_sequence)?;
        let room = commands::open_room(self.projection())?;
        if room.paused.is_some() {
            return Err(GroupCommandError::InvalidState(
                "a paused room cannot accept ballots",
            ));
        }
        let call = self
            .projection()
            .call(submission.call_id)
            .filter(|call| !call.is_settled())
            .ok_or(GroupCommandError::InvalidState(
                "the ballot call is not live",
            ))?;
        let GroupCallPurpose::Ballot { ballot_revision } = call.start.purpose else {
            return Err(GroupCommandError::InvalidState(
                "the call cannot submit ballots",
            ));
        };
        let round = self
            .projection()
            .open_voting()
            .filter(|round| round.opened.ballot_revision == ballot_revision)
            .ok_or(GroupCommandError::InvalidState(
                "the ballot round is not open",
            ))?;
        if submission.records.len() != round.opened.decisions.len() {
            return Err(GroupCommandError::InvalidState(
                "the call must vote on each opened decision",
            ));
        }
        let receipts: Vec<_> = submission
            .records
            .iter()
            .map(PrivateBallotRecord::receipt)
            .collect();
        let settlement = CallSettled {
            call_id: call.start.call_id.clone(),
            member_id: call.start.member_id.clone(),
            purpose: call.start.purpose.clone(),
            outcome: GroupCallOutcome::Submitted,
            submission: Some(AcceptedSubmission::BallotsSealed(AcceptedSealedBallots {
                receipts: receipts.clone(),
            })),
            evidence_checks: Vec::new(),
            cancel_reason: None,
            provider_failure: None,
            response_effect: Some(GroupResponseEffect::Responded),
            usage: submission.usage,
            duration_ms: submission.duration_ms,
        };
        settlement
            .validate_shape()
            .map_err(GroupCommandError::InvalidState)?;
        // Check the whole future reveal with maximum-width sequence/time
        // fields. A batch which cannot be published must not consume slots.
        let prepared = store
            .prepare_accepted_ballots(ballot_revision)
            .map_err(GroupCommandError::Ballot)?;
        if prepared.through_sequence() != expected_sequence {
            return Err(GroupCommandError::InvalidState(
                "the room changed while checking reveal size",
            ));
        }
        let mut records = prepared.into_records();
        records.extend_from_slice(submission.records);
        let preview = build_reveal(self.projection(), round, records)?;
        GroupAppendRequest::for_event(
            u64::MAX - 1,
            u64::MAX,
            GroupEvent::BallotsRevealed(preview),
        )?;
        let report = store
            .seal_call_ballots(submission.call_id, submission.records)
            .map_err(GroupCommandError::Ballot)?;
        if report.source_sequence() != Some(expected_sequence)
            || report.settlement_receipts() != Some(receipts.as_slice())
        {
            return Ok(GroupSealOutcome::Unconfirmed(report));
        }
        Ok(GroupSealOutcome::Append(self.writer.append(
            expected_sequence,
            at_ms,
            GroupEvent::CallSettled(settlement),
        )?))
    }

    /// Re-evaluate the reveal gate at the confirmed tail and publish one row.
    /// On replay, the round's original receipt resolves before checking the
    /// requested revision of the log. No private vote is loaded on that path.
    pub fn reveal_ballots(
        &mut self,
        store: &mut GroupBallotCoordinator,
        expected_sequence: u64,
        at_ms: u64,
        ballot_revision: u32,
        trigger: GroupProgressionTrigger,
    ) -> Result<GroupRevealOutcome, GroupCommandError> {
        self.writer
            .check_ballot_source(store)
            .map_err(GroupCommandError::Ballot)?;
        let report = self.refresh()?;
        if let Some(GroupVotingEnd::Revealed { sequence, .. }) = self
            .projection()
            .voting_round(ballot_revision)
            .and_then(|round| round.end.as_ref())
        {
            let sequence = *sequence;
            let receipt = self
                .writer
                .receipt(sequence)?
                .ok_or(GroupCommandError::MissingReceipt(sequence))?;
            return Ok(GroupRevealOutcome::Original(receipt));
        }
        commands::check_current(&report, expected_sequence)?;
        let proposal = evaluate_progression(self.projection(), trigger)?;
        let GroupProgressionDecision::NeedBallotReveal(request) = proposal.decision else {
            return Err(GroupCommandError::InvalidState(
                "the round is not ready for reveal",
            ));
        };
        if request.ballot_revision != ballot_revision || proposal.resume_first.is_some() {
            return Err(GroupCommandError::InvalidState(
                "the round must be current and resumed",
            ));
        }
        let round = self
            .projection()
            .open_voting()
            .filter(|round| {
                round.opened.snapshot == request.snapshot
                    && round.opened.ballot_revision == ballot_revision
            })
            .ok_or(GroupCommandError::InvalidState(
                "the opened ballot round changed",
            ))?;
        let prepared = store
            .prepare_accepted_ballots(ballot_revision)
            .map_err(GroupCommandError::Ballot)?;
        if prepared.through_sequence() != expected_sequence {
            return Err(GroupCommandError::InvalidState(
                "the room changed while loading ballots",
            ));
        }
        let revealed = build_reveal(self.projection(), round, prepared.into_records())?;
        Ok(GroupRevealOutcome::Append(self.writer.append(
            expected_sequence,
            at_ms,
            GroupEvent::BallotsRevealed(revealed),
        )?))
    }
}

fn build_reveal(
    projection: &GroupProjection,
    round: &GroupVotingRound,
    records: Vec<PrivateBallotRecord>,
) -> Result<BallotsRevealed, GroupCommandError> {
    use GroupCommandError::InvalidState;
    let room = projection
        .room()
        .ok_or(InvalidState("group room is missing"))?;
    let opened = &round.opened;
    let mut selections = BTreeMap::new();
    for record in &records {
        let call = projection
            .call(&record.call_id)
            .ok_or(InvalidState("an accepted ballot has no call"))?;
        let selection = &call.start.model_selection;
        if let Some(old) = selections.insert(&record.ballot.member_id, selection)
            && old != selection
        {
            return Err(InvalidState(
                "accepted ballots disagree on the member's model selection",
            ));
        }
    }
    let roster = opened
        .eligible_members
        .iter()
        .map(|id| {
            // Member profiles are immutable. Keep the original roster even if
            // a voter left. For a cast ballot, the accepted call supplies the model.
            let selection = selections
                .get(id)
                .copied()
                .or_else(|| {
                    room.members
                        .iter()
                        .find(|member| member.profile.member_id == *id)
                        .map(|member| &member.profile.model_selection)
                })
                .ok_or(InvalidState("the frozen voter profile is missing"))?;
            Ok(FrozenVoter {
                member_id: id.clone(),
                model_selection: selection.clone(),
            })
        })
        .collect::<Result<Vec<_>, GroupCommandError>>()?;

    let mut by_decision = BTreeMap::<_, Vec<_>>::new();
    for record in records {
        by_decision
            .entry(record.ballot.decision_id.clone())
            .or_default()
            .push(record);
    }
    let mut decisions = Vec::with_capacity(opened.decisions.len());
    for revision in &opened.decisions {
        let draft = room
            .decisions
            .iter()
            .find(|decision| {
                decision.draft.decision_id == revision.decision_id
                    && decision.draft.option_revision == revision.option_revision
            })
            .ok_or(InvalidState("an opened decision revision is missing"))?;
        let mut records = by_decision
            .remove(&revision.decision_id)
            .unwrap_or_default();
        records.sort_by(|a, b| a.ballot.member_id.cmp(&b.ballot.member_id));
        let ballots = records
            .iter()
            .map(|record| &record.ballot)
            .collect::<Vec<_>>();
        let tally = tally_decision(&DecisionTallyInput {
            revision,
            ballot_revision: opened.ballot_revision,
            decision: &draft.draft,
            roster: &roster,
            ballots: &ballots,
        })
        .map_err(GroupCommandError::Tally)?;
        decisions.push(DecisionReveal {
            decision_id: revision.decision_id.clone(),
            option_revision: revision.option_revision,
            ballots: records
                .into_iter()
                .map(PrivateBallotRecord::into_revealed)
                .collect(),
            tally,
        });
    }
    if !by_decision.is_empty() {
        return Err(InvalidState(
            "an accepted ballot names an unopened decision",
        ));
    }
    Ok(BallotsRevealed {
        ballot_revision: opened.ballot_revision,
        eligible_members: opened.eligible_members.clone(),
        decisions,
    })
}
