//! Response accounting within the shared engine ownership boundary.

use super::*;

pub(super) fn duration_millis_u64(duration: std::time::Duration) -> u64 {
    duration.as_millis().min(u128::from(u64::MAX)) as u64
}

#[allow(clippy::too_many_arguments)]
pub(super) fn provider_retry_details(
    error: &kcoder_api::ApiErrorKind,
    request_kind: &str,
    provider: &str,
    model: &str,
    attempt: usize,
    max_retries: usize,
    reason: String,
    retry_after: std::time::Duration,
    request_started_at: Instant,
    turn_started_at: Instant,
    transport_started_at: Instant,
    first_token_at: Option<Instant>,
    last_token_at: Option<Instant>,
) -> ProviderRetryDetails {
    let relative_millis = |instant: Instant| {
        duration_millis_u64(
            instant
                .checked_duration_since(request_started_at)
                .unwrap_or_default(),
        )
    };
    let reason = if let Some(after) = retry_policy::api_server_retry_after(error) {
        format!("{reason} Retry-After={} ms.", duration_millis_u64(after))
    } else {
        reason
    };
    ProviderRetryDetails {
        request_kind: request_kind.to_string(),
        provider: provider.to_string(),
        model: model.to_string(),
        attempt,
        max_retries,
        elapsed_ms: duration_millis_u64(request_started_at.elapsed()),
        turn_elapsed_ms: duration_millis_u64(turn_started_at.elapsed()),
        transport_elapsed_ms: duration_millis_u64(transport_started_at.elapsed()),
        retry_after_ms: duration_millis_u64(retry_after),
        first_token_ms: first_token_at.map(relative_millis),
        last_token_ms: last_token_at.map(relative_millis),
        timeout_kind: match error.non_http_error_class() {
            Some(kcoder_api::NonHttpErrorClass::StreamIdleTimeout) => Some("token_idle".into()),
            Some(kcoder_api::NonHttpErrorClass::TransportTimeout) => {
                Some("transport_timeout".into())
            }
            _ => None,
        },
        reason,
    }
}

/// Resolve whether project-level extensions (hooks, plugins, project MCP
/// servers, project skills) may be activated for `cwd`: explicit folder
/// trust in the store, or KCODER_TRUST_ALL for CI-style bypass.
pub(super) fn folder_trusted_for_cwd(cwd: &Path, profile: &Path) -> bool {
    if kcoder_config::FolderTrustStore::trust_all_from_environment() {
        return true;
    }
    kcoder_config::FolderTrustStore::load(profile).check(cwd) == kcoder_config::FolderTrust::Trusted
}

pub(super) const AUTHENTICATION_HELP: &str =
    "Authentication failed. Check the API key for this endpoint.";
pub(super) const FORBIDDEN_HELP: &str =
    "Access forbidden. Check model access and provider or gateway policy.";

pub(super) fn provider_error_message(provider: &str, error: &kcoder_api::ApiErrorKind) -> String {
    if let Some(action) = http_recovery_action(error) {
        let help = match action {
            HttpRecoveryAction::Retry { .. } => {
                "This is a transient provider/server error; KCoder retries it when max_retries allows it. If this is the final error, retry later or switch provider/model."
            }
            HttpRecoveryAction::CompactNow => {
                "The request exceeds the context window; KCoder attempts context compaction when allowed. If this is the final error, reduce the input or start a new conversation."
            }
            HttpRecoveryAction::DowngradeThinking(_) => {
                "The provider rejected an optional reasoning parameter; request-local recovery is unavailable or exhausted."
            }
            HttpRecoveryAction::NeedsHuman(HttpDiagnosis::Authentication)
            | HttpRecoveryAction::DiagnoseOnly(HttpDiagnosis::Authentication) => {
                AUTHENTICATION_HELP
            }
            HttpRecoveryAction::NeedsHuman(HttpDiagnosis::Forbidden)
            | HttpRecoveryAction::DiagnoseOnly(HttpDiagnosis::Forbidden) => FORBIDDEN_HELP,
            HttpRecoveryAction::NeedsHuman(HttpDiagnosis::ModelOrRoute)
            | HttpRecoveryAction::DiagnoseOnly(HttpDiagnosis::ModelOrRoute) => {
                "Check model name and provider endpoint."
            }
            HttpRecoveryAction::NeedsHuman(HttpDiagnosis::RequestParameters)
            | HttpRecoveryAction::DiagnoseOnly(HttpDiagnosis::RequestParameters)
                if matches!(error, kcoder_api::ApiErrorKind::Http { metadata, .. } if metadata.status == 413) =>
            {
                "The request body exceeds the provider or gateway size limit. Resize images, send fewer attachments or use /compact to reduce history before retrying."
            }
            HttpRecoveryAction::NeedsHuman(HttpDiagnosis::RequestParameters)
            | HttpRecoveryAction::DiagnoseOnly(HttpDiagnosis::RequestParameters) => {
                "This is a request-parameter error, not a network failure."
            }
            HttpRecoveryAction::NeedsHuman(HttpDiagnosis::Quota)
            | HttpRecoveryAction::DiagnoseOnly(HttpDiagnosis::Quota) => {
                "Check provider quota and billing before retrying."
            }
            HttpRecoveryAction::NeedsHuman(HttpDiagnosis::UnknownStatus)
            | HttpRecoveryAction::DiagnoseOnly(HttpDiagnosis::UnknownStatus) => {
                if retry_policy::may_retry_generation(error, 0) {
                    "No further automatic retry is available for this upstream response; check the provider response and configuration."
                } else {
                    "This HTTP status is not classified for automatic recovery; check the provider response and configuration."
                }
            }
        };
        let mut summary = error.to_string();
        if let kcoder_api::ApiErrorKind::Http { metadata, .. } = error
            && metadata.status == 413
            && let Some(bytes) = metadata.request_body_bytes
        {
            summary.push_str(&format!(" Sent request body: {bytes} bytes"));
        }
        return format!(
            "{provider} provider API error: {}. {help}",
            summary.trim_end_matches('.')
        );
    }
    match error {
        kcoder_api::ApiErrorKind::PeerTurnAuthorization { summary, .. } => summary.to_string(),
        kcoder_api::ApiErrorKind::ResponseLimit { resource, .. } => {
            let help = if *resource == "wire_frame_bytes" {
                "Reduce the size of individual streamed frames."
            } else {
                "Check the selected provider/model response_limits."
            };
            format!(
                "{provider} response memory limit: {error} {help} Pending tools in this response were not executed."
            )
        }
        kcoder_api::ApiErrorKind::Api { error_type, .. }
        | kcoder_api::ApiErrorKind::Http { error_type, .. } => {
            let help = match error_type.as_str() {
                "authentication_error" | "missing_api_key" => AUTHENTICATION_HELP,
                "permission_error" => FORBIDDEN_HELP,
                "empty_response" => "The provider returned an empty response body.",
                "unexpected_response_format" => {
                    "Expected an SSE stream. Check the endpoint and API format."
                }
                "invalid_first_event" => {
                    "The first Responses SSE event was invalid. Check protocol compatibility."
                }
                "invalid_request_error" => {
                    "This is a request-parameter error, not a network failure."
                }
                "insufficient_quota" | "billing_hard_limit_reached" | "budget_exceeded" => {
                    "Check provider quota and billing before retrying."
                }
                "stream_resume_mismatch" => {
                    return format!(
                        "{provider} stream recovery stopped because the new response did not match the displayed text. No tool from the retry was executed."
                    );
                }
                "stream_incomplete" => {
                    "The stream ended before a complete response was confirmed. Check the last confirmed output before you retry. The unfinished answer may be regenerated."
                }
                _ if is_retryable_api_error(error) => {
                    "This is a transient provider/server error; KCoder retries it when max_retries allows it. If this is the final error, retry later or switch provider/model."
                }
                _ if retry_policy::may_retry_generation(error, 0) => {
                    "No further automatic retry is available for this upstream response; check the provider response and configuration."
                }
                _ => {
                    "This error is not classified for automatic recovery; check the provider response and configuration."
                }
            };
            format!("{provider} provider API error: {error}. {help}")
        }
        kcoder_api::ApiErrorKind::SseStream { .. } => {
            format!("{} provider stream error: {}.", provider, error)
        }
        kcoder_api::ApiErrorKind::Network(source) if source.is_builder() => {
            format!("{provider} provider request could not be built: {error}.")
        }
        kcoder_api::ApiErrorKind::Network(source)
            if source.is_decode() && !is_retryable_api_error(error) =>
        {
            format!("{provider} provider response could not be parsed: {error}.")
        }
        kcoder_api::ApiErrorKind::Network(_) | kcoder_api::ApiErrorKind::EventSource(_) => {
            format!(
                "{} provider stream error: {}. Check base URL and network.",
                provider, error
            )
        }
        kcoder_api::ApiErrorKind::JsonParse(_, _) => {
            format!("{provider} provider response could not be parsed: {error}.")
        }
        kcoder_api::ApiErrorKind::CannotCloneRequest(_)
        | kcoder_api::ApiErrorKind::InvalidHeader(_) => {
            format!(
                "{} provider request could not be built: {}.",
                provider, error
            )
        }
    }
}

pub(super) fn can_downgrade_thinking(
    error: &kcoder_api::ApiErrorKind,
    provider: &dyn Provider,
) -> bool {
    matches!(http_recovery_action(error), Some(HttpRecoveryAction::DowngradeThinking(parameter))
        if provider.supports_reasoning_suppression(parameter))
}

pub(super) fn is_prompt_too_long_provider_error(error: &kcoder_api::ApiErrorKind) -> bool {
    match http_recovery_action(error) {
        Some(action) => action == HttpRecoveryAction::CompactNow,
        None => match error {
            kcoder_api::ApiErrorKind::Api {
                error_type,
                message,
            } => {
                error_type == "context_length_exceeded"
                    || (error_type == "invalid_request_error" && has_legacy_context_marker(message))
            }
            _ => false,
        },
    }
}

pub(super) fn put_stream_content_block(
    current_blocks: &mut Vec<ContentBlock>,
    index: usize,
    block: ContentBlock,
) {
    if index == current_blocks.len() {
        current_blocks.push(block);
    } else if let Some(slot) = current_blocks.get_mut(index) {
        *slot = block;
    } else {
        warn!(
            index,
            current_len = current_blocks.len(),
            "provider emitted a non-contiguous content block index"
        );
        current_blocks.push(block);
    }
}

/// Preserve the in-flight assistant message when a stream is abandoned after
/// content already streamed (e.g. the goal budget grace is exhausted). The
/// tokens were already consumed and charged, so dropping the partial message
/// would lose work the session paid for. Text and thinking blocks are kept
/// verbatim; tool-use blocks survive only when their input finished streaming
/// (they never executed), and each of those gets a synthetic interrupted
/// tool result so tool pairing stays valid for later requests.
pub(super) fn preserve_partial_turn_message(
    engine: &QueryEngine,
    current_blocks: &[ContentBlock],
    current_usage: &Option<Usage>,
    pending_tool_uses: &[(String, String, serde_json::Value)],
    note: &str,
) {
    let completed: std::collections::HashSet<&str> = pending_tool_uses
        .iter()
        .map(|(id, _, _)| id.as_str())
        .collect();
    let mut kept_tool_ids = Vec::new();
    let mut content: Vec<ContentBlock> = Vec::with_capacity(current_blocks.len() + 1);
    for block in current_blocks {
        match block {
            ContentBlock::ToolUse { id, .. } if completed.contains(id.as_str()) => {
                kept_tool_ids.push(id.clone());
                content.push(block.clone());
            }
            ContentBlock::ToolUse { .. } => {}
            ContentBlock::Text { .. }
            | ContentBlock::Thinking { .. }
            | ContentBlock::RedactedThinking { .. } => content.push(block.clone()),
            _ => {}
        }
    }
    if content.is_empty() {
        return;
    }
    content.push(ContentBlock::Text {
        text: format!("[{note}]"),
    });
    engine.state.add_message(Message::Assistant {
        content,
        usage: current_usage.clone(),
    });
    if !kept_tool_ids.is_empty() {
        engine.state.add_message(Message::User {
            origin: kcoder_types::MessageOrigin::Runtime,
            content: kept_tool_ids
                .iter()
                .map(|id| interrupted_tool_result(id))
                .collect(),
            agent_message: None,
        });
    }
}

pub(super) fn goal_budget_notice(reason: &str, cancelled: usize, grace: bool) -> EngineEvent {
    let cancellation = if cancelled > 0 {
        format!(" Cancelled {cancelled} running sub-agent(s).")
    } else {
        String::new()
    };
    let wrap_up = if grace {
        format!(
            " Finishing the current response within a {GOAL_BUDGET_GRACE_TOKENS}-token grace; no further API calls will start."
        )
    } else {
        String::new()
    };
    EngineEvent::SystemNotice(format!(
        "{reason}.{cancellation}{wrap_up} Use `/goal clear` before starting a new goal."
    ))
}

/// One provider attempt, including any usage trailers after MessageStop.
/// A retry gets a new instance even when it repeats the previous output.
pub(super) struct AttemptUsage<'engine> {
    engine: &'engine QueryEngine,
    pub(super) snapshot: Option<Usage>,
    measured: UsageAccumulator,
    charged_prompt: u64,
    goal_execution: Option<(String, u64)>,
    pending_prompt: bool,
    api_format: Option<kcoder_config::ApiFormat>,
}

impl<'engine> AttemptUsage<'engine> {
    pub(super) fn new(
        engine: &'engine QueryEngine,
        api_format: Option<kcoder_config::ApiFormat>,
    ) -> Self {
        Self {
            engine,
            snapshot: None,
            measured: UsageAccumulator::default(),
            charged_prompt: 0,
            goal_execution: engine.state.active_goal_execution(),
            pending_prompt: false,
            api_format,
        }
    }

    fn record(&mut self, cumulative: &mut UsageAccumulator, incoming: Usage) {
        // OpenAI Responses and Gemini may report only a prompt count and its
        // cached subset. An absent total in that partial frame must not turn
        // cached tokens into additional input as it would for Anthropic.
        let partial_inclusive = incoming.total_tokens.is_none()
            && self
                .api_format
                .is_some_and(|format| format != kcoder_config::ApiFormat::AnthropicMessages)
            && incoming.cache_creation_input_tokens.is_none()
            && incoming.cache_read_input_tokens.is_some();
        merge_stream_usage(&mut self.snapshot, incoming);
        let usage = self
            .snapshot
            .as_mut()
            .expect("a snapshot was just recorded");
        let mut measured = UsageAccumulator::default();
        if partial_inclusive {
            usage.total_tokens = usage.input_tokens.checked_add(usage.output_tokens);
        }
        measured.add(usage);
        cumulative.replace_attempt(&self.measured, &measured);
        self.measured = measured;
    }

    fn prompt_tokens(&self) -> u64 {
        self.measured
            .goal_tokens()
            .saturating_sub(self.measured.output_tokens)
    }

    fn prompt_delta(&mut self) -> u64 {
        let tokens = self.prompt_tokens();
        let delta = tokens.saturating_sub(self.charged_prompt);
        self.charged_prompt = self.charged_prompt.max(tokens);
        delta
    }

    /// Settle a prompt that never received a cache breakdown, including on
    /// stream errors. An input reported under a previous goal cannot migrate.
    pub(super) fn finish_prompt(&mut self) -> Option<(String, usize)> {
        if !std::mem::take(&mut self.pending_prompt) {
            return None;
        }
        let delta = self.prompt_delta();
        self.charge_goal_tokens(delta)
    }

    /// Usage-only frames can advance inside an ordinary output batch if the
    /// increment cannot trigger a goal action. Active goals stay at the normal
    /// stream boundary, before any following model text is accepted.
    pub(super) fn try_charge_unbudgeted_child_usage(&mut self, incoming: &Usage) -> bool {
        let engine = self.engine;
        let mut cumulative = recover_write_lock(&engine.cumulative_usage, "cumulative_usage");
        engine.state.record_if_no_active_goal(|| {
            self.record(&mut cumulative, incoming.clone());
            self.pending_prompt = false;
            self.charged_prompt = self.prompt_tokens();
        })
    }

    pub(super) fn charge(
        &mut self,
        incoming: Usage,
        message_start: bool,
    ) -> (u64, Option<(String, usize)>) {
        // Some gateways report provisional prompt-only starts. Inclusive
        // streaming protocols can send their first cache split in a usage
        // trailer. Enforce a known split and every output increment at once.
        let provisional = (message_start && incoming.output_tokens == 0)
            || (!message_start && incoming.total_tokens.is_some())
            || self.pending_prompt;
        let previous_output = self.measured.output_tokens;
        let engine = self.engine;
        self.record(
            &mut recover_write_lock(&engine.cumulative_usage, "cumulative_usage"),
            incoming,
        );
        let mut delta = self.measured.output_tokens.saturating_sub(previous_output);
        if self.goal_execution.is_none() {
            self.goal_execution = engine.state.active_goal_execution();
        }
        self.pending_prompt = provisional
            && self.goal_execution.is_some()
            && self.snapshot.as_ref().is_some_and(|usage| {
                usage.input_tokens > 0
                    && usage.cache_read_input_tokens.is_none()
                    && usage.cache_creation_input_tokens.is_none()
            });
        if !self.pending_prompt {
            delta = delta.saturating_add(self.prompt_delta());
        }
        (delta, self.charge_goal_tokens(delta))
    }

    fn charge_goal_tokens(&self, delta: u64) -> Option<(String, usize)> {
        if delta == 0 {
            return None;
        }
        let (goal_id, turn) = self.goal_execution.as_ref()?;
        let goal = self
            .engine
            .state
            .charge_active_goal_tokens(goal_id, *turn, delta)?;
        if goal.status != GoalStatus::BudgetLimited {
            return None;
        }
        let budget = goal.token_budget.unwrap_or(goal.tokens_used);
        let name = if goal.mode.is_arrangement() {
            "UltGoal"
        } else if goal.mode.is_strict() {
            "Goal Pro"
        } else {
            "Goal"
        };
        let reason = format!(
            "{name} token budget reached ({}/{} tokens)",
            goal.tokens_used, budget
        );
        let cancelled_subagents = self.engine.cancel_running_subagents_for_goal_stop(&reason);
        Some((reason, cancelled_subagents))
    }
}

impl Drop for AttemptUsage<'_> {
    fn drop(&mut self) {
        // Cancellation and early transport exits may bypass the terminal frame.
        self.finish_prompt();
    }
}
