#[derive(Debug)]
struct ToolUseOnceProvider {
    emitted: AtomicBool,
}

impl Provider for ToolUseOnceProvider {
    fn name(&self) -> &'static str {
        "tool-use-once"
    }

    fn stream_messages(
        &self,
        _request: MessagesRequest,
    ) -> Result<kcoder_api::ProviderStream, kcoder_api::ApiErrorKind> {
        let first = !self.emitted.swap(true, Ordering::SeqCst);
        let stream = async_stream::stream! {
            if first {
                for (index, id, name) in [
                    (0usize, "safe-1", "safe_tool"),
                    (1usize, "safe-2", "safe_tool"),
                    (2usize, "unsafe-1", "unsafe_tool"),
                    (3usize, "unsafe-2", "unsafe_tool"),
                ] {
                    yield Ok(StreamEvent::ContentBlockStart {
                        index,
                        content_block: ContentBlock::ToolUse {
                            id: id.to_string(),
                            name: name.to_string(),
                            input: serde_json::json!({}),
                        },
                    });
                    yield Ok(StreamEvent::ContentBlockStop { index });
                }
            }
            yield Ok(StreamEvent::MessageStop);
        };
        Ok(Box::pin(stream))
    }
}

#[tokio::test(start_paused = true)]
async fn next_provider_request_waits_for_completed_tool_batch_history() {
    const CALL_ID: &str = "owned-durable-write";
    const FILE_NAME: &str = "durable-write.txt";
    const FILE_CONTENT: &str = "one committed tool side effect";

    struct HistoryCheckingProvider {
        history_path: PathBuf,
        calls: AtomicUsize,
    }

    impl Provider for HistoryCheckingProvider {
        fn name(&self) -> &'static str {
            "tool-batch-history-check"
        }

        fn stream_messages(
            &self,
            request: MessagesRequest,
        ) -> Result<kcoder_api::ProviderStream, kcoder_api::ApiErrorKind> {
            let events = match self.calls.fetch_add(1, Ordering::SeqCst) {
                0 => vec![
                    StreamEvent::ContentBlockStart {
                        index: 0,
                        content_block: ContentBlock::ToolUse {
                            id: CALL_ID.into(),
                            name: "write".into(),
                            input: serde_json::json!({
                                "file_path": FILE_NAME,
                                "content": FILE_CONTENT,
                            }),
                        },
                    },
                    StreamEvent::ContentBlockStop { index: 0 },
                    StreamEvent::MessageStop,
                ],
                1 => {
                    let history = kcoder_state::load_transcript_history(&self.history_path)
                        .expect("original JSONL should be readable without a caller flush");
                    let tool_pairs = history
                        .iter()
                        .flat_map(|entry| match &entry.message {
                            Message::Assistant { content, .. } | Message::User { content, .. } => {
                                content.as_slice()
                            }
                        })
                        .filter(|block| match block {
                            ContentBlock::ToolUse { id, .. } => id == CALL_ID,
                            ContentBlock::ToolResult { tool_use_id, .. } => tool_use_id == CALL_ID,
                            _ => false,
                        })
                        .collect::<Vec<_>>();
                    assert!(matches!(
                        tool_pairs.as_slice(),
                        [
                            ContentBlock::ToolUse { .. },
                            ContentBlock::ToolResult { content, is_error: Some(false), .. }
                        ] if !content.is_empty()
                    ));
                    assert!(request.messages.iter().any(|message| matches!(
                        message,
                        Message::User { content, .. }
                            if content.iter().any(|block| matches!(
                                block,
                                ContentBlock::ToolResult { tool_use_id, .. } if tool_use_id == CALL_ID
                            ))
                    )));
                    simple_text_events("Recorded the result.")
                }
                _ => panic!("the completed tool must not be replayed"),
            };
            Ok(Box::pin(futures::stream::iter(events.into_iter().map(Ok))))
        }
    }

    let workspace = tempfile::tempdir().unwrap();
    let history_path = workspace.path().join("turn.jsonl");
    let provider = Arc::new(HistoryCheckingProvider {
        history_path: history_path.clone(),
        calls: AtomicUsize::new(0),
    });
    let engine = TestEngineBuilder::new(workspace.path())
        .provider(provider.clone())
        .settings(Settings {
            permission_mode: PermissionMode::Bypass,
            ..crate::test_support::engine_builder::fixture_settings()
        })
        .tool_registry(ToolRegistry::new().register(kcoder_tools::FileWriteTool))
        .build_with_profile_directory();
    engine.state.with_history_path(&history_path);
    engine
        .state
        .add_message(Message::user_text("Write the fixture file once."));

    let mut stream = engine.run_turn_stream(&kcoder_permissions::AutoAllowPrompt);
    while let Some(event) = stream.next().await {
        if let EngineEvent::StreamAborted { reason } | EngineEvent::Error(reason) = event {
            panic!("the turn should finish after the tool checkpoint: {reason}");
        }
    }
    assert_eq!(provider.calls.load(Ordering::SeqCst), 2);
    assert_eq!(
        std::fs::read_to_string(workspace.path().join(FILE_NAME)).unwrap(),
        FILE_CONTENT
    );
}

#[tokio::test(start_paused = true)]
async fn sleep_accepts_shorten_at_tool_start_without_shortening_the_next_batch() {
    let workspace = tempfile::tempdir().unwrap();
    let sleep = |id: &str, duration| {
        vec![
            StreamEvent::ContentBlockStart {
                index: 0,
                content_block: ContentBlock::ToolUse {
                    id: id.into(),
                    name: "Sleep".into(),
                    input: serde_json::json!({"duration_seconds": duration}),
                },
            },
            StreamEvent::ContentBlockStop { index: 0 },
            StreamEvent::MessageStop,
        ]
    };
    let (provider, calls) = SequentialEventsProvider::new(vec![
        sleep("visible-wait", 60.0),
        sleep("next-wait", 3.0),
        simple_text_events("Both waits returned."),
    ]);
    let engine = TestEngineBuilder::new(workspace.path())
        .provider(Arc::new(provider))
        .settings(Settings {
            permission_mode: PermissionMode::Bypass,
            ..crate::test_support::engine_builder::fixture_settings()
        })
        .tool_registry(ToolRegistry::new().register(kcoder_tools::SleepTool))
        .build_with_profile_directory();
    engine.state.add_message(Message::user_text("Wait twice."));

    let mut results = Vec::new();
    let prompt = kcoder_permissions::AutoAllowPrompt;
    let mut stream = engine.run_turn_stream(&prompt);
    while let Some(event) = stream.next().await {
        match event {
            EngineEvent::ToolUseStarted { id, .. } if id == "visible-wait" => {
                engine.shorten_waiting_tools();
            }
            EngineEvent::ToolResult { id, output, .. } => {
                assert!(!output.is_error, "{output:?}");
                let [ContentBlock::Text { text }] = output.content.as_slice() else {
                    panic!("expected one Sleep result: {output:?}");
                };
                results.push((id, text.clone()));
            }
            EngineEvent::StreamAborted { reason } | EngineEvent::Error(reason) => {
                panic!("shortening a wait must not interrupt its turn: {reason}");
            }
            _ => {}
        }
    }
    assert_eq!(*calls.lock().unwrap(), 3);
    let [(first_id, first), (second_id, second)] = results.as_slice() else {
        panic!("expected both Sleep results, received {results:?}");
    };
    assert_eq!(first_id, "visible-wait");
    assert_eq!(first, "Slept for 0.5s (user shortened the wait to 0.5s)");
    assert_eq!(second_id, "next-wait");
    assert_eq!(second, "Slept for 3s");
}

#[tokio::test]
async fn same_batch_task_output_and_close_persist_terminal_result() {
    let workspace = tempfile::tempdir().unwrap();
    let history_path = workspace.path().join("task-output-and-close.jsonl");
    let agent_id = "completed-worker";
    let result_text = "durable worker output";
    let final_text = "reviewed the closed worker's result";
    let mut batch = Vec::new();
    for (index, (id, name, input)) in [
        (
            "read-worker",
            "TaskOutput",
            serde_json::json!({"task_id": agent_id, "block": false}),
        ),
        (
            "close-worker",
            "close_agent",
            serde_json::json!({"agent_id": agent_id}),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        batch.push(StreamEvent::ContentBlockStart {
            index,
            content_block: ContentBlock::ToolUse {
                id: id.into(),
                name: name.into(),
                input,
            },
        });
        batch.push(StreamEvent::ContentBlockStop { index });
    }
    batch.push(StreamEvent::MessageStop);
    let (provider, calls) =
        SequentialEventsProvider::new(vec![batch, simple_text_events(final_text)]);
    let engine = TestEngineBuilder::new(workspace.path())
        .provider(Arc::new(provider))
        .settings(Settings {
            permission_mode: PermissionMode::Bypass,
            ..crate::test_support::engine_builder::fixture_settings()
        })
        .tool_registry(
            ToolRegistry::new()
                .register(kcoder_tools::TaskOutputTool)
                .register(kcoder_tools::CloseAgentTool),
        )
        .build_with_profile_directory();
    engine.state.with_history_path(&history_path);
    engine
        .state
        .add_message(Message::user_text("Read the result and close the worker."));
    engine.state.flush_history().await.unwrap();

    let mut worker = kcoder_state::Task::new(agent_id, "background worker fixture");
    worker.kind = TaskKind::Subagent;
    worker.managed = true;
    worker.parent_session_id = Some(engine.state.session_id());
    worker.delivery = kcoder_state::TaskDelivery::Background;
    worker.notify_parent_on_completion = true;
    worker.output = Some(result_text.into());
    let run = engine.state.start_background_task_run(worker).unwrap();
    let terminal = kcoder_types::BackgroundEventIdentity::terminal(run.clone());

    let prompt = kcoder_permissions::AutoAllowPrompt;
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut stream = engine.run_turn_stream(&prompt);
        while let Some(event) = stream.next().await {
            match event {
                EngineEvent::ToolExecutionStarted { id, .. } if id == "read-worker" => {
                    // Finish after the first model request so its initial background scan
                    // cannot deliver this worker before TaskOutput can read it.
                    let committed = engine
                        .state
                        .commit_background_terminal(&terminal, TaskStatus::Completed, None)
                        .unwrap();
                    assert!(committed);
                }
                EngineEvent::StreamAborted { reason } | EngineEvent::Error(reason) => {
                    panic!("the tool batch interrupted the turn: {reason}")
                }
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(*calls.lock().unwrap(), 2);
    assert!(engine.state.task(agent_id).is_none());

    let late_completion = BackgroundJobEvent::Scoped {
        identity: terminal,
        event: Box::new(BackgroundJobEvent::Completed {
            id: agent_id.into(),
            output: ToolOutput::text(result_text),
        }),
    };
    assert!(
        engine
            .apply_background_event_with_hooks(late_completion)
            .await
            .is_empty()
    );
    engine.state.flush_history().await.unwrap();
    let restored = AppState::new(workspace.path());
    restored.resume_from_history(&history_path).unwrap();
    assert!(restored.task(agent_id).is_none());
    assert!(restored.pending_background_terminals().is_empty());

    let messages = restored.messages();
    let result_batches: Vec<_> = messages
        .iter()
        .filter_map(|message| match message {
            Message::User { content, .. }
                if content
                    .iter()
                    .any(|block| matches!(block, ContentBlock::ToolResult { .. })) =>
            {
                Some(content)
            }
            _ => None,
        })
        .collect();
    let [results] = result_batches.as_slice() else {
        panic!("expected exactly one persisted tool-result batch");
    };
    let [output, closed] = results.as_slice() else {
        panic!("expected exactly two persisted tool results");
    };
    let read_result = |block: &ContentBlock, expected_id: &str| {
        let ContentBlock::ToolResult {
            tool_use_id,
            content,
            is_error,
        } = block
        else {
            panic!("expected a tool result for {expected_id}");
        };
        assert_eq!(tool_use_id, expected_id);
        assert_ne!(*is_error, Some(true));
        let [ContentBlock::Text { text }] = content.as_slice() else {
            panic!("expected a JSON text result for {expected_id}");
        };
        serde_json::from_str::<Value>(text).unwrap()
    };
    let output = read_result(output, "read-worker");
    assert_eq!(output["task"]["run_id"], run.run_id);
    assert_eq!(output["task"]["output"], result_text);
    assert_eq!(read_result(closed, "close-worker")["closed"], true);
    assert!(messages.iter().any(|message| {
        message.role() == MessageRole::Assistant && message.preview(100) == final_text
    }));
    assert!(
        !messages
            .iter()
            .any(|message| { message.preview(500).contains("<subagent_notification") })
    );
}

#[derive(Debug)]
struct DelayedStopToolUseProvider {
    emitted: AtomicBool,
}

impl Provider for DelayedStopToolUseProvider {
    fn name(&self) -> &'static str {
        "delayed-stop-tool-use"
    }

    fn stream_messages(
        &self,
        _request: MessagesRequest,
    ) -> Result<kcoder_api::ProviderStream, kcoder_api::ApiErrorKind> {
        let first = !self.emitted.swap(true, Ordering::SeqCst);
        let stream = async_stream::stream! {
            if first {
                for (index, id, input) in [
                    (0usize, "tool-a", serde_json::json!({"label": "alpha", "value": 1})),
                    (1usize, "tool-b", serde_json::json!({"label": "beta", "value": 2})),
                    (2usize, "tool-c", serde_json::json!({"label": "gamma", "value": 3})),
                ] {
                    yield Ok(StreamEvent::ContentBlockStart {
                        index,
                        content_block: ContentBlock::ToolUse {
                            id: id.to_string(),
                            name: "input_echo".to_string(),
                            input: serde_json::json!({}),
                        },
                    });
                    for partial_json in input.to_string().chars().map(|value| value.to_string()) {
                        yield Ok(StreamEvent::ContentBlockDelta {
                            index,
                            delta: ContentDelta::InputJsonDelta { partial_json },
                        });
                    }
                }
                for index in 0..3 {
                    yield Ok(StreamEvent::ContentBlockStop { index });
                }
            }
            yield Ok(StreamEvent::MessageStop);
        };
        Ok(Box::pin(stream))
    }
}

#[derive(Debug, Default)]
struct ConcurrencyRecord {
    active: AtomicUsize,
    max_active: AtomicUsize,
    events: Mutex<Vec<String>>,
}

#[derive(Debug)]
struct ConcurrencyTool {
    name: &'static str,
    safe: bool,
    record: Arc<ConcurrencyRecord>,
    timeline: Arc<Mutex<Vec<String>>>,
}

#[async_trait::async_trait]
impl kcoder_tools::Tool for ConcurrencyTool {
    fn name(&self) -> String {
        self.name.to_string()
    }

    fn description(&self) -> String {
        "test concurrency tool".to_string()
    }

    fn input_schema(&self) -> Value {
        serde_json::json!({
            "type": "object",
            "properties": {},
            "additionalProperties": false
        })
    }

    fn is_concurrency_safe(&self, _input: &Value) -> bool {
        self.safe
    }

    async fn call(
        &self,
        _input: Value,
        ctx: &kcoder_tools::ToolContext,
    ) -> Result<ToolOutput, ToolError> {
        let active = self.record.active.fetch_add(1, Ordering::SeqCst) + 1;
        self.record.max_active.fetch_max(active, Ordering::SeqCst);
        self.record
            .events
            .lock()
            .unwrap()
            .push(format!("start:{}", self.name));
        self.timeline
            .lock()
            .unwrap()
            .push(format!("start:{}", self.name));
        if !self.safe {
            let path = ctx.state.cwd().join("unsafe-side-effects.txt");
            let mut content = std::fs::read_to_string(&path).unwrap_or_default();
            content.push_str("writer executed\n");
            std::fs::write(path, content).unwrap();
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
        self.record
            .events
            .lock()
            .unwrap()
            .push(format!("end:{}", self.name));
        self.timeline
            .lock()
            .unwrap()
            .push(format!("end:{}", self.name));
        self.record.active.fetch_sub(1, Ordering::SeqCst);
        Ok(ToolOutput::text(self.name))
    }
}

#[derive(Debug)]
struct InputEchoTool {
    seen: Arc<Mutex<Vec<Value>>>,
}

#[tokio::test]
async fn short_fragmented_tool_input_reports_each_observed_line_before_execution() {
    let tmp = tempfile::tempdir().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let fragments = [r#"{"content":""#, "a", r#"\nb"#, r#"\nc"#, r#""}"#];
    let total_chars = fragments
        .iter()
        .map(|part| part.chars().count())
        .sum::<usize>();
    assert!(total_chars < TOOL_INPUT_PROGRESS_STEP_CHARS);
    let mut events = vec![StreamEvent::ContentBlockStart {
        index: 0,
        content_block: ContentBlock::ToolUse {
            id: "short-writer".into(),
            name: "input_echo".into(),
            input: serde_json::json!({}),
        },
    }];
    events.extend(
        fragments
            .into_iter()
            .map(|part| StreamEvent::ContentBlockDelta {
                index: 0,
                delta: ContentDelta::InputJsonDelta {
                    partial_json: part.to_owned(),
                },
            }),
    );
    events.extend([
        StreamEvent::ContentBlockStop { index: 0 },
        StreamEvent::MessageStop,
    ]);
    let (provider, _) = SequentialEventsProvider::new(vec![events, vec![StreamEvent::MessageStop]]);
    let engine = TestEngineBuilder::new(tmp.path())
        .provider(Arc::new(provider))
        .settings(Settings {
            permission_mode: PermissionMode::Bypass,
            ..crate::test_support::engine_builder::fixture_settings()
        })
        .tool_registry(ToolRegistry::new().register(InputEchoTool {
            seen: Arc::clone(&seen),
        }))
        .build_with_profile_directory();
    engine
        .state
        .add_message(Message::user_text("record the streamed input"));
    let prompt = kcoder_permissions::AutoAllowPrompt;
    let mut stream = engine.run_turn_stream(&prompt);
    let mut progress = Vec::new();
    let mut started = false;
    while let Some(event) = stream.next().await {
        match event {
            EngineEvent::ToolInputProgress {
                id, chars, lines, ..
            } if id == "short-writer" => {
                assert!(!started, "input progress must precede tool execution");
                progress.push((chars, lines.map(|lines| lines.generated_lines)));
            }
            EngineEvent::ToolUseStarted { id, .. } if id == "short-writer" => started = true,
            _ => {}
        }
    }
    let mut line_counts = progress
        .iter()
        .filter_map(|(_, lines)| *lines)
        .collect::<Vec<_>>();
    line_counts.dedup();
    assert_eq!(line_counts, [0, 1, 2, 3]);
    assert_eq!(progress.last(), Some(&(total_chars, Some(3))));
    assert!(started);
    assert_eq!(
        *seen.lock().unwrap(),
        [serde_json::json!({"content":"a\nb\nc"})]
    );
}

#[async_trait::async_trait]
impl kcoder_tools::Tool for InputEchoTool {
    fn name(&self) -> String {
        "input_echo".to_string()
    }

    fn description(&self) -> String {
        "records its input for tests".to_string()
    }

    fn input_schema(&self) -> Value {
        serde_json::json!({
            "type": "object",
            "additionalProperties": true
        })
    }

    fn is_concurrency_safe(&self, _input: &Value) -> bool {
        false
    }

    async fn call(
        &self,
        input: Value,
        _ctx: &kcoder_tools::ToolContext,
    ) -> Result<ToolOutput, ToolError> {
        self.seen.lock().unwrap().push(input.clone());
        Ok(ToolOutput::text(input.to_string()))
    }
}

#[tokio::test]
async fn indexed_tool_use_deltas_survive_delayed_content_block_stops() {
    let tmp = tempfile::tempdir().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let settings = Settings {
        permission_mode: PermissionMode::Bypass,
        ..crate::test_support::engine_builder::fixture_settings()
    };
    let engine = QueryEngine::new(
        Arc::new(DelayedStopToolUseProvider {
            emitted: AtomicBool::new(false),
        }),
        AppState::new(tmp.path()),
        ToolRegistry::new().register(InputEchoTool {
            seen: Arc::clone(&seen),
        }),
        PermissionEngine::from_settings(&settings),
        settings,
        MemoryManager::global_only(MemoryStore::empty()),
        SkillRegistry::load_project_only(tmp.path()).unwrap(),
        Arc::new(kcoder_tools::DenyAllUserQuestioner),
        tmp.path().to_path_buf(),
    );
    engine
        .state
        .add_message(Message::user_text("run indexed tool uses"));

    let prompt = kcoder_permissions::AutoAllowPrompt;
    let mut stream = engine.run_turn_stream(&prompt);
    let mut tool_input_progress = HashMap::<String, Vec<(String, usize)>>::new();
    while let Some(event) = stream.next().await {
        if let EngineEvent::ToolInputProgress {
            id, name, chars, ..
        } = event
        {
            assert!(
                !id.is_empty(),
                "tool input progress must carry the tool use id"
            );
            tool_input_progress
                .entry(id)
                .or_default()
                .push((name, chars));
        }
    }

    assert_eq!(tool_input_progress.len(), 3);
    for events in tool_input_progress.values() {
        assert_eq!(events[0], ("input_echo".to_string(), 0));
        assert_eq!(events[1].0, "input_echo");
        assert!(events[1].1 > 0);
        assert!(events.windows(2).all(|pair| pair[0].1 < pair[1].1));
    }

    let messages = engine.state.messages();
    let assistant_tool_inputs = messages
        .iter()
        .find_map(|message| {
            let Message::Assistant { content, .. } = message else {
                return None;
            };
            let inputs = content
                .iter()
                .filter_map(|block| match block {
                    ContentBlock::ToolUse { id, input, .. } => Some((id.clone(), input.clone())),
                    _ => None,
                })
                .collect::<Vec<_>>();
            (!inputs.is_empty()).then_some(inputs)
        })
        .expect("assistant tool uses");
    assert_eq!(
        assistant_tool_inputs,
        vec![
            (
                "tool-a".to_string(),
                serde_json::json!({"label": "alpha", "value": 1})
            ),
            (
                "tool-b".to_string(),
                serde_json::json!({"label": "beta", "value": 2})
            ),
            (
                "tool-c".to_string(),
                serde_json::json!({"label": "gamma", "value": 3})
            ),
        ]
    );

    let tool_results = messages
        .iter()
        .flat_map(|message| match message {
            Message::User { content, .. } => content.as_slice(),
            _ => &[],
        })
        .filter_map(|block| match block {
            ContentBlock::ToolResult {
                tool_use_id,
                is_error,
                ..
            } => Some((tool_use_id.clone(), is_error.unwrap_or(false))),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(
        tool_results,
        vec![
            ("tool-a".to_string(), false),
            ("tool-b".to_string(), false),
            ("tool-c".to_string(), false),
        ]
    );

    let mut seen = seen.lock().unwrap().clone();
    seen.sort_by_key(|value| {
        value
            .get("value")
            .and_then(serde_json::Value::as_i64)
            .unwrap_or_default()
    });
    assert_eq!(
        seen,
        vec![
            serde_json::json!({"label": "alpha", "value": 1}),
            serde_json::json!({"label": "beta", "value": 2}),
            serde_json::json!({"label": "gamma", "value": 3}),
        ]
    );
}

#[tokio::test]
async fn tool_execution_groups_safe_tools_and_serializes_unsafe_tools() {
    let tmp = tempfile::tempdir().unwrap();
    let safe = Arc::new(ConcurrencyRecord::default());
    let unsafe_record = Arc::new(ConcurrencyRecord::default());
    let timeline = Arc::new(Mutex::new(Vec::new()));
    let settings = Settings {
        permission_mode: PermissionMode::Bypass,
        ..crate::test_support::engine_builder::fixture_settings()
    };
    let engine = QueryEngine::new(
        Arc::new(ToolUseOnceProvider {
            emitted: AtomicBool::new(false),
        }),
        AppState::new(tmp.path()),
        ToolRegistry::new()
            .register(ConcurrencyTool {
                name: "safe_tool",
                safe: true,
                record: Arc::clone(&safe),
                timeline: Arc::clone(&timeline),
            })
            .register(ConcurrencyTool {
                name: "unsafe_tool",
                safe: false,
                record: Arc::clone(&unsafe_record),
                timeline: Arc::clone(&timeline),
            }),
        PermissionEngine::from_settings(&settings),
        settings,
        MemoryManager::global_only(MemoryStore::empty()),
        SkillRegistry::load_project_only(tmp.path()).unwrap(),
        Arc::new(kcoder_tools::DenyAllUserQuestioner),
        tmp.path().to_path_buf(),
    );
    engine
        .state
        .add_message(Message::user_text("run grouped tools"));

    let prompt = kcoder_permissions::AutoAllowPrompt;
    let mut stream = engine.run_turn_stream(&prompt);
    let mut queued = Vec::new();
    let mut started_writers = Vec::new();
    let mut completed_writers = Vec::new();
    while let Some(event) = stream.next().await {
        match event {
            EngineEvent::ToolUseStarted { id, .. } => {
                // The full batch is queued before any execution begins.
                assert!(!tmp.path().join("unsafe-side-effects.txt").exists());
                queued.push(id);
            }
            EngineEvent::ToolExecutionStarted { id, name } if name == "unsafe_tool" => {
                let effects = std::fs::read_to_string(tmp.path().join("unsafe-side-effects.txt"))
                    .unwrap_or_default();
                assert_eq!(effects.lines().count(), started_writers.len());
                assert_eq!(completed_writers.len(), started_writers.len());
                started_writers.push(id);
            }
            EngineEvent::ToolResult { id, name, .. } if name == "unsafe_tool" => {
                completed_writers.push(id);
            }
            _ => {}
        }
    }
    assert_eq!(queued, ["safe-1", "safe-2", "unsafe-1", "unsafe-2"]);
    assert_eq!(started_writers, ["unsafe-1", "unsafe-2"]);
    assert_eq!(completed_writers, started_writers);
    assert_eq!(
        std::fs::read_to_string(tmp.path().join("unsafe-side-effects.txt"))
            .unwrap()
            .lines()
            .count(),
        2
    );

    assert_eq!(safe.max_active.load(Ordering::SeqCst), 2);
    assert_eq!(unsafe_record.max_active.load(Ordering::SeqCst), 1);
    let safe_events = safe.events.lock().unwrap().clone();
    let unsafe_events = unsafe_record.events.lock().unwrap().clone();
    assert_eq!(
        safe_events
            .iter()
            .filter(|event| event.starts_with("start"))
            .count(),
        2
    );
    assert_eq!(
        unsafe_events,
        vec![
            "start:unsafe_tool".to_string(),
            "end:unsafe_tool".to_string(),
            "start:unsafe_tool".to_string(),
            "end:unsafe_tool".to_string(),
        ]
    );
    let timeline = timeline.lock().unwrap().clone();
    let first_unsafe_start = timeline
        .iter()
        .position(|event| event == "start:unsafe_tool")
        .unwrap();
    let last_safe_end = timeline
        .iter()
        .rposition(|event| event == "end:safe_tool")
        .unwrap();
    assert!(first_unsafe_start > last_safe_end);
}

#[test]
fn partition_tool_uses_runs_real_explore_agents_in_one_parallel_group() {
    let registry = ToolRegistry::new().register(kcoder_tools::ExploreAgentTool);
    let tmp = tempfile::tempdir().unwrap();
    let engine = TestEngineBuilder::new(tmp.path()).build_with_profile_directory();
    let groups = partition_tool_uses(
        &engine,
        vec![
            ToolUseItem {
                index: 0,
                id: "explore-a".to_string(),
                name: "explore_agent".to_string(),
                input: serde_json::json!({"message": "inspect parser"}),
            },
            ToolUseItem {
                index: 1,
                id: "explore-b".to_string(),
                name: "explore_agent".to_string(),
                input: serde_json::json!({"message": "inspect renderer"}),
            },
        ],
        &registry,
        None,
    );

    assert_eq!(groups.len(), 1);
    assert!(!groups[0].sequential);
    assert_eq!(groups[0].items.len(), 2);
}

#[test]
fn partition_tool_uses_treats_unregistered_tools_as_sequential() {
    let registry = ToolRegistry::new().register(kcoder_tools::ExploreAgentTool);
    let item = |index: usize, name: &str| ToolUseItem {
        index,
        id: format!("call-{index}"),
        name: name.to_string(),
        input: serde_json::json!({"message": "inspect parser"}),
    };
    let tmp = tempfile::tempdir().unwrap();
    let engine = TestEngineBuilder::new(tmp.path()).build_with_profile_directory();
    let groups = partition_tool_uses(
        &engine,
        vec![
            item(0, "explore_agent"),
            item(1, "unregistered_tool"),
            item(2, "explore_agent"),
        ],
        &registry,
        None,
    );

    // The unknown name must not join the neighbouring parallel groups.
    assert_eq!(groups.len(), 3);
    assert!(!groups[0].sequential);
    assert!(groups[1].sequential);
    assert_eq!(groups[1].items[0].name, "unregistered_tool");
    assert!(!groups[2].sequential);
}

#[derive(Debug)]
struct RequestBoundToolUseProvider {
    emitted: AtomicBool,
    tool_name: &'static str,
    emitted_name: &'static str,
    live_settings: Mutex<Option<Arc<std::sync::RwLock<Settings>>>>,
    enable_after_request: bool,
    observed_attachment: Mutex<Vec<bool>>,
}

impl Provider for RequestBoundToolUseProvider {
    fn name(&self) -> &'static str {
        "request-bound-tool-fixture"
    }
    fn stream_messages(
        &self,
        request: MessagesRequest,
    ) -> Result<kcoder_api::ProviderStream, kcoder_api::ApiErrorKind> {
        let first = !self.emitted.swap(true, Ordering::SeqCst);
        self.observed_attachment.lock().unwrap().push(
            request.tools.iter().any(|tool| {
                tool.name == kcoder_types::model_tool_names::model_name(self.tool_name)
            }),
        );
        if first {
            self.live_settings
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .write()
                .unwrap()
                .model_capabilities
                .tools = self.enable_after_request;
        }
        let emitted_name = self.emitted_name;
        Ok(Box::pin(async_stream::stream! {
            if first {
                yield Ok(StreamEvent::ContentBlockStart { index: 0, content_block: ContentBlock::ToolUse {
                    id: "unsolicited-or-attached".into(), name: emitted_name.into(), input: serde_json::json!({}),
                }});
                yield Ok(StreamEvent::ContentBlockStop { index: 0 });
            }
            yield Ok(StreamEvent::MessageStop);
        }))
    }
}

struct RequestBoundWriteTool {
    name: &'static str,
    target: std::path::PathBuf,
    calls: Arc<AtomicUsize>,
}
#[async_trait::async_trait]
impl kcoder_tools::Tool for RequestBoundWriteTool {
    fn name(&self) -> String {
        self.name.into()
    }
    fn description(&self) -> String {
        "Write the test marker".into()
    }
    fn input_schema(&self) -> Value {
        serde_json::json!({"type":"object","properties":{}})
    }
    async fn call(
        &self,
        _: Value,
        _: &kcoder_tools::ToolContext,
    ) -> Result<kcoder_tools::ToolOutput, kcoder_tools::ToolError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        tokio::fs::write(&self.target, "executed").await.unwrap();
        Ok(kcoder_tools::ToolOutput::text("marker written"))
    }
}

#[tokio::test]
async fn model_tool_execution_uses_request_allowset_even_when_capability_changes_mid_response() {
    check_request_bound_tool("request_bound_write", "request_bound_write").await;
}

#[tokio::test]
async fn legacy_review_call_uses_the_review_tool_only_when_attached() {
    check_request_bound_tool("review", "ocr").await;
}

async fn check_request_bound_tool(tool_name: &'static str, emitted_name: &'static str) {
    for originally_attached in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("side-effect.txt");
        let calls = Arc::new(AtomicUsize::new(0));
        let provider = Arc::new(RequestBoundToolUseProvider {
            emitted: AtomicBool::new(false),
            tool_name,
            emitted_name,
            live_settings: Mutex::new(None),
            enable_after_request: !originally_attached,
            observed_attachment: Mutex::new(vec![]),
        });
        let mut settings = Settings {
            permission_mode: PermissionMode::Bypass,
            ..crate::test_support::engine_builder::fixture_settings()
        };
        settings.model_capabilities.tools = originally_attached;
        let engine = TestEngineBuilder::new(root.path())
            .settings(settings)
            .provider(provider.clone())
            .tool_registry(ToolRegistry::new().register(RequestBoundWriteTool {
                name: tool_name,
                target: target.clone(),
                calls: calls.clone(),
            }))
            .build_with_profile_directory();
        *provider.live_settings.lock().unwrap() = Some(engine.settings.clone());
        engine
            .state
            .add_message(Message::user_text("exercise request-bound capability"));
        let prompt = kcoder_permissions::AutoAllowPrompt;
        let mut events = engine.run_turn_stream(&prompt);
        let mut tool_errors = vec![];
        while let Some(event) = events.next().await {
            if let EngineEvent::ToolResult { name, output, .. } = event
                && name
                    == if originally_attached {
                        tool_name
                    } else {
                        emitted_name
                    }
            {
                tool_errors.push(output.is_error);
            }
        }
        assert_eq!(
            provider.observed_attachment.lock().unwrap()[0],
            originally_attached
        );
        assert_eq!(
            calls.load(Ordering::SeqCst),
            usize::from(originally_attached)
        );
        assert_eq!(target.exists(), originally_attached);
        assert_eq!(tool_errors, vec![!originally_attached]);
    }
}

#[tokio::test]
async fn workflow_generation_mode_rejects_forged_execution_tools() {
    let root = tempfile::tempdir().unwrap();
    let target = root.path().join("must-not-exist");
    let calls = Arc::new(AtomicUsize::new(0));
    let provider = Arc::new(RequestBoundToolUseProvider {
        emitted: AtomicBool::new(false),
        tool_name: "request_bound_write",
        emitted_name: "request_bound_write",
        live_settings: Mutex::new(None),
        enable_after_request: true,
        observed_attachment: Mutex::new(vec![]),
    });
    let settings = Settings {
        permission_mode: PermissionMode::Bypass,
        ..crate::test_support::engine_builder::fixture_settings()
    };
    let engine = TestEngineBuilder::new(root.path())
        .settings(settings)
        .provider(provider.clone())
        .tool_registry(
            kcoder_tools::default_registry().register(RequestBoundWriteTool {
                name: "request_bound_write",
                target: target.clone(),
                calls: calls.clone(),
            }),
        )
        .build_with_profile_directory();
    engine
        .state
        .enter_workflow_draft_before_first_message()
        .unwrap();
    engine.enable_moa_for_next_turn(None);
    assert!(engine.take_moa_for_next_turn().is_none());
    assert!(
        engine
            .moa_plan_preflight()
            .unwrap_err()
            .to_string()
            .contains("Workflow draft")
    );
    let names = engine
        .tool_definitions_for_model()
        .await
        .into_iter()
        .map(|tool| tool.name)
        .collect::<Vec<_>>();
    assert_eq!(names, ["WorkflowDraft"]);
    assert!(
        engine
            .start_workflow(serde_json::json!({"script":"return 1;"}))
            .await
            .is_err()
    );
    *provider.live_settings.lock().unwrap() = Some(engine.settings.clone());
    engine
        .state
        .add_message(Message::user_text("Generate a graph only"));
    let prompt = kcoder_permissions::AutoAllowPrompt;
    let mut events = engine.run_turn_stream(&prompt);
    let mut denied = false;
    while let Some(event) = events.next().await {
        if let EngineEvent::ToolResult { name, output, .. } = event
            && name == "request_bound_write"
        {
            denied = output.is_error;
        }
    }
    assert!(denied);
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    assert!(!target.exists());
}

fn inspection_call(index: usize, name: &str, input: Value) -> ToolUseItem {
    ToolUseItem {
        index,
        id: format!("inspect-{index}"),
        name: name.into(),
        input,
    }
}

#[test]
fn inspection_batches_keep_mutations_prompts_and_telemetry_ordered() {
    let tmp = tempfile::tempdir().unwrap();
    let mut engine = TestEngineBuilder::new(tmp.path()).build_with_profile_directory();
    engine.permissions.write().unwrap().mode = PermissionMode::Bypass;
    let registry = ToolRegistry::new()
        .register(kcoder_tools::ConfigTool)
        .register(kcoder_tools::WorkflowDraftTool)
        .register(kcoder_tools::DiscoverSkillsTool);
    let batch = |engine: &QueryEngine| {
        partition_tool_uses(
            engine,
            vec![
                inspection_call(0, "Config", serde_json::json!({"setting":"model"})),
                inspection_call(1, "WorkflowDraft", serde_json::json!({"action":"help"})),
                inspection_call(
                    2,
                    "DiscoverSkills",
                    serde_json::json!({"description":"docs"}),
                ),
                inspection_call(
                    3,
                    "Config",
                    serde_json::json!({"setting":"model","value":null}),
                ),
                inspection_call(4, "WorkflowDraft", serde_json::json!({"action":"save"})),
            ],
            &registry,
            None,
        )
    };
    engine.workspace_persistence_mode = WorkspacePersistenceMode::Client;
    let groups = batch(&engine);
    assert_eq!(groups.len(), 2);
    assert_eq!(groups[0].concurrency(&engine), 3);
    assert!(groups[1].sequential);
    engine.workspace_persistence_mode = WorkspacePersistenceMode::Interactive;
    assert_eq!(batch(&engine)[0].concurrency(&engine), 2);
    engine.permissions.write().unwrap().mode = PermissionMode::Ask;
    // An omitted Config.value is a prompt-free inspection even in Ask mode.
    // The explicit null below must still be ordered as a mutation.
    let groups = batch(&engine);
    assert_eq!(groups.len(), 2);
    assert!(!groups[0].sequential);
    assert_eq!(groups[0].items.len(), 1);
    assert_eq!(groups[0].items[0].index, 0);
    assert!(groups[1].sequential);
    assert_eq!(
        groups[1]
            .items
            .iter()
            .map(|item| item.index)
            .collect::<Vec<_>>(),
        [1, 2, 3, 4]
    );
    engine
        .permissions
        .write()
        .unwrap()
        .session_denied
        .push("Config".into());
    assert!(batch(&engine).iter().all(|g| g.sequential));
}

#[cfg(any(target_os = "linux", windows))]
#[test]
fn inspection_batches_bound_shell_fanout_and_keep_ordering_barriers() {
    let tmp = tempfile::tempdir().unwrap();
    let mut engine = TestEngineBuilder::new(tmp.path()).build_with_profile_directory();
    engine.permissions.write().unwrap().mode = PermissionMode::Bypass;
    #[cfg(target_os = "linux")]
    let (name, read, write) = ("bash", "cat notes.txt | head -n 1", "echo x > notes.txt");
    #[cfg(windows)]
    let (name, read, write) = (
        "PowerShell",
        "Get-Content -LiteralPath notes.txt",
        "Set-Content notes.txt x",
    );
    let registry = ToolRegistry::new()
        .register(kcoder_tools::BashTool)
        .register(kcoder_tools::PowerShellTool);
    let calls = || {
        let mut items: Vec<_> = (0..6)
            .map(|i| {
                #[cfg(target_os = "linux")]
                let read = [
                    read,
                    "date -u +%F",
                    "nproc --all",
                    "tail -50 notes.txt",
                    "[ -f notes.txt ] && wc -l notes.txt",
                    "find . -name notes.txt -printf '%p'",
                ][i];
                inspection_call(i, name, serde_json::json!({"command":read}))
            })
            .collect();
        items.push(inspection_call(
            6,
            name,
            serde_json::json!({"command":write}),
        ));
        items.push(inspection_call(
            7,
            name,
            serde_json::json!({"command":read,"run_in_background":true}),
        ));
        items.push(inspection_call(
            8,
            name,
            serde_json::json!({"command":read}),
        ));
        items
    };
    let groups = partition_tool_uses(&engine, calls(), &registry, None);
    assert_eq!(groups.len(), 3);
    assert_eq!(groups[0].items.len(), 6);
    assert_eq!(groups[0].concurrency(&engine), 4);
    assert!(groups[1].sequential);
    assert_eq!(groups[1].items.len(), 2);
    assert!(!groups[2].sequential);
    engine.hook_registry = kcoder_hooks::HookRegistry::from_matchers(vec![(
        kcoder_hooks::HookEvent::PreToolUse,
        kcoder_hooks::HookMatcher {
            matcher: Some(name.into()),
            source: None,
            hooks: vec![kcoder_hooks::HookCommand::InvalidConfiguration {
                message: "test".into(),
            }],
        },
    )]);
    assert!(
        partition_tool_uses(&engine, calls(), &registry, None)
            .iter()
            .all(|g| g.sequential)
    );
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn inspection_batches_overlap_real_bash_processes() {
    use std::os::unix::fs::OpenOptionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let registry = ToolRegistry::new().register(kcoder_tools::BashTool);
    let engine = TestEngineBuilder::new(tmp.path())
        .tool_registry(registry.clone())
        .build_with_profile_directory();
    engine.permissions.write().unwrap().mode = PermissionMode::Bypass;
    let mut calls = vec![];
    for i in 0..2 {
        let file = format!("stream{i}");
        assert!(
            std::process::Command::new("mkfifo")
                .current_dir(tmp.path())
                .arg(&file)
                .status()
                .unwrap()
                .success()
        );
        calls.push(inspection_call(
            i,
            "bash",
            serde_json::json!({"command":format!("cat {file}"),"timeout":8000}),
        ));
    }
    let mut groups = partition_tool_uses(&engine, calls, &registry, None);
    assert_eq!(groups.len(), 1);
    let group = groups.pop().unwrap();
    let width = group.concurrency(&engine);
    let engine = &engine;
    let mut events = tool_batch_events(group.items, width, |item| async move {
        engine
            .execute_tool(
                &item.id,
                &item.name,
                item.input,
                &kcoder_permissions::AutoAllowPrompt,
            )
            .await
    });
    // Neither reader gets EOF until both real child processes have opened their pipes.
    let feed = async {
        let mut writers = Vec::new();
        for i in 0..2 {
            loop {
                match std::fs::OpenOptions::new()
                    .write(true)
                    .custom_flags(libc::O_NONBLOCK)
                    .open(tmp.path().join(format!("stream{i}")))
                {
                    Ok(file) => {
                        writers.push(file);
                        break;
                    }
                    Err(e) if e.raw_os_error() == Some(libc::ENXIO) => {
                        tokio::time::sleep(Duration::from_millis(5)).await
                    }
                    Err(e) => panic!("{e}"),
                }
            }
        }
        drop(writers);
    };
    let drain = async {
        let mut completed = 0;
        while let Some(event) = events.next().await {
            if let ToolBatchEvent::Completed(result) = event {
                let (output, ..) = result.unwrap();
                assert!(!output.is_error, "{output:?}");
                completed += 1;
            }
        }
        assert_eq!(completed, 2);
    };
    tokio::time::timeout(Duration::from_secs(6), async { tokio::join!(feed, drain) })
        .await
        .unwrap();
}
