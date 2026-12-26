use super::super::members::GroupAdmissionBudget;
use super::*;
use crate::group_chat::{
    machine::{
        GroupPhaseWork, GroupRetryCause, GroupWorkPurpose, GroupWorkStatus, read_phase_progress,
    },
    member_call::{GroupMemberError, limits},
};
use kcoder_types::group_chat::{
    AuthorChangeReason, AuthorChanged, CallStarted, GroupMemberId, GroupPhaseSnapshot,
};

impl GroupRoomDriver {
    pub(super) fn phase_work<'a>(
        &mut self,
        expected: u64,
        at_ms: u64,
        now: Instant,
        engine: impl Fn(&GroupMemberId) -> Option<&'a QueryEngine>,
    ) -> Result<GroupDriverStep, GroupDriverError> {
        let progress = read_phase_progress(self.projection()).map_err(GroupCommandError::from)?;
        let (purpose, slots) = match progress.work {
            GroupPhaseWork::Parallel(work) | GroupPhaseWork::Voting(work) => {
                (work.purpose, work.work)
            }
            GroupPhaseWork::Audit(audit) => (audit.work.purpose, audit.work.work),
            GroupPhaseWork::Author(author) => {
                if author.work.status.is_terminal()
                    && let Some(candidate) = author.fallback_candidates.first()
                {
                    return self.append(
                        expected,
                        at_ms,
                        GroupEvent::AuthorChanged(AuthorChanged {
                            member_id: candidate.clone(),
                            reason: AuthorChangeReason::PreviousAuthorFailed,
                        }),
                    );
                }
                (author.purpose, vec![author.work])
            }
            _ => return Ok(self.idle(None)),
        };
        let purpose = match purpose {
            GroupWorkPurpose::Proposal => GroupCallPurpose::Proposal {},
            GroupWorkPurpose::Review => GroupCallPurpose::Review {},
            GroupWorkPurpose::ListDecisions => GroupCallPurpose::ListDecisions {},
            GroupWorkPurpose::Ballot { ballot_revision } => {
                GroupCallPurpose::Ballot { ballot_revision }
            }
            GroupWorkPurpose::Draft => GroupCallPurpose::Draft {
                plan_version: self
                    .projection()
                    .plan_versions()
                    .map(|plan| plan.version)
                    .max()
                    .unwrap_or_default()
                    .checked_add(1)
                    .ok_or(GroupCommandError::InvalidState("plan version overflow"))?,
            },
            GroupWorkPurpose::Audit { plan_version } => GroupCallPurpose::Audit { plan_version },
        };
        let mut wake_at = None;
        let mut exhausted = false;
        for slot in slots {
            let (retry_of, deadline) = match slot.status {
                GroupWorkStatus::NotStarted => (None, None),
                GroupWorkStatus::AwaitingRetry { call_id, cause } => {
                    if cause == GroupRetryCause::Cancelled
                        && self
                            .projection()
                            .call(&call_id)
                            .and_then(|call| call.settlement.as_ref())
                            .is_some_and(|end| {
                                end.settled.cancel_reason == Some(Cancel::StepAbandoned)
                            })
                    {
                        exhausted = true;
                        continue;
                    }
                    let retry = self.retries.get(&call_id).copied();
                    if cause == GroupRetryCause::RateLimited
                        && retry
                            .and_then(|r| r.deadline)
                            .is_none_or(|deadline| now >= deadline)
                    {
                        exhausted = true;
                        continue;
                    }
                    if let Some(retry) = retry
                        && now < retry.ready_at
                    {
                        wake_at = Some(
                            wake_at.map_or(retry.ready_at, |old: Instant| old.min(retry.ready_at)),
                        );
                        continue;
                    }
                    (Some(call_id), retry.and_then(|r| r.deadline))
                }
                _ => continue,
            };
            if !self.has_capacity(&slot.member_id) {
                continue;
            }
            let start = self.make_start(&slot.member_id, purpose.clone(), retry_of)?;
            return self.launch(
                expected,
                at_ms,
                now,
                start,
                deadline,
                engine(&slot.member_id),
            );
        }
        if exhausted && self.active.is_empty() && wake_at.is_none() {
            return self.pause(expected, at_ms, PauseReason::InsufficientResults);
        }
        Ok(self.idle(wake_at))
    }

    pub(super) fn make_start(
        &self,
        member_id: &GroupMemberId,
        purpose: GroupCallPurpose,
        retry_of: Option<GroupCallId>,
    ) -> Result<CallStarted, GroupDriverError> {
        let room = self.projection().room().unwrap();
        let member = room
            .members
            .iter()
            .find(|member| &member.profile.member_id == member_id)
            .ok_or(GroupCommandError::InvalidState(
                "group work names an unknown member",
            ))?;
        let snapshot = if !matches!(purpose, GroupCallPurpose::Converge { .. })
            && matches!(
                room.phase,
                GroupPhase::Proposing
                    | GroupPhase::Reviewing
                    | GroupPhase::Voting
                    | GroupPhase::Auditing
            ) {
            *self
                .projection()
                .phase_snapshot()
                .ok_or(GroupCommandError::InvalidState(
                    "group phase has no frozen snapshot",
                ))?
        } else {
            GroupPhaseSnapshot {
                phase: room.phase,
                charter_revision: room.charter_revision,
                phase_generation: room.phase_generation,
                input_event_watermark: self.projection().applied_through(),
            }
        };
        Ok(CallStarted {
            call_id: GroupCallId::new(uuid::Uuid::new_v4().to_string()),
            member_id: member_id.clone(),
            purpose,
            snapshot,
            model_selection: member.profile.model_selection.clone(),
            retry_of,
        })
    }

    pub(super) fn has_capacity(&self, member_id: &GroupMemberId) -> bool {
        self.worker_slot_available(member_id, false, false)
    }

    pub(super) fn worker_slot_available(
        &self,
        member_id: &GroupMemberId,
        consultation: bool,
        local_reply: bool,
    ) -> bool {
        let room = self.projection().room().unwrap();
        let Some(member) = room
            .members
            .iter()
            .find(|member| &member.profile.member_id == member_id)
        else {
            return false;
        };
        let mut provider_calls = 0;
        for call in self.projection().unresolved_calls() {
            if &call.start.member_id == member_id
                && (!consultation || call.start.purpose.is_consultation())
            {
                return false;
            }
            if call.start.model_selection.provider == member.profile.model_selection.provider {
                provider_calls += 1;
            }
        }
        local_reply || provider_calls < room.policy.max_workers_per_provider
    }

    pub(super) fn launch(
        &mut self,
        expected: u64,
        at_ms: u64,
        now: Instant,
        start: CallStarted,
        deadline: Option<Instant>,
        engine: Option<&QueryEngine>,
    ) -> Result<GroupDriverStep, GroupDriverError> {
        let room = self.projection().room().unwrap();
        let (_, _, timeout_ms) =
            limits(&start.purpose, &room.policy).map_err(GroupMemberAdmissionError::from)?;
        let Some(engine) = engine else {
            let reason = if room.members.iter().any(|member| {
                member.profile.member_id == start.member_id && member.profile.expert.is_some()
            }) {
                OfflineReason::ExpertUnavailable
            } else {
                OfflineReason::ModelUnavailable
            };
            return self.mark_member_offline(expected, at_ms, start.member_id, reason);
        };
        if let Some(lease) = &self.lease
            && (lease.verify().is_err() || engine.cwd != lease.workspace())
        {
            return Err(GroupDriverError::LeaseChanged);
        }
        let deadline = deadline
            .or_else(|| now.checked_add(Duration::from_millis(timeout_ms)))
            .ok_or(GroupCommandError::InvalidState(
                "group call deadline overflow",
            ))?;
        let id = start.call_id.clone();
        let retry_of = start.retry_of.clone();
        let rate_backoff = retry_of
            .as_ref()
            .and_then(|previous| self.retries.get(previous))
            .map_or(Duration::from_millis(250), |retry| retry.next_backoff);
        let budget = GroupAdmissionBudget {
            context_bytes: 512 * 1024,
            output_tokens: self.available_tokens(),
        };
        let admission = match self.coordinator.admit_member_owned(
            engine,
            expected,
            at_ms,
            start.clone(),
            budget,
            self.lease.as_ref(),
        ) {
            Err(GroupMemberAdmissionError::Worker(GroupMemberError::BudgetReached)) => {
                return if self.active.is_empty() {
                    self.pause(expected, at_ms, PauseReason::BudgetReached)
                } else {
                    Ok(self.idle(None))
                };
            }
            Err(GroupMemberAdmissionError::Worker(GroupMemberError::ModelUnavailable)) => {
                return self.mark_member_offline(
                    expected,
                    at_ms,
                    start.member_id,
                    OfflineReason::ModelUnavailable,
                );
            }
            Err(GroupMemberAdmissionError::Worker(GroupMemberError::ExpertUnavailable)) => {
                return self.mark_member_offline(
                    expected,
                    at_ms,
                    start.member_id,
                    OfflineReason::ExpertUnavailable,
                );
            }
            other => other?,
        };
        match admission {
            GroupMemberAdmission::Ready(mut worker) => {
                let reserve = u64::from(worker.output_reservation());
                if let Some(lease) = &self.lease {
                    worker.retain_session_lease(lease.clone());
                }
                worker.shorten_deadline(deadline);
                if self.reporting_window_ms().is_some()
                    && matches!(
                        start.purpose,
                        GroupCallPurpose::Proposal {}
                            | GroupCallPurpose::Review {}
                            | GroupCallPurpose::Ballot { .. }
                    )
                {
                    worker.use_chair_reporting_window();
                }
                if !start.purpose.is_side_work()
                    && !matches!(
                        start.purpose,
                        GroupCallPurpose::FloorBid { .. }
                            | GroupCallPurpose::Speak { .. }
                            | GroupCallPurpose::Converge { .. }
                    )
                    && let Some((generation, opened)) = self.phase_clock
                    && generation == start.snapshot.phase_generation
                {
                    let hard = opened
                        .checked_add(super::super::super::member_call::hard_window(timeout_ms))
                        .ok_or(GroupCommandError::InvalidState(
                            "group phase hard deadline overflow",
                        ))?;
                    worker.limit_hard_deadline(hard);
                }
                if matches!(start.purpose, GroupCallPurpose::Ballot { .. }) {
                    worker.enable_ballot_pulses(self.updates.clone());
                }
                if matches!(start.purpose, GroupCallPurpose::Proposal {})
                    && self.projection().room().is_some_and(|room| {
                        room.policy.model_auto_arbitration() && room.author == start.member_id
                    })
                {
                    worker.allow_chair_schedule(self.chair_schedule.clone());
                }
                let applied_direction = Arc::new(std::sync::atomic::AtomicU64::new(0));
                let directions = (start.purpose.supports_live_direction()
                    || start.purpose.is_consultation())
                .then(|| worker.enable_live_work(applied_direction.clone(), self.updates.clone()))
                .filter(|_| start.purpose.supports_live_direction());
                // Frozen phase snapshots omit instructions received since the original attempt.
                let mut direction_cursor = worker.receipt().identity.sequence();
                let mut previous = start.retry_of.as_ref();
                while let Some(call) = previous.and_then(|id| self.projection().call(id)) {
                    direction_cursor = call.started_sequence;
                    previous = call.start.retry_of.as_ref();
                }
                direction_cursor = direction_cursor.max(start.snapshot.input_event_watermark);
                let winding_down = worker.winding_down();
                let chair_check_in = worker.chair_check_in();
                let cancel = CancellationToken::new();
                self.futures
                    .push(super::super::worker::spawn(worker.run(cancel.clone())).boxed());
                self.active.insert(
                    id,
                    ActiveCall {
                        winding_down,
                        chair_check_in,
                        directions,
                        direction_cursor,
                        last_direction: 0,
                        applied_direction,
                        cancel,
                        reason: None,
                        reserve,
                        deadline,
                        rate_backoff,
                    },
                );
                self.deliver_directions();
                if let Some(previous) = retry_of {
                    self.retries.remove(&previous);
                }
                Ok(GroupDriverStep::Progress)
            }
            GroupMemberAdmission::Append(append) => self.record(append),
        }
    }

    pub(super) fn mark_member_offline(
        &mut self,
        expected: u64,
        at_ms: u64,
        member_id: GroupMemberId,
        reason: OfflineReason,
    ) -> Result<GroupDriverStep, GroupDriverError> {
        self.append(
            expected,
            at_ms,
            GroupEvent::MemberOffline(MemberOffline { member_id, reason }),
        )
    }

    pub(super) fn available_tokens(&self) -> Option<u64> {
        let room = self.projection().room().unwrap();
        // Without a product token limit only the model's own limits bound a call.
        let limit = room.budget.total_tokens?;
        let closing_reserve = if matches!(
            room.phase,
            GroupPhase::Proposing | GroupPhase::Reviewing | GroupPhase::Discussing
        ) {
            room.budget.closing_reserve_tokens().unwrap_or(0)
        } else {
            0
        };
        let used = room
            .usage
            .measured_tokens
            .saturating_add(room.usage.estimated_tokens);
        let committed = self
            .active
            .values()
            .fold(used, |total, call| total.saturating_add(call.reserve));
        Some(
            limit
                .saturating_sub(closing_reserve)
                .saturating_sub(committed),
        )
    }
}
