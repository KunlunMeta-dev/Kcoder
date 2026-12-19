//! Applies explicit record controls to rooms without a running actor.
use super::*;
use kcoder_app_protocol::group_chat::GroupChatControlResult;
use kcoder_engine::group_chat::coordinator::{
    GroupCommandError, GroupDriverError, GroupHostError, GroupRoomCommand, GroupRoomHost,
};
use kcoder_state::group_chat::{GroupAppendOutcome, GroupWorkspaceLease};

pub(super) fn record(
    history: &Path,
    native: &NativeIntegrationContext,
    room: GroupRoomId,
    expected: u64,
    command: GroupRoomCommand,
    cancelled: &CancellationToken,
) -> Result<GroupChatControlResult> {
    native
        .verify()
        .context("GROUP_CHAT_AUTHORITY_UNAVAILABLE")?;
    ensure!(
        !cancelled.is_cancelled(),
        "GROUP_CHAT_AUTHORITY_UNAVAILABLE"
    );
    let lease = GroupWorkspaceLease::acquire(native.profile()?, native.workspace_path()?)?
        .context("GROUP_CHAT_BUSY_WORKSPACE")?;
    let at_ms = turn_file_capture::file_capture_now_ms();
    let mut host = GroupRoomHost::reopen_workspace_owned(history, room, at_ms, lease)
        .context("GROUP_CHAT_ROOM_UNAVAILABLE")?;
    native
        .verify()
        .context("GROUP_CHAT_AUTHORITY_UNAVAILABLE")?;
    ensure!(
        !cancelled.is_cancelled(),
        "GROUP_CHAT_AUTHORITY_UNAVAILABLE"
    );
    let outcome = host
        .command(expected, at_ms, command)
        .map_err(|error| anyhow::anyhow!(label(&error)))?;
    match outcome {
        GroupAppendOutcome::Committed(_) | GroupAppendOutcome::AlreadyCommitted(_) => {}
        GroupAppendOutcome::Rejected(_) => anyhow::bail!("GROUP_CHAT_STALE"),
        _ => anyhow::bail!("GROUP_CHAT_COMMAND_UNCONFIRMED"),
    }
    native
        .verify()
        .context("GROUP_CHAT_AUTHORITY_UNAVAILABLE")?;
    let room = host
        .projection()
        .ok()
        .and_then(|projection| projection.room().cloned())
        .context("GROUP_CHAT_COMMAND_UNCONFIRMED")?;
    Ok(GroupChatControlResult {
        room,
        message_sequence: None,
    })
}

fn label(error: &GroupHostError) -> &'static str {
    let command = match error {
        GroupHostError::Command(command) => Some(command),
        GroupHostError::Driver(GroupDriverError::Command(command)) => Some(command),
        _ => None,
    };
    match command {
        Some(GroupCommandError::InvalidState(_)) => "GROUP_CHAT_INVALID_STATE",
        Some(GroupCommandError::Rejected(_)) => "GROUP_CHAT_STALE",
        _ => "GROUP_CHAT_COMMAND_UNCONFIRMED",
    }
}
