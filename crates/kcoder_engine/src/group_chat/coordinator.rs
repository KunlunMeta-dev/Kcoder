//! Drives one room's durable commands and phase decisions. The host owns
//! the session lease, clock and call workers. Each step writes at most one
//! event so recovery can continue from a confirmed prefix.
mod ballots;
mod commands;
mod discussion;
mod driver;
mod host;
mod members;
mod observation;
mod recovery;
mod runtime;
mod worker;

use super::machine::{
    GroupProgression, GroupProgressionDecision, GroupProgressionTrigger, evaluate_progression,
};
pub use ballots::{GroupBallotSubmission, GroupRevealOutcome, GroupSealOutcome};
pub use commands::{GroupCommandError, GroupRoomCommand};
pub use discussion::GroupDiscussionStep;
pub use driver::{GroupDriverError, GroupDriverStep, GroupRoomDriver};
pub use host::{GroupHostError, GroupRoomHost};
use kcoder_state::group_chat::{
    GroupAppendOutcome, GroupAppendReceipt, GroupClientMessageMatch, GroupEventIdentity,
    GroupLogError, GroupProjection, GroupProjectionRefresh, GroupProjectionWriter,
    GroupReconciliation,
};
use kcoder_types::group_chat::{
    AcceptedSubmission, CallSettled, ConsultAsked, FloorRevoked, GroupCallId, GroupCallPurpose,
    GroupEvent, GroupPhase, GroupPhaseSnapshot, MemberStatus, Paused, PhaseChanged, PlanVoided,
    Resumed, UserMessage, VotingOpened,
};
pub use members::{GroupMemberAdmission, GroupMemberAdmissionError, GroupMemberSettlement};
pub use recovery::{GroupRecovery, GroupRecoveryStep};
pub use runtime::{
    GroupRoomControl, GroupRoomRuntime, GroupRuntimeAction, GroupRuntimeClient, GroupRuntimeError,
    GroupRuntimeReply,
};

pub struct GroupCoordinator {
    writer: GroupProjectionWriter,
    member_owner: std::sync::Arc<()>,
    member_input: Option<GroupProjection>,
}

/// A single phase evaluation and the append it attempted, if any. A drain or
/// user gate stays in the proposal. A prerequisite append requires a fresh
/// evaluation at its confirmed revision.
#[derive(Debug)]
pub struct GroupProgressionStep {
    pub proposal: GroupProgression,
    pub append: Option<GroupAppendOutcome>,
}

#[derive(Debug)]
#[must_use]
pub enum GroupSendOutcome {
    Original(GroupAppendReceipt),
    Append(GroupAppendOutcome),
}

#[derive(Debug, PartialEq, Eq)]
pub enum GroupPauseWork {
    CancelCalls(Vec<GroupCallId>),
    RevokeFloor(FloorRevoked),
    Drained,
}

impl GroupCoordinator {
    pub fn new(writer: GroupProjectionWriter) -> Self {
        Self {
            writer,
            member_owner: std::sync::Arc::new(()),
            member_input: None,
        }
    }

    pub fn projection(&self) -> &GroupProjection {
        self.writer.projection()
    }

    pub fn refresh(&mut self) -> Result<GroupProjectionRefresh, GroupCommandError> {
        Ok(self.writer.refresh()?)
    }

    pub fn reconcile(
        &mut self,
        identity: &GroupEventIdentity,
    ) -> Result<GroupReconciliation, GroupLogError> {
        self.writer.reconcile(identity)
    }

    /// Client message id deduplication precedes the revision check: a lost
    /// reply still resolves to the original bytes after another event commits.
    pub fn send(
        &mut self,
        expected_sequence: u64,
        at_ms: u64,
        message: UserMessage,
    ) -> Result<GroupSendOutcome, GroupCommandError> {
        let report = self.refresh()?;
        match self.projection().reconcile_client_message(&message) {
            GroupClientMessageMatch::Original { sequence } => {
                let receipt = self
                    .writer
                    .receipt(sequence)?
                    .ok_or(GroupCommandError::MissingReceipt(sequence))?;
                return Ok(GroupSendOutcome::Original(receipt));
            }
            GroupClientMessageMatch::Conflict { sequence } => {
                return Err(GroupCommandError::MessageConflict(sequence));
            }
            GroupClientMessageMatch::Indeterminate => {
                return Err(GroupCommandError::Indeterminate);
            }
            GroupClientMessageMatch::New => {}
        }
        // A room keeps producing events while the user types. An ordinary message
        // appends at the current tail; only a future cursor is invalid.
        let tail = report.log.last_sequence;
        if expected_sequence > tail {
            return Err(GroupCommandError::InvalidState(
                "the message names a future sequence",
            ));
        }
        commands::check_current(&report, tail)?;
        commands::open_room(self.projection())?;
        Ok(GroupSendOutcome::Append(self.writer.append(
            tail,
            at_ms,
            GroupEvent::UserMessage(message),
        )?))
    }

    /// Records a consultation. Like `send`, a retried request resolves to its original row
    /// first, so a lost reply cannot record it, or bill its answers, twice.
    pub fn ask(
        &mut self,
        expected_sequence: u64,
        at_ms: u64,
        asked: ConsultAsked,
    ) -> Result<GroupSendOutcome, GroupCommandError> {
        let report = self.refresh()?;
        if let Some((sequence, original)) =
            self.projection().consult_request(&asked.client_request_id)
        {
            if original != &asked {
                return Err(GroupCommandError::MessageConflict(sequence));
            }
            let receipt = self
                .writer
                .receipt(sequence)?
                .ok_or(GroupCommandError::MissingReceipt(sequence))?;
            return Ok(GroupSendOutcome::Original(receipt));
        }
        if let Some(source) = asked.source_sequence
            && (source > expected_sequence
                || !self
                    .projection()
                    .meeting_items()
                    .any(|(seq, _)| seq == source))
        {
            return Err(GroupCommandError::InvalidState(
                "unknown consultation source",
            ));
        }
        // A question reads nothing the client could have seen out of date, and the request id
        // already makes it idempotent, so it joins the log at its current tail. Only a client
        // claiming rows the log does not have is refused.
        let tail = report.log.last_sequence;
        if expected_sequence > tail {
            return Err(GroupCommandError::InvalidState(
                "the question names a sequence the room has not reached",
            ));
        }
        commands::check_current(&report, tail)?;
        let room = self
            .projection()
            .room()
            .ok_or(GroupCommandError::InvalidState("group room is missing"))?;
        if (room.paused.is_some()
            && (asked.meeting_follow_up
                || room.paused == Some(kcoder_types::group_chat::PauseReason::BudgetReached)))
            || (room.phase == GroupPhase::Configuring && !asked.meeting_follow_up)
        {
            return Err(GroupCommandError::InvalidState(
                "consultations are answered only while the room runs",
            ));
        }
        if !asked.valid_attachment_paths(&room.room_id)
            || (asked.routes_through_chair()
                && !room.members.iter().any(|m| {
                    m.profile.member_id == room.author
                        && matches!(m.status, MemberStatus::Online {})
                }))
        {
            return Err(GroupCommandError::InvalidState(
                "follow-up is unavailable for this room",
            ));
        }
        asked
            .validate_shape()
            .map_err(GroupCommandError::InvalidState)?;
        if !asked.targets.iter().all(|target| {
            room.members.iter().any(|member| {
                &member.profile.member_id == target
                    && matches!(member.status, MemberStatus::Online {})
            })
        }) {
            return Err(GroupCommandError::InvalidState(
                "a consultation target is not an online member",
            ));
        }
        Ok(GroupSendOutcome::Append(self.writer.append(
            tail,
            at_ms,
            GroupEvent::ConsultAsked(asked),
        )?))
    }

    pub fn command(
        &mut self,
        expected_sequence: u64,
        at_ms: u64,
        command: GroupRoomCommand,
    ) -> Result<GroupAppendOutcome, GroupCommandError> {
        commands::check_current(&self.refresh()?, expected_sequence)?;
        let event = commands::plan(self.projection(), command)?;
        Ok(self.writer.append(expected_sequence, at_ms, event)?)
    }

    /// Work derived from an already durable pause, so a restart cannot resume
    /// dispatch while cancellation and floor release remain outstanding.
    pub fn pause_work(&mut self) -> Result<GroupPauseWork, GroupCommandError> {
        let report = self.refresh()?;
        commands::check_current(&report, report.log.last_sequence)?;
        commands::pause_work(self.projection())
    }

    /// Records a worker's terminal result. Pauses and interrupts fence content
    /// but still allow the owned worker to settle with its actual usage.
    pub fn settle(
        &mut self,
        expected_sequence: u64,
        at_ms: u64,
        settlement: CallSettled,
    ) -> Result<GroupAppendOutcome, GroupCommandError> {
        if matches!(
            settlement.submission,
            Some(AcceptedSubmission::BallotsSealed(_))
        ) {
            return Err(GroupCommandError::InvalidState(
                "ballots require private sealing",
            ));
        }
        commands::check_current(&self.refresh()?, expected_sequence)?;
        if settlement.submission.is_some() {
            let room = if matches!(settlement.purpose, GroupCallPurpose::ConsultAnswer { .. }) {
                self.projection()
                    .room()
                    .ok_or(GroupCommandError::InvalidState("group room is missing"))?
            } else {
                commands::open_room(self.projection())?
            };
            if room.paused.is_some()
                && !super::consult::allowed_during_pause(self.projection(), &settlement.purpose)
            {
                return Err(GroupCommandError::InvalidState(
                    "a paused room cannot accept a submission",
                ));
            }
            if let GroupCallPurpose::Speak { floor_token } = &settlement.purpose
                && !super::floor::validate_speech_floor(self.projection(), floor_token)?
            {
                return Err(GroupCommandError::InvalidState(
                    "the speaking grant is no longer live",
                ));
            }
        }
        Ok(self.writer.append(
            expected_sequence,
            at_ms,
            GroupEvent::CallSettled(settlement),
        )?)
    }

    /// Applies one durable action produced by the phase policy. The caller
    /// handles drain and reveal against its owned workers and ballot store.
    pub fn advance(
        &mut self,
        expected_sequence: u64,
        at_ms: u64,
        trigger: GroupProgressionTrigger,
    ) -> Result<GroupProgressionStep, GroupCommandError> {
        commands::check_current(&self.refresh()?, expected_sequence)?;
        let proposal = evaluate_progression(self.projection(), trigger)?;
        let event = progression_event(&proposal);
        let append = event
            .map(|event| self.writer.append(expected_sequence, at_ms, event))
            .transpose()?;
        Ok(GroupProgressionStep { proposal, append })
    }
}

fn progression_event(proposal: &GroupProgression) -> Option<GroupEvent> {
    use GroupProgressionDecision as Decision;
    match &proposal.decision {
        Decision::EnterPhase(_)
        | Decision::NeedVotingOpened { .. }
        | Decision::NeedBallotReveal(_)
            if proposal.resume_first.is_some() =>
        {
            proposal
                .resume_first
                .map(|reason| GroupEvent::Resumed(Resumed { reason }))
        }
        Decision::EnterPhase(edge) => {
            if let Some(void) = &edge.plan_void {
                return Some(GroupEvent::PlanVoided(PlanVoided {
                    version: void.version,
                    reason: void.reason,
                }));
            }
            Some(GroupEvent::PhaseChanged(PhaseChanged {
                from: edge.from,
                snapshot: GroupPhaseSnapshot {
                    phase: edge.to,
                    charter_revision: edge.charter_revision,
                    phase_generation: edge.next_generation,
                    input_event_watermark: proposal.binding.based_on_sequence,
                },
                reason: edge.reason,
            }))
        }
        Decision::Pause(reason) => Some(GroupEvent::Paused(Paused { reason: *reason })),
        Decision::NeedVotingOpened {
            roster,
            decisions,
            ballot_revision,
        } => proposal.binding.snapshot.map(|snapshot| {
            GroupEvent::VotingOpened(VotingOpened {
                ballot_revision: *ballot_revision,
                snapshot,
                eligible_members: roster.clone(),
                decisions: decisions.clone(),
            })
        }),
        _ => None,
    }
}
