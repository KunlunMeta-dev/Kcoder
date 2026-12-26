//! Resolve replacement charter intent before the room owner confirms it.

use super::*;
use kcoder_app_protocol::group_chat::GroupChatCharterUpdateParams;
use kcoder_engine::group_chat::draft::validate_group_charter_update;
use kcoder_types::group_chat::{Charter, GroupChatIssueCode, GroupPhase};
use tokio_util::sync::CancellationToken;

pub(super) async fn prepare(
    params: GroupChatCharterUpdateParams,
    workspace: &QueryEngine,
    factory: &AppServerEngineFactory,
    native: &NativeIntegrationContext,
    lifetime: &CancellationToken,
) -> Result<Charter> {
    let permit = SETUP_WORKERS
        .try_acquire()
        .context("GROUP_CHAT_RUNTIME_UNAVAILABLE")?;
    let native = native
        .recapture_for_owned_service()
        .context("GROUP_CHAT_AUTHORITY_UNAVAILABLE")?;
    let lifetime = lifetime.clone();
    let workspace = workspace.clone();
    let factory = factory.clone();
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        native
            .verify()
            .context("GROUP_CHAT_AUTHORITY_UNAVAILABLE")?;
        ensure!(
            is_admitted_workspace(&native, &workspace.cwd)? && !lifetime.is_cancelled(),
            "GROUP_CHAT_AUTHORITY_UNAVAILABLE"
        );
        let path = thread_history_path(&workspace, params.room_id.as_str())
            .context("GROUP_CHAT_ROOM_UNAVAILABLE")?;
        ensure!(
            kcoder_state::history_persisted_session_mode(&path)?
                == kcoder_state::SessionMode::GroupChat,
            "GROUP_CHAT_ROOM_UNAVAILABLE"
        );
        let root = path.parent().context("GROUP_CHAT_ROOM_UNAVAILABLE")?;
        bind_history_owner(root, &native, false)?;
        let session = kcoder_state::session_dir_path(root, params.room_id.as_str());
        let mut reader = GroupProjectionReader::open(&session, params.room_id)?;
        let refresh = reader.refresh()?;
        ensure!(
            refresh.write_rejection(params.expected_sequence).is_none(),
            "GROUP_CHAT_STALE"
        );
        let room = reader
            .projection()
            .room()
            .context("GROUP_CHAT_ROOM_UNAVAILABLE")?;
        ensure!(
            !matches!(room.phase, GroupPhase::Closed | GroupPhase::Finalized),
            "GROUP_CHAT_INVALID_STATE"
        );
        let settings = factory.current_settings()?;
        ensure!(
            settings.group_chat.enabled && settings.history_enabled,
            "GROUP_CHAT_DISABLED"
        );
        let scoped = group_draft_workspace(&workspace, root, &settings.sandbox.denied_paths)?;
        let live = kcoder_permissions::PermissionEngine::from_settings(&settings);
        let models = factory.current_model_profiles()?;
        let charter = validate_group_charter_update(
            &params.charter,
            room,
            &models,
            &scoped,
            &mut ReadControl::new().with_cancellation(&lifetime),
            |raw, path| group_draft_attachment_allowed(&workspace, &live, raw, path),
        )?
        .map_err(|issue| anyhow::anyhow!(issue_label(issue)))?;
        native
            .verify()
            .context("GROUP_CHAT_AUTHORITY_UNAVAILABLE")?;
        ensure!(!lifetime.is_cancelled(), "GROUP_CHAT_AUTHORITY_UNAVAILABLE");
        Ok(charter)
    })
    .await
    .context("GROUP_CHAT_RUNTIME_UNAVAILABLE")?
}

fn issue_label(issue: GroupChatIssueCode) -> &'static str {
    match issue {
        GroupChatIssueCode::GroupChatCharterTooLarge => "GROUP_CHAT_CHARTER_TOO_LARGE",
        GroupChatIssueCode::GroupChatAttachmentUnavailable => "GROUP_CHAT_ATTACHMENT_UNAVAILABLE",
        GroupChatIssueCode::GroupChatModelUnavailable
        | GroupChatIssueCode::GroupChatModelLimitsMissing => "GROUP_CHAT_MODEL_UNAVAILABLE",
        _ => "GROUP_CHAT_INVALID_COMMAND",
    }
}
