use super::*;

#[derive(Debug)]
struct WaitProvider {
    attempts: Arc<AtomicUsize>,
    released: Arc<AtomicUsize>,
    mode: &'static str,
}

struct DropGuard(Arc<AtomicUsize>);

impl Drop for DropGuard {
    fn drop(&mut self) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

impl Provider for WaitProvider {
    fn name(&self) -> &'static str {
        "owned-wait"
    }

    fn stream_messages(
        &self,
        _: MessagesRequest,
    ) -> Result<kcoder_api::ProviderStream, kcoder_api::ApiErrorKind> {
        self.attempts.fetch_add(1, Ordering::SeqCst);
        let mode = self.mode;
        let guard = DropGuard(self.released.clone());
        Ok(Box::pin(async_stream::stream! {
            let _guard = guard;
            if mode == "backoff" {
                yield Err(kcoder_api::ApiErrorKind::Api { error_type: "server_error".into(), message: "fixture".into() });
                return;
            }
            let mut events = simple_text_events("valid").into_iter();
            yield Ok(events.next().unwrap());
            yield Ok(StreamEvent::Ping);
            yield Ok(events.next().unwrap());
            if mode == "output" {
                yield Ok(events.next().unwrap());
                tokio::time::sleep(Duration::from_secs(3)).await;
                for event in events { yield Ok(event); }
            } else {
                tokio::time::sleep(Duration::from_millis(800)).await;
                yield Ok(StreamEvent::Ping);
                std::future::pending::<()>().await;
            }
        }))
    }
}

#[tokio::test(start_paused = true)]
async fn first_response_deadline_stops_silent_and_backoff_without_replay_and_releases_stream() {
    for mode in ["silent", "backoff", "cancel", "output", "paused"] {
        let tmp = tempfile::tempdir().unwrap();
        let attempts = Arc::new(AtomicUsize::new(0));
        let released = Arc::new(AtomicUsize::new(0));
        let mut settings = Settings::default();
        settings.recovery.provider.first_response_timeout_ms = Some(1000);
        settings.recovery.provider.total_timeout_ms = Some(5000);
        let engine = test_engine_with_settings(
            Arc::new(WaitProvider {
                attempts: attempts.clone(),
                released: released.clone(),
                mode,
            }),
            tmp.path(),
            settings,
        );
        engine.state.add_message(Message::user_text("fixture"));
        let prompt = kcoder_permissions::AutoAllowPrompt;
        let mut stream = engine.run_turn_stream(&prompt);
        let mut events = Vec::new();
        let mut started = None;
        while let Some(event) = stream.next().await {
            if matches!(event, EngineEvent::ToolInputReset) {
                started = Some(tokio::time::Instant::now());
                if mode == "paused" {
                    tokio::time::advance(Duration::from_millis(1001)).await;
                }
            }
            if mode == "cancel" && matches!(event, EngineEvent::AssistantMessageStarted) {
                engine.cancel();
            }
            events.push(event);
        }
        let expected_calls = usize::from(mode != "paused");
        assert_eq!(attempts.load(Ordering::SeqCst), expected_calls, "{mode}");
        assert_eq!(released.load(Ordering::SeqCst), expected_calls, "{mode}");
        assert!(
            !events
                .iter()
                .any(|e| matches!(e, EngineEvent::ToolExecutionStarted { .. }))
        );
        match mode {
            "output" => {
                assert!(events.iter().any(
                    |e| matches!(e, EngineEvent::AssistantTextDelta(text) if text == "valid")
                ));
                assert!(
                    !events.iter().any(|e| matches!(
                        e,
                        EngineEvent::Error(_) | EngineEvent::ProviderFailed { .. }
                    )),
                    "{events:?}"
                );
            }
            "cancel" => assert!(
                events
                    .iter()
                    .any(|e| matches!(e, EngineEvent::StreamAborted { .. })),
                "{events:?}"
            ),
            _ => {
                assert!(started.unwrap().elapsed() <= Duration::from_millis(1050));
                assert_eq!(events.iter().filter(|e| matches!(e, EngineEvent::ProviderFailed {message, details} if message.contains("first_response_timeout_ms") && !details.retryable && !details.resume_safe && details.http_status.is_none())).count(), 1, "{events:?}");
            }
        }
    }
}
