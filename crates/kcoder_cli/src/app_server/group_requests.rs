//! Negotiated, owner-scoped setup for a durable group room.

use super::*;
use integrations::core::NativeIntegrationContext;
use kcoder_app_protocol::group_chat::{
    GROUP_CHAT_READ_MAX_EVENTS, GroupChatCallProcessParams, GroupChatCallProcessResult,
    GroupChatCreateParams, GroupChatCreateResult, GroupChatDraft, GroupChatListParams,
    GroupChatReadParams, GroupChatReadResult, GroupChatValidateResult,
};
use kcoder_config::PrivateDirectory;
use kcoder_engine::group_chat::coordinator::GroupRuntimeClient;
use kcoder_engine::group_chat::{
    creation::{GroupCreationError, GroupCreationJournal},
    draft::{
        GroupDraftValidation, group_draft_attachment_allowed, group_draft_workspace,
        validate_group_draft_with_catalog,
    },
};
use kcoder_state::group_chat::{GroupProjectionCompleteness, GroupProjectionReader};
use kcoder_tools::group_chat::workspace_read::ReadControl;
use kcoder_types::group_chat::{GroupRoomId, WorkspaceBaseline};
use kcoder_types::integrations::core::IntegrationOwner;
use sha2::{Digest, Sha256};
use std::time::Duration;
use std::{ffi::OsStr, io::Read};

#[cfg(all(test, windows))]
mod baseline_tests;
mod charter;
mod deletion;
mod events;
mod execution;
mod gateway;
mod listing;
mod record_control;
mod source;
pub(super) use execution::GroupRuntimeManager;
pub(super) use gateway::{GatewayPeers, configure_gateway, supports_private_method};

static SETUP_WORKERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
const GIT_OUTPUT_LIMIT: usize = 8 * 1024 * 1024;
const GIT_DEADLINE: Duration = Duration::from_secs(8);
const READ_BYTES: usize = 7 * 256 * 1024;
const OWNER_LEAF: &str = ".group-chat-owner.v1";

#[derive(Clone, Default)]
struct ReadCache(Arc<StdMutex<Option<ReadEntry>>>);

#[derive(Debug, Default)]
pub(super) struct GroupObservations {
    caches: ObservationCaches,
    events: events::GroupEventSlot,
}

#[derive(Clone, Debug, Default)]
struct ObservationCaches {
    reader: ReadCache,
    list: listing::ListCache,
}

impl GroupObservations {
    pub(super) async fn close(&mut self) {
        self.events.close().await;
    }
}

struct Caller<'a> {
    native: &'a NativeIntegrationContext,
    client: GroupRuntimeClient,
    runtime: bool,
    features: RoomFeatures,
    audience: Option<events::Audience>,
}

#[derive(Clone, Copy)]
struct RoomFeatures {
    list: bool,
    call_process: bool,
    abandon_step: bool,
    consult: bool,
    follow_up: bool,
    arbitration: bool,
    decision_policy_v2: bool,
    plan_task: bool,
    source: bool,
    workspace: bool,
    author_control: bool,
    charter_update: bool,
    member_join: bool,
    close: bool,
    delete: bool,
}

struct RequestContext<'a> {
    workspace: &'a QueryEngine,
    factory: &'a AppServerEngineFactory,
    outbound: &'a mpsc::Sender<Value>,
    runtimes: &'a mut GroupRuntimeManager,
}

struct ReadEntry {
    id: GroupRoomId,
    history: PathBuf,
    reader: GroupProjectionReader,
}

impl std::fmt::Debug for ReadCache {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("GroupReadCache")
    }
}

pub(super) fn setup_denial(
    engine: &QueryEngine,
    native: Option<&NativeIntegrationContext>,
) -> Option<&'static str> {
    let reason = setup_unavailable_reason(engine, native);
    if let Some(reason) = reason {
        // Capability negotiation stays boolean; diagnostics retain the actual failed gate.
        eprintln!(
            "{}",
            serde_json::json!({
                "event": "native_capability_unavailable", "capability": "groupChatSetupV1",
                "stage": "group_setup", "reason": reason,
            })
        );
    }
    reason
}

fn disabled(id: Value, reason: &'static str) -> Value {
    let mut response = error_response(id, -32601, "GROUP_CHAT_DISABLED");
    response["error"]["data"] = json!({"reason": reason});
    response
}

fn setup_unavailable_reason(
    engine: &QueryEngine,
    native: Option<&NativeIntegrationContext>,
) -> Option<&'static str> {
    if !cfg!(any(
        all(target_os = "linux", target_arch = "x86_64"),
        all(windows, target_arch = "x86_64")
    )) {
        return Some("GROUP_CHAT_PLATFORM_UNSUPPORTED");
    }
    if !engine.folder_trusted() {
        return Some("GROUP_CHAT_WORKSPACE_UNTRUSTED");
    }
    let Ok(settings) = engine.settings.read() else {
        return Some("GROUP_CHAT_SETTINGS_UNAVAILABLE");
    };
    if !settings.group_chat.enabled {
        return Some("GROUP_CHAT_SETTING_DISABLED");
    }
    if !settings.history_enabled {
        return Some("GROUP_CHAT_HISTORY_DISABLED");
    }
    if engine.state.history_path().is_none() {
        return Some("GROUP_CHAT_HISTORY_UNAVAILABLE");
    }
    drop(settings);
    let Some(native) = native else {
        return Some("GROUP_CHAT_NATIVE_IDENTITY_UNAVAILABLE");
    };
    if native.scope().organization_id.is_some() {
        return Some("GROUP_CHAT_ACCOUNT_UNSUPPORTED");
    }
    if native.verify().is_err() {
        return Some("GROUP_CHAT_NATIVE_IDENTITY_INVALID");
    }
    #[cfg(windows)]
    if kcoder_tools::group_chat::workspace_read::WorkspaceReadCapability::open(&engine.cwd, &[])
        .is_err()
    {
        return Some("GROUP_CHAT_WORKSPACE_READ_UNAVAILABLE");
    }
    None
}

#[derive(Debug)]
struct DraftRejected(GroupChatValidateResult);

impl std::fmt::Display for DraftRejected {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("GROUP_CHAT_INVALID_DRAFT")
    }
}

impl std::error::Error for DraftRejected {}

enum SetupRequest {
    Validate(GroupChatDraft),
    Create(GroupChatCreateParams, bool),
    Read(GroupChatReadParams),
    Process(GroupChatCallProcessParams),
    /// Whether the client asked for the workspace the rooms run in.
    List(GroupChatListParams, bool),
}

pub(super) fn supports_method(name: &str) -> bool {
    matches!(
        name,
        method::GROUP_CHAT_VALIDATE
            | method::GROUP_CHAT_CREATE
            | method::GROUP_CHAT_READ
            | method::GROUP_CHAT_CALL_PROCESS
            | method::GROUP_CHAT_LIST
            | method::GROUP_CHAT_DELETE
    ) || execution::supports_runtime_method(name)
        || supports_private_method(name)
}

pub(super) async fn dispatch(
    request: (&str, Value, Value),
    workspace: &QueryEngine,
    factory: &AppServerEngineFactory,
    outbound: &mpsc::Sender<Value>,
    state: &mut ConnectionState,
    runtimes: &mut GroupRuntimeManager,
) -> Result<DispatchControl> {
    let (method, id, params) = request;
    let Some(native) = state.integration_context.as_ref().filter(|native| {
        state.group_chat_setup_v1
            && native.scope().organization_id.is_none()
            && state.request_origin == request_origin::RequestOrigin::ClientFrame
            && !state.input_ended.is_cancelled()
    }) else {
        let reason = state
            .group_setup_denial
            .unwrap_or("GROUP_CHAT_AUTHORITY_UNAVAILABLE");
        send(outbound, disabled(id, reason)).await?;
        return Ok(DispatchControl::Continue);
    };
    let context = RequestContext {
        workspace,
        factory,
        outbound,
        runtimes,
    };
    let features = RoomFeatures {
        list: state.group_chat_list_v1,
        call_process: state.group_chat_call_process_v1,
        abandon_step: state.group_chat_abandon_step_v1,
        consult: state.group_chat_consult_v1,
        follow_up: state.group_chat_follow_up_v1,
        arbitration: state.group_chat_arbitration_v1,
        decision_policy_v2: state.group_chat_decision_policy_v2,
        plan_task: state.group_chat_plan_task_v1,
        source: state.group_chat_source_v1,
        workspace: state.group_chat_workspace_v1,
        author_control: state.group_chat_author_control_v1,
        charter_update: state.group_chat_charter_update_v1,
        member_join: state.group_chat_member_join_v1,
        close: state.group_chat_close_v1,
        delete: state.group_chat_delete_v1,
    };
    if supports_private_method(method) {
        return state
            .group_chat_gateway
            .dispatch(
                (method, id, params),
                native,
                &state.input_ended,
                context,
                features,
            )
            .await;
    }
    if state.group_chat_gateway.enabled()
        && (method == method::GROUP_CHAT_LIST || execution::supports_runtime_method(method))
    {
        send(outbound, disabled(id, "GROUP_CHAT_GATEWAY_PEER_REQUIRED")).await?;
        return Ok(DispatchControl::Continue);
    }
    let runtime = state.group_chat_runtime_v1 && !state.group_chat_gateway.enabled();
    let caller = Caller {
        native,
        client: GroupRuntimeClient {
            owner: state.source_management_owner.clone(),
            lifetime: state.input_ended.clone(),
        },
        runtime,
        features: RoomFeatures {
            list: features.list && !state.group_chat_gateway.enabled(),
            ..features
        },
        audience: (runtime && state.group_chat_events_v1).then_some(events::Audience::Direct),
    };
    dispatch_public(
        method,
        id,
        params,
        context,
        caller,
        &mut state.group_chat_observations,
    )
    .await
}

async fn dispatch_public(
    method: &str,
    id: Value,
    params: Value,
    context: RequestContext<'_>,
    caller: Caller<'_>,
    observations: &mut GroupObservations,
) -> Result<DispatchControl> {
    if method == method::GROUP_CHAT_DELETE {
        return deletion::dispatch_delete(id, params, context, caller).await;
    }
    if execution::supports_runtime_method(method) {
        return execution::dispatch_runtime(method, id, params, context, caller).await;
    }
    let RequestContext {
        workspace,
        factory,
        outbound,
        runtimes,
    } = context;
    let Caller {
        native,
        client,
        runtime: can_attach,
        features,
        audience,
        ..
    } = caller;
    let missing = match method {
        method::GROUP_CHAT_LIST if !features.list => Some("GROUP_CHAT_LIST_NOT_NEGOTIATED"),
        method::GROUP_CHAT_CALL_PROCESS if !features.call_process => {
            Some("GROUP_CHAT_CALL_PROCESS_NOT_NEGOTIATED")
        }
        method::GROUP_CHAT_CREATE
            if params.get("decisionPolicyV2") == Some(&Value::Bool(true))
                && !features.decision_policy_v2 =>
        {
            Some("GROUP_CHAT_DECISION_POLICY_NOT_NEGOTIATED")
        }
        method::GROUP_CHAT_CREATE if params.get("sourceThreadId").is_some() && !features.source => {
            Some("GROUP_CHAT_SOURCE_NOT_NEGOTIATED")
        }
        _ => None,
    };
    if let Some(reason) = missing {
        send(outbound, disabled(id, reason)).await?;
        return Ok(DispatchControl::Continue);
    }
    let request = match method {
        method::GROUP_CHAT_VALIDATE => serde_json::from_value(params).map(SetupRequest::Validate),
        method::GROUP_CHAT_CREATE => serde_json::from_value(params)
            .map(|params| SetupRequest::Create(params, features.decision_policy_v2)),
        method::GROUP_CHAT_READ => serde_json::from_value(params).map(SetupRequest::Read),
        method::GROUP_CHAT_CALL_PROCESS => {
            serde_json::from_value(params).map(SetupRequest::Process)
        }
        method::GROUP_CHAT_LIST => serde_json::from_value(params)
            .map(|params| SetupRequest::List(params, features.workspace)),
        _ => unreachable!("group setup dispatch"),
    };
    let request = match request {
        Ok(request) => request,
        Err(_) => {
            let message = if matches!(
                method,
                method::GROUP_CHAT_READ | method::GROUP_CHAT_LIST | method::GROUP_CHAT_CALL_PROCESS
            ) {
                "GROUP_CHAT_INVALID_CURSOR"
            } else {
                "GROUP_CHAT_INVALID_DRAFT"
            };
            send(outbound, error_response(id, -32602, message)).await?;
            return Ok(DispatchControl::Continue);
        }
    };
    let Ok(permit) = SETUP_WORKERS.try_acquire() else {
        send(
            outbound,
            error_response(id, -32000, "GROUP_CHAT_CREATION_BUSY"),
        )
        .await?;
        return Ok(DispatchControl::Continue);
    };
    let owned = match native.recapture_for_owned_service() {
        Ok(owned) => owned,
        Err(_) => {
            send(
                outbound,
                error_response(id, -32000, "GROUP_CHAT_AUTHORITY_UNAVAILABLE"),
            )
            .await?;
            return Ok(DispatchControl::Continue);
        }
    };
    let history_root = workspace
        .state
        .history_path()
        .and_then(|path| path.parent().map(Path::to_path_buf));
    let workspace = workspace.clone();
    let factory = factory.clone();
    let cancelled = client.lifetime.clone();
    let runtime = tokio::runtime::Handle::current();
    let caches = observations.caches.clone();
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        run_setup(
            request, &owned, &workspace, &factory, &cancelled, &runtime, &caches,
        )
    })
    .await;
    let mut subscription = None;
    let reply = if native.verify().is_err() || client.lifetime.is_cancelled() {
        error_response(id, -32000, "GROUP_CHAT_AUTHORITY_UNAVAILABLE")
    } else {
        match result {
            Ok(Ok(result)) => {
                if method == method::GROUP_CHAT_READ
                    && can_attach
                    && let Some(room) = result["room"]["roomId"].as_str()
                {
                    let started = std::time::Instant::now();
                    let (sequence, retained) = observations
                        .events
                        .reuse_or_attach(
                            room,
                            runtimes.current_reader(room, native),
                            runtimes.attach_reader(room, client.clone(), native),
                        )
                        .await;
                    if std::env::var_os("KCODER_E2E_AUTH_OBSERVE").as_deref()
                        == Some(OsStr::new("1"))
                    {
                        eprintln!(
                            "{}",
                            serde_json::json!({
                                "event": "native_group_reader_attachment_observed", "retained": retained,
                                "elapsedMs": started.elapsed().as_millis(),
                            })
                        );
                    }
                    if let Some(audience) = audience
                        && let Some(after) = result["observedThrough"].as_u64()
                    {
                        subscription = Some((GroupRoomId::new(room), after, sequence, audience));
                    }
                }
                if native.verify().is_err() || client.lifetime.is_cancelled() {
                    subscription = None;
                    error_response(id, -32000, "GROUP_CHAT_AUTHORITY_UNAVAILABLE")
                } else {
                    success_response(id, result)
                }
            }
            Ok(Err(error)) => setup_error_response(id, &error),
            Err(_) => error_response(id, -32000, "GROUP_CHAT_SETUP_UNAVAILABLE"),
        }
    };
    send(outbound, reply).await?;
    if let Some((room, after, sequence, audience)) = subscription
        && let Some(root) = history_root
    {
        observations
            .events
            .update(
                events::EventSubscription {
                    room,
                    after,
                    sequence,
                    root,
                    audience,
                },
                native,
                outbound,
                &client.lifetime,
            )
            .await;
    }
    Ok(DispatchControl::Continue)
}

/// Whether `cwd` names the workspace the Native context admitted. The context holds
/// `std::fs::canonicalize` output, which on Windows is a verbatim `\\?\` path, while engines
/// keep a drive-letter spelling; Windows therefore resolves both sides the same way before
/// comparing, as the other workspace checks of this server do. Linux compares the canonical
/// paths directly, unchanged.
pub(super) fn is_admitted_workspace(native: &NativeIntegrationContext, cwd: &Path) -> Result<bool> {
    let admitted = native.workspace_path()?;
    if admitted == cwd {
        return Ok(true);
    }
    #[cfg(windows)]
    {
        if let (Ok(admitted), Ok(cwd)) = (dunce::canonicalize(admitted), dunce::canonicalize(cwd)) {
            return Ok(admitted == cwd);
        }
    }
    Ok(false)
}

fn run_setup(
    request: SetupRequest,
    native: &NativeIntegrationContext,
    workspace: &QueryEngine,
    factory: &AppServerEngineFactory,
    cancelled: &tokio_util::sync::CancellationToken,
    runtime: &tokio::runtime::Handle,
    caches: &ObservationCaches,
) -> Result<Value> {
    let observed = (std::env::var_os("KCODER_E2E_AUTH_OBSERVE").as_deref()
        == Some(std::ffi::OsStr::new("1")))
    .then(std::time::Instant::now);
    let operation = match &request {
        SetupRequest::Read(_) => "read",
        SetupRequest::Process(_) => "call-process",
        SetupRequest::List(_, _) => "list",
        SetupRequest::Validate(_) => "validate",
        SetupRequest::Create(_, _) => "create",
    };
    let observe = |stage: &str| {
        if let Some(started) = observed {
            eprintln!(
                "{}",
                serde_json::json!({"event":"native_group_setup_observed",
                    "operation":operation, "stage":stage,
                    "elapsedMs":started.elapsed().as_millis()})
            );
        }
    };
    observe("started");
    let cwd = native.workspace_path()?;
    ensure!(
        is_admitted_workspace(native, &workspace.cwd)? && !cancelled.is_cancelled(),
        "GROUP_CHAT_AUTHORITY_UNAVAILABLE"
    );
    observe("authority_verified");
    let settings = factory.current_settings()?;
    observe("settings_loaded");
    ensure!(
        settings.group_chat.enabled && settings.history_enabled,
        "GROUP_CHAT_DISABLED"
    );
    let history = workspace.state.history_path().context("history disabled")?;
    let history = history.parent().context("history root missing")?;
    let validate = |draft: &GroupChatDraft| -> Result<GroupDraftValidation> {
        native.verify()?;
        ensure!(
            !draft.web_enabled || kcoder_engine::group_chat::web::group_web_available(&settings),
            "GROUP_CHAT_MEMBER_CAPABILITY_UNAVAILABLE"
        );
        let read = group_draft_workspace(workspace, history, &settings.sandbox.denied_paths)?;
        let live_permissions = kcoder_permissions::PermissionEngine::from_settings(&settings);
        validate_group_draft_with_catalog(
            draft,
            settings.group_chat,
            &read,
            &mut ReadControl::new().with_cancellation(cancelled),
            |raw, path| group_draft_attachment_allowed(workspace, &live_permissions, raw, path),
            || {
                let models = factory.current_model_profiles()?;
                observe("catalog_loaded");
                Ok(models)
            },
            |member| integrations::agent_tasks::group_chat_expert(native, workspace, member),
        )
    };
    match request {
        SetupRequest::Read(params) => {
            bind_history_owner(history, native, false)?;
            read_room(workspace, &caches.reader, params)
        }
        SetupRequest::Process(params) => {
            bind_history_owner(history, native, false)?;
            read_process(workspace, &caches.reader, params)
        }
        SetupRequest::List(params, with_workspace) => {
            let mut page = caches.list.page(history, native, params, cancelled)?;
            observe("list_loaded");
            if with_workspace {
                page["workspacePath"] =
                    Value::String(dunce::simplified(cwd).to_string_lossy().into_owned());
            }
            Ok(page)
        }
        SetupRequest::Validate(draft) => Ok(serde_json::to_value(validate(&draft)?.diagnostics)?),
        SetupRequest::Create(params, decision_policy_v2) => {
            ensure!(
                !params.decision_policy_v2 || decision_policy_v2,
                "GROUP_CHAT_DISABLED"
            );
            // The same request names the same draft and source; older requests keep their digest.
            let mut hasher = Sha256::new();
            hasher.update(serde_json::to_vec(&params.draft)?);
            if let Some(thread) = &params.source_thread_id {
                hasher.update(b"\0source\0");
                hasher.update(thread.as_bytes());
            }
            if params.decision_policy_v2 {
                hasher.update(b"\0decision-policy\0");
                hasher.update(2_u32.to_be_bytes());
            }
            let digest = format!("{:x}", hasher.finalize());
            // Match ordinary history creation. The journal verifies the
            // owner and makes only its own child private.
            std::fs::create_dir_all(history)?;
            bind_history_owner(history, native, true)?;
            let journal = GroupCreationJournal::open(history, cwd)?;
            let created = journal.create(
                &params.client_request_id,
                &digest,
                turn_file_capture::file_capture_now_ms(),
                |room_id| {
                    let result = validate(&params.draft)?;
                    observe("draft_checked");
                    let draft = result.validated.ok_or(DraftRejected(result.diagnostics))?;
                    let baseline = runtime.block_on(capture_baseline(cwd, cancelled))?;
                    observe("baseline_captured");
                    native.verify()?;
                    bind_history_owner(history, native, false)?;
                    let current = factory.current_settings()?;
                    ensure!(
                        !cancelled.is_cancelled()
                            && current.group_chat == settings.group_chat
                            && current.history_enabled
                            && current.sandbox.denied_paths == settings.sandbox.denied_paths
                            && current.denied_tools == settings.denied_tools
                            && current.permission_rules == settings.permission_rules
                            && current.session_denied_tools == settings.session_denied_tools
                            && current.session_permission_rules
                                == settings.session_permission_rules
                            && (!params.draft.web_enabled || current.web == settings.web),
                        "GROUP_CHAT_SETUP_AUTHORITY_CHANGED"
                    );
                    observe("authority_rechecked");
                    let mut configuration = draft.into_configuration(room_id, baseline);
                    configuration.policy.decision_policy_version =
                        if params.decision_policy_v2 { 2 } else { 1 };
                    configuration.policy.automatic_workflow &= params.decision_policy_v2;
                    if let Some(thread) = &params.source_thread_id {
                        configuration.charter.source =
                            source::capture(workspace, runtime, thread)?.map(Box::new);
                    }
                    Ok(configuration)
                },
            )?;
            observe("room_created");
            bind_history_owner(history, native, false)?;
            observe("history_verified");
            // Setup publishes a configuring room. There are no workers to
            // retain, and any later runtime must acquire the original lease.
            drop(created.new_owner);
            Ok(serde_json::to_value(GroupChatCreateResult {
                room: created.room,
            })?)
        }
    }
}

fn bind_history_owner(
    history: &Path,
    native: &NativeIntegrationContext,
    create: bool,
) -> Result<()> {
    native.verify()?;
    let history = dunce::canonicalize(history).context("GROUP_CHAT_ROOM_UNAVAILABLE")?;
    let directory = PrivateDirectory::open_existing(&history)?;
    directory.verify_trusted_config_directory()?;
    let leaf = OsStr::new(OWNER_LEAF);
    let expected = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&(
            "group-chat-history-owner-v1",
            IntegrationOwner::from(native.scope()),
        ))?)
    );
    let file = match directory.open_single_link_regular_file(leaf) {
        Ok(file) => file,
        Err(error) if create && has_io_kind(&error, std::io::ErrorKind::NotFound) => {
            let namespace = history.join(".group-creations");
            // A setup namespace may be in flight for another requester. Its
            // durable account binding always precedes publication.
            if let Err(error) = std::fs::symlink_metadata(namespace) {
                ensure!(
                    error.kind() == std::io::ErrorKind::NotFound,
                    "GROUP_CHAT_AUTHORITY_UNAVAILABLE"
                );
                if let Err(error) = directory.atomic_publish_from_reader(
                    leaf,
                    &mut expected.as_bytes(),
                    false,
                    || {
                        native.verify()?;
                        Ok(())
                    },
                ) {
                    ensure!(
                        has_io_kind(&error, std::io::ErrorKind::AlreadyExists),
                        "GROUP_CHAT_AUTHORITY_UNAVAILABLE"
                    );
                }
            }
            directory
                .open_single_link_regular_file(leaf)
                .context("GROUP_CHAT_AUTHORITY_UNAVAILABLE")?
        }
        Err(error) if has_io_kind(&error, std::io::ErrorKind::NotFound) => {
            anyhow::bail!("GROUP_CHAT_ROOM_UNAVAILABLE")
        }
        Err(error) => return Err(error).context("GROUP_CHAT_AUTHORITY_UNAVAILABLE"),
    };
    let mut stored = Vec::new();
    file.take(65).read_to_end(&mut stored)?;
    ensure!(
        stored == expected.as_bytes(),
        "GROUP_CHAT_AUTHORITY_UNAVAILABLE"
    );
    native.verify()
}

fn has_io_kind(error: &anyhow::Error, kind: std::io::ErrorKind) -> bool {
    error.chain().any(|cause| {
        cause
            .downcast_ref::<std::io::Error>()
            .is_some_and(|error| error.kind() == kind)
    })
}

fn with_room_reader<T>(
    workspace: &QueryEngine,
    reads: &ReadCache,
    room_id: &GroupRoomId,
    read: impl FnOnce(&mut GroupProjectionReader) -> Result<T>,
) -> Result<T> {
    let history = thread_history_path(workspace, room_id.as_str())
        .map_err(|_| anyhow::anyhow!("GROUP_CHAT_ROOM_UNAVAILABLE"))?;
    ensure!(
        kcoder_state::history_persisted_session_mode(&history)?
            == kcoder_state::SessionMode::GroupChat,
        "GROUP_CHAT_ROOM_UNAVAILABLE"
    );
    let parent = history.parent().context("group history root missing")?;
    let mut cached = reads
        .0
        .lock()
        .map_err(|_| anyhow::anyhow!("group read cache unavailable"))?;
    if cached
        .as_ref()
        .is_none_or(|entry| entry.id != *room_id || entry.history != history)
    {
        let directory = kcoder_state::session_dir_path(parent, room_id.as_str());
        let reader = GroupProjectionReader::open(&directory, room_id.clone())?;
        *cached = Some(ReadEntry {
            id: room_id.clone(),
            history,
            reader,
        });
    }
    read(&mut cached.as_mut().expect("reader selected").reader)
}

fn read_process(
    workspace: &QueryEngine,
    reads: &ReadCache,
    params: GroupChatCallProcessParams,
) -> Result<Value> {
    ensure!(
        params.call_id.is_valid() && params.after_offset <= 2 * 1024 * 1024,
        "GROUP_CHAT_INVALID_CURSOR"
    );
    let process = with_room_reader(workspace, reads, &params.room_id, |reader| {
        reader.refresh()?;
        reader.read_call_process(&params.call_id, params.after_offset)
    })?;
    ensure!(
        process.is_some() || params.after_offset == 0,
        "GROUP_CHAT_STALE"
    );
    let available = process.is_some();
    let (entries, next_offset, has_more) = process
        .map(|page| (page.entries, page.next_offset, page.has_more))
        .unwrap_or_default();
    Ok(serde_json::to_value(GroupChatCallProcessResult {
        room_id: params.room_id,
        call_id: params.call_id,
        available,
        entries,
        next_offset,
        has_more,
    })?)
}

fn read_room(
    workspace: &QueryEngine,
    reads: &ReadCache,
    params: GroupChatReadParams,
) -> Result<Value> {
    with_room_reader(workspace, reads, &params.room_id, |reader| {
        read_room_page(reader, &params)
    })
}

fn read_room_page(
    reader: &mut GroupProjectionReader,
    params: &GroupChatReadParams,
) -> Result<Value> {
    let limit = params.limit.unwrap_or(GROUP_CHAT_READ_MAX_EVENTS);
    ensure!(
        (1..=GROUP_CHAT_READ_MAX_EVENTS).contains(&limit),
        "GROUP_CHAT_INVALID_CURSOR"
    );
    let refresh = reader.refresh()?;
    let projection = reader.projection();
    let observed_through = match projection.completeness() {
        GroupProjectionCompleteness::Complete => projection.observed_through(),
        GroupProjectionCompleteness::Incomplete(freeze) => freeze.first_sequence,
    };
    ensure!(
        params.after_sequence <= observed_through,
        "GROUP_CHAT_STALE"
    );
    let mut page = GroupChatReadResult {
        pending_question: projection
            .pending_user_question()
            .map(|message| message.accepted.content.content.clone()),
        room: projection
            .room()
            .context("GROUP_CHAT_ROOM_UNAVAILABLE")?
            .clone(),
        events: Vec::new(),
        observed_through,
        next_after_sequence: params.after_sequence,
        read_only: projection.is_read_only()
            || refresh.log.pending.is_some()
            || refresh.log.unconfirmed_suffix.is_some()
            || refresh.log.incomplete_tail.is_some(),
    };
    // Reserve space for the RPC envelope and cursor digits.
    let mut bytes = serde_json::to_vec(&page)?.len() + 512;
    ensure!(bytes < READ_BYTES, "GROUP_CHAT_RESPONSE_TOO_LARGE");
    let remaining = usize::try_from(observed_through - params.after_sequence).unwrap_or(usize::MAX);
    for event in reader.read_confirmed_events(params.after_sequence, limit.min(remaining))? {
        let size = serde_json::to_vec(&event)?.len() + 1;
        if bytes + size > READ_BYTES {
            ensure!(!page.events.is_empty(), "GROUP_CHAT_RESPONSE_TOO_LARGE");
            break;
        }
        bytes += size;
        page.next_after_sequence = event.sequence();
        page.events.push(event);
    }
    Ok(serde_json::to_value(page)?)
}

fn setup_error_response(id: Value, error: &anyhow::Error) -> Value {
    let creation = error.downcast_ref::<GroupCreationError>();
    let detail = match creation {
        Some(GroupCreationError::Storage(detail)) => detail,
        _ => error,
    };
    if let Some(DraftRejected(diagnostics)) = detail.downcast_ref::<DraftRejected>() {
        let mut response = error_response(id, -32602, "GROUP_CHAT_INVALID_DRAFT");
        response["error"]["data"] = json!(diagnostics);
        return response;
    }
    if matches!(creation, Some(GroupCreationError::InvalidRequest)) {
        return error_response(id, -32602, "GROUP_CHAT_INVALID_REQUEST_ID");
    }
    if detail.to_string() == "GROUP_CHAT_INVALID_CURSOR" {
        return error_response(id, -32602, "GROUP_CHAT_INVALID_CURSOR");
    }
    let (message, room) = match creation {
        Some(GroupCreationError::Conflict) => ("GROUP_CHAT_CREATION_REQUEST_CONFLICT", None),
        Some(GroupCreationError::Busy) => ("GROUP_CHAT_CREATION_BUSY", None),
        Some(GroupCreationError::Unconfirmed { room_id }) => {
            ("GROUP_CHAT_CREATION_UNCONFIRMED", Some(room_id))
        }
        Some(GroupCreationError::SourceUnavailable { room_id }) => {
            ("GROUP_CHAT_CREATION_SOURCE_UNAVAILABLE", Some(room_id))
        }
        _ => match detail.to_string().as_str() {
            "GROUP_CHAT_DISABLED" => ("GROUP_CHAT_DISABLED", None),
            "GROUP_CHAT_AUTHORITY_UNAVAILABLE" => ("GROUP_CHAT_AUTHORITY_UNAVAILABLE", None),
            "GROUP_CHAT_SETUP_AUTHORITY_CHANGED" => ("GROUP_CHAT_SETUP_AUTHORITY_CHANGED", None),
            "GROUP_CHAT_GIT_UNAVAILABLE" => ("GROUP_CHAT_GIT_UNAVAILABLE", None),
            "GROUP_CHAT_MEMBER_CAPABILITY_UNAVAILABLE" => {
                ("GROUP_CHAT_MEMBER_CAPABILITY_UNAVAILABLE", None)
            }
            "GROUP_CHAT_ROOM_UNAVAILABLE" => ("GROUP_CHAT_ROOM_UNAVAILABLE", None),
            "GROUP_CHAT_RESPONSE_TOO_LARGE" => ("GROUP_CHAT_RESPONSE_TOO_LARGE", None),
            "GROUP_CHAT_STALE" => ("GROUP_CHAT_STALE", None),
            "GROUP_CHAT_INVALID_CURSOR" => ("GROUP_CHAT_INVALID_CURSOR", None),
            _ => {
                log_setup_unavailable(detail);
                ("GROUP_CHAT_SETUP_UNAVAILABLE", None)
            }
        },
    };
    let mut response = error_response(id, -32000, message);
    if let Some(room) = room {
        response["error"]["data"] = json!({"roomId": room});
    }
    response
}

/// Record which typed failure became `GROUP_CHAT_SETUP_UNAVAILABLE`. Only the group
/// member and workspace-read variants are named: they never carry paths or contents, while
/// other errors may, so those are reported by kind alone.
fn log_setup_unavailable(error: &anyhow::Error) {
    use kcoder_engine::group_chat::member_call::GroupMemberError;
    let reason = error.chain().find_map(|cause| {
        cause
            .downcast_ref::<GroupMemberError>()
            .map(|member| match member {
                GroupMemberError::Workspace(read) => format!("Workspace({read:?})"),
                GroupMemberError::Binding(_) => "Binding".to_owned(),
                other => format!("{other:?}"),
            })
            .or_else(|| {
                cause
                    .downcast_ref::<kcoder_tools::group_chat::workspace_read::WorkspaceReadError>()
                    .map(|read| format!("Workspace({read:?})"))
            })
    });
    tracing::warn!(
        code = "GROUP_CHAT_SETUP_UNAVAILABLE",
        reason = reason.as_deref().unwrap_or("other"),
        "Group chat setup could not complete"
    );
}

async fn capture_baseline(
    cwd: &Path,
    cancelled: &tokio_util::sync::CancellationToken,
) -> Result<WorkspaceBaseline> {
    // Git receives the drive-letter spelling; a verbatim Windows path is not a portable cwd.
    let cwd = dunce::simplified(cwd);
    let deadline = tokio::time::Instant::now() + GIT_DEADLINE;
    let observe = async |args: &[&str]| {
        tokio::select! {
            biased;
            _ = cancelled.cancelled() => anyhow::bail!("group baseline cancelled"),
            output = git::run_git_observation_command(
                cwd, args, GIT_OUTPUT_LIMIT, deadline.saturating_duration_since(tokio::time::Instant::now())
            ) => output,
        }
    };
    let repository = match observe(&["rev-parse", "--is-inside-work-tree"]).await {
        Ok(repository) => repository,
        Err(error) if error.is::<git::GitObservationExecutableUnavailable>() => {
            // The spawn error can also mean the working directory disappeared.
            // Confirm it still exists and reject repositories we cannot observe.
            tokio::select! {
                biased;
                _ = cancelled.cancelled() => anyhow::bail!("group baseline cancelled"),
                result = tokio::time::timeout_at(deadline, ensure_non_git_workspace(cwd)) => {
                    result.context("group Git baseline timed out")??;
                }
            }
            return Ok(WorkspaceBaseline::NoRepository {});
        }
        Err(error) => return Err(error),
    };
    if !repository.success
        && repository.exit_code == 128
        && repository.stderr.contains("not a git repository")
    {
        return Ok(WorkspaceBaseline::NoRepository {});
    }
    ensure!(
        repository.success
            && repository
                .stdout
                .as_str()
                .is_some_and(|stdout| stdout.trim() == "true"),
        "group Git workspace unavailable"
    );
    let branch_args = ["branch", "--show-current"];
    let revision_args = ["rev-parse", "--verify", "--quiet", "HEAD"];
    let status_args = [
        "status",
        "--porcelain=v1",
        "-z",
        "--no-renames",
        "--untracked-files=all",
        "--",
        ".",
    ];
    // These independent observations disable optional writes, hooks and filters.
    // Keep the same shared deadline and await all owned processes before returning.
    #[cfg(windows)]
    let (branch, revision, status) = {
        let (branch, revision, status) = tokio::join!(
            observe(&branch_args),
            observe(&revision_args),
            observe(&status_args)
        );
        (branch?, revision?, status?)
    };
    #[cfg(not(windows))]
    let (branch, revision, status) = (
        observe(&branch_args).await?,
        observe(&revision_args).await?,
        observe(&status_args).await?,
    );
    ensure!(
        branch.success
            && status.success
            && (revision.success || revision.exit_code == 1 && revision.stderr.is_empty()),
        "group Git baseline unavailable"
    );
    let head = git_optional_label(&revision)?;
    let branch = git_optional_label(&branch)?;
    let paths = status.stdout.as_str().context("invalid Git status")?;
    let dirty_file_count = paths.split_terminator('\0').count() as u64;
    let dirty_diff_sha256 = if dirty_file_count == 0 {
        None
    } else {
        let mut hash = Sha256::new();
        hash.update(paths.as_bytes());
        hash.update([0]);
        let args = if head.is_some() {
            &["diff", "--binary", "HEAD", "--", "."][..]
        } else {
            &["diff", "--binary", "--", "."][..]
        };
        let diff = observe(args).await?;
        ensure!(diff.success, "group Git diff unavailable");
        hash.update(diff.stdout.as_str().context("invalid Git diff")?.as_bytes());
        if head.is_none() {
            let index = observe(&["diff", "--binary", "--cached", "--", "."]).await?;
            ensure!(index.success, "group Git index unavailable");
            hash.update([0]);
            hash.update(
                index
                    .stdout
                    .as_str()
                    .context("invalid Git index")?
                    .as_bytes(),
            );
        }
        Some(format!("{:x}", hash.finalize()))
    };
    Ok(WorkspaceBaseline::Git {
        head,
        branch,
        dirty_file_count,
        dirty_diff_sha256,
    })
}

fn git_optional_label(output: &kcoder_app_protocol::DeviceExecuteResult) -> Result<Option<String>> {
    let value = output.stdout.as_str().context("invalid Git label")?.trim();
    Ok((!value.is_empty()).then(|| value.to_owned()))
}

async fn ensure_non_git_workspace(cwd: &Path) -> Result<()> {
    async fn exists(path: PathBuf) -> Result<bool> {
        match tokio::fs::symlink_metadata(path).await {
            Ok(_) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error).context("cannot inspect group Git workspace metadata"),
        }
    }

    ensure!(
        tokio::fs::metadata(cwd).await?.is_dir(),
        "group workspace is unavailable"
    );
    for directory in cwd.ancestors() {
        // A .git directory, gitfile or symlink can identify an enclosing worktree.
        // Bare repositories and linked worktree metadata may have no .git entry.
        ensure!(
            !exists(directory.join(".git")).await?
                && !(exists(directory.join("HEAD")).await?
                    && (exists(directory.join("objects")).await?
                        || exists(directory.join("commondir")).await?)),
            "GROUP_CHAT_GIT_UNAVAILABLE"
        );
    }
    Ok(())
}
