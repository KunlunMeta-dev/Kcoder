//! Records that a finalized plan was handed to a task. A finalized room has no runtime (the
//! runtime stops once the room is terminal and refuses to start for one), so the link is
//! appended through the room's own host under the room and workspace leases, as terminal
//! deletion recovers a room. Only `PlanConverted` is written here.
use super::*;
use kcoder_app_protocol::group_chat::GroupChatControlResult;
use kcoder_engine::group_chat::coordinator::{
    GroupCommandError, GroupDriverError, GroupHostError, GroupRoomCommand, GroupRoomHost,
};
use kcoder_state::group_chat::{GroupAppendOutcome, GroupWorkspaceLease};
use kcoder_types::group_chat::PlanConverted;

pub(super) fn record(
    history: &Path,
    native: &NativeIntegrationContext,
    room: GroupRoomId,
    expected: u64,
    converted: PlanConverted,
) -> Result<GroupChatControlResult> {
    let lease = GroupWorkspaceLease::acquire(native.profile()?, native.workspace_path()?)?
        .context("GROUP_CHAT_BUSY_WORKSPACE")?;
    let at_ms = turn_file_capture::file_capture_now_ms();
    let mut host = GroupRoomHost::reopen_workspace_owned(history, room, at_ms, lease)
        .context("GROUP_CHAT_ROOM_UNAVAILABLE")?;
    let outcome = host
        .command(expected, at_ms, GroupRoomCommand::RecordPlanTask(converted))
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
