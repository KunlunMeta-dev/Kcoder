//! Owns one room's asynchronous calls while the coordinator serializes its writes.
mod answer;
mod arbitrate;
mod converge;
mod discussion;
mod dispatch;
mod record;
mod summary;
mod voting_revision;

use super::{
    GroupCommandError, GroupCoordinator, GroupDiscussionStep, GroupMemberAdmission,
    GroupMemberAdmissionError, GroupMemberSettlement, GroupPauseWork, GroupRevealOutcome,
    GroupRoomCommand, GroupSealOutcome, GroupSendOutcome, commands,
};
use crate::{
    QueryEngine,
    group_chat::{
        floor::{BidWindow, FloorInstant, QuietTimer, validate_speech_floor},
        machine::{GroupProgressionDecision, GroupProgressionTrigger},
        member_call::GroupMemberResult,
    },
};
use futures::{FutureExt, StreamExt, future::BoxFuture, stream::FuturesUnordered};
use kcoder_state::group_chat::{
    GroupAppendOutcome, GroupBallotCoordinator, GroupEventIdentity, GroupProjection,
    GroupReconciliation, GroupSessionLease,
};
use kcoder_types::{
    ProviderFailureCategory,
    group_chat::{
        DecisionRevisionRef, DecisionState, FloorRevokeReason, FloorRevoked, GroupCallCancelReason,
        GroupCallId, GroupCallOutcome, GroupCallPurpose, GroupEvent, GroupPhase, MemberOffline,
        MemberStatus, OfflineReason, PauseReason, Paused, QuietCancelReason, QuietCancelled,
        UserMessage,
    },
};
use std::{
    collections::{BTreeMap, VecDeque},
    sync::Arc,
    time::Duration,
};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

type Trigger = GroupProgressionTrigger;
type Decision = GroupProgressionDecision;
type Cancel = GroupCallCancelReason;

#[derive(Debug, thiserror::Error)]
pub enum GroupDriverError {
    #[error(transparent)]
    Command(#[from] GroupCommandError),
    #[error(transparent)]
    Admission(#[from] GroupMemberAdmissionError),
    #[error("a committed member call has no live room owner")]
    UnownedCall,
    #[error("the group append still needs reconciliation")]
    Reconcile(GroupEventIdentity),
    #[error("the ballot batch has no confirmed private receipt")]
    UnconfirmedBallots,
    #[error("the room's original session lease changed")]
    LeaseChanged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[must_use]
pub enum GroupDriverStep {
    Progress,
    /// Wait for a worker, a timer or a new host command.
    Idle {
        wake_at: Option<Instant>,
    },
}

struct ActiveCall {
    winding_down: Arc<std::sync::atomic::AtomicBool>,
    chair_check_in: Arc<std::sync::atomic::AtomicBool>,
    directions: Option<tokio::sync::mpsc::UnboundedSender<(u64, String)>>,
    direction_cursor: u64,
    last_direction: u64,
    applied_direction: Arc<std::sync::atomic::AtomicU64>,
    cancel: CancellationToken,
    reason: Option<Cancel>,
    reserve: u64,
    deadline: Instant,
    rate_backoff: Duration,
}

#[derive(Clone, Copy)]
struct Retry {
    ready_at: Instant,
    deadline: Option<Instant>,
    next_backoff: Duration,
}

/// The host must hold the room lease. Run step and wait from one owner task.
/// Before releasing the lease, cancel and drain the workers or complete host recovery.
pub struct GroupRoomDriver {
    coordinator: GroupCoordinator,
    ballots: GroupBallotCoordinator,
    futures: FuturesUnordered<BoxFuture<'static, GroupMemberResult>>,
    active: BTreeMap<GroupCallId, ActiveCall>,
    completed: VecDeque<GroupMemberResult>,
    updates: tokio::sync::mpsc::UnboundedSender<kcoder_types::group_chat::CallActivity>,
    received: tokio::sync::mpsc::UnboundedReceiver<kcoder_types::group_chat::CallActivity>,
    pending_update: Option<kcoder_types::group_chat::CallActivity>,
    retries: BTreeMap<GroupCallId, Retry>,
    pending: Option<GroupEventIdentity>,
    trigger: Option<(Trigger, u64)>,
    chair_schedule:
        tokio::sync::watch::Sender<Option<super::super::member_call::agenda::ChairSchedule>>,
    phase_clock: Option<(u64, Instant)>,
    clock_origin: Instant,
    last_step: Instant,
    last_typing: Option<FloorInstant>,
    bid_window: Option<BidWindow>,
    quiet_timer: Option<QuietTimer>,
    lease: Option<Arc<GroupSessionLease>>,
    detach_at: Option<Instant>,
    shutting_down: bool,
}

impl GroupRoomDriver {
    pub fn new(
        mut coordinator: GroupCoordinator,
        ballots: GroupBallotCoordinator,
    ) -> Result<Self, GroupDriverError> {
        let report = coordinator.refresh()?;
        commands::check_current(&report, report.log.last_sequence)?;
        coordinator
            .writer
            .check_ballot_source(&ballots)
            .map_err(GroupCommandError::Ballot)?;
        if coordinator.projection().unresolved_calls().next().is_some()
            || coordinator
                .projection()
                .room()
                .is_some_and(|room| room.floor.quiet.is_some() || room.floor.holder.is_some())
        {
            return Err(GroupDriverError::UnownedCall);
        }
        let now = Instant::now();
        let (updates, received) = tokio::sync::mpsc::unbounded_channel();
        Ok(Self {
            coordinator,
            ballots,
            futures: FuturesUnordered::new(),
            active: BTreeMap::new(),
            completed: VecDeque::new(),
            updates,
            received,
            pending_update: None,
            retries: BTreeMap::new(),
            pending: None,
            trigger: None,
            chair_schedule: tokio::sync::watch::channel(None).0,
            phase_clock: None,
            clock_origin: now,
            last_step: now,
            last_typing: None,
            bid_window: None,
            quiet_timer: None,
            lease: None,
            detach_at: None,
            shutting_down: false,
        })
    }

    pub fn projection(&self) -> &GroupProjection {
        self.coordinator.projection()
    }

    pub(super) fn bind_lease(&mut self, lease: Arc<GroupSessionLease>) {
        self.lease = Some(lease);
    }

    pub(super) fn set_detach_deadline(&mut self, deadline: Option<Instant>) {
        self.detach_at = deadline;
    }

    pub(super) fn begin_shutdown(&mut self) {
        self.shutting_down = true;
        self.trigger = None;
        self.detach_at = None;
    }

    pub fn command(
        &mut self,
        expected: u64,
        at_ms: u64,
        command: GroupRoomCommand,
    ) -> Result<GroupAppendOutcome, GroupDriverError> {
        self.ensure_reconciled()?;
        let disabling_arbitration = matches!(&command, GroupRoomCommand::SetAutoArbitration(false));
        let append = self.coordinator.command(expected, at_ms, command)?;
        self.track_append(&append);
        if disabling_arbitration
            && matches!(
                append,
                GroupAppendOutcome::Committed(_) | GroupAppendOutcome::AlreadyCommitted(_)
            )
        {
            // Cancel while the committed setting is off. A queued re-enable must
            // not revive an old call before the next driver step observes it.
            let projection = self.coordinator.projection();
            for (id, active) in &mut self.active {
                if projection.call(id).is_some_and(|call| {
                    matches!(call.start.purpose, GroupCallPurpose::Arbitrate {})
                }) {
                    cancel(active, Cancel::UserInterrupted);
                }
            }
        }
        Ok(append)
    }

    pub fn send(
        &mut self,
        expected: u64,
        at_ms: u64,
        message: UserMessage,
    ) -> Result<GroupSendOutcome, GroupDriverError> {
        self.ensure_reconciled()?;
        let outcome = self.coordinator.send(expected, at_ms, message)?;
        if let GroupSendOutcome::Append(append) = &outcome {
            self.track_append(append);
        }
        self.deliver_directions();
        Ok(outcome)
    }

    // Read only confirmed messages; the cursor also covers a retried or reconciled append.
    fn deliver_directions(&mut self) {
        let projection = self.coordinator.projection();
        for (id, active) in &mut self.active {
            let Some(sender) = &active.directions else {
                continue;
            };
            let Some(call) = projection.call(id) else {
                continue;
            };
            for message in projection.messages_after(active.direction_cursor) {
                if let kcoder_state::group_chat::GroupMessage::User(user) = message
                    && !user.message.interrupt
                    && user.message.mentions.contains(&call.start.member_id)
                {
                    active.last_direction = user.sequence;
                    let _ = sender.send((user.sequence, user.message.content.clone()));
                }
            }
            active.direction_cursor = projection.applied_through();
        }
    }

    pub fn ask(
        &mut self,
        expected: u64,
        at_ms: u64,
        asked: kcoder_types::group_chat::ConsultAsked,
    ) -> Result<GroupSendOutcome, GroupDriverError> {
        self.ensure_reconciled()?;
        let outcome = self.coordinator.ask(expected, at_ms, asked)?;
        if let GroupSendOutcome::Append(append) = &outcome {
            self.track_append(append);
        }
        Ok(outcome)
    }

    pub fn request_progression(
        &mut self,
        expected: u64,
        trigger: Trigger,
    ) -> Result<(), GroupDriverError> {
        self.ensure_reconciled()?;
        commands::check_current(&self.coordinator.refresh()?, expected)?;
        let proposal = crate::group_chat::machine::evaluate_progression(self.projection(), trigger)
            .map_err(GroupCommandError::from)?;
        if let Decision::Drain(requirement) = &proposal.decision {
            for id in &requirement.calls {
                if let Some(active) = self.active.get_mut(id) {
                    cancel(active, Cancel::StepAdvanced);
                }
            }
        }
        self.trigger = Some((trigger, proposal.binding.phase_generation));
        Ok(())
    }

    pub fn report_typing(&mut self) {
        self.last_typing = Some(self.floor_time(Instant::now()));
    }

    /// Collects a worker result or waits until the next timer. Safe to cancel
    /// while selecting a host command because the worker futures stay owned.
    pub async fn wait(&mut self, wake_at: Option<Instant>) {
        let wake_at = match (wake_at, self.detach_at) {
            (Some(wake), Some(detach)) => Some(wake.min(detach)),
            (None, Some(detach)) => Some(detach),
            (wake, None) => wake,
        };
        tokio::select! {
            Some(update) = self.received.recv(), if self.pending_update.is_none() => self.pending_update = Some(update),
            Some(result) = self.futures.next() => self.completed.push_back(result),
            _ = async {
                match wake_at {
                    Some(deadline) => tokio::time::sleep_until(deadline).await,
                    None => std::future::pending().await,
                }
            } => {},
        }
    }

    /// Cancels only this room's workers and waits for their owned reads. The
    /// caller can then step to persist their terminal results before teardown.
    pub async fn drain_workers(&mut self, reason: Cancel) {
        for active in self.active.values_mut() {
            cancel(active, reason);
        }
        while let Some(result) = self.futures.next().await {
            self.completed.push_back(result);
        }
    }

    /// One confirmed action per call. A host can multiplex idle waits with
    /// commands without giving up ownership of unfinished workers.
    pub fn step<'a>(
        &mut self,
        at_ms: u64,
        engine: impl Fn(&kcoder_types::group_chat::GroupMemberId) -> Option<&'a QueryEngine>,
    ) -> Result<GroupDriverStep, GroupDriverError> {
        use super::observation::{Kind, Observation, Stage};
        let mut observation = Observation::new(Kind::Driver, Stage::Lease);
        if self
            .lease
            .as_ref()
            .is_some_and(|lease| lease.verify().is_err())
        {
            return Err(GroupDriverError::LeaseChanged);
        }
        let now = Instant::now();
        observation.stage(Stage::Refresh);
        let report = self.coordinator.refresh()?;
        observation.stage(Stage::Control);
        if let Some(identity) = self
            .pending
            .clone()
            .or_else(|| report.log.pending.as_ref().map(|p| p.identity.clone()))
        {
            self.pending = Some(identity.clone());
            return match self
                .coordinator
                .reconcile(&identity)
                .map_err(GroupCommandError::from)?
            {
                GroupReconciliation::Committed(_)
                | GroupReconciliation::Absent { .. }
                | GroupReconciliation::Conflicting { .. } => {
                    self.pending = None;
                    Ok(GroupDriverStep::Progress)
                }
                _ => Err(GroupDriverError::Reconcile(identity)),
            };
        }
        let expected = report.log.last_sequence;
        commands::check_current(&report, expected)?;
        if self
            .projection()
            .unresolved_calls()
            .any(|call| !self.active.contains_key(&call.start.call_id))
        {
            return Err(GroupDriverError::UnownedCall);
        }
        let room = self
            .projection()
            .room()
            .ok_or(GroupCommandError::InvalidState("group room is missing"))?;
        let phase = room.phase;
        let paused = room.paused.is_some();
        let running = !paused
            && !matches!(
                phase,
                GroupPhase::Closed | GroupPhase::Finalized | GroupPhase::Configuring
            );
        if self.shutting_down && running {
            return self.pause(expected, at_ms, PauseReason::HostRestarted);
        }
        if running {
            let online = room
                .members
                .iter()
                .filter(|member| {
                    matches!(member.status, MemberStatus::Online {}) && member.profile.deliberates()
                })
                .count();
            let chair_online = room.members.iter().any(|member| {
                member.profile.member_id == room.author
                    && matches!(member.status, MemberStatus::Online {})
            });
            if online < kcoder_types::group_chat::GROUP_MIN_MEMBERS
                && !(chair_online && room.policy.model_auto_arbitration())
            {
                return self.pause(
                    expected,
                    at_ms,
                    if online == 0 {
                        PauseReason::AllOffline
                    } else {
                        PauseReason::TooFewMembers
                    },
                );
            }
        }
        if self.detach_at.is_some_and(|deadline| now >= deadline) {
            if running {
                return self.pause(expected, at_ms, PauseReason::ClientDetached);
            }
            self.detach_at = None;
        }
        let suspended = now.saturating_duration_since(self.last_step) > Duration::from_secs(30)
            && (phase == GroupPhase::Discussing || !self.active.is_empty());
        self.last_step = now;
        if suspended && running {
            return self.pause(expected, at_ms, PauseReason::SystemSuspended);
        }
        self.cancel_stale()?;
        self.deliver_directions();
        while let Some(update) = self
            .pending_update
            .take()
            .or_else(|| self.received.try_recv().ok())
        {
            let consult = self
                .projection()
                .call(&update.call_id)
                .is_some_and(|call| call.start.purpose.is_consultation());
            if (running || consult)
                && self.active.get(&update.call_id).is_some_and(|active| {
                    active.reason.is_none()
                        && update.instruction_sequence.unwrap_or(0) == active.last_direction
                })
            {
                return self.append(expected, at_ms, GroupEvent::CallActivity(update));
            }
        }
        if self.completed.is_empty()
            && let Some(Some(result)) = self.futures.next().now_or_never()
        {
            self.completed.push_back(result);
        }
        if !self.completed.is_empty() {
            observation.stage(Stage::Settle);
            return self.settle_next(expected, at_ms, now);
        }
        if let Some(step) = self.reconcile_voting_edit(expected, at_ms)? {
            return Ok(step);
        }
        if let Some(generation) = self.projection().abandoned_phase_generation()
            && self.projection().unresolved_calls().any(|call| {
                call.start.snapshot.phase_generation == generation
                    && !is_answer(&call.start.purpose)
            })
        {
            // Do not dispatch discussion or advance again before the superseded calls settle.
            return Ok(self.idle(None));
        }
        if self
            .projection()
            .unresolved_calls()
            .any(|call| self.projection().author_handoff_invalidates(call))
        {
            return Ok(self.idle(None));
        }
        let charter_revision = self.projection().room().unwrap().charter_revision;
        if self.projection().unresolved_calls().any(|call| {
            call.start.snapshot.charter_revision != charter_revision
                && !is_answer(&call.start.purpose)
        }) {
            return Ok(self.idle(None));
        }
        if !self.shutting_down
            && let Some(asked) = self.projection().pending_meeting_revision()
        {
            let mut charter = self.projection().room().unwrap().charter.clone();
            charter.corrections.push(asked.revision_instruction());
            let receipt = self.coordinator.command(
                expected,
                at_ms,
                GroupRoomCommand::UpdateCharter(charter),
            )?;
            return self.record(receipt);
        }
        if matches!(phase, GroupPhase::Closed | GroupPhase::Finalized) {
            if !self.shutting_down
                && let Some(step) = self.maybe_answer(expected, at_ms, now, &engine)?
            {
                return Ok(step);
            }
            return Ok(self.idle(None));
        }
        let explicit_advance = !self.shutting_down
            && self.trigger.is_some_and(|(trigger, generation)| {
                trigger == Trigger::UserAdvance
                    && self
                        .projection()
                        .room()
                        .is_some_and(|room| room.phase_generation == generation)
            });
        if paused {
            self.phase_clock = None;
            match self.coordinator.pause_work()? {
                GroupPauseWork::RevokeFloor(_) => {
                    let append = self.coordinator.command(
                        expected,
                        at_ms,
                        GroupRoomCommand::ReleasePausedFloor,
                    )?;
                    return self.record(append);
                }
                GroupPauseWork::CancelCalls(_) => return Ok(self.idle(None)),
                GroupPauseWork::Drained => {
                    self.bid_window = None;
                    self.quiet_timer = None;
                    let floor = &self.projection().room().unwrap().floor;
                    if floor.quiet.is_some() {
                        let round_sequence = floor.round_sequence;
                        return self.append(
                            expected,
                            at_ms,
                            GroupEvent::QuietCancelled(QuietCancelled {
                                round_sequence,
                                reason: QuietCancelReason::UserAction,
                            }),
                        );
                    }
                    // The progression machine decides which pause reasons allow a user advance.
                    // After the workers drain, give that accepted intent a turn before going idle.
                    if explicit_advance {
                        return self.progress(expected, at_ms, now, engine);
                    }
                    if !self.shutting_down
                        && let Some(step) = self.maybe_answer(expected, at_ms, now, &engine)?
                    {
                        return Ok(step);
                    }
                    return Ok(self.idle(None));
                }
            }
        }
        if !self.shutting_down
            && !explicit_advance
            && let Some(step) = self.opening_scope(expected, at_ms, now, &engine)?
        {
            return Ok(step);
        }
        if explicit_advance {
            return self.progress(expected, at_ms, now, engine);
        }
        if let Some(event) = self.offline_event() {
            return self.append(expected, at_ms, event);
        }
        observation.stage(Stage::Answer);
        if let Some(step) = self.maybe_answer(expected, at_ms, now, &engine)? {
            return Ok(step);
        }
        observation.stage(Stage::Record);
        if let Some(step) = self.maybe_record(expected, at_ms, now, &engine)? {
            return Ok(step);
        }
        observation.stage(Stage::Progress);
        self.progress(expected, at_ms, now, engine)
    }

    fn progress<'a>(
        &mut self,
        expected: u64,
        at_ms: u64,
        now: Instant,
        engine: impl Fn(&kcoder_types::group_chat::GroupMemberId) -> Option<&'a QueryEngine>,
    ) -> Result<GroupDriverStep, GroupDriverError> {
        let generation = self.projection().room().unwrap().phase_generation;
        self.trigger = self.trigger.filter(|(_, owner)| *owner == generation);
        let room = self.projection().room().unwrap();
        let window_ms = self.reporting_window_ms();
        let auto = room.policy.model_auto_arbitration() && room.paused.is_none();
        let opened = match self.phase_clock {
            Some((phase, opened)) if phase == generation => opened,
            _ => {
                self.phase_clock = Some((generation, now));
                now
            }
        };
        if auto
            && self.trigger.is_none()
            && window_ms.is_some_and(|ms| {
                now.saturating_duration_since(opened) >= Duration::from_millis(ms)
            })
        {
            let target = self.active.iter().find(|(id, active)| {
                active.reason.is_none()
                    && !active
                        .chair_check_in
                        .load(std::sync::atomic::Ordering::Acquire)
                    && self.projection().call(id).is_some_and(|call| {
                        !call.is_settled()
                            && call.start.snapshot.phase_generation == generation
                            && matches!(
                                call.start.purpose,
                                GroupCallPurpose::Proposal {}
                                    | GroupCallPurpose::Review {}
                                    | GroupCallPurpose::Ballot { .. }
                            )
                    })
            });
            if let Some((id, active)) = target {
                let call_id = id.clone();
                let signal = active.chair_check_in.clone();
                let step = self.append(
                    expected,
                    at_ms,
                    GroupEvent::CallActivity(kcoder_types::group_chat::CallActivity {
                        call_id,
                        activity: kcoder_types::group_chat::GroupWorkActivity::ChairCheckIn,
                        plan: vec![],
                        step: 0,
                        caption: None,
                        direct_answer: None,
                        instruction_sequence: None,
                    }),
                )?;
                signal.store(true, std::sync::atomic::Ordering::Release);
                return Ok(step);
            }
        }
        let elapsed = now.saturating_duration_since(opened);
        let mut automatic = Trigger::Automatic;
        if auto
            && self.trigger.is_none()
            && let Some(ms) = window_ms
        {
            let due = elapsed >= Duration::from_millis(ms);
            if due || elapsed >= Duration::from_secs(2) {
                match self.parallel_chair_decision(due)? {
                    converge::ChairDecision::Advance => automatic = Trigger::HostCheckIn,
                    converge::ChairDecision::Ask(reports) => {
                        let author = self.projection().room().unwrap().author.clone();
                        if let Some(chair_engine) = engine(&author) {
                            let start = self.make_start(
                                &author,
                                GroupCallPurpose::Converge {
                                    after_messages: reports,
                                },
                                None,
                            )?;
                            return self.launch(
                                expected,
                                at_ms,
                                now,
                                start,
                                None,
                                Some(chair_engine),
                            );
                        }
                    }
                    converge::ChairDecision::Wait => {}
                }
            }
        }
        let trigger = self.trigger.map_or(automatic, |(trigger, _)| trigger);
        let step = self.coordinator.advance(expected, at_ms, trigger)?;
        if let Some(append) = step.append {
            return self.record(append);
        }
        match step.proposal.decision {
            Decision::Drain(requirement) => {
                if !requirement.calls.is_empty() {
                    for id in requirement.calls {
                        if let Some(active) = self.active.get_mut(&id) {
                            cancel(active, Cancel::StepAdvanced);
                        }
                    }
                    return Ok(self.idle(None));
                }
                if let Some(token) = requirement.floor_token
                    && let Some(grant) = &self.projection().room().unwrap().floor.holder
                {
                    let event = GroupEvent::FloorRevoked(FloorRevoked {
                        token,
                        member_id: grant.member_id.clone(),
                        reason: FloorRevokeReason::PhaseChanged,
                    });
                    return self.append(expected, at_ms, event);
                }
                Err(
                    GroupCommandError::InvalidState("group drain did not identify any live work")
                        .into(),
                )
            }
            Decision::NeedBallotReveal(request) => {
                match self.coordinator.reveal_ballots(
                    &mut self.ballots,
                    expected,
                    at_ms,
                    request.ballot_revision,
                    trigger,
                )? {
                    GroupRevealOutcome::Original(_) => Ok(GroupDriverStep::Progress),
                    GroupRevealOutcome::Append(append) => self.record(append),
                }
            }
            Decision::Waiting { .. } => self.phase_work(expected, at_ms, now, engine),
            Decision::NeedFloorPolicy => self.discussion(expected, at_ms, now, engine),
            // Model auto arbitration passes the two decision gates. The list is confirmed as
            // the author wrote it, a tally with a single leader is adopted, and the author
            // arbitrates what the vote left open. Whatever the author cannot settle waits
            // for the user, who can resolve any decision at any time.
            Decision::NeedDecisionConfirmation { decisions }
                if self.adopts_decisions()
                    || self
                        .projection()
                        .room()
                        .is_some_and(|room| room.policy.automatic_workflow) =>
            {
                self.trigger = None;
                let command = GroupRoomCommand::ConfirmDecisions(decisions);
                let append = self.coordinator.command(expected, at_ms, command)?;
                self.record(append)
            }
            Decision::EndWithoutConsensus
                if self.projection().unresolved_calls().next().is_none() =>
            {
                self.trigger = None;
                let append =
                    self.coordinator
                        .command(expected, at_ms, GroupRoomCommand::EndRoom)?;
                self.record(append)
            }
            Decision::NeedDecisionResolution { pending } if self.adopts_decisions() => {
                self.trigger = None;
                let Some(decision) = self.adoptable(&pending) else {
                    if !self
                        .projection()
                        .room()
                        .is_some_and(|room| room.policy.model_auto_arbitration())
                    {
                        return Ok(self.idle(None));
                    }
                    return self.arbitrate(expected, at_ms, now, engine);
                };
                let command = GroupRoomCommand::AdoptTally(decision);
                let append = self.coordinator.command(expected, at_ms, command)?;
                self.record(append)
            }
            _ => {
                self.trigger = None;
                Ok(self.idle(None))
            }
        }
    }

    fn adopts_decisions(&self) -> bool {
        self.projection()
            .room()
            .is_some_and(|room| room.policy.auto_adopt_decisions)
    }

    /// The first pending decision whose tally names a single leader.
    fn adoptable(&self, pending: &[DecisionRevisionRef]) -> Option<DecisionRevisionRef> {
        let room = self.projection().room()?;
        pending
            .iter()
            .find(|reference| {
                room.decisions.iter().any(|decision| {
                    decision.draft.decision_id == reference.decision_id
                        && decision.draft.option_revision == reference.option_revision
                        && decision
                            .tally
                            .as_ref()
                            .is_some_and(|tally| tally.suggested.is_some())
                })
            })
            .cloned()
    }

    fn settle_next(
        &mut self,
        expected: u64,
        at_ms: u64,
        now: Instant,
    ) -> Result<GroupDriverStep, GroupDriverError> {
        let result = self.completed.front().expect("a result is pending");
        let start = result.start();
        let id = start.call_id.clone();
        let Some(call) = self.projection().call(&id) else {
            return Err(GroupDriverError::UnownedCall);
        };
        if call.is_settled() {
            result.observe_native_terminal();
            self.active.remove(&id);
            self.completed.pop_front();
            return Ok(GroupDriverStep::Progress);
        }
        let active = self.active.get(&id).ok_or(GroupDriverError::UnownedCall)?;
        if result.expert_unavailable()
            && self.projection().room().is_some_and(|room| {
                !matches!(room.phase, GroupPhase::Closed | GroupPhase::Finalized)
                    && room.members.iter().any(|member| {
                        member.profile.member_id == start.member_id
                            && member.profile.expert.is_some()
                            && matches!(member.status, MemberStatus::Online {})
                    })
            })
        {
            // Persist the revocation before settlement so recovery cannot lose the offline fact.
            return self.mark_member_offline(
                expected,
                at_ms,
                start.member_id.clone(),
                OfflineReason::ExpertUnavailable,
            );
        }
        // A provider may finish just as the actor accepts a new direction. Fence its old submission at the writer.
        let reason = active
            .reason
            .or_else(|| {
                super::super::member_call::finishing_late(self.projection(), start)
                    .then_some(Cancel::StepAdvanced)
            })
            .or_else(|| {
                (active
                    .applied_direction
                    .load(std::sync::atomic::Ordering::Acquire)
                    < active.last_direction)
                    .then_some(Cancel::UserInterrupted)
            });
        let discussion = matches!(
            start.purpose,
            GroupCallPurpose::FloorBid { .. } | GroupCallPurpose::Speak { .. }
        );
        let retry = reason.is_none()
            && (!discussion || now < active.deadline)
            && !matches!(start.purpose, GroupCallPurpose::Converge { .. })
            && self.should_retry(result);
        // A failed convergence check is not retried: the next interval asks again.
        let converge = matches!(start.purpose, GroupCallPurpose::Converge { .. });
        let rate_retry = reason.is_none()
            && now < active.deadline
            && !start.purpose.is_side_work()
            && !converge
            && result.outcome() == GroupCallOutcome::RateLimited;
        let retry_at = if rate_retry {
            (now + active.rate_backoff).min(active.deadline)
        } else {
            now
        };
        if retry || rate_retry {
            self.retries.insert(
                id.clone(),
                Retry {
                    ready_at: retry_at,
                    deadline: (rate_retry || discussion).then_some(active.deadline),
                    next_backoff: (active.rate_backoff * 2).min(Duration::from_secs(5)),
                },
            );
        }
        let append = self.coordinator.settle_member_with_retry(
            expected,
            at_ms,
            result,
            Some(&mut self.ballots),
            reason,
            retry,
        )?;
        let append = match append {
            GroupMemberSettlement::Append(append)
            | GroupMemberSettlement::Ballots(GroupSealOutcome::Append(append)) => append,
            GroupMemberSettlement::Ballots(GroupSealOutcome::Unconfirmed(_)) => {
                return Err(GroupDriverError::UnconfirmedBallots);
            }
        };
        if matches!(
            append,
            GroupAppendOutcome::Committed(_) | GroupAppendOutcome::AlreadyCommitted(_)
        ) {
            result.observe_native_terminal();
            self.active.remove(&id);
            self.completed.pop_front();
        }
        self.record(append)
    }

    fn should_retry(&self, result: &GroupMemberResult) -> bool {
        if result.start().purpose.is_side_work()
            || !(result.outcome() == GroupCallOutcome::NoSubmission
                || matches!(
                    result.provider_failure(),
                    Some(
                        ProviderFailureCategory::NetworkError
                            | ProviderFailureCategory::ProviderError
                    )
                ))
        {
            return false;
        }
        // A 429 does not consume the one submission/network retry for this slot.
        let projection = self.projection();
        std::iter::successors(
            result
                .start()
                .retry_of
                .as_ref()
                .and_then(|id| projection.call(id)),
            |previous| {
                previous
                    .start
                    .retry_of
                    .as_ref()
                    .and_then(|id| projection.call(id))
            },
        )
        .all(|previous| {
            previous
                .settlement
                .as_ref()
                .is_some_and(|end| end.settled.outcome == GroupCallOutcome::RateLimited)
        })
    }

    fn cancel_stale(&mut self) -> Result<(), GroupDriverError> {
        let obsolete_vote = self.obsolete_voting_revision();
        let projection = self.coordinator.projection();
        let room = projection
            .room()
            .ok_or(GroupCommandError::InvalidState("group room is missing"))?;
        let abandoned_generation = projection.abandoned_phase_generation();
        let redirected = projection.latest_chat_redirect_through(projection.applied_through());
        for (id, active) in &mut self.active {
            let Some(call) = projection.call(id) else {
                return Err(GroupDriverError::UnownedCall);
            };
            let start = &call.start;
            let reason = if call.is_settled() {
                Some(Cancel::StepAdvanced)
            } else if room.phase == GroupPhase::Closed
                && !matches!(start.purpose, GroupCallPurpose::ConsultAnswer { .. })
            {
                Some(Cancel::RoomClosed)
            } else if room.members.iter().any(|member| {
                member.profile.member_id == start.member_id
                    && matches!(member.status, MemberStatus::Removed {})
            }) {
                Some(Cancel::MemberRemoved)
            } else if start.snapshot.phase == GroupPhase::Configuring
                && let GroupCallPurpose::ConsultAnswer { question_sequence } = start.purpose
                && projection
                    .consult_question(question_sequence)
                    .is_some_and(|q| q.meeting_follow_up)
                && (room.phase != GroupPhase::Configuring
                    || redirected.is_some_and(|seq| seq > question_sequence))
            {
                Some(if room.phase == GroupPhase::Configuring {
                    Cancel::UserInterrupted
                } else {
                    Cancel::StepAdvanced
                })
            } else if is_answer(&start.purpose) {
                // Only a pause, the end of the room or the member leaving stops an answer.
                if room.paused.is_some()
                    && !super::super::consult::allowed_during_pause(projection, &start.purpose)
                {
                    Some(Cancel::RoomPaused)
                } else if room.phase == GroupPhase::Finalized
                    && !matches!(start.purpose, GroupCallPurpose::ConsultAnswer { .. })
                {
                    Some(Cancel::RoomClosed)
                } else {
                    None
                }
            } else if Some(start.snapshot.phase_generation) == abandoned_generation {
                Some(Cancel::StepAbandoned)
            } else if projection.author_handoff_invalidates(call) {
                Some(Cancel::AuthorChanged)
            } else if room.paused.is_some() {
                Some(Cancel::RoomPaused)
            } else if super::super::member_call::finishing_late(projection, start) {
                active
                    .winding_down
                    .store(true, std::sync::atomic::Ordering::Release);
                active.reason.get_or_insert(Cancel::StepAdvanced);
                None
            } else if room.phase == GroupPhase::Finalized {
                Some(Cancel::RoomClosed)
            } else if start.snapshot.phase_generation != room.phase_generation
                || start.snapshot.charter_revision != room.charter_revision
            {
                Some(Cancel::StepAdvanced)
            } else {
                match &start.purpose {
                    GroupCallPurpose::Arbitrate {} if !room.policy.auto_adopt_decisions => {
                        Some(Cancel::UserInterrupted)
                    }
                    GroupCallPurpose::Ballot { ballot_revision }
                        if Some(*ballot_revision) == obsolete_vote =>
                    {
                        Some(Cancel::StepAbandoned)
                    }
                    GroupCallPurpose::Speak { floor_token }
                        if !validate_speech_floor(projection, floor_token)
                            .map_err(GroupCommandError::from)? =>
                    {
                        Some(Cancel::UserInterrupted)
                    }
                    GroupCallPurpose::FloorBid {
                        round_sequence,
                        bid_generation,
                    } if *round_sequence != room.floor.round_sequence
                        || *bid_generation != room.floor.bid_generation =>
                    {
                        Some(Cancel::StepAbandoned)
                    }
                    _ => None,
                }
            };
            if let Some(reason) = reason {
                cancel(active, reason);
            }
        }
        Ok(())
    }

    fn offline_event(&self) -> Option<GroupEvent> {
        let room = self.projection().room()?;
        room.members.iter().find_map(|member| {
            if !matches!(member.status, MemberStatus::Online {}) {
                return None;
            }
            let member_id = &member.profile.member_id;
            let latest = self
                .projection()
                .calls()
                .filter(|call| &call.start.member_id == member_id)
                .max_by_key(|call| call.started_sequence);
            let auth_failed = latest
                .and_then(|call| call.settlement.as_ref())
                .filter(|end| {
                    end.sequence
                        > self
                            .projection()
                            .member_restored_at(member_id)
                            .unwrap_or_default()
                })
                .is_some_and(|end| {
                    matches!(
                        end.settled.provider_failure,
                        Some(
                            ProviderFailureCategory::AuthenticationError
                                | ProviderFailureCategory::Forbidden
                        )
                    )
                });
            let reason = if auth_failed {
                OfflineReason::AuthenticationFailed
            } else if member.missed_responses >= room.policy.offline_after_missed {
                OfflineReason::MissedResponses
            } else {
                return None;
            };
            Some(GroupEvent::MemberOffline(MemberOffline {
                member_id: member_id.clone(),
                reason,
            }))
        })
    }

    fn ensure_reconciled(&self) -> Result<(), GroupDriverError> {
        match &self.pending {
            Some(identity) => Err(GroupDriverError::Reconcile(identity.clone())),
            None => Ok(()),
        }
    }

    fn track_append(&mut self, outcome: &GroupAppendOutcome) {
        self.pending = match outcome {
            GroupAppendOutcome::IntentUnconfirmed { identity } => Some(identity.clone()),
            GroupAppendOutcome::Uncertain(uncertain) => Some(uncertain.pending.identity.clone()),
            GroupAppendOutcome::Rejected(
                kcoder_state::group_chat::GroupAppendRejection::ReconciliationRequired(pending),
            ) => Some(pending.identity.clone()),
            _ => None,
        };
    }

    fn record(&mut self, outcome: GroupAppendOutcome) -> Result<GroupDriverStep, GroupDriverError> {
        self.track_append(&outcome);
        if self.pending.is_some() {
            return Ok(GroupDriverStep::Progress);
        }
        match outcome {
            GroupAppendOutcome::Committed(_) | GroupAppendOutcome::AlreadyCommitted(_) => {
                Ok(GroupDriverStep::Progress)
            }
            GroupAppendOutcome::Rejected(rejection) => {
                Err(GroupCommandError::Rejected(rejection).into())
            }
            _ => Err(GroupCommandError::Indeterminate.into()),
        }
    }

    fn append(
        &mut self,
        expected: u64,
        at_ms: u64,
        event: GroupEvent,
    ) -> Result<GroupDriverStep, GroupDriverError> {
        let outcome = self
            .coordinator
            .writer
            .append(expected, at_ms, event)
            .map_err(GroupCommandError::from)?;
        self.record(outcome)
    }

    fn pause(
        &mut self,
        expected: u64,
        at_ms: u64,
        reason: PauseReason,
    ) -> Result<GroupDriverStep, GroupDriverError> {
        self.append(expected, at_ms, GroupEvent::Paused(Paused { reason }))
    }

    fn floor_time(&self, now: Instant) -> FloorInstant {
        FloorInstant::new(
            1,
            now.saturating_duration_since(self.clock_origin)
                .as_millis()
                .try_into()
                .unwrap_or(u64::MAX),
        )
    }

    fn reporting_window_ms(&self) -> Option<u64> {
        let room = self.projection().room()?;
        if !room.policy.model_auto_arbitration() || room.paused.is_some() {
            return None;
        }
        let window_ms = match room.phase {
            GroupPhase::Proposing => Some(room.policy.proposal_timeout_ms),
            GroupPhase::Reviewing => Some(room.policy.review_timeout_ms),
            GroupPhase::Voting => Some(room.policy.ballot_timeout_ms),
            _ => None,
        };
        window_ms.map(|default| {
            self.chair_schedule
                .borrow()
                .as_ref()
                .and_then(|schedule| schedule.for_room(room))
                .map_or(default, |ms| ms.min(default.saturating_mul(10)))
        })
    }

    fn idle(&self, wake_at: Option<Instant>) -> GroupDriverStep {
        let now = Instant::now();
        let mut heartbeat = now + Duration::from_secs(5);
        if let Some(((_, opened), ms)) = self.phase_clock.zip(self.reporting_window_ms()) {
            let window = Duration::from_millis(ms);
            if let Some(point) = opened.checked_add(window)
                && point > now
            {
                heartbeat = heartbeat.min(point);
            }
        }
        let wake_at = if !self.active.is_empty()
            || self
                .projection()
                .room()
                .is_some_and(|room| room.phase == GroupPhase::Discussing && room.paused.is_none())
        {
            Some(wake_at.map_or(heartbeat, |deadline| deadline.min(heartbeat)))
        } else {
            wake_at
        };
        GroupDriverStep::Idle { wake_at }
    }
}

/// Work for the user beside the meeting, which no phase change supersedes.
fn is_answer(purpose: &GroupCallPurpose) -> bool {
    purpose.is_record_work()
}

fn cancel(active: &mut ActiveCall, reason: Cancel) {
    active.reason.get_or_insert(reason);
    active.cancel.cancel();
}
