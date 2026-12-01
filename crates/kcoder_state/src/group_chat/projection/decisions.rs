//! Decisions and voting. Sealed receipts are the only ballot facts before a reveal. The
//! supplied tally is stored, not recomputed, and a user resolution is recorded as written.
use super::facts::{
    GroupBallotReceiptFact, GroupDecisionConfirmation, GroupDecisionFact, GroupDecisionRevision,
    GroupVotingEnd, GroupVotingRound,
};
use super::room::{Fold, FoldProblem, RoomFacts, ensure};
use kcoder_types::group_chat::{
    AcceptedArbitration, AcceptedDecisionList, AcceptedSealedBallots, AcceptedSubmission,
    BallotsRevealed, CallStarted, Decision, DecisionEdited, DecisionId, DecisionRemoved,
    DecisionReveal, DecisionState, DecisionsConfirmed, GroupCallId, GroupMemberId,
    GroupPhaseSnapshot, ResolutionSource, SealedBallotRef, UserResolution, VotingOpened,
    VotingVoided,
};
use std::collections::BTreeSet;
use std::sync::Arc;

impl RoomFacts {
    fn active_decision(&self, decision_id: &DecisionId) -> Fold<&Decision> {
        self.room
            .decisions
            .iter()
            .find(|decision| &decision.draft.decision_id == decision_id)
            .ok_or(FoldProblem::Causal("the decision does not exist"))
    }

    fn active_decision_mut(&mut self, decision_id: &DecisionId) -> Fold<&mut Decision> {
        self.room
            .decisions
            .iter_mut()
            .find(|decision| &decision.draft.decision_id == decision_id)
            .ok_or(FoldProblem::Causal("the decision does not exist"))
    }

    /// A decision that is known, even if it was removed later.
    pub(super) fn is_known_decision(&self, decision_id: &DecisionId) -> bool {
        self.decisions.contains_key(decision_id)
    }

    pub(super) fn decisions_proposed(
        &mut self,
        sequence: u64,
        call_id: &GroupCallId,
        list: &AcceptedDecisionList,
    ) -> Fold {
        for draft in &list.decisions {
            ensure(
                !self.is_known_decision(&draft.decision_id),
                "the decision id is already used",
            )?;
            self.decisions.insert(
                draft.decision_id.clone(),
                GroupDecisionFact {
                    source_call: call_id.clone(),
                    revisions: vec![GroupDecisionRevision {
                        sequence,
                        draft: Arc::new(draft.clone()),
                    }],
                    removed_at: None,
                },
            );
            self.room.decisions.push(Decision {
                draft: draft.clone(),
                state: DecisionState::Draft,
                tally: None,
                resolution: None,
            });
        }
        Ok(())
    }

    /// During voting an edit may precede the `VotingVoided` row it causes. It cannot do
    /// harm meanwhile: the reveal needs the opened revision to still be the current one.
    pub(super) fn decision_edited(&mut self, sequence: u64, edited: &DecisionEdited) -> Fold {
        let draft = &edited.draft;
        let decision = self.active_decision_mut(&draft.decision_id)?;
        ensure(
            decision.state != DecisionState::Resolved,
            "a resolved decision cannot change",
        )?;
        ensure(
            draft.option_revision > decision.draft.option_revision,
            "a decision edit must increase its option revision",
        )?;
        decision.draft = draft.clone();
        if decision.state == DecisionState::Tallied {
            // That tally counted options that no longer stand; its reveal keeps it.
            decision.state = DecisionState::Draft;
            decision.tally = None;
        }
        if let Some(fact) = self.decisions.get_mut(&draft.decision_id) {
            fact.revisions.push(GroupDecisionRevision {
                sequence,
                draft: Arc::new(draft.clone()),
            });
        }
        Ok(())
    }

    pub(super) fn decision_removed(&mut self, sequence: u64, removed: &DecisionRemoved) -> Fold {
        ensure(
            self.active_decision(&removed.decision_id)?.state != DecisionState::Resolved,
            "a resolved decision cannot change",
        )?;
        self.room
            .decisions
            .retain(|decision| decision.draft.decision_id != removed.decision_id);
        if let Some(fact) = self.decisions.get_mut(&removed.decision_id) {
            fact.removed_at = Some(sequence);
        }
        Ok(())
    }

    pub(super) fn decisions_confirmed(
        &mut self,
        sequence: u64,
        confirmed: &DecisionsConfirmed,
    ) -> Fold {
        for reference in &confirmed.decisions {
            ensure(
                self.active_decision(&reference.decision_id)?
                    .draft
                    .option_revision
                    == reference.option_revision,
                "confirmation does not name the current option revision",
            )?;
        }
        self.confirmations.push(GroupDecisionConfirmation {
            sequence,
            decisions: confirmed.decisions.clone(),
        });
        Ok(())
    }

    pub(super) fn voting_opened(&mut self, sequence: u64, opened: &VotingOpened) -> Fold {
        ensure(self.open_voting.is_none(), "voting is already open")?;
        ensure(
            self.voting_rounds
                .keys()
                .next_back()
                .is_none_or(|latest| opened.ballot_revision > *latest),
            "ballot revision must increase",
        )?;
        self.ensure_current_snapshot(&opened.snapshot, sequence)?;
        ensure(
            self.phase_input() == Some(&opened.snapshot),
            "voting must open on the phase snapshot",
        )?;
        ensure(
            opened
                .eligible_members
                .iter()
                .all(|id| self.member(id).is_some() && !self.is_removed(id)),
            "the voting roster names a member that cannot vote",
        )?;
        for reference in &opened.decisions {
            let decision = self.active_decision_mut(&reference.decision_id)?;
            ensure(
                decision.draft.option_revision == reference.option_revision,
                "voting does not name the current option revision",
            )?;
            ensure(
                matches!(
                    decision.state,
                    DecisionState::Draft | DecisionState::Tallied
                ),
                "the decision cannot be voted on now",
            )?;
            decision.state = DecisionState::Voting;
            decision.tally = None;
        }
        self.open_voting = Some(opened.ballot_revision);
        self.voting_rounds.insert(
            opened.ballot_revision,
            GroupVotingRound {
                opened_sequence: sequence,
                opened: Arc::new(opened.clone()),
                receipts: Vec::new(),
                end: None,
            },
        );
        Ok(())
    }

    fn open_round(&self, ballot_revision: u32) -> Fold<&GroupVotingRound> {
        self.open_voting
            .filter(|open| *open == ballot_revision)
            .and_then(|open| self.voting_rounds.get(&open))
            .ok_or(FoldProblem::Causal("that ballot revision is not open"))
    }

    pub(super) fn ensure_can_vote(&self, ballot_revision: u32, member_id: &GroupMemberId) -> Fold {
        ensure(
            self.open_round(ballot_revision)?
                .opened
                .eligible_members
                .contains(member_id),
            "the member is not on the voting roster",
        )
    }

    /// A ballot answers the round as it was opened, even if the phase has since moved on and
    /// the row voiding the round has not been written yet.
    pub(super) fn ensure_voting_input(
        &self,
        ballot_revision: u32,
        snapshot: &GroupPhaseSnapshot,
    ) -> Fold {
        ensure(
            self.open_round(ballot_revision)?.opened.snapshot == *snapshot,
            "a ballot call must use the opened voting snapshot",
        )
    }

    /// Types proved each receipt has this call's member and ballot revision and that a
    /// decision appears once. What remains is the round itself and earlier receipts.
    pub(super) fn ballots_sealed(
        &mut self,
        sequence: u64,
        start: &CallStarted,
        sealed: &AcceptedSealedBallots,
    ) -> Fold {
        let Some(first) = sealed.receipts.first() else {
            return Err(FoldProblem::Causal("sealed ballots need a receipt"));
        };
        let ballot_revision = first.ballot_revision;
        self.ensure_can_vote(ballot_revision, &start.member_id)?;
        let round = self.open_round(ballot_revision)?;
        let opened = Arc::clone(&round.opened);
        let mut references = round.receipts.clone();
        for receipt in &sealed.receipts {
            ensure(
                opened.decisions.iter().any(|pinned| {
                    pinned.decision_id == receipt.decision_id
                        && pinned.option_revision == receipt.option_revision
                }),
                "the receipt does not name an opened decision revision",
            )?;
            ensure(
                !self.receipts.contains_key(&receipt.ballot_ref),
                "the ballot reference was already used",
            )?;
            let slot_taken = references
                .iter()
                .filter_map(|reference| self.receipts.get(reference))
                .any(|fact| {
                    fact.receipt.member_id == receipt.member_id
                        && fact.receipt.decision_id == receipt.decision_id
                });
            ensure(!slot_taken, "the member already sealed that decision")?;
            references.push(receipt.ballot_ref.clone());
            self.receipts.insert(
                receipt.ballot_ref.clone(),
                GroupBallotReceiptFact {
                    sequence,
                    call_id: start.call_id.clone(),
                    receipt: receipt.clone(),
                    voided_at: None,
                },
            );
        }
        if let Some(round) = self.voting_rounds.get_mut(&ballot_revision) {
            round.receipts = references;
        }
        Ok(())
    }

    /// Receipts stop counting and stay in the index, so their references cannot be reused.
    pub(super) fn voting_voided(&mut self, sequence: u64, voided: &VotingVoided) -> Fold {
        let round = self.open_round(voided.ballot_revision)?;
        let references = round.receipts.clone();
        let opened = Arc::clone(&round.opened);
        for reference in &references {
            if let Some(fact) = self.receipts.get_mut(reference) {
                fact.voided_at = Some(sequence);
            }
        }
        // An edit or removal may already have been recorded; it does not undo this.
        for pinned in &opened.decisions {
            if let Ok(decision) = self.active_decision_mut(&pinned.decision_id)
                && decision.state == DecisionState::Voting
            {
                decision.state = DecisionState::Draft;
            }
        }
        self.close_round(
            voided.ballot_revision,
            GroupVotingEnd::Voided {
                sequence,
                reason: voided.reason,
            },
        );
        Ok(())
    }

    fn close_round(&mut self, ballot_revision: u32, end: GroupVotingEnd) {
        self.open_voting = None;
        if let Some(round) = self.voting_rounds.get_mut(&ballot_revision) {
            round.end = Some(end);
        }
    }

    pub(super) fn ballots_revealed(&mut self, sequence: u64, reveal: &BallotsRevealed) -> Fold {
        let round = self.open_round(reveal.ballot_revision)?;
        let opened = Arc::clone(&round.opened);
        let accepted = round.receipts.len();
        ensure(
            reveal.eligible_members.iter().collect::<BTreeSet<_>>()
                == opened.eligible_members.iter().collect::<BTreeSet<_>>(),
            "the reveal does not use the opened roster",
        )?;
        ensure(
            reveal.decisions.len() == opened.decisions.len(),
            "the reveal does not cover the opened decisions",
        )?;
        let mut revealed = BTreeSet::new();
        for item in &reveal.decisions {
            ensure(
                opened.decisions.iter().any(|pinned| {
                    pinned.decision_id == item.decision_id
                        && pinned.option_revision == item.option_revision
                }),
                "the reveal does not name an opened decision revision",
            )?;
            self.ensure_reveal_fits_decision(item)?;
            for ballot in &item.ballots {
                self.ensure_receipt_backs(reveal.ballot_revision, item, ballot.ballot_ref.clone())?;
                ensure(
                    self.receipt_member(&ballot.ballot_ref) == Some(&ballot.ballot.member_id),
                    "the revealed ballot belongs to another member",
                )?;
                ensure(
                    revealed.insert(&ballot.ballot_ref),
                    "the reveal repeats a ballot reference",
                )?;
            }
        }
        ensure(
            revealed.len() == accepted,
            "the reveal omits an accepted receipt",
        )?;
        for item in &reveal.decisions {
            let decision = self.active_decision_mut(&item.decision_id)?;
            decision.state = DecisionState::Tallied;
            decision.tally = Some(item.tally.clone());
        }
        self.close_round(
            reveal.ballot_revision,
            GroupVotingEnd::Revealed {
                sequence,
                reveal: Arc::new(reveal.clone()),
            },
        );
        Ok(())
    }

    /// The tally and rankings must speak about the options that were put to the vote.
    fn ensure_reveal_fits_decision(&self, item: &DecisionReveal) -> Fold {
        let decision = self.active_decision(&item.decision_id)?;
        ensure(
            decision.state == DecisionState::Voting
                && decision.draft.option_revision == item.option_revision,
            "the decision changed after voting opened",
        )?;
        ensure(
            item.tally
                .scores
                .iter()
                .map(|score| &score.option_id)
                .collect::<BTreeSet<_>>()
                == decision
                    .draft
                    .options
                    .iter()
                    .map(|option| &option.option_id)
                    .collect::<BTreeSet<_>>(),
            "the tally does not cover the decision's options",
        )
    }

    fn ensure_receipt_backs(
        &self,
        ballot_revision: u32,
        item: &DecisionReveal,
        reference: SealedBallotRef,
    ) -> Fold {
        let fact = self.receipts.get(&reference).ok_or(FoldProblem::Causal(
            "a revealed ballot has no accepted receipt",
        ))?;
        ensure(
            fact.receipt.ballot_revision == ballot_revision
                && fact.receipt.decision_id == item.decision_id
                && fact.receipt.option_revision == item.option_revision,
            "a revealed ballot does not match its receipt",
        )
    }

    fn receipt_member(&self, reference: &SealedBallotRef) -> Option<&GroupMemberId> {
        self.receipts
            .get(reference)
            .map(|fact| &fact.receipt.member_id)
    }

    /// Recorded as the user's fact. Whether it follows the tally is theirs to say.
    pub(super) fn decision_resolved(&mut self, resolution: &UserResolution) -> Fold {
        if let Some(adjudicator) = &resolution.adjudicator {
            ensure(
                self.room.policy.legacy_display_summaries == Some(true)
                    && self.room.policy.auto_adopt_decisions
                    && adjudicator == &self.room.author,
                "the model adjudicator is not designated",
            )?;
            ensure(self.calls.values().any(|call| &call.start.member_id == adjudicator
                && call.start.snapshot.charter_revision == self.room.charter_revision
                && call.settlement.as_ref().is_some_and(|end| {
                    matches!(&end.settled.submission, Some(AcceptedSubmission::RecorderAnswered(answer))
                        if answer.adjudication.as_ref().is_some_and(|verdict|
                            verdict.decision.decision_id == resolution.decision_id
                                && verdict.decision.option_revision == resolution.option_revision
                                && verdict.chosen == resolution.chosen))
                })), "the model adjudication has no accepted receipt")?;
        }
        let decision = self.active_decision_mut(&resolution.decision_id)?;
        ensure(
            !matches!(
                decision.state,
                DecisionState::Voting | DecisionState::Resolved
            ),
            "the decision cannot be resolved now",
        )?;
        ensure(
            decision.draft.option_revision == resolution.option_revision,
            "the resolution does not name the current option revision",
        )?;
        ensure(
            decision
                .draft
                .options
                .iter()
                .any(|option| option.option_id == resolution.chosen),
            "the resolution does not name an existing option",
        )?;
        if resolution.effective_source() == ResolutionSource::Tally {
            ensure(
                decision
                    .tally
                    .as_ref()
                    .and_then(|tally| tally.suggested.as_ref())
                    == Some(&resolution.chosen),
                "an adopted tally must name its own suggestion",
            )?;
        }
        decision.state = DecisionState::Resolved;
        decision.resolution = Some(resolution.clone());
        Ok(())
    }

    /// The author settles only what the vote left open: unresolved decisions whose tally
    /// suggests nothing, at their current revision. The user outranks the arbiter, so an
    /// entry the user resolved or edited while the call ran is skipped instead of failing
    /// the settlement, and so is one the user removed; the rest are applied.
    pub(super) fn decisions_arbitrated(&mut self, arbitration: &AcceptedArbitration) -> Fold {
        // The user switched model auto arbitration off while the call ran: the call is
        // recorded, and every decision stays with the user.
        if !self.room.policy.auto_adopt_decisions {
            return Ok(());
        }
        for item in &arbitration.resolutions {
            let Some(decision) = self
                .room
                .decisions
                .iter()
                .find(|decision| decision.draft.decision_id == item.decision_id)
            else {
                continue;
            };
            let still_open = matches!(
                decision.state,
                DecisionState::Draft | DecisionState::Tallied
            ) && decision
                .tally
                .as_ref()
                .is_none_or(|tally| tally.suggested.is_none())
                && decision.draft.option_revision == item.option_revision
                && decision
                    .draft
                    .options
                    .iter()
                    .any(|option| option.option_id == item.chosen);
            if !still_open {
                continue;
            }
            self.decision_resolved(&UserResolution {
                decision_id: item.decision_id.clone(),
                option_revision: item.option_revision,
                chosen: item.chosen.clone(),
                overrode_tally: false,
                adopted_without_user: false,
                adjudicator: None,
                rationale: Some(item.rationale.clone()),
                source: ResolutionSource::Arbiter,
            })?;
        }
        Ok(())
    }
}
