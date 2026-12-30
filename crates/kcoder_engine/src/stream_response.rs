//! Stream response within the shared engine ownership boundary.

use super::*;
use futures::FutureExt;
use tool_argument_recovery::ToolArgumentFailure;
mod child_output;
mod image_recovery;
mod preflight;
use preflight::context_preflight_failure;
mod text_recovery;
mod timing;
use timing::{trace_desktop_model, trace_model_latency, trace_tool_latency};
mod unavailable_tool_recovery;
use unavailable_tool_recovery::{Action as UnavailableToolAction, UnavailableToolRecovery};

pub(super) struct HostTurn<'a> {
    id: &'a str,
    user_input: Option<String>,
}

impl QueryEngine {
    pub(super) fn run_turn_stream_with_cancel_and_max_turns<'a>(
        &self,
        prompt: &'a dyn PermissionPrompt,
        cancel_token: CancellationToken,
        max_turns: usize,
        finish_reminder: Option<SubagentFinishReminder>,
        prepared_steer_session: Option<TurnSteerSession>,
    ) -> Pin<Box<dyn Stream<Item = EngineEvent> + Send + 'a>> {
        Box::pin(
            self.run_native_turn_stream_with_cancel_and_max_turns(
                prompt,
                cancel_token,
                max_turns,
                finish_reminder,
                prepared_steer_session,
                None,
            )
            .map(crate::integrations::core::NativeEngineEventFrame::into_event),
        )
    }

    /// Run an automatic host turn using its server-allocated projection ID as the
    /// canonical attempt's turn ID. Existing accepted attempts must still match.
    pub fn run_turn_stream_for_turn<'a>(
        &self,
        prompt: &'a dyn PermissionPrompt,
        turn_id: &str,
    ) -> Pin<Box<dyn Stream<Item = EngineEvent> + Send + 'a>> {
        self.run_host_turn(
            prompt,
            HostTurn {
                id: turn_id,
                user_input: None,
            },
        )
    }

    /// Commit a scheduled, visible input after this host turn's independent
    /// attempt is accepted. Runtime notices and native inputs use their own paths.
    pub fn run_turn_stream_for_turn_with_user_input<'a>(
        &self,
        prompt: &'a dyn PermissionPrompt,
        turn_id: &str,
        input: String,
    ) -> Pin<Box<dyn Stream<Item = EngineEvent> + Send + 'a>> {
        self.run_host_turn(
            prompt,
            HostTurn {
                id: turn_id,
                user_input: Some(input),
            },
        )
    }

    fn run_host_turn<'a>(
        &self,
        prompt: &'a dyn PermissionPrompt,
        turn: HostTurn<'_>,
    ) -> Pin<Box<dyn Stream<Item = EngineEvent> + Send + 'a>> {
        Box::pin(
            self.run_native_turn_stream_with_cancel_and_max_turns(
                prompt,
                self.cancel_token.clone(),
                MAX_AGENT_TURNS,
                None,
                None,
                Some(turn),
            )
            .map(crate::integrations::core::NativeEngineEventFrame::into_event),
        )
    }

    // Keep the stream implementation in Engine for every host permission prompt.
    pub(super) fn run_native_turn_stream_with_cancel_and_max_turns<'a>(
        &self,
        prompt: &'a dyn PermissionPrompt,
        cancel_token: CancellationToken,
        max_turns: usize,
        finish_reminder: Option<SubagentFinishReminder>,
        prepared_steer_session: Option<TurnSteerSession>,
        host_turn: Option<HostTurn<'_>>,
    ) -> Pin<Box<dyn Stream<Item = crate::integrations::core::NativeEngineEventFrame> + Send + 'a>>
    {
        let mut engine = self.clone().with_cancel_token(cancel_token);
        let batch_child_output = finish_reminder.is_some()
            && engine
                .native_tool_authorization
                .as_ref()
                .is_some_and(|guard| guard.accepts_model_output_batch());
        let is_main_thread = finish_reminder.is_none() && engine.subagent_system_prompt.is_none();
        let prepared_owner = crate::stream_owner::StreamOwner::prepare_for_turn(
            &engine,
            is_main_thread,
            host_turn.as_ref().map(|turn| turn.id),
        )
        .and_then(|owner| match host_turn.and_then(|turn| turn.user_input) {
            Some(input) => Ok(Some(
                owner
                    .context("automatic_input_owner_unavailable")?
                    .with_initial_user_input(input),
            )),
            None => Ok(owner),
        });
        let moa_turn = if finish_reminder.is_none() {
            engine.take_moa_for_next_turn()
        } else {
            None
        };
        let turn_steer_session = if is_main_thread {
            prepared_steer_session.or_else(|| engine.begin_turn_steering())
        } else {
            None
        };
        let owner_engine = engine.clone();
        let inner = Box::pin(stream! {
                    engine.native_web_source_identity = engine.state.current_history_attempt_identity();
                    let mut native_event_registry: Option<kcoder_tools::ToolRegistry> = None;
                    let mut native_event_epoch = None;
                    if engine.input_persistence.is_blocked() {
                        yield engine.native_event_frame_with_epoch(EngineEvent::Error("Input durability is uncertain; reload this session before continuing.".into()), native_event_registry.as_ref(), &mut native_event_epoch);
                        return;
                    }
                    if !engine.native_turn_admission_ready() {
                        yield engine.native_event_frame_with_epoch(EngineEvent::Error("NATIVE_TASK_ADMISSION_UNAVAILABLE".into()), native_event_registry.as_ref(), &mut native_event_epoch);
                        return;
                    }
                    if let Err(error) = engine.try_context_budget() {
                        yield engine.native_event_frame_with_epoch(EngineEvent::Error(format!("Active model context limits are unavailable: {error}")), native_event_registry.as_ref(), &mut native_event_epoch);
                        return;
                    }
                    let memory_query = latest_real_user_text(&engine.state);
                    let mut turn_count = 1usize;
                    let max_turns = max_turns.max(1);
                    let mut moa_turn = moa_turn;
                    let mut finish_reminder = finish_reminder.map(|reminder| {
                        SubagentFinishReminderState::new(reminder, max_turns)
                    });
                    let mut goal_progress = goal_continuation::TurnProgress::default();
                    let mut recent_tools: Vec<String> = Vec::new();
                    let mut widget_render_repairs_remaining = 2u8;
                    let mut unavailable_tools = UnavailableToolRecovery::default();
                    let mut touched_paths: Vec<String> = Vec::new();
                    let mut checked_time_based_micro_compact = false;
                    let mut todo_updated_this_turn = false;
                    let mut todo_idle_reminder_sent = false;
                    // Set once the active goal's token budget trips mid-stream: the
                    // in-flight response may finish within a bounded grace, but no
                    // further API call may start in this turn.
                    let mut goal_budget_grace_tokens: Option<u64> = None;
                    // Tracks consecutive assistant messages that carried no visible
                    // text and no tool calls; each triggers a bounded continuation
                    // nudge instead of letting the turn (and a headless session)
                    // silently complete mid-task.
                    let mut consecutive_empty_responses = 0usize;
                    let mut last_response_was_empty = false;
                    // Doom-loop tracking: consecutive identical (name, input) tool
                    // calls across sub-turns. Per-tool limits come from settings so
                    // legitimate polling tools can opt out without source changes.
                    let mut doom_streak: (Option<String>, usize, bool) = (None, 0, false);
        // In dont-ask mode, aggregate related permission denials by capability so the model cannot blindly retry under another tool name.
                    let mut permission_denial_streak: (Option<String>, usize) = (None, 0);
                    // Consecutive 429 streak for the dedicated smaller retry budget.
                    let mut rate_limit_streak = 0usize;
                    // Optional wall-clock turn budget (soft deadline): at ~90% the
                    // model is nudged once to wrap up with its current best result;
                    // at 100% the turn ends at the next sub-turn boundary instead of
                    // being killed mid-flight by an external timeout. When a single
                    // long response consumed the whole budget so the nudge never
                    // fired, the model gets exactly one bounded closing sub-turn to
                    // land deliverables before the turn ends.
                    let turn_started_at = Instant::now();
                    let max_duration = {
                        let settings = recover_read_lock(&engine.settings, "settings");
                        settings.max_duration_secs.map(std::time::Duration::from_secs)
                    };
                    let (doom_loop_settings, permission_denial_limit, stop_on_permission_denial) = {
                        let settings = recover_read_lock(&engine.settings, "settings");
                        (
                            settings.tool_limits.doom_loop.clone(),
                            settings
                                .tool_limits
                                .permission_denials
                                .consecutive_limit
                                .max(1),
                            settings.permission_mode == kcoder_config::PermissionMode::DontAsk,
                        )
                    };
                    let wrap_up_notice_at = max_duration.map(|d| d.mul_f32(0.9));
                    let mut duration_wrap_up_injected = false;
                    let mut duration_final_subturn_granted = false;
                    let mut hard_gate_compactions = 0usize;
                    let mut reactive_compact_retries = 0usize;
                    let mut image_recovery = image_recovery::ImageRecovery::default();
                    // Request rebuilds after compaction share the same retry budget.
                    let mut attempt = 0usize;
                    let mut recovery_disable_reasoning = false;
                    // Published output remains unsafe to replay across retries and request rebuilds.
                    let mut provider_output_published = false;
                    let mut recovery_deadline = recovery_deadline::RecoveryDeadline::default();
                    let mut recovery_record = recovery_record::RecoveryRecord::default();
                    let mut turn_steer_session = turn_steer_session;
                    let mut can_drain_turn_steers = false;
                    let mut terminal_verdict_prompt_injected = false;
                    let mut subagent_deliveries_ready_for_next_request = false;
                    let _subagent_driver = (!is_main_thread && engine.subagent_runtime_control.is_some())
                        .then(|| crate::turn_driver::TurnDriverActiveGuard::for_subagent(&engine));
                    let mut initialized_turn = false;
                    let mut interrupts = engine.subagent_runtime_control.as_ref().as_ref().and_then(|c| c.response_interrupt.clone());

                    'turn_loop: loop {
                    if let Err(error) = engine.authorize_native_provider().await {
                        yield engine.native_event_frame_with_epoch(EngineEvent::Error(error.to_string()), native_event_registry.as_ref(), &mut native_event_epoch);
                        return;
                    }
                    if !initialized_turn {
                        engine.note_foreground_activity();
                        if is_main_thread {
                            goal_progress.begin(&engine);
                            engine.inject_trusted_orchestrate_fleet_delta();
                        }
                        initialized_turn = true;
                    }

                        tokio::select! {
                            biased;
                            _ = engine.cancel_token().cancelled_owned() => {
                                recovery_record.stop(RecoveryOutcome::Cancelled);
                                yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted { reason: "cancelled by user".into() }, native_event_registry.as_ref(), &mut native_event_epoch);
                                return;
                            }
                            _ = recovery_deadline.elapsed() => {
                                recovery_record.stop(RecoveryOutcome::DeadlineExceeded);
                                yield engine.native_event_frame_with_epoch(recovery_deadline.error_event(), native_event_registry.as_ref(), &mut native_event_epoch);
                                return;
                            }
                            _ = recovery_record.ensure_started(&engine.state) => {}
                        }
                        if let Some(event) = recovery_deadline.stop_event(&engine.cancel_token()) {
                            recovery_record.stopped(&event);
                            yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                            break;
                        }
                        if engine.is_cancelled() {
                            yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted {
                                reason: "cancelled by user".into(),
                            }, native_event_registry.as_ref(), &mut native_event_epoch);
                            break;
                        }
                        match engine.prepare_subagent_safe_boundary() {
                            Ok(Some(mode)) => {
                                yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted {
                                    reason: format!("agent_control:{mode}"),
                                }, native_event_registry.as_ref(), &mut native_event_epoch);
                                break;
                            }
                            Ok(None) => {}
                            Err(error) => {
                                yield engine.native_event_frame_with_epoch(EngineEvent::Error(format!(
                                    "failed to apply sub-agent control at safe boundary: {error:#}"
                                )), native_event_registry.as_ref(), &mut native_event_epoch);
                                break;
                            }
                        }
                        if subagent_deliveries_ready_for_next_request {
                            subagent_deliveries_ready_for_next_request = false;
                        } else {
                            match engine
                                .apply_pending_subagent_deliveries_at_safe_boundary()
                                .await
                            {
                                Ok(applied) => {
                                    for steer in applied {
                                        yield engine.native_event_frame_with_epoch(EngineEvent::SubagentUserMessageAdded {
                                            agent_id: steer.agent_id.clone(),
                                            message_id: steer.message_id.clone(),
                                            client_message_id: steer.client_message_id,
                                            message_index: steer.message_index,
                                            text: steer.text,
                                        }, native_event_registry.as_ref(), &mut native_event_epoch);
                                        yield engine.native_event_frame_with_epoch(EngineEvent::SubagentSteerApplied {
                                            agent_id: steer.agent_id,
                                            message_id: steer.message_id,
                                            queue_depth: steer.queue_depth,
                                        }, native_event_registry.as_ref(), &mut native_event_epoch);
                                    }
                                }
                                Err(error) => {
                                    yield engine.native_event_frame_with_epoch(EngineEvent::Error(format!(
                                        "failed to apply queued sub-agent message at safe boundary: {error:#}"
                                    )), native_event_registry.as_ref(), &mut native_event_epoch);
                                    break;
                                }
                            }
                        }

                        match engine.apply_pending_client_model_selection() {
                            Ok(Some(selection)) => yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(format!(
                                "Model switched to {selection} at the response boundary."
                            )), native_event_registry.as_ref(), &mut native_event_epoch),
                            Ok(None) => {}
                            Err(error) => yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(format!(
                                "Queued model switch could not be applied: {error:#}"
                            )), native_event_registry.as_ref(), &mut native_event_epoch),
                        }

                        if let (Some(limit), Some(warn_at)) = (max_duration, wrap_up_notice_at) {
                            let elapsed = turn_started_at.elapsed();
                            if elapsed >= limit {
                                if !duration_wrap_up_injected {
                                    // The budget is exhausted but the wrap-up nudge
                                    // never fired (a single long response consumed it
                                    // whole). Inject a final wrap-up nudge and fall
                                    // through so the model gets exactly one bounded
                                    // closing sub-turn to land deliverables; the next
                                    // boundary check ends the turn unconditionally.
                                    duration_wrap_up_injected = true;
                                    duration_final_subturn_granted = true;
                                    yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(
                                        "Max duration reached; sending one final wrap-up nudge before ending the turn."
                                            .to_string(),
                                    ), native_event_registry.as_ref(), &mut native_event_epoch);
                                    engine.state.add_message(Message::runtime_text(
                                        "<system-reminder>The time budget for this task is now fully exhausted. This is your LAST action window. Your wrap-up must preserve every original task constraint. If the task is read-only or forbids file changes, do not create or modify any file; return the best incomplete summary in the assistant answer instead. Only when the user explicitly required an output path and file writes are permitted, immediately write the current best version of that deliverable there. Do not start any new investigation or refinement. After this response the turn ends unconditionally.</system-reminder>",
                                    ));
                                } else {
                                    // Hard point of the soft deadline: stop at this
                                    // sub-turn boundary (the tools of the response that
                                    // just finished have already run) instead of being
                                    // killed mid-flight by an external timeout.
                                    yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(
                                        "Max duration reached; ending the turn gracefully at a tool boundary."
                                            .to_string(),
                                    ), native_event_registry.as_ref(), &mut native_event_epoch);
                                    yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted {
                                        reason: "max_duration".to_string(),
                                    }, native_event_registry.as_ref(), &mut native_event_epoch);
                                    break;
                                }
                            }
                            if elapsed >= warn_at && !duration_wrap_up_injected {
                                duration_wrap_up_injected = true;
                                yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(
                                    "Max duration is almost exhausted; wrap-up nudge sent.".to_string(),
                                ), native_event_registry.as_ref(), &mut native_event_epoch);
                                engine.state.add_message(Message::runtime_text(
                                    "<system-reminder>The time budget for this task is almost exhausted (about 10% left). Your wrap-up must preserve every original task constraint. If the task is read-only or forbids file changes, do not create or modify any file; return the best incomplete summary in the assistant answer instead. Only when the user explicitly required an output path and file writes are permitted, write the current best version of that deliverable before any other action. Then give a brief final summary of what is done and what remains. Do not start any new investigation.</system-reminder>",
                                ));
                                continue;
                            }
                        }

                        if goal_budget_grace_tokens.is_some() {
                            yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(
                                "Goal token budget exhausted; no further API calls will start this turn."
                                    .to_string(),
                            ), native_event_registry.as_ref(), &mut native_event_epoch);
                            break;
                        }

                        if let Some(reminder) = finish_reminder.as_mut()
                            && let Some(message) = reminder.message_for_turn(turn_count, max_turns)
                        {
                            engine.state.add_message(Message::runtime_text(message));
                        }

        // Goal Pro model escalation: after verifier rejections reach a threshold, switch
        // the primary model by rung before the next provider request while preserving history.
                        if is_main_thread
                            && let Some(notice) = engine.maybe_escalate_goal_model()
                        {
                            engine.state.add_message(Message::runtime_text(format!(
                                "<system-reminder>{notice}</system-reminder>"
                            )));
                            yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(notice), native_event_registry.as_ref(), &mut native_event_epoch);
                        }

                        // Escalation can change the model settings. Validate all
                        // limits before any MoA reference or context operation.
                        if let Err(error) = engine.try_context_budget() {
                            yield engine.native_event_frame_with_epoch(EngineEvent::Error(format!("Active model context limits are unavailable: {error}")), native_event_registry.as_ref(), &mut native_event_epoch);
                            return;
                        }

                        let terminal_verdict_turn = engine
                            .terminal_verdict_turn
                            .load(Ordering::SeqCst)
                            && turn_count == max_turns;
                        if terminal_verdict_turn && !terminal_verdict_prompt_injected {
                            terminal_verdict_prompt_injected = true;
                            engine.state.add_message(Message::runtime_text(
                                "[system][verifier_final_verdict] This is the final internal verifier turn. Only the VerifierVote tool is available. Stop investigating and decide from the evidence already collected. Apply this order: PASS when a successful focused candidate-side functional check demonstrates the requested repair, the implementation audit found no gap, and every nonzero broader check was proven baseline-only by the exact same command, raw exit code, and normalized failure evidence; a proven baseline-only failure must not cause FAIL or FLAKY. FAIL for a real implementation gap or a candidate-only/new failure relative to the baseline. FLAKY only when required tests or dependencies were unavailable, the exact candidate/baseline comparison could not be obtained or paired, or no successful candidate-side functional check demonstrated the repair. Submit the decision by calling VerifierVote exactly once: verdict is pass, fail, or flaky; summary is a required one-sentence conclusion; fail and flaky must include a non-empty rejection_reason with the concrete gap and the work the main agent must still do. If the vote fails validation, fix the input and call VerifierVote again. Only when tool calls are unavailable in this environment, the first non-empty line must be exactly PASS, FAIL, or FLAKY, followed by a concise evidence report.",
                            ));
                        }

                        // Incorporate any background jobs that finished while we were not
                        // streaming, and notify listeners.
                        for event in engine.drain_background_jobs_with_hooks().await {
                            yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                        }

        // New input enters context only after a complete provider response and all tools
        // it requested. Never drain before the first request, which would silently merge
        // the turn's initial input with steering that arrived later into one sample.
                        if can_drain_turn_steers {
                            let steers = turn_steer_session
                                .as_ref()
                                .map(TurnSteerSession::drain_pending)
                                .unwrap_or_default();
                            let steer_outcome = engine.apply_turn_steers(steers).await;
                            for event in steer_outcome.events {
                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                            }
                            for steer in steer_outcome.applied {
                                yield engine.native_event_frame_with_epoch(steer.into_event(&mut turn_steer_session), native_event_registry.as_ref(), &mut native_event_epoch);
                            }
                            if steer_outcome.blocked {
                                let event = if engine.is_cancelled() { EngineEvent::StreamAborted { reason: "cancelled by user".into() } } else { EngineEvent::Error("Queued input could not be applied to its original session; it remains available for review.".into()) };
                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                return;
                            }
                        }

                        let peer_boundary = crate::peer_message_runtime::PeerToolBoundary::capture(&engine);
                        if can_drain_turn_steers {
                            match engine.apply_peer_messages_at_boundary().await {
                                Ok(delivery) => for event in delivery.events { yield engine.native_event_frame_with_epoch(event,native_event_registry.as_ref(),&mut native_event_epoch); },
                                Err(code) => { yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(code),native_event_registry.as_ref(),&mut native_event_epoch); }
                            }
                        }

                        // Recovery rebuilds already compacted this request; do not launch
                        // independent background maintenance inside its absolute deadline.
                        let did_auto_compact = !recovery_deadline.is_active()
                            && engine.maybe_compact_conversation(turn_count).await;
                        let (compaction_events, auto_compact_failed) = engine.take_auto_compaction_events(did_auto_compact);
                        if engine.is_cancelled() {
                            recovery_record.stop(RecoveryOutcome::Cancelled);
                            yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted { reason: "cancelled by user".into() }, native_event_registry.as_ref(), &mut native_event_epoch);
                            return;
                        }

        // Cold-session cleanup must run only after token-pressure compaction. Otherwise
        // it replaces old tool results with placeholders before a full summary can see
        // the original evidence. Preserve evidence after a failed full summary as well,
        // allowing the next turn to retry.
                        if is_main_thread && !checked_time_based_micro_compact {
                            checked_time_based_micro_compact = true;
                            if !did_auto_compact && !auto_compact_failed {
                                engine.maybe_apply_time_based_micro_compact();
                            }
                        }
                        for event in compaction_events {
                            yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                        }
                        engine.activate_superpowers_root_skill();
                        engine.activate_matching_skills(&touched_paths);
                        engine.inject_active_skill_user_context();
                        engine.inject_subagent_control_context();
                        if !engine.has_native_reviewed_memory_turn_context() {
                        let memory_text = {
                            let settings = recover_read_lock(&engine.settings, "settings");
                            engine.memory_manager.to_prompt_text_with_options(
                                memory_query.as_deref(),
                                &recent_tools,
                                20,
                                settings.memory.legacy_prompt_enabled,
                            )
                        };
                        let memory_text = engine.with_evolution_preferences(memory_text);
                        engine.inject_relevant_memory_user_context(&memory_text);
                        }

                        let background_runs_in_request = engine.state.background_runs_in_current_messages();
                        let (raw_messages_snapshot, mut prepared_revision, cache_lifecycle) = engine.state.shared_messages_with_lifecycle();
                        let (mut messages_snapshot, repaired_state) =
                            message_repair::prepare_shared_request_messages(raw_messages_snapshot);
                        if let Some(repaired_state) = repaired_state {
                            debug!("repaired tool_use/tool_result message ordering before provider request");
                            engine.state.set_messages(repaired_state);
                            prepared_revision = engine.state.message_revision();
                        }
                        message_repair::omit_cancelled_inputs(&mut messages_snapshot);
                        if let Err(error)=engine.prepend_project_user_context(&mut messages_snapshot) {
                            yield engine.native_event_frame_with_epoch(EngineEvent::Error(error.to_string()), native_event_registry.as_ref(), &mut native_event_epoch);return;
                        }
                        if engine.take_legacy_imported_context_notice() {
                            yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice("kcoder.notice.imported_context_legacy_unobserved".into()), native_event_registry.as_ref(), &mut native_event_epoch);
                        }
                        engine.project_skill_messages(&mut messages_snapshot);
                        engine.project_goal_continuation_messages(&mut messages_snapshot);
                        engine.project_tool_discovery_messages(&mut messages_snapshot);

                        let office_projection = tokio::select! {
                            biased;
                            _ = engine.cancel_token().cancelled_owned() => {
                                recovery_record.stop(RecoveryOutcome::Cancelled);
                                yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted { reason: "cancelled by user".into() }, native_event_registry.as_ref(), &mut native_event_epoch);
                                return;
                            }
                            _ = recovery_deadline.elapsed() => {
                                recovery_record.stop(RecoveryOutcome::DeadlineExceeded);
                                yield engine.native_event_frame_with_epoch(recovery_deadline.error_event(), native_event_registry.as_ref(), &mut native_event_epoch);
                                return;
                            }
                            result = engine.project_native_office_request(&mut messages_snapshot) => result,
                        };
                        if let Err(error) = office_projection {
                            yield engine.native_event_frame_with_epoch(EngineEvent::Error(error.to_string()), native_event_registry.as_ref(), &mut native_event_epoch);
                            return;
                        }
                        let reviewed_memory = match engine.native_reviewed_memory_system_prompt() {
                            Ok(memory) => memory,
                            Err(error) => {
                                yield engine.native_event_frame_with_epoch(EngineEvent::Error(error.to_string()), native_event_registry.as_ref(), &mut native_event_epoch);
                                return;
                            }
                        };

                        let active_skills = engine.effective_active_skill_names();
                        let (mut model, mut max_tokens, reasoning_effort, mut model_context_window, mut api_format) = {
                            let settings = recover_read_lock(&engine.settings, "settings");
                            (
                                settings.model.clone(),
                                settings.max_tokens.unwrap_or(kcoder_types::DEFAULT_MODEL_OUTPUT_TOKENS),
                                settings
                                    .model_capabilities
                                    .reasoning
                                    .then(|| settings.model_reasoning_effort.clone())
                                    .flatten(),
                                settings.context_window_tokens, settings.api_format,
                            )
                        };

                        // The fork snapshot below contains the configured parent's
                        // transcript before any one-shot MoA reference context is
                        // appended. Bind it to that parent runtime now; an MoA
                        // aggregator may replace `model` and `provider_for_turn` only
                        // for this request and must not become the transcript owner.
                        let snapshot_provider = engine.provider_name();
                        let snapshot_model = model.clone();

                        let cache_context_messages = messages_snapshot.clone();
                        // Retain native identities for the exact context this
                        // request projects. Wire references are never wake proof.
                        let peer_context_messages = cache_context_messages.clone();
                        messages_snapshot = match kcoder_api::peer_messages::project_peer_messages(messages_snapshot) {
                            Ok(messages) => messages,
                            Err(error) => { yield engine.native_event_frame_with_epoch(EngineEvent::Error(error.to_string()),native_event_registry.as_ref(),&mut native_event_epoch);return; }
                        };
                        let mut provider_for_turn = engine.current_provider();
                        if let Some(turn) = moa_turn.as_ref() {
                            let references = if recovery_deadline.is_active() {
                                // The batch directly owns its FuturesUnordered, queued
                                // semaphore waits and streams; dropping it leaves no workers.
                                tokio::select! {
                                    biased;
                                    _ = engine.cancel_token().cancelled_owned() => {
                                        recovery_record.stop(RecoveryOutcome::Cancelled);
                                        yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted { reason: "cancelled by user".into() }, native_event_registry.as_ref(), &mut native_event_epoch);
                                        return;
                                    }
                                    _ = recovery_deadline.elapsed() => {
                                        recovery_record.stop(RecoveryOutcome::DeadlineExceeded);
                                        yield engine.native_event_frame_with_epoch(recovery_deadline.error_event(), native_event_registry.as_ref(), &mut native_event_epoch);
                                        return;
                                    }
                                    batch = engine.collect_moa_reference_batch(turn, &messages_snapshot, reviewed_memory.as_deref()) => batch,
                                }
                            } else {
                                engine.collect_moa_reference_batch(turn, &messages_snapshot, reviewed_memory.as_deref()).await
                            };
                            match references {
                                Ok(batch) => {
                                    match engine.build_moa_provider_observed(&batch.settings, &batch.aggregator, engine.client_model_configuration.as_deref(), crate::native_model_requests::NativeModelRequestPurpose::MoaAggregator) {
                                        Ok(provider) => {
                                            let reference_count = batch.references.len();
                                            for reference in &batch.references {
                                                yield engine.native_event_frame_with_epoch(EngineEvent::MoaReference {
                                                    label: reference.label.clone(),
                                                    text: reference.text.clone(),
                                                    index: reference.index + 1,
                                                    count: reference_count,
                                                }, native_event_registry.as_ref(), &mut native_event_epoch);
                                            }
                                            let aggregator = moa_model_label(&batch.aggregator);
                                            let context = moa_reference_context(
                                                &batch.preset_name,
                                                &batch.aggregator,
                                                &batch.references,
                                                !engine.tool_definitions_for_request(terminal_verdict_turn).await.is_empty(),
                                            );
                                            messages_snapshot = append_moa_context(messages_snapshot, &context);
                                            model = batch.aggregator.model.clone();
                                            // The preset's aggregator output cap was
                                            // previously dead config; honor it now.
                                            if let Some(moa_max_tokens) = batch.aggregator_max_tokens {
                                                max_tokens = moa_max_tokens;
                                            }
                                            provider_for_turn = provider;
                                            model_context_window = batch.settings.context_window_tokens;
                                            api_format = batch.settings.api_format;
                                            yield engine.native_event_frame_with_epoch(EngineEvent::MoaAggregating { aggregator }, native_event_registry.as_ref(), &mut native_event_epoch);
                                        }
                                        Err(error) => {
                                            moa_turn = None;
                                            yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(format!(
                                                "MoA skipped: failed to build aggregator provider: {}",
                                                error
                                            )), native_event_registry.as_ref(), &mut native_event_epoch);
                                        }
                                    }
                                }
                                Err(error) => {
                                    moa_turn = None;
                                    yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(format!(
                                        "MoA skipped: {}",
                                        error
                                    )), native_event_registry.as_ref(), &mut native_event_epoch);
                                }
                            }
                        }

                        // Render routing only after the final request capability filter.
                        let (mut tool_defs, request_tools) = engine.request_tools(terminal_verdict_turn).await;
                        for event in engine.team_knowledge_context(&mut messages_snapshot, &tool_defs).await {
                            yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                        }
                        for event in engine.project_task_knowledge_context(&mut messages_snapshot, &tool_defs).await {
                            yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                        }
                        let deferred_tool_snapshot = Arc::new(engine.deferred_tools_snapshot_for(&request_tools));
                        let (system_prompt, system_cache_prefix_bytes, mut available_tool_names, max_retries, base_delay_ms) =
                            request_assembly::prepare_request_context(
                                &engine, &model, &tool_defs, &request_tools, cache_context_messages,
                                &active_skills, &snapshot_provider, &snapshot_model, moa_turn.is_none(), &cache_lifecycle,
                                reviewed_memory.as_deref(),
                            );

                        engine.append_discovered_builtins(&deferred_tool_snapshot, &mut available_tool_names, &mut tool_defs);
                        let model_names = QueryEngine::model_names_for(&request_tools, &available_tool_names);
                        let request_tool_names = available_tool_names.iter().cloned().collect::<Vec<_>>();
                        native_event_registry = Some(request_tools.filtered_to_names(&request_tool_names));

                        let final_response_complete;
                        let mut pending_tool_uses: Vec<(String, String, serde_json::Value)> = Vec::new();
                        let mut wait_shortening;
                        let mut deferred_background_events: Vec<BackgroundJobEvent> = Vec::new();
                        let mut response_started = false;
                        let provider_transport_started_at = Instant::now();
                        let training_mode =
                            recover_read_lock(&engine.settings, "settings").training_mode;
                        let stream_idle_timeout = training_stream_idle_timeout(
                            training_mode,
                            std::env::var("KCODER_STREAM_IDLE_TIMEOUT_S").ok().as_deref(),
                        );
                        let prefill_timeout = crate::stream::configured_prefill_timeout(stream_idle_timeout);
        // Build the request once outside the retry loop. Training mode also carries the
        // agent depth so the rollout adapter can decide whether to capture sub-agent trajectories.
                        let base_request = MessagesRequest::new_shared(model.clone(), messages_snapshot)
                            .with_path_first_tools(engine.tool_path_previews && !training_mode)
                            .with_system_cache_prefix(system_prompt, system_cache_prefix_bytes)
                            .with_tools(tool_defs)
                            .with_max_tokens(max_tokens)
                            .with_reasoning_effort(reasoning_effort.clone())
                            .with_debug_session_id(engine.state.session_id());
                        let base_request = if training_mode {
                            base_request.with_trajectory_agent_depth(engine.agent_depth())
                        } else {
                            base_request
                        };
                        let mut base_request = match engine.restrict_native_input_request(base_request) {
                            Ok(request) => request,
                            Err(_) => {
                                yield engine.native_event_frame_with_epoch(EngineEvent::Error("Native input context is unavailable.".into()), native_event_registry.as_ref(), &mut native_event_epoch);
                                return;
                            }
                        };
                        crate::model_tool_surface::project_request(model_names, &mut base_request, &deferred_tool_snapshot);
                        let mut base_request = image_recovery.apply(base_request);
                        let budget = match engine.try_context_budget() {
                            Ok(budget) => budget,
                            Err(error) => {
                                yield engine.native_event_frame_with_epoch(EngineEvent::Error(error.to_string()), native_event_registry.as_ref(), &mut native_event_epoch);
                                return;
                            }
                        };
                        let (static_prefix_changed, static_prefix_measurement) = engine.note_static_prefix(&base_request);
                        let mut projected_help = false;
                        let request_count = loop {
                            let local_count =
                                TokenCounter::count_request_with_static_prefix(&base_request, static_prefix_changed || projected_help, &static_prefix_measurement);
                            let should_calibrate =
                                !training_mode && local_count.tokens >= budget.prefire_threshold();
                            let request_count = if should_calibrate {
                                let count = if recovery_deadline.is_active() {
                                    tokio::select! {
                                        biased;
                                        _ = engine.cancel_token().cancelled_owned() => {
                                            recovery_record.stop(RecoveryOutcome::Cancelled);
                                            yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted { reason: "cancelled by user".into() }, native_event_registry.as_ref(), &mut native_event_epoch);
                                            return;
                                        }
                                        _ = recovery_deadline.elapsed() => {
                                            recovery_record.stop(RecoveryOutcome::DeadlineExceeded);
                                            yield engine.native_event_frame_with_epoch(recovery_deadline.error_event(), native_event_registry.as_ref(), &mut native_event_epoch);
                                            return;
                                        }
                                        count = provider_for_turn.count_tokens(base_request.clone()) => count,
                                    }
                                } else {
                                    provider_for_turn.count_tokens(base_request.clone()).await
                                };
                                match count {
                                    Ok(Some(tokens)) => TokenCount {
                                        tokens,
                                        source: TokenCountSource::ProviderExact,
                                    },
                                    Ok(None) => local_count,
                                    Err(error) => {
                                        debug!("provider count-tokens calibration failed; using local estimate: {error}");
                                        local_count
                                    }
                                }
                            } else {
                                local_count
                            };
                            if request_count.tokens <= budget.hard_input_limit() || training_mode || projected_help
                                || !preflight::project_workflow_help(&mut base_request.messages) {
                                break request_count;
                            }
                            // Remeasure once with the same exact-count and cancellation gates.
                            projected_help = true;
                        };
                        engine.record_session_request_measurement(request_count, &budget,
                            turn_steer_session.as_ref().map(|session| session.turn_id), turn_count);
                        debug!(
                            token_count_source = ?request_count.source,
                            full_request_tokens = request_count.tokens,
                            prefire_limit = budget.prefire_threshold(),
                            soft_compact_limit = budget.auto_compact_threshold(),
                            hard_input_limit = budget.hard_input_limit(),
                            "complete request token preflight"
                        );
                        if request_count.tokens > budget.hard_input_limit() {
                            // An estimated static prefix cannot be reduced by summarizing history.
                            // An exact provider count or usage anchor takes precedence over this estimate.
                            if !training_mode && request_count.source == TokenCountSource::FullRequestEstimate
                                && static_prefix_measurement.padded_tokens() > budget.hard_input_limit()
                            {
                                recovery_record.stop(RecoveryOutcome::BudgetRejected);
                                yield engine.native_event_frame_with_epoch(context_preflight_failure(format!(
                                    "Context request blocked before sending: estimated system instructions and tool definitions alone require {} tokens, exceeding the hard input limit {}. Select a model with a larger context window or reduce the enabled tools; history compaction cannot reduce this fixed overhead.",
                                    static_prefix_measurement.padded_tokens(),
                                    budget.hard_input_limit()
                                ), request_count, budget.hard_input_limit(), kcoder_types::ContextPreflightCompaction::FixedOverheadExceedsLimit), native_event_registry.as_ref(), &mut native_event_epoch);
                                return;
                            }
                            if training_mode {
                                recovery_record.stop(RecoveryOutcome::PolicyRejected);
                                yield engine.native_event_frame_with_epoch(context_preflight_failure(format!(
                                    "Context request blocked before sending: estimated {} tokens exceeds the hard input limit {}. Training mode forbids model-based compaction because it would create an extra trajectory request.",
                                    request_count.tokens,
                                    budget.hard_input_limit()
                                ), request_count, budget.hard_input_limit(), kcoder_types::ContextPreflightCompaction::DisabledByPolicy), native_event_registry.as_ref(), &mut native_event_epoch);
                                return;
                            }
                            if hard_gate_compactions >= 1 {
                                recovery_record.stop(RecoveryOutcome::BudgetRejected);
                                yield engine.native_event_frame_with_epoch(context_preflight_failure(format!(
                                    "Context request blocked before sending: estimated {} tokens exceeds the hard input limit {} after emergency compaction. Split the current request or increase the model context configuration.",
                                    request_count.tokens,
                                    budget.hard_input_limit()
                                ), request_count, budget.hard_input_limit(), kcoder_types::ContextPreflightCompaction::StillOverLimit), native_event_registry.as_ref(), &mut native_event_epoch);
                                return;
                            }
                            hard_gate_compactions += 1;
                            recovery_record.begin(RecoveryDecision::Compact);
                            let compaction = engine
                                .perform_compaction_with_recovery_deadline(
                                    true, false, true,
                                    recovery_deadline.is_active().then(|| engine.cancel_token()),
                                    recovery_deadline,
                                ).await;
                            recovery_record.compact_result(compaction.as_ref().map(|r| r.did_compact).map_err(|_| ()));
                            if let Some(event) = recovery_deadline.stop_event(&engine.cancel_token()) {
                                recovery_record.stopped(&event);
                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                return;
                            }
                            match compaction {
                                Ok(result) if result.did_compact => {
                                    yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(format!(
                                        "Context emergency-compacted before sending: {} -> {} tokens {}",
                                        result.pre_compact_tokens, result.post_compact_tokens, result.timing_label()
                                    )), native_event_registry.as_ref(), &mut native_event_epoch);
                                    continue 'turn_loop;
                                }
                                Ok(_) => {
                                    yield engine.native_event_frame_with_epoch(context_preflight_failure(format!(
                                        "Context request blocked before sending: estimated {} tokens exceeds the hard input limit {}, and the current user request cannot be compacted safely.",
                                        request_count.tokens,
                                        budget.hard_input_limit()
                                    ), request_count, budget.hard_input_limit(), kcoder_types::ContextPreflightCompaction::NoCompactableHistory), native_event_registry.as_ref(), &mut native_event_epoch);
                                    return;
                                }
                                Err(error) => {
                                    yield engine.native_event_frame_with_epoch(context_preflight_failure(format!(
                                        "Context request blocked before sending: emergency compaction failed: {error}"
                                    ), request_count, budget.hard_input_limit(), kcoder_types::ContextPreflightCompaction::Failed), native_event_registry.as_ref(), &mut native_event_epoch);
                                    return;
                                }
                            }
                        }
                        if !training_mode && !auto_compact_failed && !recovery_deadline.is_active() {
                            if engine.state.message_revision() != prepared_revision {
                                continue 'turn_loop;
                            }
                            let compacted = engine.maybe_compact_prepared_request(turn_count, &budget, request_count.tokens).await;
                            let (events, _) = engine.take_auto_compaction_events(compacted);
                            if engine.is_cancelled() {
                                recovery_record.stop(RecoveryOutcome::Cancelled);
                                yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted { reason: "cancelled by user".into() }, native_event_registry.as_ref(), &mut native_event_epoch);
                                return;
                            }
                            for event in events {
                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                            }
                            if compacted || engine.state.message_revision() != prepared_revision {
                                continue 'turn_loop;
                            }
                        }
                        if let Err(error) = engine.checkpoint_ordinary_subagent().await {
                            yield engine.native_event_frame_with_epoch(EngineEvent::Error(format!(
                                "failed to checkpoint the sub-agent before its model request: {error:#}"
                            )), native_event_registry.as_ref(), &mut native_event_epoch);
                            return;
                        }
                        let allow_text_retry = is_main_thread && !batch_child_output && !training_mode
                            && !terminal_verdict_turn && !engine.native_input_only()
                            && !base_request.require_tool_call && base_request.response_json_schema.is_none();
                        let mut text_recovery = text_recovery::TextRecovery::default();
                        let mut diagnostic_requests = attempt_diagnostic_requests::AttemptDiagnosticRequests::new(base_request);
                        {
                            let policy = &recover_read_lock(&engine.settings, "settings").recovery.provider;
                            recovery_deadline.start(policy.total_timeout_ms, policy.first_response_timeout_ms);
                        }
                        'api_attempt: loop {
                            text_recovery.begin_attempt();
                            pending_tool_uses.clear();
                            wait_shortening = None;
                            unavailable_tools.begin_attempt();

                            let permit = tokio::select! {
                                biased;
                                _ = engine.cancel_token().cancelled_owned() => {
                                    recovery_record.stop(RecoveryOutcome::Cancelled);
                                    yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted {
                                        reason: "cancelled by user".into(),
                                    }, native_event_registry.as_ref(), &mut native_event_epoch);
                                    return;
                                }
                                _ = recovery_deadline.elapsed() => {
                                    recovery_record.stop(RecoveryOutcome::DeadlineExceeded);
                                    yield engine.native_event_frame_with_epoch(recovery_deadline.error_event(), native_event_registry.as_ref(), &mut native_event_epoch);
                                    return;
                                }
                                _ = engine.wait_for_subagent_interrupt(&mut interrupts), if interrupts.is_some() => continue 'turn_loop,
                                admitted = request_admission::acquire(&provider_for_turn, engine.request_class) => {
                                    match admitted {
                                        Ok(permit) => permit,
                                        Err(error) => {
                                            yield engine.native_event_frame_with_epoch(EngineEvent::Error(format!("Internal maintenance request skipped: {error}")), native_event_registry.as_ref(), &mut native_event_epoch);
                                            return;
                                        }
                                    }
                                }
                            };
                            let attempt_diagnostic_request = diagnostic_requests.select(recovery_disable_reasoning);
                            let transition_diagnostic_request = engine.native_auto_resolution_for_transition().map(|_| attempt_diagnostic_request.clone());
                            if recovery_disable_reasoning {
                                recovery_record.complete(RecoveryOutcome::ReasoningDisabled);
                            }
                            let request = attempt_diagnostic_request.request().clone();
                            let mut capture = tokio::select! {
                                biased;
                                _ = engine.cancel_token().cancelled_owned() => {
                                    recovery_record.stop(RecoveryOutcome::Cancelled);
                                    drop(permit);
                                    yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted {
                                        reason: "cancelled by user".into(),
                                    }, native_event_registry.as_ref(), &mut native_event_epoch);
                                    return;
                                }
                                _ = recovery_deadline.elapsed() => {
                                    recovery_record.stop(RecoveryOutcome::DeadlineExceeded);
                                    drop(permit);
                                    yield engine.native_event_frame_with_epoch(recovery_deadline.error_event(), native_event_registry.as_ref(), &mut native_event_epoch);
                                    return;
                                }
                                capture = engine.state.begin_llm_exchange(attempt_diagnostic_request, false) => capture,
                            };
                            let request_started_at = Instant::now();
                            let mut first_token_at: Option<Instant> = None;
                            let mut last_token_at: Option<Instant> = None;
                            let mut first_model_progress_seen = false;

                            if let Some(event) = recovery_deadline.stop_event(&engine.cancel_token()) {
                                recovery_record.stopped(&event);
                                drop(permit);
                                if let EngineEvent::Error(message) | EngineEvent::StreamAborted { reason: message } | EngineEvent::ProviderFailed { message, .. } = &event {
                                    capture.finish(Some(message));
                                }
                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                return;
                            }

                            yield engine.native_event_frame_with_epoch(EngineEvent::ToolInputReset, native_event_registry.as_ref(), &mut native_event_epoch);
                            let mut path_previews = path_preview_runtime::PathPreviewRuntime::new(
                                engine.tool_path_previews && !terminal_verdict_turn,
                            );
                    if let Err(error) = engine.authorize_native_provider().await {
                        yield engine.native_event_frame_with_epoch(EngineEvent::Error(error.to_string()), native_event_registry.as_ref(), &mut native_event_epoch);
                        return;
                    }
                            crate::continuous_work::input_handoff::observe_provider_request(&request);
                            if let Err(code) = engine.settle_peer_idle_wakes_in_provider_context(&peer_context_messages).await {
                                yield engine.native_event_frame_with_epoch(EngineEvent::Error(code), native_event_registry.as_ref(), &mut native_event_epoch);
                                return;
                            }
                            // The host may pause the stream at ToolInputReset while the deadline expires.
                            if let Some(event) = recovery_deadline.stop_event(&engine.cancel_token()) {
                                recovery_record.stopped(&event);
                                drop(permit);
                                capture.finish(Some(if matches!(event, EngineEvent::StreamAborted { .. }) { "cancelled by user" } else { recovery_deadline.error_message() }));
                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                return;
                            }
                            recovery_record.invoke();
                            trace_model_latency("request_started", engine.native_web_source_identity.as_ref(), attempt);
                            let desktop_request = engine.native_web_source_identity.as_ref()
                                .filter(|identity| is_main_thread && turn_count == 1 && engine.desktop_binding.matches_active_attempt(identity))
                                .map(|identity| {
                                    trace_desktop_model("provider_request", identity, attempt, 0);
                                    (identity, Instant::now())
                                });
                            let mut current_usage = AttemptUsage::new(&engine, api_format);
                            capture.start_transport_timing();
                            let stream = match crate::native_model_requests::stream_with_retry_observation(&provider_for_turn, request, attempt) {
                                Ok(s) => permit.wrap(crate::stream::timed_stream_with_prefill(s, prefill_timeout, graded_idle_timeout(stream_idle_timeout, attempt))),
                                Err(e) => {
                                    drop(permit);
                                    if let kcoder_api::ApiErrorKind::PeerTurnAuthorization { summary, .. } = e {
                                        recovery_record.stop(RecoveryOutcome::Failed);
                                        let message = summary.to_string();
                                        capture.finish_with_summary(summary);
                                        yield engine.native_event_frame_with_epoch(EngineEvent::Error(message), native_event_registry.as_ref(), &mut native_event_epoch);
                                        return;
                                    }
                                    recovery_record.complete(RecoveryOutcome::Failed);
                                    capture.finish_with_summary(e.safe_summary());
                                    if !training_mode && !text_recovery.active() && !recovery_disable_reasoning && attempt < max_retries
                                        && can_downgrade_thinking(&e, provider_for_turn.as_ref())
                                    {
                                        attempt += 1;
                                        recovery_disable_reasoning = true;
                                        recovery_record.begin(RecoveryDecision::DowngradeThinking);
                                        yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice("Optional reasoning disabled for this request only; retrying with the same model and history.".into()), native_event_registry.as_ref(), &mut native_event_epoch);
                                        continue 'api_attempt;
                                    }
                                    if is_prompt_too_long_provider_error(&e) && (training_mode || reactive_compact_retries != 0) {
                                        recovery_record.begin(RecoveryDecision::Compact);
                                        recovery_record.complete(RecoveryOutcome::PolicyRejected);
                                    }
                                    if !training_mode && !text_recovery.active()
                                        && is_prompt_too_long_provider_error(&e)
                                        && reactive_compact_retries == 0
                                    {
                                        reactive_compact_retries = 1;
                                        recovery_record.begin(RecoveryDecision::Compact);
                                        let compaction = engine
                                            .perform_compaction_with_recovery_deadline(
                                                true, false, true,
                                                recovery_deadline.is_active().then(|| engine.cancel_token()),
                                                recovery_deadline,
                                            ).await;
                                        recovery_record.compact_result(compaction.as_ref().map(|r| r.did_compact).map_err(|_| ()));
                                        if let Some(event) = recovery_deadline.stop_event(&engine.cancel_token()) {
                                            recovery_record.stopped(&event);
                                            yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                            return;
                                        }
                                        match compaction {
                                            Ok(result) if result.did_compact => {
                                                yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(format!(
                                                    "Provider rejected the context; reactive compact completed: {} -> {} tokens {}. Retrying once.",
                                                    result.pre_compact_tokens, result.post_compact_tokens, result.timing_label()
                                                )), native_event_registry.as_ref(), &mut native_event_epoch);
                                                continue 'turn_loop;
                                            }
                                            Ok(_) | Err(_) => {}
                                        }
                                    }
                                    if is_retryable_api_error(&e) {
                                        if is_rate_limit_api_error(&e) {
                                            rate_limit_streak += 1;
                                        } else {
                                            rate_limit_streak = 0;
                                        }
                                    }
                                    if attempt < max_retries
                                        && retry_policy::may_retry_generation(&e, attempt)
                                        && rate_limit_streak <= RATE_LIMIT_MAX_RETRIES
                                    {
                                        let transition = if !training_mode && !response_started && !provider_output_published && turn_count == 1 && !engine.is_cancelled() {
                                            transition_diagnostic_request.as_ref().and_then(|original| engine.try_native_auto_model_transition(original.request()).ok().flatten())
                                        } else { None };
                                        attempt += 1;
                                        let reason = if transition.is_some() { "auto_policy_transition".into() } else { retry_error_summary(&e) };
                                        let delay = provider_retry_delay(&e, base_delay_ms, attempt as u32);
                                        recovery_record.begin(RecoveryDecision::RetryWait);
                                        yield engine.native_event_frame_with_epoch(EngineEvent::ProviderRetry(provider_retry_details(
                                            &e,
                                            "main",
                                            provider_for_turn.name(),
                                            &model,
                                            attempt,
                                            max_retries,
                                            reason.clone(),
                                            delay,
                                            request_started_at,
                                            turn_started_at,
                                            provider_transport_started_at,
                                            first_token_at,
                                            last_token_at,
                                        )), native_event_registry.as_ref(), &mut native_event_epoch);
                                        tracing::debug!(attempt, max_retries, ?delay, %reason, "provider request retry");
                                        if let Some(event) = recovery_deadline.backoff(engine.cancel_token(), delay).await {
                                            recovery_record.stopped(&event);
                                            yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                            return;
                                        }
                                        recovery_record.complete(RecoveryOutcome::WaitCompleted);
                                        if let (Some(next), Some(original)) = (transition, transition_diagnostic_request.as_ref()) {
                                            let mut next_request = original.request().clone();
                                            model = next.model_name(); next_request.model = model.clone();
                                            diagnostic_requests = attempt_diagnostic_requests::AttemptDiagnosticRequests::new(next_request);
                                            drop(current_usage);
                                            engine = next; provider_for_turn = engine.current_provider();
                                            let settings = recover_read_lock(&engine.settings, "settings");
                                            model_context_window = settings.context_window_tokens;
                                            api_format = settings.api_format;
                                        }
                                        continue 'api_attempt;
                                    }
                                    if is_retryable_api_error(&e) {
                                        recovery_record.rejected(attempt >= max_retries || rate_limit_streak > RATE_LIMIT_MAX_RETRIES);
                                    }
                                    let provider = provider_for_turn.name();
                                    debug!("failed to start {} provider stream: {}", provider, e);
                                    let details = retry_policy::provider_failure_details(&e, response_started || provider_output_published || turn_count > 1);
                                    recovery_record.provider_failed(&details);
                                    yield engine.native_event_frame_with_epoch(EngineEvent::ProviderFailed { message: if details.category == kcoder_types::ProviderFailureCategory::ContextLengthExceeded { preflight::upstream_context_message(&e, request_count, model_context_window, max_tokens) } else { provider_error_message(provider, &e) }, details }, native_event_registry.as_ref(), &mut native_event_epoch);
                                    return;
                                }
                            };

                            let mut stream = stream.peekable();
                            let mut child_output = child_output::ChildOutputBatcher::default();
                            let mut current_blocks: Vec<ContentBlock> = Vec::new();
                            let mut current_tool_use_partials: HashMap<usize, String> = HashMap::new();
                            let mut current_tool_input_progress: HashMap<usize, crate::tool_input_lines::ToolInputProgress> = HashMap::new();
                            let mut current_widget_inputs: HashMap<usize, crate::widget_input::WidgetInputStream> = HashMap::new();
                            let mut current_write_preview_reported_chars: HashMap<usize, usize> =
                                HashMap::new();
                            let mut model_context_window = model_context_window.filter(|window| *window > 0);
                            let mut response_budget = kcoder_api::response_budget::ResponseBudget::new(
                                provider_for_turn.response_limits(),
                            );
                            let mut attempt_response_begun = false;
                            // All same-request recovery shares this attempt-local response boundary.
                            let mut reasoning_recovery_pre_response = !text_recovery.active();
                            let mut empty_retry_prefix = true;
                            let mut response_completed = false;
                            let mut output_limit_reached = false;
                            let mut ended_normally = false;
                            let mut refused = false;
                            let mut message_has_text = false;
                            let mut open_tool_blocks = HashSet::new();
                            let mut rejected_terminal_tools = Vec::new();
                            // Some gateways stream text deltas without a well-formed
                            // text block start; those deltas are still user-visible
                            // output and must count when judging a response "empty".
                            let mut saw_visible_text_delta = false;

                            let tool_argument_failure = 'stream_loop: loop {
                                let event = tokio::select! {
                                    biased;
                                    _ = engine.cancel_token().cancelled_owned() => {
                                        recovery_record.stop(RecoveryOutcome::Cancelled);
                                        drop(stream);
                                        for event in path_previews.clear() {
                                            yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                        }
                                        let settled = if response_completed {
                                            tool_argument_recovery::prepare(&engine.state, &current_blocks, &current_usage.snapshot, &pending_tool_uses,
                                                tool_argument_recovery::RejectionPolicy { retry_allowed: false, response_committed: true, preserve_candidate: false }).events
                                        } else { tool_argument_recovery::settle_before_dispatch(&current_blocks, &pending_tool_uses) };
                                        for event in settled {
                                            yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                        }
                                        capture.finish(Some("cancelled by user"));
                                        yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted {
                                            reason: "cancelled by user".into(),
                                        }, native_event_registry.as_ref(), &mut native_event_epoch);
                                        return;
                                    }
                                    _ = recovery_deadline.elapsed(), if !response_completed => {
                                        recovery_record.stop(RecoveryOutcome::DeadlineExceeded);
                                        drop(stream);
                                        for event in path_previews.clear() {
                                            yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                        }
                                        for event in tool_argument_recovery::settle_before_dispatch(&current_blocks, &pending_tool_uses) {
                                            yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                        }
                                        capture.finish(Some(recovery_deadline.error_message()));
                                        yield engine.native_event_frame_with_epoch(recovery_deadline.error_event(), native_event_registry.as_ref(), &mut native_event_epoch);
                                        return;
                                    }
                                    _ = engine.wait_for_subagent_interrupt(&mut interrupts), if !response_completed && interrupts.is_some() => {
                                        drop(stream);
                                        capture.finish(Some("model response interrupted by subagent input"));
                                        let unsettled = tool_argument_recovery::settle_before_dispatch(&current_blocks, &pending_tool_uses);
                                        for event in path_previews.clear().into_iter().chain(unsettled) {
                                            yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                        }
                                        continue 'turn_loop;
                                    }
                                    event = async {
                                        if batch_child_output { child_output.next(&mut stream).await }
                                        else { stream.next().await }
                                    } => event,
                                    bg = async { engine.background_job_rx.lock().await.recv().await } => {
                                        match bg {
                                            Ok(bg_event) => {
                                                // IMPORTANT: do not break 'stream_loop here.
                                                // The previous implementation truncated the
                                                // in-flight assistant response as soon as a
                                                // background job landed, which produced
                                                // incomplete tool_use JSON and forced the
                                                // model to retry. Defer the event instead
                                                // and let the API stream finish naturally;
                                                // we drain deferred events after the
                                                // assistant message is committed and after
                                                // tool_results are appended, preserving the
                                                // Anthropic tool_use/tool_result invariant.
                                                deferred_background_events.push(bg_event);
                                                // Drain anything else already buffered.
                                                deferred_background_events.extend(engine.drain_background_events());
                                                // Continue the loop so we keep reading from
                                                // the API stream.
                                                continue;
                                            }
                                            // Lagged: we fell behind the broadcast queue.
                                            // Catch up from AppState and continue.
                                            Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                                                tracing::debug!(
                                                    "engine background subscriber lagged, skipped {skipped} events"
                                                );
                                                deferred_background_events.extend(engine.drain_background_events());
                                                continue;
                                            }
                                            Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                                                // Channel is gone — there's nothing more to
                                                // wait for; continue draining the stream
                                                // until the provider closes it.
                                                continue;
                                            }
                                        }
                                    }
                                };
                                if matches!(&event, Some(Err(_) | Ok(StreamEvent::Error { .. })))
                                    && let Some((reason, cancelled)) = current_usage.finish_prompt()
                                {
                                    goal_budget_grace_tokens = Some(0);
                                    yield engine.native_event_frame_with_epoch(goal_budget_notice(&reason, cancelled, true), native_event_registry.as_ref(), &mut native_event_epoch);
                                }
                                // A usage-only prefix can already exhaust the budget. Image,
                                // reasoning and compaction recovery must respect that stop too.
                                reasoning_recovery_pre_response &= goal_budget_grace_tokens.is_none();
                                let Some(event) = event else {
                                    break 'stream_loop None;
                                };
                                // Reject before capture, accumulation, preview, or dispatch. A later
                                // limit failure invalidates the entire response, including closed tools.
                                let invalid_tool_owner = matches!(&event,
                                    Ok(StreamEvent::ContentBlockDelta { index, delta: ContentDelta::InputJsonDelta { .. } })
                                    if !open_tool_blocks.contains(index)
                                        || !matches!(current_blocks.get(*index), Some(ContentBlock::ToolUse { .. }))
                                );
                                let mut skip_text = 0;
                                let mut event = event.and_then(|mut event| {
                                    crate::model_tool_surface::start_block(&mut event, &engine, model_names, &available_tool_names);
                                    // Preserve the specific Engine ownership diagnostic below.
                                    // Invalid deltas are rejected/discarded before any append.
                                    if !invalid_tool_owner { response_budget.observe(&event)?; }
                                    if allow_text_retry { skip_text = text_recovery.observe(&event)?; }
                                    Ok(event)
                                });
                                if child_output.flush_assistant_start_before(&event) {
                                    yield engine.native_event_frame_with_epoch(EngineEvent::AssistantMessageStarted, native_event_registry.as_ref(), &mut native_event_epoch);
                                }
                                if let Ok(event) = &event {
                                    let model_progress = stream_event_is_model_progress(event);
                                    if model_progress && !first_model_progress_seen
                                        && let Some((identity, started)) = desktop_request
                                    {
                                        trace_desktop_model("provider_first_output", identity, attempt, started.elapsed().as_millis() as u64);
                                    }
                                    first_model_progress_seen |= model_progress;
                                    empty_retry_prefix &= crate::stream::empty_retry_prefix(event);
                                    if !matches!(event,
                                        StreamEvent::Ping | StreamEvent::Error { .. }
                                        | StreamEvent::MessageDelta { delta: kcoder_types::MessageDeltaFields { stop_reason: None, stop_sequence: None, .. } }
                                    ) {
                                        reasoning_recovery_pre_response = false;
                                        provider_output_published = true;
                                    }
                                    capture.observe(event);
                                    if model_progress {
                                        recovery_deadline.observe_output();
                                        let now = Instant::now();
                                        first_token_at.get_or_insert(now);
                                        last_token_at = Some(now);
                                        capture.mark_model_output(now);
                                    }
                                }
                                let mut output_boundaries = Vec::new();
                                if batch_child_output && let Ok(first) = &mut event {
                                    output_boundaries = child_output.collect(&mut stream, first, &engine.cancel_token(), |raw| {
                                        response_budget.observe(raw)?;
                                        if let Some(usage) = child_output::usage_only(raw)
                                            && (goal_budget_grace_tokens.is_some()
                                                || !current_usage.try_charge_unbudgeted_child_usage(usage))
                                        {
                                            // Leave this usage in the provider stream. The accepted prefix
                                            // is authorized first; the normal goal/grace boundary handles it once.
                                            return Ok(false);
                                        }
                                        capture.observe(raw);
                                        empty_retry_prefix &= crate::stream::empty_retry_prefix(raw);
                                        if stream_event_is_model_progress(raw) {
                                            recovery_deadline.observe_output();
                                            first_model_progress_seen = true;
                                            let now = Instant::now();
                                            first_token_at.get_or_insert(now);
                                            last_token_at = Some(now);
                                            capture.mark_model_output(now);
                                        }
                                        Ok(true)
                                    }).await;
                                    if engine.cancel_token().is_cancelled() {
                                        continue 'stream_loop;
                                    }
                                }
                                if matches!(
                                    &event,
                                    Err(_) | Ok(StreamEvent::Error { .. } | StreamEvent::MessageStop)
                                ) {
                                    for event in path_previews.clear() {
                                        yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                    }
                                }
                                let unfinished_batch = !response_completed && !text_recovery.active()
                                    && (!open_tool_blocks.is_empty() || !pending_tool_uses.is_empty());
                                match event {
                                    Ok(StreamEvent::MessageStart { message }) => {
                                        if attempt_response_begun {
                                            for event in path_previews.clear() {
                                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                            }
                                            let error_text =
                                                "provider protocol error: duplicate message_start in one response"
                                                    .to_string();
                                            drop(stream);
                                            capture.finish(Some(&error_text));
                                            yield engine.native_event_frame_with_epoch(EngineEvent::Error(error_text), native_event_registry.as_ref(), &mut native_event_epoch);
                                            return;
                                        }
                                        attempt_response_begun = true;
                                        trace_model_latency("response_started", engine.native_web_source_identity.as_ref(), attempt);
                                        current_blocks.clear();
                                        current_tool_use_partials.clear();
                                        current_tool_input_progress.clear();
                                        current_widget_inputs.clear();
                                        current_write_preview_reported_chars.clear();
                                        open_tool_blocks.clear();
                                        rejected_terminal_tools.clear();
                                        saw_visible_text_delta = false;
                                        if let Some(usage) = message.usage
                                            && let (_, Some((reason, cancelled_subagents))) =
                                                current_usage.charge(usage, true)
                                        {
                                            drop(stream);
                                            for event in path_previews.clear() {
                                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                            }
                                            capture.finish(Some(&reason));
                                            yield engine.native_event_frame_with_epoch(goal_budget_notice(&reason, cancelled_subagents, false), native_event_registry.as_ref(), &mut native_event_epoch);
                                            yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted { reason }, native_event_registry.as_ref(), &mut native_event_epoch);
                                            return;
                                        }
                                        if !response_started {
                                            crate::continuous_work::input_handoff::observe_provider_response();
                                            response_started = true;
                                            if !(batch_child_output && !is_main_thread && message.stop_reason.is_none()
                                                && child_output.defer_assistant_start_after_message(&mut stream, |event, usage| {
                                                    if goal_budget_grace_tokens.is_some()
                                                        || response_budget.observe(event).is_err()
                                                        || !current_usage.try_charge_unbudgeted_child_usage(usage)
                                                    {
                                                        return false;
                                                    }
                                                    capture.observe(event);
                                                    true
                                                }))
                                            {
                                                yield engine.native_event_frame_with_epoch(EngineEvent::AssistantMessageStarted, native_event_registry.as_ref(), &mut native_event_epoch);
                                            }
                                        }
                                        if is_main_thread
                                            && let (Some(usage), Some(model_context_window)) = (&current_usage.snapshot, model_context_window)
                                        {
                                            yield engine.native_event_frame_with_epoch(EngineEvent::ContextUsageUpdated {
                                                usage: usage.clone(),
                                                model_context_window,
                                            }, native_event_registry.as_ref(), &mut native_event_epoch);
                                        }
                                        if let Some(reason) = message.stop_reason.as_deref() {
                                            let reason = crate::event::normalized_stop_reason(reason);
                                            ended_normally = reason == "end_turn";
                                            refused = reason == "refusal";
                                            output_limit_reached |= reason == "max_tokens";
                                            yield engine.native_event_frame_with_epoch(EngineEvent::AssistantStopReason {
                                                reason,
                                            }, native_event_registry.as_ref(), &mut native_event_epoch);
                                        }
                                    }
                                    Ok(StreamEvent::ContentBlockStart {
                                        index,
                                        content_block,
                                    }) => {
                                        attempt_response_begun = true;
                                        if !response_started {
                                            crate::continuous_work::input_handoff::observe_provider_response();
                                            response_started = true;
                                            if !batch_child_output
                                                || !child_output.defer_assistant_start_at_block(index, &content_block, &mut stream)
                                            {
                                                yield engine.native_event_frame_with_epoch(EngineEvent::AssistantMessageStarted, native_event_registry.as_ref(), &mut native_event_epoch);
                                            }
                                        }
                                        // Model callability is decided before any argument-derived event or
                                        // history is emitted. A rejected call is data, not an emitter grant.
                                        if unavailable_tools.reject_block(index, &content_block,
                                            engine.native_tool_authorization.is_some() && !terminal_verdict_turn,
                                            &available_tool_names,
                                        ) {
                                            put_stream_content_block(&mut current_blocks, index,
                                                ContentBlock::Text { text: unavailable_tool_recovery::REJECTION.into() });
                                            yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(
                                                unavailable_tool_recovery::REJECTION.into()
                                            ), native_event_registry.as_ref(), &mut native_event_epoch);
                                            continue;
                                        }
                                        // Standard block-start frames may already contain text.
                                        // Forward it once; the block itself retains that content for history.
                                        match &content_block {
                                            ContentBlock::Text { text } if text.len() > skip_text => {
                                                if !saw_visible_text_delta && !text.trim().is_empty() {
                                                    trace_model_latency("first_text", engine.native_web_source_identity.as_ref(), attempt);
                                                }
                                                saw_visible_text_delta |= !text.trim().is_empty();
                                                yield engine.native_event_frame_with_epoch(EngineEvent::AssistantTextDelta(text[skip_text..].to_owned()), native_event_registry.as_ref(), &mut native_event_epoch)
                                                    .with_assistant_start(child_output.take_assistant_start());
                                            }
                                            ContentBlock::Thinking { thinking, .. } if !thinking.is_empty() && !text_recovery.hide_reasoning() => {
                                                yield engine.native_event_frame_with_epoch(EngineEvent::AssistantThinkingDelta(thinking.clone()), native_event_registry.as_ref(), &mut native_event_epoch)
                                                    .with_assistant_start(child_output.take_assistant_start());
                                            }
                                            _ => {}
                                        }
                                        let streamed_tool_identity = match &content_block {
                                            ContentBlock::ToolUse { id, name, .. } => {
                                                Some((id.clone(), name.clone()))
                                            }
                                            _ => None,
                                        };
                                        for event in path_previews.start(
                                            index,
                                            streamed_tool_identity.as_ref().map(|(id, name)| (id.as_str(), name.as_str())),
                                        ) {
                                            yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                        }
                                        if streamed_tool_identity.is_some() {
                                            open_tool_blocks.insert(index);
                                        }
                                        let block = match content_block {
                                            ContentBlock::ToolUse { name, .. }
                                                if terminal_verdict_turn
                                                    && name != kcoder_tools::VERIFIER_VOTE_TOOL_NAME =>
                                            {
                                                rejected_terminal_tools.push(name);
        // A provider may ignore an empty tool list and reuse historical tool_use blocks.
        // The terminal verdict turn retains only text placeholders and never queues
        // those calls for execution. VerifierVote is the sole exception because the
        // terminal verdict must be submitted through it.
                                                ContentBlock::Text {
                                                    text: String::new(),
                                                }
                                            }
                                            ContentBlock::ToolUse { id, name, input } => {
                                                if name == "show_widget" && engine.inline_widgets_enabled()
                                                    && available_tool_names.iter().any(|name| name == "show_widget")
                                                    && current_widget_inputs.len() < kcoder_types::widgets::WIDGET_TURN_LIMIT
                                                {
                                                    current_widget_inputs.insert(index, crate::widget_input::WidgetInputStream::default());
                                                }
                                                current_tool_input_progress.insert(index, crate::tool_input_lines::ToolInputProgress::new(&name));
                                                current_tool_use_partials.insert(index, String::new());
                                                current_write_preview_reported_chars.insert(index, 0);
                                                ContentBlock::ToolUse {
                                                    id,
                                                    name,
                                                    input,
                                                }
                                            }
                                            ContentBlock::Text { text } => {
                                                ContentBlock::Text { text }
                                            }
                                            ContentBlock::Thinking { thinking, signature } => {
                                                ContentBlock::Thinking {
                                                    thinking,
                                                    signature,
                                                }
                                            }
                                            other => other,
                                        };
                                        put_stream_content_block(&mut current_blocks, index, block);
                                        if !terminal_verdict_turn
                                            && let Some((id, name)) = streamed_tool_identity
                                        {
                                            // Some Anthropic-compatible gateways announce the tool block
                                            // immediately but buffer its JSON deltas. Surface the phase
                                            // transition now instead of leaving the UI on stale thinking.
                                            yield engine.native_event_frame_with_epoch(EngineEvent::ToolInputProgress { id, name, chars: 0, lines: None }, native_event_registry.as_ref(), &mut native_event_epoch);
                                        }
                                    }
                                    Ok(StreamEvent::ContentBlockDelta { index, delta }) => {
                                        if unavailable_tools.ignores(index) { continue; }
                                        match delta {
                                            ContentDelta::TextDelta { text } => {
                                                if let Some(ContentBlock::Text { text: existing }) =
                                                    current_blocks.get_mut(index)
                                                {
                                                    existing.push_str(&text);
                                                }
                                                if !text.trim().is_empty() {
                                                    if !saw_visible_text_delta {
                                                        trace_model_latency("first_text", engine.native_web_source_identity.as_ref(), attempt);
                                                    }
                                                    saw_visible_text_delta = true;
                                                }
                                                if skip_text > 0 && skip_text == text.len() { continue; }
                                                let text = if skip_text == 0 { text } else { text[skip_text..].to_owned() };
                                                let publishing = batch_child_output.then(tokio::time::Instant::now);
                                                yield engine.native_event_frame_with_epoch(EngineEvent::AssistantTextDelta(text), native_event_registry.as_ref(), &mut native_event_epoch)
                                                    .with_output_boundaries(output_boundaries).with_assistant_start(child_output.take_assistant_start());
                                                if let Some(started) = publishing { child_output.observe_publication(started.elapsed()); }
                                            }
                                            ContentDelta::ThinkingDelta { thinking } => {
                                                if let Some(ContentBlock::Thinking {
                                                    thinking: existing,
                                                    ..
                                                }) = current_blocks.get_mut(index)
                                                {
                                                    existing.push_str(&thinking);
                                                }
                                                if text_recovery.hide_reasoning() { continue; }
                                                let publishing = batch_child_output.then(tokio::time::Instant::now);
                                                yield engine.native_event_frame_with_epoch(EngineEvent::AssistantThinkingDelta(thinking), native_event_registry.as_ref(), &mut native_event_epoch)
                                                    .with_output_boundaries(output_boundaries).with_assistant_start(child_output.take_assistant_start());
                                                if let Some(started) = publishing { child_output.observe_publication(started.elapsed()); }
                                            }
                                            ContentDelta::SignatureDelta { signature } => {
                                                if let Some(ContentBlock::Thinking {
                                                    signature: existing,
                                                    ..
                                                }) = current_blocks.get_mut(index)
                                                {
                                                    existing.push_str(&signature);
                                                }
                                            }
                                            ContentDelta::InputJsonDelta { partial_json } => {
        // The terminal turn accumulates input only for VerifierVote. JSON partials for
        // other tools are discarded with the ContentBlockStart shim because their blocks
        // have already been replaced with empty text.
                                                if terminal_verdict_turn {
                                                    let is_vote = matches!(
                                                        current_blocks.get(index),
                                                        Some(ContentBlock::ToolUse { name, .. })
                                                            if name == kcoder_tools::VERIFIER_VOTE_TOOL_NAME
                                                    );
                                                    if !is_vote {
                                                        continue 'stream_loop;
                                                    }
                                                }
                                                // JSON arguments belong only to an open tool block.
                                                // Reject invalid ownership before allocating any partials.
                                                if !open_tool_blocks.contains(&index)
                                                    || !matches!(current_blocks.get(index), Some(ContentBlock::ToolUse { .. }))
                                                {
                                                    let message = format!(
                                                        "provider protocol error: input_json_delta requires an open tool block at index {index}"
                                                    );
                                                    let error = kcoder_api::ApiErrorKind::Api {
                                                        error_type: "protocol_error".into(),
                                                        message: message.clone(),
                                                    };
                                                    let details = retry_policy::provider_failure_details(
                                                        &error, response_started || provider_output_published || turn_count > 1,
                                                    );
                                                    drop(stream);
                                                    for event in path_previews.clear() {
                                                        yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                                    }
                                                    capture.finish_with_summary(error.safe_summary());
                                                    recovery_record.provider_failed(&details);
                                                    yield engine.native_event_frame_with_epoch(EngineEvent::ProviderFailed { message, details }, native_event_registry.as_ref(), &mut native_event_epoch);
                                                    return;
                                                }
                                                if let Some(widget_stream) = current_widget_inputs.get_mut(&index) {
                                                    match widget_stream.push(&partial_json) {
                                                        Ok(Some(preview)) => {
                                                            if let Some(ContentBlock::ToolUse { id, .. }) = current_blocks.get(index) {
                                                                yield engine.native_event_frame_with_epoch(EngineEvent::WidgetInputPreview { id: id.clone(), preview }, native_event_registry.as_ref(), &mut native_event_epoch);
                                                            }
                                                        }
                                                        Ok(None) => {}
                                                        Err(reason) => {
                                                            drop(stream);
                                                            yield engine.native_event_frame_with_epoch(EngineEvent::Error(reason.into()), native_event_registry.as_ref(), &mut native_event_epoch);
                                                            return;
                                                        }
                                                    }
                                                }
                                                let progress = current_tool_input_progress.get_mut(&index).and_then(|state| state.push(&partial_json));
                                                let chars = current_tool_input_progress.get(&index).map_or(0, crate::tool_input_lines::ToolInputProgress::chars);
                                                current_tool_use_partials
                                                    .entry(index)
                                                    .or_default()
                                                    .push_str(&partial_json);
                                                let tool_identity =
                                                    current_blocks.get(index).and_then(|block| match block {
                                                        ContentBlock::ToolUse { id, name, .. } => {
                                                            Some((id.clone(), name.clone()))
                                                        }
                                                        _ => None,
                                                    });
                                                if let Some((id, _)) = tool_identity.as_ref() {
                                                    for event in path_previews.push(index, id, &partial_json) {
                                                        yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                                    }
                                                }
                                                if let Some((chars, lines)) = progress
                                                    && let Some((id, name)) = tool_identity.as_ref() {
                                                        let id = id.clone();
                                                        let name = name.clone();
                                                        yield engine.native_event_frame_with_epoch(EngineEvent::ToolInputProgress { id, name, chars, lines }, native_event_registry.as_ref(), &mut native_event_epoch);
                                                    }
                                                if let Some((id, name)) = tool_identity
                                                    && name.eq_ignore_ascii_case("write")
                                                {
                                                    let preview_reported =
                                                        current_write_preview_reported_chars
                                                            .entry(index)
                                                            .or_default();
                                                    let should_preview = chars > 0
                                                        && (*preview_reported == 0
                                                            || chars.saturating_sub(*preview_reported)
                                                                >= WRITE_INPUT_PREVIEW_STEP_CHARS);
                                                    if should_preview {
                                                        *preview_reported = chars;
                                                        if let Some(preview) = current_tool_use_partials
                                                            .get(&index)
                                                            .and_then(|partial| {
                                                                WriteInputPreview::from_partial_json(partial)
                                                            })
                                                        {
                                                            yield engine.native_event_frame_with_epoch(EngineEvent::ToolInputPreview {
                                                                id,
                                                                preview,
                                                            }, native_event_registry.as_ref(), &mut native_event_epoch);
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    Ok(StreamEvent::ContentBlockStop { index }) => {
                                        if unavailable_tools.ignores(index) { continue; }
                                        let Some(block) = current_blocks.get_mut(index) else {
                                            continue;
                                        };
                                        open_tool_blocks.remove(&index);
                                        if let ContentBlock::ToolUse { id, name, input: initial_input } = block {
                                            let id = id.clone();
                                            let name = name.clone();
                                            let partial =
                                                current_tool_use_partials.remove(&index).unwrap_or_default();
                                            let final_progress = current_tool_input_progress.remove(&index).and_then(crate::tool_input_lines::ToolInputProgress::finish);
                                            current_write_preview_reported_chars.remove(&index);
                                            let input = if partial.is_empty() {
                                                // Gemini and complete-block adapters provide arguments
                                                // at start and need not send JSON delta fragments.
                                                initial_input.clone()
                                            } else {
                                                match serde_json::from_str(&partial) {
                                                    Ok(input) => input,
                                                    Err(_) => {
                                                        // A failed parse must never become executable empty arguments.
                                                        let message = format!(
                                                            "provider protocol error: invalid tool argument JSON at index {index}"
                                                        );
                                                        let can_regenerate = available_tool_names.contains(&name);
                                                        break 'stream_loop Some(ToolArgumentFailure::protocol(message, can_regenerate));
                                                    }
                                                }
                                            };
                                            let (name, input) = match crate::model_tool_surface::finish_input(model_names, name, input) {
                                                Ok(call) => call,
                                                Err(reason) => break 'stream_loop Some(ToolArgumentFailure::protocol(reason.into(), true)),
                                            };
                                            if let Some(mut widget_stream) = current_widget_inputs.remove(&index) {
                                                if partial.is_empty()
                                                    && let Err(reason) = widget_stream.push(&input.to_string())
                                                {
                                                    drop(stream);
                                                    yield engine.native_event_frame_with_epoch(EngineEvent::Error(reason.into()), native_event_registry.as_ref(), &mut native_event_epoch);
                                                    return;
                                                }
                                                if let Some(preview) = widget_stream.snapshot(true, true) {
                                                    yield engine.native_event_frame_with_epoch(EngineEvent::WidgetInputPreview { id: id.clone(), preview }, native_event_registry.as_ref(), &mut native_event_epoch);
                                                }
                                            }
                                            if let Some((chars, lines)) = final_progress {
                                                yield engine.native_event_frame_with_epoch(EngineEvent::ToolInputProgress { id: id.clone(), name: name.clone(), chars, lines }, native_event_registry.as_ref(), &mut native_event_epoch);
                                            }
                                            debug!(
                                                "final tool input for {}: {}",
                                                name,
                                                tool_input_log_summary(&input)
                                            );
                                            for event in path_previews.finish(index, &id, &input) {
                                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                            }
                                            *block = ContentBlock::ToolUse {
                                                id: id.clone(),
                                                name: name.clone(),
                                                input: input.clone(),
                                            };
                                            for path in collect_touched_paths(&name, &input, &engine.cwd) {
                                                if !touched_paths.contains(&path) {
                                                    touched_paths.push(path);
                                                }
                                            }
                                            // Doom-loop detection (main thread only):
                                            // track consecutive identical (name, input) calls.
                                            if is_main_thread {
                                                let doom_loop_limit =
                                                    doom_loop_limit_for_tool(&name, &doom_loop_settings);
                                                let fingerprint = format!(
                                                    "{}:{}",
                                                    name,
                                                    serde_json::to_string(&input).unwrap_or_default()
                                                );
                                                if doom_streak.0.as_deref() == Some(fingerprint.as_str()) {
                                                    doom_streak.1 += 1;
                                                } else {
                                                    doom_streak = (Some(fingerprint), 1, doom_streak.2);
                                                }
                                                let reached_limit = doom_loop_limit.is_some_and(|limit| doom_streak.1 >= limit);
                                                let warn = doom_loop_limit.is_some()
                                                    && doom_streak.1 == 3
                                                    && !doom_streak.2;
                                                let change_strategy = warn && !reached_limit && !training_mode
                                                    && turn_count < max_turns && goal_budget_grace_tokens.is_none()
                                                    && max_duration.is_none_or(|limit| turn_started_at.elapsed() < limit);
                                                let reminder = || Message::runtime_text(format!(
                                                    "<system-reminder>You have made the same tool call (`{name}` with identical input) 3 times in a row. Do not issue that call again. Use the tool results already obtained, choose a different approach, or summarize the current state if the task cannot progress.</system-reminder>"
                                                ));
                                                if warn {
                                                    doom_streak.2 = true;
                                                    if !change_strategy {
                                                        engine.state.add_message(reminder());
                                                    }
                                                }
                                                if reached_limit || change_strategy {
                                                    let reason = format!(
                                                        "doom loop detected: tool `{name}` was called {} times in a row with identical input; the turn was stopped to avoid burning the budget",
                                                        doom_streak.1
                                                    );
                                                    drop(stream);
                                                    for event in path_previews.clear() {
                                                        yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                                    }
                                                    for event in tool_argument_recovery::settle_before_dispatch(&current_blocks, &pending_tool_uses) {
                                                        yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                                    }
                                                    preserve_partial_turn_message(&engine, &current_blocks, &current_usage.snapshot,
                                                        &pending_tool_uses, "Repeated tool calls were stopped before execution");
                                                    capture.finish(Some(if change_strategy { "Repeated tool call requires a strategy change" } else { &reason }));
                                                    if change_strategy {
                                                        for event in std::mem::take(&mut deferred_background_events) {
                                                            for applied in engine.apply_background_event_with_hooks(event).await {
                                                                yield engine.native_event_frame_with_epoch(applied, native_event_registry.as_ref(), &mut native_event_epoch);
                                                            }
                                                        }
                                                        engine.state.add_message(reminder());
                                                        attempt = 0;
                                                        recovery_disable_reasoning = false;
                                                        recovery_deadline = recovery_deadline::RecoveryDeadline::default();
                                                        can_drain_turn_steers = true;
                                                        turn_count += 1;
                                                        continue 'turn_loop;
                                                    }
                                                    engine.state.add_message(Message::runtime_text(format!(
                                                        "<system-reminder>{reason}. Deliver what you have now instead of retrying.</system-reminder>"
                                                    )));
                                                    yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted { reason }, native_event_registry.as_ref(), &mut native_event_epoch);
                                                    return;
                                                }
                                            }
                                            pending_tool_uses.push((id, name, input));
                                        }
                                    }
                                    Ok(StreamEvent::MessageDelta { delta }) => {
                                        if let Some(reason) = delta.stop_reason.as_deref() {
                                            let stop = crate::event::normalized_stop_reason(reason);
                                            ended_normally = stop == "end_turn";
                                            refused = stop == "refusal";
                                            output_limit_reached |= stop == "max_tokens";
                                            yield engine.native_event_frame_with_epoch(EngineEvent::AssistantStopReason {
                                                reason: stop,
                                            }, native_event_registry.as_ref(), &mut native_event_epoch);
                                        }
                                        if let Some(usage) = delta.usage {
                                            let (delta_tokens, budget_trip) = current_usage.charge(usage, false);
                                            if is_main_thread
                                                && let (Some(usage), Some(model_context_window)) = (&current_usage.snapshot, model_context_window)
                                            {
                                                yield engine.native_event_frame_with_epoch(EngineEvent::ContextUsageUpdated {
                                                    usage: usage.clone(),
                                                    model_context_window,
                                                }, native_event_registry.as_ref(), &mut native_event_epoch);
                                            }
                                            if let Some(grace_used) = goal_budget_grace_tokens.as_mut() {
                                                // The budget already tripped: the rest
                                                // of this response runs on the bounded
                                                // wrap-up grace. Beyond the grace,
                                                // hard-abort but still preserve
                                                // everything streamed so far.
                                                *grace_used = grace_used.saturating_add(delta_tokens);
                                                if *grace_used > GOAL_BUDGET_GRACE_TOKENS {
                                                    let reason = format!(
                                                        "Goal token budget grace exhausted ({grace_used} tokens beyond the budget)"
                                                    );
                                                    drop(stream);
                                                    for event in path_previews.clear() {
                                                        yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                                    }
                                                    capture.finish(Some(&reason));
                                                    preserve_partial_turn_message(
                                                        &engine,
                                                        &current_blocks,
                                                        &current_usage.snapshot,
                                                        &pending_tool_uses,
                                                        "turn truncated: goal token budget exhausted",
                                                    );
                                                    yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(format!(
                                                        "{reason}. The partial response was preserved. Use `/goal clear` before starting a new goal."
                                                    )), native_event_registry.as_ref(), &mut native_event_epoch);
                                                    yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted { reason }, native_event_registry.as_ref(), &mut native_event_epoch);
                                                    return;
                                                }
                                            } else if let Some((reason, cancelled_subagents)) = budget_trip
                                            {
                                                // Budget tripped mid-response: let the
                                                // in-flight response finish within a
                                                // bounded grace so the model can wrap
                                                // up (and record a verdict) instead of
                                                // losing work it already paid for. The
                                                // sub-turn boundary check stops any
                                                // further API calls in this turn.
                                                goal_budget_grace_tokens = Some(0);
                                                yield engine.native_event_frame_with_epoch(goal_budget_notice(&reason, cancelled_subagents, true), native_event_registry.as_ref(), &mut native_event_epoch);
                                            }
                                        }
                                    }
                                    Ok(StreamEvent::MessageStop) => {
                                        // A syntactically complete call can still be part of a truncated batch.
                                        if (output_limit_reached || refused) && !pending_tool_uses.is_empty() {
                                            break 'stream_loop Some(ToolArgumentFailure::protocol("Model output truncated or refused. Pending tools were not executed.".into(), false));
                                        }
                                        if !open_tool_blocks.is_empty() {
                                            let error_text = format!(
                                                "provider protocol error: message_stop arrived before content_block_stop for block(s) {:?}",
                                                open_tool_blocks
                                            );
                                            if output_limit_reached {
                                                break 'stream_loop Some(ToolArgumentFailure::protocol(error_text, true));
                                            }
                                            for event in tool_argument_recovery::settle_before_dispatch(&current_blocks, &pending_tool_uses) {
                                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                            }
                                            capture.finish(Some(&error_text));
                                            yield engine.native_event_frame_with_epoch(EngineEvent::Error(error_text), native_event_registry.as_ref(), &mut native_event_epoch);
                                            return;
                                        }
                                        // Preserve trailing usage/error accounting under the
                                        // existing completed-stream idle watchdog. Generation
                                        // finished; the recovery deadline must not fail it.
                                        response_completed = true;
                                        trace_model_latency("response_finished", engine.native_web_source_identity.as_ref(), attempt);
                                        recovery_record.complete(RecoveryOutcome::Success);
                                        let response_has_visible_text = saw_visible_text_delta
                                            || current_blocks.iter().any(
                                                |block| matches!(block, ContentBlock::Text { text } if !text.trim().is_empty()),
                                            );
                                        message_has_text = response_has_visible_text;
                                        let response_has_visible_text = if terminal_verdict_turn
                                            && !rejected_terminal_tools.is_empty()
                                            && !pending_tool_uses.iter().any(|(_, name, _)| {
                                                name == kcoder_tools::VERIFIER_VOTE_TOOL_NAME
                                            })
                                        {
                                            let report = terminal_verifier_tool_rejection_report(
                                                &current_blocks,
                                                &rejected_terminal_tools,
                                            );
                                            current_blocks.clear();
                                            current_blocks.push(ContentBlock::Text {
                                                text: report.clone(),
                                            });
                                            yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(
                                                "Verifier provider requested a disabled tool on the final verdict turn; the request was ignored."
                                                    .to_string(),
                                            ), native_event_registry.as_ref(), &mut native_event_epoch);
                                            yield engine.native_event_frame_with_epoch(EngineEvent::AssistantTextDelta(report), native_event_registry.as_ref(), &mut native_event_epoch);
                                            true
                                        } else {
                                            response_has_visible_text
                                        };
                                        if pending_tool_uses.is_empty()
                                            && engine.state.session_mode()
                                                == kcoder_state::SessionMode::Orchestrate
                                        {
                                            let advisory = {
                                                let settings =
                                                    recover_read_lock(&engine.settings, "settings");
                                                orchestrate::input::assistant_completion_advisory(
                                                    &engine.cwd,
                                                    &settings,
                                                )
                                            };
                                            if let Some(advisory) = advisory {
        // Diagnostics travel through host metadata and the TUI side channel. They are
        // not written to the assistant transcript and do not trigger another provider sample.
                                                yield engine.native_event_frame_with_epoch(EngineEvent::HookMessage {
                                                    text: advisory,
                                                    is_error: false,
                                                }, native_event_registry.as_ref(), &mut native_event_epoch);
                                            }
                                        }
                                        if !current_blocks.is_empty() {
                                            // The UI can shorten a wait as soon as its start is
                                            // visible, before the tool future has polled Notify.
                                            if pending_tool_uses.iter().any(|(_, name, _)| is_shortenable_wait(name)) {
                                                wait_shortening = Some(Arc::clone(&engine.shorten_signal).notified_owned().shared());
                                            }
                                            for (id, name, input) in &pending_tool_uses {
                                                yield engine.native_event_frame_with_epoch(EngineEvent::ToolUseStarted {
                                                    id: id.clone(),
                                                    name: name.clone(),
                                                    input: input.clone(),
                                                }, native_event_registry.as_ref(), &mut native_event_epoch);
                                            }
                                            engine.state.add_message(Message::Assistant {
                                                content: current_blocks.clone(),
                                                usage: current_usage.snapshot.clone(),
                                            });
                                            yield engine.native_event_frame_with_epoch(EngineEvent::AssistantMessageDone, native_event_registry.as_ref(), &mut native_event_epoch);
                                            current_blocks.clear();
                                        }
                                        if pending_tool_uses.is_empty() {
                                            // A message with no visible text and no
                                            // tool calls (e.g. thinking-only) must not
                                            // silently complete the turn; the no-tools
                                            // branch below nudges the model instead.
                                            // A provider refusal is a deliberate terminal signal,
                                            // even when the filter withholds the whole answer.
                                            last_response_was_empty = !response_has_visible_text && !refused;
                                        } else {
                                            last_response_was_empty = false;
                                            consecutive_empty_responses = 0;
                                        }
                                    }
                                    Ok(StreamEvent::Error { error }) => {
                                        recovery_record.complete(RecoveryOutcome::Failed);
                                        let error_text = error.safe_summary();
                                        let api_error = kcoder_api::ApiErrorKind::Api {
                                            error_type: error.error_type.clone(),
                                            message: error.message.clone(),
                                        };
                                        if unfinished_batch && retry_policy::may_retry_generation(&api_error, attempt)
                                            && (!is_rate_limit_api_error(&api_error) || attempt < RATE_LIMIT_MAX_RETRIES) {
                                            break 'stream_loop Some(ToolArgumentFailure::interrupted_input(
                                                api_error, saw_visible_text_delta || path_previews.published(),
                                            ));
                                        }
                                        capture.finish_with_summary(api_error.safe_summary());
                                        if is_prompt_too_long_provider_error(&api_error) && (training_mode || reactive_compact_retries != 0 || !reasoning_recovery_pre_response) {
                                            recovery_record.begin(RecoveryDecision::Compact);
                                            recovery_record.complete(RecoveryOutcome::PolicyRejected);
                                        }
                                        if !training_mode
                                            && is_prompt_too_long_provider_error(&api_error)
                                            && reactive_compact_retries == 0
                                            && reasoning_recovery_pre_response
                                        {
                                            reactive_compact_retries = 1;
                                            recovery_record.begin(RecoveryDecision::Compact);
                                            let compaction = engine
                                                .perform_compaction_with_recovery_deadline(
                                                    true, false, true,
                                                    recovery_deadline.is_active().then(|| engine.cancel_token()),
                                                    recovery_deadline,
                                                ).await;
                                            recovery_record.compact_result(compaction.as_ref().map(|r| r.did_compact).map_err(|_| ()));
                                            if let Some(event) = recovery_deadline.stop_event(&engine.cancel_token()) {
                                                recovery_record.stopped(&event);
                                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                                return;
                                            }
                                            match compaction {
                                                Ok(result) if result.did_compact => {
                                                    yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(format!(
                                                        "Provider rejected the context; reactive compact completed: {} -> {} tokens {}. Retrying once.",
                                                        result.pre_compact_tokens, result.post_compact_tokens, result.timing_label()
                                                    )), native_event_registry.as_ref(), &mut native_event_epoch);
                                                    continue 'turn_loop;
                                                }
                                                Ok(_) | Err(_) => {}
                                            }
                                        }
                                        if is_retryable_api_error(&api_error) {
                                            if is_rate_limit_api_error(&api_error) {
                                                rate_limit_streak += 1;
                                            } else {
                                                rate_limit_streak = 0;
                                            }
                                        }
                                        if !response_completed && attempt < max_retries
                                            && retry_policy::may_retry_generation(&api_error, attempt)
                                            && rate_limit_streak <= RATE_LIMIT_MAX_RETRIES
                                            && goal_budget_grace_tokens.is_none()
                                            && ((empty_retry_prefix && !first_model_progress_seen)
                                                || (allow_text_retry
                                                    && text_recovery.checkpoint(&mut current_blocks)))
                                        {
                                            drop(stream);
                                            let transition = if !training_mode && !response_started && !provider_output_published && turn_count == 1 && !engine.is_cancelled() {
                                                transition_diagnostic_request.as_ref().and_then(|original| engine.try_native_auto_model_transition(original.request()).ok().flatten())
                                            } else { None };
                                            attempt += 1;
                                            let reason = if transition.is_some() { "auto_policy_transition".into() } else { retry_error_summary(&api_error) };
                                            let delay = provider_retry_delay(&api_error, base_delay_ms, attempt as u32);
                                            recovery_record.begin(RecoveryDecision::RetryWait);
                                            yield engine.native_event_frame_with_epoch(EngineEvent::ProviderRetry(provider_retry_details(
                                                &api_error,
                                                "main",
                                                provider_for_turn.name(),
                                                &model,
                                                attempt,
                                                max_retries,
                                                reason.clone(),
                                                delay,
                                                request_started_at,
                                                turn_started_at,
                                                provider_transport_started_at,
                                                first_token_at,
                                                last_token_at,
                                            )), native_event_registry.as_ref(), &mut native_event_epoch);
                                            tracing::debug!(attempt, max_retries, ?delay, %reason, "provider request retry");
                                            if let Some(event) = recovery_deadline.backoff(engine.cancel_token(), delay).await {
                                                recovery_record.stopped(&event);
                                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                                return;
                                            }
                                            recovery_record.complete(RecoveryOutcome::WaitCompleted);
                                            if let (Some(next), Some(original)) = (transition, transition_diagnostic_request.as_ref()) {
                                                let mut next_request = original.request().clone();
                                                model = next.model_name(); next_request.model = model.clone();
                                                diagnostic_requests = attempt_diagnostic_requests::AttemptDiagnosticRequests::new(next_request);
                                                drop(current_usage);
                                                engine = next; provider_for_turn = engine.current_provider();
                                                let settings = recover_read_lock(&engine.settings, "settings");
                                                model_context_window = settings.context_window_tokens;
                                                api_format = settings.api_format;
                                            }
                                            continue 'api_attempt;
                                        }
                                        if is_retryable_api_error(&api_error) {
                                            recovery_record.rejected(attempt >= max_retries || rate_limit_streak > RATE_LIMIT_MAX_RETRIES);
                                        }
                                        debug!("{}", error.safe_summary());
                                        let details = retry_policy::provider_failure_details(&api_error, response_started || provider_output_published || turn_count > 1);
                                        recovery_record.provider_failed(&details);
                                        let message = match details.category {
                                            kcoder_types::ProviderFailureCategory::AuthenticationError => format!("{error_text}. {}", response_accounting::AUTHENTICATION_HELP),
                                            kcoder_types::ProviderFailureCategory::Forbidden => format!("{error_text}. {}", response_accounting::FORBIDDEN_HELP),
                                            kcoder_types::ProviderFailureCategory::ModelOrRoute => format!("{error_text}. Check model name and provider endpoint."),
                                            kcoder_types::ProviderFailureCategory::InvalidParameter => format!("{error_text}. Check request parameters."),
                                            kcoder_types::ProviderFailureCategory::ContextLengthExceeded => preflight::upstream_context_message(&api_error, request_count, model_context_window, max_tokens),
                                            kcoder_types::ProviderFailureCategory::QuotaExceeded => format!("{error_text}. Check provider quota and billing before retrying."),
                                            _ => error_text,
                                        };
                                        yield engine.native_event_frame_with_epoch(EngineEvent::ProviderFailed { message, details }, native_event_registry.as_ref(), &mut native_event_epoch);
                                        return;
                                    }
                                    Ok(_) => {}
                                    Err(e) => {
                                        if let kcoder_api::ApiErrorKind::PeerTurnAuthorization { summary, .. } = e {
                                            drop(stream);
                                            let message = summary.to_string();
                                            capture.finish_with_summary(summary);
                                            let event = if engine.is_cancelled() {
                                                recovery_record.stop(RecoveryOutcome::Cancelled);
                                                EngineEvent::StreamAborted { reason: message }
                                            } else {
                                                recovery_record.stop(RecoveryOutcome::Failed);
                                                EngineEvent::Error(message)
                                            };
                                            yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                            return;
                                        }
                                        if unfinished_batch && retry_policy::may_retry_generation(&e, attempt)
                                            && (!is_rate_limit_api_error(&e) || attempt < RATE_LIMIT_MAX_RETRIES) {
                                            break 'stream_loop Some(ToolArgumentFailure::interrupted_input(
                                                e, saw_visible_text_delta || path_previews.published(),
                                            ));
                                        }
                                        let response_limit = matches!(&e, kcoder_api::ApiErrorKind::ResponseLimit { .. });
                                        let argument_limit = matches!(&e, kcoder_api::ApiErrorKind::ResponseLimit { resource: "tool_arguments_bytes" | "total_decoded_bytes", .. });
                                        if response_limit || output_limit_reached && !open_tool_blocks.is_empty() {
                                            let message = provider_error_message(&engine.provider_name(), &e);
                                            break 'stream_loop Some(ToolArgumentFailure {
                                                error: e,
                                                message,
                                                can_regenerate: argument_limit || output_limit_reached,
                                                preserve_candidate: false,
                                            });
                                        }
                                        recovery_record.complete(RecoveryOutcome::Failed);
                                        let msg = e.to_string();
                                        let is_stream_idle = e.non_http_error_class()
                                            == Some(kcoder_api::NonHttpErrorClass::StreamIdleTimeout);
                                        capture.finish_with_summary(e.safe_summary());
                                        if allow_text_retry && reasoning_recovery_pre_response && !response_started
                                            && !provider_output_published && attempt < max_retries
                                            && provider_for_turn.supports_image_request_reduction()
                                            && matches!(&e, kcoder_api::ApiErrorKind::Http { metadata, .. } if metadata.status == 413)
                                        {
                                            let reduced = image_recovery.reduce(&e, &mut diagnostic_requests, engine.cancel_token(), recovery_deadline).await;
                                            if let Some(event) = recovery_deadline.stop_event(&engine.cancel_token()) {
                                                recovery_record.stopped(&event);
                                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                                return;
                                            }
                                            if reduced {
                                                attempt += 1;
                                                yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(
                                                    "HTTP 413: retrying once with smaller image copies. Original attachments are unchanged.".into()
                                                ), native_event_registry.as_ref(), &mut native_event_epoch);
                                                continue 'api_attempt;
                                            }
                                        }
                                        if !training_mode && reasoning_recovery_pre_response
                                            && !recovery_disable_reasoning && attempt < max_retries
                                            && can_downgrade_thinking(&e, provider_for_turn.as_ref())
                                        {
                                            attempt += 1;
                                            recovery_disable_reasoning = true;
                                            recovery_record.begin(RecoveryDecision::DowngradeThinking);
                                            yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice("Optional reasoning disabled for this request only; retrying with the same model and history.".into()), native_event_registry.as_ref(), &mut native_event_epoch);
                                            continue 'api_attempt;
                                        }
                                        if http_recovery_action(&e) == Some(HttpRecoveryAction::CompactNow) && (training_mode || reactive_compact_retries != 0 || !reasoning_recovery_pre_response) {
                                            recovery_record.begin(RecoveryDecision::Compact);
                                            recovery_record.complete(RecoveryOutcome::PolicyRejected);
                                        }
                                        if !training_mode
                                            && reasoning_recovery_pre_response
                                            && reactive_compact_retries == 0
                                            && http_recovery_action(&e) == Some(HttpRecoveryAction::CompactNow)
                                        {
                                            reactive_compact_retries = 1;
                                            recovery_record.begin(RecoveryDecision::Compact);
                                            let compaction = engine
                                                .perform_compaction_with_recovery_deadline(
                                                    true, false, true, Some(engine.cancel_token()),
                                                    recovery_deadline,
                                                )
                                                .await;
                                            recovery_record.compact_result(compaction.as_ref().map(|r| r.did_compact).map_err(|_| ()));
                                            if engine.is_cancelled() {
                                                recovery_record.stop(RecoveryOutcome::Cancelled);
                                                if let Err(error) = &compaction {
                                                    warn!("reactive compaction ended with an error during cancellation: {error}");
                                                }
                                                yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted {
                                                    reason: "cancelled by user".into(),
                                                }, native_event_registry.as_ref(), &mut native_event_epoch);
                                                return;
                                            }
                                            if let Some(event) = recovery_deadline.stop_event(&engine.cancel_token()) {
                                                recovery_record.stopped(&event);
                                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                                return;
                                            }
                                            match compaction {
                                                Ok(result) if result.did_compact => {
                                                    yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(format!(
                                                        "Provider rejected the context; reactive compact completed: {} -> {} tokens {}. Retrying once.",
                                                        result.pre_compact_tokens, result.post_compact_tokens, result.timing_label()
                                                    )), native_event_registry.as_ref(), &mut native_event_epoch);
                                                    continue 'turn_loop;
                                                }
                                                Ok(_) | Err(_) => {}
                                            }
                                        }
                                        if is_retryable_api_error(&e) {
                                            if is_rate_limit_api_error(&e) {
                                                rate_limit_streak += 1;
                                            } else {
                                                rate_limit_streak = 0;
                                            }
                                        }
                                        if !response_completed && attempt < max_retries
                                            && retry_policy::may_retry_generation(&e, attempt)
                                            && rate_limit_streak <= RATE_LIMIT_MAX_RETRIES
                                            && goal_budget_grace_tokens.is_none()
                                            && ((empty_retry_prefix && !first_model_progress_seen)
                                                || (allow_text_retry
                                                    && text_recovery.checkpoint(&mut current_blocks)))
                                        {
                                            drop(stream);
                                            let transition = if !training_mode && !response_started && !provider_output_published && turn_count == 1 && !engine.is_cancelled() {
                                                transition_diagnostic_request.as_ref().and_then(|original| engine.try_native_auto_model_transition(original.request()).ok().flatten())
                                            } else { None };
                                            attempt += 1;
                                            let reason = if transition.is_some() { "auto_policy_transition".into() } else { retry_error_summary(&e) };
                                            let idle_note = if is_stream_idle {
                                                Some(
                                                    if first_model_progress_seen {
                                                        graded_idle_timeout(stream_idle_timeout, attempt)
                                                    } else {
                                                        prefill_timeout
                                                    }.as_secs(),
                                                )
                                            } else {
                                                None
                                            };
                                            let delay = provider_retry_delay(&e, base_delay_ms, attempt as u32);
                                            let mut details = provider_retry_details(
                                                &e,
                                                "main",
                                                provider_for_turn.name(),
                                                &model,
                                                attempt,
                                                max_retries,
                                                reason.clone(),
                                                delay,
                                                request_started_at,
                                                turn_started_at,
                                                provider_transport_started_at,
                                                first_token_at,
                                                last_token_at,
                                            );
                                            if let Some(seconds) = idle_note {
                                                details.reason.push_str(&format!(
                                                    "; next idle tolerance={}s",
                                                    seconds
                                                ));
                                            }
                                            recovery_record.begin(RecoveryDecision::RetryWait);
                                            yield engine.native_event_frame_with_epoch(EngineEvent::ProviderRetry(details), native_event_registry.as_ref(), &mut native_event_epoch);
                                            tracing::debug!(attempt, max_retries, ?delay, %reason, "provider request retry");
                                            if let Some(event) = recovery_deadline.backoff(engine.cancel_token(), delay).await {
                                                recovery_record.stopped(&event);
                                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                                return;
                                            }
                                            recovery_record.complete(RecoveryOutcome::WaitCompleted);
                                            if let (Some(next), Some(original)) = (transition, transition_diagnostic_request.as_ref()) {
                                                let mut next_request = original.request().clone();
                                                model = next.model_name(); next_request.model = model.clone();
                                                diagnostic_requests = attempt_diagnostic_requests::AttemptDiagnosticRequests::new(next_request);
                                                drop(current_usage);
                                                engine = next; provider_for_turn = engine.current_provider();
                                                let settings = recover_read_lock(&engine.settings, "settings");
                                                model_context_window = settings.context_window_tokens;
                                                api_format = settings.api_format;
                                            }
                                            continue 'api_attempt;
                                        }
                                        if is_retryable_api_error(&e) {
                                            recovery_record.rejected(attempt >= max_retries || rate_limit_streak > RATE_LIMIT_MAX_RETRIES);
                                        }
                                        let provider = engine.provider_name();
                                        let details = retry_policy::provider_failure_details(&e, response_started || provider_output_published || turn_count > 1);
                                        recovery_record.provider_failed(&details);
                                        let message = if details.category == kcoder_types::ProviderFailureCategory::ContextLengthExceeded {
                                            preflight::upstream_context_message(&e, request_count, model_context_window, max_tokens)
                                        } else if is_stream_idle {
                                            format!(
                                                "{} provider stream idle: {}. Try again or increase the idle timeout.",
                                                provider, msg
                                            )
                                        } else {
                                            debug!("{} provider stream error: {}", provider, e);
                                            provider_error_message(&provider, &e)
                                        };
                                        yield engine.native_event_frame_with_epoch(EngineEvent::ProviderFailed { message, details }, native_event_registry.as_ref(), &mut native_event_epoch);
                                        return;
                                    }
                                }
                            };
                            drop(stream);
                            // A terminal message can be followed by a more precise usage trailer.
                            if let Some((reason, cancelled)) = current_usage.finish_prompt() {
                                goal_budget_grace_tokens = Some(0);
                                yield engine.native_event_frame_with_epoch(goal_budget_notice(&reason, cancelled, true), native_event_registry.as_ref(), &mut native_event_epoch);
                            }
                            for event in path_previews.clear() {
                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                            }
                            if let Some(failure) = tool_argument_failure {
                                capture.finish_with_summary(failure.error.safe_summary());
                                let retry_allowed = failure.can_regenerate && !text_recovery.active()
                                    && !training_mode && !terminal_verdict_turn
                                    && attempt < max_retries && turn_count < max_turns
                                    && goal_budget_grace_tokens.is_none()
                                    && max_duration.is_none_or(|limit| turn_started_at.elapsed() < limit)
                                    && recovery_deadline.stop_event(&engine.cancel_token()).is_none();
                                // No tool in the rejected response has reached dispatch. Reset
                                // its previews and settle the batch before waiting to retry.
                                let rejected = tool_argument_recovery::prepare(
                                    &engine.state, &current_blocks, &current_usage.snapshot, &pending_tool_uses,
                                    tool_argument_recovery::RejectionPolicy {
                                        retry_allowed,
                                        response_committed: response_completed,
                                        preserve_candidate: failure.preserve_candidate,
                                    },
                                );
                                for event in rejected.events {
                                    yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                }
                                if let Some(event) = recovery_deadline.stop_event(&engine.cancel_token()) {
                                    recovery_record.stopped(&event);
                                    yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                    return;
                                }
                                if rejected.regenerate {
                                    for event in std::mem::take(&mut deferred_background_events) {
                                        for event in engine.apply_background_event_with_hooks(event).await {
                                            yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                        }
                                    }
                                    recovery_record.complete(RecoveryOutcome::Failed);
                                    turn_count += 1;
                                    attempt += 1;
                                    rate_limit_streak = 0;
                                    can_drain_turn_steers = true;
                                    let delay = provider_retry_delay(&failure.error, base_delay_ms, attempt as u32);
                                    recovery_record.begin(RecoveryDecision::RetryWait);
                                    yield engine.native_event_frame_with_epoch(EngineEvent::ProviderRetry(provider_retry_details(
                                        &failure.error, "main", provider_for_turn.name(), &model,
                                        attempt, max_retries, retry_error_summary(&failure.error), delay,
                                        request_started_at, turn_started_at, provider_transport_started_at,
                                        first_token_at, last_token_at,
                                    )), native_event_registry.as_ref(), &mut native_event_epoch);
                                    if let Some(event) = recovery_deadline.backoff(engine.cancel_token(), delay).await {
                                        recovery_record.stopped(&event);
                                        yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                        return;
                                    }
                                    recovery_record.complete(RecoveryOutcome::WaitCompleted);
                                    continue 'turn_loop;
                                }
                                let details = retry_policy::provider_failure_details(
                                    &failure.error, response_started || provider_output_published || turn_count > 1,
                                );
                                recovery_record.provider_failed(&details);
                                yield engine.native_event_frame_with_epoch(EngineEvent::ProviderFailed { message: failure.message, details }, native_event_registry.as_ref(), &mut native_event_epoch);
                                return;
                            }
                            capture.finish(None);
                            recovery_record.success();
                            if !background_runs_in_request.is_empty()
                                && let Err(error) = engine.state.flush_history().await.and_then(|()| engine.state.acknowledge_background_runs_in_parent(&background_runs_in_request))
                            {
                                tracing::warn!(%error, "parent response background acknowledgement remains pending");
                            }
                            // A successful stream breaks any consecutive-429 streak so
                            // the smaller rate-limit budget only applies to genuine
                            // back-to-back rate limiting.
                            rate_limit_streak = 0;
                            // A successful response starts a fresh budget for the next request.
                            attempt = 0;
                            recovery_disable_reasoning = false;
                            recovery_deadline = recovery_deadline::RecoveryDeadline::default();
                            final_response_complete = response_completed && ended_normally
                                && message_has_text && !output_limit_reached;
                            break 'api_attempt;
                        }

                        let unavailable_tool_action = unavailable_tools.finish_response();
                        if pending_tool_uses.is_empty() && unavailable_tool_action != UnavailableToolAction::None {
                            // Completed background facts drained during the response must not
                            // disappear when this new no-tool recovery path advances the turn.
                            for event in std::mem::take(&mut deferred_background_events) {
                                for event in engine.apply_background_event_with_hooks(event).await {
                                    yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                }
                            }
                            if unavailable_tool_action == UnavailableToolAction::Stop {
                                yield engine.native_event_frame_with_epoch(EngineEvent::Error(
                                    unavailable_tool_recovery::EXHAUSTED.into()
                                ), native_event_registry.as_ref(), &mut native_event_epoch);
                                break;
                            }
                            if turn_count >= max_turns {
                                yield engine.native_event_frame_with_epoch(EngineEvent::MaxTurnsReached {
                                    max_turns, turn_count: turn_count.saturating_add(1),
                                }, native_event_registry.as_ref(), &mut native_event_epoch);
                                break;
                            }
                            engine.state.add_message(Message::runtime_text(unavailable_tool_recovery::FEEDBACK));
                            can_drain_turn_steers = true;
                            turn_count += 1;
                            continue;
                        }

                        // No tools requested: the turn is complete, unless we have deferred
                        // background events that need to be fed back to the model.
                        if pending_tool_uses.is_empty() {
                            match engine.apply_peer_messages_at_boundary().await {
                                Ok(delivery) => {
                                    for event in delivery.events { yield engine.native_event_frame_with_epoch(event,native_event_registry.as_ref(),&mut native_event_epoch); }
                                    if delivery.has_fresh_delivery {
                                        can_drain_turn_steers=true;
                                        turn_count+=1;
                                        continue;
                                    }
                                },
                                Err(code) => { yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(code),native_event_registry.as_ref(),&mut native_event_epoch); }
                            }
                            let events = std::mem::take(&mut deferred_background_events);
                            if !events.is_empty() {
                                let before_delivery = engine.state.shared_messages_with_revision().1;
                                for event in events {
                                    for event in engine.apply_background_event_with_hooks(event).await {
                                        yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                    }
                                }
                                if engine.state.shared_messages_with_revision().1 != before_delivery {
                                    can_drain_turn_steers = true;
                                    continue;
                                }
                            }

        // A response without tools is also a safety boundary. If the user submits
        // steering while the model streams, continue the same turn after finishing the
        // current assistant message.
                            let steers = turn_steer_session
                                .as_ref()
                                .map(TurnSteerSession::drain_pending)
                                .unwrap_or_default();
                            if !steers.is_empty() {
                                let steer_outcome = engine.apply_turn_steers(steers).await;
                                for event in steer_outcome.events {
                                    yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                }
                                for steer in steer_outcome.applied {
                                    yield engine.native_event_frame_with_epoch(steer.into_event(&mut turn_steer_session), native_event_registry.as_ref(), &mut native_event_epoch);
                                }
                                if steer_outcome.blocked {
                                    let event = if engine.is_cancelled() { EngineEvent::StreamAborted { reason: "cancelled by user".into() } } else { EngineEvent::Error("Queued input could not be applied to its original session; it remains available for review.".into()) };
                                    yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                    return;
                                }
                                can_drain_turn_steers = true;
                                continue;
                            }
                            match engine
                                .apply_pending_subagent_deliveries_at_safe_boundary()
                                .await
                            {
                                Ok(applied) if !applied.is_empty() => {
                                    for steer in applied {
                                        yield engine.native_event_frame_with_epoch(EngineEvent::SubagentUserMessageAdded {
                                            agent_id: steer.agent_id.clone(),
                                            message_id: steer.message_id.clone(),
                                            client_message_id: steer.client_message_id,
                                            message_index: steer.message_index,
                                            text: steer.text,
                                        }, native_event_registry.as_ref(), &mut native_event_epoch);
                                        yield engine.native_event_frame_with_epoch(EngineEvent::SubagentSteerApplied {
                                            agent_id: steer.agent_id,
                                            message_id: steer.message_id,
                                            queue_depth: steer.queue_depth,
                                        }, native_event_registry.as_ref(), &mut native_event_epoch);
                                    }
                                    can_drain_turn_steers = true;
                                    subagent_deliveries_ready_for_next_request = true;
                                    continue;
                                }
                                Ok(_) => {}
                                Err(error) => {
                                    yield engine.native_event_frame_with_epoch(EngineEvent::Error(format!(
                                        "failed to apply queued sub-agent message at final safe boundary: {error:#}"
                                    )), native_event_registry.as_ref(), &mut native_event_epoch);
                                    break;
                                }
                            }
                            if last_response_was_empty {
                                // The model finished a response with no visible text
                                // and no tool calls (e.g. thinking-only). Treating
                                // that as completion would silently end headless
                                // sessions mid-task, so nudge it to continue within a
                                // bounded limit instead.
                                if consecutive_empty_responses >= EMPTY_RESPONSE_NUDGE_LIMIT {
                                    yield engine.native_event_frame_with_epoch(EngineEvent::Error(format!(
                                        "Model returned no visible text or tool calls after {EMPTY_RESPONSE_NUDGE_LIMIT} continuation attempts."
                                    )), native_event_registry.as_ref(), &mut native_event_epoch);
                                    break;
                                } else {
                                    consecutive_empty_responses += 1;
                                    yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(format!(
                                        "Model returned an empty response (no text, no tool calls); nudging it to continue ({consecutive_empty_responses}/{EMPTY_RESPONSE_NUDGE_LIMIT})."
                                    )), native_event_registry.as_ref(), &mut native_event_epoch);
                                    engine.state.add_message(Message::runtime_text(EMPTY_RESPONSE_NUDGE));
                                    can_drain_turn_steers = true;
                                    continue;
                                }
                            }
                            if is_main_thread
                                && let Some(reminder) = engine.todo_idle_update_reminder(
                                    todo_updated_this_turn,
                                    todo_idle_reminder_sent,
                                )
                            {
                                todo_idle_reminder_sent = true;
                                engine.state.add_message(Message::runtime_text(reminder));
                                can_drain_turn_steers = true;
                                continue;
                            }

                            // Stop belongs to turn completion, after all requested tools
                            // have results and queued continuations have been drained.
                            let (stop_events, stop_continuation) = engine.run_stop_hooks().await;
                            for event in stop_events {
                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                            }
                            if stop_continuation {
                                if goal_progress.hook_stop(&engine) {
                                    yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice("Goal paused by a Stop hook.".into()), native_event_registry.as_ref(), &mut native_event_epoch);
                                }
                                break;
                            }

        // Closing and the final drain must share one lock. New input after closure
        // receives NoActiveTurn explicitly and is retained by the caller for the next turn.
                            let boundary = turn_steer_session
                                .as_mut()
                                .map(TurnSteerSession::finish_or_drain)
                                .unwrap_or(TurnSteerBoundary::Finished);
                            if let TurnSteerBoundary::Pending(steers) = boundary {
                                let steer_outcome = engine.apply_turn_steers(steers).await;
                                for event in steer_outcome.events {
                                    yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                }
                                for steer in steer_outcome.applied {
                                    yield engine.native_event_frame_with_epoch(steer.into_event(&mut turn_steer_session), native_event_registry.as_ref(), &mut native_event_epoch);
                                }
                                if steer_outcome.blocked {
                                    let event = if engine.is_cancelled() { EngineEvent::StreamAborted { reason: "cancelled by user".into() } } else { EngineEvent::Error("Queued input could not be applied to its original session; it remains available for review.".into()) };
                                    yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                                    return;
                                }
                                can_drain_turn_steers = true;
                                continue;
                            }
                            if let Some(notice) = goal_progress.finish(&engine) {
                                yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(notice), native_event_registry.as_ref(), &mut native_event_epoch);
                            }
                            engine.maybe_spawn_session_memory_update(turn_count, &recent_tools);
                            if is_main_thread {
                                engine.record_skill_review_tool_calls(&recent_tools);
                            }
                            engine.maybe_spawn_auto_curator();
                            // A normal terminal answer in the closing window is complete.
                            // Pending tool batches still hit the next budget boundary.
                            if duration_final_subturn_granted && !final_response_complete {
                                yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted {
                                    reason: "max_duration".to_string(),
                                }, native_event_registry.as_ref(), &mut native_event_epoch);
                            }
                            break;
                        }

                        // Execute pending tools concurrently and feed the results back
                        // to the model in a single user message. TUI result events are
                        // yielded as soon as each tool completes, while the final
                        // tool_result blocks stay in the order the assistant requested
                        // them.
                        let tool_batch_queued = tracing::enabled!(target: "kcoder::tool_timing", tracing::Level::DEBUG)
                            .then(Instant::now);
                        let _peer_tool_batch = match engine.begin_peer_tool_invocation().await {
                            Ok(invocation) => invocation,
                            Err(code) => {
                                yield engine.native_event_frame_with_epoch(EngineEvent::Error(code), native_event_registry.as_ref(), &mut native_event_epoch);
                                return;
                            }
                        };
                        let storage = ToolResultStorage::new(engine.session_dir());
                        let (max_out, head_out, tail_out) = {
                            let s = recover_read_lock(&engine.settings, "settings");
                            (
                                s.max_tool_output_bytes,
                                s.tool_output_head_bytes,
                                s.tool_output_tail_bytes,
                            )
                        };
                        goal_progress.batch(&engine, &pending_tool_uses);
                        let tool_count = pending_tool_uses.len();
                        let pending_tool_meta: Vec<(String, String)> = pending_tool_uses
                            .iter()
                            .map(|(id, name, _)| (id.clone(), name.clone()))
                            .collect();
                        let tool_items: Vec<ToolUseItem> = pending_tool_uses
                            .into_iter()
                            .enumerate()
                            .map(|(index, (id, name, input))| ToolUseItem {
                                index,
                                id,
                                name,
                                input,
                            })
                            .collect();
                        let arrangement_mode = engine.is_arrangement_mode_active();
                        // A provider may emit unsolicited tool calls even when tools were
                        // omitted. Execute only names attached to this exact request, not
                        // a later live capability/profile configuration. Existing runtime
                        // permission checks may further restrict this immutable allowset.
                        let active_tools = Arc::new(if request_tool_names.is_empty() {
                            ToolRegistry::new()
                        } else {
                            engine.active_tool_registry_for_mode(arrangement_mode).filtered_to_names(&request_tool_names)
                        });
                        native_event_registry = Some(active_tools.as_ref().clone());
                        let groups = partition_tool_uses(&engine, tool_items, active_tools.as_ref(), Some(deferred_tool_snapshot.as_ref()));

                        let mut tool_result_blocks: Vec<Option<ContentBlock>> =
                            (0..tool_count).map(|_| None).collect();
                        let mut tool_user_context: Vec<Option<Vec<ContentBlock>>> =
                            (0..tool_count).map(|_| None).collect();
                        let mut background_result_deliveries = Vec::new();
                        let mut web_source_receipts = Vec::new();
                        let mut widget_references = Vec::new();
                        let mut cancelled_during_tools = false;
                        let mut completed_tool_calls: Vec<(String, bool)> = Vec::new();
                        let mut permission_denial_outcomes: Vec<Option<String>> =
                            (0..tool_count).map(|_| None).collect();

                        let run_tool_item = |item: ToolUseItem| {
                            let engine = engine.clone();
                            let storage = storage.clone();
                            let active_tools = active_tools.clone();
                            let deferred_tool_snapshot = deferred_tool_snapshot.clone();
                            let wait_shortening = wait_shortening.clone().filter(|_| is_shortenable_wait(&item.name));
                            async move {
                                let ToolUseItem {
                                    index,
                                    id,
                                    name,
                                    input,
                                } = item;
                                let started = tool_batch_queued.map(|queued| (queued, Instant::now()));
                                let result = engine
                                    .execute_model_request_tool_observed(
                                        &id,
                                        &name,
                                        input,
                                        prompt,
                                        crate::deferred_tool_dispatch::ModelToolRegistry {
                                            native: active_tools.as_ref(),
                                            deferred: deferred_tool_snapshot.as_ref(),
                                            arrangement_mode,
                                            wait_shortening,
                                        },
                                    )
                                    .await;
                                let timing = started.map(|(queued, started)| (queued, started, Instant::now()));
                                match result {
                                    Ok((mut output, decision, _modified_input, hook_events)) => {
                                        let is_error =
                                            output.is_error || decision == PermissionDecision::Deny;
                                        let permission_denied = hook_events
                                            .iter()
                                            .any(|event| matches!(event, EngineEvent::ToolDenied { .. }));

                                        // Defense in depth: even if a tool returned a
                                        // multi-megabyte payload without going through
                                        // `ctx.truncate`, cap it here before any of it
                                        // reaches the TUI / next API request.
                                        if max_out > 0 {
                                            let infos =
                                                kcoder_tools::truncate_tool_output_in_place(
                                                    &mut output.content,
                                                    max_out,
                                                    head_out,
                                                    tail_out,
                                                );
                                            if !infos.is_empty() {
                                                debug!(
                                                    "tool {} returned {} bytes of output; truncated to {} bytes",
                                                    name,
                                                    infos[0].original_bytes,
                                                    infos[0].kept_bytes
                                                );
                                            }
                                        }

                                        // Clone the content so we can keep `output`
                                        // intact for the result event emitted after
                                        // all tools finish.
                                        let mut content = output.content.clone();

                                        // Persist very large tool results to disk and
                                        // replace them with a preview reference.
                                        if let Err(e) =
                                            storage.enforce_tool_result(&name, &id, &mut content).await
                                        {
                                            warn!(
                                                "failed to enforce tool result storage for {}: {}",
                                                name, e
                                            );
                                        }

                                        trace_tool_latency(
                                            &name,
                                            timing,
                                            if permission_denied { "denied" } else if is_error { "error" } else { "ok" },
                                        );
                                        Ok((
                                            index,
                                            id,
                                            name,
                                            output,
                                            hook_events,
                                            content,
                                            is_error,
                                            permission_denied,
                                        ))
                                    }
                                    Err(e) => {
                                        trace_tool_latency(&name, timing, "error");
                                        error!("tool {} execution failed: {}", name, e);
                                        Err((index, id, name, e))
                                    }
                                }
                            }
                        };

                        'tool_groups: for group in groups {
                            let concurrency = group.concurrency(&engine);
                            let mut tool_futures =
                                tool_batch_events(group.items, concurrency, &run_tool_item);
                            while let Some(event) = tokio::select! {
                                biased;
                                _ = engine.cancel_token().cancelled_owned() => {
                                    cancelled_during_tools = true;
                                    break 'tool_groups;
                                }
                                event = tool_futures.next() => event,
                            } {
                                let result = match event {
                                    ToolBatchEvent::Started { id, name } => {
                                        recent_tools.push(name.clone());
                                        if !engine.cancel_token().is_cancelled() {
                                            yield engine.native_event_frame_with_epoch(EngineEvent::ToolExecutionStarted {
                                                id,
                                                name,
                                            }, native_event_registry.as_ref(), &mut native_event_epoch);
                                        }
                                        continue;
                                    }
                                    ToolBatchEvent::Completed(result) => result,
                                };
                                match result {
                                    Ok((index, id, name, output, hook_events, content, is_error, permission_denied)) => {
                                        goal_progress.observe(&engine, &id, &name, &output.content, is_error);
                                        completed_tool_calls.push((name.clone(), is_error));
                                        if permission_denied {
                                            permission_denial_outcomes[index] =
                                                Some(permission_capability_class(&name));
                                        }
                                        for ev in hook_events {
                                            yield engine.native_event_frame_with_epoch(ev, native_event_registry.as_ref(), &mut native_event_epoch);
                                        }
                                        web_source_receipts.extend(output.execution_metadata.iter().filter_map(|metadata| match metadata {
                                            kcoder_tools::ToolExecutionMetadata::WebSources(receipt) if receipt.matches(&engine.session_id(), &id) => Some(receipt.clone()),
                                            _ => None,
                                        }));
                                        background_result_deliveries.extend(output.execution_metadata.iter().filter_map(|metadata| match metadata {
                                            kcoder_tools::ToolExecutionMetadata::BackgroundResultDelivery { run } => Some(run.clone()),
                                            _ => None,
                                        }));
                                        yield engine.native_event_frame_with_epoch(EngineEvent::ToolResult {
                                            id: id.clone(),
                                            name: name.clone(),
                                            output: output.clone(),
                                        }, native_event_registry.as_ref(), &mut native_event_epoch);
                                        if let Some(reference) = engine.widget_render_reference(&output) {
                                            widget_references.push((index, reference));
                                        }
                                        tool_result_blocks[index] = Some(ContentBlock::ToolResult {
                                            tool_use_id: id,
                                            content,
                                            is_error: Some(is_error),
                                        });
                                        tool_user_context[index] = Some(output.user_context);
                                    }
                                    Err((index, id, name, e)) => {
                                        completed_tool_calls.push((name.clone(), true));
                                        let output = ToolOutput::error(format!("Error: {}", e));
                                        web_source_receipts.extend(output.execution_metadata.iter().filter_map(|metadata| match metadata {
                                            kcoder_tools::ToolExecutionMetadata::WebSources(receipt) if receipt.matches(&engine.session_id(), &id) => Some(receipt.clone()),
                                            _ => None,
                                        }));
                                        background_result_deliveries.extend(output.execution_metadata.iter().filter_map(|metadata| match metadata {
                                            kcoder_tools::ToolExecutionMetadata::BackgroundResultDelivery { run } => Some(run.clone()),
                                            _ => None,
                                        }));
                                        yield engine.native_event_frame_with_epoch(EngineEvent::ToolResult {
                                            id: id.clone(),
                                            name: name.clone(),
                                            output: output.clone(),
                                        }, native_event_registry.as_ref(), &mut native_event_epoch);
                                        tool_result_blocks[index] = Some(ContentBlock::ToolResult {
                                            tool_use_id: id,
                                            content: output.content,
                                            is_error: Some(true),
                                        });
                                    }
                                }
                            }
                        }

                        engine.append_widget_render_feedback(widget_references, &mut tool_result_blocks, &mut widget_render_repairs_remaining).await;
                        cancelled_during_tools |= engine.is_cancelled();
                        let mut interrupted_tools = Vec::new();
                        if cancelled_during_tools {
                            for (index, block) in tool_result_blocks.iter_mut().enumerate() {
                                if block.is_some() {
                                    continue;
                                }
                                let Some((id, name)) = pending_tool_meta.get(index).cloned() else {
                                    continue;
                                };
                                let output = ToolOutput::interrupted();
                                *block = Some(ContentBlock::ToolResult {
                                    tool_use_id: id.clone(),
                                    content: output.content.clone(),
                                    is_error: Some(true),
                                });
                                interrupted_tools.push(EngineEvent::ToolResult { id, name, output });
                            }
                        }
                        let mut permission_denial_limit_reached = None;
                        if stop_on_permission_denial && !cancelled_during_tools {
                            for capability in permission_denial_outcomes {
                                let Some(capability) = capability else {
                                    continue;
                                };
                                if permission_denial_streak.0.as_deref() == Some(capability.as_str()) {
                                    permission_denial_streak.1 += 1;
                                } else {
                                    permission_denial_streak = (Some(capability.clone()), 1);
                                }
                                if permission_denial_streak.1 >= permission_denial_limit {
                                    permission_denial_limit_reached = Some((
                                        capability,
                                        permission_denial_streak.1,
                                    ));
                                    break;
                                }
                            }
                        }
                        let tool_result_blocks: Vec<ContentBlock> =
                            tool_result_blocks.into_iter().flatten().collect();
                        let todo_update_reminder = if cancelled_during_tools {
                            None
                        } else {
                            engine.todo_update_reminder_after_tools(&completed_tool_calls)
                        };
                        if completed_tool_calls
                            .iter()
                            .any(|(name, is_error)| name == "TodoWrite" && !*is_error)
                        {
                            todo_updated_this_turn = true;
                        }

                        // Append a user message containing all tool results so the model can continue.
                        let tool_result_message = Message::User { content: tool_result_blocks, origin: kcoder_types::MessageOrigin::Runtime , agent_message: None };
                        if background_result_deliveries.is_empty() {
                            if let Err(error) = engine.state.add_message_with_web_sources(tool_result_message, web_source_receipts) {
                                yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted { reason: format!("web_sources_persistence_failed: {error:#}") }, native_event_registry.as_ref(), &mut native_event_epoch);
                                break;
                            }
                            // The next model request must not consume a tool batch that only
                            // exists in memory. Flush the assistant call and all results together.
                            if !cancelled_during_tools
                                && let Err(error) = engine.state.flush_history().await
                            {
                                warn!(%error, "tool result batch could not be confirmed in history");
                                yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted { reason: "tool_result_persistence_unconfirmed".into() }, native_event_registry.as_ref(), &mut native_event_epoch);
                                break;
                            }
                        } else {
                            let message_id = uuid::Uuid::new_v4().to_string();
                            if let Err(error) = engine.state.reserve_background_result_delivery(&background_result_deliveries, &message_id) {
                                yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted { reason: format!("background_result_reservation_failed: {error:#}") }, native_event_registry.as_ref(), &mut native_event_epoch);
                                break;
                            }
                            if let Err(error) = engine.state.commit_message_with_uuid_and_web_sources(tool_result_message, &message_id, web_source_receipts).await {
                                let _ = engine.state.release_background_result_delivery(&background_result_deliveries, &message_id);
                                yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted { reason: format!("background_result_persistence_failed: {error:#}") }, native_event_registry.as_ref(), &mut native_event_epoch);
                                break;
                            }
                            for run in &background_result_deliveries {
                                if let Err(error) = engine.state.confirm_background_result_delivery(run, &message_id) {
                                    tracing::warn!(run_id = %run.run_id, %error, "background result receipt remains pending");
                                }
                            }
                        }
                        for content in tool_user_context.into_iter().flatten() {
                            let content=engine.deduplicate_imported_instruction_context(content);
                            if !content.is_empty() {
                                engine.state.add_message(Message::User { content, origin: kcoder_types::MessageOrigin::Runtime , agent_message: None });
                            }
                        }
                        if let Some(reminder) = todo_update_reminder {
                            engine.state.add_message(Message::runtime_text(reminder));
                        }

                        if cancelled_during_tools {
                            // A terminal event can make the caller drop the stream immediately.
                            // Commit the finished results and their evidence before yielding it.
                            if let Err(error) = engine.state.flush_history().await {
                                warn!(%error, "interrupted tool results could not be flushed");
                            }
                            for event in interrupted_tools {
                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                            }
                            yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted {
                                reason: "cancelled by user".into(),
                            }, native_event_registry.as_ref(), &mut native_event_epoch);
                            break;
                        }

                        if let Some((capability, count)) = permission_denial_limit_reached {
                            yield engine.native_event_frame_with_epoch(EngineEvent::SystemNotice(format!(
                                "Unattended permission guard stopped the tool loop after {count} consecutive `{capability}` denials. Minimum capability required: {}.",
                                permission_capability_hint(&capability)
                            )), native_event_registry.as_ref(), &mut native_event_epoch);
                            yield engine.native_event_frame_with_epoch(EngineEvent::StreamAborted {
                                reason: format!("permission_denial_limit:{capability}"),
                            }, native_event_registry.as_ref(), &mut native_event_epoch);
                            break;
                        }

                        // Tool results are durable. Deliver before background hooks and next-request preparation.
                        if turn_count < max_turns && unavailable_tool_action != UnavailableToolAction::Stop {
                            for event in peer_boundary.after_tools(&engine, turn_steer_session.as_ref()).await {
                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                            }
                        }
                        let events = std::mem::take(&mut deferred_background_events);
                        for event in events {
                            for event in engine.apply_background_event_with_hooks(event).await {
                                yield engine.native_event_frame_with_epoch(event, native_event_registry.as_ref(), &mut native_event_epoch);
                            }
                        }

                        can_drain_turn_steers = true;

                        // Stop a verifier with a recorded vote at the complete tool-batch boundary.
                        if engine.terminal_verdict_turn.load(Ordering::SeqCst)
                            && (recover_read_lock(
                                &engine.verifier_vote_channel,
                                "verifier_vote_channel",
                            )
                            .as_ref()
                            .is_some_and(|channel| channel.recorded_vote().is_some())
                                || recover_read_lock(
                                    &engine.review_vote_channel,
                                    "review_vote_channel",
                                )
                                .as_ref()
                                .is_some_and(|channel| channel.recorded_vote().is_some()))
                        {
                            break;
                        }

                        // Mixed responses finish every legitimate tool pair before recovery stops
                        // or appends feedback. Rejected arguments never enter that batch.
                        match unavailable_tool_action {
                            UnavailableToolAction::Stop => {
                                yield engine.native_event_frame_with_epoch(EngineEvent::Error(
                                    unavailable_tool_recovery::EXHAUSTED.into()
                                ), native_event_registry.as_ref(), &mut native_event_epoch);
                                break;
                            }
                            UnavailableToolAction::Retry => engine.state.add_message(
                                Message::runtime_text(unavailable_tool_recovery::FEEDBACK)),
                            UnavailableToolAction::None => {}
                        }

                        // Recursion boundary: turn count increments only when tool
                        // results are about to be sent back to the API.
                        let next_turn_count = turn_count + 1;
                        if next_turn_count > max_turns {
                            yield engine.native_event_frame_with_epoch(EngineEvent::MaxTurnsReached {
                                max_turns,
                                turn_count: next_turn_count,
                            }, native_event_registry.as_ref(), &mut native_event_epoch);
                            break;
                        }
                        turn_count = next_turn_count;
                    }
                });
        crate::stream_owner::wrap(owner_engine, inner, prepared_owner, is_main_thread)
    }
}
