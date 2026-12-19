use crate::usage::{UsageAccumulator, merge_stream_usage};
use futures::StreamExt;
use kcoder_api::{ApiErrorKind, ProviderStream, response_budget::ResponseBudget};
use kcoder_types::{
    ContentBlock, ContentDelta, MessagesRequest, ProviderFailureCategory, StreamEvent, Usage,
    group_chat::{GroupCallUsage, MeasuredTokenUsage, UsageEstimateMethod},
};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};

struct ToolUse {
    id: String,
    name: String,
    input: Value,
    delta: String,
    closed: bool,
}

pub(super) struct Response {
    pub(super) content: Vec<ContentBlock>,
    pub(super) summary: Option<String>,
}

#[derive(Default)]
pub(super) struct Observation<'a> {
    pub capture_summary: bool,
    pub caption: Option<super::caption::CaptionStream>,
    pub process: Option<&'a mut super::process::Capture>,
}

/// Keep one bounded response until its terminal marker. Partial or contradictory
/// tool calls do not execute, even if one tool block finished before the error.
pub(super) async fn read(
    stream: impl FnOnce(MessagesRequest) -> Result<ProviderStream, ApiErrorKind>,
    idle_window: std::time::Duration,
    request: MessagesRequest,
    accounting: &mut Accounting,
    seen_ids: &mut HashSet<String>,
    observation: Observation<'_>,
) -> Result<Response, ProviderFailureCategory> {
    let Observation {
        capture_summary,
        mut caption,
        mut process,
    } = observation;
    let limits = request.response_limits;
    let mut budget = ResponseBudget::new(limits);
    let mut tools = BTreeMap::<usize, ToolUse>::new();
    let mut content = BTreeMap::<usize, ContentBlock>::new();
    let mut summary_blocks = BTreeMap::<usize, String>::new();
    let mut summary_bytes = 0usize;
    let mut indexes = HashSet::new();
    let mut active = HashSet::new();
    let mut usage = None;
    let mut started = false;
    let mut count = 0usize;
    accounting.begin(&request)?;
    let mut stream = stream(request).map_err(classify)?;
    if let Some(process) = &mut process {
        process.request();
    }
    let mut idle_deadline = tokio::time::Instant::now() + idle_window;
    let flush_period = std::time::Duration::from_millis(500);
    let mut next_flush = tokio::time::Instant::now() + flush_period;
    loop {
        let event = tokio::select! {
            _ = tokio::time::sleep_until(next_flush), if process.is_some() => {
                if let Some(process) = &mut process {
                    process.flush_live();
                }
                next_flush = tokio::time::Instant::now() + flush_period;
                continue;
            }
            event = tokio::time::timeout_at(idle_deadline, stream.next()) => event,
        }
        .map_err(|_| ProviderFailureCategory::TimeoutError)?;
        let Some(event) = event else { break };
        tokio::task::consume_budget().await;
        let event = event.map_err(classify)?;
        if crate::stream::initial_model_progress(&event) {
            idle_deadline = tokio::time::Instant::now() + idle_window;
            if let Some(preview) = &mut caption {
                preview.received_output();
            }
        } else if tokio::time::Instant::now() >= idle_deadline {
            return Err(ProviderFailureCategory::TimeoutError);
        }
        // Count zero-length deltas and keepalives too.
        count += 1;
        if count > 65_536 {
            return Err(protocol());
        }
        budget.observe(&event).map_err(classify)?;
        match event {
            StreamEvent::MessageStart { message } if !started && message.content.is_empty() => {
                started = true;
                usage = message.usage;
            }
            StreamEvent::ContentBlockStart {
                index,
                content_block,
            } if started && indexes.insert(index) => {
                active.insert(index);
                if let Some(process) = &mut process {
                    process.block_start(index, &content_block);
                }
                match content_block {
                    ContentBlock::ToolUse { id, name, input } => {
                        if id.is_empty()
                            || id.len() > 256
                            || name.is_empty()
                            || name.len() > 128
                            || !seen_ids.insert(id.clone())
                        {
                            return Err(protocol());
                        }
                        accounting.output_chars += id.chars().count() + name.chars().count();
                        accounting.output_chars += input.to_string().chars().count();
                        tools.insert(
                            index,
                            ToolUse {
                                id,
                                name,
                                input,
                                delta: String::new(),
                                closed: false,
                            },
                        );
                    }
                    ContentBlock::Text { text } => {
                        accounting.output_chars += text.chars().count();
                        if capture_summary {
                            record_summary(&mut summary_blocks, &mut summary_bytes, index, &text)?;
                        }
                        content.insert(index, ContentBlock::Text { text });
                    }
                    block @ (ContentBlock::Thinking { .. }
                    | ContentBlock::RedactedThinking { .. }) => {
                        content.insert(index, block);
                    }
                    _ => {}
                }
            }
            StreamEvent::ContentBlockDelta { index, delta } if active.contains(&index) => {
                match (tools.get_mut(&index), content.get_mut(&index), delta) {
                    (Some(tool), _, ContentDelta::InputJsonDelta { partial_json })
                        if tool.input.as_object().is_some_and(|input| input.is_empty()) =>
                    {
                        accounting.output_chars += partial_json.chars().count();
                        tool.delta.push_str(&partial_json);
                        if tool.name == "ReportWorkPlan"
                            && let Some(preview) = &mut caption
                        {
                            preview.observe(&tool.delta);
                        }
                    }
                    (
                        _,
                        Some(ContentBlock::Text { text: saved }),
                        ContentDelta::TextDelta { text },
                    ) => {
                        accounting.output_chars += text.chars().count();
                        saved.push_str(&text);
                        if let Some(process) = &mut process {
                            process.text(index, false, &text);
                        }
                        if capture_summary {
                            record_summary(&mut summary_blocks, &mut summary_bytes, index, &text)?;
                        }
                    }
                    (
                        _,
                        Some(ContentBlock::Thinking {
                            thinking: saved, ..
                        }),
                        ContentDelta::ThinkingDelta { thinking },
                    ) => {
                        accounting.output_chars += thinking.chars().count();
                        saved.push_str(&thinking);
                        if let Some(process) = &mut process {
                            process.text(index, true, &thinking);
                        }
                    }
                    (
                        _,
                        Some(ContentBlock::Thinking {
                            signature: saved, ..
                        }),
                        ContentDelta::SignatureDelta { signature },
                    ) => saved.push_str(&signature),
                    _ => return Err(protocol()),
                }
            }
            StreamEvent::ContentBlockStop { index } if active.remove(&index) => {
                if let Some(process) = &mut process {
                    process.block_end(index);
                }
                if let Some(tool) = tools.get_mut(&index) {
                    tool.closed = true;
                }
            }
            StreamEvent::MessageDelta { delta } if started => {
                if let Some(update) = delta.usage {
                    merge_stream_usage(&mut usage, update);
                }
            }
            StreamEvent::MessageStop if started && active.is_empty() => {
                accounting.complete(usage.as_ref());
                for (index, tool) in tools {
                    content.insert(index, tool_block(tool)?);
                }
                let summary = capture_summary
                    .then(|| summary_blocks.into_values().collect::<Vec<_>>().join("\n"));
                return Ok(Response {
                    content: content.into_values().collect(),
                    summary,
                });
            }
            StreamEvent::Ping | StreamEvent::ToolCallProgress => {}
            StreamEvent::Error { error } => {
                return Err(classify(ApiErrorKind::Api {
                    error_type: error.error_type,
                    message: error.message,
                }));
            }
            _ => return Err(protocol()),
        }
    }
    Err(protocol())
}

fn record_summary(
    blocks: &mut BTreeMap<usize, String>,
    bytes: &mut usize,
    index: usize,
    text: &str,
) -> Result<(), ProviderFailureCategory> {
    let separator = usize::from(!blocks.is_empty() && !blocks.contains_key(&index));
    *bytes = bytes.saturating_add(text.len() + separator);
    if *bytes > crate::group_chat::summary::OUTPUT_BYTES {
        return Err(protocol());
    }
    blocks.entry(index).or_default().push_str(text);
    Ok(())
}

fn tool_block(tool: ToolUse) -> Result<ContentBlock, ProviderFailureCategory> {
    debug_assert!(tool.closed);
    let input = if tool.delta.is_empty() {
        tool.input
    } else {
        serde_json::from_str(&tool.delta).map_err(|_| protocol())?
    };
    Ok(ContentBlock::ToolUse {
        id: tool.id,
        name: tool.name,
        input,
    })
}

fn classify(error: ApiErrorKind) -> ProviderFailureCategory {
    if matches!(&error, ApiErrorKind::Api { error_type, .. } if error_type == "native_model_budget_deadline")
    {
        return ProviderFailureCategory::TimeoutError;
    }
    crate::retry_policy::provider_failure_details(&error, false).category
}

fn protocol() -> ProviderFailureCategory {
    ProviderFailureCategory::ModelProtocolError
}

#[derive(Default)]
pub(super) struct Accounting {
    sum: UsageAccumulator,
    input_estimate: Option<u64>,
    output_chars: usize,
    complete: bool,
    estimated: bool,
    has_cache_creation: bool,
    has_cache_read: bool,
}

impl Accounting {
    fn begin(&mut self, request: &MessagesRequest) -> Result<(), ProviderFailureCategory> {
        let encoded = serde_json::to_string(request).map_err(|_| protocol())?;
        if encoded.len() > 2 * 1024 * 1024 {
            return Err(ProviderFailureCategory::ContextLengthExceeded);
        }
        self.input_estimate = Some((encoded.chars().count() as u64).div_ceil(4));
        self.output_chars = 0;
        Ok(())
    }

    fn complete(&mut self, usage: Option<&Usage>) {
        self.complete = true;
        match usage {
            Some(usage) => {
                let mut measured = UsageAccumulator::default();
                measured.add(usage);
                self.sum.total_tokens += measured
                    .total_tokens
                    .max(measured.input_tokens + measured.output_tokens)
                    .max(measured.cache_creation_input_tokens + measured.cache_read_input_tokens);
                self.sum.input_tokens += measured.input_tokens;
                self.sum.output_tokens += measured.output_tokens;
                self.sum.cache_creation_input_tokens += measured.cache_creation_input_tokens;
                self.sum.cache_read_input_tokens += measured.cache_read_input_tokens;
                self.has_cache_creation |= usage.cache_creation_input_tokens.is_some();
                self.has_cache_read |= usage.cache_read_input_tokens.is_some();
                self.input_estimate = None;
            }
            None => self.charge_estimate(),
        }
    }

    pub(super) fn interrupt(&mut self) {
        if self.output_chars > 0 {
            self.charge_estimate();
        }
        self.input_estimate = None;
        self.output_chars = 0;
    }

    fn charge_estimate(&mut self) {
        if let Some(input) = self.input_estimate.take() {
            self.estimated = true;
            let output = (self.output_chars as u64).div_ceil(4);
            self.sum.input_tokens += input;
            self.sum.output_tokens += output;
            self.sum.total_tokens += input + output;
        }
    }

    pub(super) fn finish(mut self) -> GroupCallUsage {
        if self.complete || self.estimated || self.output_chars > 0 {
            self.charge_estimate();
        } else {
            return GroupCallUsage::Unknown {};
        }
        let sum = self.sum;
        let total_tokens = sum.total_tokens;
        if self.estimated {
            GroupCallUsage::Estimated {
                total_tokens,
                input_tokens: sum.input_tokens,
                output_tokens: sum.output_tokens,
                method: UsageEstimateMethod::Characters,
            }
        } else {
            GroupCallUsage::Measured(MeasuredTokenUsage {
                total_tokens,
                input_tokens: sum.input_tokens,
                output_tokens: sum.output_tokens,
                cache_creation_input_tokens: self
                    .has_cache_creation
                    .then_some(sum.cache_creation_input_tokens),
                cache_read_input_tokens: self.has_cache_read.then_some(sum.cache_read_input_tokens),
            })
        }
    }
}

#[cfg(test)]
mod progress_timeout_tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test(start_paused = true)]
    async fn keepalives_do_not_reset_the_no_progress_timer() {
        let start = tokio::time::Instant::now();
        let window = Duration::from_secs(180);
        let request =
            MessagesRequest::new("fixture", vec![kcoder_types::Message::user_text("report")]);
        let mut accounting = Accounting::default();
        let mut ids = HashSet::new();
        let result = read(
            |_| {
                Ok(Box::pin(futures::stream::unfold((), |()| async {
                    tokio::time::sleep(Duration::from_secs(10)).await;
                    Some((Ok(StreamEvent::Ping), ()))
                })))
            },
            window,
            request,
            &mut accounting,
            &mut ids,
            Observation::default(),
        )
        .await;
        assert!(matches!(result, Err(ProviderFailureCategory::TimeoutError)));
        assert_eq!(start.elapsed(), window);
    }
}
