//! A5 preflight for the currently supported Native ordinary-turn `OfficeRead` path.
//!
//! The chain under test is OfficeReadTool -> NativeOfficeLazySession ->
//! OfficeNativeToolBackend -> OfficeService -> NativeOfficeHost ->
//! NativeOfficeFileAssets -> OfficeReadWorker. Accepted turn records and owner
//! resolvers here are explicit test setup. They are not GroupChat admission,
//! organization PDP authority or a production identity-revocation writer.
//!
//! Ordinary tests stop at a non-launching host boundary and never start a
//! process. Ignored tests need a fresh real CLI selected by the launcher through
//! `KCODER_OFFICE_READER_TEST_BIN`; a test harness cannot act as that worker
//! because the normal CLI handles the worker flag before bootstrap.
use super::super::super::native_assets::{NativeOfficeFileAssets, NativeOfficeTransfers};
use super::super::super::native_host::NativeOfficeAssets;
use super::super::super::read_worker::READ_WORKER_FLAG;
use super::*;
use crate::app_server::attachments::{
    AttachmentDirectories, attachment_upload_chunk, attachment_upload_finish,
    attachment_upload_start,
};
use crate::app_server::integrations::core::NativeIdentity;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use kcoder_process_supervisor::linux_stdio::INTERNAL_COMMAND_OWNER_V1;
use kcoder_state::AppStateIdentity;
use kcoder_tools::{Tool, ToolOutput};
use kcoder_types::integrations::core::{
    IntegrationContractVersion, IntegrationNullable, IntegrationRequest, IntegrationScope,
};
use kcoder_types::{ContentBlock, agent_definition::AgentResourceRef};
use std::io::ErrorKind;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

const READER_BINARY: &str = "KCODER_OFFICE_READER_TEST_BIN";
const SOURCE_REVISION: &str = "native-schema-revision";
const MATERIAL: &str = "group-brief.txt";
const OPENING: &str = "群聊预检开始：真实材料";
const CLOSING: &str = "群聊预检结束：逐字核对";
/// The real worker needs seconds, not milliseconds, to consume this in a debug
/// build. Its text also exceeds the extraction cap, so a cancellation that
/// arrives too late surfaces as a read failure rather than a false success.
const LARGE_MATERIAL_BYTES: usize = 24 * 1024 * 1024;
/// The unicode fixture needs about four pages of two chunks; more means no progress.
const MAX_FIXTURE_PAGES: usize = 8;

fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn unicode_material() -> Vec<u8> {
    let mut text = format!("{OPENING}\n");
    for index in 0..1000 {
        text.push_str(&format!(
            "决议条目 {index}：金额 1234.56 元，责任人待确认。\n"
        ));
    }
    text.push_str(CLOSING);
    text.into_bytes()
}

/// Counts model traffic. Reaching this count from any read would be a defect.
#[derive(Debug, Default)]
struct CountingProvider(AtomicUsize);
impl kcoder_api::Provider for CountingProvider {
    fn name(&self) -> &'static str {
        "group-chat-office-preflight-counter"
    }
    fn stream_messages(
        &self,
        _request: kcoder_types::MessagesRequest,
    ) -> Result<kcoder_api::ProviderStream, kcoder_api::ApiErrorKind> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(Box::pin(futures::stream::empty()))
    }
}

/// `OfficeReadWorker` is reachable only from `NativeOfficeFileAssets::read_input`,
/// so counting entry here deterministically separates "denied before launch"
/// from any later failure without observing a transient process.
enum HostRead {
    /// Stop at the host boundary; ordinary tests must never launch a process.
    Boundary,
    /// Cancel on entry, then run the real host read, which must stop pre-launch.
    CancelThenRead(CancellationToken),
}
struct HostReadProbe {
    inner: NativeOfficeFileAssets,
    mode: HostRead,
    entered: AtomicUsize,
}
impl HostReadProbe {
    fn entered(&self) -> usize {
        self.entered.load(Ordering::SeqCst)
    }
}
#[async_trait]
impl NativeOfficeAssets for HostReadProbe {
    async fn validate_sources(
        &self,
        context: &NativeIntegrationContext,
        request: &IntegrationRequest,
        sources: &[AgentResourceRef],
        cancel: &CancellationToken,
    ) -> Result<Vec<OfficeCanonicalInputIdentity>> {
        self.inner
            .validate_sources(context, request, sources, cancel)
            .await
    }
    async fn read_input(
        &self,
        context: &NativeIntegrationContext,
        request: &IntegrationRequest,
        reference: &OfficeArtifactRef,
        cursor: Option<&str>,
        limit: usize,
        tool: &ToolContext,
    ) -> Result<Value> {
        self.entered.fetch_add(1, Ordering::SeqCst);
        match &self.mode {
            HostRead::Boundary => anyhow::bail!("OFFICE_INPUT_PROVIDER_UNAVAILABLE"),
            HostRead::CancelThenRead(token) => {
                token.cancel();
                self.inner
                    .read_input(context, request, reference, cursor, limit, tool)
                    .await
            }
        }
    }
}

/// Recursive identity of owned user files. Access time is excluded because reads
/// legitimately move it; mtime and ctime are the relevant change evidence.
#[derive(Debug, Clone, PartialEq, Eq)]
struct TreeEntry {
    path: PathBuf,
    device: u64,
    inode: u64,
    mode: u32,
    owner: (u32, u32),
    links: u64,
    bytes: u64,
    modified: (i64, i64),
    changed: (i64, i64),
    content_sha256: Option<String>,
}
fn tree_entries(path: &Path, entries: &mut Vec<TreeEntry>) {
    let metadata = std::fs::symlink_metadata(path).unwrap();
    assert!(
        metadata.is_dir() || metadata.is_file(),
        "fixture tree holds only files and directories: {path:?}"
    );
    entries.push(TreeEntry {
        path: path.to_path_buf(),
        device: metadata.dev(),
        inode: metadata.ino(),
        mode: metadata.mode(),
        owner: (metadata.uid(), metadata.gid()),
        links: metadata.nlink(),
        bytes: metadata.len(),
        modified: (metadata.mtime(), metadata.mtime_nsec()),
        changed: (metadata.ctime(), metadata.ctime_nsec()),
        content_sha256: metadata
            .is_file()
            .then(|| hash(&std::fs::read(path).unwrap())),
    });
    if metadata.is_dir() {
        let mut children = std::fs::read_dir(path)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect::<Vec<_>>();
        children.sort();
        for child in children {
            tree_entries(&child, entries);
        }
    }
}
fn snapshot(roots: &[PathBuf]) -> Vec<TreeEntry> {
    let mut entries = Vec::new();
    for root in roots {
        tree_entries(root, &mut entries);
    }
    entries
}

/// Restores only the original modes of this fixture's own user tree on drop.
struct FrozenTree {
    roots: Vec<PathBuf>,
    original: Vec<(PathBuf, u32)>,
    before: Vec<TreeEntry>,
}
impl FrozenTree {
    fn freeze(roots: Vec<PathBuf>) -> Self {
        let original = snapshot(&roots)
            .into_iter()
            .map(|entry| (entry.path, entry.mode & 0o7777))
            .collect::<Vec<_>>();
        for (path, _) in &original {
            let mode = if path.is_dir() { 0o500 } else { 0o400 };
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
        }
        let before = snapshot(&roots);
        assert!(before.iter().all(|entry| entry.mode & 0o222 == 0));
        Self {
            roots,
            original,
            before,
        }
    }
}
impl Drop for FrozenTree {
    fn drop(&mut self) {
        for (path, mode) in &self.original {
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(*mode));
        }
    }
}

#[derive(Clone)]
struct OwnerBinding {
    scope: IntegrationScope,
    task: OfficeTaskRef,
    state: AppStateIdentity,
    /// `None` mirrors the actual Native call, as the current turn binding does.
    call: Option<String>,
}
fn resolver(binding: OwnerBinding) -> OfficeToolOwnerResolver {
    Arc::new(move |ctx| {
        Ok(OfficeNativeToolOwner {
            scope: binding.scope.clone(),
            task: binding.task.clone(),
            state_identity: binding.state.clone(),
            native_call_id: match &binding.call {
                Some(call) => call.clone(),
                None => ctx
                    .tool_call_id
                    .clone()
                    .context("OFFICE_NATIVE_CALL_ID_REQUIRED")?,
            },
            operation_id: "caller-cannot-choose-action-identity".into(),
        })
    })
}

/// Drop order matters: restore modes first, then the fixture, then its storage.
struct Harness {
    frozen: Option<FrozenTree>,
    base: Fixture,
    provider: Arc<CountingProvider>,
    root: PathBuf,
    workspace: PathBuf,
    user_source: PathBuf,
    components: PathBuf,
    _storage: tempfile::TempDir,
}
impl Harness {
    fn new(enabled: bool, accepted_turn: bool) -> Self {
        let provider = Arc::new(CountingProvider::default());
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let parent = PrivateDirectory::open_existing(&root).unwrap();
        parent.create_private_child(OsStr::new("profile")).unwrap();
        parent
            .create_private_child(OsStr::new("workspace"))
            .unwrap();
        let profile = root.join("profile");
        let workspace = root.join("workspace");
        // Client storage stays in this fixture, not in the account's real profile.
        let storage = tempfile::tempdir().unwrap();
        let owner = Arc::new(
            kcoder_config::create_private_temp_dir_in(storage.path(), "office-preflight").unwrap(),
        );
        let services =
            kcoder_engine::WorkspaceRuntimeServices::new(&workspace, "group-chat-office-preflight")
                .with_private_client_storage(owner);
        // Training mode disables the Provider prewarm so the count covers reads only.
        let settings = kcoder_config::Settings {
            history_enabled: false,
            training_mode: true,
            ..crate::test_fixtures::settings_with_default_provider()
        };
        let engine = QueryEngine::try_new_for_client_with_services(
            provider.clone(),
            kcoder_state::AppState::new(&workspace),
            ToolRegistry::new(),
            kcoder_permissions::PermissionEngine::from_settings(&settings),
            settings,
            kcoder_memory::MemoryManager::global_only(kcoder_memory::MemoryStore::empty()),
            kcoder_skills::SkillRegistry::empty(),
            Arc::new(kcoder_tools::DenyAllUserQuestioner),
            workspace.clone(),
            Some(true),
            services,
        )
        .unwrap()
        .with_settings_persistence_path(profile.join("settings.json"))
        .with_studio_work_mode(Some(StudioWorkMode::Kworker))
        .with_client_presentation(Some(ClientPresentationV1 {
            version: 1,
            studio_work_mode: Some(StudioWorkMode::Kworker),
            inline_widgets: true,
            isolated_widgets: false,
        }));
        engine.settings.write().unwrap().integrations.office.enabled = enabled;
        let context = NativeIntegrationContext::capture(
            &profile,
            &workspace,
            "group-chat-office-preflight",
            "config-1",
        )
        .unwrap();
        let task = OfficeTaskRef {
            thread_id: engine.session_id(),
            turn_id: "accepted-native-turn".into(),
            run_id: None,
        };
        assert!(
            engine
                .session_storage_dir_for(&task.thread_id)
                .starts_with(storage.path())
        );
        if accepted_turn {
            seed_accepted_turn(&engine, &task);
        }
        // The read path never starts Node. This entry only satisfies installed
        // path construction, so nothing here is evidence about the generator.
        let components = root.join("office-components");
        std::fs::create_dir_all(components.join("src")).unwrap();
        std::fs::write(components.join("src/cli.mjs"), b"").unwrap();
        // Ordinary user material that no read has any reason to touch.
        let user_source = root.join("user-source");
        std::fs::create_dir_all(workspace.join("materials")).unwrap();
        std::fs::create_dir_all(workspace.join("src/nested")).unwrap();
        std::fs::create_dir_all(&user_source).unwrap();
        std::fs::write(workspace.join("README.md"), "用户工作区说明\n").unwrap();
        std::fs::write(workspace.join("src/nested/lib.rs"), "pub fn owned() {}\n").unwrap();
        std::fs::write(user_source.join("notes.txt"), "外部用户来源\n").unwrap();
        Self {
            frozen: None,
            base: Fixture {
                _temp: temp,
                context,
                engine,
                task,
            },
            provider,
            root,
            workspace,
            user_source,
            components,
            _storage: storage,
        }
    }
    fn owner(&self) -> OwnerBinding {
        OwnerBinding {
            scope: self.base.context.scope().clone(),
            task: self.base.task.clone(),
            state: self.base.engine.state.inspection_identity(),
            call: None,
        }
    }
    fn file_assets(&self) -> NativeOfficeFileAssets {
        NativeOfficeFileAssets::capture(
            &self.base.context,
            &self.base.engine,
            Arc::new(NativeOfficeTransfers::default()),
            None,
        )
        .unwrap()
    }
    fn request(&self, operation: &str, payload: Value) -> IntegrationRequest {
        IntegrationRequest {
            contract_version: IntegrationContractVersion::ParallelV1,
            request_id: format!("office-preflight-{}", uuid::Uuid::new_v4()),
            scope: self.base.context.scope().clone(),
            operation_id: Some(operation.into()),
            expected_revision: None,
            timeout_ms: 30_000,
            cancellation_ref: None,
            payload: payload.as_object().cloned().unwrap_or_default(),
        }
    }
    /// Write a real user file, then accept it through the real owned upload and
    /// finish path. No path or receipt is forged, and the staged copy is closed.
    fn accept_user_file(&self, operation: &str, bytes: &[u8]) -> OfficeMaterialReceipt {
        let source = self.workspace.join("materials").join(MATERIAL);
        std::fs::write(&source, bytes).unwrap();
        let bytes = std::fs::read(&source).unwrap();
        let mut staged = AttachmentDirectories::default();
        let start = attachment_upload_start(
            &self.base.engine.session_id(),
            &serde_json::from_value(json!({"filename":MATERIAL,"size":bytes.len()})).unwrap(),
            &mut staged,
        )
        .unwrap();
        for (index, chunk) in bytes.chunks(512 * 1024).enumerate() {
            attachment_upload_chunk(
                &serde_json::from_value(json!({
                    "upload_id":start.upload_id,
                    "index":index,
                    "content_base64":STANDARD.encode(chunk),
                }))
                .unwrap(),
                &mut staged,
            )
            .unwrap();
        }
        let actual = attachment_upload_finish(
            &serde_json::from_value(json!({"upload_id":start.upload_id})).unwrap(),
            &mut staged,
        )
        .unwrap();
        let assets = self.file_assets();
        let request = self.request(
            operation,
            json!({
                "filename":MATERIAL,
                "mediaType":"text/plain",
                "expectedBytes":bytes.len(),
                "expectedSha256":hash(&bytes),
            }),
        );
        let cancel = CancellationToken::new();
        let prepared = assets
            .prepare_finished_input(&self.base.context, &staged, &actual, &request, &cancel)
            .unwrap();
        assets
            .commit_finished_input(&self.base.context, prepared, &cancel)
            .unwrap()
    }
    fn session(
        &self,
        owner: OwnerBinding,
        assets: Option<Arc<dyn NativeOfficeAssets>>,
    ) -> Result<NativeOfficeLazySession> {
        NativeOfficeLazySession::for_current_turn(
            &self.base.context,
            &self.base.engine,
            NativeOfficeInstalledPaths::from_native_installation(
                &std::env::current_exe().unwrap(),
                &self.components,
            )?,
            NativeOfficeProviders {
                tasks: Some(Arc::new(NativeOfficeAcceptedTurnAuthority)),
                assets,
                ..Default::default()
            },
            SOURCE_REVISION.into(),
            resolver(owner),
        )
    }
    fn real_session(&self) -> NativeOfficeLazySession {
        self.session(self.owner(), Some(Arc::new(self.file_assets())))
            .unwrap()
    }
    fn probed(
        &self,
        owner: OwnerBinding,
        mode: HostRead,
    ) -> (NativeOfficeLazySession, Arc<HostReadProbe>) {
        let probe = Arc::new(HostReadProbe {
            inner: self.file_assets(),
            mode,
            entered: AtomicUsize::new(0),
        });
        (self.session(owner, Some(probe.clone())).unwrap(), probe)
    }
    fn context(&self, call: &str) -> ToolContext {
        ToolContext::new(self.base.engine.state.clone()).with_tool_call_id(call)
    }
    fn freeze(&mut self) {
        assert!(self.frozen.is_none());
        self.frozen = Some(FrozenTree::freeze(vec![
            self.workspace.clone(),
            self.user_source.clone(),
        ]));
    }
    /// Revocation evidence, read side only: `NativeIdentity::disable` exists only
    /// in test builds and production has no writer. It stores a real record that
    /// the unchanged read guards then observe.
    fn revoke_stored_identity(&self) {
        let profile = PrivateDirectory::open_existing(&self.root.join("profile")).unwrap();
        let mut global = self.base.context.scope().clone();
        global.workspace_id = IntegrationNullable::Null;
        let identity = NativeIdentity::observe(&profile, &global)
            .unwrap()
            .expect("native identity exists");
        let before = identity.snapshot(&profile).unwrap();
        identity
            .disable(
                &profile,
                "group-chat-office-preflight-revocation",
                before.revision,
                1_000,
            )
            .unwrap();
        drop(identity);
        let reopened = NativeIdentity::observe(&profile, &global)
            .unwrap()
            .expect("native identity exists");
        assert!(!reopened.snapshot(&profile).unwrap().enabled);
    }
    /// Every test ends here, including tests whose reads were denied or cancelled.
    fn assert_no_model_call_or_user_write(&self) {
        assert_eq!(self.provider.0.load(Ordering::SeqCst), 0);
        let frozen = self.frozen.as_ref().expect("user tree is frozen");
        assert_eq!(snapshot(&frozen.roots), frozen.before);
    }
}

fn office_read(session: &NativeOfficeLazySession) -> Arc<dyn Tool> {
    session.registry().unwrap().get("OfficeRead").unwrap()
}
fn read_request(id: &str, cursor: Option<&str>, limit: usize) -> Value {
    json!({"reference":{"id":id,"revision":1},"cursor":cursor,"limit":limit})
}
fn execution_code<T: std::fmt::Debug>(result: Result<T, ToolError>) -> String {
    match result {
        Err(ToolError::Execution(code)) => code,
        other => panic!("expected an execution failure, got {other:?}"),
    }
}
fn output_json(output: ToolOutput) -> (String, Value) {
    let [ContentBlock::Text { text }] = output.content.as_slice() else {
        panic!("OfficeRead returns exactly one text block");
    };
    (text.clone(), serde_json::from_str(text).unwrap())
}
/// Internal cause of a denial raised before the backend is built. The public tool
/// error intentionally collapses several of these causes.
fn denial_cause(session: &NativeOfficeLazySession, ctx: &ToolContext) -> String {
    session
        .inner
        .backend(ctx, "OfficeRead", false)
        .err()
        .expect("this binding must be denied")
        .to_string()
}
/// Proves the fixture is otherwise valid, so a later denial comes from the
/// changed fact alone and not from a broken setup.
async fn assert_reaches_host_boundary(
    harness: &Harness,
    tool: &Arc<dyn Tool>,
    probe: &HostReadProbe,
    id: &str,
) {
    let before = probe.entered();
    let result = tool
        .call(read_request(id, None, 1), &harness.context("control-call"))
        .await;
    assert_eq!(execution_code(result), "OFFICE_INPUT_PROVIDER_UNAVAILABLE");
    assert_eq!(probe.entered(), before + 1);
}

#[test]
fn snapshot_detects_content_identity_and_mode_changes() {
    let harness = Harness::new(true, true);
    let roots = vec![harness.workspace.clone()];
    let file = harness.workspace.join("README.md");
    let original = snapshot(&roots);
    assert_eq!(snapshot(&roots), original, "observation itself is stable");
    // Same length and restored mtime still differ by content and ctime.
    let times = std::fs::metadata(&file).unwrap().modified().unwrap();
    let mut bytes = std::fs::read(&file).unwrap();
    bytes[0] ^= 1;
    std::fs::write(&file, &bytes).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&file)
        .unwrap()
        .set_modified(times)
        .unwrap();
    assert_ne!(snapshot(&roots), original);
    let edited = snapshot(&roots);
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o640)).unwrap();
    assert_ne!(snapshot(&roots), edited);
    let moded = snapshot(&roots);
    // A replacement with identical bytes and mode changes the inode.
    let replacement = harness.workspace.join("replacement");
    std::fs::write(&replacement, &bytes).unwrap();
    std::fs::set_permissions(&replacement, std::fs::Permissions::from_mode(0o640)).unwrap();
    std::fs::rename(&replacement, &file).unwrap();
    assert_ne!(snapshot(&roots), moded);
}

#[tokio::test]
async fn read_only_call_never_initializes_a_missing_store() {
    let mut harness = Harness::new(true, true);
    harness.freeze();
    let (session, probe) = harness.probed(harness.owner(), HostRead::Boundary);
    let tool = office_read(&session);
    assert!(!harness.base.namespace_exists());
    let ctx = harness.context("read-before-store");
    let result = tool
        .call(read_request("input-never-accepted", None, 1), &ctx)
        .await;
    assert_eq!(execution_code(result), "OFFICE_NATIVE_STORE_UNCONFIRMED");
    assert!(!harness.base.namespace_exists());
    assert_eq!(probe.entered(), 0);
    harness.assert_no_model_call_or_user_write();
}

#[tokio::test]
async fn stale_and_unknown_inputs_are_rejected_before_the_host_reader() {
    let mut harness = Harness::new(true, true);
    let material = unicode_material();
    let receipt = harness.accept_user_file("accept-stale-case", &material);
    harness.freeze();
    let (session, probe) = harness.probed(harness.owner(), HostRead::Boundary);
    let tool = office_read(&session);
    assert_reaches_host_boundary(&harness, &tool, &probe, &receipt.input_id).await;
    let entered = probe.entered();
    let ctx = harness.context("stale-call");

    let stale = json!({"reference":{"id":receipt.input_id,"revision":2}});
    assert!(matches!(
        tool.call(stale, &ctx).await,
        Err(ToolError::InvalidInput(_))
    ));
    // The tool schema is not the only guard: the backend rejects it independently.
    let backend = session.tool_backend().unwrap();
    let stale = OfficeArtifactRef {
        id: receipt.input_id.clone(),
        revision: 2,
    };
    assert_eq!(
        execution_code(backend.read_input(stale, None, 1, &ctx).await),
        "OFFICE_INVALID_INPUT"
    );
    // Current source identity refuses the same stale revision against the store.
    let error = harness
        .file_assets()
        .validate_sources(
            &harness.base.context,
            &harness.request("stale-source", json!({})),
            &[AgentResourceRef {
                kind: "input".into(),
                id: receipt.input_id.clone(),
                revision: "2".into(),
            }],
            &CancellationToken::new(),
        )
        .await
        .err()
        .unwrap();
    assert_eq!(error.to_string(), "OFFICE_INPUT_REVISION_MISMATCH");
    let unknown = tool
        .call(read_request("input-unknown", None, 1), &ctx)
        .await;
    assert_eq!(execution_code(unknown), "OFFICE_INPUT_NOT_FOUND");
    assert_eq!(probe.entered(), entered);
    harness.assert_no_model_call_or_user_write();
}

#[tokio::test]
async fn foreign_input_context_state_and_call_bindings_are_rejected() {
    let mut harness = Harness::new(true, true);
    let receipt = harness.accept_user_file("accept-owner-case", &unicode_material());
    harness.freeze();
    let mut foreign = Harness::new(true, true);
    let foreign_receipt = foreign.accept_user_file("accept-foreign-case", &unicode_material());
    foreign.freeze();
    assert_ne!(foreign_receipt.input_id, receipt.input_id);

    let (session, probe) = harness.probed(harness.owner(), HostRead::Boundary);
    let tool = office_read(&session);
    assert_reaches_host_boundary(&harness, &tool, &probe, &receipt.input_id).await;
    let entered = probe.entered();
    let input = read_request(&receipt.input_id, None, 1);

    // Another owner's real accepted input does not exist in this owner's store.
    let result = tool
        .call(
            read_request(&foreign_receipt.input_id, None, 1),
            &harness.context("foreign-input"),
        )
        .await;
    assert_eq!(execution_code(result), "OFFICE_INPUT_NOT_FOUND");

    // Calls carrying a state this turn does not own: same workspace, or foreign.
    for state in [
        kcoder_state::AppState::new(&harness.workspace),
        foreign.base.engine.state.clone(),
    ] {
        let ctx = ToolContext::new(state).with_tool_call_id("foreign-state");
        assert_eq!(
            denial_cause(&session, &ctx),
            "OFFICE_NATIVE_CALL_OWNER_MISMATCH"
        );
        assert_eq!(
            execution_code(tool.call(input.clone(), &ctx).await),
            "OFFICE_NATIVE_CALL_OWNER_MISMATCH"
        );
    }
    assert_eq!(probe.entered(), entered);

    // Each mutated owner fact is rejected even though the Native call itself is valid.
    let mut scope = harness.owner();
    scope.scope = foreign.base.context.scope().clone();
    let mut state = harness.owner();
    state.state = foreign.base.engine.state.inspection_identity();
    let mut call = harness.owner();
    call.call = Some("another-native-call".into());
    let mut thread = harness.owner();
    thread.task = foreign.base.task.clone();
    for (binding, cause, public) in [
        (
            scope,
            "INTEGRATION_SCOPE_MISMATCH",
            "OFFICE_OPERATION_FAILED",
        ),
        (
            state,
            "OFFICE_NATIVE_CALL_OWNER_MISMATCH",
            "OFFICE_NATIVE_CALL_OWNER_MISMATCH",
        ),
        (
            call,
            "OFFICE_NATIVE_CALL_OWNER_MISMATCH",
            "OFFICE_NATIVE_CALL_OWNER_MISMATCH",
        ),
        (
            thread,
            "OFFICE_NATIVE_CALL_OWNER_MISMATCH",
            "OFFICE_NATIVE_CALL_OWNER_MISMATCH",
        ),
    ] {
        let (mutated, probe) = harness.probed(binding, HostRead::Boundary);
        let ctx = harness.context("mutated-owner");
        assert_eq!(denial_cause(&mutated, &ctx), cause);
        let result = office_read(&mutated).call(input.clone(), &ctx).await;
        assert_eq!(execution_code(result), public);
        assert_eq!(probe.entered(), 0);
    }

    // A context without a Native call has no binding to resolve.
    let unbound = ToolContext::new(harness.base.engine.state.clone());
    assert_eq!(
        denial_cause(&session, &unbound),
        "OFFICE_NATIVE_CALL_ID_REQUIRED"
    );
    assert_eq!(probe.entered(), entered);
    harness.assert_no_model_call_or_user_write();
    foreign.assert_no_model_call_or_user_write();
}

#[tokio::test]
async fn stored_identity_revocation_rejects_captured_authority_before_worker_launch() {
    let mut harness = Harness::new(true, true);
    let receipt = harness.accept_user_file("accept-revoked-case", &unicode_material());
    harness.freeze();
    let (session, probe) = harness.probed(harness.owner(), HostRead::Boundary);
    let tool = office_read(&session);
    assert_reaches_host_boundary(&harness, &tool, &probe, &receipt.input_id).await;
    let entered = probe.entered();

    harness.revoke_stored_identity();

    let ctx = harness.context("revoked-call");
    assert_eq!(denial_cause(&session, &ctx), "INTEGRATION_IDENTITY_REVOKED");
    let result = tool
        .call(read_request(&receipt.input_id, None, 1), &ctx)
        .await;
    assert_eq!(execution_code(result), "OFFICE_OPERATION_FAILED");
    assert_eq!(probe.entered(), entered);
    assert!(session.registry().is_err());
    assert!(
        NativeOfficeFileAssets::capture(
            &harness.base.context,
            &harness.base.engine,
            Arc::new(NativeOfficeTransfers::default()),
            None,
        )
        .is_err()
    );
    harness.assert_no_model_call_or_user_write();
}

#[tokio::test]
async fn missing_accepted_task_fails_before_worker_launch() {
    // No attempt ledger at all, although the material itself is accepted.
    let mut unaccepted = Harness::new(true, false);
    let receipt = unaccepted.accept_user_file("accept-no-ledger", &unicode_material());
    unaccepted.freeze();
    let (session, probe) = unaccepted.probed(unaccepted.owner(), HostRead::Boundary);
    let ctx = unaccepted.context("no-ledger");
    assert_eq!(denial_cause(&session, &ctx), "OFFICE_NATIVE_TASK_NOT_FOUND");
    let result = office_read(&session)
        .call(read_request(&receipt.input_id, None, 1), &ctx)
        .await;
    assert_eq!(execution_code(result), "OFFICE_OPERATION_FAILED");
    assert_eq!(probe.entered(), 0);
    unaccepted.assert_no_model_call_or_user_write();

    // A real ledger that holds some other turn, and a run this authority cannot prove.
    let mut harness = Harness::new(true, true);
    let receipt = harness.accept_user_file("accept-other-turn", &unicode_material());
    harness.freeze();
    let (control, probe) = harness.probed(harness.owner(), HostRead::Boundary);
    assert_reaches_host_boundary(&harness, &office_read(&control), &probe, &receipt.input_id).await;
    let mut guessed = harness.owner();
    guessed.task.turn_id = "guessed-turn".into();
    let mut run = harness.owner();
    run.task.run_id = Some("unproven-run".into());
    for (binding, cause) in [
        (guessed, "OFFICE_NATIVE_TASK_NOT_FOUND"),
        (run, "OFFICE_NATIVE_TASK_PROVIDER_UNAVAILABLE"),
    ] {
        let (session, probe) = harness.probed(binding, HostRead::Boundary);
        let ctx = harness.context("unaccepted-task");
        assert_eq!(denial_cause(&session, &ctx), cause);
        let result = office_read(&session)
            .call(read_request(&receipt.input_id, None, 1), &ctx)
            .await;
        assert_eq!(execution_code(result), "OFFICE_OPERATION_FAILED");
        assert_eq!(probe.entered(), 0);
    }
    harness.assert_no_model_call_or_user_write();
}

#[tokio::test]
async fn disabled_or_changed_settings_fail_before_worker_launch() {
    // Disabled at capture: no tool is registered and no backend can be built.
    let disabled = Harness::new(false, true);
    let session = disabled.session(disabled.owner(), None).unwrap();
    assert!(session.registry().unwrap().get("OfficeRead").is_none());
    assert_eq!(
        session.tool_backend().err().unwrap().to_string(),
        "OFFICE_DISABLED"
    );

    // Disabled after an already registered tool was handed to the turn.
    let mut harness = Harness::new(true, true);
    let receipt = harness.accept_user_file("accept-settings-case", &unicode_material());
    harness.freeze();
    let (session, probe) = harness.probed(harness.owner(), HostRead::Boundary);
    let tool = office_read(&session);
    assert_reaches_host_boundary(&harness, &tool, &probe, &receipt.input_id).await;
    let entered = probe.entered();
    let input = read_request(&receipt.input_id, None, 1);
    let office = |change: &dyn Fn(&mut kcoder_config::integrations::office::OfficeSettings)| {
        change(
            &mut harness
                .base
                .engine
                .settings
                .write()
                .unwrap()
                .integrations
                .office,
        );
    };
    office(&|settings| settings.enabled = false);
    let ctx = harness.context("disabled-call");
    assert_eq!(denial_cause(&session, &ctx), "OFFICE_DISABLED");
    let result = tool.call(input.clone(), &ctx).await;
    assert_eq!(execution_code(result), "OFFICE_DISABLED");
    assert!(session.registry().unwrap().names().is_empty());
    assert_eq!(probe.entered(), entered);

    // Enabled again, but no longer the settings this composition was bound to.
    office(&|settings| {
        settings.enabled = true;
        settings.max_output_bytes -= 1;
    });
    let ctx = harness.context("changed-settings-call");
    let result = tool.call(input, &ctx).await;
    assert_eq!(execution_code(result), "OFFICE_SCOPE_CHANGED");
    assert_eq!(probe.entered(), entered);
    harness.assert_no_model_call_or_user_write();
}

#[tokio::test]
async fn pre_start_cancellation_never_launches_a_worker() {
    let mut harness = Harness::new(true, true);
    let receipt = harness.accept_user_file("accept-cancel-case", &unicode_material());
    harness.freeze();
    let id = receipt.input_id.as_str();
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    let ctx = harness
        .context("cancelled-call")
        .with_abort_token(cancelled);

    let (session, probe) = harness.probed(harness.owner(), HostRead::Boundary);
    let tool = office_read(&session);
    assert!(matches!(
        tool.call(read_request(id, None, 1), &ctx).await,
        Err(ToolError::Aborted)
    ));
    // Bypassing the tool's own check still stops at the lazy backend.
    let reference = OfficeArtifactRef {
        id: id.into(),
        revision: 1,
    };
    let backend = session.tool_backend().unwrap();
    assert_eq!(
        execution_code(backend.read_input(reference, None, 1, &ctx).await),
        "OFFICE_CANCELLED"
    );
    assert_eq!(probe.entered(), 0);

    // Cancellation after every earlier check, inside the real host read itself.
    let token = CancellationToken::new();
    let (session, probe) = harness.probed(harness.owner(), HostRead::CancelThenRead(token.clone()));
    let ctx = harness.context("host-cancel-call").with_abort_token(token);
    let result = office_read(&session)
        .call(read_request(id, None, 1), &ctx)
        .await;
    assert_eq!(execution_code(result), "OFFICE_CANCELLED");
    assert_eq!(probe.entered(), 1);
    assert!(owned_read_workspaces(id).is_empty());
    harness.assert_no_model_call_or_user_write();
}

/// The selected program must be the fresh CLI, never this test harness. A missing
/// selection fails here instead of skipping or silently executing the harness.
fn selected_reader() -> PathBuf {
    let selected = std::env::var_os(READER_BINARY)
        .unwrap_or_else(|| panic!("{READER_BINARY} must select a fresh CLI; this is not a skip"));
    let selected = Path::new(&selected).canonicalize().unwrap();
    assert!(selected.is_file());
    assert_ne!(
        selected,
        std::env::current_exe().unwrap().canonicalize().unwrap(),
        "the test harness does not handle the worker flag"
    );
    selected
}

/// This parent's owned read workspaces for one input, by their real owner marker.
/// Unreadable peer directories simply do not match.
fn owned_read_workspaces(input_id: &str) -> Vec<PathBuf> {
    std::fs::read_dir(std::env::temp_dir())
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("kcoder-office-read-")
        })
        .filter_map(|entry| {
            let bytes = std::fs::read(entry.path().join("owner.json")).ok()?;
            let owner: Value = serde_json::from_slice(&bytes).ok()?;
            (owner["owner"] == "office-read-worker-v1"
                && owner["parentPid"] == std::process::id()
                && owner["inputId"] == input_id)
                .then(|| entry.path())
        })
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ProcessIdentity {
    pid: u32,
    start_ticks: u64,
}
fn process_stat(pid: u32) -> Option<(char, u64)> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // Fields follow the parenthesized command; state is field 3, start time is 22.
    let (_, fields) = stat.rsplit_once(')')?;
    let mut fields = fields.split_whitespace();
    let state = fields.next()?.chars().next()?;
    Some((state, fields.nth(18)?.parse().ok()?))
}
fn live_identity(pid: u32) -> Option<ProcessIdentity> {
    let (state, start_ticks) = process_stat(pid)?;
    (!matches!(state, 'Z' | 'X')).then_some(ProcessIdentity { pid, start_ticks })
}
fn has_exited(process: ProcessIdentity) -> bool {
    process_stat(process.pid)
        .is_none_or(|(state, start)| start != process.start_ticks || matches!(state, 'Z' | 'X'))
}
fn child_pids(pid: u32) -> Vec<u32> {
    std::fs::read_dir(format!("/proc/{pid}/task"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|task| std::fs::read_to_string(task.path().join("children")).ok())
        .flat_map(|children| {
            children
                .split_whitespace()
                .filter_map(|child| child.parse().ok())
                .collect::<Vec<u32>>()
        })
        .collect()
}
fn command_line(pid: u32) -> Vec<String> {
    let bytes = std::fs::read(format!("/proc/{pid}/cmdline")).unwrap_or_default();
    bytes
        .split(|byte| *byte == 0)
        .filter(|argument| !argument.is_empty())
        .map(|argument| String::from_utf8_lossy(argument).into_owned())
        .collect()
}
/// Exact binary and owned workspace, so a child of a concurrent test never matches.
fn runs_in(pid: u32, program: &Path, workspace: &Path) -> bool {
    std::fs::read_link(format!("/proc/{pid}/exe")).is_ok_and(|exe| exe == program)
        && std::fs::read_link(format!("/proc/{pid}/cwd")).is_ok_and(|cwd| cwd == workspace)
}

#[derive(Debug)]
struct ObservedWorkerTree {
    workspace: PathBuf,
    owner: ProcessIdentity,
    worker: ProcessIdentity,
}
/// Walk only this process's own children, confirming each by the owner marker,
/// exact binary, private working directory, argv and start identity.
fn observed_worker_tree(input_id: &str, program: &Path) -> Option<ObservedWorkerTree> {
    let parent = std::process::id();
    let program_arg = program.to_string_lossy().into_owned();
    for marked in owned_read_workspaces(input_id) {
        let workspace = marked.canonicalize().ok()?;
        for owner_pid in child_pids(parent) {
            let owner_argv = [
                program_arg.clone(),
                INTERNAL_COMMAND_OWNER_V1.to_owned(),
                parent.to_string(),
                program_arg.clone(),
                READ_WORKER_FLAG.to_owned(),
            ];
            if command_line(owner_pid) != owner_argv || !runs_in(owner_pid, program, &workspace) {
                continue;
            }
            for worker_pid in child_pids(owner_pid) {
                let worker_argv = [program_arg.clone(), READ_WORKER_FLAG.to_owned()];
                if command_line(worker_pid) != worker_argv
                    || !runs_in(worker_pid, program, &workspace)
                {
                    continue;
                }
                let (Some(owner), Some(worker)) =
                    (live_identity(owner_pid), live_identity(worker_pid))
                else {
                    continue;
                };
                return Some(ObservedWorkerTree {
                    workspace,
                    owner,
                    worker,
                });
            }
        }
    }
    None
}

async fn read_every_page(
    harness: &Harness,
    tool: &Arc<dyn Tool>,
    id: &str,
    expected_sha256: &str,
    prefix: &str,
) -> (String, usize) {
    let mut text = String::new();
    let mut cursor: Option<String> = None;
    let mut seen_cursors = std::collections::HashSet::new();
    let mut next_index = 0;
    for pages in 1..=MAX_FIXTURE_PAGES {
        // Each page is its own Native call under the same accepted turn.
        let ctx = harness.context(&format!("{prefix}-{pages}"));
        let output = tool
            .call(read_request(id, cursor.as_deref(), 2), &ctx)
            .await
            .unwrap();
        let (raw, page) = output_json(output);
        assert!(
            !raw.contains(harness.root.to_string_lossy().as_ref()),
            "model-visible output must not contain native paths"
        );
        assert_eq!(page["reference"], json!({"id":id,"revision":1}));
        assert_eq!(page["sha256"], expected_sha256);
        assert_eq!(page["untrustedSourceData"], true);
        assert_eq!(page["ocrPerformed"], false);
        let chunks = page["chunks"].as_array().unwrap();
        assert!((1..=2).contains(&chunks.len()));
        for chunk in chunks {
            assert_eq!(chunk["index"], next_index);
            next_index += 1;
            text.push_str(chunk["text"].as_str().unwrap());
        }
        if page["complete"] == true {
            assert_eq!(page["nextCursor"], Value::Null);
            assert_eq!(page["omittedChunks"], 0);
            return (text, pages);
        }
        // A repeated or non-advancing cursor fails here rather than spinning.
        let next = page["nextCursor"].as_str().unwrap().to_owned();
        let position: Value = serde_json::from_str(&next).unwrap();
        assert_eq!(position["index"], next_index, "cursor must follow the page");
        assert!(seen_cursors.insert(next.clone()), "repeated cursor: {next}");
        cursor = Some(next);
    }
    panic!("no complete read within {MAX_FIXTURE_PAGES} pages at chunk {next_index}");
}

#[tokio::test]
#[ignore = "requires explicitly selected fresh CLI; execute with --ignored"]
async fn actual_worker_pages_exact_accepted_material_from_a_frozen_workspace() {
    selected_reader();
    let mut harness = Harness::new(true, true);
    let material = unicode_material();
    let receipt = harness.accept_user_file("accept-positive-case", &material);
    assert_eq!(receipt.sha256, hash(&material));
    harness.freeze();
    let session = harness.real_session();
    let tool = office_read(&session);
    let (text, pages) =
        read_every_page(&harness, &tool, &receipt.input_id, &receipt.sha256, "page").await;
    assert!(pages >= 2, "material must exercise real pagination");
    assert!(text.starts_with(OPENING) && text.ends_with(CLOSING));
    assert_eq!(text.as_bytes(), material);
    drop(session);

    // A fresh connection owner reopens the same durable accepted source.
    let reopened = harness.real_session();
    assert!(reopened.inner.composition.lock().unwrap().is_none());
    let tool = office_read(&reopened);
    let (again, _) =
        read_every_page(&harness, &tool, &receipt.input_id, &receipt.sha256, "again").await;
    assert_eq!(again.as_bytes(), material);
    let composition = reopened
        .inner
        .composition
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .clone();
    let (stored, bytes) = composition
        .service()
        .store
        .read_stored_input(&receipt.input_id, 1024 * 1024, || true)
        .unwrap()
        .expect("accepted material is held by the Office store");
    assert_eq!(bytes, material);
    assert_eq!(stored.status, "accepted");
    assert_eq!(stored.sha256.as_deref(), Some(receipt.sha256.as_str()));
    assert_eq!(stored.metadata.filename, MATERIAL);
    assert_eq!(
        stored.owner,
        IntegrationOwner::from(harness.base.context.scope())
    );
    let identities = harness
        .file_assets()
        .validate_sources(
            &harness.base.context,
            &harness.request("reopen-source", json!({})),
            &[AgentResourceRef {
                kind: "input".into(),
                id: receipt.input_id.clone(),
                revision: "1".into(),
            }],
            &CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(identities[0].sha256, hash(&material));
    let source = harness.workspace.join("materials").join(MATERIAL);
    assert_eq!(std::fs::read(source).unwrap(), material);
    assert!(owned_read_workspaces(&receipt.input_id).is_empty());
    harness.assert_no_model_call_or_user_write();
}

/// Every write that the frozen modes must stop for an account without DAC override.
fn assert_user_tree_rejects_writes(harness: &Harness) {
    let existing = harness.workspace.join("materials").join(MATERIAL);
    let outside = harness.user_source.join("notes.txt");
    let denied = |label: &str, result: std::io::Result<()>| {
        assert_eq!(
            result.err().map(|error| error.kind()),
            Some(ErrorKind::PermissionDenied),
            "{label} must be refused; this test needs an account without DAC override"
        );
    };
    for directory in [
        &harness.workspace,
        &harness.workspace.join("materials"),
        &harness.workspace.join("src/nested"),
        &harness.user_source,
    ] {
        let created = directory.join("preflight-created");
        denied(
            "creating a file",
            std::fs::File::create(&created).map(|_| ()),
        );
        denied("creating a directory", std::fs::create_dir(&created));
    }
    for file in [&existing, &outside] {
        let open = std::fs::File::options().write(true).open(file);
        denied("overwriting a file", open.map(|_| ()));
        denied("removing a file", std::fs::remove_file(file));
        denied(
            "renaming a file",
            std::fs::rename(file, file.with_extension("moved")),
        );
    }
}

#[tokio::test]
#[ignore = "requires explicitly selected fresh CLI and an ordinary non-root account; execute with --ignored"]
async fn ordinary_account_reads_while_protected_user_paths_stay_unwritable() {
    selected_reader();
    assert_ne!(
        unsafe { libc::geteuid() },
        0,
        "root bypasses file modes, so this evidence requires an ordinary account"
    );
    let mut harness = Harness::new(true, true);
    let material = unicode_material();
    let receipt = harness.accept_user_file("accept-ordinary-case", &material);
    harness.freeze();
    assert_user_tree_rejects_writes(&harness);
    let session = harness.real_session();
    let (text, _) = read_every_page(
        &harness,
        &office_read(&session),
        &receipt.input_id,
        &receipt.sha256,
        "ordinary",
    )
    .await;
    assert_eq!(text.as_bytes(), material);
    assert_user_tree_rejects_writes(&harness);
    assert!(owned_read_workspaces(&receipt.input_id).is_empty());
    harness.assert_no_model_call_or_user_write();
}

#[tokio::test]
#[ignore = "requires explicitly selected fresh CLI; execute with --ignored"]
async fn actual_worker_rejects_invalid_and_foreign_cursors() {
    selected_reader();
    let mut harness = Harness::new(true, true);
    let receipt = harness.accept_user_file("accept-cursor-case", &unicode_material());
    let mut other_material = unicode_material();
    other_material.extend_from_slice("\n另一份同一所有者的材料".as_bytes());
    let other = harness.accept_user_file("accept-cursor-other", &other_material);
    harness.freeze();
    let mut foreign = Harness::new(true, true);
    let foreign_receipt = foreign.accept_user_file("accept-cursor-foreign", &unicode_material());
    foreign.freeze();
    let session = harness.real_session();
    let foreign_session = foreign.real_session();
    let tool = office_read(&session);

    let first_cursor = |value: ToolOutput| {
        output_json(value).1["nextCursor"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let valid = first_cursor(
        tool.call(
            read_request(&receipt.input_id, None, 1),
            &harness.context("cursor-valid"),
        )
        .await
        .unwrap(),
    );
    let same_owner = first_cursor(
        tool.call(
            read_request(&other.input_id, None, 1),
            &harness.context("cursor-other"),
        )
        .await
        .unwrap(),
    );
    let foreign_owner = first_cursor(
        office_read(&foreign_session)
            .call(
                read_request(&foreign_receipt.input_id, None, 1),
                &foreign.context("cursor-foreign"),
            )
            .await
            .unwrap(),
    );
    let forged = |field: &str, value: Value| {
        let mut cursor: Value = serde_json::from_str(&valid).unwrap();
        cursor[field] = value;
        cursor.to_string()
    };
    let foreign_scope: Value = serde_json::from_str(&foreign_owner).unwrap();
    for (index, cursor) in [
        "not a native cursor".to_owned(),
        same_owner,
        foreign_owner.clone(),
        forged("scopeSha256", foreign_scope["scopeSha256"].clone()),
        forged("sha256", json!("0".repeat(64))),
        forged("revision", json!(2)),
        forged("version", json!(2)),
        forged("index", json!(999_999)),
    ]
    .iter()
    .enumerate()
    {
        let ctx = harness.context(&format!("bad-cursor-{index}"));
        let result = tool
            .call(read_request(&receipt.input_id, Some(cursor), 1), &ctx)
            .await;
        assert_eq!(execution_code(result), "OFFICE_READ_FAILED", "{cursor}");
        assert!(owned_read_workspaces(&receipt.input_id).is_empty());
    }
    let oversized = "x".repeat(2049);
    let ctx = harness.context("oversized-cursor");
    let result = tool
        .call(read_request(&receipt.input_id, Some(&oversized), 1), &ctx)
        .await;
    assert!(matches!(result, Err(ToolError::InvalidInput(_))));

    // The original cursor still works, so the rejections came from the cursors.
    let output = tool
        .call(
            read_request(&receipt.input_id, Some(&valid), 1),
            &harness.context("cursor-control"),
        )
        .await
        .unwrap();
    assert_eq!(output_json(output).1["chunks"][0]["index"], 1);
    harness.assert_no_model_call_or_user_write();
    foreign.assert_no_model_call_or_user_write();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires explicitly selected fresh CLI; execute with --ignored"]
async fn cancellation_stops_the_observed_real_worker_tree() {
    let program = selected_reader();
    let mut harness = Harness::new(true, true);
    let line = "用于观察真实进程的大型材料。\n";
    let material = line.repeat(LARGE_MATERIAL_BYTES / line.len()).into_bytes();
    let receipt = harness.accept_user_file("accept-observed-cancel", &material);
    harness.freeze();
    let session = harness.real_session();
    let tool = office_read(&session);
    let token = CancellationToken::new();
    let ctx = harness
        .context("observed-cancel-call")
        .with_abort_token(token.clone());
    let input = read_request(&receipt.input_id, None, 1);

    let finished = Arc::new(AtomicBool::new(false));
    let call = tokio::spawn({
        let finished = finished.clone();
        async move {
            let result = tool.call(input, &ctx).await;
            finished.store(true, Ordering::SeqCst);
            result
        }
    });
    let observer = tokio::task::spawn_blocking({
        let finished = finished.clone();
        let input_id = receipt.input_id.clone();
        let token = token.clone();
        move || {
            let deadline = Instant::now() + Duration::from_secs(45);
            while Instant::now() < deadline && !finished.load(Ordering::SeqCst) {
                if let Some(tree) = observed_worker_tree(&input_id, &program) {
                    token.cancel();
                    return Some(tree);
                }
                std::thread::sleep(Duration::from_millis(1));
            }
            None
        }
    });
    let tree = observer.await.unwrap();
    let cancelled_at = Instant::now();
    let result = tokio::time::timeout(Duration::from_secs(65), call)
        .await
        .expect("a cancelled read returns within its bounded settlement")
        .unwrap();
    let returned_in = cancelled_at.elapsed();
    let Some(tree) = tree else {
        panic!("no real worker was observed, so this run proves nothing: {result:?}");
    };
    assert_ne!(tree.owner, tree.worker);
    assert!(
        returned_in < Duration::from_secs(10),
        "cancellation took {returned_in:?}"
    );
    let code = execution_code(result);
    // Unconfirmed cleanup is a valid product outcome that retains the workspace, but
    // it is not positive cleanup evidence. Report what was retained and fail. Nothing
    // here stops or removes the retained tree.
    assert_ne!(
        code,
        "OFFICE_CLEANUP_UNCONFIRMED",
        "cleanup unconfirmed: {tree:?}, owner_exited={}, worker_exited={}, owner_record_retained={}",
        has_exited(tree.owner),
        has_exited(tree.worker),
        tree.workspace.join("owner.json").is_file(),
    );
    assert_eq!(code, "OFFICE_CANCELLED", "observed tree: {tree:?}");
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline && !(has_exited(tree.owner) && has_exited(tree.worker)) {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(has_exited(tree.owner), "owner survived: {tree:?}");
    assert!(has_exited(tree.worker), "worker survived: {tree:?}");
    assert!(!tree.workspace.exists(), "temporary retained: {tree:?}");
    assert!(owned_read_workspaces(&receipt.input_id).is_empty());
    harness.assert_no_model_call_or_user_write();
    // Independent evidence for a `--nocapture` run: which real processes were stopped.
    println!(
        "group_chat_office_preflight observed_cancel owner_pid={} owner_start_ticks={} \
         worker_pid={} worker_start_ticks={} workspace={} exited=true removed=true \
         returned_ms={}",
        tree.owner.pid,
        tree.owner.start_ticks,
        tree.worker.pid,
        tree.worker.start_ticks,
        tree.workspace.display(),
        returned_in.as_millis(),
    );
}
