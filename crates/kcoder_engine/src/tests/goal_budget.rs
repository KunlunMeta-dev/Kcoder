#[derive(Debug)]
struct UsageThenTextProvider {
    usage: Usage,
}

fn goal_usage_frame(input: u32, output: u32, total: Option<u32>, read: Option<u32>) -> Usage {
    Usage {
        input_tokens: input,
        output_tokens: output,
        total_tokens: total,
        cache_creation_input_tokens: None,
        cache_read_input_tokens: read,
        iterations: None,
    }
}

fn goal_usage_delta(usage: Usage) -> StreamEvent {
    StreamEvent::MessageDelta {
        delta: kcoder_types::MessageDeltaFields {
            stop_reason: None,
            stop_sequence: None,
            usage: Some(usage),
        },
    }
}

async fn run_goal_usage_frames(
    batches: Vec<Vec<StreamEvent>>,
    budget: u64,
) -> (
    kcoder_state::Goal,
    UsageAccumulator,
    usize,
    Vec<EngineEvent>,
) {
    let root = tempfile::tempdir().unwrap();
    let (provider, calls) = SequentialEventsProvider::new(batches);
    let engine = test_engine_with_settings(
        Arc::new(provider),
        root.path(),
        Settings {
            max_retries: 1,
            retry_base_delay_ms: 0,
            ..Settings::default()
        },
    );
    engine.state.set_goal("check budget", Some(budget));
    engine.state.add_message(Message::user_text("go"));
    let events = engine
        .run_turn_stream(&kcoder_permissions::AutoAllowPrompt)
        .collect::<Vec<_>>()
        .await;
    let calls = *calls.lock().unwrap();
    (
        engine.state.goal().unwrap(),
        engine.cumulative_usage(),
        calls,
        events,
    )
}

#[tokio::test]
async fn goal_budget_keeps_anthropic_cache_writes_and_output_only_deltas() {
    let mut batch = simple_text_events("done");
    let StreamEvent::MessageStart { message } = &mut batch[0] else {
        unreachable!()
    };
    let mut start = goal_usage_frame(5, 1, None, Some(9_000));
    start.cache_creation_input_tokens = Some(3);
    message.usage = Some(start);
    batch.insert(1, goal_usage_delta(goal_usage_frame(0, 2, None, None)));
    batch.insert(2, goal_usage_delta(goal_usage_frame(0, 6, None, None)));
    let (goal, usage, _, events) = run_goal_usage_frames(vec![batch], 15).await;
    assert_eq!(goal.tokens_used, 14);
    assert_eq!(goal.status, GoalStatus::Active, "{events:?}");
    assert_eq!(usage.total(), 9_014);
    assert_eq!(usage.cache_creation_input_tokens, 3);
    assert_eq!(usage.cache_read_input_tokens, 9_000);
}

#[tokio::test]
async fn goal_budget_waits_for_the_final_cache_split_before_charging_provisional_input() {
    let mut batch = simple_text_events("done");
    let StreamEvent::MessageStart { message } = &mut batch[0] else {
        unreachable!()
    };
    message.usage = Some(goal_usage_frame(65_174, 0, None, None));
    let mut split = goal_usage_frame(5_825, 1_518, None, Some(33_792));
    split.cache_creation_input_tokens = Some(0);
    batch.insert(4, goal_usage_delta(split));
    let (goal, usage, _, events) = run_goal_usage_frames(vec![batch], 7_344).await;
    assert_eq!(goal.tokens_used, 7_343);
    assert_eq!(goal.status, GoalStatus::Active, "{events:?}");
    assert_eq!(usage.total(), 41_135);
    assert_eq!(usage.input_tokens, 5_825);
}

#[tokio::test]
async fn goal_budget_deduplicates_cumulative_cached_usage_even_after_message_stop() {
    let mut batch = simple_text_events("done");
    let final_usage = goal_usage_frame(1_000, 13, Some(1_013), Some(950));
    batch.insert(
        1,
        goal_usage_delta(goal_usage_frame(1_000, 3, Some(1_003), Some(950))),
    );
    batch.insert(2, goal_usage_delta(final_usage.clone()));
    batch.push(goal_usage_delta(final_usage));
    let (goal, usage, _, events) = run_goal_usage_frames(vec![batch], 64).await;
    assert_eq!(goal.tokens_used, 63);
    assert_eq!(goal.status, GoalStatus::Active, "{events:?}");
    assert_eq!(usage.total(), 1_013);
    assert_eq!(usage.cache_read_input_tokens, 950);
}

#[tokio::test]
async fn goal_budget_counts_each_retry_once_and_never_retries_a_spent_budget() {
    for (budget, expected_calls) in [(11, 2), (5, 1)] {
        let usage = goal_usage_frame(1_000, 2, Some(1_002), Some(997));
        let first = vec![
            goal_usage_delta(usage.clone()),
            StreamEvent::Error {
                error: kcoder_types::ApiError {
                    error_type: "overloaded_error".into(),
                    message: "fixture".into(),
                },
            },
        ];
        let mut second = simple_text_events("recovered");
        second.insert(1, goal_usage_delta(usage));
        let (goal, usage, calls, events) = run_goal_usage_frames(vec![first, second], budget).await;
        assert_eq!(calls, expected_calls, "{events:?}");
        assert_eq!(goal.tokens_used, 5 * expected_calls as u64);
        assert_eq!(usage.total(), 1_002 * expected_calls as u64);
        assert_eq!(goal.status == GoalStatus::BudgetLimited, budget == 5);
    }
}

#[tokio::test]
async fn goal_budget_grace_excludes_cached_reads_even_as_the_breakdown_grows() {
    let mut batch = simple_text_events("done");
    batch.insert(
        1,
        goal_usage_delta(goal_usage_frame(10, 1, Some(11), Some(0))),
    );
    batch.insert(
        2,
        goal_usage_delta(goal_usage_frame(8_010, 2, Some(8_012), Some(8_000))),
    );
    let (goal, usage, _, events) = run_goal_usage_frames(vec![batch], 11).await;
    assert_eq!(goal.status, GoalStatus::BudgetLimited);
    assert_eq!(usage.total(), 8_012);
    assert!(
        !events
            .iter()
            .any(|event| matches!(event, EngineEvent::StreamAborted { .. })),
        "{events:?}"
    );
}

#[tokio::test]
async fn goal_budget_partial_usage_applies_the_selected_wire_format() {
    use kcoder_config::ApiFormat;
    for (format, goal_tokens, full_tokens) in [
        (ApiFormat::AnthropicMessages, 100, 180),
        (ApiFormat::OpenaiChatCompletions, 20, 100),
        (ApiFormat::OpenaiResponses, 20, 100),
        (ApiFormat::GeminiGenerateContent, 20, 100),
    ] {
        let root = tempfile::tempdir().unwrap();
        let engine = TestEngineBuilder::new(root.path()).build();
        engine.state.set_goal("partial usage", Some(goal_tokens));
        let mut attempt = AttemptUsage::new(&engine, Some(format));
        let (delta, stop) = attempt.charge(goal_usage_frame(100, 0, None, Some(80)), true);
        assert_eq!(delta, goal_tokens, "{format:?}");
        assert!(stop.is_some(), "{format:?}");
        assert_eq!(engine.cumulative_usage().total(), full_tokens);
    }
}

#[tokio::test]
async fn goal_budget_late_cache_usage_preserves_output_and_settles_unknown_prompt_once() {
    for late_cache in [true, false] {
        let mut batch = simple_text_events("done");
        batch.insert(
            1,
            goal_usage_delta(goal_usage_frame(800, 3, Some(803), None)),
        );
        if late_cache {
            batch.push(goal_usage_delta(goal_usage_frame(
                800,
                6,
                Some(806),
                Some(790),
            )));
        }
        let (goal, usage, _, events) = run_goal_usage_frames(vec![batch], 17).await;
        assert_eq!(
            goal.tokens_used,
            if late_cache { 16 } else { 803 },
            "{events:?}"
        );
        assert_eq!(goal.status == GoalStatus::Active, late_cache);
        assert_eq!(usage.total(), if late_cache { 806 } else { 803 });
    }
}

#[tokio::test]
async fn goal_budget_provisional_prompt_is_settled_on_drop_only_for_its_owner() {
    let root = tempfile::tempdir().unwrap();
    let engine = TestEngineBuilder::new(root.path()).build();
    engine.state.set_goal("original", Some(21));
    for replace in [false, true] {
        let mut attempt = AttemptUsage::new(&engine, None);
        let (delta, trip) = attempt.charge(goal_usage_frame(20, 0, None, None), true);
        assert_eq!(delta, 0);
        assert!(trip.is_none());
        if replace {
            engine.state.set_goal("replacement", Some(1));
        }
        drop(attempt);
        let goal = engine.state.goal().unwrap();
        assert_eq!(goal.tokens_used, if replace { 0 } else { 20 });
        assert_eq!(goal.status, GoalStatus::Active);
    }
    assert_eq!(engine.cumulative_usage().total(), 40);
}

#[tokio::test]
async fn newly_active_goal_defers_the_next_child_usage_to_the_real_budget_boundary() {
    let root = tempfile::tempdir().unwrap();
    let engine = crate::test_support::engine_builder::TestEngineBuilder::new(root.path()).build();
    let mut current = AttemptUsage::new(&engine, None);
    let mut usage = goal_usage_frame(1_003, 4, Some(1_007), Some(1_000));
    assert!(current.try_charge_unbudgeted_child_usage(&usage));
    assert_eq!(engine.cumulative_usage().output_tokens, 4);
    engine.state.set_goal("owned budget", Some(2));
    usage.output_tokens = 6;
    usage.total_tokens = Some(1_009);
    assert!(!current.try_charge_unbudgeted_child_usage(&usage));
    assert_eq!(current.snapshot.as_ref().unwrap().output_tokens, 4);
    assert_eq!(engine.cumulative_usage().output_tokens, 4);
    assert_eq!(engine.state.goal().unwrap().tokens_used, 0);
    assert!(current.charge(usage, false).1.is_some());
    assert_eq!(engine.cumulative_usage().output_tokens, 6);
    assert_eq!(engine.cumulative_usage().total(), 1_009);
    assert_eq!(engine.cumulative_usage().cache_read_input_tokens, 1_000);
    let goal = engine.state.goal().unwrap();
    assert_eq!(goal.tokens_used, 2);
    assert_eq!(goal.status, kcoder_state::GoalStatus::BudgetLimited);
}

impl Provider for UsageThenTextProvider {
    fn name(&self) -> &'static str {
        "usage-then-text"
    }

    fn stream_messages(
        &self,
        _request: MessagesRequest,
    ) -> Result<kcoder_api::ProviderStream, kcoder_api::ApiErrorKind> {
        let usage = self.usage.clone();
        let stream = async_stream::stream! {
            yield Ok(StreamEvent::MessageDelta {
                delta: kcoder_types::MessageDeltaFields {
                    stop_reason: None,
                    stop_sequence: None,
                    usage: Some(usage),
                },
            });
            yield Ok(StreamEvent::ContentBlockStart {
                index: 0,
                content_block: ContentBlock::Text {
                    text: "should not stream after budget".to_string(),
                },
            });
            yield Ok(StreamEvent::MessageStop);
        };
        Ok(Box::pin(stream))
    }
}

#[tokio::test]
async fn goal_feature_disabled_hides_and_rejects_goal_tools() {
    let tmp = tempfile::tempdir().unwrap();
    let settings = Settings {
        goal_enabled: false,
        ..Settings::default()
    };
    let engine = QueryEngine::new(
        Arc::new(EmptyProvider),
        AppState::new(tmp.path()),
        kcoder_tools::default_registry(),
        PermissionEngine::from_settings(&settings),
        settings,
        MemoryManager::global_only(MemoryStore::empty()),
        SkillRegistry::load_project_only(tmp.path()).unwrap(),
        Arc::new(kcoder_tools::DenyAllUserQuestioner),
        tmp.path().to_path_buf(),
    );

    let tool_names = engine
        .tool_definitions_for_model()
        .await
        .into_iter()
        .map(|definition| definition.name)
        .collect::<Vec<_>>();
    assert!(!tool_names.iter().any(|name| is_goal_tool_name(name)));

    let (output, decision, _, _) = engine
        .execute_tool(
            "tool-1",
            "get_goal",
            serde_json::json!({}),
            &kcoder_permissions::AutoAllowPrompt,
        )
        .await
        .unwrap();

    assert!(output.is_error);
    assert_eq!(decision, PermissionDecision::Deny);
}

#[tokio::test]
async fn goal_budget_trip_lets_in_flight_response_finish_within_grace() {
    let tmp = tempfile::tempdir().unwrap();
    let engine = test_engine_with_settings(
        Arc::new(UsageThenTextProvider {
            usage: Usage {
                input_tokens: 20,
                output_tokens: 1,
                cache_creation_input_tokens: None,
                cache_read_input_tokens: None,
                total_tokens: None,
                iterations: None,
            },
        }),
        tmp.path(),
        Settings::default(),
    );
    engine.state.set_goal_prepared_with_mode(
        "orchestrate under budget",
        None,
        Some(10),
        kcoder_state::GoalMode::Arrangement,
    );
    engine.state.add_message(Message::user_text("go"));
    let running_agent = engine
        .background_jobs
        .spawn_subagent_with_cap(
            "Plan agent: slow plan",
            Box::pin(async move {
                tokio::time::sleep(Duration::from_secs(60)).await;
                ToolOutput::text("should not finish")
            }),
            Some(1),
        )
        .expect("background subagent should start");

    let prompt = kcoder_permissions::AutoAllowPrompt;
    crate::test_support::engine_builder::initialize_owned_native_profile(&engine).unwrap();
    let events = engine.run_turn_stream(&prompt).collect::<Vec<_>>().await;

    assert!(events.iter().any(|event| {
            matches!(event, EngineEvent::SystemNotice(text) if text.contains("UltGoal token budget reached") && text.contains("Cancelled 1 running sub-agent") && text.contains("grace"))
        }));
    assert!(
        !events
            .iter()
            .any(|event| matches!(event, EngineEvent::StreamAborted { .. })),
        "the in-flight response must finish within the grace instead of aborting"
    );
    assert_eq!(
        engine.state.goal().unwrap().status,
        kcoder_state::GoalStatus::BudgetLimited
    );
    assert!(engine.state.task(&running_agent).is_none());
    assert!(
        engine
            .state
            .messages()
            .iter()
            .any(|message| message.preview(4096).contains("should not stream")),
        "the wrap-up response must be preserved in history"
    );
}

#[tokio::test]
async fn goal_budget_grace_overflow_aborts_but_preserves_partial_response() {
    #[derive(Debug)]
    struct GraceOverflowProvider;

    impl Provider for GraceOverflowProvider {
        fn name(&self) -> &'static str {
            "grace-overflow"
        }

        fn stream_messages(
            &self,
            _request: MessagesRequest,
        ) -> Result<kcoder_api::ProviderStream, kcoder_api::ApiErrorKind> {
            let stream = async_stream::stream! {
                yield Ok(StreamEvent::MessageDelta {
                    delta: kcoder_types::MessageDeltaFields {
                        stop_reason: None,
                        stop_sequence: None,
                        usage: Some(Usage {
                            input_tokens: 20,
                            output_tokens: 1,
                            cache_creation_input_tokens: None,
                            cache_read_input_tokens: None,
                            total_tokens: None,
                            iterations: None,
                        }),
                    },
                });
                yield Ok(StreamEvent::ContentBlockStart {
                    index: 0,
                    content_block: ContentBlock::Text {
                        text: "partial wrap-up text".to_string(),
                    },
                });
                // Exceed the 4000-token grace: the wrap-up keeps spending.
                yield Ok(StreamEvent::MessageDelta {
                    delta: kcoder_types::MessageDeltaFields {
                        stop_reason: None,
                        stop_sequence: None,
                        usage: Some(Usage {
                            input_tokens: 20,
                            output_tokens: 6_000,
                            cache_creation_input_tokens: None,
                            cache_read_input_tokens: None,
                            total_tokens: None,
                            iterations: None,
                        }),
                    },
                });
                yield Ok(StreamEvent::ContentBlockDelta {
                    index: 0,
                    delta: ContentDelta::TextDelta {
                        text: " NEVER STREAMED".to_string(),
                    },
                });
                yield Ok(StreamEvent::MessageStop);
            };
            Ok(Box::pin(stream))
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let engine = test_engine_with_settings(
        Arc::new(GraceOverflowProvider),
        tmp.path(),
        Settings::default(),
    );
    engine
        .state
        .set_goal_prepared("wrap up under budget", None, Some(10));
    engine.state.add_message(Message::user_text("go"));

    let prompt = kcoder_permissions::AutoAllowPrompt;
    crate::test_support::engine_builder::initialize_owned_native_profile(&engine).unwrap();
    let events = engine.run_turn_stream(&prompt).collect::<Vec<_>>().await;

    assert!(events.iter().any(|event| {
        matches!(event, EngineEvent::StreamAborted { reason } if reason.contains("grace exhausted"))
    }));
    assert_eq!(
        engine.state.goal().unwrap().status,
        kcoder_state::GoalStatus::BudgetLimited
    );
    let transcript: String = engine
        .state
        .messages()
        .iter()
        .map(|message| message.preview(4096))
        .collect();
    assert!(
        transcript.contains("partial wrap-up text"),
        "the preserved partial response is missing: {transcript}"
    );
    assert!(
        transcript.contains("turn truncated: goal token budget exhausted"),
        "the truncation note is missing: {transcript}"
    );
    assert!(
        !transcript.contains("NEVER STREAMED"),
        "content after the grace cut-off must not be preserved: {transcript}"
    );
}

#[tokio::test]
async fn goal_budget_trip_stops_turn_at_next_subturn_boundary() {
    #[derive(Debug)]
    struct ToolCallAfterTripProvider {
        calls: Arc<std::sync::atomic::AtomicUsize>,
    }

    impl Provider for ToolCallAfterTripProvider {
        fn name(&self) -> &'static str {
            "tool-call-after-trip"
        }

        fn stream_messages(
            &self,
            _request: MessagesRequest,
        ) -> Result<kcoder_api::ProviderStream, kcoder_api::ApiErrorKind> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let stream = async_stream::stream! {
                yield Ok(StreamEvent::MessageDelta {
                    delta: kcoder_types::MessageDeltaFields {
                        stop_reason: None,
                        stop_sequence: None,
                        usage: Some(Usage {
                            input_tokens: 20,
                            output_tokens: 1,
                            cache_creation_input_tokens: None,
                            cache_read_input_tokens: None,
                            total_tokens: None,
                            iterations: None,
                        }),
                    },
                });
                yield Ok(StreamEvent::ContentBlockStart {
                    index: 0,
                    content_block: ContentBlock::ToolUse {
                        id: "call-1".to_string(),
                        name: "bash".to_string(),
                        input: serde_json::json!({}),
                    },
                });
                yield Ok(StreamEvent::ContentBlockDelta {
                    index: 0,
                    delta: ContentDelta::InputJsonDelta {
                        partial_json: r#"{"command":"echo boundary-tool-ran"}"#.to_string(),
                    },
                });
                yield Ok(StreamEvent::ContentBlockStop { index: 0 });
                yield Ok(StreamEvent::MessageStop);
            };
            Ok(Box::pin(stream))
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let engine = test_engine_with_settings(
        Arc::new(ToolCallAfterTripProvider {
            calls: Arc::clone(&calls),
        }),
        tmp.path(),
        Settings::default(),
    );
    engine
        .state
        .set_goal_prepared("stop at the boundary", None, Some(10));
    engine.state.add_message(Message::user_text("go"));

    let prompt = kcoder_permissions::AutoAllowPrompt;
    crate::test_support::engine_builder::initialize_owned_native_profile(&engine).unwrap();
    let events = engine.run_turn_stream(&prompt).collect::<Vec<_>>().await;

    assert!(events.iter().any(|event| {
        matches!(event, EngineEvent::SystemNotice(text) if text.contains("no further API calls"))
    }));
    assert_eq!(
        calls.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "no new API call may start once the budget has tripped"
    );
    assert!(
        engine
            .state
            .messages()
            .iter()
            .any(|message| message.preview(4096).contains("boundary-tool-ran")),
        "tool calls in the finishing response still execute"
    );
    assert_eq!(
        engine.state.goal().unwrap().status,
        kcoder_state::GoalStatus::BudgetLimited
    );
}

#[tokio::test]
async fn goal_audit_epoch_counts_outer_execution_not_host_scheduling() {
    let tmp = tempfile::tempdir().unwrap();
    let engine = test_engine_with_settings(
        Arc::new(UsageThenTextProvider {
            usage: Usage {
                input_tokens: 1,
                output_tokens: 1,
                cache_creation_input_tokens: None,
                cache_read_input_tokens: None,
                total_tokens: None,
                iterations: None,
            },
        }),
        tmp.path(),
        Settings::default(),
    );
    let goal = engine.state.set_goal("ship", None);
    for expected in [1, 2] {
        if expected == 2 {
            engine.state.record_goal_continuation_start(&goal.goal_id);
        }
        engine.state.add_message(Message::user_text("continue"));
        let _ = engine
            .run_turn_stream(&kcoder_permissions::AutoAllowPrompt)
            .collect::<Vec<_>>()
            .await;
        assert_eq!(engine.state.goal().unwrap().turn_count, expected);
    }
    assert_eq!(engine.state.goal().unwrap().continuation_count, 1);
}

#[tokio::test]
async fn goal_audit_explicit_cancel_stops_turn_and_live_subagents() {
    let tmp = tempfile::tempdir().unwrap();
    let engine =
        test_engine_with_settings(Arc::new(EmptyProvider), tmp.path(), Settings::default());
    engine.state.set_goal("ship", None);
    let id = engine
        .background_jobs
        .spawn_subagent_with_cap(
            "owned agent",
            Box::pin(async {
                tokio::time::sleep(Duration::from_secs(60)).await;
                ToolOutput::text("unexpected completion")
            }),
            Some(1),
        )
        .unwrap();
    engine
        .state
        .update_goal_status(kcoder_state::GoalStatus::Cancelled);
    let turn_cancel = CancellationToken::new();
    assert_eq!(engine.cancel_goal_execution(Some(&turn_cancel)), 1);
    assert!(turn_cancel.is_cancelled());
    assert!(
        !engine.cancel_token().is_cancelled(),
        "the reusable engine must accept later conversations"
    );
    assert!(!engine.state.tasks().contains_key(&id));
    assert_eq!(
        engine.state.goal().unwrap().status,
        kcoder_state::GoalStatus::Cancelled
    );
}
