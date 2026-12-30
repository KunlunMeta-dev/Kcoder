//! The Wiki worker uses the target's existing Provider and credential resolver.
use anyhow::{Result, ensure};
use async_trait::async_trait;
use futures::StreamExt;
use kcoder_api::{ApiErrorKind, NonHttpErrorClass, Provider};
use kcoder_knowledge::{
    WikiModel, WikiModelRequest, WikiOutputTruncated, WikiVerificationInterrupted,
};
use kcoder_types::{ContentBlock, ContentDelta, Message, MessagesRequest, StreamEvent};
use std::sync::Arc;

#[path = "knowledge_model_turns.rs"]
mod turns;

fn reasoning_without_verdict(stage: &str, text: &str, reasoning_bytes: usize) -> bool {
    stage == "source_support" && text.trim().is_empty() && reasoning_bytes > 0
}

fn verification_stream_error(
    error: ApiErrorKind,
    stage: &str,
    text: &str,
    reasoning_bytes: usize,
) -> anyhow::Error {
    use NonHttpErrorClass::{StreamIdleTimeout, Transient, TransportTimeout};
    if reasoning_without_verdict(stage, text, reasoning_bytes)
        && (matches!(&error, ApiErrorKind::SseStream { .. })
            || matches!(
                error.non_http_error_class(),
                Some(StreamIdleTimeout | Transient | TransportTimeout)
            ))
    {
        anyhow::Error::new(error).context(WikiVerificationInterrupted { reasoning_bytes })
    } else {
        error.into()
    }
}

#[derive(Clone)]
pub struct ProviderWikiModel {
    pub provider: Arc<dyn Provider>,
    pub model: String,
    pub max_output_tokens: Option<u32>,
    pub reasoning: Option<kcoder_types::ReasoningEffort>,
    pub configuration: Option<kcoder_types::ModelConfigurationSummary>,
}

#[derive(Debug)]
pub struct WikiReportedUsage(pub Option<kcoder_knowledge::WikiTokenUsage>);
impl std::fmt::Display for WikiReportedUsage {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("Wiki model request failed")
    }
}

#[async_trait]
impl WikiModel for ProviderWikiModel {
    fn estimate_input_tokens(&self, input: &WikiModelRequest) -> usize {
        let request = MessagesRequest::new(&self.model, vec![Message::user_text(&input.user)])
            .with_system(&input.system);
        kcoder_api::token_counter::TokenCounter::count_request(&request, true).tokens
    }

    fn output_token_budget(&self, suggested: u32) -> Result<u32> {
        self.stage_output_limit(suggested)
    }

    async fn complete(&self, input: WikiModelRequest) -> Result<String> {
        Ok(self.complete_measured(input).await?.0)
    }
    fn estimate_turn_input_tokens(&self, input: &kcoder_knowledge::WikiTurnRequest) -> usize {
        self.estimate_turn(input)
    }
    async fn complete_turn(
        &self,
        input: kcoder_knowledge::WikiTurnRequest,
        limit: u32,
    ) -> Result<kcoder_knowledge::WikiTurnResponse> {
        Ok(self
            .complete_turn_observed(input, limit, None, None)
            .await?
            .0)
    }
    async fn complete_with_output_limit(
        &self,
        input: WikiModelRequest,
        limit: u32,
    ) -> Result<String> {
        Ok(self.complete_measured_with_limit(input, limit).await?.0)
    }
}
impl ProviderWikiModel {
    pub(super) fn reasoning_effort_for_stage(
        &self,
        stage: &str,
    ) -> Option<kcoder_types::ReasoningEffort> {
        if self.reasoning.is_some()
            || !matches!(stage, "generation" | "source_support" | "support_repair")
            || self
                .configuration
                .as_ref()
                .is_some_and(|model| model.reasoning_policy.is_some())
        {
            return self.reasoning.clone();
        }
        self.provider
            .default_structured_reasoning_effort(&self.model)
    }

    /// Check the same bounded request before a durable call reservation.
    pub(super) fn with_output_limit(&self, input: &WikiModelRequest, limit: u32) -> Result<Self> {
        let mut bounded = self.clone();
        bounded.max_output_tokens = Some(
            self.max_output_tokens
                .unwrap_or(kcoder_knowledge::WIKI_MAX_OUTPUT_TOKENS)
                .min(limit),
        );
        bounded.stage_output_limit(input.max_output_tokens)?;
        Ok(bounded)
    }
    pub(super) async fn complete_measured_with_limit(
        &self,
        input: WikiModelRequest,
        limit: u32,
    ) -> Result<(String, Option<kcoder_knowledge::WikiTokenUsage>)> {
        let bounded = self.with_output_limit(&input, limit)?;
        bounded.complete_measured(input).await
    }
    pub(super) async fn complete_measured_with_progress(
        &self,
        input: WikiModelRequest,
        limit: u32,
        progress: &(dyn Fn(usize, usize) -> Result<()> + Send + Sync),
    ) -> Result<(String, Option<kcoder_knowledge::WikiTokenUsage>)> {
        let bounded = self.with_output_limit(&input, limit)?;
        bounded
            .complete_with_image_progress(input, None, Some(progress))
            .await
    }

    pub(super) async fn complete_admitted_with_progress(
        &self,
        input: WikiModelRequest,
        limit: u32,
        progress: &(dyn Fn(usize, usize) -> Result<()> + Send + Sync),
        admission: &dyn super::knowledge_model_admission::WikiRequestAdmission,
    ) -> Result<(String, Option<kcoder_knowledge::WikiTokenUsage>)> {
        self.with_output_limit(&input, limit)?
            .complete_observed(input, None, Some(progress), Some(admission))
            .await
    }

    pub async fn complete_admitted_image_with_progress(
        &self,
        input: WikiModelRequest,
        image: kcoder_types::ImageSource,
        progress: &(dyn Fn(usize, usize) -> Result<()> + Send + Sync),
        admission: &dyn super::knowledge_model_admission::WikiRequestAdmission,
    ) -> Result<(String, Option<kcoder_knowledge::WikiTokenUsage>)> {
        self.complete_observed(input, Some(image), Some(progress), Some(admission))
            .await
    }
    // Thinking shares the output allowance with JSON on Anthropic-compatible APIs.
    // Reserve room in both the request and the caller's context preflight; never
    // change the user's configured effort just to make a small stage fit.
    pub fn reasoning_headroom(&self) -> u32 {
        use kcoder_types::ReasoningEffort;
        match self.reasoning.as_ref() {
            None | Some(ReasoningEffort::None) => 0,
            Some(ReasoningEffort::Minimal | ReasoningEffort::Low) => 1024,
            Some(ReasoningEffort::Medium) => 2048,
            Some(ReasoningEffort::High) => 3072,
            Some(ReasoningEffort::XHigh) => 4096,
            Some(ReasoningEffort::Custom(value)) => {
                value.trim().parse::<u32>().unwrap_or(3072).max(1024)
            }
        }
    }
    fn stage_output_limit(&self, text_budget: u32) -> Result<u32> {
        let reasoning = self.reasoning_headroom();
        // Wiki's own ceiling includes thinking and JSON. Respect a lower model
        // limit without changing the user's provider configuration.
        let allowed = self
            .max_output_tokens
            .unwrap_or(kcoder_knowledge::WIKI_MAX_OUTPUT_TOKENS)
            .min(kcoder_knowledge::WIKI_MAX_OUTPUT_TOKENS);
        ensure!(
            allowed.saturating_sub(reasoning) >= text_budget.min(1024),
            "Wiki output budget cannot fit reasoning and structured text"
        );
        Ok(text_budget.saturating_add(reasoning).min(allowed))
    }
    pub(super) async fn complete_measured(
        &self,
        input: WikiModelRequest,
    ) -> Result<(String, Option<kcoder_knowledge::WikiTokenUsage>)> {
        self.complete_with_image(input, None).await
    }
    pub async fn complete_with_image(
        &self,
        input: WikiModelRequest,
        image: Option<kcoder_types::ImageSource>,
    ) -> Result<(String, Option<kcoder_knowledge::WikiTokenUsage>)> {
        self.complete_with_image_progress(input, image, None).await
    }
    pub async fn complete_with_image_progress(
        &self,
        input: WikiModelRequest,
        image: Option<kcoder_types::ImageSource>,
        progress: Option<&(dyn Fn(usize, usize) -> Result<()> + Send + Sync)>,
    ) -> Result<(String, Option<kcoder_knowledge::WikiTokenUsage>)> {
        self.complete_observed(input, image, progress, None).await
    }

    async fn complete_observed(
        &self,
        input: WikiModelRequest,
        image: Option<kcoder_types::ImageSource>,
        progress: Option<&(dyn Fn(usize, usize) -> Result<()> + Send + Sync)>,
        admission: Option<&dyn super::knowledge_model_admission::WikiRequestAdmission>,
    ) -> Result<(String, Option<kcoder_knowledge::WikiTokenUsage>)> {
        let mut usage: Option<kcoder_knowledge::WikiTokenUsage> = None;
        let mut final_usage_reported = false;
        let mut observed = None;
        let result: Result<String> = async {
            let mut content = vec![ContentBlock::Text { text: input.user }];
            if let Some(source) = image {
                content.push(ContentBlock::Image { source });
            }
            let requested_tokens = self.stage_output_limit(input.max_output_tokens)?;
            let request = MessagesRequest::new(&self.model, vec![Message::user_content(content)])
                .with_system(input.system)
                .with_max_tokens(requested_tokens)
                .with_reasoning_effort(self.reasoning_effort_for_stage(input.stage));
            observed = super::knowledge_model_admission::ObservedWikiRequest::reserve(
                admission, self, &request,
            )?;
            if let Some(observed) = observed.as_mut() {
                observed.dispatch()?;
            }
            let mut stream = self.provider.stream_messages(request)?;
            let mut text = String::new();
            let mut stopped = false;
            let mut reasoning_bytes = 0usize;
            let mut last_progress = std::time::Instant::now();

            let mut check = tokio::time::interval(std::time::Duration::from_millis(250));
            loop {
                let event = if let Some(observed) = observed.as_mut() {
                    tokio::select! {
                        biased;
                        _ = check.tick() => {
                            observed.check_current()?;
                            continue;
                        }
                        event = stream.next() => event,
                    }
                } else {
                    stream.next().await
                };
                let Some(event) = event else { break };
                let event = event.map_err(|error| {
                    verification_stream_error(error, input.stage, &text, reasoning_bytes)
                })?;
                if let Some(observed) = observed.as_mut() {
                    observed.observe(&event)?;
                    observed.check_current()?;
                }
                let reported = match &event {
                    StreamEvent::MessageStart { message } => message.usage.as_ref(),
                    StreamEvent::MessageDelta { delta } => delta.usage.as_ref(),
                    _ => None,
                };
                if matches!(&event, StreamEvent::MessageDelta {delta} if delta.usage.is_some()) {
                    final_usage_reported = true;
                }
                if let Some(reported) = reported {
                    let current = usage.get_or_insert(kcoder_knowledge::WikiTokenUsage {
                        input_tokens: 0,
                        output_tokens: 0,
                    });
                    current.input_tokens =
                        current.input_tokens.max(u64::from(reported.input_tokens));
                    current.output_tokens =
                        current.output_tokens.max(u64::from(reported.output_tokens));
                }
                match event {
                    StreamEvent::ContentBlockStart {
                        content_block: ContentBlock::Text { text: initial, .. },
                        ..
                    } => text.push_str(&initial),
                    StreamEvent::ContentBlockDelta {
                        delta: ContentDelta::TextDelta { text: delta },
                        ..
                    } => text.push_str(&delta),
                    StreamEvent::ContentBlockStart {
                        content_block: ContentBlock::Thinking { thinking, .. },
                        ..
                    } => {
                        reasoning_bytes = reasoning_bytes.saturating_add(thinking.len());
                    }
                    StreamEvent::ContentBlockDelta {
                        delta: ContentDelta::ThinkingDelta { thinking },
                        ..
                    } => {
                        reasoning_bytes = reasoning_bytes.saturating_add(thinking.len());
                    }
                    StreamEvent::MessageDelta { delta } => {
                        if matches!(
                            delta.stop_reason.as_deref(),
                            Some("max_tokens" | "length" | "max_output_tokens")
                        ) {
                            if let Some(progress) = progress {
                                progress(text.len(), reasoning_bytes)?;
                            }
                            return Err(WikiOutputTruncated {
                                stage: input.stage,
                                text_bytes: text.len(),
                                reasoning_bytes,
                                requested_tokens,
                                reported_output_tokens: usage
                                    .as_ref()
                                    .map(|value| value.output_tokens),
                                stop_reason: delta.stop_reason.unwrap(),
                            }
                            .into());
                        }
                    }
                    StreamEvent::MessageStop => {
                        if let Some(progress) = progress {
                            progress(text.len(), reasoning_bytes)?;
                        }
                        stopped = true;
                        break;
                    }
                    StreamEvent::Error { error } => {
                        return Err(verification_stream_error(
                            ApiErrorKind::Api {
                                error_type: error.error_type,
                                message: String::new(),
                            },
                            input.stage,
                            &text,
                            reasoning_bytes,
                        ));
                    }
                    _ => {}
                }
                if last_progress.elapsed() >= std::time::Duration::from_secs(1) {
                    if let Some(progress) = progress {
                        progress(text.len(), reasoning_bytes)?;
                    }
                    last_progress = std::time::Instant::now();
                }
                ensure!(
                    text.len() <= kcoder_knowledge::WIKI_MAX_OUTPUT_BYTES,
                    "Wiki model output is too large"
                );
            }
            if let Some(progress) = progress {
                progress(text.len(), reasoning_bytes)?;
            }
            if reasoning_without_verdict(input.stage, &text, reasoning_bytes) {
                return Err(WikiVerificationInterrupted { reasoning_bytes }.into());
            }
            ensure!(stopped, "Wiki model stream ended before completion");
            ensure!(!text.trim().is_empty(), "Wiki model returned no content");
            Ok(text)
        }
        .await;
        let accounting = observed.map(|observed| observed.finish()).transpose();
        // A start-only usage report does not establish output usage, especially
        // after disconnect/cancellation. Preserve unknown instead of billing zero.
        if !final_usage_reported {
            usage = None;
        }
        let result = match (result, accounting) {
            (Ok(text), Ok(_)) => Ok(text),
            (Err(error), Err(accounting_error)) if error.is::<WikiVerificationInterrupted>() => {
                Err(accounting_error)
            }
            (Err(error), _) | (_, Err(error)) => Err(error),
        };
        match result {
            Ok(text) => Ok((text, usage)),
            Err(error) => Err(error.context(WikiReportedUsage(usage))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kcoder_api::{ApiErrorKind, ProviderStream};

    #[test]
    fn interrupted_source_verification_preserves_transport_authorization_and_partial_text() {
        for (stage, text, reasoning_bytes, error_type, eligible) in [
            ("source_support", "", 100, "stream_idle_timeout", true),
            ("source_support", "", 100, "stream_incomplete", true),
            ("source_support", "", 0, "stream_idle_timeout", false),
            ("source_support", "{", 100, "stream_idle_timeout", false),
            ("source_support", "", 100, "authentication_error", false),
            ("analysis", "", 100, "stream_idle_timeout", false),
        ] {
            let error = verification_stream_error(
                ApiErrorKind::Api {
                    error_type: error_type.into(),
                    message: String::new(),
                },
                stage,
                text,
                reasoning_bytes,
            );
            assert_eq!(error.is::<WikiVerificationInterrupted>(), eligible);
            assert!(error.is::<ApiErrorKind>());
        }
    }

    #[tokio::test]
    async fn abruptly_closed_anthropic_reasoning_stream_requires_verdict_review() -> Result<()> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let target = TcpListener::bind("127.0.0.1:0").await?;
        let endpoint = format!("http://{}", target.local_addr()?);
        let upstream = tokio::spawn(async move {
            let (mut socket, _) = target.accept().await?;
            let mut request = [0; 4096];
            assert!(socket.read(&mut request).await? > 0);
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n").await?;
            let frame = concat!(
                "event: content_block_start\n",
                "data: {\"type\":\"content_block_start\",\"index\":0,",
                "\"content_block\":{\"type\":\"thinking\",\"thinking\":\"reasoning\",\"signature\":\"\"}}\n\n",
            );
            socket
                .write_all(format!("{:x}\r\n{frame}\r\n", frame.len()).as_bytes())
                .await?;
            socket.flush().await?;
            // Deliberately close the chunked body without an SSE terminal frame.
            socket.shutdown().await
        });
        let model = ProviderWikiModel {
            configuration: None,
            provider: Arc::new(
                kcoder_api::AnthropicProvider::new("local-fixture")?
                    .with_base_url(endpoint)
                    .with_no_proxy(true)?,
            ),
            model: "fixture".into(),
            max_output_tokens: Some(4096),
            reasoning: None,
        };
        let mut input = request();
        input.stage = "source_support";
        let result =
            tokio::time::timeout(std::time::Duration::from_secs(5), model.complete(input)).await?;
        upstream.await??;
        let error = result.unwrap_err();
        assert!(
            error.is::<WikiVerificationInterrupted>(),
            "a real body interruption after visible reasoning needs review: {error:#}"
        );
        assert!(
            error
                .downcast_ref::<WikiReportedUsage>()
                .unwrap()
                .0
                .is_none()
        );
        Ok(())
    }
    struct Fixture {
        finished: bool,
    }
    impl Provider for Fixture {
        fn name(&self) -> &'static str {
            "wiki-fixture"
        }
        fn stream_messages(
            &self,
            request: MessagesRequest,
        ) -> Result<ProviderStream, ApiErrorKind> {
            assert_eq!(request.model, "target-model");
            assert!(request.tools.is_empty());
            let mut events = vec![
                Ok(StreamEvent::ContentBlockDelta {
                    index: 0,
                    delta: ContentDelta::ThinkingDelta {
                        thinking: "private reasoning".into(),
                    },
                }),
                Ok(StreamEvent::ContentBlockDelta {
                    index: 1,
                    delta: ContentDelta::TextDelta {
                        text: "{\"summary\":\"source-backed\"}".into(),
                    },
                }),
            ];
            if self.finished {
                events.push(Ok(StreamEvent::MessageStop));
            }
            Ok(Box::pin(futures::stream::iter(events)))
        }
    }
    fn request() -> WikiModelRequest {
        WikiModelRequest {
            stage: "analysis",
            system: "Analyze evidence".into(),
            user: "source".into(),
            max_output_tokens: 1024,
        }
    }
    #[tokio::test]
    async fn expanded_output_stream_accepts_old_limit_plus_one_but_rejects_new_limit_plus_one() {
        struct Large {
            bytes: usize,
            expected_limit: u32,
        }
        impl Provider for Large {
            fn name(&self) -> &'static str {
                "large-output-fixture"
            }
            fn stream_messages(
                &self,
                request: MessagesRequest,
            ) -> Result<ProviderStream, ApiErrorKind> {
                assert_eq!(request.max_tokens, self.expected_limit);
                Ok(Box::pin(futures::stream::iter(vec![
                    Ok(StreamEvent::ContentBlockDelta {
                        index: 0,
                        delta: ContentDelta::TextDelta {
                            text: "a".repeat(self.bytes),
                        },
                    }),
                    Ok(StreamEvent::MessageStop),
                ])))
            }
        }
        for bytes in [1024 * 1024 + 1, kcoder_knowledge::WIKI_MAX_OUTPUT_BYTES + 1] {
            let model = ProviderWikiModel {
                configuration: None,
                provider: Arc::new(Large {
                    bytes,
                    expected_limit: 1024,
                }),
                model: "fixture".into(),
                max_output_tokens: Some(2_000_000),
                reasoning: None,
            };
            let result = model.complete(request()).await;
            if bytes > kcoder_knowledge::WIKI_MAX_OUTPUT_BYTES {
                assert!(
                    result
                        .unwrap_err()
                        .to_string()
                        .contains("Wiki model request failed")
                );
            } else {
                assert_eq!(result.unwrap().len(), bytes);
            }
        }
        let bounded = ProviderWikiModel {
            configuration: None,
            provider: Arc::new(Large {
                bytes: 10,
                expected_limit: 1024,
            }),
            model: "fixture".into(),
            max_output_tokens: Some(2_000_000),
            reasoning: None,
        };
        assert_eq!(
            bounded
                .complete_with_output_limit(request(), 4096)
                .await
                .unwrap()
                .len(),
            10
        );
    }
    #[test]
    fn reasoning_does_not_consume_the_entire_analysis_allowance() {
        let mut model = ProviderWikiModel {
            configuration: None,
            provider: Arc::new(Fixture { finished: true }),
            model: "target-model".into(),
            max_output_tokens: Some(81920),
            reasoning: Some(kcoder_types::ReasoningEffort::High),
        };
        assert_eq!(model.stage_output_limit(2048).unwrap(), 5120);
        assert_eq!(model.stage_output_limit(8192).unwrap(), 11264);
        model.reasoning = None;
        model.max_output_tokens = Some(65536);
        assert_eq!(model.stage_output_limit(32768).unwrap(), 32768);
        assert_eq!(model.stage_output_limit(8192).unwrap(), 8192);
        model.max_output_tokens = None;
        assert_eq!(model.stage_output_limit(8192).unwrap(), 8192);
        model.max_output_tokens = Some(100000);
        assert_eq!(model.stage_output_limit(8192).unwrap(), 8192);
        model.max_output_tokens = Some(300000);
        assert_eq!(model.stage_output_limit(8192).unwrap(), 8192);
        model.max_output_tokens = Some(2_000_000);
        assert_eq!(model.stage_output_limit(8192).unwrap(), 8192);
        model.reasoning = Some(kcoder_types::ReasoningEffort::High);
        model.max_output_tokens = Some(2048);
        assert!(model.stage_output_limit(2048).is_err());
    }

    #[tokio::test]
    async fn uses_target_provider_and_does_not_mix_reasoning_into_json() -> Result<()> {
        let model = ProviderWikiModel {
            configuration: None,
            provider: Arc::new(Fixture { finished: true }),
            model: "target-model".into(),
            max_output_tokens: None,
            reasoning: None,
        };
        assert_eq!(
            model.complete(request()).await?,
            "{\"summary\":\"source-backed\"}"
        );
        let interrupted = ProviderWikiModel {
            configuration: None,
            provider: Arc::new(Fixture { finished: false }),
            model: "target-model".into(),
            max_output_tokens: None,
            reasoning: None,
        };
        assert!(interrupted.complete(request()).await.is_err());
        Ok(())
    }
    #[tokio::test]
    async fn start_only_usage_remains_unknown_and_initial_thinking_is_observed() -> Result<()> {
        // Model-independent stream accounting boundary, not semantic quality.
        struct UsageFixture {
            finished: bool,
            final_report: bool,
        }
        impl Provider for UsageFixture {
            fn name(&self) -> &'static str {
                "usage-fixture"
            }
            fn stream_messages(&self, _: MessagesRequest) -> Result<ProviderStream, ApiErrorKind> {
                let mut events: Vec<Result<StreamEvent,ApiErrorKind>> = vec![
                    Ok(serde_json::from_value(serde_json::json!({"type":"message_start","message":{"id":"fixture","role":"assistant","content":[],"model":"fixture","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":17,"output_tokens":0}}})).unwrap()),
                    Ok(StreamEvent::ContentBlockStart { index:0,content_block:ContentBlock::Thinking {thinking:"abc".into(),signature:"".into()} }),
                    Ok(StreamEvent::ContentBlockDelta {index:0,delta:ContentDelta::ThinkingDelta {thinking:"de".into()} }),
                    Ok(StreamEvent::ContentBlockDelta {index:1,delta:ContentDelta::TextDelta {text:"{}".into()} }),
                ];
                if self.final_report {
                    events.push(Ok(serde_json::from_value(serde_json::json!({"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":9}}})).unwrap()));
                }
                if self.finished {
                    events.push(Ok(StreamEvent::MessageStop));
                }
                Ok(Box::pin(futures::stream::iter(events)))
            }
        }
        for (finished, final_report) in [(false, false), (true, false), (true, true)] {
            let model = ProviderWikiModel {
                configuration: None,
                provider: Arc::new(UsageFixture {
                    finished,
                    final_report,
                }),
                model: "fixture".into(),
                max_output_tokens: Some(4096),
                reasoning: None,
            };
            let observed = std::sync::Mutex::new(Vec::new());
            let progress = |text, thinking| {
                observed.lock().unwrap().push((text, thinking));
                Ok(())
            };
            let result = model
                .complete_measured_with_progress(request(), 4096, &progress)
                .await;
            if !finished {
                let error = result.unwrap_err();
                assert!(
                    error
                        .downcast_ref::<WikiReportedUsage>()
                        .unwrap()
                        .0
                        .is_none()
                );
            } else {
                let (_, usage) = result?;
                if final_report {
                    assert_eq!(
                        usage,
                        Some(kcoder_knowledge::WikiTokenUsage {
                            input_tokens: 17,
                            output_tokens: 9
                        })
                    );
                } else {
                    assert!(usage.is_none());
                }
                assert_eq!(observed.lock().unwrap().last(), Some(&(2, 5)));
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn image_import_sends_native_image_without_tools() -> Result<()> {
        struct Vision;
        impl Provider for Vision {
            fn name(&self) -> &'static str {
                "vision-fixture"
            }
            fn stream_messages(
                &self,
                request: MessagesRequest,
            ) -> Result<ProviderStream, ApiErrorKind> {
                let Message::User { content, .. } = &request.messages[0] else {
                    panic!("expected user content")
                };
                assert!(
                    matches!(&content[1], ContentBlock::Image { source } if source.media_type == "image/png" && source.data == "aW1hZ2U=")
                );
                assert!(request.tools.is_empty());
                Fixture { finished: true }.stream_messages(request)
            }
        }
        let model = ProviderWikiModel {
            configuration: None,
            provider: Arc::new(Vision),
            model: "target-model".into(),
            max_output_tokens: Some(8192),
            reasoning: None,
        };
        let (text, _) = model
            .complete_with_image(
                WikiModelRequest {
                    stage: "image_import",
                    system: "Describe visible evidence".into(),
                    user: "Read image".into(),
                    max_output_tokens: 8192,
                },
                Some(kcoder_types::ImageSource::base64("image/png", "aW1hZ2U=")),
            )
            .await?;
        assert!(!text.contains("private reasoning"));
        Ok(())
    }
}
