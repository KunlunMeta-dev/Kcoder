use super::*;
use crate::integrations::core::{
    NativeToolAuthorization, NativeToolAuthorizationError, NativeToolAuthorizationRequest,
    NativeWorkflowParentFacts, NativeWorkflowParentRequest,
};
use kcoder_tools::{FileWriteTool, Tool, ToolError};
use kcoder_types::{MessagesRequest, StreamEvent};
use serde_json::{Value, json};
use std::sync::{
    Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tokio::sync::{Barrier, Notify};

struct ProviderFixture {
    entered: Arc<Notify>,
    release: Arc<Notify>,
    calls: Arc<AtomicUsize>,
    wait: bool,
}
impl Provider for ProviderFixture {
    fn name(&self) -> &'static str {
        "owned-foreground-fixture"
    }
    fn stream_messages(
        &self,
        _: kcoder_types::MessagesRequest,
    ) -> Result<kcoder_api::ProviderStream, kcoder_api::ApiErrorKind> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.entered.notify_one();
        let release = self.release.clone();
        let wait = self.wait;
        Ok(Box::pin(async_stream::stream! {
            if wait { release.notified().await; }
            yield Ok(kcoder_types::StreamEvent::ContentBlockStart {
                index: 0,
                content_block: ContentBlock::Text { text: "owned node completed".into() },
            });
            yield Ok(kcoder_types::StreamEvent::ContentBlockStop { index: 0 });
            yield Ok(kcoder_types::StreamEvent::MessageStop);
        }))
    }
}
fn fixture(root: &Path, wait: bool) -> (QueryEngineAgentRunner, Arc<ProviderFixture>) {
    let provider = Arc::new(ProviderFixture {
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        calls: Arc::new(AtomicUsize::new(0)),
        wait,
    });
    let engine = crate::test_support::engine_builder::TestEngineBuilder::new(root)
        .provider(provider.clone())
        .tool_registry(ToolRegistry::new())
        .build_with_profile_directory();
    engine.state.with_history_path(root.join("parent.jsonl"));
    *engine.last_cache_safe_params.write().unwrap() = Some(
        CacheSafeParams {
            fork_context_messages: Default::default(),
            active_skills: vec![],
            snapshot_provider: engine.provider_name(),
            snapshot_model: engine.model_name(),
            context_history_anchor: None,
            full_context_compatible: true,
        }
        .into(),
    );
    (QueryEngineAgentRunner::new(engine), provider)
}
fn options(cancel: CancellationToken) -> AgentRunOptions {
    let mut options = AgentRunOptions::default().with_abort_token(cancel);
    options.context_mode = SubagentContextMode::None;
    options
}
fn assert_terminal(
    runner: &QueryEngineAgentRunner,
    id: &str,
    status: TaskStatus,
) -> BackgroundRunKey {
    let task = runner.engine.state.task(id).unwrap();
    assert!(task.managed);
    assert_eq!(task.status, status);
    assert_eq!(task.delivery, TaskDelivery::Foreground);
    assert_eq!(
        task.parent_session_id.as_deref(),
        Some(runner.engine.state.session_id().as_str())
    );
    assert!(!task.notify_parent_on_completion);
    assert!(!task.accepting_subagent_messages);
    let run = task.background_run.unwrap();
    let record = runner.engine.state.background_run_record(&run).unwrap();
    assert_eq!(record.status, status);
    assert!(record.terminal.is_some());
    assert!(!runner.engine.background_jobs.has_live_run(id, &run));
    run
}

struct ForegroundPairProvider {
    parent_requests: AtomicUsize,
    children_started: Option<Arc<Barrier>>,
    writes: Option<Arc<SiblingWrites>>,
}

const FOREGROUND_SUBTASKS: [(&str, &str); 2] = [
    ("foreground-a", "inspect independent component alpha"),
    ("foreground-b", "inspect independent component beta"),
];
const FIRST_WRITE: &str = "foreground-a.txt";
const SECOND_WRITE: &str = "foreground-b.txt";

impl Provider for ForegroundPairProvider {
    fn name(&self) -> &'static str {
        "parallel-foreground-fixture"
    }

    fn stream_messages(
        &self,
        request: MessagesRequest,
    ) -> Result<kcoder_api::ProviderStream, kcoder_api::ApiErrorKind> {
        let child = FOREGROUND_SUBTASKS.into_iter().find(|(_, instruction)| {
            request.messages.iter().any(|message| {
                is_real_user_message(message) && message.preview(16_000).contains(*instruction)
            })
        });
        let wrote_file = request.messages.iter().any(|message| {
            matches!(message, Message::User { content, .. } if content.iter().any(|block| {
                matches!(block, ContentBlock::ToolResult { tool_use_id, .. } if tool_use_id == "child-write")
            }))
        });
        let mut wait_for_first_write = None;
        let blocks = if let Some((id, _)) = child {
            assert!(request.tools.iter().any(|tool| tool.name == "read"));
            assert!(request.tools.iter().any(|tool| tool.name == "write"));
            if let Some(writes) = &self.writes
                && !wrote_file
            {
                if id == "foreground-b" {
                    wait_for_first_write = Some(writes.clone());
                }
                vec![ContentBlock::ToolUse {
                    id: "child-write".into(),
                    name: "write".into(),
                    input: json!({"file_path":format!("{id}.txt"),"content":id}),
                }]
            } else {
                vec![ContentBlock::Text {
                    text: format!("{id} completed"),
                }]
            }
        } else if self.parent_requests.fetch_add(1, Ordering::SeqCst) == 0 {
            FOREGROUND_SUBTASKS
                .into_iter()
                .map(|(id, message)| ContentBlock::ToolUse {
                    id: id.into(),
                    name: "spawn_agent".into(),
                    input: json!({"message":message,"context_mode":"none"}),
                })
                .collect()
        } else {
            vec![ContentBlock::Text {
                text: "parent completed".into(),
            }]
        };
        let children_started = if child.is_some() && !wrote_file {
            self.children_started.clone()
        } else {
            None
        };
        Ok(Box::pin(async_stream::stream! {
            if let Some(children_started) = children_started {
                children_started.wait().await;
            }
            if let Some(writes) = wait_for_first_write {
                writes.first_entered.notified().await;
            }
            for (index, content_block) in blocks.into_iter().enumerate() {
                yield Ok(StreamEvent::ContentBlockStart { index, content_block });
                yield Ok(StreamEvent::ContentBlockStop { index });
            }
            yield Ok(StreamEvent::MessageStop);
        }))
    }
}

#[derive(Default)]
struct SiblingWrites {
    first_entered: Notify,
    second_at_gate: Notify,
    release_first: Notify,
    second_checks: AtomicUsize,
    active: AtomicUsize,
}

struct ObservedWrite(Arc<SiblingWrites>);

#[async_trait::async_trait]
impl Tool for ObservedWrite {
    fn name(&self) -> String {
        FileWriteTool.name()
    }

    fn description(&self) -> String {
        FileWriteTool.description()
    }

    fn input_schema(&self) -> Value {
        FileWriteTool.input_schema()
    }

    fn is_destructive(&self) -> bool {
        FileWriteTool.is_destructive()
    }

    fn is_concurrency_safe(&self, input: &Value) -> bool {
        if input["file_path"] == SECOND_WRITE
            && self.0.second_checks.fetch_add(1, Ordering::SeqCst) == 1
        {
            // The first check is batch partitioning. The next check precedes
            // the sibling execution gate in this child's dispatch.
            self.0.second_at_gate.notify_one();
        }
        false
    }

    async fn call(&self, input: Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        assert_eq!(self.0.active.fetch_add(1, Ordering::SeqCst), 0);
        if input["file_path"] == FIRST_WRITE {
            self.0.first_entered.notify_one();
            self.0.release_first.notified().await;
        } else {
            assert_eq!(
                std::fs::read_to_string(ctx.state.cwd().join(FIRST_WRITE)).unwrap(),
                "foreground-a"
            );
        }
        let output = FileWriteTool.call(input, ctx).await;
        self.0.active.fetch_sub(1, Ordering::SeqCst);
        output
    }
}

#[tokio::test]
async fn default_general_agents_in_one_foreground_batch_run_concurrently() {
    verify_foreground_pair(4, None, CapacityFixture::Empty).await;
}

#[tokio::test]
async fn concurrent_foreground_general_agents_serialize_sibling_file_writes() {
    verify_foreground_pair(
        4,
        Some(Arc::new(SiblingWrites::default())),
        CapacityFixture::Empty,
    )
    .await;
}

#[tokio::test]
async fn foreground_general_batch_finishes_both_agents_with_a_single_slot() {
    verify_foreground_pair(1, None, CapacityFixture::Empty).await;
}

#[tokio::test]
async fn foreground_agent_starts_only_after_the_occupied_slot_is_released() {
    verify_foreground_pair(1, None, CapacityFixture::ExistingBackground).await;
}

#[tokio::test]
async fn cancelling_queued_foreground_agents_does_not_stop_the_background_owner() {
    verify_foreground_pair(1, None, CapacityFixture::CancelWhileOccupied).await;
}

#[derive(Clone, Copy)]
enum CapacityFixture {
    Empty,
    ExistingBackground,
    CancelWhileOccupied,
}

async fn verify_foreground_pair(
    max_subagents: usize,
    writes: Option<Arc<SiblingWrites>>,
    capacity: CapacityFixture,
) {
    use crate::test_support::engine_builder::{TestEngineBuilder, fixture_settings};

    let root = tempfile::tempdir().unwrap();
    let provider = Arc::new(ForegroundPairProvider {
        parent_requests: AtomicUsize::new(0),
        children_started: (max_subagents > 1).then(|| Arc::new(Barrier::new(2))),
        writes: writes.clone(),
    });
    let tools = ToolRegistry::new()
        .register(kcoder_tools::AgentTool)
        .register(kcoder_tools::FileReadTool);
    let tools = if let Some(writes) = &writes {
        tools.register(ObservedWrite(writes.clone()))
    } else {
        tools.register(FileWriteTool)
    };
    let engine = TestEngineBuilder::new(root.path())
        .settings(Settings {
            permission_mode: PermissionMode::Bypass,
            max_concurrent_subagents: max_subagents,
            ..fixture_settings()
        })
        .provider(provider.clone())
        .tool_registry(tools)
        .build_with_profile_directory();
    engine
        .state
        .with_history_path(root.path().join("parent.jsonl"));
    engine
        .state
        .add_message(Message::user_text("Inspect two components independently."));
    let runner = QueryEngineAgentRunner::new(engine);
    let occupy_slot = !matches!(capacity, CapacityFixture::Empty);
    let mut occupied_slot = occupy_slot.then(|| {
        let (release, wait) = tokio::sync::oneshot::channel::<()>();
        runner
            .engine
            .background_jobs
            .spawn_subagent_with_id_with_cap(
                "existing-agent",
                "Existing Agent already running",
                Box::pin(async move {
                    let _ = wait.await;
                    ToolOutput::text("existing agent completed")
                }),
                Some(max_subagents),
            )
            .expect("existing Agent occupies its slot");
        release
    });
    let turn_cancel = CancellationToken::new();
    let release_ordered_write = async {
        if let Some(writes) = &writes {
            writes.second_at_gate.notified().await;
            assert_eq!(writes.active.load(Ordering::SeqCst), 1);
            assert!(
                runner
                    .engine
                    .subagent_tool_execution_gate
                    .try_write()
                    .is_err()
            );
            assert!(!root.path().join(FIRST_WRITE).exists());
            assert!(!root.path().join(SECOND_WRITE).exists());
            writes.release_first.notify_one();
        }
    };
    let collect = async {
        let mut stream = runner.engine.run_turn_stream_with_cancel_and_max_turns(
            &kcoder_permissions::AutoAllowPrompt,
            turn_cancel.clone(),
            6,
            None,
            None,
        );
        let mut events = Vec::new();
        if occupied_slot.is_some() {
            while let Some(event) = stream.next().await {
                assert!(!matches!(event, EngineEvent::ToolExecutionStarted { .. }));
                let pending = matches!(&event, EngineEvent::ToolUseStarted { id, .. } if id == "foreground-b");
                events.push(event);
                if pending {
                    break;
                }
            }
            let wait_while_occupied = async {
                while let Some(event) = stream.next().await {
                    assert!(!matches!(event, EngineEvent::ToolExecutionStarted { .. }));
                    events.push(event);
                }
            };
            assert!(
                tokio::time::timeout(std::time::Duration::from_millis(150), wait_while_occupied)
                    .await
                    .is_err(),
                "foreground requests stay queued until an existing Agent releases its slot"
            );
            if matches!(capacity, CapacityFixture::CancelWhileOccupied) {
                turn_cancel.cancel();
            } else {
                drop(occupied_slot.take());
            }
        }
        events.extend(stream.collect::<Vec<_>>().await);
        events
    };
    let (events, ()) = tokio::time::timeout(std::time::Duration::from_secs(8), async {
        tokio::join!(collect, release_ordered_write)
    })
    .await
    .expect("both foreground children must complete the requested run");

    if matches!(capacity, CapacityFixture::CancelWhileOccupied) {
        assert!(
            events
                .iter()
                .any(|event| matches!(event, EngineEvent::StreamAborted { .. }))
        );
        assert!(
            !events
                .iter()
                .any(|event| matches!(event, EngineEvent::ToolExecutionStarted { .. }))
        );
        assert_eq!(runner.engine.state.tasks().len(), 1);
        assert_eq!(
            runner.engine.state.task("existing-agent").unwrap().status,
            TaskStatus::Running
        );
        drop(occupied_slot.take());
        return;
    }

    let mut completed = Vec::new();
    for event in events {
        assert!(!matches!(event, EngineEvent::Error(_)), "{event:?}");
        let EngineEvent::ToolResult { id, name, output } = event else {
            continue;
        };
        assert_eq!(name, "spawn_agent");
        assert!(!output.is_error, "{output:?}");
        let [ContentBlock::Text { text }] = output.content.as_slice() else {
            panic!("expected Agent tool result");
        };
        let result: Value = serde_json::from_str(text).unwrap();
        assert_eq!(result["agent_type"], "general");
        assert_eq!(result["status"], "completed");
        assert_eq!(result["result"], format!("{id} completed"));
        let agent_id = result["agent_id"].as_str().unwrap();
        assert_terminal(&runner, agent_id, TaskStatus::Completed);
        completed.push(id);
    }
    completed.sort();
    assert_eq!(completed, ["foreground-a", "foreground-b"]);
    assert_eq!(provider.parent_requests.load(Ordering::SeqCst), 2);
    assert_eq!(
        runner.engine.state.tasks().len(),
        2 + usize::from(occupy_slot)
    );
    if writes.is_some() {
        assert_eq!(
            std::fs::read_to_string(root.path().join(FIRST_WRITE)).unwrap(),
            "foreground-a"
        );
        assert_eq!(
            std::fs::read_to_string(root.path().join(SECOND_WRITE)).unwrap(),
            "foreground-b"
        );
    }
}

#[tokio::test]
async fn direct_node_owns_real_run_and_returns_only_after_original_terminal() {
    let root = tempfile::tempdir().unwrap();
    let (runner, provider) = fixture(root.path(), false);
    let mut events = runner.engine.background_jobs.subscribe();
    let mut named_options = options(CancellationToken::new());
    named_options.display_name = Some("读取实现".into());
    let result = runner
        .run_agent_session_with_options(
            "node-normal".into(),
            "complete node".into(),
            2,
            AgentKind::General,
            named_options,
        )
        .await
        .unwrap();
    assert_eq!(result, "owned node completed");
    let run = assert_terminal(&runner, "node-normal", TaskStatus::Completed);
    let task = runner.engine.state.task("node-normal").unwrap();
    assert_eq!(task.task_metadata.unwrap().subject, "读取实现");
    assert_eq!(task.description, "complete node");
    assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
    let mut terminals = 0;
    while let Ok(event) = events.try_recv() {
        if event.is_final() {
            assert_eq!(event.identity().unwrap().run, run);
            terminals += 1;
        }
    }
    assert_eq!(terminals, 1);
    assert!(runner.transcript_path("node-normal").is_file());
    let before = run.clone();
    assert!(
        runner
            .run_agent_session_with_options(
                "node-normal".into(),
                "duplicate node".into(),
                2,
                AgentKind::General,
                options(CancellationToken::new())
            )
            .await
            .is_err()
    );
    assert_eq!(
        assert_terminal(&runner, "node-normal", TaskStatus::Completed),
        before
    );
    assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn direct_node_cancel_uses_original_cleanup_without_cancelling_parent_or_peer() {
    check_direct_node_cancel(false).await;
}

#[tokio::test]
async fn public_exact_member_stop_uses_original_foreground_owner_without_cancelling_peer() {
    check_direct_node_cancel(true).await;
}

async fn check_direct_node_cancel(public_control: bool) {
    let root = tempfile::tempdir().unwrap();
    let (runner, provider) = fixture(root.path(), true);
    let peer_cancel = CancellationToken::new();
    let peer_work = peer_cancel.clone();
    runner
        .engine
        .background_jobs
        .spawn_subagent_with_id_with_cap(
            "owned-peer",
            "independent peer",
            Box::pin(async move {
                peer_work.cancelled().await;
                ToolOutput::text("peer completed")
            }),
            Some(4),
        )
        .unwrap();
    let peer_run = runner
        .engine
        .state
        .task("owned-peer")
        .unwrap()
        .background_run
        .unwrap();
    let cancel = CancellationToken::new();
    let child = runner.clone();
    let token = cancel.clone();
    let job = tokio::spawn(async move {
        child
            .run_agent_session_with_options(
                "node-cancel".into(),
                "wait node".into(),
                2,
                AgentKind::General,
                options(token),
            )
            .await
    });
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        provider.entered.notified(),
    )
    .await
    .unwrap();
    let run = runner
        .engine
        .state
        .task("node-cancel")
        .unwrap()
        .background_run
        .unwrap();
    assert!(
        runner
            .engine
            .background_jobs
            .has_live_run("node-cancel", &run)
    );
    if public_control {
        assert!(runner.engine.can_stop_subagent_run(&run));
        let mut wrong = run.clone();
        wrong.run_id = "not-the-original-run".into();
        assert!(runner.engine.stop_subagent_run(&wrong).await.is_err());
        assert!(
            runner
                .engine
                .background_jobs
                .has_live_run("node-cancel", &run)
        );
        assert!(runner.engine.stop_subagent_run(&run).await.unwrap());
        assert!(!cancel.is_cancelled());
    } else {
        cancel.cancel();
    }
    assert!(matches!(
        tokio::time::timeout(std::time::Duration::from_secs(8), job)
            .await
            .unwrap()
            .unwrap(),
        Err(AgentError::Cancelled(_))
    ));
    assert_terminal(&runner, "node-cancel", TaskStatus::Cancelled);
    assert!(
        runner
            .engine
            .background_jobs
            .has_live_run("owned-peer", &peer_run)
    );
    assert!(!peer_cancel.is_cancelled());
    assert!(
        runner
            .engine
            .background_jobs
            .abort_and_wait_for_run("owned-peer", &peer_run)
            .await
            .unwrap()
    );
    assert!(!runner.engine.cancel_token.is_cancelled());
    assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn concurrent_duplicate_cannot_borrow_the_original_live_run() {
    let root = tempfile::tempdir().unwrap();
    let (runner, provider) = fixture(root.path(), true);
    let cancel = CancellationToken::new();
    let token = cancel.clone();
    let child = runner.clone();
    let job = tokio::spawn(async move {
        child
            .run_agent_session_with_options(
                "node-duplicate".into(),
                "wait node".into(),
                2,
                AgentKind::General,
                options(token),
            )
            .await
    });
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        provider.entered.notified(),
    )
    .await
    .unwrap();
    let run = runner
        .engine
        .state
        .task("node-duplicate")
        .unwrap()
        .background_run
        .unwrap();
    assert!(
        !runner
            .engine
            .background_jobs
            .current_work_owns_subagent("node-duplicate")
    );
    assert!(
        runner
            .run_agent_session_with_options(
                "node-duplicate".into(),
                "borrow owner".into(),
                2,
                AgentKind::General,
                options(CancellationToken::new())
            )
            .await
            .is_err()
    );
    assert_eq!(provider.calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        runner
            .engine
            .state
            .task("node-duplicate")
            .unwrap()
            .background_run
            .as_ref(),
        Some(&run)
    );
    provider.release.notify_one();
    assert!(job.await.unwrap().is_ok());
    assert_terminal(&runner, "node-duplicate", TaskStatus::Completed);
    assert!(!cancel.is_cancelled());
}

struct MissingPrivateOrigin {
    state: AppState,
    observed: Mutex<Vec<BackgroundRunKey>>,
}
#[async_trait::async_trait]
impl NativeToolAuthorization for MissingPrivateOrigin {
    async fn authorize(
        &self,
        _: &NativeToolAuthorizationRequest<'_>,
    ) -> Result<(), NativeToolAuthorizationError> {
        Err(NativeToolAuthorizationError::Denied)
    }
    async fn workflow_parent_origin(
        &self,
        request: &NativeWorkflowParentRequest<'_>,
    ) -> Result<NativeWorkflowParentFacts, NativeToolAuthorizationError> {
        assert!(request.parent_execution().matches_state(&self.state));
        assert!(request.parent_execution().attempt().is_none());
        assert!(
            request
                .parent()
                .background_jobs
                .has_live_run(request.agent_id(), request.run())
        );
        self.observed.lock().unwrap().push(request.run().clone());
        // No private workflow receipt exists in this explicit negative fixture.
        Err(NativeToolAuthorizationError::Unavailable)
    }
}
#[tokio::test]
async fn missing_private_workflow_proof_reaches_real_callback_then_fails_zero_provider() {
    let root = tempfile::tempdir().unwrap();
    let (mut runner, provider) = fixture(root.path(), false);
    let authority = Arc::new(MissingPrivateOrigin {
        state: runner.engine.state.clone(),
        observed: Mutex::new(vec![]),
    });
    runner.engine = runner
        .engine
        .with_native_tool_authorization(authority.clone());
    let error = runner
        .run_agent_session_with_options(
            "node-denied".into(),
            "native node".into(),
            2,
            AgentKind::General,
            options(CancellationToken::new()),
        )
        .await
        .unwrap_err();
    assert!(
        error
            .to_string()
            .contains("NATIVE_TASK_AUTHORITY_UNAVAILABLE")
    );
    let run = assert_terminal(&runner, "node-denied", TaskStatus::Failed);
    assert_eq!(authority.observed.lock().unwrap().as_slice(), &[run]);
    assert_eq!(provider.calls.load(Ordering::SeqCst), 0);
    let original_run = runner
        .engine
        .state
        .task("node-denied")
        .unwrap()
        .background_run;
    assert!(
        runner
            .run_agent_session_with_options(
                "node-denied".into(),
                "native node".into(),
                2,
                AgentKind::General,
                options(CancellationToken::new())
            )
            .await
            .is_err()
    );
    assert_eq!(
        runner
            .engine
            .state
            .task("node-denied")
            .unwrap()
            .background_run,
        original_run
    );
    assert_eq!(
        authority.observed.lock().unwrap().len(),
        1,
        "Failed alone never authorizes a second child admission"
    );
}

#[tokio::test]
async fn dropped_workflow_node_cancels_original_owned_run() {
    let root = tempfile::tempdir().unwrap();
    let (runner, provider) = fixture(root.path(), true);
    let child = runner.clone();
    let job = tokio::spawn(async move {
        child
            .run_agent_session_with_options(
                "node-dropped".into(),
                "wait node".into(),
                2,
                AgentKind::General,
                options(CancellationToken::new()),
            )
            .await
    });
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        provider.entered.notified(),
    )
    .await
    .unwrap();
    job.abort();
    let _ = job.await;
    assert_terminal(&runner, "node-dropped", TaskStatus::Cancelled);
    assert!(!runner.engine.cancel_token.is_cancelled());
}
