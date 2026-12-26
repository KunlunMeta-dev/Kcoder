//! Queue-head ownership is decided while the original task is locked.
use super::*;

impl AppState {
    /// Claim a persistent lease on the queue-head message, which remains queued until acknowledgement.
    pub fn claim_next_subagent_delivery(
        &self,
        id: &str,
        lease_timeout_seconds: u64,
        max_attempts: u32,
    ) -> anyhow::Result<AgentDeliveryClaimOutcome> {
        self.claim_eligible_subagent_delivery(id, lease_timeout_seconds, max_attempts, |_| Ok(true))
    }

    /// An active child may consume a message only for its own run. An empty
    /// result here means no immediately eligible message, not a closed queue.
    pub fn claim_live_subagent_delivery(
        &self,
        id: &str,
        lease_timeout_seconds: u64,
        max_attempts: u32,
        expected_run: Option<&kcoder_types::BackgroundRunKey>,
    ) -> anyhow::Result<AgentDeliveryClaimOutcome> {
        self.claim_eligible_subagent_delivery(id, lease_timeout_seconds, max_attempts, |task| {
            if let Some(run) = expected_run {
                anyhow::ensure!(
                    task.background_run.as_ref() == Some(run),
                    "subagent_run_changed"
                );
            }
            // Pause and halt win at the next safe boundary. Do not consume a
            // durable follow-up while that decision is waiting to be applied.
            Ok(task.control.run_mode == AgentRunMode::Running
                && task.accepting_subagent_messages
                && matches!(task.status, TaskStatus::Running | TaskStatus::Pending))
        })
    }

    fn claim_eligible_subagent_delivery(
        &self,
        id: &str,
        lease_timeout_seconds: u64,
        max_attempts: u32,
        eligible: impl FnOnce(&Task) -> anyhow::Result<bool>,
    ) -> anyhow::Result<AgentDeliveryClaimOutcome> {
        let outcome = self.transact_task(id, |task| {
            if !eligible(task)? {
                return Ok((AgentDeliveryClaimOutcome::Empty, false));
            }
            task.migrate_legacy_pending_messages();
            if task.has_delivery_queue_migration_conflict() {
                anyhow::bail!(
                    "sub-agent {id} contains both legacy and reliable message queues; refusing to claim"
                );
            }
            let now = now_millis();
            let mut recovered_expired_lease = false;
            let Some(message) = task.message_queue.first_mut() else {
                return Ok((AgentDeliveryClaimOutcome::Empty, recovered_expired_lease));
            };
            match message.status {
                AgentMessageStatus::Blocked => {
                    return Ok((
                        AgentDeliveryClaimOutcome::Blocked {
                            message_id: message.message_id.clone(),
                            attempts: message.attempts,
                            last_error: message.last_error.clone(),
                        },
                        recovered_expired_lease,
                    ));
                }
                AgentMessageStatus::Leased => {
                    let Some(lease) = message.lease.as_ref() else {
                        anyhow::bail!(
                            "sub-agent delivery {} is leased without lease metadata",
                            message.message_id
                        );
                    };
                    if lease.expires_at_ms > now {
                        return Ok((
                            AgentDeliveryClaimOutcome::Busy {
                                message_id: message.message_id.clone(),
                                expires_at_ms: lease.expires_at_ms,
                            },
                            recovered_expired_lease,
                        ));
                    }
                    message.status = AgentMessageStatus::Queued;
                    message.lease = None;
                    recovered_expired_lease = true;
                }
                AgentMessageStatus::Queued => {}
                AgentMessageStatus::Acknowledged | AgentMessageStatus::DeadLetter => {
                    anyhow::bail!(
                        "terminal delivery {} remained at the active queue head",
                        message.message_id
                    );
                }
            }
            let max_attempts = max_attempts.max(1);
            if message.attempts >= max_attempts {
                message.status = AgentMessageStatus::Blocked;
                message.updated_at_ms = now;
                return Ok((
                    AgentDeliveryClaimOutcome::Blocked {
                        message_id: message.message_id.clone(),
                        attempts: message.attempts,
                        last_error: message.last_error.clone(),
                    },
                    recovered_expired_lease,
                ));
            }
            let lease_id = format!("lease-{}", uuid::Uuid::new_v4());
            let expires_at_ms = now.saturating_add(lease_timeout_seconds.saturating_mul(1_000));
            message.status = AgentMessageStatus::Leased;
            message.attempts = message.attempts.saturating_add(1);
            message.updated_at_ms = now;
            message.lease = Some(AgentMessageLease {
                lease_id: lease_id.clone(),
                run_started_at_ms: now,
                expires_at_ms,
            });
            task.updated_at_ms = now;
            Ok((
                AgentDeliveryClaimOutcome::Claimed(AgentDeliveryClaim {
                    message_id: message.message_id.clone(),
                    lease_id,
                    body: message.body.clone(),
                    attempts: message.attempts,
                    transcript_anchor: message.transcript_anchor.clone(),
                }),
                recovered_expired_lease,
            ))
        })?;
        let (outcome, recovered_expired_lease) = outcome
            .ok_or_else(|| anyhow::anyhow!("sub-agent {id} disappeared before delivery claim"))?;
        if let AgentDeliveryClaimOutcome::Claimed(claim) = &outcome {
            let task = self.task(id);
            if recovered_expired_lease {
                self.record_orchestrate_runtime_event_after_commit(
                    "message_requeued",
                    task.as_ref()
                        .and_then(|task| task.orchestrate_work_id.as_deref()),
                    None,
                    Some(id),
                    Some(&claim.message_id),
                    serde_json::json!({"source": "lease_expired"}),
                );
            }
            self.record_orchestrate_runtime_event_after_commit(
                "message_leased",
                task.as_ref()
                    .and_then(|task| task.orchestrate_work_id.as_deref()),
                None,
                Some(id),
                Some(&claim.message_id),
                serde_json::json!({"attempts": claim.attempts}),
            );
        }
        Ok(outcome)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_current_running_child_can_lease_its_follow_up() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let state = AppState::new(dir.path());
        let id = "attached-child";
        let mut task = Task::new(id, "attached worker");
        task.kind = TaskKind::Subagent;
        task.status = TaskStatus::Running;
        task.parent_session_id = Some(state.session_id());
        task.managed = true;
        let run = state.start_background_task_run(task)?;
        let message = state
            .enqueue_subagent_delivery(id, "current child")?
            .unwrap();
        let mut stale = run.clone();
        stale.run_id = uuid::Uuid::new_v4().to_string();
        assert!(
            state
                .claim_live_subagent_delivery(id, 120, 8, Some(&stale))
                .is_err()
        );
        assert_eq!(state.task(id).unwrap().message_queue[0].attempts, 0);
        let outcome = state.claim_live_subagent_delivery(id, 120, 8, Some(&run))?;
        assert!(
            matches!(outcome, AgentDeliveryClaimOutcome::Claimed(claim) if claim.message_id == message.message_id && claim.attempts == 1)
        );
        Ok(())
    }

    #[test]
    fn pause_and_halt_take_priority_over_new_live_message_leases() -> anyhow::Result<()> {
        for action in [AgentControlAction::Pause, AgentControlAction::Halt] {
            let dir = tempfile::tempdir()?;
            let state = AppState::new(dir.path());
            let id = "original";
            let mut task = Task::new(id, "original worker");
            task.kind = TaskKind::Subagent;
            task.status = TaskStatus::Running;
            task.parent_session_id = Some(state.session_id());
            task.managed = true;
            let run = state.start_background_task_run(task)?;
            let message = state
                .enqueue_subagent_delivery(id, "still queued")?
                .unwrap();
            state.request_agent_control(
                id,
                &state.session_id(),
                action,
                0,
                "stop at boundary",
                &[],
                None,
            )?;
            assert!(matches!(
                state.claim_live_subagent_delivery(id, 120, 8, Some(&run))?,
                AgentDeliveryClaimOutcome::Empty
            ));
            let task = state.task(id).unwrap();
            assert_eq!(task.message_queue.len(), 1);
            assert_eq!(task.message_queue[0].message_id, message.message_id);
            assert_eq!(task.message_queue[0].attempts, 0);
            assert!(task.message_queue[0].lease.is_none());
        }
        Ok(())
    }
}
