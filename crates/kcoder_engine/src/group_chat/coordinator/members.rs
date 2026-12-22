//! Admit a worker only after its exact start is durable.
use super::{GroupCommandError, GroupCoordinator, commands};
use crate::QueryEngine;
use crate::group_chat::{
    context::{GroupContextError, project_call_input},
    member_call::{
        AdmittedGroupCall, GroupMemberError, GroupMemberResult, MemberCompletion, MemberWorker,
    },
};
use kcoder_state::group_chat::{GroupAppendOutcome, GroupBallotCoordinator, GroupSessionLease};
use kcoder_types::group_chat::{
    CallStarted, GroupCallCancelReason, GroupCallOutcome, GroupCallPurpose, GroupEvent, GroupPhase,
    GroupResponseEffect,
};
use std::sync::Arc;

#[derive(Debug, thiserror::Error)]
pub enum GroupMemberAdmissionError {
    #[error(transparent)]
    Command(#[from] GroupCommandError),
    #[error(transparent)]
    Context(#[from] GroupContextError),
    #[error(transparent)]
    Worker(#[from] GroupMemberError),
}

#[must_use]
pub enum GroupMemberAdmission {
    Ready(Box<AdmittedGroupCall>),
    /// Preserve the exact identity for reconciliation. This outcome grants no worker.
    Append(GroupAppendOutcome),
}

#[derive(Debug)]
#[must_use]
pub enum GroupMemberSettlement {
    Append(GroupAppendOutcome),
    Ballots(super::GroupSealOutcome),
}

pub(super) struct GroupAdmissionBudget {
    pub context_bytes: usize,
    pub output_tokens: Option<u64>,
}

impl GroupCoordinator {
    pub fn admit_member(
        &mut self,
        parent: &QueryEngine,
        expected_sequence: u64,
        at_ms: u64,
        start: CallStarted,
        context_bytes: usize,
    ) -> Result<GroupMemberAdmission, GroupMemberAdmissionError> {
        self.admit_member_owned(
            parent,
            expected_sequence,
            at_ms,
            start,
            GroupAdmissionBudget {
                context_bytes,
                output_tokens: None,
            },
            None,
        )
    }

    pub(super) fn admit_member_owned(
        &mut self,
        parent: &QueryEngine,
        expected_sequence: u64,
        at_ms: u64,
        start: CallStarted,
        budget: GroupAdmissionBudget,
        lease: Option<&Arc<GroupSessionLease>>,
    ) -> Result<GroupMemberAdmission, GroupMemberAdmissionError> {
        commands::check_current(&self.refresh()?, expected_sequence)?;
        let room = if matches!(start.purpose, GroupCallPurpose::ConsultAnswer { .. }) {
            self.projection()
                .room()
                .ok_or(GroupCommandError::InvalidState("group room is missing"))?
        } else {
            commands::open_room(self.projection())?
        };
        if room.paused.is_some()
            && !super::super::consult::allowed_during_pause(self.projection(), &start.purpose)
        {
            return Err(GroupCommandError::InvalidState("the room is paused").into());
        }
        let provider_calls = self
            .projection()
            .unresolved_calls()
            .filter(|call| call.start.model_selection.provider == start.model_selection.provider)
            .count();
        if provider_calls >= room.policy.max_workers_per_provider as usize
            && crate::group_chat::consult::phase_reply_for_call(self.projection(), &start).is_none()
        {
            return Err(GroupCommandError::InvalidState(
                "the room's provider worker limit is reached",
            )
            .into());
        }
        if let GroupCallPurpose::Speak { floor_token } = &start.purpose
            && !crate::group_chat::floor::validate_speech_floor(self.projection(), floor_token)
                .map_err(GroupCommandError::from)?
        {
            return Err(
                GroupCommandError::InvalidState("the speaking grant is no longer live").into(),
            );
        }
        self.check_member_slot(&start)?;
        let watermark = start.snapshot.input_event_watermark;
        if watermark < expected_sequence
            && self
                .member_input
                .as_ref()
                .is_none_or(|input| input.applied_through() != watermark)
        {
            self.member_input = Some(
                self.writer
                    .confirmed_prefix(watermark)
                    .map_err(GroupCommandError::from)?,
            );
        }
        let input = if watermark == expected_sequence {
            self.projection()
        } else {
            self.member_input
                .as_ref()
                .filter(|input| input.applied_through() == watermark)
                .ok_or(GroupContextError::InputMismatch)?
        };
        // Text work builds its own input; it is never a member's projected context.
        let messages = if start.purpose.is_side_work() {
            Some(Vec::new())
        } else {
            match project_call_input(
                self.projection(),
                input,
                &start,
                expected_sequence,
                budget.context_bytes.min(512 * 1024),
            ) {
                Ok(messages) => Some(messages),
                Err(GroupContextError::InputTooLarge) => None,
                Err(error) => return Err(error.into()),
            }
        };
        let (mut worker, native) = MemberWorker::prepare(
            parent,
            self.writer.session_directory(),
            self.projection(),
            input,
            &start,
            messages,
            lease,
        )?;
        if budget
            .output_tokens
            .is_some_and(|available| u64::from(worker.output_reservation()) > available)
        {
            return Err(GroupMemberError::BudgetReached.into());
        }
        let outcome = self
            .writer
            .append(
                expected_sequence,
                at_ms,
                GroupEvent::CallStarted(start.clone()),
            )
            .map_err(GroupCommandError::from)?;
        Ok(match outcome {
            GroupAppendOutcome::Committed(receipt) => {
                if let Some(native) = native {
                    worker.bind_native(native.committed(start.clone(), receipt.clone()));
                }
                GroupMemberAdmission::Ready(Box::new(AdmittedGroupCall::new(
                    Arc::clone(&self.member_owner),
                    receipt,
                    start,
                    worker,
                )))
            }
            other => GroupMemberAdmission::Append(other),
        })
    }

    fn check_member_slot(&self, start: &CallStarted) -> Result<(), GroupCommandError> {
        if matches!(start.purpose, GroupCallPurpose::RecorderAnswer { .. }) {
            return Err(GroupCommandError::InvalidState(
                "historical recorder calls cannot be replayed",
            ));
        }
        let projection = self.projection();
        if projection.call(&start.call_id).is_some()
            || projection.unresolved_calls().any(|call| {
                call.start.member_id == start.member_id
                    && call.start.purpose.is_consultation() == start.purpose.is_consultation()
            })
        {
            return Err(GroupCommandError::InvalidState(
                "a worker already owns this call or member",
            ));
        }
        if let GroupCallPurpose::ConsultAnswer { question_sequence } = &start.purpose {
            // One attempt per answerer and question: a failed answer is reported, and the
            // user asks again.
            if start.retry_of.is_some()
                || projection.calls().any(|call| {
                    call.start.member_id == start.member_id
                        && matches!(&call.start.purpose,
                            GroupCallPurpose::ConsultAnswer { question_sequence: other }
                                if other == question_sequence)
                })
            {
                return Err(GroupCommandError::InvalidState(
                    "the consultation already has this member's answer attempt",
                ));
            }
            return Ok(());
        }
        if matches!(
            start.purpose,
            GroupCallPurpose::MessageSummary { .. } | GroupCallPurpose::Minutes {}
        ) {
            // The record driver bounds attempts per item; each attempt is a fresh call.
            if start.retry_of.is_some() {
                return Err(GroupCommandError::InvalidState(
                    "record work is restarted, never retried in place",
                ));
            }
            return Ok(());
        }
        if matches!(start.purpose, GroupCallPurpose::Summary {}) {
            if start.retry_of.is_some()
                || projection
                    .unresolved_calls()
                    .any(|call| matches!(call.start.purpose, GroupCallPurpose::Summary {}))
            {
                return Err(GroupCommandError::InvalidState(
                    "the room already has an active summary",
                ));
            }
            return Ok(());
        }
        let previous = projection
            .calls()
            .filter(|call| {
                call.start.member_id == start.member_id
                    && call.start.purpose == start.purpose
                    && call.start.snapshot.phase_generation == start.snapshot.phase_generation
                    && call.start.snapshot.charter_revision == start.snapshot.charter_revision
            })
            .max_by_key(|call| call.started_sequence);
        // The host arbitrates afresh once every earlier attempt has settled, after the room
        // resumed from the pause those attempts caused or after a submission that left
        // decisions open. The driver bounds attempts per resume; nothing is replayed.
        if let (GroupCallPurpose::Arbitrate {}, Some(previous), None) =
            (&start.purpose, previous, &start.retry_of)
        {
            let resumed_since = projection
                .last_resumed()
                .is_some_and(|(sequence, _)| sequence > previous.started_sequence);
            let submitted = previous
                .settlement
                .as_ref()
                .is_some_and(|end| end.settled.outcome == GroupCallOutcome::Submitted);
            if previous.is_settled() && (resumed_since || submitted) {
                return Ok(());
            }
        }
        if let (Some(previous), Some(retry)) = (previous, &start.retry_of)
            && &previous.start.call_id == retry
            && (crate::group_chat::machine::audit_timeout_retry(projection, previous)
                || crate::group_chat::machine::resumed_missed_call(projection, previous))
        {
            return Ok(());
        }
        match (previous, &start.retry_of) {
            (None, None) => Ok(()),
            (Some(previous), Some(retry))
                if &previous.start.call_id == retry
                    && previous.settlement.as_ref().is_some_and(|end| {
                        end.settled.response_effect == Some(GroupResponseEffect::NotCounted)
                            && !matches!(
                                end.settled.provider_failure,
                                Some(
                                    kcoder_types::ProviderFailureCategory::AuthenticationError
                                        | kcoder_types::ProviderFailureCategory::Forbidden
                                )
                            )
                            && end.settled.outcome != GroupCallOutcome::Submitted
                    }) =>
            {
                Ok(())
            }
            _ => Err(GroupCommandError::InvalidState(
                "the member slot already has an attempt",
            )),
        }
    }

    /// Accept only a result from this live coordinator. Retain it while reconciling
    /// an uncertain append so generated decision and private ballot IDs stay stable.
    pub fn settle_member(
        &mut self,
        expected_sequence: u64,
        at_ms: u64,
        result: &GroupMemberResult,
        ballot_store: Option<&mut GroupBallotCoordinator>,
        cancel_reason: Option<GroupCallCancelReason>,
    ) -> Result<GroupMemberSettlement, GroupCommandError> {
        self.settle_member_with_retry(
            expected_sequence,
            at_ms,
            result,
            ballot_store,
            cancel_reason,
            false,
        )
    }

    pub(super) fn settle_member_with_retry(
        &mut self,
        expected_sequence: u64,
        at_ms: u64,
        result: &GroupMemberResult,
        ballot_store: Option<&mut GroupBallotCoordinator>,
        cancel_reason: Option<GroupCallCancelReason>,
        retry: bool,
    ) -> Result<GroupMemberSettlement, GroupCommandError> {
        commands::check_current(&self.refresh()?, expected_sequence)?;
        if !result.belongs_to(&self.member_owner, self.projection()) {
            return Err(GroupCommandError::InvalidState(
                "member result has no live owned start",
            ));
        }
        let reason = cancel_reason.or_else(|| {
            let room = self.projection().room()?;
            if room.paused.is_some()
                && !super::super::consult::allowed_during_pause(
                    self.projection(),
                    &result.start().purpose,
                )
            {
                Some(GroupCallCancelReason::RoomPaused)
            } else if matches!(room.phase, GroupPhase::Closed | GroupPhase::Finalized)
                && !matches!(
                    result.start().purpose,
                    GroupCallPurpose::ConsultAnswer { .. }
                )
            {
                Some(GroupCallCancelReason::RoomClosed)
            } else if !result.start().purpose.is_record_work()
                && (room.phase_generation != result.start().snapshot.phase_generation
                    || room.charter_revision != result.start().snapshot.charter_revision)
            {
                Some(GroupCallCancelReason::StepAdvanced)
            } else {
                None
            }
        });
        match result.completion(reason, retry)? {
            MemberCompletion::Public(settlement) => Ok(GroupMemberSettlement::Append(
                self.settle(expected_sequence, at_ms, *settlement)?,
            )),
            MemberCompletion::Ballots(submission) => {
                let store = ballot_store.ok_or(GroupCommandError::InvalidState(
                    "the private ballot store is required",
                ))?;
                Ok(GroupMemberSettlement::Ballots(self.seal_ballots(
                    store,
                    expected_sequence,
                    at_ms,
                    submission,
                )?))
            }
        }
    }
}
