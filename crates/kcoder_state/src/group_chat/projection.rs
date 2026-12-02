//! Deterministic projection of confirmed group events.
//!
//! [`GroupProjection`] folds envelopes into [`GroupRoomState`] and causal indexes. The fold is
//! pure: no clock, file, Provider or external action. It is derived state, never the
//! authority, and never authorization. The log stays the only source of truth, so there is
//! deliberately no `Deserialize` and no constructor taking a snapshot: the only way to hold a
//! projection is to fold rows from the first one. A stored or guessed state cannot become one.
//!
//! ```compile_fail
//! use kcoder_state::group_chat::GroupProjection;
//! let _ = serde_json::from_str::<GroupProjection>("{}");
//! ```
//!
//! # Atomicity and cost
//!
//! Every entry point folds into a private copy and publishes it only on success, so a failed
//! event leaves the whole previous projection in place whatever the handler had done. Content
//! is held behind `Arc`, so that copy is proportional to the number of facts plus the current
//! charter, decisions and plan text. [`GroupProjection::apply_all`] and the reader pay it once
//! per batch; [`GroupProjection::apply`] pays it per event.
//!
//! # Unsupported records
//!
//! An unknown kind or a future schema version is not an error. It freezes the projection at
//! the last understood event: `observed_through` keeps following the log, `applied_through`
//! and every material fact stop, and later known rows are counted, not folded, because they
//! may depend on what could not be read. Nothing thaws a frozen projection, and its payload,
//! like its kind, is never kept here; the log keeps the original bytes. A malformed known
//! record never gets this far (Types rejects it), and a well-formed event that is illegal at
//! its position is a [`GroupProjectionError`], not a downgrade.
//!
//! # What a lookup proves
//!
//! Every index describes the rows folded through `applied_through` and nothing later. A hit is
//! a fact of that prefix. A miss, an empty iterator, a call with no settlement or a round
//! with no end are not evidence that something did not happen. While frozen the rows after
//! the prefix are unread, so an unresolved call may have settled and a missing message may
//! exist. Even a complete projection stops at `observed_through`, before anything still
//! pending in the log. [`GroupProjection::proves_absence`] says whether a miss means anything
//! at all, and [`GroupProjection::reconcile_client_message`] answers
//! [`GroupClientMessageMatch::Indeterminate`] when it does not. Lost receipts are settled
//! against the log, never by a miss here.
//!
//! # Facts, not policy
//!
//! The fold checks identity, ordering and references. It does not implement the transition
//! graph, winner selection, tallying, retry limits or user authorization, and it never
//! writes a row on anyone's behalf: `MemberOffline` revokes no floor, `Paused` settles no
//! call, and an unresolved start stays unresolved. Where the plan left a choice open, it is
//! written down in section 6.3 of `docs/group-chat-plan.md`.
mod calls;
mod decisions;
mod facts;
mod plans;
mod reader;
mod room;
#[cfg(test)]
mod tests;
mod writer;

pub use facts::*;
pub use reader::{GroupProjectionReader, GroupProjectionRefresh, GroupProjectionRefreshError};
pub use writer::{GroupProjectionWriteError, GroupProjectionWriter};

use kcoder_types::group_chat::{
    AcceptedConsultAnswer, AcceptedDecisionList, AcceptedMessageSummary, AcceptedMinutes,
    AcceptedProposal, AcceptedReview, AcceptedSummary, ClientMessageId, ConsultAsked, DecisionId,
    FloorToken, GroupCallId, GroupEvent, GroupEventCompatibility, GroupEventEnvelope,
    GroupEventKind, GroupMemberId, GroupPhaseSnapshot, GroupRoomId, GroupRoomState, PauseReason,
    SealedBallotRef, UserMessage,
};
use room::{FoldProblem, RoomFacts};
use std::fmt;

/// Why an event could not be folded. It names the position and the broken rule, and holds no
/// event content or identifier.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum GroupProjectionError {
    #[error("group event sequence {found} does not follow, expected {expected}")]
    SequenceBreak { expected: u64, found: u64 },
    #[error("group event {} at sequence {sequence} is invalid here: {problem}", kind.as_str())]
    Causal {
        sequence: u64,
        kind: GroupEventKind,
        problem: &'static str,
    },
    #[error("group event {} at sequence {sequence} overflows {field}", kind.as_str())]
    Overflow {
        sequence: u64,
        kind: GroupEventKind,
        field: &'static str,
    },
    /// A settlement from before response accounting. The row stays readable in the log, but
    /// no count can be derived from it, so a room holding one has no complete projection.
    #[error("group call settlement at sequence {sequence} does not record its response effect")]
    MissingResponseEffect { sequence: u64 },
}

impl GroupProjectionError {
    fn at(sequence: u64, kind: GroupEventKind, problem: FoldProblem) -> Self {
        match problem {
            FoldProblem::Causal(problem) => Self::Causal {
                sequence,
                kind,
                problem,
            },
            FoldProblem::Overflow(field) => Self::Overflow {
                sequence,
                kind,
                field,
            },
            FoldProblem::MissingResponseEffect => Self::MissingResponseEffect { sequence },
        }
    }
}

/// What one row did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[must_use]
pub enum GroupProjectionStep {
    /// The event is part of the material state.
    Applied,
    /// The row was observed and the state did not move, because the projection is frozen.
    Frozen,
}

/// Set by the first unsupported record and never cleared.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GroupProjectionFreeze {
    pub first_sequence: u64,
    pub first_compatibility: GroupEventCompatibility,
    /// Unsupported records observed, including the first.
    pub unsupported_rows: u64,
    /// Known records after the first one, observed and not folded.
    pub unapplied_known_rows: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupProjectionCompleteness {
    Complete,
    /// Read-only: the material state stopped at the last understood event.
    Incomplete(GroupProjectionFreeze),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GroupProjectionWatermarks {
    /// The last confirmed row this projection has consumed, understood or not.
    pub observed_through: u64,
    /// The last row that is part of the material state.
    pub applied_through: u64,
}

/// See the module documentation. `Debug` shows positions only.
#[derive(Clone, PartialEq, Eq)]
pub struct GroupProjection {
    expected_room: GroupRoomId,
    observed_through: u64,
    freeze: Option<GroupProjectionFreeze>,
    facts: Option<RoomFacts>,
}

impl GroupProjection {
    /// An empty projection that will only accept this room's `RoomCreated` as its first row.
    pub fn new(expected_room: GroupRoomId) -> Self {
        Self {
            expected_room,
            observed_through: 0,
            freeze: None,
            facts: None,
        }
    }

    /// Folds one row. On error nothing changes.
    pub fn apply(
        &mut self,
        envelope: &GroupEventEnvelope,
    ) -> Result<GroupProjectionStep, GroupProjectionError> {
        let mut next = self.clone();
        let step = next.fold(envelope)?;
        *self = next;
        Ok(step)
    }

    /// Folds rows in order, all or nothing. Returns how many were consumed.
    pub fn apply_all<'a>(
        &mut self,
        envelopes: impl IntoIterator<Item = &'a GroupEventEnvelope>,
    ) -> Result<u64, GroupProjectionError> {
        let mut next = self.clone();
        for envelope in envelopes {
            let _ = next.fold(envelope)?;
        }
        // Sequences only advance, so the later watermark cannot be the smaller one.
        let consumed = next.observed_through - self.observed_through;
        *self = next;
        Ok(consumed)
    }

    /// Folds a complete history from its first row.
    pub fn replay<'a>(
        expected_room: GroupRoomId,
        envelopes: impl IntoIterator<Item = &'a GroupEventEnvelope>,
    ) -> Result<Self, GroupProjectionError> {
        let mut projection = Self::new(expected_room);
        projection.apply_all(envelopes)?;
        Ok(projection)
    }

    /// Advances `self` in place, so callers publish it only on success.
    fn fold(
        &mut self,
        envelope: &GroupEventEnvelope,
    ) -> Result<GroupProjectionStep, GroupProjectionError> {
        let sequence = envelope.sequence();
        let expected = self.observed_through.checked_add(1);
        if expected != Some(sequence) {
            return Err(GroupProjectionError::SequenceBreak {
                expected: expected.unwrap_or(u64::MAX),
                found: sequence,
            });
        }
        let Some(event) = envelope.known_event() else {
            self.record_unsupported(sequence, envelope.compatibility());
            self.observed_through = sequence;
            return Ok(GroupProjectionStep::Frozen);
        };
        if let Some(freeze) = &mut self.freeze {
            // One per contiguous sequence, so this count cannot pass `u64`.
            freeze.unapplied_known_rows += 1;
            self.observed_through = sequence;
            return Ok(GroupProjectionStep::Frozen);
        }
        let kind = event.kind();
        self.fold_known(sequence, event)
            .map_err(|problem| GroupProjectionError::at(sequence, kind, problem))?;
        self.observed_through = sequence;
        Ok(GroupProjectionStep::Applied)
    }

    fn record_unsupported(&mut self, sequence: u64, compatibility: GroupEventCompatibility) {
        match &mut self.freeze {
            // One per contiguous sequence, so this count cannot pass `u64`.
            Some(freeze) => freeze.unsupported_rows += 1,
            None => {
                self.freeze = Some(GroupProjectionFreeze {
                    first_sequence: sequence,
                    first_compatibility: compatibility,
                    unsupported_rows: 1,
                    unapplied_known_rows: 0,
                });
            }
        }
    }

    fn fold_known(&mut self, sequence: u64, event: &GroupEvent) -> Result<(), FoldProblem> {
        if let Some(facts) = &mut self.facts {
            return facts.fold(sequence, event);
        }
        let GroupEvent::RoomCreated(configuration) = event else {
            return Err(FoldProblem::Causal("the first event must be RoomCreated"));
        };
        if configuration.room_id != self.expected_room {
            return Err(FoldProblem::Causal(
                "the room id is not the one this projection expects",
            ));
        }
        self.facts = Some(RoomFacts::created(sequence, configuration));
        Ok(())
    }

    pub fn expected_room(&self) -> &GroupRoomId {
        &self.expected_room
    }

    /// The folded room, if `RoomCreated` was understood. While frozen this is the state at
    /// the last understood event: readable for display, and not a basis for acting.
    pub fn room(&self) -> Option<&GroupRoomState> {
        self.facts.as_ref().map(|facts| &facts.room)
    }

    pub fn completeness(&self) -> GroupProjectionCompleteness {
        self.freeze.map_or(
            GroupProjectionCompleteness::Complete,
            GroupProjectionCompleteness::Incomplete,
        )
    }

    pub fn is_read_only(&self) -> bool {
        self.freeze.is_some()
    }

    /// Whether a miss in any index says the fact is absent from the rows through
    /// `observed_through`. False before `RoomCreated` was folded and for good once frozen.
    /// See "What a lookup proves" in the module documentation for what it still leaves out.
    pub fn proves_absence(&self) -> bool {
        self.facts.is_some() && self.freeze.is_none()
    }

    pub fn observed_through(&self) -> u64 {
        self.observed_through
    }

    pub fn applied_through(&self) -> u64 {
        self.room().map_or(0, |room| room.last_sequence)
    }

    pub fn watermarks(&self) -> GroupProjectionWatermarks {
        GroupProjectionWatermarks {
            observed_through: self.observed_through,
            applied_through: self.applied_through(),
        }
    }

    /// Workspace identity as recorded by the owner at or before this confirmed row.
    pub fn workspace_baseline_at(
        &self,
        through: u64,
    ) -> Option<(&kcoder_types::group_chat::WorkspaceBaseline, bool)> {
        let baselines = &self.facts.as_ref()?.baselines;
        let (sequence, baseline) = baselines.range(..=through).next_back()?;
        Some((
            baseline,
            baselines
                .first_key_value()
                .is_some_and(|(first, _)| first != sequence),
        ))
    }

    pub fn charter(&self, revision: u32) -> Option<&GroupCharterFact> {
        self.facts.as_ref()?.charters.get(&revision)
    }

    pub fn phase_history(&self) -> &[GroupPhaseFact] {
        self.facts.as_ref().map_or(&[], |facts| &facts.phases)
    }

    /// The predecessor of the current phase when the user abandoned that step.
    pub fn abandoned_phase_generation(&self) -> Option<u64> {
        self.phase_history().last().and_then(|fact| {
            (fact.reason == kcoder_types::group_chat::PhaseChangeReason::UserAbandoned)
                .then(|| fact.snapshot.phase_generation.checked_sub(1))
                .flatten()
        })
    }

    /// The latest `PhaseChanged` snapshot, or `None` before the first one.
    pub fn phase_snapshot(&self) -> Option<&GroupPhaseSnapshot> {
        self.phase_history().last().map(|fact| &fact.snapshot)
    }

    /// What each folded `PhaseChanged` began with, in row order and aligned with
    /// [`Self::phase_history`]. It is derived from the rows alone, so a replay gives the same
    /// values. While frozen this stops at the understood prefix and is no basis for acting.
    pub fn phase_entries(&self) -> &[GroupPhaseEntry] {
        self.facts
            .as_ref()
            .map_or(&[], |facts| &facts.phase_entries)
    }

    /// The latest entry, or `None` before the first `PhaseChanged`. A terminal phase has no
    /// row of its own, so in one this is still the last phase that ran.
    pub fn phase_entry(&self) -> Option<&GroupPhaseEntry> {
        self.phase_entries().last()
    }

    pub fn closed_at(&self) -> Option<u64> {
        self.facts.as_ref()?.closed_at
    }

    /// The row that established the current bid generation, once `RoomCreated` was folded.
    pub fn bid_generation(&self) -> Option<&GroupBidGenerationFact> {
        self.facts.as_ref().map(|facts| &facts.bid_generation)
    }

    pub fn floor_token(&self, token: &FloorToken) -> Option<&GroupFloorTokenFact> {
        self.facts.as_ref()?.floor_tokens.get(token)
    }

    pub fn author_handoff_invalidates(&self, call: &GroupCallFact) -> bool {
        self.facts
            .as_ref()
            .is_some_and(|facts| facts.author_handoff_invalidates(call))
    }

    pub fn call(&self, call_id: &GroupCallId) -> Option<&GroupCallFact> {
        self.facts.as_ref()?.calls.get(call_id)
    }

    /// Every folded call, settled or not, in call-id order, the order of
    /// [`Self::unresolved_calls`]; `started_sequence` gives the log order. It reports what the
    /// prefix holds, so while frozen a call may have settled, or another started, in an unread
    /// row: complete evidence needs [`Self::proves_absence`].
    pub fn calls(&self) -> impl Iterator<Item = &GroupCallFact> {
        self.facts.iter().flat_map(|facts| facts.calls.values())
    }

    /// Starts with no settlement in the folded rows, in call-id order. This reports them;
    /// nothing here replays or cancels them. While frozen, one may have settled in a row
    /// that went unread, so an entry is not proof that the call is still unsettled.
    pub fn unresolved_calls(&self) -> impl Iterator<Item = &GroupCallFact> {
        self.facts
            .iter()
            .flat_map(|facts| facts.unresolved.iter().filter_map(|id| facts.calls.get(id)))
    }

    /// The user or member message recorded at this event.
    pub fn message_at(&self, sequence: u64) -> Option<GroupMessage<'_>> {
        self.facts.as_ref()?.message_at(sequence)
    }

    /// The latest outstanding request for user input in this discussion. A user
    /// message answers the open questions; skipped questions cannot reopen on replay.
    pub fn pending_user_question(&self) -> Option<GroupMemberMessage<'_>> {
        let room = self.room()?;
        if room.phase != kcoder_types::group_chat::GroupPhase::Discussing {
            return None;
        }
        let facts = self.facts.as_ref()?;
        let entered = self.phase_history().last()?.sequence;
        for (&sequence, _) in facts.messages.range(entered..).rev() {
            match facts.message_at(sequence)? {
                GroupMessage::User(_) => break,
                GroupMessage::Member(member)
                    if member.accepted.content.question_for_user
                        && member.question_skipped_at.is_none() =>
                {
                    return Some(member);
                }
                _ => {}
            }
        }
        None
    }

    /// Every message in sequence order.
    pub fn messages(&self) -> impl Iterator<Item = GroupMessage<'_>> {
        self.messages_after(0)
    }

    pub fn messages_after(&self, sequence: u64) -> impl Iterator<Item = GroupMessage<'_>> {
        use std::ops::Bound::{Excluded, Unbounded};
        self.facts.iter().flat_map(move |facts| {
            facts
                .messages
                .range((Excluded(sequence), Unbounded))
                .filter_map(|(sequence, _)| facts.message_at(*sequence))
        })
    }

    pub fn member_message(&self, call_id: &GroupCallId) -> Option<GroupMemberMessage<'_>> {
        self.facts.as_ref()?.member_message(call_id)
    }

    /// The original message for this client identity, if it was recorded.
    pub fn client_message(&self, id: &ClientMessageId) -> Option<GroupUserMessage<'_>> {
        let facts = self.facts.as_ref()?;
        let sequence = *facts.client_messages.get(id)?;
        match facts.message_at(sequence)? {
            GroupMessage::User(message) => Some(message),
            GroupMessage::Member(_) => None,
        }
    }

    /// Compares a resent message with the rows understood so far. Only the original row is
    /// the receipt: a repeat must not become a second event. A hit in the understood prefix
    /// holds even while frozen; a miss is `New` only when [`Self::proves_absence`] allows it.
    pub fn reconcile_client_message(&self, candidate: &UserMessage) -> GroupClientMessageMatch {
        match self.client_message(&candidate.client_message_id) {
            None if self.proves_absence() => GroupClientMessageMatch::New,
            None => GroupClientMessageMatch::Indeterminate,
            Some(original) if original.message == candidate => GroupClientMessageMatch::Original {
                sequence: original.sequence,
            },
            Some(original) => GroupClientMessageMatch::Conflict {
                sequence: original.sequence,
            },
        }
    }

    pub fn proposal(&self, call_id: &GroupCallId) -> Option<GroupAccepted<'_, AcceptedProposal>> {
        self.facts.as_ref()?.proposal(call_id)
    }

    pub fn proposals(&self) -> impl Iterator<Item = GroupAccepted<'_, AcceptedProposal>> {
        self.facts
            .iter()
            .flat_map(|facts| facts.accepted_all(room::as_proposal))
    }

    pub fn reviews(&self) -> impl Iterator<Item = GroupAccepted<'_, AcceptedReview>> {
        self.facts
            .iter()
            .flat_map(|facts| facts.accepted_all(room::as_review))
    }

    pub fn decision_lists(&self) -> impl Iterator<Item = GroupAccepted<'_, AcceptedDecisionList>> {
        self.facts
            .iter()
            .flat_map(|facts| facts.accepted_all(room::as_decision_list))
    }

    /// The user's consultations, in order. Never meeting context.
    pub fn consult_questions(&self) -> impl Iterator<Item = (u64, &ConsultAsked)> {
        self.facts.iter().flat_map(|facts| {
            facts
                .consult_questions
                .iter()
                .map(|(at, asked)| (*at, asked))
        })
    }

    pub fn consult_question(&self, sequence: u64) -> Option<&ConsultAsked> {
        self.facts.as_ref()?.consult_questions.get(&sequence)
    }

    pub fn latest_chat_redirect_through(&self, through: u64) -> Option<u64> {
        self.facts
            .as_ref()?
            .chat_redirects
            .range(..=through)
            .next_back()
            .copied()
    }

    /// The current terminal cycle's user request accepted for revision by the chair.
    pub fn pending_meeting_revision(&self) -> Option<&ConsultAsked> {
        self.facts.as_ref()?.pending_meeting_revision()
    }

    /// The consultation already recorded under this client request, if any.
    pub fn consult_request(&self, id: &ClientMessageId) -> Option<(u64, &ConsultAsked)> {
        let facts = self.facts.as_ref()?;
        let sequence = *facts.consult_requests.get(id)?;
        facts
            .consult_questions
            .get(&sequence)
            .map(|asked| (sequence, asked))
    }

    /// Accepted consultation answers; the call's purpose names the question it answers.
    pub fn consult_answers(
        &self,
    ) -> impl Iterator<Item = GroupAccepted<'_, AcceptedConsultAnswer>> {
        self.facts
            .iter()
            .flat_map(|facts| facts.accepted_all(room::as_consult_answer))
    }

    /// Accepted public meeting items in settlement order: what bubbles stand for.
    pub fn meeting_items(&self) -> impl Iterator<Item = (u64, &GroupCallFact)> {
        self.facts.iter().flat_map(|facts| {
            facts.accepted.iter().filter_map(|(at, call_id)| {
                facts
                    .summary_source(*at)
                    .then(|| facts.calls.get(call_id))
                    .flatten()
                    .map(|call| (*at, call))
            })
        })
    }

    /// The recorder's accepted item summaries, in settlement order.
    pub fn message_summaries(
        &self,
    ) -> impl Iterator<Item = GroupAccepted<'_, AcceptedMessageSummary>> {
        self.facts
            .iter()
            .flat_map(|facts| facts.accepted_all(room::as_message_summary))
    }

    /// The newest accepted minutes, if any.
    pub fn latest_minutes(&self) -> Option<GroupAccepted<'_, AcceptedMinutes>> {
        self.facts.as_ref()?.accepted_all(room::as_minutes).last()
    }

    /// The newest `Resumed` row and the pause it ended.
    pub fn last_resumed(&self) -> Option<(u64, PauseReason)> {
        self.facts.as_ref()?.last_resumed
    }

    pub fn summaries(&self) -> impl Iterator<Item = GroupAccepted<'_, AcceptedSummary>> {
        self.facts
            .iter()
            .flat_map(|facts| facts.accepted_all(room::as_summary))
    }

    /// A decision's history, including one that was removed.
    pub fn decision(&self, decision_id: &DecisionId) -> Option<&GroupDecisionFact> {
        self.facts.as_ref()?.decisions.get(decision_id)
    }

    pub fn decision_confirmations(&self) -> &[GroupDecisionConfirmation] {
        self.facts
            .as_ref()
            .map_or(&[], |facts| &facts.confirmations)
    }

    /// A member accepted in this discussion waits until the next round begins.
    pub fn member_waits_for_discussion_round(&self, member: &GroupMemberId) -> bool {
        self.facts
            .as_ref()
            .is_some_and(|facts| facts.deferred_floor_members.contains(member))
    }

    /// A prior explicit pass can defer the member's bid for this round. The current
    /// round's `floor.passed` still contains only explicit answers to that round.
    pub fn member_passed_previous_round(&self, member: &GroupMemberId) -> bool {
        self.facts
            .as_ref()
            .is_some_and(|facts| facts.previous_round_passes.contains(member))
    }

    pub fn member_restored_at(&self, member: &GroupMemberId) -> Option<u64> {
        self.facts.as_ref()?.member_restored_at.get(member).copied()
    }

    pub fn voting_round(&self, ballot_revision: u32) -> Option<&GroupVotingRound> {
        self.facts.as_ref()?.voting_rounds.get(&ballot_revision)
    }

    /// Every folded round, open or ended, in ascending `ballot_revision` order. Revisions only
    /// increase and may jump anywhere up to `u32::MAX`, so this is the way to find rounds, not
    /// counting through numbers. While frozen a round may have ended, or another opened, in an
    /// unread row: complete evidence needs [`Self::proves_absence`].
    pub fn voting_rounds(&self) -> impl Iterator<Item = &GroupVotingRound> {
        self.facts
            .iter()
            .flat_map(|facts| facts.voting_rounds.values())
    }

    pub fn open_voting(&self) -> Option<&GroupVotingRound> {
        let facts = self.facts.as_ref()?;
        facts.voting_rounds.get(&facts.open_voting?)
    }

    pub fn ballot_receipt(&self, reference: &SealedBallotRef) -> Option<&GroupBallotReceiptFact> {
        self.facts.as_ref()?.receipts.get(reference)
    }

    /// A plan version, current or not, with the audits it collected.
    pub fn plan_version(&self, version: u32) -> Option<&GroupPlanFact> {
        self.facts.as_ref()?.plans.get(&version)
    }

    pub fn plan_versions(&self) -> impl Iterator<Item = &GroupPlanFact> {
        self.facts.iter().flat_map(|facts| facts.plans.values())
    }

    pub fn plan_conversion(&self, client_request_id: &str) -> Option<&GroupPlanConversion> {
        self.facts.as_ref()?.conversions.get(client_request_id)
    }

    /// Whether a plan was already handed to this task thread.
    pub fn plan_task_recorded(&self, task_thread_id: &str) -> bool {
        self.facts
            .as_ref()
            .is_some_and(|facts| facts.converted_tasks.contains(task_thread_id))
    }
}

impl fmt::Debug for GroupProjection {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("GroupProjection")
            .field("watermarks", &self.watermarks())
            .field("completeness", &self.completeness())
            .finish_non_exhaustive()
    }
}
