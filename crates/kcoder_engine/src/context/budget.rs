use crate::context::tokens::TokenCounter;
use crate::context::truncate_chars_with_dropped_bytes;
use kcoder_config::Settings;
use kcoder_types::{ContentBlock, Message, MessageOrigin};
use tracing::debug;
mod readiness;

/// Token budget for a single API call.
#[derive(Debug, Clone, Copy)]
pub struct ContextBudget {
    /// Total effective input context window for the model.
    pub total: usize,
    /// Reserved tokens for the system prompt.
    pub system: usize,
    /// Reserved tokens for tool definitions.
    pub tools: usize,
    /// Headroom left for the model's own output.
    pub reserved_output: usize,
    /// Token budget available for conversation messages.
    pub messages: usize,
    /// Explicit automatic compaction threshold for model-visible messages.
    pub auto_compact_threshold: Option<usize>,
    /// Explicit hard input limit for a complete request.
    pub hard_input_limit: Option<usize>,
    /// Explicit prefire boundary for a complete request.
    pub prefire_threshold: Option<usize>,
    /// Conservative estimate of ToolResult growth during one cycle.
    pub estimated_tool_growth: usize,
}

impl ContextBudget {
    /// Build a budget from active-provider parameters and session-level overrides.
    pub fn from_settings(
        settings: &Settings,
    ) -> Result<Self, kcoder_config::ModelExecutionConfigurationError> {
        Self::try_from_settings(settings)
    }

    pub fn try_from_settings(
        settings: &Settings,
    ) -> Result<Self, kcoder_config::ModelExecutionConfigurationError> {
        readiness::try_context_budget(settings)
    }

    /// Hard input limit for a complete request; never send a request that exceeds it.
    pub fn hard_input_limit(&self) -> usize {
        self.hard_input_limit
            .unwrap_or_else(|| self.total.saturating_sub(self.reserved_output))
            .min(self.total)
    }

    /// Auto-compact threshold: the point at which we should start compacting
    /// *before* we hit the hard message budget. Leaves a buffer for the current
    /// turn's output and any last-minute tool results.
    pub fn auto_compact_threshold(&self) -> usize {
        if let Some(threshold) = self.auto_compact_threshold {
            return threshold.min(self.hard_input_limit().saturating_sub(1));
        }
        // Tiered by the model context window: small windows compact late
        // (their budget is precious), huge windows compact early (a single
        // summarization covers more ground and the request gets expensive).
        //   <= 256k        -> 95% of the hard input budget
        //   256k ..= 512k  -> 85%
        //   > 512k         -> 75%
        let percentage = kcoder_config::default_auto_compact_percentage(self.total);
        self.hard_input_limit().saturating_mul(percentage) / 100
    }

    /// Tool-only cleanup starts 20% before the existing summary threshold.
    /// This does not move prefire, full compaction, or the hard input limit.
    pub fn tool_result_compact_threshold(&self) -> usize {
        self.auto_compact_threshold().saturating_mul(80) / 100
    }

    /// Derive a dynamic prefire boundary from expected ToolResult growth.
    ///
    /// `max_tokens` is a safety limit for one response, not typical growth for the
    /// next cycle. Output headroom already reserves space for this response, and the
    /// next send rechecks actual tokens after response and tool results enter context.
    /// Do not count the full response limit again as inevitable growth.
    pub fn prefire_threshold(&self) -> usize {
        let threshold = self.auto_compact_threshold();
        self.prefire_threshold
            .unwrap_or_else(|| {
                // Match incremental prefire's half-window floor. A fixed growth
                // estimate can otherwise put a freshly compacted tail over the line.
                threshold
                    .saturating_sub(self.estimated_tool_growth)
                    .max(threshold / 2)
            })
            .min(threshold.saturating_sub(1))
    }
}

/// Decides which conversation history to keep and which to compact.
pub struct ContextManager;

impl ContextManager {
    /// Token estimate for a slice of messages.
    ///
    /// Delegates to [`TokenCounter`] so that real API usage is used as an
    /// anchor when available.
    pub fn estimate_tokens(messages: &[Message]) -> usize {
        TokenCounter::count(messages)
    }

    /// Returns true if the message history exceeds the message budget.
    pub fn needs_compaction(messages: &[Message], budget: usize) -> bool {
        let tokens = Self::estimate_tokens(messages);
        debug!("estimated conversation tokens: {} / {}", tokens, budget);
        tokens > budget
    }

    /// Split messages into (to_compact, to_preserve).
    ///
    /// Preserves the most recent messages so the current turn and its tool
    /// context remain intact. Older messages are candidates for summarization.
    pub fn select_messages_to_compact(messages: &[Message]) -> (Vec<Message>, Vec<Message>) {
        // 6 messages ~= 1 user request + 1 assistant (text + tool_use) +
        // 1 tool result + 1 assistant final + safety margin.
        const PRESERVE_RECENT: usize = 8;
        if messages.len() <= PRESERVE_RECENT {
            return (messages.to_vec(), Vec::new());
        }
        let split = messages.len() - PRESERVE_RECENT;
        (messages[..split].to_vec(), messages[split..].to_vec())
    }

    /// Format a session-end memory transcript without resending tool manuals.
    /// Never mutate the history or the material used by conversation compaction.
    pub fn format_for_summary(messages: &[Message]) -> String {
        messages
            .iter()
            .enumerate()
            .filter_map(|(index, msg)| match msg {
                Message::User {
                    origin: MessageOrigin::Runtime,
                    agent_message: None,
                    content,
                } => {
                    if let [ContentBlock::Text { text }] = content.as_slice()
                        && crate::tool_search_context::is_discovery_context(text)
                    {
                        return None;
                    }
                    // Pair receipts only with the immediately preceding assistant batch.
                    let calls = match messages[..index].last() {
                        Some(Message::Assistant { content, .. }) => content.as_slice(),
                        _ => &[],
                    };
                    Some(format!(
                        "User: {}",
                        content_blocks_to_string(content, calls)
                    ))
                }
                Message::User { content, .. } => {
                    Some(format!("User: {}", content_blocks_to_string(content, &[])))
                }
                Message::Assistant { content, .. } => Some(format!(
                    "Assistant: {}",
                    content_blocks_to_string(content, &[])
                )),
            })
            .collect::<Vec<_>>()
            .join("\n\n")
    }

    /// Aggressively truncate very long tool outputs in-place.
    ///
    /// This is the cheapest form of compaction and is applied before asking
    /// the model for a summary.
    pub fn truncate_long_tool_outputs(messages: &mut [Message], max_tool_output_chars: usize) {
        for msg in messages.iter_mut() {
            let content = match msg {
                Message::User { content, .. } | Message::Assistant { content, .. } => content,
            };
            for block in content.iter_mut() {
                if let ContentBlock::ToolResult { content: inner, .. } = block {
                    for inner_block in inner.iter_mut() {
                        if let ContentBlock::Text { text } = inner_block
                            && let Some((truncated, dropped_bytes)) =
                                truncate_chars_with_dropped_bytes(text, max_tool_output_chars)
                        {
                            *text = format!(
                                "{}\n\n[... output truncated after {} characters; {} bytes omitted ...]",
                                truncated, max_tool_output_chars, dropped_bytes
                            );
                        }
                    }
                }
            }
        }
    }
}

/// Keep the discovery outcome, identities and counts. A malformed, empty or
/// unpaired receipt may be needed to diagnose a failure, so leave it intact.
fn discovery_receipt_for_summary(
    calls: &[ContentBlock],
    result_id: &str,
    content: &[ContentBlock],
) -> Option<String> {
    let [ContentBlock::Text { text }] = content else {
        return None;
    };
    let json = text
        .strip_prefix("## Tool discovery receipt\n\n")?
        .split_once("\n\n```json\n")?
        .1
        .strip_suffix("\n```")?;
    let mut matching = calls.iter().filter_map(|block| match block {
        ContentBlock::ToolUse { id, name, .. } if id == result_id => Some(name.as_str()),
        _ => None,
    });
    if matching.next() != Some("tool_search") || matching.next().is_some() {
        return None;
    }
    let mut receipt: serde_json::Value = serde_json::from_str(json).ok()?;
    if receipt["catalog_kind"] != "registered_deferred_tools"
        || receipt.get("empty_reason").is_some()
    {
        return None;
    }
    let tools = receipt.get_mut("tools")?.as_array_mut()?;
    if tools.is_empty() {
        return None;
    }
    for tool in tools {
        if tool["availability"] != "discovered" || tool["name"].as_str()?.is_empty() {
            return None;
        }
        tool.as_object_mut()?.remove("description");
    }
    receipt.as_object_mut()?.remove("guidance");
    Some(receipt.to_string())
}

fn content_blocks_to_string(blocks: &[ContentBlock], calls: &[ContentBlock]) -> String {
    blocks
        .iter()
        .map(|block| match block {
            ContentBlock::Text { text } => text.clone(),
            ContentBlock::ToolUse { id, name, input } => {
                format!("[Tool use {}: {} with {}]", id, name, input)
            }
            ContentBlock::ToolResult {
                tool_use_id,
                content,
                is_error,
            } => {
                if *is_error == Some(false)
                    && let Some(receipt) =
                        discovery_receipt_for_summary(calls, tool_use_id, content)
                {
                    return format!("[Tool result {tool_use_id}: ok]{receipt}");
                }
                let text = content
                    .iter()
                    .map(|b| match b {
                        ContentBlock::Text { text } => text.clone(),
                        _ => String::new(),
                    })
                    .collect::<String>();
                format!(
                    "[Tool result {}: {}]{}",
                    tool_use_id,
                    if is_error.unwrap_or(false) {
                        "error"
                    } else {
                        "ok"
                    },
                    text
                )
            }
            ContentBlock::Image { source } => format!("[Image: {}]", source.media_type),
            _ => String::new(),
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use kcoder_config::{ApiFormat, ProviderConfig};

    #[tokio::test]
    async fn format_for_summary_omits_the_runtime_schema_but_keeps_discovery_and_execution_facts() {
        let root = tempfile::tempdir().unwrap();
        let engine = crate::test_support::engine_builder::TestEngineBuilder::new(root.path())
            .tool_registry(
                kcoder_tools::ToolRegistry::new().register(kcoder_tools::WorkflowDraftTool),
            )
            .build_with_profile_directory();
        let input = serde_json::json!({"query": "WorkflowDraft", "limit": 1});
        let (output, _, _, _) = engine
            .execute_tool(
                "lookup",
                "tool_search",
                input.clone(),
                &kcoder_permissions::AutoAllowPrompt,
            )
            .await
            .unwrap();
        assert!(!output.is_error);
        let definitions =
            Message::user_content(output.user_context).with_origin(MessageOrigin::Runtime);
        assert!(
            definitions
                .preview(usize::MAX)
                .contains("expected_revision")
        );
        let messages = vec![
            Message::user_text("Explain the draft."),
            Message::Assistant {
                content: vec![ContentBlock::ToolUse {
                    id: "lookup".into(),
                    name: "tool_search".into(),
                    input,
                }],
                usage: None,
            },
            Message::user_content(vec![ContentBlock::ToolResult {
                tool_use_id: "lookup".into(),
                content: output.content.clone(),
                is_error: Some(false),
            }])
            .with_origin(MessageOrigin::Runtime),
            definitions,
            Message::assistant_text("The answer."),
        ];
        let original = messages.clone();
        let summary = ContextManager::format_for_summary(&messages);
        assert!(summary.starts_with("User: Explain the draft."));
        assert!(summary.contains("[Tool use lookup: tool_search"));
        assert!(summary.contains("[Tool result lookup: ok]"));
        assert!(summary.contains(r#""name":"WorkflowDraft""#));
        assert!(summary.contains(r#""availability":"discovered""#));
        assert!(summary.ends_with("Assistant: The answer."));
        for omitted in [
            "expected_revision",
            "Tool discovery receipt",
            "Discovered tools",
            "guidance",
            "description",
        ] {
            assert!(!summary.contains(omitted), "{omitted}");
        }
        assert_eq!(messages, original);

        // A copied receipt cannot suppress another tool's output or a failed result.
        for (name, id, origin, error) in [
            (
                "tool_execute",
                "lookup",
                MessageOrigin::Runtime,
                Some(false),
            ),
            ("tool_search", "other", MessageOrigin::Runtime, Some(false)),
            ("tool_search", "lookup", MessageOrigin::User, Some(false)),
            ("tool_search", "lookup", MessageOrigin::Runtime, Some(true)),
            ("tool_search", "lookup", MessageOrigin::Runtime, None),
        ] {
            let summary = ContextManager::format_for_summary(&[
                Message::Assistant {
                    content: vec![ContentBlock::ToolUse {
                        id: id.into(),
                        name: name.into(),
                        input: serde_json::json!({}),
                    }],
                    usage: None,
                },
                Message::user_content(vec![ContentBlock::ToolResult {
                    tool_use_id: "lookup".into(),
                    content: output.content.clone(),
                    is_error: error,
                }])
                .with_origin(origin),
            ]);
            assert!(summary.contains("Tool discovery receipt"));
            assert!(summary.contains("guidance"));
            assert_eq!(
                summary.contains("[Tool result lookup: error]"),
                error == Some(true)
            );
        }
    }

    #[test]
    fn format_for_summary_preserves_pasted_definitions_mixed_content_and_evidence() {
        let legacy =
            r#"{"kind":"deferred_tool_definitions","tools":[{"name":"sample","input_schema":{}}]}"#;
        let header = crate::tool_search_context::DISCOVERY_HEADER;
        let pasted = format!("{header}Quoted example");
        assert!(ContextManager::format_for_summary(&[Message::runtime_text(legacy)]).is_empty());
        for msg in [
            Message::user_text(&pasted),
            Message::assistant_text(&pasted),
            Message::compaction_text(&pasted),
            Message::user_text(&pasted).with_origin(MessageOrigin::Unknown),
            Message::user_text(&pasted).with_origin(MessageOrigin::PeerAgent),
        ] {
            assert!(ContextManager::format_for_summary(&[msg]).contains(&pasted));
        }
        let mixed = Message::user_content(vec![
            ContentBlock::Text {
                text: pasted.clone(),
            },
            ContentBlock::ToolResult {
                tool_use_id: "business".into(),
                content: vec![ContentBlock::Text {
                    text: "revision 7 saved".into(),
                }],
                is_error: Some(false),
            },
        ])
        .with_origin(MessageOrigin::Runtime);
        let summary = ContextManager::format_for_summary(&[Message::user_text(legacy), mixed]);
        assert!(summary.contains(legacy));
        assert!(summary.contains(&pasted));
        assert!(summary.contains("[Tool result business: ok]revision 7 saved"));
    }

    #[test]
    fn estimates_tokens_for_text() {
        let msg = Message::user_text("hello world".to_string());
        let tokens = ContextManager::estimate_tokens(&[msg]);
        assert!(tokens >= 1);
    }

    #[test]
    fn selects_messages_to_compact() {
        let messages: Vec<Message> = (0..12)
            .map(|i| Message::user_text(format!("msg {}", i)))
            .collect();
        let (old, recent) = ContextManager::select_messages_to_compact(&messages);
        assert_eq!(old.len(), 4);
        assert_eq!(recent.len(), 8);
    }

    #[test]
    fn default_minimax_profile_uses_its_config_owned_context_budget() {
        let budget =
            ContextBudget::from_settings(&crate::test_support::engine_builder::fixture_settings())
                .unwrap();
        assert_eq!(budget.total, 1_048_576);
        assert_eq!(budget.system, 2_000);
        assert_eq!(budget.tools, 4_000);
        assert_eq!(budget.reserved_output, 100_000);
        assert_eq!(budget.messages, 948_576);
    }

    #[test]
    fn derived_auto_compact_threshold_tiers_by_context_window() {
        let budget = |total: usize| ContextBudget {
            total,
            system: 2_000,
            tools: 2_000,
            reserved_output: 8_000,
            messages: total.saturating_sub(12_000),
            auto_compact_threshold: None,
            hard_input_limit: None,
            prefire_threshold: None,
            estimated_tool_growth: 15_000,
        };
        // At 256K or below, use 95% of the complete hard-input budget as the soft threshold.
        assert_eq!(budget(131_072).auto_compact_threshold(), 116_918);
        assert_eq!(budget(256_000).auto_compact_threshold(), 235_600);
        // 256k..=512k: 85%
        assert_eq!(budget(256_001).auto_compact_threshold(), 210_800);
        assert_eq!(budget(512_000).auto_compact_threshold(), 428_400);
        // > 512k: 75%
        assert_eq!(budget(512_001).auto_compact_threshold(), 378_000);
        assert_eq!(budget(1_048_576).auto_compact_threshold(), 780_432);
        // An explicit threshold still wins over the tiers.
        let mut explicit = budget(1_048_576);
        explicit.auto_compact_threshold = Some(100_000);
        assert_eq!(explicit.auto_compact_threshold(), 100_000);
    }

    #[test]
    fn tool_cleanup_threshold_does_not_move_summary_or_prefire() {
        let budget =
            ContextBudget::from_settings(&crate::test_support::engine_builder::fixture_settings())
                .unwrap();
        assert_eq!(budget.auto_compact_threshold(), 711_432);
        assert_eq!(budget.tool_result_compact_threshold(), 569_145);
        assert_eq!(budget.prefire_threshold(), 696_432);
        assert_eq!(budget.hard_input_limit(), 948_576);
    }

    #[test]
    fn configured_large_context_profile_uses_its_own_budget() {
        let mut settings = Settings::default();
        settings.providers.insert(
            "large-context-test".to_string(),
            ProviderConfig {
                response_limits: Default::default(),
                reasoning_policy: None,
                chat_protocol: Default::default(),
                authentication: Default::default(),
                credential_env: Vec::new(),
                api_format: ApiFormat::AnthropicMessages,
                endpoint: "http://127.0.0.1:3000".to_string(),
                default_model: "large-context-test-model".to_string(),
                models: Default::default(),
                discover_models: None,
                capabilities: kcoder_config::ModelCapabilities::default(),
                reasoning_effort: None,
                context_window_tokens: 1_048_576,
                auto_compact_threshold_tokens: Some(100_000),
                output_headroom_tokens: 100_000,
                max_output_tokens: 100_000,
                request_timeout_secs: Some(300),
                user_agent: None,
                max_retries: None,
                retry_base_delay_ms: None,
                no_proxy: true,
                extra_body: serde_json::Map::new(),
            },
        );
        settings.apply_provider(Some("large-context-test")).unwrap();
        let budget = ContextBudget::from_settings(&settings).unwrap();
        assert_eq!(budget.total, 1_048_576);
        assert_eq!(budget.reserved_output, 100_000);
        assert_eq!(budget.messages, 948_576);

        settings.auto_compact_threshold_tokens = Some(100_000);
        let early_compact = ContextBudget::from_settings(&settings).unwrap();
        assert_eq!(early_compact.total, 1_048_576);
        assert_eq!(early_compact.auto_compact_threshold(), 100_000);

        settings.model = "zai-org/GLM-5.2-FP8".to_string();
        settings.context_window_tokens = Some(512_000);
        settings.context_output_headroom = Some(16_000);
        let overridden = ContextBudget::from_settings(&settings).unwrap();
        assert_eq!(overridden.total, 512_000);
        assert_eq!(overridden.reserved_output, 16_000);
    }

    #[test]
    fn configured_auto_compact_percentages_override_the_default_tiers() {
        let mut settings = Settings {
            context_window_tokens: Some(1_000_000),
            context_output_headroom: Some(100_000),
            max_tokens: Some(8_192),
            ..Settings::default()
        };
        settings
            .context_compaction
            .auto_threshold
            .large_window_percent = 60;

        let budget = ContextBudget::from_settings(&settings).unwrap();
        assert_eq!(budget.hard_input_limit(), 900_000);
        assert_eq!(budget.auto_compact_threshold(), 540_000);
        assert_eq!(budget.prefire_threshold(), 525_000);

        settings.auto_compact_threshold_tokens = Some(500_000);
        let explicit = ContextBudget::from_settings(&settings).unwrap();
        assert_eq!(explicit.auto_compact_threshold(), 500_000);
    }

    #[test]
    fn complete_context_boundaries_do_not_deduct_system_and_tools_twice() {
        let mut settings = Settings {
            context_window_tokens: Some(100_000),
            context_output_headroom: Some(12_000),
            context_system_tokens: Some(30_000),
            context_tools_tokens: Some(20_000),
            max_tokens: Some(2_000),
            estimated_tool_growth_tokens: Some(15_000),
            ..Settings::default()
        };
        let budget = ContextBudget::from_settings(&settings).unwrap();
        assert_eq!(budget.hard_input_limit(), 88_000);
        assert_eq!(budget.auto_compact_threshold(), 83_600);
        assert_eq!(budget.prefire_threshold(), 68_600);

        settings.context_hard_input_tokens = Some(85_000);
        settings.auto_compact_threshold_tokens = Some(76_000);
        settings.prefire_threshold_tokens = Some(60_000);
        let explicit = ContextBudget::from_settings(&settings).unwrap();
        assert_eq!(explicit.hard_input_limit(), 85_000);
        assert_eq!(explicit.auto_compact_threshold(), 76_000);
        assert_eq!(explicit.prefire_threshold(), 60_000);
    }

    #[test]
    fn large_response_cap_is_not_treated_as_expected_context_growth() {
        let settings = Settings {
            context_window_tokens: Some(256_000),
            context_output_headroom: Some(100_000),
            estimated_tool_growth_tokens: Some(15_000),
            max_tokens: Some(100_000),
            ..Settings::default()
        };

        let budget = ContextBudget::from_settings(&settings).unwrap();

        assert_eq!(budget.hard_input_limit(), 156_000);
        assert_eq!(budget.auto_compact_threshold(), 148_200);
        assert_eq!(budget.prefire_threshold(), 133_200);
    }

    #[test]
    fn truncates_long_tool_output() {
        let long = "x".repeat(1000);
        let mut messages = vec![Message::User {
            origin: kcoder_types::MessageOrigin::Unknown,
            content: vec![ContentBlock::ToolResult {
                tool_use_id: "call_1".to_string(),
                content: vec![ContentBlock::Text { text: long.clone() }],
                is_error: Some(false),
            }],
            agent_message: None,
        }];
        ContextManager::truncate_long_tool_outputs(&mut messages, 100);
        if let Message::User { content, .. } = &messages[0]
            && let ContentBlock::ToolResult { content: inner, .. } = &content[0]
            && let ContentBlock::Text { text } = &inner[0]
        {
            assert!(text.len() < long.len());
            assert!(text.contains("truncated"));
            return;
        }
        panic!("truncation did not apply");
    }
}
