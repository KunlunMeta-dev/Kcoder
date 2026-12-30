#[tokio::test]
async fn partial_text_recovers_across_split_unicode_and_repeated_disconnects() {
    let tmp = tempfile::tempdir().unwrap();
    let prefix = |text: &str| simple_text_events(text).into_iter().take(3).collect::<Vec<_>>();
    let mut extended = prefix("上海🌧");
    extended.push(StreamEvent::Error { error: kcoder_types::ApiError {
        error_type: "server_error".into(), message: "temporary".into(),
    }});
    let mut final_response = simple_text_events("海🌧转晴");
    final_response[1] = StreamEvent::ContentBlockStart {
        index: 0, content_block: ContentBlock::Text { text: "上".into() },
    };
    let (provider, calls) = SequentialEventsProvider::new(vec![
        prefix("上海"), extended, prefix("上"), final_response,
    ]);
    let engine = test_engine_with_settings(Arc::new(provider), tmp.path(), Settings {
        max_retries: 3, retry_base_delay_ms: 0, ..Settings::default()
    });
    engine.state.add_message(Message::user_text("weather"));
    let events: Vec<_> = engine.run_turn_stream(&kcoder_permissions::AutoAllowPrompt).collect().await;
    assert_eq!(*calls.lock().unwrap(), 4, "{events:?}");
    let visible: Vec<_> = events.iter().filter_map(|e| match e {
        EngineEvent::AssistantTextDelta(text) => Some(text.as_str()), _ => None,
    }).collect();
    assert_eq!(visible, ["上海", "🌧", "转晴"]);
    assert_eq!(events.iter().filter(|e| matches!(e, EngineEvent::AssistantMessageStarted)).count(), 1);
    assert_eq!(events.iter().filter(|e| matches!(e, EngineEvent::AssistantMessageDone)).count(), 1);
    assert_eq!(engine.state.messages().iter().map(|m| m.preview(100)).collect::<Vec<_>>(), ["weather", "上海🌧转晴"]);
}

#[tokio::test]
async fn partial_text_rejects_shorter_completion_or_tool_on_retry() {
    for with_tool in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let mut retry = simple_text_events("first");
        if with_tool {
            retry = simple_text_events("first text");
            retry.insert(4, StreamEvent::ContentBlockStart { index: 1, content_block: ContentBlock::ToolUse {
                id: "unexpected".into(), name: "read".into(), input: serde_json::json!({}),
            }});
        }
        let (provider, calls) = SequentialEventsProvider::new(vec![
            simple_text_events("first text").into_iter().take(3).collect(), retry,
        ]);
        let engine = test_engine_with_settings(Arc::new(provider), tmp.path(), Settings {
            max_retries: 2, retry_base_delay_ms: 0, ..Settings::default()
        });
        engine.state.add_message(Message::user_text("test"));
        let events: Vec<_> = engine.run_turn_stream(&kcoder_permissions::AutoAllowPrompt).collect().await;
        assert_eq!(*calls.lock().unwrap(), 2);
        assert!(events.iter().any(|e| matches!(e, EngineEvent::ProviderFailed { details, .. } if !details.retryable)));
        assert!(!events.iter().any(|e| matches!(e, EngineEvent::ToolUseStarted { .. } | EngineEvent::ToolExecutionStarted { .. } | EngineEvent::AssistantMessageDone)));
        assert_eq!(engine.state.messages().len(), 1);
    }
}

#[tokio::test]
async fn anthropic_truncated_http_body_recovers_published_text_once() {
    let (address, server) = two_model_responses(|attempt| {
        let mut body = String::from(
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"已完成\"}}\n\n",
        );
        if attempt == 1 {
            body.push_str("event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"检查\"}}\n\n");
            body.push_str("event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n");
        }
        // First socket closes before the promised Content-Length.
        let length = body.len() + if attempt == 0 { 300 } else { 0 };
        format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}")
    }).await;
    let tmp = tempfile::tempdir().unwrap();
    let provider = kcoder_api::providers::AnthropicProvider::new("fixture")
        .unwrap()
        .with_base_url(format!("http://{address}"))
        .with_no_proxy(true)
        .unwrap();
    let engine = test_engine_with_settings(Arc::new(provider), tmp.path(), Settings {
        max_retries: 1, retry_base_delay_ms: 0, ..Settings::default()
    });
    engine.state.add_message(Message::user_text("test"));
    let events = tokio::time::timeout(Duration::from_secs(10),
        engine.run_turn_stream(&kcoder_permissions::AutoAllowPrompt).collect::<Vec<_>>()
    ).await.unwrap();
    assert_eq!(events.iter().filter(|e| matches!(e, EngineEvent::ProviderRetry(_))).count(), 1, "{events:?}");
    let requests = tokio::time::timeout(Duration::from_secs(3), server).await.unwrap().unwrap();
    assert_eq!(requests[0]["messages"], requests[1]["messages"]);
    let visible: Vec<_> = events.iter().filter_map(|e| match e {
        EngineEvent::AssistantTextDelta(text) => Some(text.as_str()), _ => None,
    }).collect();
    assert_eq!(visible, ["已完成", "检查"]);
    assert_eq!(engine.state.messages().iter().map(|m| m.preview(100)).collect::<Vec<_>>(), ["test", "已完成检查"]);
    assert!(!events.iter().any(|e| matches!(e, EngineEvent::ProviderFailed { .. } | EngineEvent::ToolExecutionStarted { .. })));
}
