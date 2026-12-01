//! Explicit removal of a terminal room using the original State deletion proof.

use super::*;
use kcoder_app_protocol::group_chat::{GroupChatDeleteParams, GroupChatDeleteResult};
use kcoder_engine::group_chat::coordinator::GroupRoomHost;
use kcoder_state::group_chat::{
    GroupRoomDeleteOutcome, GroupRoomDeletionError, GroupWorkspaceLease, delete_terminal_group_room,
};

pub(super) async fn dispatch_delete(
    id: Value,
    params: Value,
    context: RequestContext<'_>,
    caller: Caller<'_>,
) -> Result<DispatchControl> {
    let out = context.outbound;
    if !caller.runtime || !caller.features.delete || caller.client.lifetime.is_cancelled() {
        send(out, error_response(id, -32601, "GROUP_CHAT_DISABLED")).await?;
        return Ok(DispatchControl::Continue);
    }
    let Ok(params) = serde_json::from_value::<GroupChatDeleteParams>(params) else {
        send(
            out,
            error_response(id, -32602, "GROUP_CHAT_INVALID_COMMAND"),
        )
        .await?;
        return Ok(DispatchControl::Continue);
    };
    if !params.room_id.is_valid() || params.expected_sequence == 0 || !params.confirmed {
        send(
            out,
            error_response(id, -32602, "GROUP_CHAT_DELETE_CONFIRMATION_REQUIRED"),
        )
        .await?;
        return Ok(DispatchControl::Continue);
    }
    let Ok(permit) = SETUP_WORKERS.try_acquire() else {
        send(out, error_response(id, -32000, "GROUP_CHAT_BUSY_WORKSPACE")).await?;
        return Ok(DispatchControl::Continue);
    };
    let Ok(native) = caller.native.recapture_for_owned_service() else {
        send(
            out,
            error_response(id, -32000, "GROUP_CHAT_AUTHORITY_UNAVAILABLE"),
        )
        .await?;
        return Ok(DispatchControl::Continue);
    };
    let factory = context.factory.clone();
    let workspace = context.workspace.clone();
    let cancelled = caller.client.lifetime.clone();
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        delete(params, &native, &workspace, &factory, &cancelled)
    })
    .await;
    let reply = if caller.client.lifetime.is_cancelled() || caller.native.verify().is_err() {
        error_response(id, -32000, "GROUP_CHAT_AUTHORITY_UNAVAILABLE")
    } else {
        match result {
            Ok(Ok(result)) => success_response(id, serde_json::to_value(result)?),
            Ok(Err(error)) => error_response(id, -32000, label(&error)),
            Err(_) => error_response(id, -32000, "GROUP_CHAT_DELETE_UNCONFIRMED"),
        }
    };
    send(out, reply).await?;
    Ok(DispatchControl::Continue)
}

fn delete(
    params: GroupChatDeleteParams,
    native: &NativeIntegrationContext,
    workspace: &QueryEngine,
    factory: &AppServerEngineFactory,
    cancelled: &CancellationToken,
) -> Result<GroupChatDeleteResult> {
    native
        .verify()
        .context("GROUP_CHAT_AUTHORITY_UNAVAILABLE")?;
    let cwd = native.workspace_path()?;
    ensure!(
        is_admitted_workspace(native, &workspace.cwd)? && !cancelled.is_cancelled(),
        "GROUP_CHAT_AUTHORITY_UNAVAILABLE"
    );
    let settings = factory.current_settings()?;
    ensure!(
        settings.group_chat.enabled && settings.history_enabled,
        "GROUP_CHAT_DISABLED"
    );
    let history = workspace
        .state
        .history_path()
        .context("GROUP_CHAT_ROOM_UNAVAILABLE")?;
    let root = history.parent().context("GROUP_CHAT_ROOM_UNAVAILABLE")?;
    bind_history_owner(root, native, false)?;
    let path = candidate_thread_history_path(root, params.room_id.as_str())?;
    let outcome =
        delete_terminal_group_room(&path, cwd, params.room_id.clone(), params.expected_sequence);
    let proof = match outcome {
        Ok(GroupRoomDeleteOutcome::Deleted(proof)) => proof,
        Err(GroupRoomDeletionError::Stale) => anyhow::bail!("GROUP_CHAT_STALE"),
        Err(GroupRoomDeletionError::NotTerminal) => {
            anyhow::bail!("GROUP_CHAT_DELETE_NEEDS_TERMINAL")
        }
        Ok(GroupRoomDeleteOutcome::NeedsSettlement(lease)) => {
            // Recover under the exact lease that observed the terminal prefix, then require
            // confirmation against the newly settled sequence.
            native
                .verify()
                .context("GROUP_CHAT_AUTHORITY_UNAVAILABLE")?;
            let owner = GroupWorkspaceLease::acquire(native.profile()?, cwd)?
                .context("GROUP_CHAT_BUSY_WORKSPACE")?;
            let host = GroupRoomHost::recover_for_terminal_deletion(
                *lease,
                turn_file_capture::file_capture_now_ms(),
                owner,
            )
            .context("GROUP_CHAT_DELETE_UNCONFIRMED")?;
            ensure!(
                host.projection()?.unresolved_calls().next().is_none(),
                "GROUP_CHAT_DELETE_UNCONFIRMED"
            );
            anyhow::bail!("GROUP_CHAT_STALE");
        }
        Err(GroupRoomDeletionError::Unavailable(_)) => {
            anyhow::bail!("GROUP_CHAT_DELETE_UNCONFIRMED")
        }
    };
    native
        .verify()
        .context("GROUP_CHAT_AUTHORITY_UNAVAILABLE")?;
    Ok(GroupChatDeleteResult {
        room_id: params.room_id,
        deletion_receipt_sha256: proof.sha256().into(),
    })
}

fn label(error: &anyhow::Error) -> &'static str {
    match error.to_string().as_str() {
        "GROUP_CHAT_STALE" => "GROUP_CHAT_STALE",
        "GROUP_CHAT_DISABLED" => "GROUP_CHAT_DISABLED",
        "GROUP_CHAT_DELETE_NEEDS_TERMINAL" => "GROUP_CHAT_DELETE_NEEDS_TERMINAL",
        "GROUP_CHAT_AUTHORITY_UNAVAILABLE" => "GROUP_CHAT_AUTHORITY_UNAVAILABLE",
        "GROUP_CHAT_BUSY_WORKSPACE" => "GROUP_CHAT_BUSY_WORKSPACE",
        _ => "GROUP_CHAT_DELETE_UNCONFIRMED",
    }
}
