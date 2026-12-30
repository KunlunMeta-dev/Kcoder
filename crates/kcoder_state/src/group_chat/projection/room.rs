//! The folded facts of one room, event dispatch, and the room, member, floor and message
//! rules. Handlers may stop halfway with `?`: they run on a private copy.
use super::facts::{
    GroupAccepted, GroupBallotReceiptFact, GroupBidGenerationFact, GroupCallFact, GroupCharterFact,
    GroupDecisionConfirmation, GroupDecisionFact, GroupFloorTokenEnd, GroupFloorTokenFact,
    GroupMemberMessage, GroupMessage, GroupPhaseEntry, GroupPhaseFact, GroupPhasePlan,
    GroupPlanConversion, GroupPlanFact, GroupUserMessage, GroupVotingEnd, GroupVotingRound,
};
use kcoder_types::group_chat::{
    AcceptedConsultAnswer, AcceptedDecisionList, AcceptedMemberMessage, AcceptedMessageSummary,
    AcceptedMinutes, AcceptedProposal, AcceptedReview, AcceptedSubmission, AcceptedSummary,
    AuthorChanged, AuthorHandoff, AutoArbitrationChanged, BaselineChanged, BidsCleared,
    BudgetExtended, CharterRevised, CharterUpdated, ClientMessageId, ConsultAsked, DecisionId,
    DecisionState, FloorGrant, FloorRevokeReason, FloorRevoked, FloorState, FloorToken,
    GROUP_MAX_MEMBERS, GroupBudgetUsage, GroupCallId, GroupCallPurpose, GroupEvent, GroupMember,
    GroupMemberId, GroupMemberProfile, GroupPhase, GroupPhaseSnapshot, GroupRoomConfiguration,
    GroupRoomState, MemberStatus, PauseReason, PhaseChangeReason, PhaseChanged, PlanVoidReason,
    PlanVoided, QuestionSkipped, QuietCancelled, QuietCountdown, QuietStarted, RecorderAsked,
    RoomClosed, RoomEnded, SealedBallotRef, StepAbandoned, UserMessage, VotingVoidReason,
    VotingVoided, WorkspaceBaseline,
};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

pub(super) enum FoldProblem {
    Causal(&'static str),
    Overflow(&'static str),
    MissingResponseEffect,
}

pub(super) type Fold<T = ()> = Result<T, FoldProblem>;

pub(super) fn ensure(condition: bool, problem: &'static str) -> Fold {
    if condition {
        Ok(())
    } else {
        Err(FoldProblem::Causal(problem))
    }
}

pub(super) fn checked<T>(value: Option<T>, field: &'static str) -> Fold<T> {
    value.ok_or(FoldProblem::Overflow(field))
}

/// One entry of the message index. A member message's content lives in its settlement.
#[derive(Clone, PartialEq, Eq)]
pub(super) enum MessageEntry {
    User(Arc<UserMessage>),
    Member(GroupCallId),
}

#[derive(Clone, PartialEq, Eq)]
pub(super) struct RoomFacts {
    pub(super) room: GroupRoomState,
    pub(super) charters: BTreeMap<u32, GroupCharterFact>,
    pub(super) phases: Vec<GroupPhaseFact>,
    /// One per entry of `phases`, in the same order.
    pub(super) phase_entries: Vec<GroupPhaseEntry>,
    pub(super) baselines: BTreeMap<u64, Arc<WorkspaceBaseline>>,
    pub(super) closed_at: Option<u64>,
    /// The round a running countdown belongs to; a message can move the room past it.
    pub(super) quiet_round: u64,
    pub(super) bid_generation: GroupBidGenerationFact,
    /// Explicit passes from the round before an ordinary member message.
    pub(super) previous_round_passes: BTreeSet<GroupMemberId>,
    pub(super) floor_tokens: BTreeMap<FloorToken, GroupFloorTokenFact>,
    pub(super) author_handoff_at: Option<u64>,
    pub(super) deferred_floor_members: BTreeSet<GroupMemberId>,
    pub(super) member_restored_at: BTreeMap<GroupMemberId, u64>,
    pub(super) calls: BTreeMap<GroupCallId, GroupCallFact>,
    pub(super) unresolved: BTreeSet<GroupCallId>,
    /// Calls with accepted content, by settlement sequence.
    pub(super) accepted: BTreeMap<u64, GroupCallId>,
    pub(super) messages: BTreeMap<u64, MessageEntry>,
    pub(super) client_messages: BTreeMap<ClientMessageId, u64>,
    /// Message sequence to the `QuestionSkipped` event that dismissed it.
    pub(super) skipped_questions: BTreeMap<u64, u64>,
    /// The user's consultations, by sequence. Never meeting context.
    pub(super) consult_questions: BTreeMap<u64, ConsultAsked>,
    pub(super) consult_requests: BTreeMap<ClientMessageId, u64>,
    pub(super) chat_redirects: BTreeSet<u64>,
    /// Earlier Windows side work stays separate from modern consultations and meeting data.
    pub(super) legacy_recorder_questions: BTreeMap<u64, RecorderAsked>,
    pub(super) legacy_recorder_requests: BTreeMap<ClientMessageId, u64>,
    pub(super) legacy_adjudication_mode_sequence: u64,
    /// The latest `Resumed` row and the pause it ended.
    pub(super) last_resumed: Option<(u64, PauseReason)>,
    pub(super) decisions: BTreeMap<DecisionId, GroupDecisionFact>,
    pub(super) confirmations: Vec<GroupDecisionConfirmation>,
    pub(super) voting_rounds: BTreeMap<u32, GroupVotingRound>,
    pub(super) open_voting: Option<u32>,
    pub(super) receipts: BTreeMap<SealedBallotRef, GroupBallotReceiptFact>,
    pub(super) plans: BTreeMap<u32, GroupPlanFact>,
    pub(super) finalized_plan: Option<u32>,
    pub(super) conversions: BTreeMap<String, GroupPlanConversion>,
    pub(super) converted_tasks: BTreeSet<String>,
}

fn joined(profile: &GroupMemberProfile) -> GroupMember {
    GroupMember {
        profile: profile.clone(),
        status: MemberStatus::Online {},
        speak_count: 0,
        last_spoke_sequence: None,
        missed_responses: 0,
    }
}

impl RoomFacts {
    pub(super) fn created(sequence: u64, configuration: &GroupRoomConfiguration) -> Self {
        let room = GroupRoomState {
            room_id: configuration.room_id.clone(),
            charter: configuration.charter.clone(),
            charter_revision: configuration.charter_revision,
            members: configuration.members.iter().map(joined).collect(),
            author: configuration.author.clone(),
            phase: GroupPhase::Configuring,
            phase_generation: 1,
            paused: None,
            last_sequence: sequence,
            budget: configuration.budget,
            usage: GroupBudgetUsage {
                discussion_messages: 0,
                measured_tokens: 0,
                estimated_tokens: 0,
                unknown_usage_calls: 0,
            },
            policy: configuration.policy,
            baseline: configuration.baseline.clone(),
            web_enabled: configuration.web_enabled,
            language: configuration.language.clone(),
            floor: FloorState {
                round_sequence: 0,
                bid_generation: 1,
                queued: Vec::new(),
                passed: BTreeSet::new(),
                awaiting: BTreeSet::new(),
                holder: None,
                quiet: None,
            },
            decisions: Vec::new(),
            plan: None,
        };
        let charter = GroupCharterFact {
            sequence,
            revision: configuration.charter_revision,
            charter: Arc::new(configuration.charter.clone()),
        };
        let bid_generation = GroupBidGenerationFact {
            sequence,
            generation: room.floor.bid_generation,
            reason: None,
        };
        Self {
            room,
            charters: BTreeMap::from([(configuration.charter_revision, charter)]),
            phases: Vec::new(),
            phase_entries: Vec::new(),
            baselines: BTreeMap::from([(sequence, Arc::new(configuration.baseline.clone()))]),
            closed_at: None,
            quiet_round: 0,
            bid_generation,
            previous_round_passes: BTreeSet::new(),
            floor_tokens: BTreeMap::new(),
            author_handoff_at: None,
            deferred_floor_members: BTreeSet::new(),
            member_restored_at: BTreeMap::new(),
            calls: BTreeMap::new(),
            unresolved: BTreeSet::new(),
            accepted: BTreeMap::new(),
            messages: BTreeMap::new(),
            client_messages: BTreeMap::new(),
            skipped_questions: BTreeMap::new(),
            consult_questions: BTreeMap::new(),
            consult_requests: BTreeMap::new(),
            chat_redirects: BTreeSet::new(),
            legacy_recorder_questions: BTreeMap::new(),
            legacy_recorder_requests: BTreeMap::new(),
            legacy_adjudication_mode_sequence: 0,
            last_resumed: None,
            decisions: BTreeMap::new(),
            confirmations: Vec::new(),
            voting_rounds: BTreeMap::new(),
            open_voting: None,
            receipts: BTreeMap::new(),
            plans: BTreeMap::new(),
            finalized_plan: None,
            conversions: BTreeMap::new(),
            converted_tasks: BTreeSet::new(),
        }
    }

    pub(super) fn fold(&mut self, sequence: u64, event: &GroupEvent) -> Fold {
        use GroupEvent as Event;
        self.ensure_room_is_open_to(event)?;
        match event {
            Event::RoomCreated(_) => Err(FoldProblem::Causal("the room already exists")),
            Event::CharterRevised(revised) => self.charter_revised(sequence, revised),
            Event::CharterUpdated(updated) => self.charter_updated(sequence, updated),
            Event::PhaseChanged(change) => self.phase_changed(sequence, change),
            Event::StepAbandoned(abandoned) => self.step_abandoned(sequence, abandoned),
            Event::Paused(paused) => {
                ensure(self.room.paused.is_none(), "the room is already paused")?;
                self.room.paused = Some(paused.reason);
                Ok(())
            }
            Event::Resumed(resumed) => {
                ensure(
                    self.room.paused == Some(resumed.reason),
                    "resume does not end the recorded pause",
                )?;
                self.room.paused = None;
                self.last_resumed = Some((sequence, resumed.reason));
                if self.room.phase == GroupPhase::Discussing
                    && !self.deferred_floor_members.is_empty()
                {
                    self.start_round(sequence);
                }
                Ok(())
            }
            Event::BudgetExtended(extended) => self.budget_extended(extended),
            Event::BaselineChanged(change) => self.baseline_changed(sequence, change),
            Event::RoomClosed(closed) => self.room_closed(sequence, closed),
            Event::RoomEnded(ended) => self.room_ended(sequence, ended),
            Event::MemberAdded(added) => self.member_added(&added.member),
            Event::MemberJoined(joined) => self.member_joined(&joined.member),
            Event::MemberRemoved(removed) => self.member_removed(&removed.member_id),
            Event::MemberOffline(offline) => {
                let member = self.known_member_mut(&offline.member_id)?;
                ensure(
                    matches!(member.status, MemberStatus::Online {}),
                    "only an online member can go offline",
                )?;
                member.status = MemberStatus::Offline {
                    reason: offline.reason,
                };
                Ok(())
            }
            Event::MemberRestored(restored) => {
                let member = self.known_member_mut(&restored.member_id)?;
                ensure(
                    matches!(member.status, MemberStatus::Offline { .. }),
                    "only an offline member can be restored",
                )?;
                member.status = MemberStatus::Online {};
                // A user chose to bring the member back, so old misses no longer run on.
                member.missed_responses = 0;
                self.previous_round_passes.remove(&restored.member_id);
                self.member_restored_at
                    .insert(restored.member_id.clone(), sequence);
                Ok(())
            }
            Event::AuthorChanged(change) => self.author_changed(change),
            Event::AuthorHandoff(handoff) => self.author_handoff(sequence, handoff),
            Event::UserMessage(message) => self.user_message(sequence, message),
            Event::QuestionSkipped(skip) => self.question_skipped(sequence, skip),
            Event::ConsultAsked(asked) => self.consult_asked(sequence, asked),
            Event::RecorderAsked(asked) => self.legacy_recorder_asked(sequence, asked),
            Event::AutoArbitrationChanged(changed) => {
                self.auto_arbitration_changed(changed)?;
                self.legacy_adjudication_mode_sequence = sequence;
                Ok(())
            }
            Event::AdjudicationModeChanged(changed) => {
                ensure(
                    self.room.policy.legacy_display_summaries == Some(true),
                    "only summary meetings can change adjudication mode",
                )?;
                self.room.policy.auto_adopt_decisions = changed.automatic;
                self.legacy_adjudication_mode_sequence = sequence;
                Ok(())
            }
            Event::FloorGranted(grant) => self.floor_granted(sequence, grant),
            Event::FloorRevoked(revoked) => self.floor_revoked(sequence, revoked),
            Event::BidsCleared(cleared) => self.bids_cleared(sequence, cleared),
            Event::QuietStarted(started) => self.quiet_started(sequence, started),
            Event::QuietCancelled(cancelled) => self.quiet_cancelled(cancelled),
            Event::DecisionEdited(edited) => self.decision_edited(sequence, edited),
            Event::DecisionRemoved(removed) => self.decision_removed(sequence, removed),
            Event::DecisionsConfirmed(confirmed) => self.decisions_confirmed(sequence, confirmed),
            Event::VotingOpened(opened) => self.voting_opened(sequence, opened),
            Event::VotingVoided(voided) => self.voting_voided(sequence, voided),
            Event::BallotsRevealed(reveal) => self.ballots_revealed(sequence, reveal),
            Event::DecisionResolved(resolution) => self.decision_resolved(resolution),
            Event::PlanEditedByUser(edited) => self.plan_edited(sequence, edited),
            Event::PlanVoided(voided) => self.plan_voided(sequence, voided),
            Event::PlanFinalized(finalized) => self.plan_finalized(sequence, finalized),
            Event::PlanConverted(converted) => self.plan_converted(sequence, converted),
            Event::CallActivity(update) => ensure(
                self.calls.get(&update.call_id).is_some_and(|call| !call.is_settled()
                    && (if update.activity == kcoder_types::group_chat::GroupWorkActivity::ChairCheckIn {
                        call.start.snapshot.phase_generation == self.room.phase_generation && self.room.paused.is_none()
                            && self.room.policy.model_auto_arbitration()
                            && matches!(call.start.purpose, GroupCallPurpose::Proposal {} | GroupCallPurpose::Review {} | GroupCallPurpose::Ballot { .. })
                            && update.plan.is_empty() && update.caption.is_none() && update.instruction_sequence.is_none() && update.direct_answer.is_none()
                    } else if matches!(call.start.purpose, GroupCallPurpose::Ballot { .. }) {
                        update.activity == kcoder_types::group_chat::GroupWorkActivity::Streaming
                            && call.start.snapshot.phase_generation == self.room.phase_generation
                            && update.plan.is_empty() && update.step == 0 && update.caption.is_none()
                            && update.instruction_sequence.is_none() && update.direct_answer.is_none()
                    } else {
                        (call.start.purpose.supports_live_direction() && call.start.snapshot.phase_generation == self.room.phase_generation)
                            || (call.start.purpose.is_consultation() && update.instruction_sequence.is_none() && update.direct_answer.is_none())
                    })
                    && update.instruction_sequence.is_none_or(|at| at > call.start.snapshot.input_event_watermark && at < sequence &&
                        matches!(self.messages.get(&at), Some(MessageEntry::User(msg)) if msg.mentions.contains(&call.start.member_id)))),
                "work update must belong to the active member call",
            ),
            Event::CallStarted(started) => self.call_started(sequence, started),
            Event::CallSettled(settled) => self.call_settled(sequence, settled),
        }?;
        self.room.last_sequence = sequence;
        Ok(())
    }

    pub(super) fn pending_meeting_revision(&self) -> Option<&ConsultAsked> {
        if self.room.phase == GroupPhase::Configuring || self.room.paused.is_some() {
            return None;
        }
        if self.room.charter.corrections.len() >= kcoder_types::group_chat::GROUP_MAX_CORRECTIONS {
            return None;
        }
        let since = self
            .closed_at
            .or_else(|| {
                self.plans
                    .get(&self.finalized_plan?)?
                    .finalized
                    .as_ref()
                    .map(|f| f.sequence)
            })
            .unwrap_or(0);
        self.accepted_all(as_consult_answer).find_map(|answer| {
            let call = self.calls.get(answer.call_id)?;
            let GroupCallPurpose::ConsultAnswer { question_sequence } = call.start.purpose else {
                return None;
            };
            let asked = self.consult_questions.get(&question_sequence)?;
            (question_sequence > since
                && call.start.snapshot.phase != GroupPhase::Configuring
                && asked.routes_through_chair()
                && call.start.member_id == self.room.author
                && call.start.snapshot.charter_revision == self.room.charter_revision
                && answer.content.markdown.trim() == "REVISE")
                .then_some(asked)
        })
    }

    /// Closed meetings admit private consultations and existing final-plan handoffs.
    fn ensure_room_is_open_to(&self, event: &GroupEvent) -> Fold {
        let terminal_fact = match event {
            GroupEvent::CharterUpdated(updated) => {
                self.pending_meeting_revision().is_some_and(|asked| {
                    let mut expected = self.room.charter.clone();
                    expected.corrections.push(asked.revision_instruction());
                    updated.revised.charter == expected
                })
            }
            GroupEvent::ConsultAsked(_) => true,
            GroupEvent::CallActivity(update) => {
                update.instruction_sequence.is_none()
                    && update.direct_answer.is_none()
                    && self.calls.get(&update.call_id).is_some_and(|call| {
                        !call.is_settled() && call.start.purpose.is_consultation()
                    })
            }
            GroupEvent::CallStarted(start) => {
                matches!(start.purpose, GroupCallPurpose::ConsultAnswer { .. })
            }
            GroupEvent::CallSettled(settled) => {
                settled.submission.is_none()
                    || (matches!(
                        settled.submission,
                        Some(AcceptedSubmission::ConsultAnswered(_))
                    ) && self.calls.get(&settled.call_id).is_some_and(|call| {
                        matches!(call.start.purpose, GroupCallPurpose::ConsultAnswer { .. })
                    }))
            }
            GroupEvent::PlanConverted(_) => true,
            _ => false,
        };
        if self.closed_at.is_some() {
            return ensure(terminal_fact, "the room is closed");
        }
        if self.finalized_plan.is_some() {
            return ensure(
                terminal_fact || matches!(event, GroupEvent::RoomClosed(_)),
                "the room is final",
            );
        }
        Ok(())
    }

    fn charter_revised(&mut self, sequence: u64, revised: &CharterRevised) -> Fold {
        ensure(
            revised.revision > self.room.charter_revision,
            "charter revision must increase",
        )?;
        self.room.charter = revised.charter.clone();
        self.room.charter_revision = revised.revision;
        self.previous_round_passes.clear();
        self.charters.insert(
            revised.revision,
            GroupCharterFact {
                sequence,
                revision: revised.revision,
                charter: Arc::new(revised.charter.clone()),
            },
        );
        Ok(())
    }

    fn charter_updated(&mut self, sequence: u64, updated: &CharterUpdated) -> Fold {
        ensure(
            updated.from == self.room.phase
                && self.room.charter_revision.checked_add(1) == Some(updated.revised.revision),
            "charter update must replace the current revision",
        )?;
        if let Some(snapshot) = &updated.discussion {
            ensure(
                self.room.phase_generation.checked_add(1) == Some(snapshot.phase_generation)
                    && self.room.last_sequence == snapshot.input_event_watermark,
                "charter update must bind the exact phase and input prefix",
            )?;
        }
        ensure(
            self.open_voting == updated.voided_ballot_revision,
            "charter update must void the open voting round",
        )?;
        ensure(
            self.room.plan.as_ref().map(|plan| plan.version) == updated.voided_plan_version,
            "charter update must void the current plan",
        )?;
        ensure(
            self.room.floor.holder.as_ref().map(|grant| &grant.token)
                == updated.released_floor.as_ref(),
            "charter update must release the held floor",
        )?;

        if let Some(ballot_revision) = updated.voided_ballot_revision {
            self.voting_voided(
                sequence,
                &VotingVoided {
                    ballot_revision,
                    reason: VotingVoidReason::CharterRevised,
                },
            )?;
        }
        if matches!(updated.from, GroupPhase::Finalized | GroupPhase::Closed) {
            self.closed_at = None;
            self.finalized_plan = None;
            self.room.paused = None;
        }
        if let Some(version) = updated.voided_plan_version {
            self.plan_voided(
                sequence,
                &PlanVoided {
                    version,
                    reason: PlanVoidReason::CharterRevised,
                },
            )?;
        }
        if let Some(token) = &updated.released_floor {
            self.end_floor(
                token,
                GroupFloorTokenEnd::Revoked {
                    sequence,
                    reason: FloorRevokeReason::PhaseChanged,
                },
            );
        }
        self.room.floor.quiet = None;
        for decision in &mut self.room.decisions {
            decision.tally = None;
            if decision.state != DecisionState::Resolved {
                decision.state = DecisionState::Draft;
            }
        }
        self.charter_revised(sequence, &updated.revised)?;
        if let Some(snapshot) = updated.discussion {
            self.record_phase_change(
                sequence,
                &PhaseChanged {
                    from: updated.from,
                    snapshot,
                    reason: PhaseChangeReason::CharterRevised,
                },
            );
        }
        Ok(())
    }

    fn step_abandoned(&mut self, sequence: u64, abandoned: &StepAbandoned) -> Fold {
        let change = PhaseChanged {
            from: abandoned.from,
            snapshot: abandoned.snapshot,
            reason: PhaseChangeReason::UserAbandoned,
        };
        self.validate_phase_change(sequence, &change)?;
        ensure(
            self.room.phase_generation.checked_add(1) == Some(change.snapshot.phase_generation)
                && self.room.last_sequence == change.snapshot.input_event_watermark,
            "abandonment must bind the exact phase and input prefix",
        )?;
        self.ensure_floor_released()?;
        ensure(
            change.from != GroupPhase::Voting
                || !self
                    .voting_rounds
                    .values()
                    .next_back()
                    .is_some_and(|round| {
                        round.opened.snapshot.phase_generation == self.room.phase_generation
                            && matches!(round.end, Some(GroupVotingEnd::Revealed { .. }))
                    }),
            "an already revealed vote cannot be abandoned",
        )?;
        ensure(
            self.open_voting == abandoned.voided_ballot_revision,
            "abandonment must void the open voting round",
        )?;
        ensure(
            self.room.plan.as_ref().map(|plan| plan.version) == abandoned.voided_plan_version,
            "abandonment must void the current plan",
        )?;
        // Only a limited discussion is raised; an unlimited one records no limit.
        let discussion_message_limit = match (
            StepAbandoned::discussion_bonus(change.from),
            self.room.budget.discussion_messages,
        ) {
            (Some(bonus), Some(limit)) => {
                Some(checked(limit.checked_add(bonus), "discussion budget")?)
            }
            _ => None,
        };
        ensure(
            abandoned.discussion_message_limit == discussion_message_limit,
            "abandonment must record the exact discussion budget",
        )?;

        if let Some(ballot_revision) = abandoned.voided_ballot_revision {
            self.voting_voided(
                sequence,
                &VotingVoided {
                    ballot_revision,
                    reason: VotingVoidReason::UserAbandoned,
                },
            )?;
        }
        if let Some(version) = abandoned.voided_plan_version {
            self.plan_voided(
                sequence,
                &PlanVoided {
                    version,
                    reason: PlanVoidReason::UserAbandoned,
                },
            )?;
        }
        if let Some(limit) = discussion_message_limit {
            self.room.budget.discussion_messages = Some(limit);
        }
        self.record_phase_change(sequence, &change);
        Ok(())
    }

    fn phase_changed(&mut self, sequence: u64, change: &PhaseChanged) -> Fold {
        self.validate_phase_change(sequence, change)?;
        self.record_phase_change(sequence, change);
        Ok(())
    }

    fn validate_phase_change(&self, sequence: u64, change: &PhaseChanged) -> Fold {
        let snapshot = change.snapshot;
        if change.reason == PhaseChangeReason::DecisionEdited {
            ensure(
                change.from == GroupPhase::Voting
                    && snapshot.phase == GroupPhase::ListingDecisions
                    && self.open_voting.is_none()
                    && self
                        .voting_rounds
                        .values()
                        .next_back()
                        .is_some_and(|round| {
                            round.opened.snapshot.phase_generation == self.room.phase_generation
                                && matches!(
                                    round.end,
                                    Some(GroupVotingEnd::Voided {
                                        reason: VotingVoidReason::DecisionEdited,
                                        ..
                                    })
                                )
                        })
                    && !self.calls.values().any(|call| {
                        call.start.snapshot.phase_generation == self.room.phase_generation
                            && !call.is_settled()
                    }),
                "decision re-confirmation needs a voided and drained voting round",
            )?;
        }
        ensure(
            change.from == self.room.phase,
            "phase change does not leave the current phase",
        )?;
        ensure(
            !matches!(snapshot.phase, GroupPhase::Finalized | GroupPhase::Closed),
            "only PlanFinalized and RoomClosed enter a terminal phase",
        )?;
        ensure(
            snapshot.charter_revision == self.room.charter_revision,
            "phase snapshot does not name the current charter",
        )?;
        ensure(
            snapshot.phase_generation > self.room.phase_generation,
            "phase generation must increase",
        )?;
        ensure(
            snapshot.input_event_watermark <= sequence,
            "phase watermark names a future event",
        )
    }

    fn record_phase_change(&mut self, sequence: u64, change: &PhaseChanged) {
        let snapshot = change.snapshot;
        self.room.phase = snapshot.phase;
        self.room.phase_generation = snapshot.phase_generation;
        // Leaving the phase is how a countdown ends when nobody cancels it: the contract
        // has no row for its expiry, and its deadline was never stored.
        self.room.floor.quiet = None;
        if snapshot.phase == GroupPhase::Discussing {
            // Discussion can start without a message, and a bid needs a round to react to.
            self.start_round(sequence);
        }
        self.phases.push(GroupPhaseFact {
            sequence,
            from: change.from,
            snapshot,
            reason: change.reason,
        });
        self.phase_entries.push(GroupPhaseEntry {
            sequence,
            snapshot,
            participants: self.online_participants(),
            author: self.room.author.clone(),
            plan: self.room.plan.as_ref().map(|plan| GroupPhasePlan {
                version: plan.version,
                sha256: plan.sha256.as_str().into(),
            }),
        });
    }

    /// `members` keeps join order, and a removed member keeps its place in it. The recorder
    /// is never in a phase roster: it lists decisions and drafts as the author instead.
    fn online_participants(&self) -> Arc<[GroupMemberId]> {
        self.room
            .members
            .iter()
            .filter(|member| {
                matches!(member.status, MemberStatus::Online {}) && member.profile.deliberates()
            })
            .map(|member| member.profile.member_id.clone())
            .collect()
    }

    fn budget_extended(&mut self, extended: &BudgetExtended) -> Fold {
        let (current, next) = (self.room.budget, extended.budget);
        ensure(
            keeps_or_raises(current.discussion_messages, next.discussion_messages)
                && keeps_or_raises(current.total_tokens, next.total_tokens),
            "a budget extension cannot reduce, add or remove a limit",
        )?;
        ensure(
            next.closing_reserve_percent == current.closing_reserve_percent,
            "a budget extension cannot change the closing reserve",
        )?;
        self.room.budget = next;
        Ok(())
    }

    fn baseline_changed(&mut self, sequence: u64, change: &BaselineChanged) -> Fold {
        ensure(
            change.previous == self.room.baseline,
            "baseline change does not start from the current baseline",
        )?;
        self.room.baseline = change.current.clone();
        self.baselines
            .insert(sequence, Arc::new(change.current.clone()));
        Ok(())
    }

    fn room_ended(&mut self, sequence: u64, ended: &RoomEnded) -> Fold {
        ensure(
            ended.closed_from == self.room.phase,
            "room end does not name the current phase",
        )?;
        ensure(
            self.room.floor.holder.as_ref().map(|grant| &grant.token)
                == ended.released_floor.as_ref(),
            "room end must release the held floor",
        )?;
        ensure(
            self.room
                .floor
                .quiet
                .as_ref()
                .map(|quiet| quiet.started_at_sequence)
                == ended.cancelled_quiet_at,
            "room end must cancel the active quiet window",
        )?;
        ensure(
            self.open_voting == ended.voided_ballot_revision,
            "room end must void the open voting round",
        )?;
        if let Some(ballot_revision) = ended.voided_ballot_revision {
            self.voting_voided(
                sequence,
                &VotingVoided {
                    ballot_revision,
                    reason: VotingVoidReason::UserAbandoned,
                },
            )?;
        }
        if let Some(token) = &ended.released_floor {
            self.end_floor(
                token,
                GroupFloorTokenEnd::Revoked {
                    sequence,
                    reason: FloorRevokeReason::PhaseChanged,
                },
            );
        }
        self.room.floor.quiet = None;
        self.room.floor.queued.clear();
        self.room.floor.awaiting.clear();
        self.room.floor.passed.clear();
        self.room.paused = None;
        self.room_closed(
            sequence,
            &RoomClosed {
                closed_from: ended.closed_from,
            },
        )
    }

    fn room_closed(&mut self, sequence: u64, closed: &RoomClosed) -> Fold {
        ensure(
            closed.closed_from == self.room.phase,
            "room close does not name the current phase",
        )?;
        self.ensure_floor_released()?;
        self.room.phase = GroupPhase::Closed;
        self.closed_at = Some(sequence);
        Ok(())
    }

    /// Nothing can revoke these after a terminal fact, and the fold does not write rows.
    pub(super) fn ensure_floor_released(&self) -> Fold {
        ensure(
            self.room.floor.holder.is_none() && self.room.floor.quiet.is_none(),
            "floor and quiet must be released before a terminal fact",
        )
    }

    pub(super) fn member(&self, member_id: &GroupMemberId) -> Option<&GroupMember> {
        self.room
            .members
            .iter()
            .find(|member| &member.profile.member_id == member_id)
    }

    pub(super) fn is_removed(&self, member_id: &GroupMemberId) -> bool {
        self.member(member_id)
            .is_some_and(|member| matches!(member.status, MemberStatus::Removed {}))
    }

    /// A member that exists and has not been removed.
    fn known_member_mut(&mut self, member_id: &GroupMemberId) -> Fold<&mut GroupMember> {
        let member = self
            .room
            .members
            .iter_mut()
            .find(|member| &member.profile.member_id == member_id)
            .ok_or(FoldProblem::Causal("the member does not exist"))?;
        ensure(
            !matches!(member.status, MemberStatus::Removed {}),
            "the member was removed",
        )?;
        Ok(member)
    }

    pub(super) fn ensure_online(&self, member_id: &GroupMemberId) -> Fold {
        let member = self
            .member(member_id)
            .ok_or(FoldProblem::Causal("the member does not exist"))?;
        ensure(
            matches!(member.status, MemberStatus::Online {}),
            "the member is not online",
        )
    }

    fn ensure_mentions_known(&self, mentions: &[GroupMemberId]) -> Fold {
        ensure(
            mentions.iter().all(|id| self.member(id).is_some()),
            "a mention names an unknown member",
        )
    }

    /// Removed members stay in the list, so an identity or alias is never used twice.
    fn member_added(&mut self, profile: &GroupMemberProfile) -> Fold {
        ensure(
            self.member(&profile.member_id).is_none(),
            "the member id is already used",
        )?;
        ensure(
            self.room.members.iter().all(|member| {
                member.profile.alias != profile.alias
                    && member.profile.display_name != profile.display_name
            }),
            "the member alias or name is already used",
        )?;
        self.room.members.push(joined(profile));
        Ok(())
    }

    fn member_joined(&mut self, profile: &GroupMemberProfile) -> Fold {
        ensure(
            self.room.phase == GroupPhase::Discussing || self.room.paused.is_some(),
            "a member can join only during discussion or while paused",
        )?;
        ensure(
            self.room
                .members
                .iter()
                .filter(|member| {
                    !matches!(member.status, MemberStatus::Removed {})
                        && member.profile.deliberates()
                })
                .count()
                < GROUP_MAX_MEMBERS,
            "the room has reached its member limit",
        )?;
        self.member_added(profile)?;
        if self.room.phase == GroupPhase::Discussing {
            self.deferred_floor_members
                .insert(profile.member_id.clone());
        }
        Ok(())
    }

    fn member_removed(&mut self, member_id: &GroupMemberId) -> Fold {
        self.known_member_mut(member_id)?.status = MemberStatus::Removed {};
        Ok(())
    }

    fn author_changed(&mut self, change: &AuthorChanged) -> Fold {
        let member = self.known_member_mut(&change.member_id)?;
        ensure(
            member.profile.deliberates(),
            "the recorder cannot become the author",
        )?;
        self.room.author = change.member_id.clone();
        Ok(())
    }

    fn author_handoff(&mut self, sequence: u64, handoff: &AuthorHandoff) -> Fold {
        self.ensure_online(&handoff.member_id)?;
        ensure(
            self.room.members.iter().any(|member| {
                member.profile.member_id == handoff.member_id && member.profile.deliberates()
            }),
            "the recorder cannot become the author",
        )?;
        ensure(
            handoff.member_id != self.room.author,
            "the selected member is already the author",
        )?;
        self.room.author = handoff.member_id.clone();
        self.author_handoff_at = Some(sequence);
        Ok(())
    }

    /// A new round: the passes of the old one no longer speak for the new message. Queued
    /// bids stay, and only `BidsCleared` touches them.
    fn start_round(&mut self, sequence: u64) {
        self.deferred_floor_members.clear();
        self.previous_round_passes.clear();
        self.room.floor.round_sequence = sequence;
        self.room.floor.passed.clear();
    }

    /// `BidsCleared` is a separate row, written by the coordinator before it schedules more.
    fn user_message(&mut self, sequence: u64, message: &UserMessage) -> Fold {
        ensure(
            !self
                .client_messages
                .contains_key(&message.client_message_id),
            "the client message id is already recorded",
        )?;
        self.ensure_mentions_known(&message.mentions)?;
        self.client_messages
            .insert(message.client_message_id.clone(), sequence);
        self.messages
            .insert(sequence, MessageEntry::User(Arc::new(message.clone())));
        self.start_round(sequence);
        Ok(())
    }

    /// Counts the message exactly once, for its speaker and for the discussion budget.
    pub(super) fn member_message_accepted(
        &mut self,
        sequence: u64,
        call_id: &GroupCallId,
        member_id: &GroupMemberId,
        token: &FloorToken,
        message: &AcceptedMemberMessage,
    ) -> Fold {
        self.ensure_mentions_known(&message.mentions)?;
        self.spend_floor(sequence, token, member_id, call_id)?;
        let usage = checked(
            self.room.usage.discussion_messages.checked_add(1),
            "discussion message usage",
        )?;
        let member = self.known_member_mut(member_id)?;
        member.speak_count = checked(member.speak_count.checked_add(1), "member speak count")?;
        member.last_spoke_sequence = Some(sequence);
        self.room.usage.discussion_messages = usage;
        self.messages
            .insert(sequence, MessageEntry::Member(call_id.clone()));

        let mut passes = std::mem::take(&mut self.room.floor.passed);
        let previous_round = self.room.floor.round_sequence;
        self.start_round(sequence);
        if !message.question_for_user && message.stance_change.is_none() {
            passes.retain(|id| {
                id != member_id
                    && !message.mentions.contains(id)
                    && self
                        .member_restored_at
                        .get(id)
                        .is_none_or(|at| *at < previous_round)
            });
            self.previous_round_passes = passes;
        }
        Ok(())
    }

    /// The switch changes only what the host does at the next decision gate; it voids
    /// nothing and starts no round.
    fn auto_arbitration_changed(&mut self, changed: &AutoArbitrationChanged) -> Fold {
        ensure(
            !matches!(self.room.phase, GroupPhase::Closed | GroupPhase::Finalized),
            "a closed room cannot change its arbitration",
        )?;
        ensure(
            self.room.policy.auto_adopt_decisions != changed.enabled,
            "model auto arbitration already has this value",
        )?;
        self.room.policy.auto_adopt_decisions = changed.enabled;
        Ok(())
    }

    /// A consultation changes nothing the members see: no round, no bid and no message.
    /// Named targets must be current members; none means the default answerer.
    fn consult_asked(&mut self, sequence: u64, asked: &ConsultAsked) -> Fold {
        ensure(
            !self.consult_requests.contains_key(&asked.client_request_id)
                && !self
                    .legacy_recorder_requests
                    .contains_key(&asked.client_request_id),
            "the consultation is already recorded",
        )?;
        ensure(
            asked.targets.iter().all(|target| {
                self.room.members.iter().any(|member| {
                    &member.profile.member_id == target
                        && !matches!(member.status, MemberStatus::Removed {})
                })
            }),
            "a consultation names a member that is not in the room",
        )?;
        ensure(
            asked.valid_attachment_paths(&self.room.room_id),
            "invalid meeting follow-up or attachment reference",
        )?;
        self.consult_requests
            .insert(asked.client_request_id.clone(), sequence);
        if asked.redirects_chat() {
            self.chat_redirects.insert(sequence);
        }
        self.consult_questions.insert(sequence, asked.clone());
        Ok(())
    }

    fn legacy_recorder_asked(&mut self, sequence: u64, asked: &RecorderAsked) -> Fold {
        ensure(
            !matches!(self.room.phase, GroupPhase::Closed | GroupPhase::Finalized),
            "a closed room takes no questions",
        )?;
        ensure(
            !self
                .legacy_recorder_requests
                .contains_key(&asked.client_request_id)
                && !self.consult_requests.contains_key(&asked.client_request_id),
            "the recorder question is already recorded",
        )?;
        self.legacy_recorder_requests
            .insert(asked.client_request_id.clone(), sequence);
        self.legacy_recorder_questions
            .insert(sequence, asked.clone());
        Ok(())
    }

    fn question_skipped(&mut self, sequence: u64, skip: &QuestionSkipped) -> Fold {
        let asked = self
            .message_at(skip.message_sequence)
            .is_some_and(|message| match message {
                GroupMessage::Member(message) => message.accepted.content.question_for_user,
                GroupMessage::User(_) => false,
            });
        ensure(asked, "skip does not name a member question")?;
        ensure(
            !self.skipped_questions.contains_key(&skip.message_sequence),
            "the question was already skipped",
        )?;
        self.skipped_questions
            .insert(skip.message_sequence, sequence);
        Ok(())
    }

    fn floor_granted(&mut self, sequence: u64, grant: &FloorGrant) -> Fold {
        ensure(
            !self.deferred_floor_members.contains(&grant.member_id),
            "the new member joins the floor on the next round",
        )?;
        ensure(
            grant.granted_at_sequence == sequence,
            "a grant records its own event sequence",
        )?;
        ensure(
            self.room.floor.holder.is_none(),
            "the floor is already held",
        )?;
        ensure(
            !self.floor_tokens.contains_key(&grant.token),
            "the floor token was already used",
        )?;
        self.ensure_online(&grant.member_id)?;
        self.room
            .floor
            .queued
            .retain(|bid| bid.member_id != grant.member_id);
        self.room.floor.holder = Some(grant.clone());
        self.previous_round_passes.remove(&grant.member_id);
        self.floor_tokens.insert(
            grant.token.clone(),
            GroupFloorTokenFact {
                grant: grant.clone(),
                end: None,
            },
        );
        Ok(())
    }

    pub(super) fn holds_floor(&self, token: &FloorToken, member_id: &GroupMemberId) -> bool {
        self.room
            .floor
            .holder
            .as_ref()
            .is_some_and(|holder| &holder.token == token && &holder.member_id == member_id)
    }

    fn end_floor(&mut self, token: &FloorToken, end: GroupFloorTokenEnd) {
        self.room.floor.holder = None;
        if let Some(fact) = self.floor_tokens.get_mut(token) {
            fact.end = Some(end);
        }
    }

    fn floor_revoked(&mut self, sequence: u64, revoked: &FloorRevoked) -> Fold {
        ensure(
            self.holds_floor(&revoked.token, &revoked.member_id),
            "revocation does not match the held token",
        )?;
        self.end_floor(
            &revoked.token,
            GroupFloorTokenEnd::Revoked {
                sequence,
                reason: revoked.reason,
            },
        );
        Ok(())
    }

    /// An accepted message or pass ends the grant. No revocation reason means "done".
    pub(super) fn spend_floor(
        &mut self,
        sequence: u64,
        token: &FloorToken,
        member_id: &GroupMemberId,
        call_id: &GroupCallId,
    ) -> Fold {
        ensure(
            self.holds_floor(token, member_id),
            "the call's floor token is no longer held",
        )?;
        self.end_floor(
            token,
            GroupFloorTokenEnd::Spent {
                sequence,
                call_id: call_id.clone(),
            },
        );
        Ok(())
    }

    fn bids_cleared(&mut self, sequence: u64, cleared: &BidsCleared) -> Fold {
        let next = checked(
            self.room.floor.bid_generation.checked_add(1),
            "bid generation",
        )?;
        ensure(
            cleared.bid_generation == next,
            "bids clear must name the next generation",
        )?;
        let floor = &mut self.room.floor;
        floor.bid_generation = next;
        floor.queued.clear();
        floor.passed.clear();
        floor.awaiting.clear();
        self.previous_round_passes.clear();
        self.bid_generation = GroupBidGenerationFact {
            sequence,
            generation: next,
            reason: Some(cleared.reason),
        };
        Ok(())
    }

    fn quiet_started(&mut self, sequence: u64, started: &QuietStarted) -> Fold {
        ensure(
            started.round_sequence == self.room.floor.round_sequence,
            "quiet does not name the current round",
        )?;
        ensure(self.room.floor.quiet.is_none(), "quiet is already running")?;
        self.room.floor.quiet = Some(QuietCountdown {
            started_at_sequence: sequence,
            duration_ms: started.duration_ms,
        });
        self.quiet_round = started.round_sequence;
        Ok(())
    }

    /// The cancelling message may already be in the log, so the running countdown's round
    /// and the current round both identify it.
    fn quiet_cancelled(&mut self, cancelled: &QuietCancelled) -> Fold {
        ensure(self.room.floor.quiet.is_some(), "quiet is not running")?;
        ensure(
            cancelled.round_sequence == self.quiet_round
                || cancelled.round_sequence == self.room.floor.round_sequence,
            "quiet cancel does not name the running round",
        )?;
        self.room.floor.quiet = None;
        Ok(())
    }

    /// What any new row's snapshot must satisfy: this phase, the current charter, and only
    /// input that already happened. After `CharterRevised` that refuses new work against the
    /// phase's older snapshot until a phase change gives it a new one. Calls that had already
    /// started keep their snapshot and can still end, see `accept`.
    pub(super) fn ensure_current_snapshot(
        &self,
        snapshot: &GroupPhaseSnapshot,
        sequence: u64,
    ) -> Fold {
        ensure(
            snapshot.phase == self.room.phase
                && snapshot.phase_generation == self.room.phase_generation,
            "snapshot does not name the current phase",
        )?;
        ensure(
            snapshot.charter_revision == self.room.charter_revision,
            "snapshot does not name the current charter",
        )?;
        ensure(
            snapshot.input_event_watermark < sequence,
            "snapshot watermark is not an earlier event",
        )
    }

    /// The input established by the current `PhaseChanged`, if there has been one.
    pub(super) fn phase_input(&self) -> Option<&GroupPhaseSnapshot> {
        self.phases.last().map(|fact| &fact.snapshot)
    }

    fn accepted_view<'a, T>(
        &'a self,
        call_id: &GroupCallId,
        pick: fn(&AcceptedSubmission) -> Option<&T>,
    ) -> Option<GroupAccepted<'a, T>> {
        let call = self.calls.get(call_id)?;
        let settlement = call.settlement.as_ref()?;
        let content = pick(settlement.settled.submission.as_ref()?)?;
        Some(GroupAccepted::new(
            settlement.sequence,
            &call.start.call_id,
            &call.start.member_id,
            content,
        ))
    }

    /// Whether the settlement at `sequence` accepted a public meeting item, the only kind a
    /// bubble summary may stand for.
    pub(super) fn summary_source(&self, sequence: u64) -> bool {
        self.accepted
            .get(&sequence)
            .and_then(|call_id| self.calls.get(call_id))
            .is_some_and(|call| {
                !call.start.purpose.is_side_work()
                    && call
                        .settlement
                        .as_ref()
                        .and_then(|settlement| settlement.settled.submission.as_ref())
                        .is_some_and(is_meeting_item)
            })
    }

    /// Whether an accepted summary already stands for the item at `source_sequence`.
    pub(super) fn summarized(&self, source_sequence: u64) -> bool {
        self.accepted_all(as_message_summary)
            .any(|summary| summary.content.source_sequence == source_sequence)
            || self.calls.values().any(|call| {
                let GroupCallPurpose::RecorderAnswer { question_sequence } = &call.start.purpose else {
                    return false;
                };
                matches!(self.legacy_recorder_questions.get(question_sequence).and_then(|asked| asked.task.as_ref()),
                    Some(kcoder_types::group_chat::RecorderTask::DisplaySummary { source_sequence: source })
                        if *source == source_sequence)
                    && call.settlement.as_ref().and_then(|settlement| settlement.settled.submission.as_ref())
                        .is_some_and(|submission| matches!(submission, AcceptedSubmission::RecorderAnswered(_)))
            })
    }

    pub(super) fn accepted_all<'a, T: 'a>(
        &'a self,
        pick: fn(&AcceptedSubmission) -> Option<&T>,
    ) -> impl Iterator<Item = GroupAccepted<'a, T>> {
        self.accepted
            .values()
            .filter_map(move |call_id| self.accepted_view(call_id, pick))
    }

    pub(super) fn proposal(
        &self,
        call_id: &GroupCallId,
    ) -> Option<GroupAccepted<'_, AcceptedProposal>> {
        self.accepted_view(call_id, as_proposal)
    }

    pub(super) fn member_message(&self, call_id: &GroupCallId) -> Option<GroupMemberMessage<'_>> {
        let accepted = self.accepted_view(call_id, as_member_message)?;
        let settled = &self.calls.get(call_id)?.settlement.as_ref()?.settled;
        let GroupCallPurpose::Speak { floor_token } = &settled.purpose else {
            return None;
        };
        Some(GroupMemberMessage {
            accepted,
            floor_token,
            evidence_checks: &settled.evidence_checks,
            question_skipped_at: self.skipped_questions.get(&accepted.sequence).copied(),
        })
    }

    pub(super) fn message_at(&self, sequence: u64) -> Option<GroupMessage<'_>> {
        match self.messages.get(&sequence)? {
            MessageEntry::User(message) => {
                Some(GroupMessage::User(GroupUserMessage { sequence, message }))
            }
            MessageEntry::Member(call_id) => self.member_message(call_id).map(GroupMessage::Member),
        }
    }
}

fn as_member_message(submission: &AcceptedSubmission) -> Option<&AcceptedMemberMessage> {
    match submission {
        AcceptedSubmission::MemberMessage(message) => Some(message),
        _ => None,
    }
}

pub(super) fn as_proposal(submission: &AcceptedSubmission) -> Option<&AcceptedProposal> {
    match submission {
        AcceptedSubmission::Proposal(proposal) => Some(proposal),
        _ => None,
    }
}

pub(super) fn as_review(submission: &AcceptedSubmission) -> Option<&AcceptedReview> {
    match submission {
        AcceptedSubmission::Review(review) => Some(review),
        _ => None,
    }
}

pub(super) fn as_decision_list(submission: &AcceptedSubmission) -> Option<&AcceptedDecisionList> {
    match submission {
        AcceptedSubmission::DecisionsProposed(list) => Some(list),
        _ => None,
    }
}

/// Accepted content the user reads as one bubble of the meeting. Floor requests, passes,
/// sealed ballots and side work are not bubbles.
pub(super) fn is_meeting_item(submission: &AcceptedSubmission) -> bool {
    matches!(
        submission,
        AcceptedSubmission::MemberMessage(_)
            | AcceptedSubmission::Proposal(_)
            | AcceptedSubmission::Review(_)
            | AcceptedSubmission::DecisionsProposed(_)
            | AcceptedSubmission::PlanSubmitted(_)
            | AcceptedSubmission::PlanAudited(_)
            | AcceptedSubmission::DecisionsArbitrated(_)
    )
}

pub(super) fn as_consult_answer(submission: &AcceptedSubmission) -> Option<&AcceptedConsultAnswer> {
    match submission {
        AcceptedSubmission::ConsultAnswered(answer) => Some(answer),
        _ => None,
    }
}

pub(super) fn as_message_summary(
    submission: &AcceptedSubmission,
) -> Option<&AcceptedMessageSummary> {
    match submission {
        AcceptedSubmission::MessageSummarized(summary) => Some(summary),
        _ => None,
    }
}

pub(super) fn as_minutes(submission: &AcceptedSubmission) -> Option<&AcceptedMinutes> {
    match submission {
        AcceptedSubmission::MinutesUpdated(minutes) => Some(minutes),
        _ => None,
    }
}

pub(super) fn as_summary(submission: &AcceptedSubmission) -> Option<&AcceptedSummary> {
    match submission {
        AcceptedSubmission::SummaryCreated(summary) => Some(summary),
        _ => None,
    }
}

/// A budget extension may only raise an existing limit; an unlimited item stays
/// unlimited and a limited one never becomes unlimited.
fn keeps_or_raises<T: PartialOrd>(current: Option<T>, next: Option<T>) -> bool {
    match (current, next) {
        (None, None) => true,
        (Some(current), Some(next)) => next >= current,
        _ => false,
    }
}
