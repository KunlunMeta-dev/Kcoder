//! Trusted command and subagent clocks. A launch receipt is not a terminal result.
use super::*;
use kcoder_app_protocol::{BackgroundToolStatus, BackgroundToolTiming};
use kcoder_types::BackgroundRunKey;

fn clock(record: &kcoder_state::BackgroundRunRecord) -> Option<BackgroundToolTiming> {
    if record.imported_history || record.suppressed || record.legacy_uncertain {
        return None;
    }
    let status = match record.status {
        TaskStatus::Running | TaskStatus::Pending if record.terminal.is_none() => {
            BackgroundToolStatus::Running
        }
        TaskStatus::Completed => BackgroundToolStatus::Completed,
        TaskStatus::Failed => BackgroundToolStatus::Failed,
        TaskStatus::Cancelled | TaskStatus::Halted => BackgroundToolStatus::Interrupted,
        _ => return None,
    };
    if (status == BackgroundToolStatus::Running) != record.completed_at_ms.is_none() {
        return None;
    }
    Some(BackgroundToolTiming {
        run: record.key.clone(),
        tool_call_id: record.launch_tool_call_id.clone()?,
        status,
        started_at_ms: record.run_started_at_ms?,
        completed_at_ms: record.completed_at_ms,
    })
}

fn is_command(task: &Task) -> bool {
    task.managed
        && task.kind == TaskKind::Generic
        && task.delivery == TaskDelivery::Background
        && kcoder_tools::background::tool_background_task_name(&task.description).is_some_and(
            |name| name.eq_ignore_ascii_case("bash") || name.eq_ignore_ascii_case("powershell"),
        )
}

/// Reuse the owned agent/list read, including the most recent completed tools.
/// Generic wrappers are never added to the agents collection.
pub fn background_tool_timings<'a>(
    tasks: impl Iterator<Item = &'a Task>,
    session: &str,
) -> Vec<BackgroundToolTiming> {
    let mut result = Vec::new();
    for task in tasks {
        let agent =
            task.kind == TaskKind::Subagent && task.parent_session_id.as_deref() == Some(session);
        if !agent && !is_command(task) {
            continue;
        }
        for record in &task.background_runs {
            if record.key.parent_session_id != session
                || record.key.agent_id != task.id
                || (record.terminal.is_none()
                    && (task.background_run.as_ref() != Some(&record.key)
                        || !matches!(task.status, TaskStatus::Running | TaskStatus::Pending)))
            {
                continue;
            }
            if let Some(timing) = clock(record) {
                result.push(timing);
            }
        }
    }
    result.sort_unstable_by(|a, b| {
        a.completed_at_ms
            .is_some()
            .cmp(&b.completed_at_ms.is_some())
            .then_with(|| b.started_at_ms.cmp(&a.started_at_ms))
            .then_with(|| a.run.cmp(&b.run))
    });
    let active = result.partition_point(|item| item.completed_at_ms.is_none());
    result.truncate(active + 256);
    result
}

pub(super) async fn publish(
    context: &BackgroundTurnProjection,
    tx: &mpsc::Sender<Value>,
    timing: BackgroundToolTiming,
) -> Result<()> {
    if timing.run.parent_session_id != context.thread_id {
        return Ok(());
    }
    let notification = {
        let projection = context.projection.lock().await;
        notification(
            "item/event",
            projection.params(json!({
                "attemptId": projection.item_namespace,
                "event": { "type": "background_tool_timing", "timing": timing },
            })),
        )
    };
    send(tx, notification).await
}

pub(super) async fn agent_clock(
    engine: &QueryEngine,
    state: &Arc<Mutex<BackgroundProjectionState>>,
    event: &EngineEvent,
) -> Option<(BackgroundTurnProjection, BackgroundToolTiming)> {
    let run = &event.background_identity()?.run;
    let launching = matches!(
        event.background_payload(),
        EngineEvent::BackgroundJobAssociated { .. }
    );
    if !launching && !is_background_terminal_event(event) {
        return None;
    }
    let context = {
        let state = state.lock().await;
        if !state.tool_timing_enabled {
            return None;
        }
        let key = serde_json::to_string(run).ok()?;
        if state.terminal_jobs.contains(&key) {
            return None;
        }
        match event.background_payload() {
            EngineEvent::BackgroundJobAssociated { tool_call_id, .. }
                if !state.associated_jobs.contains(&key) =>
            {
                state
                    .tool_calls
                    .get(tool_call_id)
                    .cloned()
                    .or_else(|| state.active.clone())
            }
            _ => state.jobs.get(&key).cloned(),
        }?
    };
    let record = engine.state.background_run_record(run)?;
    Some((context, clock(&record)?))
}

pub(super) fn launched_command(event: &EngineEvent) -> Option<(String, String)> {
    let EngineEvent::ToolResult { id, name, output } = event else {
        return None;
    };
    if output.is_error
        || !(name.eq_ignore_ascii_case("bash") || name.eq_ignore_ascii_case("powershell"))
    {
        return None;
    }
    output
        .execution_metadata
        .iter()
        .find_map(|entry| match entry {
            kcoder_tools::ToolExecutionMetadata::BackgroundLaunch { task_id } => {
                Some((task_id.clone(), id.clone()))
            }
            _ => None,
        })
}

pub(super) async fn watch_command(
    engine: &QueryEngine,
    state: &Arc<Mutex<BackgroundProjectionState>>,
    tx: &mpsc::Sender<Value>,
    context: BackgroundTurnProjection,
    id: &str,
    call: &str,
) -> Result<()> {
    if !state.lock().await.tool_timing_enabled {
        return Ok(());
    }
    let Some(run) = engine
        .state
        .task(id)
        .filter(is_command)
        .and_then(|task| task.background_run)
        .filter(|run| run.parent_session_id == context.thread_id && run.agent_id == id)
    else {
        return Ok(());
    };
    // Never retry a dispatched command because its optional display binding failed.
    if engine
        .state
        .bind_background_launch(&run, call, TaskKind::Generic, TaskDelivery::Background)
        .is_err()
    {
        return Ok(());
    }
    let Some(timing) = engine
        .state
        .background_run_record(&run)
        .as_ref()
        .and_then(clock)
    else {
        return Ok(());
    };
    let active = timing.completed_at_ms.is_none();
    publish(&context, tx, timing).await?;
    if active {
        state
            .lock()
            .await
            .command_clocks
            .insert(run.clone(), context);
        // Cover a fast completion before the command was registered with this connection.
        settle_command(engine, state, tx, &run).await?;
    }
    Ok(())
}

pub(super) async fn settle_command(
    engine: &QueryEngine,
    state: &Arc<Mutex<BackgroundProjectionState>>,
    tx: &mpsc::Sender<Value>,
    run: &BackgroundRunKey,
) -> Result<()> {
    if !state.lock().await.command_clocks.contains_key(run) {
        return Ok(());
    }
    let Some(record) = engine.state.background_run_record(run) else {
        state.lock().await.command_clocks.remove(run);
        return Ok(());
    };
    if record.terminal.is_none() {
        return Ok(());
    }
    let context = state.lock().await.command_clocks.remove(run);
    if let (Some(context), Some(timing)) = (context, clock(&record)) {
        publish(&context, tx, timing).await?;
    }
    Ok(())
}

pub(super) async fn reconcile_commands(
    engine: &QueryEngine,
    state: &Arc<Mutex<BackgroundProjectionState>>,
    tx: &mpsc::Sender<Value>,
) -> Result<()> {
    let runs = state
        .lock()
        .await
        .command_clocks
        .keys()
        .cloned()
        .collect::<Vec<_>>();
    for run in runs {
        settle_command(engine, state, tx, &run).await?;
    }
    Ok(())
}
