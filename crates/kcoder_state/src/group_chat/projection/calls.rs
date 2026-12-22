//! Call lifecycle and accepted submissions. A settlement is the only record of a call's end,
//! and only a `Submitted` one puts content into the room.
use super::facts::{GroupCallFact, GroupCallSettlement};
use super::room::{Fold, FoldProblem, RoomFacts, checked, ensure};
use kcoder_types::group_chat::{
    AcceptedFloorRequest, AcceptedReview, AcceptedSubmission, AcceptedSummary, CallSettled,
    CallStarted, FloorBid, GroupCallId, GroupCallPurpose, GroupCallUsage, GroupMemberId,
    GroupPhase, GroupResponseEffect,
};
use std::sync::Arc;

impl RoomFacts {
    pub(super) fn call_started(&mut self, sequence: u64, started: &CallStarted) -> Fold {
        ensure(
            !self.calls.contains_key(&started.call_id),
            "the call id is already used",
        )?;
        self.ensure_online(&started.member_id)?;
        if matches!(
            started.purpose,
            GroupCallPurpose::FloorBid { .. } | GroupCallPurpose::Speak { .. }
        ) {
            ensure(
                !self.deferred_floor_members.contains(&started.member_id),
                "the new member joins the floor on the next round",
            )?;
        }
        ensure(
            self.member(&started.member_id)
                .is_some_and(|member| member.profile.model_selection == started.model_selection),
            "the call does not use the member's model selection",
        )?;
        ensure(
            self.author_handoff_at.is_none()
                || !started.purpose.is_author_work()
                || started.member_id == self.room.author,
            "the call does not belong to the selected author",
        )?;
        self.ensure_current_snapshot(&started.snapshot, sequence)?;
        self.ensure_call_input(started)?;
        if let Some(previous) = &started.retry_of {
            ensure(
                self.calls
                    .get(previous)
                    .is_some_and(GroupCallFact::is_settled),
                "a retry must name an earlier terminal call",
            )?;
        }
        self.ensure_purpose_is_current(started)?;
        if matches!(started.purpose, GroupCallPurpose::FloorBid { .. }) {
            self.previous_round_passes.remove(&started.member_id);
            self.room.floor.awaiting.insert(started.member_id.clone());
        }
        self.unresolved.insert(started.call_id.clone());
        self.calls.insert(
            started.call_id.clone(),
            GroupCallFact {
                started_sequence: sequence,
                start: Arc::new(started.clone()),
                settlement: None,
            },
        );
        Ok(())
    }

    /// Parallel phases freeze their input, so that members working side by side answer the
    /// same question whenever each of them starts: a message recorded meanwhile waits for the
    /// next phase. Other phases may see newer input, never older than the phase began with.
    /// A summary condenses what exists when it runs, so it picks its own earlier watermark.
    fn ensure_call_input(&self, started: &CallStarted) -> Fold {
        // A summary condenses what exists when it runs; an answer reads the latest record.
        if started.purpose.is_side_work() {
            return Ok(());
        }
        let Some(phase_input) = self.phase_input() else {
            return Ok(());
        };
        if !matches!(started.purpose, GroupCallPurpose::Converge { .. })
            && matches!(
                self.room.phase,
                GroupPhase::Proposing
                    | GroupPhase::Reviewing
                    | GroupPhase::Voting
                    | GroupPhase::Auditing
            )
        {
            return ensure(
                started.snapshot == *phase_input,
                "a parallel call must use the phase snapshot",
            );
        }
        ensure(
            started.snapshot.input_event_watermark >= phase_input.input_event_watermark,
            "a call cannot see less than its phase began with",
        )
    }

    /// A call starts against what exists now. Its result may arrive after that has moved on,
    /// which `accept` decides separately.
    fn ensure_purpose_is_current(&self, started: &CallStarted) -> Fold {
        match &started.purpose {
            GroupCallPurpose::FloorBid {
                round_sequence,
                bid_generation,
            } => ensure(
                *round_sequence == self.room.floor.round_sequence
                    && *bid_generation == self.room.floor.bid_generation,
                "a bid call must name the current round and generation",
            ),
            GroupCallPurpose::Speak { floor_token } => ensure(
                self.holds_floor(floor_token, &started.member_id),
                "a speak call must use the member's held token",
            ),
            GroupCallPurpose::Ballot { ballot_revision } => {
                self.ensure_can_vote(*ballot_revision, &started.member_id)?;
                self.ensure_voting_input(*ballot_revision, &started.snapshot)
            }
            GroupCallPurpose::Draft { plan_version } => ensure(
                *plan_version > self.latest_plan_version(),
                "a draft call must name a new plan version",
            ),
            GroupCallPurpose::Audit { plan_version } => ensure(
                self.room
                    .plan
                    .as_ref()
                    .is_some_and(|plan| plan.version == *plan_version),
                "an audit call must name the current plan",
            ),
            GroupCallPurpose::Arbitrate {} => {
                ensure(
                    self.room.phase == GroupPhase::UserResolving
                        && self.room.policy.auto_adopt_decisions,
                    "arbitration needs decision resolution with model auto arbitration on",
                )?;
                ensure(
                    started.member_id == self.room.author,
                    "only the room's author arbitrates",
                )
            }
            GroupCallPurpose::Converge { .. } => {
                ensure(
                    (self.room.phase == GroupPhase::Discussing
                        || self.room.phase.permits_partial_check())
                        && self.room.policy.auto_adopt_decisions,
                    "a convergence check needs an eligible phase with model auto arbitration on",
                )?;
                ensure(
                    started.member_id == self.room.author,
                    "only the room's host judges convergence",
                )?;
                ensure(
                    !self.calls.values().any(|call| {
                        !call.is_settled()
                            && matches!(call.start.purpose, GroupCallPurpose::Converge { .. })
                    }),
                    "convergence is judged one check at a time",
                )
            }
            GroupCallPurpose::RecorderAnswer { question_sequence } => {
                let asked = self
                    .legacy_recorder_questions
                    .get(question_sequence)
                    .ok_or(FoldProblem::Causal(
                        "an answer call must name a recorded question",
                    ))?;
                let addressed = if asked.recipients.is_empty() {
                    &started.member_id == self.room.consultation_answerer()
                } else {
                    asked.recipients.contains(&started.member_id)
                };
                ensure(addressed, "the answerer must be a consultation recipient")?;
                ensure(
                    !self.calls.values().any(|call| {
                        call.start.member_id == started.member_id
                            && matches!(
                        &call.start.purpose,
                        GroupCallPurpose::RecorderAnswer { question_sequence: other }
                            if other == question_sequence)
                    }),
                    "a recorder question is answered at most once",
                )
            }
            GroupCallPurpose::ConsultAnswer { question_sequence } => {
                let asked =
                    self.consult_questions
                        .get(question_sequence)
                        .ok_or(FoldProblem::Causal(
                            "an answer call must name a recorded consultation",
                        ))?;
                let delegated = asked.chair_can_delegate(&self.room) &&
                        self.calls.values().any(|call| call.start.member_id == self.room.author &&
                            call.start.purpose == started.purpose &&
                            call.settlement.as_ref().and_then(|end| end.settled.submission.as_ref()).is_some_and(|sub|
                                matches!(sub, AcceptedSubmission::ConsultAnswered(a) if kcoder_types::group_chat::chair_assignments(&self.room, &a.markdown).iter().any(|(id, task)| **id == started.member_id && !task.is_empty()))));
                let addressed = delegated
                    || if asked.targets.is_empty() {
                        (asked.routes_through_chair() && started.member_id == self.room.author)
                            || &started.member_id == self.room.consultation_answerer()
                    } else {
                        asked.targets.contains(&started.member_id)
                    };
                ensure(addressed, "only an addressed member answers a consultation")?;
                ensure(
                    !self.calls.values().any(|call| {
                        call.start.member_id == started.member_id
                            && matches!(&call.start.purpose,
                                GroupCallPurpose::ConsultAnswer { question_sequence: other }
                                    if other == question_sequence)
                    }),
                    "each addressed member answers a consultation at most once",
                )
            }
            GroupCallPurpose::MessageSummary { source_sequence } => {
                ensure(
                    self.room.recorder() == Some(&started.member_id),
                    "only the recorder summarizes",
                )?;
                ensure(
                    self.summary_source(*source_sequence),
                    "a summary must name an accepted public item",
                )?;
                ensure(
                    !self.summarized(*source_sequence)
                        && !self.calls.values().any(|call| {
                            !call.is_settled()
                                && matches!(&call.start.purpose,
                                    GroupCallPurpose::MessageSummary { source_sequence: other }
                                        if other == source_sequence)
                        }),
                    "an item is summarized once, one attempt at a time",
                )
            }
            GroupCallPurpose::Minutes {} => {
                ensure(
                    self.room.recorder() == Some(&started.member_id),
                    "only the recorder keeps the minutes",
                )?;
                ensure(
                    !self.calls.values().any(|call| {
                        !call.is_settled()
                            && matches!(call.start.purpose, GroupCallPurpose::Minutes {})
                    }),
                    "the minutes are updated one attempt at a time",
                )
            }
            GroupCallPurpose::Proposal {}
            | GroupCallPurpose::Review {}
            | GroupCallPurpose::ListDecisions {}
            | GroupCallPurpose::Summary {} => Ok(()),
        }
    }

    pub(super) fn author_handoff_invalidates(&self, call: &GroupCallFact) -> bool {
        call.start.purpose.is_author_work()
            && self
                .author_handoff_at
                .is_some_and(|sequence| call.started_sequence < sequence)
    }

    pub(super) fn call_settled(&mut self, sequence: u64, settled: &CallSettled) -> Fold {
        let call = self
            .calls
            .get(&settled.call_id)
            .ok_or(FoldProblem::Causal("the call never started"))?;
        // A repeat is rejected even with identical bytes: idempotency means reconciling the
        // original row, and a second row would charge its usage twice.
        ensure(call.settlement.is_none(), "the call is already settled")?;
        ensure(
            call.start.member_id == settled.member_id && call.start.purpose == settled.purpose,
            "the settlement does not match its start",
        )?;
        ensure(
            settled.submission.is_none() || !self.author_handoff_invalidates(call),
            "the author was replaced after this call started",
        )?;
        // Guessing here would invent a count, and zero is a claim like any other.
        let effect = settled
            .response_effect
            .ok_or(FoldProblem::MissingResponseEffect)?;
        let start = Arc::clone(&call.start);
        self.charge(&settled.usage)?;
        if let Some(submission) = &settled.submission {
            self.accept(sequence, &start, submission)?;
            self.accepted.insert(sequence, start.call_id.clone());
        }
        self.count_response(&start.member_id, effect)?;
        self.unresolved.remove(&settled.call_id);
        if let Some(call) = self.calls.get_mut(&settled.call_id) {
            call.settlement = Some(GroupCallSettlement {
                sequence,
                settled: Arc::new(settled.clone()),
            });
        }
        if matches!(start.purpose, GroupCallPurpose::FloorBid { .. }) {
            self.stop_awaiting(&start.member_id);
        }
        Ok(())
    }

    /// Applies what the coordinator recorded and nothing else. A removed member keeps its
    /// history, so a call that outlived it still ends here. Reaching the offline threshold
    /// writes no row: `MemberOffline` remains the coordinator's own fact.
    fn count_response(&mut self, member_id: &GroupMemberId, effect: GroupResponseEffect) -> Fold {
        let member = self
            .room
            .members
            .iter_mut()
            .find(|member| &member.profile.member_id == member_id)
            .ok_or(FoldProblem::Causal("the member does not exist"))?;
        match effect {
            GroupResponseEffect::Responded => member.missed_responses = 0,
            GroupResponseEffect::Missed => {
                member.missed_responses = checked(
                    member.missed_responses.checked_add(1),
                    "member missed responses",
                )?;
            }
            GroupResponseEffect::NotCounted => {}
        }
        Ok(())
    }

    /// `awaiting` lists members with a live bid call of the current generation.
    fn stop_awaiting(&mut self, member_id: &GroupMemberId) {
        let generation = self.room.floor.bid_generation;
        let still_live = self
            .unresolved
            .iter()
            .filter_map(|id| self.calls.get(id))
            .any(|call| {
                &call.start.member_id == member_id
                    && matches!(
                        call.start.purpose,
                        GroupCallPurpose::FloorBid { bid_generation, .. }
                            if bid_generation == generation
                    )
            });
        if !still_live {
            self.room.floor.awaiting.remove(member_id);
        }
    }

    fn charge(&mut self, usage: &GroupCallUsage) -> Fold {
        let totals = &mut self.room.usage;
        match usage {
            GroupCallUsage::Measured(measured) => {
                totals.measured_tokens = checked(
                    totals.measured_tokens.checked_add(measured.total_tokens),
                    "measured token usage",
                )?;
            }
            GroupCallUsage::Estimated { total_tokens, .. } => {
                totals.estimated_tokens = checked(
                    totals.estimated_tokens.checked_add(*total_tokens),
                    "estimated token usage",
                )?;
            }
            GroupCallUsage::Unknown {} => {
                totals.unknown_usage_calls = checked(
                    totals.unknown_usage_calls.checked_add(1),
                    "unknown usage calls",
                )?;
            }
        }
        Ok(())
    }

    /// Types already proved the submission fits the purpose. Everything here depends on the
    /// room: content is accepted only for the phase generation and charter it was made for.
    fn accept(
        &mut self,
        sequence: u64,
        start: &CallStarted,
        submission: &AcceptedSubmission,
    ) -> Fold {
        // Historical side work was allowed to finish after its meeting phase changed.
        // Its task and accepted source still fence the result; it never becomes speech.
        if let (
            AcceptedSubmission::RecorderAnswered(answer),
            GroupCallPurpose::RecorderAnswer { question_sequence },
        ) = (submission, &start.purpose)
        {
            use kcoder_types::group_chat::RecorderTask;
            ensure(
                !self.is_removed(&start.member_id),
                "a removed member cannot answer",
            )?;
            let question = self
                .legacy_recorder_questions
                .get(question_sequence)
                .ok_or(FoldProblem::Causal("the consultation question is missing"))?;
            return match &question.task {
                None => ensure(
                    answer.display_summary.is_none() && answer.adjudication.is_none(),
                    "consultation returned a meeting command",
                ),
                Some(RecorderTask::DisplaySummary { source_sequence }) => ensure(
                    answer.adjudication.is_none()
                        && answer
                            .display_summary
                            .as_ref()
                            .is_some_and(|summary| summary.source_sequence == *source_sequence)
                        && self.accepted.contains_key(source_sequence),
                    "summary does not match its accepted source",
                ),
                Some(RecorderTask::Adjudication { decision }) => ensure(
                    self.room.policy.auto_adopt_decisions
                        && start.member_id == self.room.author
                        && start.snapshot.charter_revision == self.room.charter_revision
                        && start.snapshot.input_event_watermark
                            >= self.legacy_adjudication_mode_sequence
                        && answer.display_summary.is_none()
                        && answer
                            .adjudication
                            .as_ref()
                            .is_some_and(|verdict| verdict.decision == *decision),
                    "model adjudication is stale or does not match its question",
                ),
            };
        }
        if start.purpose.is_record_work() {
            ensure(
                !self.is_removed(&start.member_id),
                "a removed member cannot contribute content",
            )?;
            return match submission {
                AcceptedSubmission::MinutesUpdated(minutes) => ensure(
                    minutes.covers_through_sequence <= start.snapshot.input_event_watermark,
                    "minutes cannot cover events outside their input snapshot",
                ),
                _ => Ok(()),
            };
        }
        ensure(
            start.snapshot.phase_generation == self.room.phase_generation,
            "the call belongs to an earlier phase",
        )?;
        ensure(
            start.snapshot.charter_revision == self.room.charter_revision,
            "the call used an earlier charter",
        )?;
        ensure(
            !self.is_removed(&start.member_id),
            "a removed member cannot contribute content",
        )?;
        let (call_id, member_id) = (&start.call_id, &start.member_id);
        match (submission, &start.purpose) {
            (AcceptedSubmission::FloorRequested(request), purpose) => {
                self.accept_bid(sequence, start, request, purpose)
            }
            (AcceptedSubmission::TurnPassed(_), purpose) => {
                self.accept_pass(sequence, start, purpose)
            }
            (
                AcceptedSubmission::MemberMessage(message),
                GroupCallPurpose::Speak { floor_token },
            ) => self.member_message_accepted(sequence, call_id, member_id, floor_token, message),
            (AcceptedSubmission::Proposal(_), _) => Ok(()),
            (AcceptedSubmission::Review(review), _) => self.ensure_review_targets(review),
            (AcceptedSubmission::DecisionsProposed(list), _) => {
                self.decisions_proposed(sequence, call_id, list)
            }
            (AcceptedSubmission::BallotsSealed(sealed), GroupCallPurpose::Ballot { .. }) => {
                self.ballots_sealed(sequence, start, sealed)
            }
            (AcceptedSubmission::PlanSubmitted(plan), _) => {
                self.plan_submitted(sequence, start, plan)
            }
            (AcceptedSubmission::PlanAudited(report), _) => {
                self.plan_audited(sequence, start, report)
            }
            (AcceptedSubmission::SummaryCreated(summary), _) => {
                ensure_summary_range(sequence, summary)
            }
            (AcceptedSubmission::RecorderAnswered(_), _)
            | (AcceptedSubmission::ConsultAnswered(_), _)
            | (AcceptedSubmission::MessageSummarized(_), _)
            | (AcceptedSubmission::ConvergenceJudged(_), _) => Ok(()),
            (AcceptedSubmission::MinutesUpdated(minutes), _) => ensure(
                minutes.covers_through_sequence < sequence,
                "minutes cannot cover their own settlement",
            ),
            (AcceptedSubmission::DecisionsArbitrated(arbitration), _) => {
                self.decisions_arbitrated(arbitration)
            }
            (AcceptedSubmission::MemberMessage(_) | AcceptedSubmission::BallotsSealed(_), _) => {
                Err(FoldProblem::Causal("the submission does not fit its call"))
            }
        }
    }

    /// Bid identity comes from the call that was started, never from model content. A bid
    /// from an older round of this generation still queues; one from a cleared generation
    /// cannot, however it arrived.
    fn accept_bid(
        &mut self,
        sequence: u64,
        start: &CallStarted,
        request: &AcceptedFloorRequest,
        purpose: &GroupCallPurpose,
    ) -> Fold {
        let GroupCallPurpose::FloorBid {
            round_sequence,
            bid_generation,
        } = purpose
        else {
            return Err(FoldProblem::Causal("the submission does not fit its call"));
        };
        let floor = &mut self.room.floor;
        ensure(
            *bid_generation == floor.bid_generation,
            "the bid belongs to a cleared generation",
        )?;
        ensure(
            floor
                .queued
                .iter()
                .all(|bid| bid.member_id != start.member_id),
            "the member already holds a queued bid",
        )?;
        floor.passed.remove(&start.member_id);
        floor.queued.push(FloorBid {
            member_id: start.member_id.clone(),
            bid_sequence: sequence,
            round_sequence: *round_sequence,
            bid_generation: *bid_generation,
            tag: request.tag,
            importance: request.importance,
        });
        Ok(())
    }

    /// A late pass of an older round is settled and otherwise dropped: the member reacts to
    /// the new message in its own round. A floor token can outlive its round, so a pass with
    /// the floor spends the token either way and answers the current round only if its call
    /// saw the message that opened it.
    fn accept_pass(
        &mut self,
        sequence: u64,
        start: &CallStarted,
        purpose: &GroupCallPurpose,
    ) -> Fold {
        match purpose {
            GroupCallPurpose::FloorBid {
                round_sequence,
                bid_generation,
            } => {
                ensure(
                    *bid_generation == self.room.floor.bid_generation,
                    "the pass belongs to a cleared generation",
                )?;
                if *round_sequence == self.room.floor.round_sequence {
                    self.room.floor.passed.insert(start.member_id.clone());
                }
                Ok(())
            }
            GroupCallPurpose::Speak { floor_token } => {
                self.spend_floor(sequence, floor_token, &start.member_id, &start.call_id)?;
                if start.snapshot.input_event_watermark >= self.room.floor.round_sequence {
                    self.room.floor.passed.insert(start.member_id.clone());
                }
                Ok(())
            }
            _ => Err(FoldProblem::Causal("the submission does not fit its call")),
        }
    }

    fn ensure_review_targets(&self, review: &AcceptedReview) -> Fold {
        ensure(
            review
                .reviews
                .iter()
                .all(|item| self.is_proposal(&item.proposal_call_id)),
            "a review names a proposal that was not accepted",
        )
    }

    fn is_proposal(&self, call_id: &GroupCallId) -> bool {
        self.proposal(call_id).is_some()
    }
}

/// A summary covers rows that exist. Its own row does not, yet.
fn ensure_summary_range(sequence: u64, summary: &AcceptedSummary) -> Fold {
    ensure(
        summary.covers_through_sequence < sequence,
        "a summary can only cover earlier events",
    )
}
