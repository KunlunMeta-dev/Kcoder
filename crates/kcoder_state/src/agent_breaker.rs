use super::*;
use kcoder_config::OrchestrateBreakerSettings;

impl AppState {
    /// The manager must first prove that this paused run has no live cleanup owner.
    pub fn cancel_paused_subagent_run(
        &self,
        expected: &kcoder_types::BackgroundRunKey,
    ) -> anyhow::Result<bool> {
        anyhow::ensure!(
            expected.parent_session_id == self.session_id(),
            "agent_stop_identity_conflict"
        );
        Ok(self
            .transact_task(&expected.agent_id, |task| {
                anyhow::ensure!(
                    task.managed
                        && task.kind == TaskKind::Subagent
                        && task.parent_session_id.as_deref()
                            == Some(expected.parent_session_id.as_str())
                        && task.background_run.as_ref() == Some(expected),
                    "agent_stop_identity_conflict"
                );
                if task.status != TaskStatus::Paused {
                    return Ok(false);
                }
                let record = task
                    .background_runs
                    .iter()
                    .find(|record| &record.key == expected)
                    .context("agent_stop_original_run_missing")?;
                anyhow::ensure!(
                    !record.imported_history && record.terminal.is_none(),
                    "agent_stop_original_run_unavailable"
                );
                task.migrate_legacy_pending_messages();
                anyhow::ensure!(
                    !task.has_delivery_queue_migration_conflict(),
                    "agent_stop_queue_conflict"
                );
                let now = now_millis();
                for mut message in task.message_queue.drain(..) {
                    message.status = AgentMessageStatus::DeadLetter;
                    message.lease = None;
                    message.last_error = Some("paused member cancelled by user".into());
                    message.updated_at_ms = now;
                    for receipt in task
                        .command_receipts
                        .iter_mut()
                        .filter(|receipt| receipt.message_id == message.message_id)
                    {
                        receipt.status = AgentMessageStatus::DeadLetter;
                    }
                    task.dead_letter_messages.push(message);
                }
                task.status = TaskStatus::Cancelled;
                task.accepting_subagent_messages = false;
                task.output = Some("cancelled by user".into());
                task.updated_at_ms = now;
                let record = task
                    .background_runs
                    .iter_mut()
                    .find(|record| &record.key == expected)
                    .context("agent_stop_original_run_missing")?;
                record.status = TaskStatus::Cancelled;
                record.record_terminal(
                    kcoder_types::BackgroundEventIdentity::terminal(expected.clone()),
                    now,
                );
                record.output_snapshot = task.output.clone();
                record.output_path = None;
                record.delivery = task.delivery;
                Ok(true)
            })?
            .unwrap_or(false))
    }

    /// Confirm a joined stop through the reliable atomic task writer. A cached
    /// Cancelled status alone cannot prove that cleanup survived persistence.
    pub fn confirm_stopped_subagent_run(
        &self,
        expected: &kcoder_types::BackgroundRunKey,
    ) -> anyhow::Result<()> {
        anyhow::ensure!(
            expected.parent_session_id == self.session_id(),
            "agent_stop_identity_conflict"
        );
        self.transact_task(&expected.agent_id, |task| {
            anyhow::ensure!(
                task.kind == TaskKind::Subagent
                    && task.parent_session_id.as_deref()
                        == Some(expected.parent_session_id.as_str())
                    && task.background_run.as_ref() == Some(expected),
                "agent_stop_identity_conflict"
            );
            anyhow::ensure!(
                task.status == TaskStatus::Cancelled
                    && !task.accepting_subagent_messages
                    && task.message_queue.is_empty()
                    && task.pending_messages.is_empty(),
                "agent_stop_cleanup_unconfirmed"
            );
            Ok(())
        })?
        .context("agent disappeared after cancellation")
    }
}

impl AppState {
    /// Record a hashed tool action; raw tool input never enters circuit-breaker state.
    pub fn record_agent_action_signal(&self, id: &str, fingerprint: &str) -> anyhow::Result<bool> {
        let fingerprint = fingerprint.to_string();
        let result = self.transact_task(id, |task| {
            if task.kind != TaskKind::Subagent {
                return Ok(false);
            }
            if task.breaker.last_action_fingerprint.as_deref() == Some(fingerprint.as_str()) {
                task.breaker.repeated_action_count =
                    task.breaker.repeated_action_count.saturating_add(1);
            } else {
                task.breaker.last_action_fingerprint = Some(fingerprint);
                task.breaker.repeated_action_count = 1;
            }
            task.breaker.signal_sequence = task.breaker.signal_sequence.saturating_add(1);
            task.updated_at_ms = now_millis();
            Ok(true)
        })?;
        Ok(result.unwrap_or(false))
    }

    /// Record a hashed tool result and runtime error; only a new structured result resets the no-progress count.
    pub fn record_agent_result_signal(
        &self,
        id: &str,
        fingerprint: &str,
        is_error: bool,
    ) -> anyhow::Result<bool> {
        let fingerprint = fingerprint.to_string();
        let result = self.transact_task(id, |task| {
            if task.kind != TaskKind::Subagent {
                return Ok(false);
            }
            let changed =
                task.breaker.last_tool_result_fingerprint.as_deref() != Some(fingerprint.as_str());
            task.breaker.last_tool_result_fingerprint = Some(fingerprint.clone());
            if is_error {
                task.breaker.consecutive_runtime_errors =
                    task.breaker.consecutive_runtime_errors.saturating_add(1);
                task.breaker.no_progress_rounds = task.breaker.no_progress_rounds.saturating_add(1);
            } else if changed {
                task.breaker.consecutive_runtime_errors = 0;
                task.breaker.no_progress_rounds = 0;
                task.breaker.repeated_action_count = 0;
                task.breaker.last_progress_fingerprint = Some(fingerprint);
                if matches!(
                    task.breaker.stage,
                    BreakerStage::Steered | BreakerStage::Constrained
                ) {
                    task.breaker.stage = BreakerStage::Healthy;
                    task.breaker.reason_codes.clear();
                    task.breaker.tool_gate.clear();
                    task.control.pending_steer = None;
                    task.breaker.last_transition_at_ms = now_millis();
                }
            } else {
                task.breaker.consecutive_runtime_errors = 0;
                task.breaker.no_progress_rounds = task.breaker.no_progress_rounds.saturating_add(1);
            }
            task.breaker.signal_sequence = task.breaker.signal_sequence.saturating_add(1);
            task.updated_at_ms = now_millis();
            Ok(true)
        })?;
        Ok(result.unwrap_or(false))
    }

    /// Evaluate each new signal at most once per provider/tool boundary.
    pub fn evaluate_agent_breaker(
        &self,
        id: &str,
        settings: &OrchestrateBreakerSettings,
    ) -> anyhow::Result<Option<BreakerDecision>> {
        if !settings.enabled {
            return Ok(None);
        }
        let result = self.transact_task(id, |task| {
            if task.kind != TaskKind::Subagent
                || task.breaker.signal_sequence <= task.breaker.last_evaluated_signal_sequence
            {
                return Ok(None);
            }
            task.breaker.last_evaluated_signal_sequence = task.breaker.signal_sequence;
            let mut reasons = Vec::new();
            if task.breaker.repeated_action_count >= settings.repeated_action_threshold {
                reasons.push("repeated_action_threshold".to_string());
            }
            if task.breaker.consecutive_runtime_errors >= settings.consecutive_error_threshold {
                reasons.push("consecutive_runtime_error_threshold".to_string());
            }
            if task.breaker.no_progress_rounds >= settings.no_progress_rounds {
                reasons.push("no_progress_threshold".to_string());
            }
            if reasons.is_empty() {
                return Ok(None);
            }
            let previous_stage = task.breaker.stage;
            let mut stage = match previous_stage {
                BreakerStage::Healthy => BreakerStage::Steered,
                BreakerStage::Steered => BreakerStage::Constrained,
                BreakerStage::Constrained => BreakerStage::Paused,
                BreakerStage::Paused if settings.hard_stop => BreakerStage::Halted,
                BreakerStage::Paused => BreakerStage::Paused,
                BreakerStage::Halted => BreakerStage::Halted,
            };
            let safe_gate = if stage == BreakerStage::Constrained {
                breaker_safe_tool_gate(task)
            } else {
                Vec::new()
            };
    // An empty gate means no extra restriction in the engine, so pause when a safe subset cannot be formed.
            if stage == BreakerStage::Constrained && safe_gate.is_empty() {
                stage = BreakerStage::Paused;
                reasons.push("no_safe_tool_subset".to_string());
            }
            if stage == previous_stage {
                return Ok(None);
            }
            let now = now_millis();
            task.breaker.stage = stage;
            task.breaker.reason_codes = reasons.clone();
            task.breaker.last_transition_at_ms = now;
            match stage {
                BreakerStage::Steered | BreakerStage::Constrained => {
                    if stage == BreakerStage::Constrained {
                        task.breaker.tool_gate = safe_gate;
                    }
                    let steer_id = format!("steer-{}", uuid::Uuid::new_v4());
                    task.control.pending_steer = Some(PendingSteer {
                        steer_id,
                        source: "breaker".to_string(),
                        message: format!(
                            "Runtime detected {}; change strategy and produce a new structured progress signal before repeating the same action.",
                            reasons.join(", ")
                        ),
                        created_at_ms: now,
                    });
                }
                BreakerStage::Paused => {
                    if task.control.run_mode == AgentRunMode::Running {
                        task.control.run_mode = AgentRunMode::PauseRequested;
                        task.control.revision = task.control.revision.saturating_add(1);
                        task.control.updated_at_ms = now;
                    }
                }
                BreakerStage::Halted => {
                    if matches!(
                        task.control.run_mode,
                        AgentRunMode::Running
                            | AgentRunMode::PauseRequested
                            | AgentRunMode::Paused
                    ) {
                        task.control.run_mode = AgentRunMode::HaltRequested;
                        task.control.revision = task.control.revision.saturating_add(1);
                        task.control.updated_at_ms = now;
                    }
                }
                BreakerStage::Healthy => {}
            }
            task.updated_at_ms = now;
            Ok(Some(BreakerDecision {
                agent_id: id.to_string(),
                previous_stage,
                stage,
                reason_codes: reasons,
                signal_sequence: task.breaker.signal_sequence,
            }))
        })?;
        let decision = result.flatten();
        if let Some(decision) = decision.as_ref() {
            let task = self.task(id);
            self.record_orchestrate_runtime_event_after_commit(
                "breaker_transition",
                task.as_ref()
                    .and_then(|task| task.orchestrate_work_id.as_deref()),
                None,
                Some(id),
                None,
                serde_json::json!({
                    "from": format!("{:?}", decision.previous_stage).to_ascii_lowercase(),
                    "to": format!("{:?}", decision.stage).to_ascii_lowercase(),
                    "reason_codes": decision.reason_codes,
                    "signal_sequence": decision.signal_sequence,
                }),
            );
        }
        Ok(decision)
    }

    pub fn pending_agent_steer(&self, id: &str) -> Option<PendingSteer> {
        self.task(id)?.control.pending_steer
    }

    pub fn acknowledge_agent_steer(&self, id: &str, steer_id: &str) -> anyhow::Result<bool> {
        let result = self.transact_task(id, |task| {
            if task
                .control
                .pending_steer
                .as_ref()
                .map(|steer| steer.steer_id.as_str())
                != Some(steer_id)
            {
                return Ok(false);
            }
            task.control.pending_steer = None;
            task.control.updated_at_ms = now_millis();
            task.updated_at_ms = task.control.updated_at_ms;
            Ok(true)
        })?;
        Ok(result.unwrap_or(false))
    }
}

fn breaker_safe_tool_gate(task: &Task) -> Vec<String> {
    const SAFE_TOOLS: &[&str] = &[
        "read",
        "grep",
        "glob",
        "agentfleet",
        "planprogress",
        "taskoutput",
        "wait",
    ];
    let base = if task.control.tool_gate.is_empty() {
        &task.resolved_tool_allowlist
    } else {
        &task.control.tool_gate
    };
    let mut tools = base
        .iter()
        .filter(|tool| {
            SAFE_TOOLS
                .iter()
                .any(|safe| tool.to_ascii_lowercase() == *safe)
        })
        .cloned()
        .collect::<Vec<_>>();
    tools.sort();
    tools.dedup();
    tools
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_paused_stop_retains_queue_evidence_and_original_terminal_in_one_transaction() {
        let root = tempfile::tempdir().unwrap();
        let state = AppState::new(root.path());
        state.with_history_path(root.path().join("parent.jsonl"));
        let mut task = Task::new("paused-member", "Owned paused member");
        task.kind = TaskKind::Subagent;
        task.managed = true;
        task.parent_session_id = Some(state.session_id());
        let run = state.start_background_task_run(task).unwrap();
        let queued = state
            .enqueue_subagent_delivery_for_run(
                &run.agent_id,
                "pending instruction",
                Some("cmd:0:paused"),
                Some(&run),
            )
            .unwrap()
            .unwrap();
        state.update_task(&run.agent_id, |task| task.status = TaskStatus::Paused);
        let before = serde_json::to_value(state.task(&run.agent_id).unwrap()).unwrap();
        let mut foreign = run.clone();
        foreign.run_id = "another-run".into();
        assert!(state.cancel_paused_subagent_run(&foreign).is_err());
        assert_eq!(
            serde_json::to_value(state.task(&run.agent_id).unwrap()).unwrap(),
            before
        );
        assert!(state.cancel_paused_subagent_run(&run).unwrap());
        state.confirm_stopped_subagent_run(&run).unwrap();
        let stopped = state.task(&run.agent_id).unwrap();
        assert_eq!(stopped.background_run.as_ref(), Some(&run));
        assert_eq!(
            stopped.dead_letter_messages[0].message_id,
            queued.message_id
        );
        assert_eq!(
            state
                .subagent_command_receipt(&run.agent_id, "cmd:0:paused")
                .unwrap()
                .unwrap()
                .status,
            AgentMessageStatus::DeadLetter
        );
        let terminal = state.background_run_record(&run).unwrap();
        assert_eq!(terminal.status, TaskStatus::Cancelled);
        assert_eq!(
            terminal.terminal,
            Some(kcoder_types::BackgroundEventIdentity::terminal(run.clone()))
        );
        assert!(!state.cancel_paused_subagent_run(&run).unwrap());
    }

    #[test]
    fn stopped_run_confirmation_requires_matching_identity_and_retained_queue_cleanup() {
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::new(temp.path());
        state.with_history_path(temp.path().join("session.jsonl"));
        let mut task = Task::new("confirm-stop", "controlled stop");
        task.kind = TaskKind::Subagent;
        task.parent_session_id = Some(state.session_id());
        state.upsert_task(task);
        let run = state.begin_background_run("confirm-stop").unwrap();
        state
            .enqueue_subagent_delivery_with_client_id(
                "confirm-stop",
                "pending",
                Some("cmd:0:pending"),
            )
            .unwrap();
        state.update_task("confirm-stop", |task| task.status = TaskStatus::Cancelled);
        assert!(state.confirm_stopped_subagent_run(&run).is_err());
        state
            .dead_letter_subagent_deliveries_on_close("confirm-stop", "cancelled by user")
            .unwrap();
        assert!(state.confirm_stopped_subagent_run(&run).is_ok());
        let wrong = kcoder_types::BackgroundRunKey {
            run_id: "another-run".into(),
            ..run.clone()
        };
        assert!(state.confirm_stopped_subagent_run(&wrong).is_err());
        state.write_inner().history_write_fault = Some("cleanup outcome unknown".into());
        assert!(state.confirm_stopped_subagent_run(&run).is_err());
    }

    fn task(state: &AppState) -> Task {
        let mut task = Task::new("agent-breaker", "breaker test");
        task.kind = TaskKind::Subagent;
        task.managed = true;
        task.status = TaskStatus::Running;
        task.parent_session_id = Some(state.session_id());
        task.resolved_tool_allowlist = vec!["read".to_string(), "bash".to_string()];
        task
    }

    #[test]
    fn breaker_escalates_once_per_new_signal_and_progress_recovers() {
        let state = AppState::new("/tmp/kcoder-breaker");
        state.upsert_task(task(&state));
        let settings = OrchestrateBreakerSettings {
            enabled: true,
            hard_stop: false,
            repeated_action_threshold: 2,
            consecutive_error_threshold: 2,
            no_progress_rounds: 2,
        };
        state
            .record_agent_action_signal("agent-breaker", "same")
            .unwrap();
        state
            .record_agent_action_signal("agent-breaker", "same")
            .unwrap();
        let first = state
            .evaluate_agent_breaker("agent-breaker", &settings)
            .unwrap()
            .unwrap();
        assert_eq!(first.stage, BreakerStage::Steered);
        assert!(
            state
                .evaluate_agent_breaker("agent-breaker", &settings)
                .unwrap()
                .is_none()
        );
        state
            .record_agent_result_signal("agent-breaker", "new-result", false)
            .unwrap();
        let task = state.task("agent-breaker").unwrap();
        assert_eq!(task.breaker.stage, BreakerStage::Healthy);
        assert_eq!(task.breaker.no_progress_rounds, 0);
    }

    #[test]
    fn breaker_constrains_to_safe_spawn_subset_then_pauses_without_hard_stop() {
        let state = AppState::new("/tmp/kcoder-breaker-escalation");
        state.upsert_task(task(&state));
        let settings = OrchestrateBreakerSettings {
            enabled: true,
            hard_stop: false,
            repeated_action_threshold: 2,
            consecutive_error_threshold: 99,
            no_progress_rounds: 99,
        };
        for expected in [BreakerStage::Steered, BreakerStage::Constrained] {
            state
                .record_agent_action_signal("agent-breaker", "same")
                .unwrap();
            state
                .record_agent_action_signal("agent-breaker", "same")
                .unwrap();
            let decision = state
                .evaluate_agent_breaker("agent-breaker", &settings)
                .unwrap()
                .unwrap();
            assert_eq!(decision.stage, expected);
        }
        let constrained = state.task("agent-breaker").unwrap();
        assert_eq!(constrained.breaker.tool_gate, ["read"]);

        state
            .record_agent_action_signal("agent-breaker", "same")
            .unwrap();
        let paused = state
            .evaluate_agent_breaker("agent-breaker", &settings)
            .unwrap()
            .unwrap();
        assert_eq!(paused.stage, BreakerStage::Paused);
        assert_eq!(
            state.task("agent-breaker").unwrap().control.run_mode,
            AgentRunMode::PauseRequested
        );
        state
            .record_agent_action_signal("agent-breaker", "same")
            .unwrap();
        assert!(
            state
                .evaluate_agent_breaker("agent-breaker", &settings)
                .unwrap()
                .is_none()
        );
        assert_ne!(
            state.task("agent-breaker").unwrap().breaker.stage,
            BreakerStage::Halted
        );
    }

    #[test]
    fn changed_actions_do_not_accumulate_and_repeated_results_count_no_progress() {
        let state = AppState::new("/tmp/kcoder-breaker-progress");
        state.upsert_task(task(&state));
        state
            .record_agent_action_signal("agent-breaker", "action-a")
            .unwrap();
        state
            .record_agent_action_signal("agent-breaker", "action-b")
            .unwrap();
        assert_eq!(
            state
                .task("agent-breaker")
                .unwrap()
                .breaker
                .repeated_action_count,
            1
        );
        for _ in 0..3 {
            state
                .record_agent_result_signal("agent-breaker", "same-result", false)
                .unwrap();
        }
        let settings = OrchestrateBreakerSettings {
            enabled: true,
            hard_stop: false,
            repeated_action_threshold: 99,
            consecutive_error_threshold: 99,
            no_progress_rounds: 2,
        };
        let decision = state
            .evaluate_agent_breaker("agent-breaker", &settings)
            .unwrap()
            .unwrap();
        assert_eq!(decision.stage, BreakerStage::Steered);
        assert_eq!(decision.reason_codes, ["no_progress_threshold"]);
    }

    #[test]
    fn explicit_resume_resets_a_breaker_pause_without_clearing_manual_gate() {
        let state = AppState::new("/tmp/kcoder-breaker-resume");
        let mut task = task(&state);
        task.status = TaskStatus::Paused;
        task.control.run_mode = AgentRunMode::Paused;
        task.control.tool_gate = vec!["read".to_string()];
        task.breaker.stage = BreakerStage::Paused;
        task.breaker.tool_gate = vec!["read".to_string()];
        task.breaker.repeated_action_count = 9;
        task.breaker.no_progress_rounds = 9;
        state.upsert_task(task);

        state
            .request_agent_control(
                "agent-breaker",
                &state.session_id(),
                AgentControlAction::Resume,
                0,
                "operator reviewed the pause",
                &[],
                None,
            )
            .unwrap();

        let task = state.task("agent-breaker").unwrap();
        assert_eq!(task.breaker.stage, BreakerStage::Healthy);
        assert_eq!(task.breaker.repeated_action_count, 0);
        assert_eq!(task.breaker.no_progress_rounds, 0);
        assert!(task.breaker.tool_gate.is_empty());
        assert_eq!(task.control.tool_gate, ["read"]);
    }
}
