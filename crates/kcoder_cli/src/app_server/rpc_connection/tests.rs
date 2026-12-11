//! Offline dispatcher tests; these do not claim real Native or platform admission.
use super::*;
use kcoder_config::{PermissionMode, Settings};
use kcoder_engine::WorkspaceRuntimeServices;
use kcoder_memory::{MemoryManager, MemoryStore};
use kcoder_permissions::PermissionEngine;
use kcoder_skills::SkillRegistry;
use kcoder_tools::{DenyAllUserQuestioner, ToolRegistry};
use std::sync::Weak;
#[cfg(any(
    all(target_os = "linux", target_arch = "x86_64"),
    all(windows, target_arch = "x86_64")
))]
#[path = "tests/group_blank_room.rs"]
mod group_blank_room;
#[cfg(any(
    all(target_os = "linux", target_arch = "x86_64"),
    all(windows, target_arch = "x86_64")
))]
#[path = "tests/group_decisions.rs"]
mod group_decisions;

struct ForbiddenModel;
impl kcoder_api::Provider for ForbiddenModel {
    fn name(&self) -> &'static str {
        "forbidden-rpc-control-model"
    }
    fn stream_messages(
        &self,
        _: kcoder_types::MessagesRequest,
    ) -> std::result::Result<kcoder_api::ProviderStream, kcoder_api::ApiErrorKind> {
        panic!("Task management must not invoke a model")
    }
}
struct TestSource(Weak<()>);
impl RpcSource for TestSource {
    fn verify(&self, state: &ConnectionState) -> Result<()> {
        ensure!(
            state.initialized
                && !state.input_ended.is_cancelled()
                && self
                    .0
                    .ptr_eq(&Arc::downgrade(&state.source_management_owner))
                && self.0.upgrade().is_some(),
            "TEST_CLIENT_OWNER_ENDED"
        );
        Ok(())
    }
}
struct Client {
    context: Option<Box<RpcClient>>,
    frames: mpsc::Receiver<Value>,
}
struct Fixture {
    _root: tempfile::TempDir,
    workspace: QueryEngine,
    factory: AppServerEngineFactory,
    manager: ThreadManager,
    owners: NativeUiTaskOwners,
    #[cfg(target_os = "linux")]
    interruptions: turn_interrupt::NativeInterruptJobs,
    hub: rpc_hub::RpcHub,
    receipts: Arc<StdMutex<InteractionReceipts>>,
    interactions: Arc<AtomicU64>,
    sequence: Arc<AtomicU64>,
    server: String,
    serial: u64,
}

const WIKI_RPC_ISOLATION_ROOT_ENV: &str = "KCODER_TEST_RPC_WIKI_ISOLATION_ROOT";

struct OwnedWikiTestChild(std::process::Child);

impl Drop for OwnedWikiTestChild {
    fn drop(&mut self) {
        if self.0.try_wait().ok().flatten().is_none() {
            let _ = self.0.kill();
        }
        let _ = self.0.wait();
    }
}

/// Keep the four Wiki regressions independent of the caller's plugin/settings profile.
/// The child runs the exact same test body with all user config roots under one owned temp dir.
fn run_wiki_regression_in_isolated_child(test_name: &str) -> Result<bool> {
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    if let Some(root) = std::env::var_os(WIKI_RPC_ISOLATION_ROOT_ENV) {
        let root = std::path::PathBuf::from(root);
        for name in [
            "HOME",
            "XDG_CONFIG_HOME",
            "KCODER_CONFIG_DIR",
            "KCODER_HOME",
        ] {
            let path = std::env::var_os(name)
                .ok_or_else(|| anyhow::anyhow!("isolated Wiki test child has no {name}"))?;
            ensure!(
                std::path::Path::new(&path).starts_with(&root),
                "isolated Wiki test child {name} escaped its owned root"
            );
        }
        return Ok(true);
    }

    let isolation = tempfile::Builder::new()
        .prefix("kcoder-wiki-rpc-isolation-")
        .tempdir()?;
    let root = isolation.path();
    let home = root.join("home");
    let xdg_config = root.join("xdg-config");
    let config_dir = root.join("config");
    let kcoder_home = root.join("kcoder-home");
    let environment_directories = [&home, &xdg_config, &config_dir, &kcoder_home];
    for directory in environment_directories {
        std::fs::create_dir_all(directory)?;
    }
    std::fs::write(
        config_dir.join("settings.json"),
        br#"{"meta":{"config_version":1}}"#,
    )?;

    let mut child = OwnedWikiTestChild(
        Command::new(std::env::current_exe()?)
            .args(["--exact", test_name, "--nocapture", "--test-threads=1"])
            .env(WIKI_RPC_ISOLATION_ROOT_ENV, root)
            .env("HOME", &home)
            .env("XDG_CONFIG_HOME", &xdg_config)
            .env("KCODER_CONFIG_DIR", &config_dir)
            .env("KCODER_HOME", &kcoder_home)
            .env("RUST_MIN_STACK", "8388608")
            .stdin(Stdio::null())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .spawn()?,
    );
    let deadline = Instant::now() + Duration::from_secs(60);
    let status = loop {
        if let Some(status) = child.0.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.0.kill();
            let _ = child.0.wait();
            anyhow::bail!("isolated Wiki RPC test child timed out: {test_name}");
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    ensure!(
        status.success(),
        "isolated Wiki RPC test child failed: {test_name}: {status}"
    );
    Ok(false)
}

fn hold_join_set_task(
    tasks: &mut tokio::task::JoinSet<()>,
    completed: Option<Arc<std::sync::atomic::AtomicUsize>>,
) -> tokio::sync::oneshot::Sender<()> {
    let (release, waiting) = tokio::sync::oneshot::channel();
    tasks.spawn(async move {
        let _ = waiting.await;
        if let Some(completed) = completed {
            completed.fetch_add(1, Ordering::SeqCst);
        }
    });
    release
}

struct TaskDropFlag(Arc<std::sync::atomic::AtomicBool>);

impl Drop for TaskDropFlag {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

fn hold_unfinished_task(
    tasks: &mut tokio::task::JoinSet<()>,
    dropped: Arc<std::sync::atomic::AtomicBool>,
) {
    let drop_flag = TaskDropFlag(dropped);
    tasks.spawn(async move {
        let _drop_flag = drop_flag;
        std::future::pending::<()>().await;
    });
}

impl Fixture {
    fn new() -> Result<Self> {
        Self::with_group_setup(false)
    }
    fn with_group_setup(group_setup: bool) -> Result<Self> {
        Self::with_provider(group_setup, Arc::new(ForbiddenModel))
    }
    fn with_provider(group_setup: bool, provider: Arc<dyn kcoder_api::Provider>) -> Result<Self> {
        let mut temporary = tempfile::Builder::new();
        temporary.prefix("kcoder-rpc-control-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            temporary.permissions(std::fs::Permissions::from_mode(0o700));
        }
        let root = temporary.tempdir()?;
        let cwd = root.path().join("workspace");
        let profile = root.path().join("profile");
        std::fs::create_dir_all(&cwd)?;
        let root_directory = kcoder_config::PrivateDirectory::open_existing(root.path())?;
        root_directory.verify_private_directory()?;
        let profile_directory =
            root_directory.create_private_child(std::ffi::OsStr::new("profile"))?;
        let mut settings = Settings {
            history_enabled: true,
            permission_mode: PermissionMode::Ask,
            ..Default::default()
        };
        if group_setup {
            settings.group_chat.enabled = true;
            settings.group_chat.quiet_countdown_secs = 1;
            // These tests drive each decision gate through RPC, so they keep the manual gates.
            settings.group_chat.auto_adopt_decisions = false;
            settings.providers.clear();
            let mut profile = kcoder_config::default_active_provider_config();
            profile.default_model = "fixture-model".into();
            profile.models.clear();
            profile.context_window_tokens = 8192;
            profile.output_headroom_tokens = 512;
            profile.max_output_tokens = 512;
            profile.api_format = kcoder_config::ApiFormat::OpenaiChatCompletions;
            profile.authentication = kcoder_config::ProviderAuthentication::None;
            profile.endpoint = "http://127.0.0.1:1/v1".into();
            settings.providers.insert("offline".into(), profile);
            settings.apply_provider(Some("offline"))?;
        }
        let settings_path = profile.join("settings.json");
        profile_directory.atomic_replace(
            std::ffi::OsStr::new("settings.json"),
            &serde_json::to_vec(&settings)?,
        )?;
        let storage = Arc::new(kcoder_config::create_private_temp_dir_in(
            root.path(),
            "rpc-client-assets",
        )?);
        let factory = AppServerEngineFactory::new(
            provider,
            ToolRegistry::new(),
            PermissionEngine::from_settings(&settings),
            settings,
            MemoryManager::global_only(MemoryStore::empty()),
            SkillRegistry::empty(),
            Default::default(),
            cwd.clone(),
            Some(root.path().join("history")),
            true,
            WorkspaceRuntimeServices::new(&cwd, "original-rpc-test")
                .with_private_client_storage(storage),
            Some(settings_path),
            root.path().join("session-ids"),
        );
        let workspace = factory.create_new_thread(Arc::new(DenyAllUserQuestioner))?;
        Ok(Self {
            _root: root,
            workspace,
            factory,
            manager: Default::default(),
            owners: Default::default(),
            #[cfg(target_os = "linux")]
            interruptions: Default::default(),
            hub: Default::default(),
            receipts: Arc::new(StdMutex::new(InteractionReceipts::new(
                "original-rpc-core-epoch".into(),
            ))),
            interactions: Arc::new(AtomicU64::new(1_000_000)),
            sequence: Arc::new(AtomicU64::new(1)),
            server: "original-rpc-core".into(),
            serial: 0,
        })
    }
    fn client(&self) -> Result<Client> {
        self.client_with_capabilities(json!({"residentThreads": true}))
    }
    fn client_with_capabilities(&self, experimental: Value) -> Result<Client> {
        let mut state = ConnectionState::default();
        let initialized = state.initialize(
            json!(0),
            &json!({
                "protocolVersion":kcoder_app_protocol::PROTOCOL_VERSION,
                "clientInfo":{"name":"offline-rpc-control","version":"1"},
                "capabilities":{"experimental":experimental}
            }),
            &self.workspace,
        );
        ensure!(
            initialized.get("error").is_none(),
            "test initialize failed: {initialized}"
        );
        let (wire, frames) = mpsc::channel(128);
        // Production opens only after the kernel peer, host selection and original
        // admission were verified. Here only the common public handler is under test.
        let context = RpcClient::open_resources(
            state,
            &self.workspace,
            &self.factory,
            self.hub.clone(),
            wire,
            self.receipts.clone(),
        )?;
        Ok(Client {
            context: Some(context),
            frames,
        })
    }
    async fn frame(&mut self, client: &mut Client, frame: Value) -> Result<()> {
        ensure!(
            self.submit(client, Some(serde_json::to_string(&frame)?))
                .await?,
            "test client unexpectedly closed"
        );
        Ok(())
    }
    async fn submit(&mut self, client: &mut Client, line: Option<String>) -> Result<bool> {
        let context = client.context.take().context("test client missing")?;
        let source = Arc::new(TestSource(Arc::downgrade(
            &context.state.source_management_owner,
        )));
        let (reply, completed) = tokio::sync::oneshot::channel();
        Box::pin(dispatch(
            RpcRequest {
                client: context,
                line,
                source,
                reply,
            },
            HostContext {
                deferred_admissions: None,
                engine_factory: &self.factory,
                workspace_engine: &self.workspace,
                permission_mode: PermissionMode::Ask,
                thread_manager: &mut self.manager,
                next_interaction_id: &self.interactions,
                server_id: &self.server,
                sequence: &self.sequence,
                owners: &mut self.owners,
                #[cfg(target_os = "linux")]
                interruptions: &mut self.interruptions,
            },
        ))
        .await;
        let (context, result) = completed.await?;
        client.context = Some(context);
        result
    }
    async fn call(&mut self, client: &mut Client, method: &str, params: Value) -> Result<Value> {
        self.serial += 1;
        let id = self.serial;
        self.frame(
            client,
            json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}),
        )
        .await?;
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let frame = client
                    .frames
                    .recv()
                    .await
                    .context("original output closed")?;
                if frame.get("method").is_none() && frame.get("id") == Some(&json!(id)) {
                    return Ok(frame);
                }
            }
        })
        .await?
    }
    async fn close(mut self) {
        self.manager.group_runtime.shutdown().await;
        #[cfg(target_os = "linux")]
        self.interruptions.drain().await;
        for runtime in self.manager.drain() {
            runtime.shutdown().await;
        }
        self.hub.close().await;
    }
}

#[cfg(any(
    all(target_os = "linux", target_arch = "x86_64"),
    all(windows, target_arch = "x86_64")
))]
#[tokio::test]
async fn group_runtime_rpc_starts_pauses_and_resumes_the_original_native_room() -> Result<()> {
    use kcoder_state::integrations::core::budgets::{
        BudgetLimits, BudgetScope, BudgetWindow, NativeBudgetPolicy, NativeBudgetPolicyDefinition,
        NativeBudgetStore,
    };
    use std::sync::atomic::AtomicUsize;
    const INITIAL_MODEL_CALLS: u64 = 3;

    #[derive(Default)]
    struct HoldingGroupModel(AtomicUsize);
    impl kcoder_api::Provider for HoldingGroupModel {
        fn name(&self) -> &'static str {
            "group-runtime-offline"
        }
        fn supports_private_requests(&self) -> bool {
            true
        }
        fn stream_messages(
            &self,
            request: kcoder_types::MessagesRequest,
        ) -> std::result::Result<kcoder_api::ProviderStream, kcoder_api::ApiErrorKind> {
            assert_eq!(request.model, "fixture-model");
            assert!(request.suppress_debug_capture && request.debug_session_id.is_none());
            self.0.fetch_add(1, Ordering::SeqCst);
            if request.tools.is_empty() {
                return Ok(group_decisions::group_opening_fixture_reply(request.model));
            }
            Ok(Box::pin(futures::stream::pending()))
        }
    }
    let provider = Arc::new(HoldingGroupModel::default());
    let mut fixture = Fixture::with_provider(true, provider.clone())?;
    let capabilities = json!({
        "integrationScopeV1":true, "groupChatSetupV1":true, "groupChatRuntimeV1":true,
        "groupChatEventsV1":true, "groupChatBudgetExtensionV1":true
    });
    let mut first = fixture.client_with_capabilities(capabilities.clone())?;
    assert!(first.context.as_ref().unwrap().state.group_chat_runtime_v1);
    // This test extends both limits; the default discussion budget is unlimited.
    let create = fixture.call(&mut first, method::GROUP_CHAT_CREATE, json!({
        "clientRequestId":"runtime-room-1", "draft":{
            "charter":{"topic":"Discuss storage","goal":"Produce a proposal"},
            "members":[
                {"displayName":"Architect","workMode":"kcoder","provider":"offline","model":"fixture-model"},
                {"displayName":"Reviewer","workMode":"kcoder","provider":"offline","model":"fixture-model"}
            ],
            "author":0, "language":"en", "budget":{"totalTokens":200000,"discussionMessages":40}
        }
    })).await?;
    let room = create["result"]["room"]["roomId"]
        .as_str()
        .context("group create failed")?;
    let initial = json!({"roomId":room,"expectedSequence":1});
    let mut legacy = fixture
        .client_with_capabilities(json!({"integrationScopeV1":true,"groupChatSetupV1":true}))?;
    let denied = fixture
        .call(&mut legacy, method::GROUP_CHAT_START, initial.clone())
        .await?;
    assert_eq!(
        denied["error"]["message"], "GROUP_CHAT_DISABLED",
        "{denied}"
    );
    assert_eq!(
        denied["error"]["data"]["reason"],
        "GROUP_CHAT_RUNTIME_NOT_NEGOTIATED"
    );
    for (caps, reason) in [
        (
            json!({"groupChatSetupV1": true}),
            "GROUP_CHAT_SCOPE_NOT_NEGOTIATED",
        ),
        (
            json!({"integrationScopeV1": true}),
            "GROUP_CHAT_SETUP_NOT_NEGOTIATED",
        ),
        (
            json!({"integrationScopeV1": true, "groupChatSetupV1": true}),
            "GROUP_CHAT_LIST_NOT_NEGOTIATED",
        ),
    ] {
        let mut client = fixture.client_with_capabilities(caps)?;
        let denied = fixture
            .call(&mut client, method::GROUP_CHAT_LIST, json!({}))
            .await?;
        assert_eq!(denied["error"]["message"], "GROUP_CHAT_DISABLED");
        assert_eq!(denied["error"]["data"]["reason"], reason);
    }
    let started = fixture
        .call(&mut first, method::GROUP_CHAT_START, initial)
        .await?;
    assert_eq!(started["result"]["room"]["phase"], "proposing", "{started}");
    assert!(!fixture.manager.project_is_idle());
    tokio::time::timeout(Duration::from_secs(5), async {
        while provider.0.load(Ordering::SeqCst) < INITIAL_MODEL_CALLS as usize {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .context("the opening and both member Provider calls must reach the real Native meter")?;

    let mut peer = fixture.client_with_capabilities(capabilities)?;
    let caught_up = fixture
        .call(&mut peer, method::GROUP_CHAT_READ, json!({"roomId":room}))
        .await?;
    let sequence = caught_up["result"]["room"]["lastSequence"]
        .as_u64()
        .context("peer read failed")?;
    let message = json!({"roomId":room,"expectedSequence":sequence,"clientMessageId":"runtime-message-1","content":"Consider recovery"});
    let sent = fixture
        .call(&mut first, method::GROUP_CHAT_SEND, message.clone())
        .await?;
    let sent_sequence = sent["result"]["messageSequence"]
        .as_u64()
        .context("message send failed")?;
    let push = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let frame = peer.frames.recv().await.context("peer output closed")?;
            if frame["method"] == method::GROUP_CHAT_EVENT {
                return Ok::<_, anyhow::Error>(frame);
            }
        }
    })
    .await??;
    assert_eq!(push["params"]["roomId"], room);
    assert_eq!(push["params"]["event"]["sequence"], sent_sequence);
    assert_eq!(push["params"]["event"]["kind"], "UserMessage");
    assert!(
        legacy.frames.try_recv().is_err(),
        "unsubscribed peer received a group event"
    );
    let native = peer
        .context
        .as_ref()
        .unwrap()
        .state
        .integration_context
        .as_ref()
        .unwrap();
    let path = thread_history_path(&fixture.workspace, room)?;
    let group = kcoder_state::session_dir_path(path.parent().unwrap(), room).join("group");
    let parent = kcoder_config::PrivateDirectory::open_existing(&group)?;
    let ledger = NativeBudgetStore::open_in(
        &parent,
        std::ffi::OsStr::new("native-budget"),
        native.scope(),
    )?
    .context("missing original Native budget ledger")?;
    let workspace_id = native.scope().workspace_id.as_ref().unwrap().clone();
    let policy = |tokens| {
        NativeBudgetPolicy::from_native_config(NativeBudgetPolicyDefinition {
            id: "group-room-tokens".into(),
            version: tokens,
            revision: format!("room-tokens-{tokens}"),
            scope: BudgetScope::Workspace(workspace_id.clone()),
            window: BudgetWindow {
                id: "room-lifetime".into(),
                starts_at_ms: 0,
                ends_at_ms: u64::MAX,
            },
            limits: BudgetLimits {
                tokens: Some(tokens),
                ..Default::default()
            },
            currency: None,
        })
    };
    let reserved = ledger
        .observe_policy(&policy(200000)?)?
        .context("missing active Native reservations")?;
    assert_eq!(reserved.charged.model_calls, INITIAL_MODEL_CALLS);
    let active_extension = fixture.call(&mut peer, method::GROUP_CHAT_BUDGET_EXTEND,
        json!({"roomId":room,"expectedSequence":sent_sequence,"discussionMessages":3,"totalTokens":25000})).await?;
    assert_eq!(
        active_extension["result"]["room"]["budget"]["totalTokens"], 225000,
        "{active_extension}"
    );
    let active_sequence = active_extension["result"]["room"]["lastSequence"]
        .as_u64()
        .context("active extension did not commit")?;
    let after_active = ledger
        .observe_policy(&policy(225000)?)?
        .context("original active budget disappeared")?;
    assert_eq!(after_active.charged, reserved.charged);
    first.context.as_mut().unwrap().close().await;
    let repeat = fixture
        .call(&mut peer, method::GROUP_CHAT_SEND, message)
        .await?;
    assert_eq!(repeat["result"]["messageSequence"], sent_sequence);

    let paused = fixture
        .call(
            &mut peer,
            method::GROUP_CHAT_PAUSE,
            json!({"roomId":room,"expectedSequence":active_sequence}),
        )
        .await?;
    assert_eq!(paused["result"]["room"]["paused"], "user", "{paused}");
    tokio::time::timeout(Duration::from_secs(5), async {
        while fixture.manager.group_runtime.is_active() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .context("room must drain and release the workspace lease")?;

    let observed = ledger
        .observe_policy(&policy(225000)?)?
        .context("missing Native room charge")?;
    assert_eq!(observed.charged.model_calls, INITIAL_MODEL_CALLS);
    assert!(observed.charged.tokens > 0);
    assert_eq!(std::fs::metadata(&path)?.len(), 0);

    let saved = fixture
        .call(&mut peer, method::GROUP_CHAT_READ, json!({"roomId":room}))
        .await?;
    let expected = saved["result"]["room"]["lastSequence"]
        .as_u64()
        .context("paused read failed")?;
    let paused_extension = fixture.call(&mut peer, method::GROUP_CHAT_BUDGET_EXTEND,
        json!({"roomId":room,"expectedSequence":expected,"discussionMessages":2,"totalTokens":10000})).await?;
    assert_eq!(
        paused_extension["result"]["room"]["budget"]["totalTokens"], 235000,
        "{paused_extension}"
    );
    assert_eq!(paused_extension["result"]["room"]["paused"], "user");
    let after_paused = ledger
        .observe_policy(&policy(235000)?)?
        .context("original budget disappeared after reopen")?;
    assert_eq!(after_paused.charged, observed.charged);
    let extended_sequence = paused_extension["result"]["room"]["lastSequence"]
        .as_u64()
        .context("paused extension did not commit")?;
    let resumed = fixture
        .call(
            &mut peer,
            method::GROUP_CHAT_RESUME,
            json!({"roomId":room,"expectedSequence":extended_sequence}),
        )
        .await?;
    assert_eq!(resumed["result"]["room"]["roomId"], room, "{resumed}");
    assert!(resumed["result"]["room"]["paused"].is_null(), "{resumed}");
    assert!(resumed["result"]["room"]["lastSequence"].as_u64().unwrap() > expected);
    tokio::time::timeout(Duration::from_secs(5), async {
        while provider.0.load(Ordering::SeqCst) <= INITIAL_MODEL_CALLS as usize {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .context("fresh call must use the extended Native budget")?;
    let current = ledger
        .observe_policy(&policy(235000)?)?
        .context("extended Native budget missing")?;
    assert_eq!(current.policy.version, 235000);
    assert!(current.charged.model_calls > observed.charged.model_calls);
    assert!(current.charged.tokens > observed.charged.tokens);
    peer.context.as_mut().unwrap().close().await;
    drop((first, peer, legacy));
    fixture.close().await;
    Ok(())
}

#[cfg(any(
    all(target_os = "linux", target_arch = "x86_64"),
    all(windows, target_arch = "x86_64")
))]
#[tokio::test]
async fn group_setup_routes_authorized_creation_and_replay_on_real_storage() -> Result<()> {
    let mut fixture = Fixture::with_group_setup(true)?;
    let mut legacy = fixture.client()?;
    let mut client = fixture.client_with_capabilities(json!({
        "integrationScopeV1": true, "groupChatSetupV1": true, "groupChatListV1": true
    }))?;
    assert!(client.context.as_ref().unwrap().state.group_chat_setup_v1);
    let empty = fixture
        .call(&mut client, method::GROUP_CHAT_LIST, json!({}))
        .await?;
    assert_eq!(
        empty["result"],
        json!({"rooms":[],"unavailable":0}),
        "{empty}"
    );
    let draft = json!({
        "charter":{"topic":"Select storage","goal":"Write a plan"},
        "members":[
            {"displayName":"Architect","workMode":"kcoder","provider":"offline","model":"fixture-model"},
            {"displayName":"Reviewer","workMode":"kcoder","provider":"offline","model":"fixture-model"}
        ],
        "author":0, "language":"en", "budget":{"totalTokens":20000}
    });
    let params = json!({"clientRequestId":"group-setup-1","draft":draft});
    let denied = fixture
        .call(&mut legacy, method::GROUP_CHAT_CREATE, params.clone())
        .await?;
    assert_eq!(
        denied["error"]["message"], "GROUP_CHAT_DISABLED",
        "{denied}"
    );
    let validation = fixture
        .call(&mut client, method::GROUP_CHAT_VALIDATE, draft.clone())
        .await?;
    assert_eq!(validation["result"]["errors"], json!([]), "{validation}");
    assert_eq!(
        validation["result"]["estimate"]["smallestContextWindow"],
        8192
    );
    std::fs::write(fixture.workspace.cwd.join("denied.txt"), b"do not read")?;
    assert!(
        std::process::Command::new("git")
            .args(["init", "--quiet"])
            .current_dir(&fixture.workspace.cwd)
            .status()?
            .success()
    );
    fixture
        .workspace
        .permissions
        .write()
        .unwrap()
        .deny_for_session("read");
    let mut attachment = draft.clone();
    attachment["charter"]["attachments"] = json!(["denied.txt"]);
    let attachment = fixture
        .call(&mut client, method::GROUP_CHAT_VALIDATE, attachment)
        .await?;
    assert_eq!(
        attachment["result"]["errors"][0]["code"], "GROUP_CHAT_ATTACHMENT_UNAVAILABLE",
        "{attachment}"
    );

    let mut invalid = params.clone();
    invalid["draft"]["members"][0]["model"] = json!("missing");
    let rejected = fixture
        .call(&mut client, method::GROUP_CHAT_CREATE, invalid.clone())
        .await?;
    assert_eq!(
        rejected["error"]["message"], "GROUP_CHAT_INVALID_DRAFT",
        "{rejected}"
    );
    assert_eq!(
        rejected["error"]["data"]["errors"][0]["code"],
        "GROUP_CHAT_MODEL_UNAVAILABLE"
    );
    let history = fixture
        .workspace
        .state
        .history_path()
        .context("missing bootstrap history")?;
    let history = history.parent().context("missing history root")?;
    // An ordinary State directory keeps its mode; the room must not tighten or loosen it.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(history, std::fs::Permissions::from_mode(0o755))?;
    }

    let created = fixture
        .call(&mut client, method::GROUP_CHAT_CREATE, params.clone())
        .await?;
    let room = &created["result"]["room"];
    assert_eq!(room["phase"], "configuring", "{created}");
    assert_eq!(room["lastSequence"], 1);
    assert_eq!(room["baseline"]["kind"], "git", "{created}");
    assert_eq!(room["baseline"]["dirtyFileCount"], 1);
    assert_eq!(
        room["baseline"]["dirtyDiffSha256"].as_str().map(str::len),
        Some(64)
    );
    let thread_id = room["roomId"].as_str().context("missing created room ID")?;
    let path = thread_history_path(&fixture.workspace, thread_id)?;
    assert_eq!(std::fs::metadata(&path)?.len(), 0);
    #[cfg(unix)]
    assert_eq!(
        std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(history)?.permissions()) & 0o777,
        0o755
    );
    assert_eq!(
        kcoder_state::history_persisted_session_mode(&path)?,
        kcoder_state::SessionMode::GroupChat
    );
    let second = fixture
        .call(
            &mut client,
            method::GROUP_CHAT_CREATE,
            json!({"clientRequestId":"group-setup-2","draft":draft}),
        )
        .await?;
    let second_id = second["result"]["room"]["roomId"]
        .as_str()
        .context("missing second group")?;
    let first_page = fixture
        .call(&mut client, method::GROUP_CHAT_LIST, json!({"limit":1}))
        .await?;
    let cursor = first_page["result"]["nextCursor"]
        .as_str()
        .context("missing room list cursor")?;
    let second_connection =
        json!({"integrationScopeV1":true,"groupChatSetupV1":true,"groupChatListV1":true});
    let mut other_peer = fixture.client_with_capabilities(second_connection.clone())?;
    let foreign = fixture
        .call(
            &mut other_peer,
            method::GROUP_CHAT_LIST,
            json!({"cursor":cursor,"limit":1}),
        )
        .await?;
    assert_eq!(
        foreign["error"]["message"], "GROUP_CHAT_INVALID_CURSOR",
        "{foreign}"
    );
    let other_page = fixture
        .call(
            &mut client,
            method::GROUP_CHAT_LIST,
            json!({"cursor":cursor,"limit":1}),
        )
        .await?;
    let ids = [
        first_page["result"]["rooms"][0]["roomId"].as_str(),
        other_page["result"]["rooms"][0]["roomId"].as_str(),
    ];
    assert!(ids.contains(&Some(thread_id)) && ids.contains(&Some(second_id)));
    assert_eq!(first_page["result"]["rooms"][0]["topic"], "Select storage");
    assert!(other_page["result"]["nextCursor"].is_null());
    let broken = history
        .join(".group-creations")
        .join(format!("{}.json", "f".repeat(64)));
    std::fs::write(&broken, b"unconfirmed journal bytes")?;
    let partial = fixture
        .call(&mut client, method::GROUP_CHAT_LIST, json!({}))
        .await?;
    assert_eq!(partial["result"]["unavailable"], 1, "{partial}");
    assert_eq!(partial["result"]["rooms"].as_array().map(Vec::len), Some(2));
    assert_eq!(std::fs::read(&broken)?, b"unconfirmed journal bytes");
    drop(other_peer);
    drop(client);
    let mut reconnected = fixture.client_with_capabilities(second_connection)?;
    let replay = fixture
        .call(&mut reconnected, method::GROUP_CHAT_CREATE, params.clone())
        .await?;
    assert_eq!(replay["result"], created["result"]);
    let page = fixture
        .call(
            &mut reconnected,
            method::GROUP_CHAT_READ,
            json!({"roomId":thread_id,"limit":1}),
        )
        .await?;
    assert_eq!(page["result"]["room"], created["result"]["room"], "{page}");
    assert_eq!(page["result"]["observedThrough"], 1);
    assert_eq!(page["result"]["nextAfterSequence"], 1);
    assert_eq!(page["result"]["events"][0]["kind"], "RoomCreated");
    let caught_up = fixture
        .call(
            &mut reconnected,
            method::GROUP_CHAT_READ,
            json!({"roomId":thread_id,"afterSequence":1}),
        )
        .await?;
    assert_eq!(caught_up["result"]["events"], json!([]), "{caught_up}");
    let stale = fixture
        .call(
            &mut reconnected,
            method::GROUP_CHAT_READ,
            json!({"roomId":thread_id,"afterSequence":2}),
        )
        .await?;
    assert_eq!(stale["error"]["message"], "GROUP_CHAT_STALE", "{stale}");
    let alternate = fixture._root.path().join("alternate-profile");
    kcoder_config::PrivateDirectory::open_existing(fixture._root.path())?
        .create_private_child(std::ffi::OsStr::new("alternate-profile"))?;
    let mut wrong_owner = fixture.client_with_capabilities(json!({
        "integrationScopeV1": true, "groupChatSetupV1": true, "groupChatListV1": true
    }))?;
    wrong_owner
        .context
        .as_mut()
        .unwrap()
        .state
        .integration_context = Some(integrations::core::NativeIntegrationContext::capture(
        &alternate,
        &fixture.workspace.cwd,
        "other-profile",
        "setup-profile",
    )?);
    let cross_profile = fixture
        .call(
            &mut wrong_owner,
            method::GROUP_CHAT_READ,
            json!({"roomId":thread_id}),
        )
        .await?;
    assert_eq!(
        cross_profile["error"]["message"], "GROUP_CHAT_AUTHORITY_UNAVAILABLE",
        "{cross_profile}"
    );
    let cross_profile_list = fixture
        .call(&mut wrong_owner, method::GROUP_CHAT_LIST, json!({}))
        .await?;
    assert_eq!(
        cross_profile_list["error"]["message"], "GROUP_CHAT_AUTHORITY_UNAVAILABLE",
        "{cross_profile_list}"
    );
    let conflict = fixture
        .call(&mut reconnected, method::GROUP_CHAT_CREATE, invalid)
        .await?;
    assert_eq!(
        conflict["error"]["message"],
        "GROUP_CHAT_CREATION_REQUEST_CONFLICT"
    );
    assert!(!fixture.manager.owns(thread_id));
    drop((legacy, reconnected, wrong_owner));
    fixture.close().await;
    Ok(())
}

#[tokio::test]
async fn legacy_transcript_read_does_not_hold_the_dispatcher() -> Result<()> {
    let mut fixture = Fixture::new()?;
    let mut client = fixture.client()?;
    let start = fixture.call(&mut client, "thread/start", json!({})).await?;
    let thread_id = start["result"]["thread"]["id"]
        .as_str()
        .context("original thread missing")?;
    let read_gate = client
        .context
        .as_mut()
        .context("test connection missing")?
        .indexed_read_gates
        .for_thread(thread_id)?
        .lock_owned()
        .await;
    let read_id = json!(100);
    let request = json!({
        "jsonrpc": "2.0", "id": read_id, "method": "thread/read",
        "params": {"threadId": thread_id, "limit": 2}
    });
    tokio::time::timeout(Duration::from_secs(5), fixture.frame(&mut client, request)).await??;
    let info = fixture.call(&mut client, "server/info", json!({})).await?;
    assert!(info.get("result").is_some(), "{info}");
    drop(read_gate);

    let response = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(frame) = client.frames.recv().await {
            if frame.get("id") == Some(&read_id) {
                return Ok(frame);
            }
        }
        anyhow::bail!("test connection closed")
    })
    .await??;
    assert_eq!(response["result"]["thread"]["id"], thread_id, "{response}");
    assert_eq!(response["result"]["messages"], json!([]));
    fixture.close().await;
    Ok(())
}

#[tokio::test]
async fn cold_thread_resume_does_not_hold_the_dispatcher() -> Result<()> {
    let mut fixture = Fixture::new()?;
    let mut client = fixture.client()?;
    let start = fixture.call(&mut client, "thread/start", json!({})).await?;
    let thread_id = start["result"]["thread"]["id"]
        .as_str()
        .context("original thread missing")?;
    let original = fixture.manager.engine(thread_id).unwrap();
    original
        .state
        .add_message(kcoder_types::Message::user_text("Persisted cold task"));
    original.state.save_history()?;
    fixture
        .manager
        .remove_if_idle(thread_id)
        .expect("fixture thread idle")
        .unwrap()
        .shutdown()
        .await;
    let other = fixture.call(&mut client, "thread/start", json!({})).await?;
    assert!(other.get("result").is_some(), "{other}");
    // A concurrent cold wake already reserved this thread and acquired its
    // genuine persisted session lease, while no resident owner exists yet.
    assert!(
        fixture
            .manager
            .reserve_cold_peer(thread_id)
            .unwrap()
            .is_none()
    );
    let history = original
        .state
        .history_path()
        .context("original history missing")?;
    let cold_lease =
        kcoder_cli_storage::session_lease::SessionLease::acquire_existing_history(&history)?;

    // Hold the preparation before it reaches disk. The same dispatcher must
    // answer a normal request without waiting, then apply the original restore.
    let gate = Arc::new(Mutex::new(()));
    let held = gate.clone().lock_owned().await;
    let state = &mut client.context.as_mut().unwrap().state;
    state.defer_thread_resumes = true;
    state.deferred_thread_resumes.set_test_gate(gate);
    let request_id = json!(99);
    let request = json!({"jsonrpc":"2.0","id":request_id,"method":"thread/resume","params":{"threadId":thread_id}});
    tokio::time::timeout(
        Duration::from_secs(5),
        fixture.frame(&mut client, request.clone()),
    )
    .await??;
    assert!(!fixture.manager.owns(thread_id));
    assert!(fixture.manager.is_resume_preparing(thread_id));
    assert!(
        !client
            .context
            .as_ref()
            .unwrap()
            .state
            .deferred_thread_resumes
            .is_empty()
    );
    assert!(
        fixture
            .call(&mut client, "server/info", json!({}))
            .await?
            .get("result")
            .is_some()
    );
    drop(held);

    let state = &mut client.context.as_mut().unwrap().state;
    assert!(
        tokio::time::timeout(
            Duration::from_millis(100),
            state.deferred_thread_resumes.next()
        )
        .await
        .is_err(),
        "resume should wait for the original cold preparation before trying its lease"
    );
    drop(cold_lease);
    fixture.manager.release_cold_peer(thread_id);
    let ready = tokio::time::timeout(Duration::from_secs(5), state.deferred_thread_resumes.next())
        .await?
        .context("cold restore completion missing")?;
    assert!(
        matches!(&ready.input, thread_resume_preparation::Input::Client(line) if serde_json::from_str::<Value>(line).unwrap() == request)
    );
    state.ready_thread_resume = Some(ready);
    fixture.frame(&mut client, request).await?;
    let response = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(frame) = client.frames.recv().await {
            if frame.get("id") == Some(&request_id) {
                return Ok(frame);
            }
        }
        anyhow::bail!("test connection closed")
    })
    .await??;
    assert_eq!(response["result"]["thread"]["id"], thread_id, "{response}");
    assert!(!fixture.manager.is_resume_preparing(thread_id));
    assert_eq!(
        fixture.manager.engine(thread_id).unwrap().state.messages(),
        original.state.messages()
    );
    fixture.close().await;
    Ok(())
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn interrupt_settlement_survives_the_requesting_clients_disconnect() -> Result<()> {
    let mut fixture = Fixture::new()?;
    let mut client = fixture.client()?;
    let started = fixture
        .call(
            &mut client,
            "thread/start",
            json!({"clientRequestId":"rpc-owned-interruption"}),
        )
        .await?;
    ensure!(
        started.get("error").is_none(),
        "original start failed: {started}"
    );
    let thread = started["result"]["thread"]["id"]
        .as_str()
        .context("task missing")?
        .to_owned();
    let cancel = CancellationToken::new();
    let (release, waiting) = tokio::sync::oneshot::channel::<()>();
    let handle = tokio::spawn(async move {
        let _ = waiting.await;
    });
    let turn = fixture
        .manager
        .turn_state(&thread)
        .context("runtime missing")?;
    *turn.active_turn.lock().await = Some(ActiveTurn {
        desktop_owner: None,
        input_owner: Some(kcoder_app_events::resident_turn::ActiveTurnInputOwner::new(
            &client
                .context
                .as_ref()
                .unwrap()
                .state
                .source_management_owner,
            true,
        )),
        handle,
        attempt: None,
        origin: crate::app_server::request_origin::RequestOrigin::Unverified,
        cancel: cancel.clone(),
        thread_id: thread.clone(),
        turn_id: "owned-interrupt-turn".into(),
    });
    turn.running.store(true, Ordering::SeqCst);
    let mut viewer = fixture.client()?;
    for (method, key) in [
        ("turn/interrupt", "interrupted"),
        ("turn/shorten_wait", "shortened"),
    ] {
        let response = fixture
            .call(
                &mut viewer,
                method,
                json!({"threadId":thread,"turnId":"owned-interrupt-turn"}),
            )
            .await?;
        assert_eq!(response["result"][key], false, "{response}");
    }
    assert!(!cancel.is_cancelled());
    assert!(turn.active_turn.lock().await.is_some());
    let interrupted = fixture
        .call(
            &mut client,
            "turn/interrupt",
            json!({"threadId":thread,"turnId":"owned-interrupt-turn"}),
        )
        .await?;
    assert_eq!(interrupted["result"]["interrupted"], true);
    tokio::task::yield_now().await;
    assert!(cancel.is_cancelled());
    assert!(
        fixture
            .interruptions
            .is_pending(Some(&thread), Some("owned-interrupt-turn"))
    );
    assert!(turn.running.load(Ordering::SeqCst));
    assert!(!fixture.submit(&mut client, None).await?);
    drop(client);
    assert!(
        fixture
            .interruptions
            .is_pending(Some(&thread), Some("owned-interrupt-turn"))
    );
    assert!(
        release.send(()).is_ok(),
        "disconnect aborted the original reply waiter"
    );
    fixture.interruptions.drain().await;
    assert!(!turn.running.load(Ordering::SeqCst));
    assert!(
        !fixture
            .interruptions
            .is_pending(Some(&thread), Some("owned-interrupt-turn"))
    );
    fixture.close().await;
    Ok(())
}
#[tokio::test]
async fn repeated_resume_and_last_disconnect_keep_host_runtime_and_history() -> Result<()> {
    let mut fixture = Fixture::new()?;
    let mut client = fixture.client()?;
    let start = fixture
        .call(
            &mut client,
            "thread/start",
            json!({"clientRequestId":"rpc-repeat-resume"}),
        )
        .await?;
    ensure!(
        start.get("error").is_none(),
        "original start failed: {start}"
    );
    let thread = start["result"]["thread"]["id"]
        .as_str()
        .context("original task missing")?
        .to_owned();
    let original = fixture.manager.engine(&thread).unwrap();
    original.state.add_message(kcoder_types::Message::user_text(
        "completed input must survive a repeated view",
    ));
    original
        .state
        .add_message(kcoder_types::Message::assistant_text(
            "completed original response",
        ));
    original.state.save_history()?;
    let path = original
        .state
        .history_path()
        .context("original history missing")?;
    let history = std::fs::read(&path)?;
    let owner = fixture
        .manager
        .handoff_snapshot(&thread, &fixture.server)
        .owner_ref;
    let presentation = client.context.as_ref().unwrap().owners[&thread].clone();
    for _ in 0..2 {
        let resumed = fixture
            .call(&mut client, "thread/resume", json!({"threadId":thread}))
            .await?;
        ensure!(
            resumed.get("error").is_none(),
            "repeat resume failed: {resumed}"
        );
        assert!(
            fixture
                .manager
                .engine(&thread)
                .unwrap()
                .state
                .shares_state_with(&original.state)
        );
        assert_eq!(
            fixture
                .manager
                .handoff_snapshot(&thread, &fixture.server)
                .owner_ref,
            owner
        );
        assert_eq!(std::fs::read(&path)?, history);
        assert!(Arc::ptr_eq(
            &presentation,
            &client.context.as_ref().unwrap().owners[&thread],
        ));
    }
    drop(client);
    let mut selected = fixture.workspace.clone();
    fixture
        .owners
        .retire_ended(&mut fixture.manager, &mut selected, &fixture.workspace)
        .await;
    assert!(
        fixture.manager.owns(&thread),
        "A client disconnect cannot release the persistent task runtime"
    );
    assert_eq!(std::fs::read(&path)?, history);
    fixture.close().await;
    Ok(())
}
#[tokio::test]
async fn ended_client_cleanup_works_without_renewing_source_authority() -> Result<()> {
    let mut fixture = Fixture::new()?;
    let mut client = fixture.client()?;
    client.context.as_ref().unwrap().state.input_ended.cancel();
    assert!(!fixture.submit(&mut client, None).await?);
    drop(client);
    fixture.close().await;
    Ok(())
}
#[tokio::test]
async fn transport_client_idle_shutdown_cannot_close_shared_task_admission() -> Result<()> {
    let mut fixture = Fixture::new()?;
    let mut first = fixture.client()?;
    let mut second = fixture.client()?;
    let shutdown = fixture
        .call(
            &mut first,
            kcoder_app_protocol::method::SERVER_IDLE_SHUTDOWN,
            json!({"instanceId":resources_processor::instance_id()}),
        )
        .await?;
    assert_eq!(shutdown["result"]["accepted"], false);
    assert_eq!(shutdown["result"]["reason"], "persistentHost");
    drop(first);
    let start = fixture
        .call(
            &mut second,
            "thread/start",
            json!({"clientRequestId":"peer-after-client-idle-shutdown"}),
        )
        .await?;
    ensure!(
        start.get("error").is_none(),
        "peer admission closed: {start}"
    );
    assert!(
        fixture
            .manager
            .owns(start["result"]["thread"]["id"].as_str().unwrap())
    );
    drop(second);
    fixture.close().await;
    Ok(())
}
#[tokio::test]
async fn public_rpc_reuses_fork_delete_dispose_and_mode_handlers_on_one_manager() -> Result<()> {
    let mut fixture = Fixture::new()?;
    let mut first = fixture.client()?;
    let mut second = fixture.client()?;
    let start = fixture
        .call(
            &mut first,
            "thread/start",
            json!({"clientRequestId":"rpc-original-task"}),
        )
        .await?;
    ensure!(
        start.get("error").is_none(),
        "original start failed: {start}"
    );
    let thread = start["result"]["thread"]["id"]
        .as_str()
        .context("original thread missing")?
        .to_owned();
    let mode = fixture
        .call(
            &mut first,
            "thread/sessionMode/set",
            json!({"threadId":thread,"mode":"orchestrate"}),
        )
        .await?;
    ensure!(
        mode.get("error").is_none(),
        "original mode handler failed: {mode}"
    );
    let original = fixture
        .manager
        .engine(&thread)
        .context("original runtime missing")?;
    assert_eq!(
        original.state.session_mode(),
        kcoder_state::SessionMode::Orchestrate
    );
    original.state.add_message(kcoder_types::Message::user_text(
        "fixture persisted context",
    ));
    original
        .state
        .add_message(kcoder_types::Message::assistant_text(
            "fixture completed context",
        ));
    original.state.save_history()?;
    let history = original
        .state
        .history_path()
        .context("original history missing")?;
    let original_bytes = std::fs::read(&history)?;
    let owner = fixture
        .manager
        .handoff_snapshot(&thread, &fixture.server)
        .owner_ref;
    let fork = fixture
        .call(
            &mut first,
            "thread/fork",
            json!({"threadId":thread,"lastTurnId":"turn-1"}),
        )
        .await?;
    ensure!(
        fork.get("error").is_none(),
        "original durable fork failed: {fork}"
    );
    let child = fork["result"]["thread"]["id"]
        .as_str()
        .context("fork id missing")?
        .to_owned();
    assert_ne!(child, thread);
    let read = fixture
        .call(&mut first, "thread/read", json!({"threadId":child}))
        .await?;
    ensure!(
        read.get("error").is_none(),
        "fork must use the original history reader: {read}"
    );
    let temporary = fixture
        .call(
            &mut first,
            "thread/fork",
            json!({"threadId":thread,"ephemeral":true}),
        )
        .await?;
    ensure!(
        temporary.get("error").is_none(),
        "original ephemeral fork failed: {temporary}"
    );
    let ephemeral = temporary["result"]["thread"]["id"]
        .as_str()
        .context("temporary id missing")?
        .to_owned();
    assert!(fixture.manager.is_ephemeral(&ephemeral));
    let denied = fixture
        .call(&mut second, "thread/dispose", json!({"threadId":ephemeral}))
        .await?;
    assert!(denied.get("error").is_some());
    assert!(
        fixture.manager.is_ephemeral(&ephemeral),
        "a peer may not destroy another client's temporary chat"
    );
    let disposed = fixture
        .call(&mut first, "thread/dispose", json!({"threadId":ephemeral}))
        .await?;
    ensure!(
        disposed.get("error").is_none(),
        "original dispose failed: {disposed}"
    );
    assert!(!fixture.manager.owns(&ephemeral));
    let mut selected = fixture.workspace.clone();
    fixture
        .owners
        .retire_ended(&mut fixture.manager, &mut selected, &fixture.workspace)
        .await;
    assert!(
        !first
            .context
            .as_ref()
            .unwrap()
            .state
            .input_ended
            .is_cancelled(),
        "retiring one temporary chat must not terminate its client's other tasks"
    );
    let deleted = fixture
        .call(&mut first, "thread/delete", json!({"threadId":child}))
        .await?;
    ensure!(
        deleted.get("error").is_none(),
        "original delete failed: {deleted}"
    );
    assert_eq!(std::fs::read(&history)?, original_bytes);
    assert_eq!(
        fixture
            .manager
            .handoff_snapshot(&thread, &fixture.server)
            .owner_ref,
        owner
    );
    assert!(fixture.manager.owns(&thread));
    drop((first, second));
    fixture.close().await;
    Ok(())
}
#[tokio::test]
async fn group_mode_rejects_ordinary_rpc_input_and_restore() -> Result<()> {
    let mut fixture = Fixture::new()?;
    let mut client = fixture.client()?;
    let error_message = kcoder_app_protocol::GROUP_CHAT_USE_GROUP_RPC;
    let refused_start = fixture
        .call(
            &mut client,
            "thread/start",
            json!({"sessionMode":"group_chat"}),
        )
        .await?;
    assert_eq!(refused_start["error"]["message"], error_message);

    let start = fixture.call(&mut client, "thread/start", json!({})).await?;
    let thread = start["result"]["thread"]["id"]
        .as_str()
        .context("ordinary thread id missing")?
        .to_owned();
    let mode = fixture
        .call(
            &mut client,
            "thread/sessionMode/set",
            json!({"threadId":thread,"mode":"group_chat"}),
        )
        .await?;
    assert_eq!(mode["error"]["message"], error_message);
    let resident = fixture.manager.engine(&thread).context("missing runtime")?;
    assert_eq!(
        resident.state.session_mode(),
        kcoder_state::SessionMode::Default
    );
    // Establish a group-mode fixture without exposing ordinary RPC as a creation path.
    resident
        .state
        .enter_session_mode_before_first_message(kcoder_state::SessionMode::GroupChat)?;
    for (method, params) in [
        (
            "turn/start",
            json!({"threadId":thread,"input":[{"type":"text","text":"must not run"}]}),
        ),
        (
            "thread/fork",
            json!({"threadId":thread,"lastTurnId":"turn-1"}),
        ),
        ("thread/fork", json!({"threadId":thread,"ephemeral":true})),
        ("thread/resume", json!({"threadId":thread})),
        ("thread/delete", json!({"threadId":thread})),
    ] {
        let response = fixture.call(&mut client, method, params).await?;
        assert_eq!(
            response["error"]["message"], error_message,
            "{method}: {response}"
        );
    }
    assert!(resident.state.messages().is_empty());
    assert!(!fixture.manager.is_turn_running(&thread));

    let history_dir = resident
        .state
        .history_path()
        .context("missing history")?
        .parent()
        .context("missing history directory")?
        .to_owned();
    let cold = kcoder_state::AppState::new(resident.state.cwd());
    let cold_id = cold.session_id();
    let path = candidate_thread_history_path(&history_dir, &cold_id)?;
    cold.with_deferred_history_path(&path);
    cold.enter_session_mode_before_first_message(kcoder_state::SessionMode::GroupChat)?;
    cold.materialize_history()?;
    let response = fixture
        .call(&mut client, "thread/resume", json!({"threadId":cold_id}))
        .await?;
    assert_eq!(response["error"]["message"], error_message, "{response}");
    assert!(!fixture.manager.owns(&cold_id));
    let response = fixture
        .call(&mut client, "thread/delete", json!({"threadId":cold_id}))
        .await?;
    assert_eq!(response["error"]["message"], error_message, "{response}");
    assert_eq!(std::fs::metadata(&path)?.len(), 0);
    drop(client);
    fixture.close().await;
    Ok(())
}

#[tokio::test]
async fn a_reply_never_reaches_another_clients_pending_interaction() -> Result<()> {
    let mut fixture = Fixture::new()?;
    let mut first = fixture.client()?;
    let mut second = fixture.client()?;
    let frame = json!({"jsonrpc":"2.0","method":"question/request","id":1_000_007,
        "params":{"threadId":"original","turnId":"turn-1","questionId":"question-1"}});
    let output = first.context.as_ref().unwrap().outbound_tx.clone();
    output.send(frame.clone()).await?;
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), first.frames.recv())
            .await?
            .unwrap(),
        frame
    );
    assert!(
        first
            .context
            .as_ref()
            .unwrap()
            .delivered_interactions
            .lock()
            .unwrap()
            .contains(&1_000_007)
    );
    assert!(
        !second
            .context
            .as_ref()
            .unwrap()
            .delivered_interactions
            .lock()
            .unwrap()
            .contains(&1_000_007)
    );
    fixture
        .frame(
            &mut second,
            json!({"jsonrpc":"2.0","id":1_000_007,"result":{"answers":{}}}),
        )
        .await?;
    assert!(second.frames.try_recv().is_err());
    drop((first, second));
    fixture.close().await;
    Ok(())
}
#[tokio::test]
async fn disconnecting_a_client_does_not_retire_a_peers_original_runtime() -> Result<()> {
    let mut fixture = Fixture::new()?;
    let mut first = fixture.client()?;
    let mut second = fixture.client()?;
    let start = fixture
        .call(
            &mut first,
            "thread/start",
            json!({"clientRequestId":"rpc-peer-runtime"}),
        )
        .await?;
    ensure!(
        start.get("error").is_none(),
        "original start failed: {start}"
    );
    let thread = start["result"]["thread"]["id"]
        .as_str()
        .context("original task missing")?
        .to_owned();
    let resumed = fixture
        .call(&mut second, "thread/resume", json!({"threadId":thread}))
        .await?;
    ensure!(
        resumed.get("error").is_none(),
        "peer resume failed: {resumed}"
    );
    let original = fixture.manager.engine(&thread).unwrap().state.clone();
    let original_event_pipe = first.context.as_ref().unwrap().outbound_tx.clone();
    drop(first);
    let mut selected = fixture.workspace.clone();
    fixture
        .owners
        .retire_ended(&mut fixture.manager, &mut selected, &fixture.workspace)
        .await;
    assert!(fixture.manager.owns(&thread));
    assert!(
        fixture
            .manager
            .engine(&thread)
            .unwrap()
            .state
            .shares_state_with(&original)
    );
    let read = fixture
        .call(&mut second, "thread/read", json!({"threadId":thread}))
        .await?;
    assert!(read.get("error").is_none());
    let event = notification(
        "turn/completed",
        json!({"threadId":thread,
        "turn":{"id":"original-event","threadId":thread,"status":"completed"}}),
    );
    original_event_pipe.send(event.clone()).await?;
    let delivered = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let frame = second.frames.recv().await.context("peer output closed")?;
            if frame == event {
                return Ok::<_, anyhow::Error>(());
            }
        }
    })
    .await?;
    delivered?;
    drop(original_event_pipe);
    drop(second);
    fixture.close().await;
    Ok(())
}

#[tokio::test]
async fn a_readonly_view_cannot_adopt_or_cancel_another_inputs_actual_token() -> Result<()> {
    let mut fixture = Fixture::new()?;
    let mut creator = fixture.client()?;
    let mut viewer = fixture.client()?;
    let started = fixture
        .call(
            &mut creator,
            "thread/start",
            json!({"clientRequestId":"rpc-independent-input"}),
        )
        .await?;
    ensure!(
        started.get("error").is_none(),
        "original start failed: {started}"
    );
    let thread = started["result"]["thread"]["id"]
        .as_str()
        .context("task missing")?
        .to_owned();
    let independent = ConnectionState::default();
    let cancel = CancellationToken::new();
    let (release, waiting) = tokio::sync::oneshot::channel::<()>();
    let handle = tokio::spawn(async move {
        let _ = waiting.await;
    });
    let turn = fixture
        .manager
        .turn_state(&thread)
        .context("runtime missing")?;
    *turn.active_turn.lock().await = Some(ActiveTurn {
        desktop_owner: None,
        input_owner: Some(kcoder_app_events::resident_turn::ActiveTurnInputOwner::new(
            &independent.source_management_owner,
            false,
        )),
        handle,
        attempt: None,
        origin: crate::app_server::request_origin::RequestOrigin::Unverified,
        cancel: cancel.clone(),
        thread_id: thread.clone(),
        turn_id: "independent-turn".into(),
    });
    turn.running.store(true, Ordering::SeqCst);
    let read = fixture
        .call(&mut viewer, "thread/read", json!({"threadId":thread}))
        .await?;
    ensure!(read.get("error").is_none(), "read failed: {read}");
    drop(viewer);
    let mut selected = fixture.workspace.clone();
    fixture
        .owners
        .retire_ended(&mut fixture.manager, &mut selected, &fixture.workspace)
        .await;
    assert!(
        !cancel.is_cancelled(),
        "a viewer adopted another input's cancellation token"
    );
    let _ = release.send(());
    if let Some(active) = turn.active_turn.lock().await.take() {
        active.handle.await?;
    }
    turn.running.store(false, Ordering::SeqCst);
    drop(creator);
    fixture.close().await;
    Ok(())
}

#[tokio::test]
async fn sequential_wiki_status_requests_reap_completed_rpc_tasks() -> Result<()> {
    if !run_wiki_regression_in_isolated_child(
        "app_server::rpc_connection::tests::sequential_wiki_status_requests_reap_completed_rpc_tasks",
    )? {
        return Ok(());
    }
    let mut fixture = Fixture::new()?;
    let mut client = fixture.client()?;
    let outcome = async {
        for index in 0..20 {
            let response = fixture
                .call(
                    &mut client,
                    kcoder_app_protocol::knowledge_method::STATUS,
                    json!({}),
                )
                .await?;
            ensure!(
                response.get("error").is_none(),
                "knowledge/status request {index} failed: {response}"
            );
        }
        Ok::<_, anyhow::Error>(())
    }
    .await;
    let _ = fixture.submit(&mut client, None).await?;
    fixture.close().await;
    outcome?;
    Ok(())
}

#[tokio::test]
async fn wiki_reads_do_not_consume_native_rpc_admission_slots() -> Result<()> {
    if !run_wiki_regression_in_isolated_child(
        "app_server::rpc_connection::tests::wiki_reads_do_not_consume_native_rpc_admission_slots",
    )? {
        return Ok(());
    }
    let mut fixture = Fixture::new()?;
    let mut client = fixture.client()?;
    let mut releases = Vec::new();
    for _ in 0..16 {
        releases.push(hold_join_set_task(
            &mut client.context.as_mut().unwrap().state.knowledge_rpc_tasks,
            None,
        ));
    }
    let outcome = async {
        let response = fixture
            .call(
                &mut client,
                kcoder_app_protocol::knowledge_method::STATUS,
                json!({}),
            )
            .await?;
        ensure!(
            response.get("error").is_none(),
            "native RPC tasks blocked Wiki status: {response}"
        );
        Ok::<_, anyhow::Error>(())
    }
    .await;
    for release in releases {
        let _ = release.send(());
    }
    let _ = fixture.submit(&mut client, None).await?;
    fixture.close().await;
    outcome?;
    Ok(())
}

#[tokio::test]
async fn wiki_rpc_limit_rejects_only_active_tasks_and_recovers_after_settlement() -> Result<()> {
    if !run_wiki_regression_in_isolated_child(
        "app_server::rpc_connection::tests::wiki_rpc_limit_rejects_only_active_tasks_and_recovers_after_settlement",
    )? {
        return Ok(());
    }
    let mut fixture = Fixture::new()?;
    let mut client = fixture.client()?;
    let completed = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let mut releases = Vec::new();
    for _ in 0..16 {
        releases.push(hold_join_set_task(
            &mut client.context.as_mut().unwrap().state.wiki_rpc_tasks,
            Some(completed.clone()),
        ));
    }
    let outcome = async {
        let busy = fixture
            .call(
                &mut client,
                kcoder_app_protocol::knowledge_method::STATUS,
                json!({}),
            )
            .await?;
        ensure!(
            busy["error"]["code"] == -32000
                && busy["error"]["message"] == "knowledge service is busy",
            "the Wiki pool should reject at its own 16-active-task limit: {busy}"
        );
        client.context.as_mut().unwrap().state.client_transport_only = false;
        let idle_shutdown = fixture
            .call(
                &mut client,
                kcoder_app_protocol::method::SERVER_IDLE_SHUTDOWN,
                json!({"instanceId":resources_processor::instance_id()}),
            )
            .await?;
        ensure!(
            idle_shutdown["result"]["accepted"] == false
                && idle_shutdown["result"]["reason"] == "resources",
            "idle shutdown ignored active Wiki RPC tasks: {idle_shutdown}"
        );
        for release in releases.drain(..) {
            release
                .send(())
                .map_err(|_| anyhow::anyhow!("Wiki task release receiver ended early"))?;
        }
        tokio::time::timeout(Duration::from_secs(2), async {
            while completed.load(Ordering::SeqCst) != 16 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .context("Wiki tasks did not settle")?;
        ensure!(
            client.context.as_ref().unwrap().state.wiki_rpc_tasks.len() == 16,
            "completed Wiki task handles should remain pending reaping"
        );
        let recovered = fixture
            .call(
                &mut client,
                kcoder_app_protocol::knowledge_method::STATUS,
                json!({}),
            )
            .await?;
        ensure!(
            recovered.get("error").is_none(),
            "settled Wiki slots were not reclaimed before the next request: {recovered}"
        );
        Ok::<_, anyhow::Error>(())
    }
    .await;
    for release in releases {
        let _ = release.send(());
    }
    let _ = fixture.submit(&mut client, None).await?;
    fixture.close().await;
    outcome?;
    Ok(())
}

#[tokio::test]
async fn disconnect_cancels_only_its_wiki_rpc_tasks_and_leaves_peer_usable() -> Result<()> {
    if !run_wiki_regression_in_isolated_child(
        "app_server::rpc_connection::tests::disconnect_cancels_only_its_wiki_rpc_tasks_and_leaves_peer_usable",
    )? {
        return Ok(());
    }
    let mut fixture = Fixture::new()?;
    let mut first = fixture.client()?;
    let mut second = fixture.client()?;
    let first_dropped = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let second_dropped = Arc::new(std::sync::atomic::AtomicBool::new(false));
    hold_unfinished_task(
        &mut first.context.as_mut().unwrap().state.wiki_rpc_tasks,
        first_dropped.clone(),
    );
    hold_unfinished_task(
        &mut second.context.as_mut().unwrap().state.wiki_rpc_tasks,
        second_dropped.clone(),
    );

    assert!(!fixture.submit(&mut first, None).await?);
    assert!(
        first_dropped.load(Ordering::SeqCst),
        "disconnect did not cancel and drain the first client's Wiki task"
    );
    assert!(
        !second_dropped.load(Ordering::SeqCst),
        "disconnect cancelled a peer's Wiki task"
    );
    assert_eq!(
        first.context.as_ref().unwrap().state.wiki_rpc_tasks.len(),
        0
    );
    assert_eq!(
        second.context.as_ref().unwrap().state.wiki_rpc_tasks.len(),
        1
    );
    let status = fixture
        .call(
            &mut second,
            kcoder_app_protocol::knowledge_method::STATUS,
            json!({}),
        )
        .await?;
    ensure!(
        status.get("error").is_none(),
        "peer Wiki requests failed after another client disconnected: {status}"
    );
    assert!(!second_dropped.load(Ordering::SeqCst));
    assert!(!fixture.submit(&mut second, None).await?);
    assert!(second_dropped.load(Ordering::SeqCst));
    fixture.close().await;
    Ok(())
}
