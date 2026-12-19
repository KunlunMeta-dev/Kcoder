//! Owns the original group runtime alongside ordinary app-server threads.

use super::*;
use kcoder_app_protocol::group_chat::{
    GroupChatArbitrationSetParams, GroupChatBudgetExtendParams, GroupChatCharterDraft,
    GroupChatCharterUpdateParams, GroupChatConsultAskParams, GroupChatControlParams,
    GroupChatControlResult, GroupChatDecisionConfirmParams, GroupChatDecisionEditParams,
    GroupChatDecisionResolveParams, GroupChatMemberControlParams, GroupChatMemberJoinParams,
    GroupChatPlanFinalizeParams, GroupChatPlanToTaskParams, GroupChatQuestionSkipParams,
    GroupChatSendParams,
};
use kcoder_engine::{
    group_chat::{
        coordinator::{
            GroupRoomCommand, GroupRoomControl, GroupRoomHost, GroupRoomRuntime,
            GroupRuntimeAction, GroupRuntimeError,
        },
        expert::GroupExpertContext,
        member_call::GroupMemberError,
        native::{NativeGroupAction, NativeGroupCall},
    },
    integrations::core::{
        NativeToolAuthorization, NativeToolAuthorizationError, NativeToolAuthorizationRequest,
    },
};
use kcoder_state::group_chat::GroupWorkspaceLease;
use kcoder_tools::group_chat::GroupSubmissionToolName;
use kcoder_types::group_chat::PlanConverted;
use kcoder_types::{
    ModelConfigurationBoundary,
    group_chat::{ConsultAsked, GroupMemberId, PinnedExpertRef, UserMessage},
};
use std::collections::BTreeMap;
use tokio::{sync::oneshot, task::JoinHandle};

static RUNTIME_WORKERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(8);
const MAX_MESSAGE_BYTES: usize = 64 * 1024;

#[derive(Default)]
pub(in crate::app_server) struct GroupRuntimeManager {
    rooms: BTreeMap<String, OwnedRoom>,
}

struct OwnedRoom {
    owner: IntegrationOwner,
    control: GroupRoomControl,
    worker: Option<JoinHandle<()>>,
}

impl OwnedRoom {
    fn is_running(&self) -> bool {
        self.worker
            .as_ref()
            .is_some_and(|worker| !worker.is_finished())
    }
}

impl Drop for OwnedRoom {
    fn drop(&mut self) {
        self.control.stop();
    }
}

impl GroupRuntimeManager {
    pub(in crate::app_server) fn active_count(&self) -> usize {
        self.rooms.values().filter(|room| room.is_running()).count()
    }

    pub(in crate::app_server) fn is_active(&self) -> bool {
        self.rooms.values().any(OwnedRoom::is_running)
    }

    async fn stop_room(&mut self, id: &str) {
        if let Some(mut room) = self.rooms.remove(id) {
            room.control.stop();
            if let Some(worker) = room.worker.take() {
                let _ = worker.await;
            }
        }
    }

    pub(in crate::app_server) async fn shutdown(&mut self) {
        let rooms = std::mem::take(&mut self.rooms);
        for room in rooms.values() {
            room.control.stop();
        }
        for mut room in rooms.into_values() {
            if let Some(worker) = room.worker.take() {
                let _ = worker.await;
            }
        }
    }

    pub(super) async fn attach_reader(
        &self,
        room: &str,
        client: GroupRuntimeClient,
        native: &NativeIntegrationContext,
    ) -> Option<tokio::sync::watch::Receiver<u64>> {
        let current = self
            .rooms
            .get(room)
            .filter(|current| current.owner == IntegrationOwner::from(native.scope()))?;
        tokio::time::timeout(
            Duration::from_millis(500),
            current
                .control
                .command(client, 0, GroupRuntimeAction::Attach),
        )
        .await
        .ok()?
        .ok()?;
        Some(current.control.confirmed_sequence())
    }

    /// Identifies the current actor without repeating its already acknowledged attachment.
    /// The caller still verifies live Native authority before and after every public read.
    pub(super) fn current_reader(
        &self,
        room: &str,
        native: &NativeIntegrationContext,
    ) -> Option<tokio::sync::watch::Receiver<u64>> {
        let current = self.rooms.get(room).filter(|current| {
            current.owner == IntegrationOwner::from(native.scope())
                && !current.control.is_closed()
                && current
                    .worker
                    .as_ref()
                    .is_some_and(|worker| !worker.is_finished())
        })?;
        Some(current.control.confirmed_sequence())
    }
}

pub(in crate::app_server) fn supports_runtime_method(method: &str) -> bool {
    matches!(
        method,
        method::GROUP_CHAT_START
            | method::GROUP_CHAT_PAUSE
            | method::GROUP_CHAT_RESUME
            | method::GROUP_CHAT_ADVANCE
            | method::GROUP_CHAT_BUDGET_EXTEND
            | method::GROUP_CHAT_ABANDON_STEP
            | method::GROUP_CHAT_CONSULT_ASK
            | method::GROUP_CHAT_ARBITRATION_SET
            | method::GROUP_CHAT_CHARTER_UPDATE
            | method::GROUP_CHAT_CLOSE
            | method::GROUP_CHAT_MEMBER_REMOVE
            | method::GROUP_CHAT_MEMBER_RESTORE
            | method::GROUP_CHAT_AUTHOR_SET
            | method::GROUP_CHAT_MEMBER_ADD
            | method::GROUP_CHAT_SEND
            | method::GROUP_CHAT_TYPING
            | method::GROUP_CHAT_DECISION_UPDATE
            | method::GROUP_CHAT_DECISION_CONFIRM
            | method::GROUP_CHAT_DECISION_RESOLVE
            | method::GROUP_CHAT_PLAN_FINALIZE
            | method::GROUP_CHAT_PLAN_TO_TASK
            | method::GROUP_CHAT_QUESTION_SKIP
    )
}

struct RuntimeRequest {
    room: GroupRoomId,
    expected: u64,
    action: RequestedAction,
}

enum RequestedAction {
    Control(GroupRuntimeAction),
    UpdateCharter(GroupChatCharterDraft),
    Finalize {
        plan_version: u32,
        markdown: Option<String>,
    },
}

impl RuntimeRequest {
    fn at(room: GroupRoomId, expected: u64, action: RequestedAction) -> Result<Self> {
        ensure!(
            room.is_valid() && expected > 0,
            "invalid group control cursor"
        );
        Ok(Self {
            room,
            expected,
            action,
        })
    }

    fn command(room: GroupRoomId, expected: u64, command: GroupRoomCommand) -> Result<Self> {
        Self::at(
            room,
            expected,
            RequestedAction::Control(GroupRuntimeAction::Command(command)),
        )
    }

    fn parse(method: &str, params: Value) -> Result<Self> {
        if method == method::GROUP_CHAT_CHARTER_UPDATE {
            let input: GroupChatCharterUpdateParams = serde_json::from_value(params)?;
            return Self::at(
                input.room_id,
                input.expected_sequence,
                RequestedAction::UpdateCharter(input.charter),
            );
        }
        if method == method::GROUP_CHAT_MEMBER_ADD {
            let input: GroupChatMemberJoinParams = serde_json::from_value(params)?;
            return Self::at(
                input.room_id,
                input.expected_sequence,
                RequestedAction::Control(GroupRuntimeAction::JoinMember {
                    draft: Box::new(input.member),
                    allow_multiple_providers: input.allow_multiple_providers,
                }),
            );
        }
        if method == method::GROUP_CHAT_BUDGET_EXTEND {
            let input: GroupChatBudgetExtendParams = serde_json::from_value(params)?;
            ensure!(
                input.discussion_messages > 0 || input.total_tokens > 0,
                "empty group budget extension"
            );
            return Self::command(
                input.room_id,
                input.expected_sequence,
                GroupRoomCommand::ExtendBudget {
                    discussion_messages: input.discussion_messages,
                    total_tokens: input.total_tokens,
                },
            );
        }
        if matches!(
            method,
            method::GROUP_CHAT_MEMBER_REMOVE
                | method::GROUP_CHAT_MEMBER_RESTORE
                | method::GROUP_CHAT_AUTHOR_SET
        ) {
            let input: GroupChatMemberControlParams = serde_json::from_value(params)?;
            ensure!(input.member_id.is_valid(), "invalid group member");
            let action = match method {
                method::GROUP_CHAT_MEMBER_REMOVE => {
                    GroupRuntimeAction::Command(GroupRoomCommand::RemoveMember(input.member_id))
                }
                method::GROUP_CHAT_AUTHOR_SET => {
                    GroupRuntimeAction::Command(GroupRoomCommand::SetAuthor(input.member_id))
                }
                _ => GroupRuntimeAction::RestoreMember(input.member_id),
            };
            return Self::at(
                input.room_id,
                input.expected_sequence,
                RequestedAction::Control(action),
            );
        }
        if method == method::GROUP_CHAT_ARBITRATION_SET {
            let input: GroupChatArbitrationSetParams = serde_json::from_value(params)?;
            ensure!(
                input.room_id.is_valid() && input.expected_sequence > 0,
                "invalid group arbitration change"
            );
            return Self::at(
                input.room_id,
                input.expected_sequence,
                RequestedAction::Control(GroupRuntimeAction::Command(
                    GroupRoomCommand::SetAutoArbitration(input.enabled),
                )),
            );
        }
        if method == method::GROUP_CHAT_CONSULT_ASK {
            let input: GroupChatConsultAskParams = serde_json::from_value(params)?;
            let asked = ConsultAsked {
                source_sequence: input.source_sequence,
                meeting_follow_up: input.meeting_follow_up,
                attachments: input.attachments,
                client_request_id: input.client_request_id,
                question: input.question,
                targets: input.targets,
            };
            ensure!(
                input.room_id.is_valid()
                    && input.expected_sequence > 0
                    && asked.validate_shape().is_ok(),
                "invalid consultation"
            );
            return Ok(Self {
                room: input.room_id,
                expected: input.expected_sequence,
                action: RequestedAction::Control(GroupRuntimeAction::Consult(asked)),
            });
        }
        if method == method::GROUP_CHAT_SEND {
            let input: GroupChatSendParams = serde_json::from_value(params)?;
            let message = UserMessage {
                client_message_id: input.client_message_id,
                content: input.content,
                mentions: input.mentions,
                interrupt: input.interrupt,
            };
            ensure!(
                input.room_id.is_valid()
                    && input.expected_sequence > 0
                    && message.content.len() <= MAX_MESSAGE_BYTES
                    && message.mentions.len() <= kcoder_types::group_chat::GROUP_MAX_MEMBERS
                    && message.validate_shape().is_ok(),
                "invalid group message"
            );
            return Ok(Self {
                room: input.room_id,
                expected: input.expected_sequence,
                action: RequestedAction::Control(GroupRuntimeAction::Send(message)),
            });
        }
        match method {
            method::GROUP_CHAT_DECISION_UPDATE => {
                let input: GroupChatDecisionEditParams = serde_json::from_value(params)?;
                ensure!(
                    input.decision.decision_id.is_valid()
                        && input.decision.option_revision > 0
                        && (2..=64).contains(&input.options.len())
                        && !input.question.trim().is_empty()
                        && input.question.len().saturating_add(
                            input
                                .options
                                .iter()
                                .map(|option| option
                                    .label
                                    .len()
                                    .saturating_add(option.detail.len()))
                                .sum::<usize>()
                        ) <= 128 * 1024,
                    "invalid group decision edit"
                );
                return Self::command(
                    input.room_id,
                    input.expected_sequence,
                    GroupRoomCommand::EditDecision {
                        decision: input.decision,
                        question: input.question,
                        options: input.options,
                    },
                );
            }
            method::GROUP_CHAT_DECISION_CONFIRM => {
                let input: GroupChatDecisionConfirmParams = serde_json::from_value(params)?;
                ensure!(
                    input.decisions.len() <= 64
                        && input
                            .decisions
                            .iter()
                            .all(|decision| decision.decision_id.is_valid()
                                && decision.option_revision > 0),
                    "invalid group decision confirmation"
                );
                return Self::command(
                    input.room_id,
                    input.expected_sequence,
                    GroupRoomCommand::ConfirmDecisions(input.decisions),
                );
            }
            method::GROUP_CHAT_DECISION_RESOLVE => {
                let input: GroupChatDecisionResolveParams = serde_json::from_value(params)?;
                ensure!(
                    input.decision.decision_id.is_valid()
                        && input.decision.option_revision > 0
                        && input.chosen.is_valid()
                        && input
                            .rationale
                            .as_ref()
                            .is_none_or(|value| value.len() <= 16 * 1024),
                    "invalid group decision resolution"
                );
                return Self::command(
                    input.room_id,
                    input.expected_sequence,
                    GroupRoomCommand::ResolveDecision {
                        decision_id: input.decision.decision_id,
                        option_revision: input.decision.option_revision,
                        chosen: input.chosen,
                        rationale: input.rationale,
                    },
                );
            }
            method::GROUP_CHAT_PLAN_FINALIZE => {
                let input: GroupChatPlanFinalizeParams = serde_json::from_value(params)?;
                ensure!(
                    input.plan_version > 0
                        && input.markdown.as_ref().is_none_or(
                            |value| !value.trim().is_empty() && value.len() <= 128 * 1024
                        ),
                    "invalid group finalization"
                );
                return Self::at(
                    input.room_id,
                    input.expected_sequence,
                    RequestedAction::Finalize {
                        plan_version: input.plan_version,
                        markdown: input.markdown,
                    },
                );
            }
            method::GROUP_CHAT_PLAN_TO_TASK => {
                let input: GroupChatPlanToTaskParams = serde_json::from_value(params)?;
                return Self::command(
                    input.room_id,
                    input.expected_sequence,
                    GroupRoomCommand::RecordPlanTask(PlanConverted {
                        plan_version: input.plan_version,
                        plan_sha256: input.plan_sha256,
                        client_request_id: input.client_request_id,
                        task_thread_id: input.task_thread_id,
                    }),
                );
            }
            method::GROUP_CHAT_QUESTION_SKIP => {
                let input: GroupChatQuestionSkipParams = serde_json::from_value(params)?;
                ensure!(
                    input.message_sequence > 0,
                    "invalid group question sequence"
                );
                return Self::command(
                    input.room_id,
                    input.expected_sequence,
                    GroupRoomCommand::SkipQuestion(input.message_sequence),
                );
            }
            _ => {}
        }
        let input: GroupChatControlParams = serde_json::from_value(params)?;
        let action = match method {
            method::GROUP_CHAT_START => GroupRuntimeAction::Start,
            method::GROUP_CHAT_PAUSE => GroupRuntimeAction::Pause,
            method::GROUP_CHAT_RESUME => GroupRuntimeAction::Resume,
            method::GROUP_CHAT_ADVANCE => GroupRuntimeAction::Advance,
            method::GROUP_CHAT_CLOSE => GroupRuntimeAction::Command(GroupRoomCommand::EndRoom),
            method::GROUP_CHAT_ABANDON_STEP => {
                GroupRuntimeAction::Command(GroupRoomCommand::AbandonStep)
            }
            method::GROUP_CHAT_TYPING => GroupRuntimeAction::Typing,
            _ => anyhow::bail!("invalid group runtime method"),
        };
        let expected = input.expected_sequence.unwrap_or_default();
        ensure!(
            input.room_id.is_valid()
                && (expected > 0 || matches!(action, GroupRuntimeAction::Typing)),
            "invalid group control cursor"
        );
        Ok(Self {
            room: input.room_id,
            expected,
            action: RequestedAction::Control(action),
        })
    }
}

pub(super) async fn dispatch_runtime(
    method: &str,
    id: Value,
    params: Value,
    context: RequestContext<'_>,
    caller: Caller<'_>,
) -> Result<DispatchControl> {
    let RequestContext {
        workspace,
        factory,
        outbound,
        runtimes,
    } = context;
    let Caller {
        native,
        client,
        runtime,
        features,
        ..
    } = caller;
    if !runtime {
        send(outbound, disabled(id, "GROUP_CHAT_RUNTIME_NOT_NEGOTIATED")).await?;
        return Ok(DispatchControl::Continue);
    }
    let missing = match method {
        _ if client.lifetime.is_cancelled() => Some("GROUP_CHAT_CLIENT_ENDED"),
        method::GROUP_CHAT_ABANDON_STEP if !features.abandon_step => {
            Some("GROUP_CHAT_ABANDON_STEP_NOT_NEGOTIATED")
        }
        method::GROUP_CHAT_CONSULT_ASK
            if !features.follow_up
                && (params["meetingFollowUp"] == true
                    || params["attachments"]
                        .as_array()
                        .is_some_and(|a| !a.is_empty())) =>
        {
            Some("GROUP_CHAT_FOLLOW_UP_NOT_NEGOTIATED")
        }
        method::GROUP_CHAT_CONSULT_ASK if !features.consult => {
            Some("GROUP_CHAT_CONSULT_NOT_NEGOTIATED")
        }
        method::GROUP_CHAT_ARBITRATION_SET if !features.arbitration => {
            Some("GROUP_CHAT_ARBITRATION_NOT_NEGOTIATED")
        }
        method::GROUP_CHAT_PLAN_TO_TASK if !features.plan_task => {
            Some("GROUP_CHAT_PLAN_TASK_NOT_NEGOTIATED")
        }
        method::GROUP_CHAT_CLOSE if !features.close => Some("GROUP_CHAT_CLOSE_NOT_NEGOTIATED"),
        method::GROUP_CHAT_AUTHOR_SET if !features.author_control => {
            Some("GROUP_CHAT_AUTHOR_NOT_NEGOTIATED")
        }
        method::GROUP_CHAT_CHARTER_UPDATE if !features.charter_update => {
            Some("GROUP_CHAT_CHARTER_NOT_NEGOTIATED")
        }
        method::GROUP_CHAT_MEMBER_ADD if !features.member_join => {
            Some("GROUP_CHAT_MEMBER_JOIN_NOT_NEGOTIATED")
        }
        _ => None,
    };
    if let Some(reason) = missing {
        send(outbound, disabled(id, reason)).await?;
        return Ok(DispatchControl::Continue);
    }
    let Ok(request) = RuntimeRequest::parse(method, params.clone()) else {
        send(
            outbound,
            error_response(id, -32602, "GROUP_CHAT_INVALID_COMMAND"),
        )
        .await?;
        return Ok(DispatchControl::Continue);
    };
    let mut result = run_command(request, workspace, factory, native, &client, runtimes).await;
    // The room's runtime stopped (for example idle after a pause) between admission and
    // delivery and certainly did not apply the request. One fresh runtime gets the same
    // request; an unconfirmed outcome is never replayed.
    if result.as_ref().is_err_and(|error| {
        error
            .downcast_ref::<GroupRuntimeError>()
            .is_some_and(GroupRuntimeError::was_not_accepted)
    }) && !client.lifetime.is_cancelled()
    {
        let request = RuntimeRequest::parse(method, params)?;
        result = run_command(request, workspace, factory, native, &client, runtimes).await;
    }
    let response = if client.lifetime.is_cancelled() || native.verify().is_err() {
        error_response(id, -32000, "GROUP_CHAT_AUTHORITY_UNAVAILABLE")
    } else {
        match result {
            Ok(result) => success_response(id, serde_json::to_value(result)?),
            Err(error) => {
                let mut response = error_response(id, -32000, runtime_error(&error));
                if let Some(reason) = error.downcast_ref::<engine_factory::GroupModelDenial>() {
                    response["error"]["data"] = json!({"reason": reason.0});
                }
                response
            }
        }
    };
    send(outbound, response).await?;
    Ok(DispatchControl::Continue)
}

async fn run_command(
    request: RuntimeRequest,
    workspace: &QueryEngine,
    factory: &AppServerEngineFactory,
    native: &NativeIntegrationContext,
    client: &GroupRuntimeClient,
    runtimes: &mut GroupRuntimeManager,
) -> Result<GroupChatControlResult> {
    native
        .verify()
        .context("GROUP_CHAT_AUTHORITY_UNAVAILABLE")?;
    let settings = factory.current_settings()?;
    ensure!(
        settings.group_chat.enabled && settings.history_enabled,
        "GROUP_CHAT_DISABLED"
    );
    let owner = IntegrationOwner::from(native.scope());
    let history = workspace
        .state
        .history_path()
        .context("GROUP_CHAT_ROOM_UNAVAILABLE")?;
    let root = history.parent().context("GROUP_CHAT_ROOM_UNAVAILABLE")?;
    bind_history_owner(root, native, false)?;
    let RuntimeRequest {
        room,
        expected,
        action,
    } = request;
    runtimes.rooms.retain(|_, actor| actor.is_running());
    if runtimes
        .rooms
        .get(room.as_str())
        .is_some_and(|actor| actor.control.is_closed())
    {
        runtimes.stop_room(room.as_str()).await;
    }
    let action = match action {
        RequestedAction::UpdateCharter(draft) => {
            if let Some(current) = runtimes.rooms.get(room.as_str()) {
                ensure!(current.owner == owner, "GROUP_CHAT_AUTHORITY_UNAVAILABLE");
            }
            let charter = super::charter::prepare(
                GroupChatCharterUpdateParams {
                    room_id: room.clone(),
                    expected_sequence: expected,
                    charter: draft,
                },
                workspace,
                factory,
                native,
                &client.lifetime,
            )
            .await?;
            RequestedAction::Control(GroupRuntimeAction::Command(
                GroupRoomCommand::UpdateCharter(charter),
            ))
        }
        other => other,
    };
    // These controls append to the recovered room without needing member engines.
    let action = match action {
        RequestedAction::Control(GroupRuntimeAction::Command(
            command @ (GroupRoomCommand::RecordPlanTask(_) | GroupRoomCommand::EndRoom),
        )) if !runtimes.rooms.contains_key(room.as_str()) => {
            let path = thread_history_path(workspace, room.as_str())
                .context("GROUP_CHAT_ROOM_UNAVAILABLE")?;
            let native = native
                .recapture_for_owned_service()
                .context("GROUP_CHAT_AUTHORITY_UNAVAILABLE")?;
            let cancelled = client.lifetime.clone();
            let permit = SETUP_WORKERS
                .try_acquire()
                .context("GROUP_CHAT_BUSY_WORKSPACE")?;
            return tokio::task::spawn_blocking(move || {
                let _permit = permit;
                super::record_control::record(&path, &native, room, expected, command, &cancelled)
            })
            .await
            .context("GROUP_CHAT_COMMAND_UNCONFIRMED")?;
        }
        other => other,
    };
    let launched = !runtimes.rooms.contains_key(room.as_str());
    if launched {
        ensure!(
            matches!(
                action,
                RequestedAction::Control(
                    GroupRuntimeAction::Start
                        | GroupRuntimeAction::Pause
                        | GroupRuntimeAction::Resume
                        | GroupRuntimeAction::Send(_)
                        | GroupRuntimeAction::Consult(_)
                        | GroupRuntimeAction::Advance
                        | GroupRuntimeAction::RestoreMember(_)
                        | GroupRuntimeAction::JoinMember { .. }
                        | GroupRuntimeAction::Command(
                            GroupRoomCommand::RemoveMember(_)
                                | GroupRoomCommand::ExtendBudget { .. }
                                | GroupRoomCommand::AbandonStep
                                | GroupRoomCommand::SetAuthor(_)
                                | GroupRoomCommand::SetAutoArbitration(_)
                                | GroupRoomCommand::UpdateCharter(_)
                        )
                )
            ),
            "GROUP_CHAT_RUNTIME_NOT_ACTIVE"
        );
        let path =
            thread_history_path(workspace, room.as_str()).context("GROUP_CHAT_ROOM_UNAVAILABLE")?;
        let worker_room = room.clone();
        let owned = Arc::new(
            native
                .recapture_for_owned_service()
                .context("GROUP_CHAT_AUTHORITY_UNAVAILABLE")?,
        );
        let factory = factory.clone();
        let handle = tokio::runtime::Handle::current();
        let (ready, result) = oneshot::channel();
        let permit = RUNTIME_WORKERS
            .try_acquire()
            .context("GROUP_CHAT_BUSY_WORKSPACE")?;
        let worker = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            match prepare_runtime(path, worker_room, owned, factory) {
                Ok((control, runtime)) => {
                    if ready.send(Ok(control)).is_ok()
                        && let Err(error) = handle.block_on(runtime.run())
                    {
                        tracing::warn!(%error, "group runtime stopped with an unresolved outcome");
                    }
                }
                Err(error) => {
                    let _ = ready.send(Err(error));
                }
            }
        });
        let control = result.await.context("GROUP_CHAT_RUNTIME_UNAVAILABLE")??;
        runtimes.rooms.insert(
            room.as_str().to_owned(),
            OwnedRoom {
                owner: owner.clone(),
                control,
                worker: Some(worker),
            },
        );
    }
    let current = runtimes
        .rooms
        .get(room.as_str())
        .context("GROUP_CHAT_RUNTIME_UNAVAILABLE")?;
    ensure!(current.owner == owner, "GROUP_CHAT_AUTHORITY_UNAVAILABLE");
    ensure!(!current.control.is_closed(), "GROUP_CHAT_BUSY_WORKSPACE");
    let action = match action {
        RequestedAction::Control(action) => action,
        RequestedAction::UpdateCharter(_) => anyhow::bail!("GROUP_CHAT_INVALID_COMMAND"),
        RequestedAction::Finalize {
            plan_version,
            markdown,
        } => {
            let observed_baseline = capture_baseline(native.workspace_path()?, &client.lifetime)
                .await
                .context("GROUP_CHAT_BASELINE_UNAVAILABLE")?;
            native
                .verify()
                .context("GROUP_CHAT_AUTHORITY_UNAVAILABLE")?;
            bind_history_owner(root, native, false)?;
            GroupRuntimeAction::Finalize {
                plan_version,
                markdown,
                observed_baseline,
            }
        }
    };
    let reply = current
        .control
        .command(client.clone(), expected, action)
        .await;
    if launched && reply.is_err() {
        runtimes.stop_room(room.as_str()).await;
    }
    let reply = reply?;
    Ok(GroupChatControlResult {
        room: reply.room,
        message_sequence: reply.message_sequence,
    })
}

fn prepare_runtime(
    history: PathBuf,
    room: GroupRoomId,
    native: Arc<NativeIntegrationContext>,
    factory: AppServerEngineFactory,
) -> Result<(GroupRoomControl, GroupRoomRuntime)> {
    let settings = factory.current_settings()?;
    ensure!(
        settings.group_chat.enabled && settings.history_enabled,
        "GROUP_CHAT_DISABLED"
    );
    let root = history.parent().context("GROUP_CHAT_ROOM_UNAVAILABLE")?;
    bind_history_owner(root, &native, false)?;
    let lease = GroupWorkspaceLease::acquire(native.profile()?, native.workspace_path()?)?
        .context("GROUP_CHAT_BUSY_WORKSPACE")?;
    let host = GroupRoomHost::reopen_workspace_owned(
        &history,
        room.clone(),
        turn_file_capture::file_capture_now_ms(),
        lease,
    )
    .context("GROUP_CHAT_RUNTIME_UNAVAILABLE")?;
    let parent = host.restore_parent_state()?;
    let snapshot = host
        .projection()?
        .room()
        .context("GROUP_CHAT_ROOM_UNAVAILABLE")?;
    ensure!(
        !snapshot.web_enabled || kcoder_engine::group_chat::web::group_web_available(&settings),
        "GROUP_CHAT_MEMBER_CAPABILITY_UNAVAILABLE"
    );
    let verify = native.clone();
    let meter = host.personal_model_meter(native.scope(), move || verify.verify())?;
    let authority = Arc::new(RoomAuthority {
        native,
        factory,
        history,
        room,
        models: BTreeMap::new(),
    });
    let rebuild = {
        let authority = authority.clone();
        move |member: &kcoder_types::group_chat::GroupMemberProfile| {
            authority.build_member(parent.clone(), member, meter.clone())
        }
    };
    let engines = snapshot
        .members
        .iter()
        .filter(|member| {
            matches!(
                member.status,
                kcoder_types::group_chat::MemberStatus::Online {}
            )
        })
        .filter_map(|member| match rebuild(&member.profile) {
            Ok(engine) => Some(Ok((member.profile.member_id.clone(), engine))),
            Err(error)
                if matches!(
                    error.downcast_ref::<GroupMemberError>(),
                    Some(GroupMemberError::ExpertUnavailable)
                ) =>
            {
                None
            }
            Err(error) => Some(Err(error)),
        })
        .collect::<Result<BTreeMap<_, _>>>()?;
    let observation = authority.clone();
    let (control, runtime) =
        GroupRoomRuntime::new(host, engines, move || authority.verify_owner())?;
    let runtime = runtime
        .with_member_rebuild(rebuild)
        .with_baseline_observer(move |stop| {
            let authority = observation.clone();
            Box::pin(async move {
                authority.verify_owner()?;
                let baseline = capture_baseline(authority.native.workspace_path()?, &stop).await?;
                authority.verify_owner()?;
                Ok(baseline)
            })
        });
    Ok((control, runtime))
}

fn model_revision(settings: &kcoder_config::Settings) -> Result<String> {
    Ok(kcoder_engine::model_configuration_summary(
        settings,
        ModelConfigurationBoundary::SessionSnapshot,
    )?
    .revision)
}

struct RoomAuthority {
    native: Arc<NativeIntegrationContext>,
    factory: AppServerEngineFactory,
    history: PathBuf,
    room: GroupRoomId,
    models: BTreeMap<GroupMemberId, ModelPin>,
}

#[path = "office_read.rs"]
mod office_read;

struct ModelPin {
    revision: String,
    denied_paths: Vec<String>,
    expert: Option<PinnedExpertRef>,
}

#[async_trait::async_trait]
impl NativeToolAuthorization for RoomAuthority {
    fn supports_group_web(&self) -> bool {
        self.factory
            .current_settings()
            .is_ok_and(|settings| kcoder_engine::group_chat::web::group_web_available(&settings))
    }

    fn group_web_settings(
        &self,
        call: &NativeGroupCall,
        tool: &str,
        input: &serde_json::Value,
    ) -> Result<kcoder_config::WebSettings, NativeToolAuthorizationError> {
        let denied = |_| NativeToolAuthorizationError::Denied;
        let settings = self.checked_group_settings(call).map_err(denied)?;
        let pin = self
            .models
            .get(&call.start().member_id)
            .ok_or(NativeToolAuthorizationError::Denied)?;
        if pin.denied_paths != settings.sandbox.denied_paths {
            return Err(NativeToolAuthorizationError::Denied);
        }
        if let Some(expert) = &pin.expert {
            self.verify_expert(expert, &call.start().model_selection)
                .map_err(|_| NativeToolAuthorizationError::GroupExpertUnavailable)?;
        }
        self.check_web_read(call, tool, input, &settings)
            .map_err(denied)?;
        self.native.verify().map_err(denied)?;
        Ok(settings.web)
    }

    fn supports_group_lsp(&self) -> bool {
        use kcoder_tools::group_chat::GroupLspTool;
        GroupLspTool::available()
            && self
                .factory
                .current_group_policy_settings()
                .is_ok_and(|settings| {
                    !kcoder_permissions::PermissionEngine::from_settings(&settings)
                        .is_explicitly_denied("LSP", &json!({}))
                })
    }

    fn supports_group_office_read(&self) -> bool {
        self.factory
            .current_group_policy_settings()
            .is_ok_and(|settings| settings.integrations.office.enabled)
    }

    async fn read_group_office_document(
        &self,
        call: &NativeGroupCall,
        request: kcoder_engine::group_chat::office::GroupOfficeReadRequest<'_>,
    ) -> Result<serde_json::Value, kcoder_tools::ToolError> {
        self.read_office_document(call, request).await
    }

    async fn authorize(
        &self,
        _: &NativeToolAuthorizationRequest<'_>,
    ) -> Result<(), NativeToolAuthorizationError> {
        Err(NativeToolAuthorizationError::Denied)
    }

    async fn authorize_group_member(
        &self,
        call: &NativeGroupCall,
        action: NativeGroupAction<'_>,
    ) -> Result<(), NativeToolAuthorizationError> {
        self.check(call, action).map_err(|error| {
            if matches!(
                error.downcast_ref::<GroupMemberError>(),
                Some(GroupMemberError::ExpertUnavailable)
            ) {
                NativeToolAuthorizationError::GroupExpertUnavailable
            } else {
                NativeToolAuthorizationError::Denied
            }
        })
    }
}

impl RoomAuthority {
    fn build_member(
        &self,
        parent: kcoder_state::AppState,
        member: &kcoder_types::group_chat::GroupMemberProfile,
        meter: Arc<dyn kcoder_engine::native_model_requests::NativeModelRequestObserver>,
    ) -> Result<QueryEngine> {
        self.verify_owner()?;
        let expert = member
            .expert
            .as_ref()
            .map(|pin| {
                let definition = self.verify_expert(pin, &member.model_selection)?;
                GroupExpertContext::new(&definition, pin.clone(), &member.model_selection)
                    .map_err(|_| GroupMemberError::ExpertUnavailable)
            })
            .transpose()?;
        let selected = self
            .factory
            .resolve_group_model(&member.model_selection)
            .context("GROUP_CHAT_MODEL_UNAVAILABLE")?;
        let pin = ModelPin {
            revision: model_revision(&selected)?,
            denied_paths: selected.sandbox.denied_paths.clone(),
            expert: member.expert.clone(),
        };
        let engine = self
            .factory
            .build_group_member_parent(parent, selected)
            .context("GROUP_CHAT_MODEL_UNAVAILABLE")?;
        let engine = match expert {
            Some(expert) => engine.with_group_expert_context(expert)?,
            None => engine,
        };
        let authorization = Arc::new(Self {
            native: self.native.clone(),
            factory: self.factory.clone(),
            history: self.history.clone(),
            room: self.room.clone(),
            models: BTreeMap::from([(member.member_id.clone(), pin)]),
        });
        engine
            .with_native_tool_authorization(authorization)
            .with_mandatory_native_model_request_observer(meter)
    }

    fn verify_expert(
        &self,
        pin: &PinnedExpertRef,
        model: &kcoder_types::group_chat::GroupModelSelection,
    ) -> Result<kcoder_types::agent_definition::AgentDefinition, GroupMemberError> {
        integrations::agent_tasks::verify_group_expert(&self.native, self.room.as_str(), pin, model)
            .map_err(|_| GroupMemberError::ExpertUnavailable)
    }

    fn verify_owner(&self) -> Result<()> {
        self.native.verify()?;
        let history = self
            .history
            .parent()
            .context("group history root missing")?;
        bind_history_owner(history, &self.native, false)?;
        let settings = self.factory.current_group_policy_settings()?;
        ensure!(
            settings.group_chat.enabled && settings.history_enabled,
            "group Native execution disabled"
        );
        Ok(())
    }

    fn checked_group_settings(&self, call: &NativeGroupCall) -> Result<kcoder_config::Settings> {
        self.native.verify()?;
        ensure!(
            call.room() == &self.room
                && call.parent_state().history_path().as_deref() == Some(self.history.as_path())
                && is_admitted_workspace(&self.native, &call.parent_state().cwd())?,
            "group Native room changed"
        );
        let history = self
            .history
            .parent()
            .context("group history root missing")?;
        bind_history_owner(history, &self.native, false)?;
        let settings = self.factory.current_group_policy_settings()?;
        ensure!(
            settings.group_chat.enabled && settings.history_enabled,
            "group Native execution disabled"
        );
        Ok(settings)
    }

    fn check_web_read(
        &self,
        call: &NativeGroupCall,
        name: &str,
        input: &serde_json::Value,
        settings: &kcoder_config::Settings,
    ) -> Result<()> {
        use kcoder_engine::group_chat::web::{group_web_purpose, group_web_tool_available};
        ensure!(
            group_web_purpose(&call.start().purpose)
                && group_web_tool_available(settings, name)
                && !kcoder_permissions::PermissionEngine::from_settings(settings)
                    .is_explicitly_denied(name, input),
            "group Native web denied"
        );
        Ok(())
    }

    fn check(&self, call: &NativeGroupCall, action: NativeGroupAction<'_>) -> Result<()> {
        let settings = self.checked_group_settings(call)?;
        let pin = self
            .models
            .get(&call.start().member_id)
            .context("group Native member unavailable")?;
        if let Some(expert) = &pin.expert {
            self.verify_expert(expert, &call.start().model_selection)?;
        }
        match action {
            NativeGroupAction::Provider => {
                let selected = self
                    .factory
                    .resolve_group_model(&call.start().model_selection)?;
                ensure!(
                    pin.revision == model_revision(&selected)?,
                    "group Native model changed"
                );
            }
            NativeGroupAction::Read { tool, input } => {
                let name = tool.name();
                let supported = match name.as_str() {
                    "read" | "glob" | "grep" => true,
                    "OfficeRead" => self
                        .check_office_read_tool(call, tool, input, &settings)
                        .is_ok(),
                    "LSP" => {
                        use kcoder_tools::group_chat::GroupLspTool;
                        tool.as_ref().type_id() == std::any::TypeId::of::<GroupLspTool>()
                            && GroupLspTool::available()
                            && kcoder_engine::group_chat::office::group_office_purpose(
                                &call.start().purpose,
                            )
                            && GroupLspTool::source_path(input).is_some_and(|path| {
                                let relative = path.to_path_buf();
                                let absolute = call.parent_state().cwd().join(&relative);
                                let permissions =
                                    kcoder_permissions::PermissionEngine::from_settings(&settings);
                                [
                                    &json!({"file_path": relative}),
                                    &json!({"file_path": absolute}),
                                    input,
                                ]
                                .into_iter()
                                .all(|value| !permissions.is_explicitly_denied("read", value))
                            })
                    }
                    "WebSearch" | "WebFetch" => {
                        kcoder_engine::group_chat::web::is_group_web_tool(tool)
                            && self.check_web_read(call, &name, input, &settings).is_ok()
                    }
                    _ => false,
                };
                ensure!(
                    supported
                        && pin.denied_paths == settings.sandbox.denied_paths
                        && !kcoder_permissions::PermissionEngine::from_settings(&settings)
                            .is_explicitly_denied(&name, input),
                    "group Native read denied"
                );
            }
            NativeGroupAction::Submit { tool } => {
                let name = tool.name();
                ensure!(
                    GroupSubmissionToolName::for_purpose(&call.start().purpose)
                        .iter()
                        .any(|allowed| allowed.as_str() == name)
                        && !kcoder_permissions::PermissionEngine::from_settings(&settings)
                            .is_explicitly_denied(&name, &json!({})),
                    "group Native submission denied"
                );
            }
        }
        self.native.verify()
    }
}

fn runtime_error(error: &anyhow::Error) -> &'static str {
    use kcoder_engine::group_chat::coordinator::{
        GroupCommandError, GroupDriverError, GroupHostError,
    };

    if let Some(runtime) = error.downcast_ref::<GroupRuntimeError>() {
        return match runtime {
            GroupRuntimeError::Stale => "GROUP_CHAT_STALE",
            GroupRuntimeError::Host(
                GroupHostError::Command(GroupCommandError::InvalidState(_))
                | GroupHostError::Driver(GroupDriverError::Command(GroupCommandError::InvalidState(
                    _,
                ))),
            ) => "GROUP_CHAT_INVALID_STATE",
            GroupRuntimeError::Unconfirmed | GroupRuntimeError::Host(_) => {
                "GROUP_CHAT_COMMAND_UNCONFIRMED"
            }
            GroupRuntimeError::ClientEnded => "GROUP_CHAT_CLIENT_ENDED",
            GroupRuntimeError::Unavailable | GroupRuntimeError::NotAccepted => {
                "GROUP_CHAT_RUNTIME_UNAVAILABLE"
            }
            GroupRuntimeError::MemberRestoreUnavailable => "GROUP_CHAT_MEMBER_RESTORE_UNAVAILABLE",
            GroupRuntimeError::MemberJoinInvalid => "GROUP_CHAT_MEMBER_JOIN_INVALID",
            GroupRuntimeError::MemberJoinUnavailable => "GROUP_CHAT_MEMBER_JOIN_UNAVAILABLE",
            GroupRuntimeError::MemberLimit => "GROUP_CHAT_MEMBER_LIMIT",
            GroupRuntimeError::MemberProviderConfirmationRequired => {
                "GROUP_CHAT_MEMBER_PROVIDER_CONFIRMATION_REQUIRED"
            }
            GroupRuntimeError::CharterTooLarge => "GROUP_CHAT_CHARTER_TOO_LARGE",
            GroupRuntimeError::TopicRequired => "GROUP_CHAT_TOPIC_REQUIRED",
        };
    }
    match error.to_string().as_str() {
        "GROUP_CHAT_AUTHORITY_UNAVAILABLE" => "GROUP_CHAT_AUTHORITY_UNAVAILABLE",
        "GROUP_CHAT_ROOM_UNAVAILABLE" => "GROUP_CHAT_ROOM_UNAVAILABLE",
        "GROUP_CHAT_RUNTIME_NOT_ACTIVE" => "GROUP_CHAT_RUNTIME_NOT_ACTIVE",
        "GROUP_CHAT_BUSY_WORKSPACE" => "GROUP_CHAT_BUSY_WORKSPACE",
        "GROUP_CHAT_MODEL_UNAVAILABLE" => "GROUP_CHAT_MODEL_UNAVAILABLE",
        "GROUP_CHAT_MEMBER_CAPABILITY_UNAVAILABLE" => "GROUP_CHAT_MEMBER_CAPABILITY_UNAVAILABLE",
        "GROUP_CHAT_INVALID_STATE" => "GROUP_CHAT_INVALID_STATE",
        "GROUP_CHAT_CHARTER_TOO_LARGE" => "GROUP_CHAT_CHARTER_TOO_LARGE",
        "GROUP_CHAT_ATTACHMENT_UNAVAILABLE" => "GROUP_CHAT_ATTACHMENT_UNAVAILABLE",
        "GROUP_CHAT_INVALID_COMMAND" => "GROUP_CHAT_INVALID_COMMAND",
        "GROUP_CHAT_STALE" => "GROUP_CHAT_STALE",
        "GROUP_CHAT_DISABLED" => "GROUP_CHAT_DISABLED",
        "GROUP_CHAT_BASELINE_UNAVAILABLE" => "GROUP_CHAT_BASELINE_UNAVAILABLE",
        "GROUP_CHAT_COMMAND_UNCONFIRMED" => "GROUP_CHAT_COMMAND_UNCONFIRMED",
        _ => "GROUP_CHAT_RUNTIME_UNAVAILABLE",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kcoder_engine::group_chat::coordinator::{
        GroupCommandError, GroupDriverError, GroupHostError,
    };

    #[test]
    fn a_rejected_group_state_is_not_an_unknown_command_outcome() {
        for host in [
            GroupHostError::Command(GroupCommandError::InvalidState(
                "recorder cannot be the author",
            )),
            GroupHostError::Driver(GroupDriverError::Command(GroupCommandError::InvalidState(
                "recorder cannot be the author",
            ))),
        ] {
            let error = anyhow::Error::new(GroupRuntimeError::Host(host))
                .context("group author request failed");
            assert_eq!(runtime_error(&error), "GROUP_CHAT_INVALID_STATE");
        }
    }

    #[test]
    fn unconfirmed_group_writes_remain_unknown() {
        for error in [
            GroupRuntimeError::Unconfirmed,
            GroupRuntimeError::Host(GroupHostError::UnconfirmedAppend),
            GroupRuntimeError::Host(GroupHostError::Command(GroupCommandError::Indeterminate)),
            GroupRuntimeError::Host(GroupHostError::Driver(GroupDriverError::Command(
                GroupCommandError::Indeterminate,
            ))),
            GroupRuntimeError::Host(GroupHostError::Driver(GroupDriverError::UnownedCall)),
            GroupRuntimeError::Host(GroupHostError::Driver(GroupDriverError::LeaseChanged)),
            GroupRuntimeError::Host(GroupHostError::Ownership(anyhow::anyhow!(
                "history verification unavailable"
            ))),
        ] {
            assert_eq!(
                runtime_error(&anyhow::Error::new(error)),
                "GROUP_CHAT_COMMAND_UNCONFIRMED"
            );
        }
    }
}
