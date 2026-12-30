//! Read-only acceptance and terminal evidence. Absence is not proof of completion.

use super::QueryEngine;
use kcoder_app_protocol::TurnReceiptStatus;
pub(super) use kcoder_turn_lifecycle::receipts::{submitted_turn_id, terminal_status};
use kcoder_turn_lifecycle::turn_artifacts::continuation_turns_for_operation;
use kcoder_types::TurnAttemptStatus;

pub(super) async fn query(
    params: serde_json::Value,
    manager: &super::thread_runtime::ThreadManager,
    workspace: &QueryEngine,
) -> anyhow::Result<kcoder_app_protocol::TurnReceiptReadResult> {
    use anyhow::{Context, ensure};
    use kcoder_app_protocol::{
        TurnAcceptanceReceipt, TurnReceiptReadParams, TurnReceiptReadResult,
    };
    let params: TurnReceiptReadParams =
        serde_json::from_value(params).context("invalid receipt query")?;
    params.validate().map_err(anyhow::Error::msg)?;
    let resident = manager.engine(&params.thread_id);
    let engine = resident.as_ref().unwrap_or(workspace);
    // Same ownership/workspace boundary as thread/read; no thread activation or lease claim.
    super::thread_history_path(engine, &params.thread_id)?;
    if let Some(operation) = params.retry_operation_id.as_deref() {
        let matches = super::turn_attempts::records(engine, &params.thread_id)?
            .into_iter()
            .filter(|record| record.retry_operation_id.as_deref() == Some(operation))
            .collect::<Vec<_>>();
        ensure!(
            matches.len() <= 1,
            "operation identity names multiple attempts"
        );
        if let Some(record) = matches.into_iter().next() {
            let status = match record.status {
                TurnAttemptStatus::Accepted => {
                    let running = is_running(
                        manager,
                        &params.thread_id,
                        &record.identity.turn_id,
                        Some(&record.identity),
                    )
                    .await;
                    if running {
                        TurnReceiptStatus::Running
                    } else {
                        TurnReceiptStatus::Unknown
                    }
                }
                _ => terminal_attempt_status(&record.status).unwrap_or(TurnReceiptStatus::Unknown),
            };
            return Ok(TurnReceiptReadResult {
                receipt: Some(TurnAcceptanceReceipt {
                    thread_id: params.thread_id,
                    turn_id: record.identity.turn_id,
                    attempt_id: Some(record.identity.attempt_id),
                    status,
                }),
            });
        }
    }
    let is_client_submission = params.client_message_id.is_some();
    let mut matches = if let Some(identity) = params.client_message_id {
        submitted_turn_id(engine, &params.thread_id, &identity)?
            .into_iter()
            .collect()
    } else if let Some(identity) = params.retry_operation_id {
        continuation_turns_for_operation(engine, &params.thread_id, &identity)?
    } else {
        Vec::new()
    };
    // An explicit re-submission may deliberately reuse a client id. Do not choose an arbitrary attempt.
    ensure!(
        matches.len() <= 1,
        "operation identity names multiple attempts; inspect thread history"
    );
    let Some(turn_id) = matches.pop() else {
        return Ok(TurnReceiptReadResult { receipt: None });
    };
    let running = is_running(manager, &params.thread_id, &turn_id, None).await;
    let attempts: Vec<_> = super::turn_attempts::records(engine, &params.thread_id)?
        .into_iter()
        .filter(|record| record.identity.turn_id == turn_id)
        .collect();
    // A client-message receipt can identify its original attempt only when it
    // is unique. A missing retry-operation record cannot adopt an older attempt
    // that merely shares the logical turn ID.
    let attempt = match attempts.as_slice() {
        [attempt]
            if is_client_submission
                && attempt.parent_attempt_id.is_none()
                && attempt.retry_operation_id.is_none() =>
        {
            Some(attempt)
        }
        _ => None,
    };
    let attempt_id = attempt.map(|record| record.identity.attempt_id.clone());
    let status = if running {
        TurnReceiptStatus::Running
    } else if let Some(terminal) =
        attempt.and_then(|record| terminal_attempt_status(&record.status))
    {
        // The journal settles the exact attempt even if the logical turn
        // projection could not be written during process exit.
        terminal
    } else {
        match terminal_status(engine, &params.thread_id, &turn_id).as_deref() {
            Some("completed") => TurnReceiptStatus::Completed,
            Some("failed") => TurnReceiptStatus::Failed,
            Some("interrupted") => TurnReceiptStatus::Interrupted,
            _ => TurnReceiptStatus::Unknown,
        }
    };
    Ok(TurnReceiptReadResult {
        receipt: Some(TurnAcceptanceReceipt {
            thread_id: params.thread_id,
            turn_id,
            status,
            attempt_id,
        }),
    })
}

fn terminal_attempt_status(status: &TurnAttemptStatus) -> Option<TurnReceiptStatus> {
    match status {
        TurnAttemptStatus::Completed => Some(TurnReceiptStatus::Completed),
        TurnAttemptStatus::Failed => Some(TurnReceiptStatus::Failed),
        TurnAttemptStatus::Interrupted => Some(TurnReceiptStatus::Interrupted),
        TurnAttemptStatus::Accepted | TurnAttemptStatus::Unknown(_) => None,
    }
}

async fn is_running(
    manager: &super::thread_runtime::ThreadManager,
    thread_id: &str,
    turn_id: &str,
    attempt: Option<&kcoder_types::TurnAttemptIdentity>,
) -> bool {
    let Some(state) = manager.turn_state(thread_id) else {
        return false;
    };
    let active = state.active_turn.lock().await;
    // Completion is published after the registration closes. The task can still be unwinding.
    state.running.load(std::sync::atomic::Ordering::SeqCst)
        && active.as_ref().is_some_and(|active| {
            active.matches(Some(thread_id), Some(turn_id))
                && !active.handle.is_finished()
                && attempt.is_none_or(|identity| active.matches_attempt(identity))
        })
}
