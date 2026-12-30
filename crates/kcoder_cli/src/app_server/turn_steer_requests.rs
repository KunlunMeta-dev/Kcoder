//! `turn/steer`: add user input to the running main-thread turn.
//!
//! The Engine steering mailbox owns ordering: a steer enters history only after
//! the current provider response and its complete tool batch. This module only
//! admits the input and later settles each accepted steer exactly once, as
//! `turn/steer/applied` or `turn/steer/dropped`.
use super::*;
use kcoder_app_events::resident_turn::PendingUserSteer;
use kcoder_app_protocol::{
    TurnSteerParams, TurnSteerReceipt, TurnSteerReceiptReadResult, TurnSteerReceiptStatus,
    TurnSteerResult, TurnSteerStatus,
};

pub(super) async fn dispatch(
    id: Value,
    params: Value,
    outbound_tx: &mpsc::Sender<Value>,
    thread_manager: &ThreadManager,
    next_interaction_id: &AtomicU64,
    attachment_directories: &mut AttachmentDirectories,
    request_owner: &Arc<()>,
) -> Result<DispatchControl> {
    let params = match kcoder_app_rpc_codec::decode::<TurnSteerParams>(params) {
        Ok(params) => params,
        Err(error) => {
            send(outbound_tx, error_response(id, -32602, &error.to_string())).await?;
            return Ok(DispatchControl::Continue);
        }
    };
    if let Err(error) = params.validate() {
        send(outbound_tx, error_response(id, -32602, error)).await?;
        return Ok(DispatchControl::Continue);
    }
    let reply = |status, turn_id: Option<String>, steer_id| {
        success_response(
            id.clone(),
            kcoder_app_rpc_codec::encode(TurnSteerResult {
                status,
                turn_id,
                steer_id,
            })
            .unwrap_or(Value::Null),
        )
    };
    let (Some(turn_state), Some(engine)) = (
        thread_manager.turn_state(&params.thread_id),
        thread_manager.engine(&params.thread_id),
    ) else {
        send(
            outbound_tx,
            reply(TurnSteerStatus::NoActiveTurn, None, None),
        )
        .await?;
        return Ok(DispatchControl::Continue);
    };
    let active_turn_id = turn_state
        .active_turn
        .lock()
        .await
        .as_ref()
        .filter(|active| {
            active.thread_id == params.thread_id && active.allows_control_from(request_owner)
        })
        .map(|active| active.turn_id.clone());
    let Some(turn_id) = active_turn_id.filter(|turn_id| {
        turn_state.running.load(Ordering::SeqCst)
            && params
                .turn_id
                .as_ref()
                .is_none_or(|wanted| wanted == turn_id)
    }) else {
        send(
            outbound_tx,
            reply(TurnSteerStatus::NoActiveTurn, None, None),
        )
        .await?;
        return Ok(DispatchControl::Continue);
    };
    // Receipt lookup, admission and response publication share the event order.
    // In particular, don't consume staged attachments during a retry.
    let _response_order = Arc::clone(&turn_state.async_question_response_gate)
        .lock_owned()
        .await;
    if let Some(client_id) = &params.client_message_id {
        let already_accepted = turn_state
            .user_steer_receipts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .iter()
            .any(|receipt| receipt.client_message_id == *client_id);
        if already_accepted {
            let pending_steer_id = turn_state
                .user_steers
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .iter()
                .find_map(|(steer_id, steer)| {
                    (steer.client_message_id.as_ref() == Some(client_id)
                        && steer.turn_id == turn_id
                        && steer.text == params.text)
                        .then_some(*steer_id)
                });
            let response = match pending_steer_id {
                Some(steer_id) => reply(TurnSteerStatus::Queued, Some(turn_id), Some(steer_id)),
                None => error_response(
                    id,
                    -32047,
                    "Steer clientMessageId was already accepted; read the original receipt",
                ),
            };
            send(outbound_tx, response).await?;
            return Ok(DispatchControl::Continue);
        }
    }
    let Some(owner) = engine.state.try_inspection_lifecycle_identity() else {
        send(
            outbound_tx,
            reply(TurnSteerStatus::Busy, Some(turn_id), None),
        )
        .await?;
        return Ok(DispatchControl::Continue);
    };
    let Some(steer_id) = next_interaction_id
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |current| {
            current.checked_add(1)
        })
        .ok()
    else {
        send(
            outbound_tx,
            reply(TurnSteerStatus::Busy, Some(turn_id), None),
        )
        .await?;
        return Ok(DispatchControl::Continue);
    };
    let (model_message, attachments) = match kcoder_attachments::prepare_steer_model_input(
        &engine
            .session_storage_dir_for(&params.thread_id)
            .join("attachments"),
        &params.thread_id,
        &turn_id,
        &params.text,
        attachment_directories,
        engine.model_supports_vision(),
    ) {
        Ok(prepared) => prepared,
        Err(error) => {
            send(outbound_tx, error_response(id, -32602, &error.to_string())).await?;
            return Ok(DispatchControl::Continue);
        }
    };
    // Register before enqueueing: the turn may apply the steer immediately.
    turn_state
        .user_steers
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(
            steer_id,
            PendingUserSteer {
                thread_id: params.thread_id.clone(),
                turn_id: turn_id.clone(),
                client_message_id: params.client_message_id.clone(),
                text: params.text.clone(),
                attachments: Some(attachments),
            },
        );
    let queued = match params.client_message_id.as_deref() {
        Some(client_id) => engine.try_enqueue_turn_steer_with_receipt(
            &owner,
            steer_id,
            model_message,
            kcoder_state::SteerReceiptKey::new(&params.thread_id, client_id),
        ),
        None => engine.try_enqueue_turn_steer_for_lifecycle(&owner, steer_id, model_message),
    };
    let status = match queued {
        kcoder_engine::GuardedTurnSteer::Queued => TurnSteerStatus::Queued,
        kcoder_engine::GuardedTurnSteer::NoActiveTurn
        | kcoder_engine::GuardedTurnSteer::OwnerChanged => TurnSteerStatus::NoActiveTurn,
        kcoder_engine::GuardedTurnSteer::Busy => TurnSteerStatus::Busy,
        kcoder_engine::GuardedTurnSteer::QueueFull { .. } => TurnSteerStatus::QueueFull,
    };
    if status == TurnSteerStatus::Queued {
        let mut steers = turn_state
            .user_steers
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some(steer) = steers.get_mut(&steer_id) {
            if let Some(attachments) = &mut steer.attachments
                && let Err(error) = attachments.commit_staged(attachment_directories)
            {
                tracing::warn!(%error, "steer staging cleanup incomplete");
            }
            turn_state
                .record_user_steer(steer, kcoder_app_protocol::TurnSteerReceiptStatus::Queued);
        }
    } else {
        let rejected = turn_state
            .user_steers
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&steer_id);
        if let Some(attachments) = rejected.and_then(|steer| steer.attachments)
            && let Err(error) = attachments.settle(false)
        {
            tracing::warn!(%error, "rejected steer attachment rollback incomplete");
        }
    }
    let steer_id = (status == TurnSteerStatus::Queued).then_some(steer_id);
    send(outbound_tx, reply(status, Some(turn_id), steer_id)).await?;
    Ok(DispatchControl::Continue)
}

/// Observe this workspace's original steer without activating the thread.
pub(super) async fn read_receipt(
    params: Value,
    manager: &ThreadManager,
    workspace: &QueryEngine,
) -> Result<TurnSteerReceiptReadResult> {
    let p =
        kcoder_app_rpc_codec::decode::<kcoder_app_protocol::TurnSteerReceiptReadParams>(params)?;
    anyhow::ensure!(
        !p.thread_id.trim().is_empty()
            && !p.client_message_id.trim().is_empty()
            && p.client_message_id.len() <= 1024,
        "Invalid steer receipt identity"
    );
    let resident = manager.engine(&p.thread_id);
    let engine = resident.as_ref().unwrap_or(workspace);
    let path = super::thread_history_path(engine, &p.thread_id)?;
    if let Some(state) = manager.turn_state(&p.thread_id) {
        let cached = state
            .user_steer_receipts
            .lock()
            .unwrap_or_else(|v| v.into_inner())
            .iter()
            .find(|r| r.thread_id == p.thread_id && r.client_message_id == p.client_message_id)
            .cloned();
        if let Some(receipt) = cached
            && (receipt.status != TurnSteerReceiptStatus::Queued
                || (state.running.load(Ordering::SeqCst)
                    && state
                        .active_turn
                        .lock()
                        .await
                        .as_ref()
                        .is_some_and(|active| {
                            active.thread_id == p.thread_id && active.turn_id == receipt.turn_id
                        })))
        {
            return Ok(TurnSteerReceiptReadResult {
                receipt: Some(receipt),
            });
        }
    }
    tokio::task::spawn_blocking(move || {
        let key = kcoder_state::SteerReceiptKey::new(&p.thread_id, &p.client_message_id);
        let turn_id = kcoder_state::observe_committed_steer(&path, &p.thread_id, &key)?;
        let receipt = turn_id.map(|turn_id| TurnSteerReceipt {
            thread_id: p.thread_id,
            turn_id,
            client_message_id: p.client_message_id,
            status: TurnSteerReceiptStatus::Applied,
        });
        Ok(TurnSteerReceiptReadResult { receipt })
    })
    .await?
}
