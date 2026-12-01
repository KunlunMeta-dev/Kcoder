//! Confirmed-prefix restart work. The host must acquire the session lease
//! and account for the former host's workers before opening recovery.
use super::{GroupCommandError, GroupCoordinator, commands};
use kcoder_state::group_chat::{GroupAppendOutcome, GroupEventIdentity, GroupReconciliation};
use kcoder_types::group_chat::{
    CallSettled, FloorRevokeReason, FloorRevoked, GroupCallCancelReason, GroupCallOutcome,
    GroupCallUsage, GroupEvent, GroupPhase, GroupResponseEffect, PauseReason, Paused,
    QuietCancelReason, QuietCancelled,
};

/// An owned room that cannot dispatch or accept commands until recovery
/// reaches a clean confirmed prefix. An existing user pause stays in force.
pub struct GroupRecovery {
    coordinator: GroupCoordinator,
    pending: Option<GroupEventIdentity>,
    ready: bool,
}

#[derive(Debug)]
#[must_use]
pub enum GroupRecoveryStep {
    /// An earlier append's result. Only a committed or absent answer permits
    /// continuing. Unresolved evidence stays available for repair/diagnosis.
    Reconciled(GroupReconciliation),
    /// A recovery row, with the original identity if its outcome is unknown.
    Append(GroupAppendOutcome),
    Ready,
}

impl GroupRecovery {
    /// The caller has fenced the previous host and owns the session lease.
    /// The log lock alone cannot prove that no model call is still running.
    pub fn after_host_exit(coordinator: GroupCoordinator) -> Self {
        Self {
            coordinator,
            pending: None,
            ready: false,
        }
    }

    pub fn step(&mut self, at_ms: u64) -> Result<GroupRecoveryStep, GroupCommandError> {
        self.ready = false;
        let report = self.coordinator.refresh()?;
        if let Some(identity) = self.pending.clone().or_else(|| {
            report
                .log
                .pending
                .as_ref()
                .map(|pending| pending.identity.clone())
        }) {
            self.pending = Some(identity.clone());
            let outcome = self.coordinator.reconcile(&identity)?;
            if matches!(
                outcome,
                GroupReconciliation::Committed(_) | GroupReconciliation::Absent { .. }
            ) {
                self.pending = None;
            }
            return Ok(GroupRecoveryStep::Reconciled(outcome));
        }
        let expected = report.log.last_sequence;
        commands::check_current(&report, expected)?;
        let projection = self.coordinator.projection();
        let room = projection
            .room()
            .ok_or(GroupCommandError::InvalidState("group room is missing"))?;
        let unfinished = projection.unresolved_calls().next();
        let terminal = matches!(room.phase, GroupPhase::Closed | GroupPhase::Finalized);
        let never_started = room.phase == GroupPhase::Configuring
            && unfinished.is_none()
            && room.floor.holder.is_none()
            && room.floor.quiet.is_none();
        let event = if !terminal && !never_started && room.paused.is_none() {
            // Fence dispatch before settling anything. A crash after this
            // write leaves the room paused at a replayable prefix.
            GroupEvent::Paused(Paused {
                reason: PauseReason::HostRestarted,
            })
        } else if let Some(call) = unfinished {
            GroupEvent::CallSettled(CallSettled {
                call_id: call.start.call_id.clone(),
                member_id: call.start.member_id.clone(),
                purpose: call.start.purpose.clone(),
                outcome: GroupCallOutcome::Cancelled,
                submission: None,
                evidence_checks: Vec::new(),
                cancel_reason: Some(if room.phase == GroupPhase::Closed {
                    GroupCallCancelReason::RoomClosed
                } else if Some(call.start.snapshot.phase_generation)
                    == projection.abandoned_phase_generation()
                {
                    GroupCallCancelReason::StepAbandoned
                } else if projection.author_handoff_invalidates(call) {
                    GroupCallCancelReason::AuthorChanged
                } else {
                    GroupCallCancelReason::HostRestarted
                }),
                provider_failure: None,
                response_effect: Some(GroupResponseEffect::NotCounted),
                usage: GroupCallUsage::Unknown {},
                duration_ms: None,
            })
        } else if let Some(grant) = &room.floor.holder {
            GroupEvent::FloorRevoked(FloorRevoked {
                token: grant.token.clone(),
                member_id: grant.member_id.clone(),
                reason: FloorRevokeReason::HostRestarted,
            })
        } else if !terminal && room.floor.quiet.is_some() {
            // The previous process's monotonic deadline cannot be resumed.
            GroupEvent::QuietCancelled(QuietCancelled {
                round_sequence: room.floor.round_sequence,
                reason: QuietCancelReason::UserAction,
            })
        } else {
            self.ready = true;
            return Ok(GroupRecoveryStep::Ready);
        };
        let append = self.coordinator.writer.append(expected, at_ms, event)?;
        self.pending = match &append {
            GroupAppendOutcome::IntentUnconfirmed { identity } => Some(identity.clone()),
            GroupAppendOutcome::Uncertain(uncertain) => Some(uncertain.pending.identity.clone()),
            _ => None,
        };
        Ok(GroupRecoveryStep::Append(append))
    }

    pub fn finish(self) -> Result<GroupCoordinator, GroupCommandError> {
        if self.ready {
            Ok(self.coordinator)
        } else {
            Err(GroupCommandError::InvalidState(
                "group recovery is incomplete",
            ))
        }
    }
}
