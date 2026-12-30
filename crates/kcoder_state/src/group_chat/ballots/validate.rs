//! Checks a request and a stored record against confirmed public facts. Pure: everything here
//! reads a projection that a fresh refresh of this session's own log produced, so nothing a
//! caller or a model names becomes authority by being named.
use super::super::{
    GroupBallotReceiptFact, GroupProjection, GroupProjectionCompleteness, GroupProjectionRefresh,
    GroupVotingEnd, GroupVotingRound,
};
use super::model::{
    GroupBallotError, GroupBallotRecordProblem as Problem, GroupBallotRejection as Rejection,
};
use kcoder_types::group_chat::{
    AcceptedSubmission, Ballot, BallotChoice, DecisionDraft, DecisionState, GroupCallId,
    GroupCallOutcome, GroupCallPurpose, GroupPhase, MemberStatus, PrivateBallotRecord,
    SealedBallotRef,
};
use std::collections::{BTreeMap, BTreeSet};

/// A miss in the projection means something only when nothing is open beyond it. The public
/// lease is held across the refresh, so the tail cannot have moved past the watermark.
pub(super) fn ensure_clean(
    projection: &GroupProjection,
    refresh: &GroupProjectionRefresh,
) -> Result<(), Rejection> {
    let log = &refresh.log;
    let clean = refresh.completeness == GroupProjectionCompleteness::Complete
        && log.compatibility.allows_mutation()
        && log.pending.is_none()
        && log.unconfirmed_suffix.is_none()
        && log.incomplete_tail.is_none()
        && log.last_sequence == projection.observed_through();
    if !clean {
        return Err(Rejection::PublicLogUnresolved);
    }
    if projection.room().is_none() {
        return Err(Rejection::RoomNotCreated);
    }
    Ok(())
}

/// The room must still stand where the round was opened: same phase, generation and charter,
/// with every pinned decision still voting at its pinned revision. Anything else needs a
/// `VotingVoided` row, which may simply not have been written yet.
fn ensure_round_current(
    projection: &GroupProjection,
    round: &GroupVotingRound,
) -> Result<(), Rejection> {
    let room = projection.room().ok_or(Rejection::RoomNotCreated)?;
    let snapshot = &round.opened.snapshot;
    if room.phase != GroupPhase::Voting
        || room.phase_generation != snapshot.phase_generation
        || room.charter_revision != snapshot.charter_revision
    {
        return Err(Rejection::RoundStale);
    }
    for pinned in &round.opened.decisions {
        let current = room
            .decisions
            .iter()
            .find(|decision| decision.draft.decision_id == pinned.decision_id);
        let stands = current.is_some_and(|decision| {
            decision.state == DecisionState::Voting
                && decision.draft.option_revision == pinned.option_revision
        });
        if !stands {
            return Err(Rejection::DecisionChanged);
        }
    }
    Ok(())
}

fn pinned_draft<'a>(projection: &'a GroupProjection, ballot: &Ballot) -> Option<&'a DecisionDraft> {
    projection
        .decision(&ballot.decision_id)?
        .revisions
        .iter()
        .find(|revision| revision.draft.option_revision == ballot.option_revision)
        .map(|revision| revision.draft.as_ref())
}

/// A ranked ballot must order every option put to the vote, each once. Types already ruled out
/// a ranking on an abstention and a repeated option.
fn fits_options(projection: &GroupProjection, ballot: &Ballot) -> bool {
    let Some(draft) = pinned_draft(projection, ballot) else {
        return false;
    };
    match &ballot.choice {
        BallotChoice::Abstain {} => true,
        BallotChoice::Ranked { ranking } => {
            ranking.len() == draft.options.len()
                && ranking.iter().collect::<BTreeSet<_>>()
                    == draft
                        .options
                        .iter()
                        .map(|option| &option.option_id)
                        .collect::<BTreeSet<_>>()
        }
    }
}

/// Whether these records may be sealed for this pending call, judged from the actual start.
/// Earlier orphans do not matter: a failed attempt must not reserve a member's slot, so only
/// confirmed public receipts count against it.
pub(super) fn admit_seal(
    projection: &GroupProjection,
    call_id: &GroupCallId,
    records: &[PrivateBallotRecord],
) -> Result<(), Rejection> {
    let call = projection.call(call_id).ok_or(Rejection::UnknownCall)?;
    if call.is_settled() {
        return Err(Rejection::CallAlreadySettled);
    }
    let start = &call.start;
    let GroupCallPurpose::Ballot { ballot_revision } = start.purpose else {
        return Err(Rejection::NotBallotCall);
    };
    let round = projection
        .open_voting()
        .filter(|round| round.opened.ballot_revision == ballot_revision)
        .ok_or(Rejection::RoundNotOpen)?;
    let opened = &round.opened;
    if start.snapshot != opened.snapshot {
        return Err(Rejection::SnapshotChanged);
    }
    ensure_round_current(projection, round)?;
    if !opened.eligible_members.contains(&start.member_id) {
        return Err(Rejection::MemberNotEligible);
    }
    let removed = projection
        .room()
        .and_then(|room| {
            room.members
                .iter()
                .find(|member| member.profile.member_id == start.member_id)
        })
        .is_none_or(|member| matches!(member.status, MemberStatus::Removed {}));
    if removed {
        return Err(Rejection::MemberRemoved);
    }
    if records.is_empty() {
        return Err(Rejection::EmptyBatch);
    }
    if records.len() > opened.decisions.len() {
        return Err(Rejection::BatchTooLarge);
    }
    let mut references = BTreeSet::new();
    let mut decisions = BTreeSet::new();
    for record in records {
        record
            .validate_shape()
            .map_err(|_| Rejection::InvalidRecord)?;
        let ballot = &record.ballot;
        if record.call_id != *call_id {
            return Err(Rejection::WrongCall);
        }
        if ballot.member_id != start.member_id {
            return Err(Rejection::WrongMember);
        }
        if ballot.ballot_revision != ballot_revision {
            return Err(Rejection::WrongRevision);
        }
        let is_pinned = opened.decisions.iter().any(|pinned| {
            pinned.decision_id == ballot.decision_id
                && pinned.option_revision == ballot.option_revision
        });
        if !is_pinned {
            return Err(Rejection::DecisionNotOpened);
        }
        if !fits_options(projection, ballot) {
            return Err(Rejection::InvalidChoice);
        }
        if !references.insert(&record.ballot_ref) || !decisions.insert(&ballot.decision_id) {
            return Err(Rejection::DuplicateInBatch);
        }
        if projection.ballot_receipt(&record.ballot_ref).is_some() {
            return Err(Rejection::ReferenceAccepted);
        }
        let slot_taken = round
            .receipts
            .iter()
            .filter_map(|reference| projection.ballot_receipt(reference))
            .any(|fact| {
                fact.receipt.member_id == ballot.member_id
                    && fact.receipt.decision_id == ballot.decision_id
            });
        if slot_taken {
            return Err(Rejection::SlotAccepted);
        }
    }
    Ok(())
}

fn mismatch(problem: &'static str) -> GroupBallotError {
    GroupBallotError::AcceptanceMismatch(problem)
}

/// Every accepted receipt of one open round, in acceptance order, each traced to the
/// successful settlement that recorded it. The listing of a private directory plays no part.
pub(super) fn accepted_round(
    projection: &GroupProjection,
    ballot_revision: u32,
) -> Result<Vec<(&SealedBallotRef, &GroupBallotReceiptFact)>, GroupBallotError> {
    let round = projection
        .voting_round(ballot_revision)
        .ok_or(Rejection::RoundUnknown)?;
    match &round.end {
        Some(GroupVotingEnd::Voided { .. }) => return Err(Rejection::RoundVoided.into()),
        Some(GroupVotingEnd::Revealed { .. }) => return Err(Rejection::RoundRevealed.into()),
        None => {}
    }
    let is_open = projection
        .open_voting()
        .is_some_and(|open| open.opened.ballot_revision == ballot_revision);
    if !is_open {
        return Err(Rejection::RoundNotOpen.into());
    }
    ensure_round_current(projection, round)?;
    let opened = &round.opened;
    let mut accepted = Vec::with_capacity(round.receipts.len());
    let mut references = BTreeSet::new();
    let mut slots = BTreeSet::new();
    let mut settled_receipts = BTreeMap::new();
    for reference in &round.receipts {
        if !references.insert(reference) {
            return Err(mismatch("a reference is listed twice"));
        }
        let fact = projection
            .ballot_receipt(reference)
            .ok_or(mismatch("a listed reference has no receipt"))?;
        let receipt = &fact.receipt;
        if fact.voided_at.is_some()
            || receipt.ballot_ref != *reference
            || receipt.ballot_revision != ballot_revision
        {
            return Err(mismatch("a receipt does not belong to this round"));
        }
        let call = projection
            .call(&fact.call_id)
            .ok_or(mismatch("a receipt names an unknown call"))?;
        let settlement = call
            .settlement
            .as_ref()
            .ok_or(mismatch("a receipt names an unsettled call"))?;
        let settled = &settlement.settled;
        let Some(AcceptedSubmission::BallotsSealed(sealed)) = &settled.submission else {
            return Err(mismatch("a receipt's call sealed no ballots"));
        };
        if settled.outcome != GroupCallOutcome::Submitted
            || settlement.sequence != fact.sequence
            || !sealed.receipts.contains(receipt)
        {
            return Err(mismatch("a receipt is not in a successful settlement"));
        }
        let start = &call.start;
        let is_pinned = opened.decisions.iter().any(|pinned| {
            pinned.decision_id == receipt.decision_id
                && pinned.option_revision == receipt.option_revision
        });
        if start.member_id != receipt.member_id
            || start.purpose != (GroupCallPurpose::Ballot { ballot_revision })
            || start.snapshot != opened.snapshot
            || !opened.eligible_members.contains(&receipt.member_id)
            || !is_pinned
        {
            return Err(mismatch("a receipt does not fit the frozen round"));
        }
        if !slots.insert((&receipt.member_id, &receipt.decision_id)) {
            return Err(mismatch("a member has two receipts for one decision"));
        }
        settled_receipts.insert(&fact.call_id, sealed.receipts.len());
        accepted.push((reference, fact));
    }
    if settled_receipts.values().sum::<usize>() != accepted.len() {
        return Err(mismatch("a settlement holds a receipt outside this round"));
    }
    Ok(accepted)
}

/// Whether a stored record is the one its public receipt stands for.
pub(super) fn match_receipt(
    projection: &GroupProjection,
    fact: &GroupBallotReceiptFact,
    record: &PrivateBallotRecord,
) -> Result<(), Problem> {
    if record.call_id != fact.call_id {
        return Err(Problem::CallMismatch);
    }
    if record.receipt() != fact.receipt {
        return Err(Problem::ReceiptMismatch);
    }
    if !fits_options(projection, &record.ballot) {
        return Err(Problem::InvalidChoice);
    }
    Ok(())
}
