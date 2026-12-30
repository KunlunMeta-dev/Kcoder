//! Terminal and engine startup wiring; public REPL entry point.

use super::*;

/// Run the REPL backed by a QueryEngine.
pub async fn run_repl_with_engine(
    engine: QueryEngine,
    startup_notice: Option<String>,
) -> Result<()> {
    run_repl_with_engine_version(engine, startup_notice, "unknown").await
}

/// Run the REPL with the version of the owning executable.
pub async fn run_repl_with_engine_version(
    engine: QueryEngine,
    startup_notice: Option<String>,
    product_version: &str,
) -> Result<()> {
    run_repl_with_startup_command(engine, startup_notice, product_version, None).await
}

/// Dispatch the Studio-owned terminal's initial command on the normal TUI route.
pub async fn run_repl_with_startup_command(
    mut engine: QueryEngine,
    startup_notice: Option<String>,
    product_version: &str,
    startup_command: Option<String>,
) -> Result<()> {
    migration_terminal::capture_launch(&engine.state.cwd());
    let tui_settings = recover_read_lock(&engine.settings, "engine.settings")
        .tui
        .clone();
    configure_tui_alternate_screen(tui_settings.no_alt_screen, tui_settings.alternate_screen);
    engine = engine.with_tool_path_previews(tui_settings.path_preview.enabled);

    let defaults = ReplApp::default();
    // Capture the live owner before projecting any of its conversation.
    let mut app = ReplApp {
        product_version: product_version.to_string(),
        input_session_owner: Some(engine.state.inspection_lifecycle_identity()),
        ..defaults
    };
    if let Some(command) = startup_command.as_deref() {
        let (name, _) = parse_slash_input(command);
        anyhow::ensure!(
            app.slash_registry.get(name).is_some(),
            "Unknown KCoder slash command"
        );
    }
    app.refresh_engine_metadata(&engine);
    let restored_messages = web_sources::messages_for_state(&engine.state);
    if !restored_messages.is_empty() {
        app.replace_web_history(&restored_messages);
        app.reconcile_subagent_panels_from_engine(&engine);
    }
    seed_startup_messages(&mut app, startup_notice);
    if !restored_messages.is_empty() {
        crate::session_recovery::offer(&mut app, &engine);
    }
    if !restored_messages.is_empty() && engine.state.session_mode().is_orchestrate() {
        let store = kcoder_state::orchestrate_store::PlanStore::for_workspace(&engine.state.cwd());
        if let Ok(snapshot) = store.read_active_work()
            && snapshot.work.progress.completed < snapshot.work.progress.total
        {
            app.push_message(
                MessageRole::System,
                format!(
                    "Detected unfinished Orchestrate work `{}` ({}, revision {}, progress {}/{}). The active plan and bounded notepad context were restored; child-agent transcripts are not resurrected automatically. Use `/work status` to inspect it or `/work select <work_id>` to choose another work.",
                    snapshot.work.display_slug,
                    snapshot.work.work_id,
                    snapshot.work.revision,
                    snapshot.work.progress.completed,
                    snapshot.work.progress.total,
                ),
            );
        } else if let Ok(works) = store.list_works() {
            let candidates = works
                .into_iter()
                .filter(|snapshot| snapshot.work.progress.completed < snapshot.work.progress.total)
                .collect::<Vec<_>>();
            if !candidates.is_empty() {
                let choices = candidates
                    .iter()
                    .map(|snapshot| {
                        format!("{} ({})", snapshot.work.display_slug, snapshot.work.work_id)
                    })
                    .collect::<Vec<_>>()
                    .join(", ");
                app.push_message(
                    MessageRole::System,
                    format!(
                        "Detected unfinished Orchestrate work without an active pointer: {choices}. Use `/work select <work_id>` explicitly before continuing; child-agent transcripts are not resurrected."
                    ),
                );
            }
        }
    }
    restore_input_history(&mut app, &engine);

    // Complete the sole terminal probe before automatic theme warmup and cache failures so repeated color replies cannot enter the composer.
    let startup_probe = terminal_modes::startup_probe();
    terminal_palette::set_default_colors_from_startup_probe(startup_probe.default_colors);

    // Pre-load Markdown/syntax-highlighting resources off the UI thread so the
    // first terminal draw does not stutter on syntect asset initialization.
    let code_theme = recover_read_lock(&engine.settings, "engine.settings")
        .code_theme
        .clone();
    let _ = tokio::task::spawn_blocking(move || crate::markdown::warm_up(&code_theme)).await;

    let (raw_tx, mut rx) = mpsc::channel::<AppEvent>(APP_EVENT_CHANNEL_CAPACITY);
    let tx = AppEventSender::new(raw_tx);

    // Run the terminal startup probe BEFORE spawning the crossterm event
    // reader. crossterm 0.28's input parser has no OSC state machine: when it
    // sees the OSC 10/11 query replies (e.g. `\x1B]10;rgb:cccc/cccc/cccc\x1B\\`)
    // it falls back to per-byte parsing and converts the payload into a
    // stream of `KeyCode::Char` events. If the crossterm reader is already
    // polling on stdin when the probe fires, it can race the probe for those
    // response bytes and leak them straight into the prompt buffer.
    // Drain anything that arrived on stdin during the probe window (including
    // any OSC bytes that crossterm may have read concurrently) so the
    // EventStream starts on a clean buffer.
    flush_terminal_input_buffer();

    // Spawn a terminal event reader. It can be paused while an external
    // interactive program owns stdin.
    let terminal_events = spawn_terminal_event_reader(tx.clone());

    spawn_signal_listener(tx.clone());
    let frame_requester = FrameRequester::new(tx.clone());

    let prompt = TuiPermissionPrompt::new(tx.clone());
    engine.set_user_questioner(Arc::new(TuiUserQuestioner::new(tx.clone())));

    // Two cooperating watchers sit on the engine's background-job broadcast:
    //
    // 1. The "injection" watcher is the only one that drains the engine's
    //    own `background_job_rx`. It calls
    //    `QueryEngine::flush_background_jobs` so the corresponding
    //    `<subagent_notification .../>` lands in the main conversation. It
    //    asks the TUI event loop to schedule follow-up work, but never
    //    touches the user prompt queue or starts turns directly.
    //
    // 2. The "tui" watcher subscribes to a *separate* broadcast receiver
    //    (via `subscribe_background_jobs`) and only feeds the TUI a tiny
    //    status hint. The hint is not written to the transcript; it only
    //    updates compact status surfaces, so the user sees delegated work
    //    state without it appearing in the transcript or being confused for
    //    assistant output.
    {
        let injection_engine = engine.clone();
        let followup_tx = tx.clone();
        tokio::spawn(async move {
            let mut last_goal_wake: Option<String> = None;
            // The injection watcher owns the engine's primary receiver. We
            // can subscribe to a fresh broadcast receiver for the TUI
            // watcher; they coexist without starving each other as long as
            // only the injection one drains engine state.
            //
            // To avoid double-broadcasting, we re-implement the polling
            // loop here using `try_recv` semantics: every 100 ms we ask the
            // engine to flush whatever it has buffered and then act on it.
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                // While a turn stream is alive the engine turn loop owns
                // background event delivery: it defers events and injects them
                // at the next protocol boundary. Flushing here would race that
                // claim and turn a same-turn continuation into a spurious extra
                // follow-up turn. The next 100 ms tick after the turn ends
                // picks the event up instead (nothing else drains the receiver
                // in that gap, so no event can be lost).
                if injection_engine.turn_driver_active() {
                    continue;
                }
                // Cheap idle-tick poll for the automatic curator and the
                // idle-time skill review. Once the TUI event loop is gone the
                // process is shutting down, so no new maintenance starts.
                if !followup_tx.is_closed() {
                    injection_engine.poll_idle_maintenance();
                }
                let drained = injection_engine.flush_background_jobs_with_hooks().await;
                for event in &drained {
                    if let EngineEvent::HookMessage { text, is_error } = event {
                        let _ = followup_tx
                            .send_ordered(AppEvent::SystemNotice(if *is_error {
                                format!("[hook error] {}", text)
                            } else {
                                text.clone()
                            }))
                            .await;
                    }
                }
                // Only terminal jobs eligible for delivery to the parent wake the model.
                let followup_events: Vec<EngineEvent> = drained
                    .iter()
                    .filter(|event| injection_engine.background_event_triggers_followup(event))
                    .cloned()
                    .collect();
                let active_goal_id =
                    active_goal_for_continuation(&injection_engine).map(|goal| goal.goal_id);
                if !followup_events.is_empty() {
                    // Mirror `events` one-to-one: an id-less event becomes an
                    // empty id (which always survives validation) instead of
                    // being dropped, so `ids` and `events` can never
                    // desynchronize under `zip` in the enqueue/merge paths.
                    let ids = followup_events
                        .iter()
                        .map(|event| {
                            event
                                .background_identity()
                                .map(|identity| {
                                    serde_json::to_string(&identity.run)
                                        .expect("serializable run key")
                                })
                                .unwrap_or_else(|| {
                                    background_event_id(event).unwrap_or_default().to_string()
                                })
                        })
                        .collect::<Vec<_>>();
                    let events = followup_events
                        .iter()
                        .map(format_background_event)
                        .collect::<Vec<_>>();
                    let summary = events.join(" ");
                    let _ = followup_tx
                        .send_ordered(AppEvent::BackgroundFollowupRequested {
                            ids,
                            events,
                            summary,
                        })
                        .await;
                    if active_goal_id.is_none() {
                        last_goal_wake = None;
                    }
                } else if let Some(goal_id) = active_goal_id {
                    if last_goal_wake.as_deref() != Some(goal_id.as_str())
                        && followup_tx.send_ordered(AppEvent::TurnWakeRequested).await
                    {
                        last_goal_wake = Some(goal_id);
                    }
                } else {
                    last_goal_wake = None;
                }
            }
        });
    }
    {
        let bg_tx = tx.clone();
        let mut bg_rx = engine.subscribe_background_jobs();
        let bg_diagnostic_engine = engine.clone();
        tokio::spawn(async move {
            // Broadcasts cover only the current process. Rebuild panels from persisted task
            // sidecars at startup so normal restarts show paused, stopped, and running sub-agents.
            for event in reconciled_subagent_task_events(&bg_diagnostic_engine) {
                if !bg_tx.send_ordered(event).await {
                    return;
                }
            }
            let mut seen_background_events = std::collections::HashSet::new();
            let mut background_event_order = std::collections::VecDeque::new();
            'watcher: loop {
                let event = match bg_rx.recv().await {
                    Ok(event) => event,
                    Err(error) => {
                        if let Some(app_event) = background_watcher_error_event(error) {
                            if !bg_tx.send_ordered(app_event).await {
                                break;
                            }
                            for event in reconciled_subagent_task_events(&bg_diagnostic_engine) {
                                if !bg_tx.send_ordered(event).await {
                                    break 'watcher;
                                }
                            }
                            continue;
                        }
                        break;
                    }
                };
                if let Some(identity) = event.identity() {
                    if !seen_background_events.insert(identity.event_id.clone()) {
                        continue;
                    }
                    background_event_order.push_back(identity.event_id.clone());
                    if background_event_order.len() > 4096
                        && let Some(oldest) = background_event_order.pop_front()
                    {
                        seen_background_events.remove(&oldest);
                    }
                    if bg_diagnostic_engine
                        .state
                        .task(&identity.run.agent_id)
                        .is_none_or(|task| task.background_run.as_ref() != Some(&identity.run))
                    {
                        // A deleted or superseded run must not recreate the current status panel.
                        continue;
                    }
                }
                let app_event = match event.into_payload() {
                    BackgroundJobEvent::Scoped { .. } => {
                        unreachable!("into_payload unwraps scoped events")
                    }
                    BackgroundJobEvent::Started {
                        id,
                        description,
                        continuation,
                    } => AppEvent::BackgroundJobStarted {
                        id,
                        description,
                        continuation,
                    },
                    BackgroundJobEvent::Associated {
                        id,
                        tool_call_id,
                        run_in_background,
                    } => AppEvent::BackgroundJobAssociated {
                        id,
                        tool_call_id,
                        run_in_background,
                    },
                    BackgroundJobEvent::Promoted { id } => AppEvent::BackgroundJobPromoted { id },
                    BackgroundJobEvent::Progress {
                        id,
                        message,
                        detail,
                        current,
                        total,
                    } => AppEvent::BackgroundJobProgress {
                        id,
                        message,
                        detail,
                        current,
                        total,
                    },
                    BackgroundJobEvent::SubagentSteerApplied {
                        id,
                        message_id,
                        queue_depth,
                    } => AppEvent::SubagentSteerApplied {
                        id,
                        message_id,
                        queue_depth,
                    },
                    BackgroundJobEvent::Completed { id, output } => {
                        // Status indicator only — the engine already has the
                        // actual result, the model has been (or will be)
                        // nudged via `<subagent_notification .../>`, and the
                        // transcript stays clean.
                        let text = content_blocks_text(&output.content);
                        AppEvent::BackgroundJobCompleted {
                            id,
                            summary: (!text.trim().is_empty())
                                .then(|| truncate_display_text(text.trim(), 2_000)),
                        }
                    }
                    BackgroundJobEvent::Failed { id, error, .. } => {
                        append_repl_exit_diagnostic(
                            &bg_diagnostic_engine,
                            "background_job_failed",
                            &format!("{id}: {error}"),
                        );
                        AppEvent::BackgroundJobFailed { id, error }
                    }
                    BackgroundJobEvent::Paused { id, reason } => {
                        let reason = orchestrate_agent_terminal_control_detail(
                            &bg_diagnostic_engine,
                            &id,
                            &reason,
                        );
                        AppEvent::BackgroundJobPaused { id, reason }
                    }
                    BackgroundJobEvent::Halted { id, reason } => {
                        let reason = orchestrate_agent_terminal_control_detail(
                            &bg_diagnostic_engine,
                            &id,
                            &reason,
                        );
                        AppEvent::BackgroundJobHalted { id, reason }
                    }
                    BackgroundJobEvent::Cancelled { id, .. } => {
                        AppEvent::BackgroundJobCancelled { id }
                    }
                };
                if !bg_tx.send_ordered(app_event).await {
                    break;
                }
            }
        });
    }
    {
        let cron_tx = tx.clone();
        let cron_scheduler = engine.cron_scheduler();
        let mut cron_rx = engine.subscribe_cron();
        tokio::spawn(async move {
            while let Ok(fire) = cron_rx.recv().await {
                let folded = if fire.coalesced == 0 {
                    String::new()
                } else {
                    format!(
                        " {} additional missed trigger(s) were coalesced.",
                        fire.coalesced
                    )
                };
                let event = format!(
                    "[scheduled task {} due at {}] {}{}",
                    fire.id, fire.scheduled_at, fire.prompt, folded
                );
                if !cron_tx
                    .send_ordered(AppEvent::BackgroundFollowupRequested {
                        ids: vec![String::new()],
                        events: vec![event.clone()],
                        summary: event,
                    })
                    .await
                {
                    break;
                }
                // Acknowledge only queue delivery, never model/tool execution.
                // Failure leaves the durable receipt uncertain; do not resend.
                if cron_scheduler.acknowledge_delivery(&fire).is_err() {
                    let _ = cron_tx.send_ordered(AppEvent::SystemNotice(
                        format!("Scheduled task {} was queued, but its delivery record could not be saved. Inspect cron delivery diagnostics before retrying.", fire.id),
                    )).await;
                }
            }
        });
    }

    let (mut terminal, mut terminal_guard) = init_kcoder_terminal(startup_probe)?;
    let result = repl_loop(
        &mut terminal,
        &mut engine,
        &mut app,
        &mut rx,
        tx,
        &mut terminal_guard,
        terminal_events,
        frame_requester,
        prompt,
        startup_command,
    )
    .await;
    // An event-loop failure can bypass the normal Quit action. Any original
    // input still in flight remains unknown and must not enter teardown work.
    let admission_owner = app
        .input_admission
        .as_ref()
        .map(|admission| admission.owner.clone());
    let steer_owner = app.pending_turn_steers.iter().find_map(|pending| {
        pending
            .message
            .owner
            .as_ref()
            .filter(|owner| {
                app.input_session_owner
                    .as_ref()
                    .is_none_or(|current| owner.same_lifecycle(current))
            })
            .cloned()
    });
    if admission_owner.is_some() || steer_owner.is_some() {
        app.mark_input_uncertain_for(admission_owner.or(steer_owner));
        if let Some(admission) = app.input_admission.as_mut() {
            admission.cancel_dispatch();
        }
    }
    // This best-effort synchronous diagnostic could wait on the same
    // unavailable history source as the original input's pending write.
    if !app.has_current_input_uncertainty() {
        match &result {
            Ok(()) => append_repl_exit_diagnostic(&engine, "exit", "success"),
            Err(error) => {
                append_repl_exit_diagnostic(&engine, "exit", &format!("error: {error:#}"))
            }
        }
    }
    let exit_reason = if result.is_ok() { "success" } else { "error" };
    let title_cleanup_result = app.clear_managed_terminal_title(terminal.backend_mut());
    let cleanup_result = if terminal_guard.uses_alternate_screen() {
        let cleanup_result = cleanup_alternate_screen_for_exit(&mut terminal);
        terminal_guard.restore();
        cleanup_result
    } else {
        // Restoring terminal modes resets the scroll region (`ESC[r`), and many
        // terminals move the cursor to home as part of that reset. Do it before
        // the final inline cleanup so the shell prompt lands after the emitted
        // transcript instead of overwriting the top of the old viewport.
        terminal_guard.restore();
        cleanup_inline_viewport_for_exit(&mut terminal, &mut app)
    };
    let cancelled_confirmed = app.input_admission.as_ref().is_some_and(|admission| {
        admission.cancelled && admission.observer.is_none() && admission.witness.is_some()
    });
    let exit_notice_result = if app.has_current_input_uncertainty() {
        if cancelled_confirmed {
            crate::input_admission::write_cancelled_exit_notice(terminal.backend_mut())
        } else {
            crate::input_admission::write_unconfirmed_exit_notice(terminal.backend_mut())
        }
        .context("failed to show the unconfirmed input notice")
    } else {
        Ok(())
    };
    // Retain cancelled preparation owners until their hook and read tasks settle,
    // including when the event loop exited on an error rather than a Quit action.
    app.cancel_preparing_inputs();
    if !app
        .input_preparation
        .settle_until(tokio::time::Instant::now() + Duration::from_secs(1))
        .await
        && !app.has_current_input_uncertainty()
    {
        warn!("some cancelled input preparation tasks did not settle before exit");
    }
    if !app.has_current_input_uncertainty() {
        let _ = engine.run_session_end_hooks(exit_reason).await;
    }
    result
        .and(title_cleanup_result)
        .and(cleanup_result)
        .and(exit_notice_result)
}

fn restore_input_history(app: &mut ReplApp, engine: &QueryEngine) {
    // The launcher directory may differ from --cwd or contain unrelated settings.
    // Resolve the selected profile once, then release the guard before file I/O.
    let dir = recover_read_lock(&engine.settings, "engine.settings").history_dir();
    let Ok(dir) = dir else {
        warn!("failed to resolve the current input history directory");
        return;
    };
    let path = dir.join("input_history.jsonl");
    let legacy_path = dir.join("input_history.txt");
    if let Err(e) = std::fs::create_dir_all(&dir) {
        warn!("failed to create history directory {:?}: {}", dir, e);
    }
    app.set_input_history_path(path);
    if app
        .input_history_path
        .as_ref()
        .is_some_and(|current| current.exists())
    {
        app.load_input_history();
    } else if legacy_path.exists() {
        match load_input_history_file(&legacy_path) {
            Ok(history) => {
                app.input_history = history;
                if let Some(current) = app.input_history_path.as_ref() {
                    match crate::input_history::initialize_input_history_file(
                        current,
                        &app.input_history,
                    ) {
                        Ok(current) => app.input_history = current,
                        Err(error) => warn!("failed to migrate input history: {}", error),
                    }
                }
            }
            Err(error) => warn!("failed to load legacy input history: {}", error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_restores_input_history_from_the_selected_engine() {
        let workspace = tempfile::tempdir().unwrap();
        let engine = crate::test_support::test_engine(workspace.path());
        let mut app = ReplApp::default();
        for owner in ["primary", "alternate"] {
            let dir = workspace.path().join(owner);
            let path = dir.join("input_history.jsonl");
            crate::input_history::initialize_input_history_file(&path, &[owner.to_owned()])
                .unwrap();
            engine.settings.write().unwrap().history_directory = Some(dir);
            restore_input_history(&mut app, &engine);
            assert_eq!(app.input_history_path.as_ref(), Some(&path));
            assert_eq!(app.input_history, [owner]);
        }
    }
}
