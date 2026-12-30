use super::*;

pub(super) fn context_preflight_failure(
    message: String,
    count: TokenCount,
    limit: usize,
    compaction: kcoder_types::ContextPreflightCompaction,
) -> EngineEvent {
    EngineEvent::ProviderFailed {
        message,
        details: kcoder_types::ProviderFailureDetails {
            request_body_bytes: None,
            category: kcoder_types::ProviderFailureCategory::ContextLengthExceeded,
            recovery_action: kcoder_types::ProviderFailureRecoveryAction::NeedsHuman,
            http_status: None,
            retryable: false,
            resume_safe: false,
            retry_after_ms: None,
            context_preflight: Some(kcoder_types::ContextPreflightFailure {
                request_tokens: count.tokens as u64,
                input_limit_tokens: limit as u64,
                count_is_exact: count.source == TokenCountSource::ProviderExact,
                compaction,
                continuation_available: false,
            }),
        },
    }
}

/// Presentation only. A remote rejection must never acquire local preflight
/// semantics, which would incorrectly claim that the request was not sent.
pub(super) fn upstream_context_message(
    error: &kcoder_api::ApiErrorKind,
    count: TokenCount,
    window: Option<usize>,
    output: u32,
) -> String {
    let reported = error
        .context_rejection()
        .and_then(|hint| hint.reported_limit);
    let status = match error {
        kcoder_api::ApiErrorKind::Http { metadata, .. } => format!(" (HTTP {})", metadata.status),
        _ => String::new(),
    };
    let counted = if count.source == TokenCountSource::ProviderExact {
        "counted"
    } else {
        "estimated"
    };
    let window = window
        .filter(|v| *v > 0)
        .map_or_else(|| "unknown".into(), |v| v.to_string());
    let limit = reported.map_or_else(|| "unknown".into(), |v| v.to_string());
    format!(
        "The upstream model rejected the request because it exceeds the context window{status}. Input ({counted}): {} tokens. Configured context: {window}. Max output: {output}. Upstream limit: {limit}. A connection test uses a small request. Real requests include system instructions, tool definitions, history and attachments. Check the server's actual context window, lower the output limit, enable fewer tools or switch to a larger model.",
        count.tokens
    )
}

/// Replace only the known static authoring manual in this provider snapshot.
/// The stored result, any user data, focused help and failed calls stay intact.
pub(super) fn project_workflow_help(messages: &mut kcoder_types::SharedMessages) -> bool {
    use kcoder_types::{ContentBlock, Message, MessageOrigin};

    let mut pending = std::collections::HashSet::new();
    let mut edits = Vec::new();
    for (index, message) in messages.iter().enumerate() {
        match message {
            Message::Assistant { content, .. } => {
                for block in content {
                    let ContentBlock::ToolUse { id, name, input } = block else {
                        continue;
                    };
                    let args = match name.as_str() {
                        "WorkflowDraft" => input,
                        "tool_execute" if input["tool_name"] == "WorkflowDraft" => {
                            &input["arguments"]
                        }
                        _ => continue,
                    };
                    if args["action"] == "help"
                        && args["node_kind"].is_null()
                        && args["tool_name"].is_null()
                    {
                        pending.insert(id.as_str());
                    }
                }
            }
            Message::User {
                origin: MessageOrigin::Runtime,
                content,
                agent_message: None,
            } if !pending.is_empty() => {
                for (offset, block) in content.iter().enumerate() {
                    if let ContentBlock::ToolResult {
                        tool_use_id,
                        content,
                        is_error,
                    } = block
                        && pending.remove(tool_use_id.as_str())
                        && *is_error != Some(true)
                        && let [ContentBlock::Text { text }] = content.as_slice()
                        && let Some(short) =
                            kcoder_tools::WorkflowDraftTool::compact_help_projection(text)
                    {
                        edits.push((index, offset, short));
                    }
                }
            }
            _ => {}
        }
    }
    let changed = !edits.is_empty();
    for (index, offset, short) in edits {
        if let Some(Message::User { content, .. }) = messages.get_mut(index)
            && let ContentBlock::ToolResult { content, .. } = &mut content[offset]
        {
            content[0] = ContentBlock::Text {
                text: short.to_owned(),
            };
        }
    }
    changed
}
