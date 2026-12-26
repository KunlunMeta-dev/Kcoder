use crate::adapter::AdapterKind;
use crate::adapter::adapters::support::{StreamerCapturedData, StreamerOptions};
use crate::adapter::inter_stream::{InterStreamEnd, InterStreamEvent};
use crate::adapter::openai::OpenAIAdapter;
use crate::chat::{ChatOptionsSet, StopReason, ToolCall, ToolCallDelta, Usage};
use crate::webc::{Event, EventSourceStream};
use crate::{Error, ModelIden, Result};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::time::Instant;
use value_ext::JsonValueExt;

fn take_stream_error(message_data: &mut Value, model_iden: &ModelIden) -> Option<Error> {
	let error_body = message_data.x_take::<Value>("error").ok()?;
	Some(Error::ChatResponse {
		model_iden: model_iden.clone(),
		body: error_body,
	})
}

fn take_finish_reason_usage(
	message_data: &mut Value,
	adapter_kind: AdapterKind,
	capture_usage: bool,
) -> std::result::Result<Option<Usage>, serde_json::Error> {
	if !capture_usage {
		return Ok(None);
	}

	let path = match adapter_kind {
		AdapterKind::Groq => "/x_groq/usage",
		_ => "usage",
	};

	take_usage(message_data, path, adapter_kind)
}

fn take_usage(
	message_data: &mut Value,
	path: &str,
	adapter_kind: AdapterKind,
) -> std::result::Result<Option<Usage>, serde_json::Error> {
	let Ok(value) = message_data.x_take::<Value>(path) else {
		return Ok(None);
	};
	if value.is_null() {
		return Ok(None);
	}
	// The adapter's fallback diagnostic can include raw serde input values.
	// Validate first, then keep its established successful normalization.
	let _ = Usage::deserialize(&value)?;
	Ok(into_non_empty_usage(adapter_kind, value))
}

fn into_non_empty_usage(adapter_kind: AdapterKind, usage_value: Value) -> Option<Usage> {
	let usage = OpenAIAdapter::into_usage(adapter_kind, usage_value);
	usage_has_token_counts(&usage).then_some(usage)
}

fn usage_has_token_counts(usage: &Usage) -> bool {
	usage.prompt_tokens.is_some()
		|| usage.completion_tokens.is_some()
		|| usage.total_tokens.is_some()
		|| usage.prompt_tokens_details.is_some()
		|| usage.completion_tokens_details.is_some()
}

fn capture_usage_tail(
	captured_usage: &mut Option<Usage>,
	message_data: &mut Value,
	adapter_kind: AdapterKind,
	capture_usage: bool,
) -> std::result::Result<(), serde_json::Error> {
	if !capture_usage || matches!(adapter_kind, AdapterKind::Groq) {
		return Ok(());
	}
	if let Some(usage) = take_usage(message_data, "usage", adapter_kind)? {
		if let Some(current) = captured_usage.as_mut() {
			merge_usage_snapshot(current, usage);
		} else {
			*captured_usage = Some(usage);
		}
	}
	Ok(())
}

fn merge_usage_snapshot(current: &mut Usage, incoming: Usage) {
	macro_rules! observed {
		($target:expr, $source:expr) => {
			if let Some(value) = $source {
				$target = Some(value);
			}
		};
	}
	// Observations are cumulative snapshots. Missing normalized fields preserve
	// prior facts; an explicitly retained zero replaces them rather than adding.
	observed!(current.prompt_tokens, incoming.prompt_tokens);
	observed!(current.completion_tokens, incoming.completion_tokens);
	observed!(current.total_tokens, incoming.total_tokens);
	if let Some(incoming) = incoming.prompt_tokens_details {
		let current = current.prompt_tokens_details.get_or_insert_with(Default::default);
		observed!(current.cached_tokens, incoming.cached_tokens);
		observed!(current.cache_creation_tokens, incoming.cache_creation_tokens);
		observed!(current.audio_tokens, incoming.audio_tokens);
		if let Some(incoming) = incoming.cache_creation_details {
			let current = current.cache_creation_details.get_or_insert_with(Default::default);
			observed!(current.ephemeral_5m_tokens, incoming.ephemeral_5m_tokens);
			observed!(current.ephemeral_1h_tokens, incoming.ephemeral_1h_tokens);
		}
	}
	if let Some(incoming) = incoming.completion_tokens_details {
		let current = current.completion_tokens_details.get_or_insert_with(Default::default);
		observed!(current.accepted_prediction_tokens, incoming.accepted_prediction_tokens);
		observed!(current.rejected_prediction_tokens, incoming.rejected_prediction_tokens);
		observed!(current.reasoning_tokens, incoming.reasoning_tokens);
		observed!(current.audio_tokens, incoming.audio_tokens);
	}
}

const TOOL_PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

#[derive(Default)]
struct ToolIdentity {
	call_id: String,
	fn_name: String,
}

pub struct OpenAIStreamer {
	inner: EventSourceStream,
	options: StreamerOptions,
	emit_tool_call_chunks: bool,
	emit_tool_call_deltas: bool,
	allow_finish_reason_eof: bool,
	last_choice_finished: bool,
	saw_refusal: bool,
	pending_tool_deltas: VecDeque<ToolCallDelta>,
	last_tool_progress: Option<Instant>,
	pending_tool_progress: bool,
	budget: crate::chat::ResponseBudget,

	// -- Set by the poll_next
	/// Flag to prevent polling the EventSource after a MessageStop event
	done: bool,
	captured_data: StreamerCapturedData,
	tool_call_slots: HashMap<usize, usize>,
	tool_identities: HashMap<usize, ToolIdentity>,
}

impl OpenAIStreamer {
	pub fn new(inner: EventSourceStream, model_iden: ModelIden, options_set: ChatOptionsSet<'_, '_>) -> Self {
		let emit_tool_call_chunks = options_set.emit_openai_tool_call_chunks().unwrap_or(true);
		let emit_tool_call_deltas = options_set.emit_openai_tool_call_deltas().unwrap_or(false);
		let allow_finish_reason_eof = options_set.allow_openai_finish_reason_eof();
		let budget = crate::chat::ResponseBudget::new(options_set.response_limits());
		Self {
			inner,
			done: false,
			options: StreamerOptions::new(model_iden, options_set),
			emit_tool_call_chunks,
			emit_tool_call_deltas,
			allow_finish_reason_eof,
			last_choice_finished: false,
			saw_refusal: false,
			pending_tool_deltas: VecDeque::new(),
			last_tool_progress: None,
			pending_tool_progress: false,
			budget,
			captured_data: Default::default(),
			tool_call_slots: HashMap::new(),
			tool_identities: HashMap::new(),
		}
	}

	// Refusal text is user-visible and shares the normal content budget. Some
	// compatible servers mirror it into content on the same frame.
	fn take_visible_delta(&mut self, choice: &mut Value) -> Option<String> {
		let mut content = choice.x_take::<Option<String>>("/delta/content").ok().flatten();
		if let Some(refusal) = choice.x_take::<Option<String>>("/delta/refusal").ok().flatten()
			&& !refusal.is_empty()
		{
			self.saw_refusal = true;
			match &mut content {
				Some(text) if *text != refusal => text.push_str(&refusal),
				Some(_) => {}
				None => content = Some(refusal),
			}
		}
		content
	}

	fn can_finish_at_eof(&self) -> bool {
		if !self.allow_finish_reason_eof || !self.last_choice_finished {
			return false;
		}
		let has_tools = !self.tool_identities.is_empty();
		match self.captured_data.stop_reason.as_deref() {
			Some("tool_calls" | "function_call") => has_tools,
			Some("stop" | "length" | "content_filter") => !has_tools,
			_ => false,
		}
	}

	fn finish_response(&mut self) -> Result<InterStreamEvent> {
		self.done = true;
		if self
			.tool_identities
			.values()
			.any(|identity| identity.call_id.trim().is_empty() || identity.fn_name.trim().is_empty())
		{
			return Err(Error::StreamProtocol {
				model_iden: self.options.model_iden.clone(),
				info: "OpenAI tool call terminated without a nonempty id and function.name",
			});
		}

		// -- Build the usage and captured_content
		// TODO: Needs to clarify wh for usage we do not adopt the same strategy from captured content below
		let captured_usage = if self.options.capture_usage {
			self.captured_data.usage.take()
		} else {
			None
		};

		// -- Process the captured_tool_calls
		// NOTE: here we attempt to parse the `fn_arguments` if it is string, because it means that it was accumulated
		let captured_tool_calls = if let Some(tools_calls) = self.captured_data.tool_calls.take() {
			let tools_calls: Vec<ToolCall> = tools_calls
				.into_iter()
				.map(|tool_call| {
					// extrat
					let ToolCall {
						call_id,
						fn_name,
						fn_arguments,
						..
					} = tool_call;
					// parse fn_arguments if needed
					let fn_arguments = match fn_arguments {
						Value::String(fn_arguments_string) => {
							// NOTE: Here we are resilient for now, if we cannot parse, just return the original String
							match serde_json::from_str::<Value>(&fn_arguments_string) {
								Ok(fn_arguments) => fn_arguments,
								Err(_) => Value::String(fn_arguments_string),
							}
						}
						_ => fn_arguments,
					};

					ToolCall {
						call_id,
						fn_name,
						fn_arguments,
						thought_signatures: None,
					}
				})
				.collect();
			Some(tools_calls)
		} else {
			None
		};

		// Return the internal stream end
		let inter_stream_end = InterStreamEnd {
			captured_usage,
			captured_stop_reason: match self.captured_data.stop_reason.take() {
				reason if self.saw_refusal && matches!(reason.as_deref(), None | Some("stop")) => {
					Some(StopReason::ContentFilter("refusal".to_owned()))
				}
				reason => reason.map(StopReason::from),
			},
			captured_text_content: self.captured_data.content.take(),
			captured_reasoning_content: self.captured_data.reasoning_content.take(),
			captured_tool_calls,
			captured_thought_signatures: None,
			captured_response_id: None,
		};

		Ok(InterStreamEvent::End(inter_stream_end))
	}

	/// Captures a single tool call into `captured_data.tool_calls`, merging with existing if needed.
	/// Returns a snapshot only when tool-call chunks are enabled.
	fn capture_tool_call(
		&mut self,
		index: usize,
		call_id: String,
		fn_name: String,
		arguments: String,
	) -> Result<Option<ToolCall>> {
		let existing = self.tool_identities.get(&index);
		if let Some(previous) = existing {
			let conflict = if !call_id.is_empty() && !previous.call_id.is_empty() && previous.call_id != call_id {
				Some("conflicting OpenAI tool call id")
			} else if !fn_name.is_empty() && !previous.fn_name.is_empty() && previous.fn_name != fn_name {
				Some("conflicting OpenAI tool function.name")
			} else {
				None
			};
			if let Some(info) = conflict {
				self.done = true;
				return Err(Error::StreamProtocol {
					model_iden: self.options.model_iden.clone(),
					info,
				});
			}
		}
		let identity_bytes = existing.map_or(call_id.len() + fn_name.len(), |previous| {
			(if previous.call_id.is_empty() { call_id.len() } else { 0 })
				+ (if previous.fn_name.is_empty() { fn_name.len() } else { 0 })
		});
		if let Err(error) = self.budget.tool(index, identity_bytes, arguments.len()) {
			self.done = true;
			return Err(error);
		}
		// Keep identity independently of argument capture and never replace a known
		// field with an absent delta. Repeated metadata is not model progress.
		let identity = self.tool_identities.entry(index).or_default();
		if !call_id.is_empty() && identity.call_id.is_empty() {
			identity.call_id = call_id.clone();
		}
		if !fn_name.is_empty() && identity.fn_name.is_empty() {
			identity.fn_name = fn_name.clone();
		}
		if self.emit_tool_call_deltas && (identity_bytes > 0 || !arguments.is_empty()) {
			self.pending_tool_deltas.push_back(ToolCallDelta {
				index,
				call_id: identity.call_id.clone(),
				fn_name: identity.fn_name.clone(),
				arguments: arguments.clone(),
			});
		} else if !self.emit_tool_call_chunks && (identity_bytes > 0 || !arguments.is_empty()) {
			let now = Instant::now();
			if self
				.last_tool_progress
				.is_none_or(|last| now.duration_since(last) >= TOOL_PROGRESS_INTERVAL)
			{
				self.last_tool_progress = Some(now);
				self.pending_tool_progress = true;
			}
		}
		let tool_call = ToolCall {
			call_id,
			fn_name,
			fn_arguments: Value::String(arguments),
			thought_signatures: None,
		};

		if !self.options.capture_tool_calls {
			return Ok(self.emit_tool_call_chunks.then_some(tool_call));
		}

		let calls = self.captured_data.tool_calls.get_or_insert_with(Vec::new);

		Ok(accumulate_tool_call(
			calls,
			&mut self.tool_call_slots,
			index,
			tool_call,
			self.emit_tool_call_chunks,
		))
	}

	fn budget_text(&mut self, reasoning: bool, bytes: usize) -> Result<()> {
		let result = self.budget.text(reasoning, bytes);
		if result.is_err() {
			self.done = true;
		}
		result
	}

	fn take_tool_progress(&mut self) -> Option<InterStreamEvent> {
		if let Some(delta) = self.pending_tool_deltas.pop_front() {
			return Some(InterStreamEvent::ToolCallDelta(delta));
		}
		std::mem::take(&mut self.pending_tool_progress).then_some(InterStreamEvent::ToolCallProgress)
	}
}

fn accumulate_tool_call(
	calls: &mut Vec<ToolCall>,
	slots: &mut HashMap<usize, usize>,
	index: usize,
	tool_call: ToolCall,
	emit_snapshot: bool,
) -> Option<ToolCall> {
	let arguments = tool_call.fn_arguments.as_str().unwrap_or_default();
	if let Some(slot) = slots.get(&index).copied() {
		let existing_call = &mut calls[slot];
		// Merge with existing: accumulate arguments as strings
		if let Value::String(existing_args) = &mut existing_call.fn_arguments {
			existing_args.push_str(arguments);
		}
		// Identity fields may arrive in separate deltas.
		if !tool_call.call_id.is_empty() {
			existing_call.call_id = tool_call.call_id;
		}
		if !tool_call.fn_name.is_empty() {
			existing_call.fn_name = tool_call.fn_name;
		}
		emit_snapshot.then(|| existing_call.clone())
	} else {
		// Provider indices can be sparse or start at one. Never fill gaps with
		// cloned calls: those become duplicate executions and duplicate IDs.
		slots.insert(index, calls.len());
		calls.push(tool_call);
		emit_snapshot.then(|| calls.last().expect("new tool call inserted").clone())
	}
}

impl futures::Stream for OpenAIStreamer {
	type Item = Result<InterStreamEvent>;

	fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
		if self.done {
			// The last poll was definitely the end, so end the stream.
			// This will prevent triggering a stream ended error
			return Poll::Ready(None);
		}
		if let Some(progress) = self.take_tool_progress() {
			return Poll::Ready(Some(Ok(progress)));
		}
		while let Poll::Ready(event) = Pin::new(&mut self.inner).poll_next(cx) {
			match event {
				Some(Ok(Event::Open)) => return Poll::Ready(Some(Ok(InterStreamEvent::Start))),
				Some(Ok(Event::Message(message))) => {
					// -- End Message
					// According to OpenAI Spec, this is the end message
					if message.data == "[DONE]" {
						return Poll::Ready(Some(self.finish_response()));
					}

					// -- Other Content Messages
					// Parse to get the choice
					let mut message_data: Value =
						serde_json::from_str(&message.data).map_err(|serde_error| Error::StreamParse {
							model_iden: self.options.model_iden.clone(),
							serde_error,
						})?;

					if let Some(error) = take_stream_error(&mut message_data, &self.options.model_iden) {
						return Poll::Ready(Some(Err(error)));
					}

					let first_choice: Option<Value> = message_data.x_take("/choices/0").ok();

					let adapter_kind = self.options.model_iden.adapter_kind;

					// If we have a first choice, then it's a normal message
					if let Some(mut first_choice) = first_choice {
						self.last_choice_finished = false;
						// -- Finish Reason
						// If finish_reason exists, it's the end of this choice.
						// Since we support only a single choice, we can proceed,
						// as there might be other messages, and the last one contains data: `[DONE]`
						// NOTE: xAI has no `finish_reason` when not finished, so, need to just account for both null/absent
						if let Ok(Some(finish_reason)) = first_choice.x_take::<Option<String>>("finish_reason") {
							self.last_choice_finished = matches!(finish_reason.as_str(), "stop" | "length" | "content_filter" | "tool_calls" | "function_call");
							self.captured_data.stop_reason = Some(finish_reason);
							// NOTE: Some providers (e.g., Ollama) send tool_calls AND finish_reason in the same message.
							// We need to capture tool_calls here before continuing to the next message.
							// Capture tool_calls that arrive in the same chunk as finish_reason.
							// After capturing, emit the first ToolCallChunk so downstream
							// consumers (e.g. agent loops) see the tool call event.
							let mut first_tool_call_event: Option<ToolCall> = None;
							if let Ok(delta_tool_calls) = first_choice.x_take::<Value>("/delta/tool_calls")
								&& delta_tool_calls != Value::Null
								&& let Some(delta_tool_calls) = delta_tool_calls.as_array()
							{
								for tool_call_obj_val in delta_tool_calls {
									let mut tool_call_obj = tool_call_obj_val.clone();
									if let Ok(index) = tool_call_obj.x_take::<u32>("index") {
										let mut function =
											tool_call_obj.x_take::<Value>("function").unwrap_or(Value::Null);
										let call_id = tool_call_obj.x_take::<String>("id").unwrap_or_default();
										let fn_name = function.x_take::<String>("name").unwrap_or_default();
										let arguments = function.x_take::<String>("arguments").unwrap_or_default();

										let tc = self.capture_tool_call(index as usize, call_id, fn_name, arguments)?;
										if first_tool_call_event.is_none() {
											first_tool_call_event = tc;
										}
									}
								}
							}

							match take_finish_reason_usage(&mut message_data, adapter_kind, self.options.capture_usage) {
								Ok(Some(usage)) => {
									if let Some(current) = self.captured_data.usage.as_mut() {
										merge_usage_snapshot(current, usage);
									} else {
										self.captured_data.usage = Some(usage);
									}
								}
								Ok(None) => {}
								Err(_) => {
									self.done = true;
									return Poll::Ready(Some(Err(Error::StreamProtocol {
										model_iden: self.options.model_iden.clone(),
										info: "invalid OpenAI usage",
									})));
								}
							}

							// NOTE: Some providers (e.g., mistral) send delta/content AND finish_reason
							// in the same SSE message. We must capture and emit that final content chunk
							// before continuing to the next message, otherwise it is silently lost.
							let content = self.take_visible_delta(&mut first_choice);
							let reasoning_content = first_choice
								.x_take::<Option<String>>("/delta/reasoning_content")
								.ok()
								.flatten()
								.or_else(|| first_choice.x_take::<Option<String>>("/delta/reasoning").ok().flatten());

							if let Some(content) = content
								&& !content.is_empty()
							{
								self.budget_text(false, content.len())?;
								if self.options.capture_content {
									match self.captured_data.content {
										Some(ref mut c) => c.push_str(&content),
										None => self.captured_data.content = Some(content.clone()),
									}
								}
								return Poll::Ready(Some(Ok(InterStreamEvent::Chunk(content))));
							} else if let Some(reasoning_content) = reasoning_content
								&& !reasoning_content.is_empty()
							{
								self.budget_text(true, reasoning_content.len())?;
								if self.options.capture_reasoning_content {
									match self.captured_data.reasoning_content {
										Some(ref mut c) => c.push_str(&reasoning_content),
										None => self.captured_data.reasoning_content = Some(reasoning_content.clone()),
									}
								}
								return Poll::Ready(Some(Ok(InterStreamEvent::ReasoningChunk(reasoning_content))));
							}

							// If we captured a tool call in the finish_reason chunk,
							// emit it as a ToolCallChunk so the agent loop sees it.
							if let Some(tc) = first_tool_call_event {
								return Poll::Ready(Some(Ok(InterStreamEvent::ToolCallChunk(tc))));
							}
							if let Some(progress) = self.take_tool_progress() {
								return Poll::Ready(Some(Ok(progress)));
							}

							continue;
						}
						// -- Tool Call
						else if let Ok(delta_tool_calls) = first_choice.x_take::<Value>("/delta/tool_calls")
							&& delta_tool_calls != Value::Null
						{
							if let Some(delta_tool_calls) = delta_tool_calls.as_array() {
								let mut first_snapshot = None;
								for tool_call_obj_val in delta_tool_calls {
									let mut tool_call_obj = tool_call_obj_val.clone();

									// Extract tool call data
									if let Ok(index) = tool_call_obj.x_take::<u32>("index") {
										let mut function =
											tool_call_obj.x_take::<Value>("function").unwrap_or(Value::Null);
										let call_id = tool_call_obj.x_take::<String>("id").unwrap_or_default();
										let fn_name = function.x_take::<String>("name").unwrap_or_default();
										let arguments = function.x_take::<String>("arguments").unwrap_or_default();

										let tool_call =
											self.capture_tool_call(index as usize, call_id, fn_name, arguments)?;

										if first_snapshot.is_none() {
											first_snapshot = tool_call;
										}
									}
								}
								if let Some(tool_call) = first_snapshot {
									return Poll::Ready(Some(Ok(InterStreamEvent::ToolCallChunk(tool_call))));
								}
								if let Some(progress) = self.take_tool_progress() {
									return Poll::Ready(Some(Ok(progress)));
								}
							}
							// No valid tool call found, continue to next message
							continue;
						}
						// -- Content / Reasoning Content
						// Some providers (e.g., Ollama) emit reasoning in `delta.reasoning` and send empty content.
						else {
							let content = self.take_visible_delta(&mut first_choice);
							let reasoning_content = first_choice
								.x_take::<Option<String>>("/delta/reasoning_content")
								.ok()
								.flatten()
								.or_else(|| first_choice.x_take::<Option<String>>("/delta/reasoning").ok().flatten());

							if let Some(content) = content
								&& !content.is_empty()
							{
								// Add to the captured_content if chat options allow it
								self.budget_text(false, content.len())?;
								if self.options.capture_content {
									match self.captured_data.content {
										Some(ref mut c) => c.push_str(&content),
										None => self.captured_data.content = Some(content.clone()),
									}
								}

								// Return the Event
								return Poll::Ready(Some(Ok(InterStreamEvent::Chunk(content))));
							} else if let Some(reasoning_content) = reasoning_content
								&& !reasoning_content.is_empty()
							{
								// Add to the captured_content if chat options allow it
								self.budget_text(true, reasoning_content.len())?;
								if self.options.capture_reasoning_content {
									match self.captured_data.reasoning_content {
										Some(ref mut c) => c.push_str(&reasoning_content),
										None => self.captured_data.reasoning_content = Some(reasoning_content.clone()),
									}
								}

								// Return the Event
								return Poll::Ready(Some(Ok(InterStreamEvent::ReasoningChunk(reasoning_content))));
							}

							// Role-only and empty deltas are normal between content chunks.
							tracing::debug!("OpenAI choice contains no text delta");
						}
					}
					// -- Usage message
					else {
						// OpenAI-compatible streams can send a final `choices: []` chunk with usage.
						let capture_usage = self.options.capture_usage;
						if capture_usage_tail(
							&mut self.captured_data.usage,
							&mut message_data,
							adapter_kind,
							capture_usage,
						).is_err() {
							self.done = true;
							return Poll::Ready(Some(Err(Error::StreamProtocol {
								model_iden: self.options.model_iden.clone(),
								info: "invalid OpenAI usage",
							})));
						}
					}
				}
				Some(Err(err)) => {
					tracing::error!("Provider stream failed");
					return Poll::Ready(Some(Err(Error::WebStream {
						model_iden: self.options.model_iden.clone(),
						cause: "Provider stream failed".into(),
						error: err,
					})));
				}
				None if self.can_finish_at_eof() => {
					return Poll::Ready(Some(self.finish_response()));
				}
				None => {
					return Poll::Ready(None);
				}
			}
		}
		Poll::Pending
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::adapter::AdapterKind;

	fn test_model() -> ModelIden {
		ModelIden::new(AdapterKind::OpenAI, "test-model")
	}

	fn test_streamer(options: &crate::chat::ChatOptions) -> OpenAIStreamer {
		let client = reqwest::Client::builder().no_proxy().build().unwrap();
		OpenAIStreamer::new(
			EventSourceStream::new(client.get("http://127.0.0.1:1/unused")),
			test_model(),
			ChatOptionsSet::default().with_chat_options(Some(options)),
		)
	}

	#[tokio::test]
	async fn raw_tool_deltas_keep_sparse_identity_without_cloning_accumulated_arguments() {
		let options = crate::chat::ChatOptions::default()
			.with_capture_tool_calls(true)
			.with_emit_openai_tool_call_chunks(false)
			.with_emit_openai_tool_call_deltas(true);
		let mut streamer = test_streamer(&options);
		for (id, name, arguments) in [("", "", "{\"content\":\""), ("writer", "", "a"), ("", "write", "\\nb")] {
			assert!(
				streamer
					.capture_tool_call(900000, id.into(), name.into(), arguments.into())
					.unwrap()
					.is_none()
			);
			let Some(InterStreamEvent::ToolCallDelta(delta)) = streamer.take_tool_progress() else {
				panic!("expected raw delta")
			};
			assert_eq!(delta.index, 900000);
			assert_eq!(delta.arguments, arguments);
			if !id.is_empty() || !name.is_empty() {
				assert_eq!(delta.call_id, "writer");
			}
		}
		for _ in 0..1000 {
			assert!(
				streamer
					.capture_tool_call(900000, "".into(), "".into(), "x".into())
					.unwrap()
					.is_none()
			);
			let Some(InterStreamEvent::ToolCallDelta(delta)) = streamer.take_tool_progress() else {
				panic!("expected raw delta")
			};
			assert_eq!(delta.call_id, "writer");
			assert_eq!(delta.fn_name, "write");
			assert_eq!(delta.arguments, "x", "only the new byte belongs in each event");
		}
		assert!(streamer.take_tool_progress().is_none());
		let captured = streamer.captured_data.tool_calls.as_ref().unwrap();
		assert_eq!(captured.len(), 1);
		assert_eq!(
			captured[0].fn_arguments.as_str().unwrap().len(),
			"{\"content\":\"".len() + 1 + 3 + 1000
		);
	}

	#[tokio::test(start_paused = true)]
	async fn snapshot_free_progress_is_throttled_and_requires_new_data() {
		let options = crate::chat::ChatOptions::default()
			.with_capture_tool_calls(true)
			.with_emit_openai_tool_call_chunks(false);
		let mut streamer = test_streamer(&options);
		assert!(
			streamer
				.capture_tool_call(0, "call-real".into(), "read".into(), "{\"text\":\"".into())
				.unwrap()
				.is_none()
		);
		assert!(matches!(
			streamer.take_tool_progress(),
			Some(InterStreamEvent::ToolCallProgress)
		));
		for _ in 0..1000 {
			assert!(
				streamer
					.capture_tool_call(0, "".into(), "".into(), "x".into())
					.unwrap()
					.is_none()
			);
			assert!(
				streamer.take_tool_progress().is_none(),
				"a burst must not flood progress events"
			);
		}
		tokio::time::advance(TOOL_PROGRESS_INTERVAL).await;
		streamer.capture_tool_call(0, "".into(), "".into(), "x".into()).unwrap();
		assert!(matches!(
			streamer.take_tool_progress(),
			Some(InterStreamEvent::ToolCallProgress)
		));
		tokio::time::advance(TOOL_PROGRESS_INTERVAL).await;
		streamer
			.capture_tool_call(0, "call-real".into(), "read".into(), "".into())
			.unwrap();
		assert!(
			streamer.take_tool_progress().is_none(),
			"repeated identity is not progress"
		);
		streamer.capture_tool_call(0, "".into(), "".into(), "".into()).unwrap();
		assert!(
			streamer.take_tool_progress().is_none(),
			"empty fragments are not progress"
		);
		assert_eq!(
			streamer.captured_data.tool_calls.as_ref().unwrap()[0]
				.fn_arguments
				.as_str()
				.unwrap()
				.len(),
			"{\"text\":\"".len() + 1001
		);
	}

	#[test]
	fn identity_conflicts_fail_even_when_argument_capture_is_disabled() {
		for capture in [false, true] {
			let options = crate::chat::ChatOptions::default().with_capture_tool_calls(capture);
			for (id, name, field) in [("other", "", "id"), ("", "other", "function.name")] {
				let mut streamer = test_streamer(&options);
				streamer
					.capture_tool_call(0, "call-real".into(), "read".into(), "".into())
					.unwrap();
				let error = streamer
					.capture_tool_call(0, id.into(), name.into(), "".into())
					.unwrap_err();
				assert!(matches!(error, Error::StreamProtocol { info, .. } if info.contains(field)));
				assert!(streamer.done);
			}
		}
	}

	#[test]
	fn disabled_snapshots_append_into_the_owned_argument_buffer() {
		let mut arguments = String::with_capacity(4096);
		arguments.push_str("{\"text\":\"");
		let pointer = arguments.as_ptr();
		let mut calls = Vec::new();
		let mut slots = HashMap::new();
		let call = |arguments| ToolCall {
			call_id: "call-1".into(),
			fn_name: "read".into(),
			fn_arguments: Value::String(arguments),
			thought_signatures: None,
		};
		assert!(accumulate_tool_call(&mut calls, &mut slots, 0, call(arguments), false).is_none());
		for _ in 0..64 {
			assert!(accumulate_tool_call(&mut calls, &mut slots, 0, call("文".into()), false).is_none());
		}
		assert!(accumulate_tool_call(&mut calls, &mut slots, 0, call("\"}".into()), false).is_none());
		let arguments = calls[0].fn_arguments.as_str().unwrap();
		assert_eq!(arguments.as_ptr(), pointer, "append must reuse existing spare capacity");
		assert_eq!(
			serde_json::from_str::<Value>(arguments).unwrap(),
			serde_json::json!({"text":"文".repeat(64)})
		);
	}

	#[test]
	fn sparse_tool_indices_do_not_clone_calls_or_mix_argument_fragments() {
		let mut calls = Vec::new();
		let mut slots = HashMap::new();
		let mut chunk = |index, id: &str, name: &str, args: &str| {
			accumulate_tool_call(
				&mut calls,
				&mut slots,
				index,
				ToolCall {
					call_id: id.into(),
					fn_name: name.into(),
					fn_arguments: Value::String(args.into()),
					thought_signatures: None,
				},
				true,
			)
		};
		chunk(1, "screenshot", "Screenshot", "");
		chunk(1, "", "", "{\"region\":[1,2,3,4]}");
		chunk(900000, "click", "Click", "{\"loc\":[");
		chunk(0, "type", "Type", "{}");
		let snapshot = chunk(900000, "", "", "5,6]}").expect("enabled tool-call snapshot");
		assert_eq!(snapshot.fn_arguments, "{\"loc\":[5,6]}");
		assert_eq!(calls.len(), 3);
		assert_eq!(calls[0].call_id, "screenshot");
		assert_eq!(calls[0].fn_arguments, "{\"region\":[1,2,3,4]}");
		assert_eq!(calls[1].call_id, "click");
		assert_eq!(calls[1].fn_arguments, "{\"loc\":[5,6]}");
		assert_eq!(calls[2].call_id, "type");
	}

	#[test]
	fn test_take_stream_error_reads_openai_error_payload() {
		let mut message_data = serde_json::json!({
			"error": {
				"message": "Error in input stream",
				"type": "server_error",
			}
		});

		let err = take_stream_error(&mut message_data, &test_model()).expect("expected stream error");
		match err {
			Error::ChatResponse { body, .. } => {
				assert_eq!(body["message"], "Error in input stream");
				assert_eq!(body["type"], "server_error");
			}
			other => panic!("unexpected error variant: {other:?}"),
		}
	}

	#[test]
	fn test_take_stream_error_none_when_error_key_missing() {
		let mut message_data = serde_json::json!({
			"choices": [{"delta": {"content": "hi"}}]
		});
		assert!(take_stream_error(&mut message_data, &test_model()).is_none());
	}

	#[test]
	fn test_take_finish_reason_usage_reads_inline_openai_usage() {
		let mut message_data = serde_json::json!({
			"usage": {
				"prompt_tokens": 11,
				"completion_tokens": 3,
				"total_tokens": 14
			}
		});

		let usage =
			take_finish_reason_usage(&mut message_data, AdapterKind::OpenAI, true).unwrap().expect("usage should be captured");

		assert_eq!(usage.prompt_tokens, Some(11));
		assert_eq!(usage.completion_tokens, Some(3));
		assert_eq!(usage.total_tokens, Some(14));
		assert!(message_data.get("usage").is_some_and(Value::is_null));
	}

	#[test]
	fn test_take_finish_reason_usage_ignores_null_deepseek_usage() {
		let mut message_data = serde_json::json!({
			"usage": null
		});

		let usage = take_finish_reason_usage(&mut message_data, AdapterKind::DeepSeek, true).unwrap();

		assert!(usage.is_none());
		assert!(message_data.get("usage").is_some_and(Value::is_null));
	}

	#[test]
	fn test_capture_usage_tail_replaces_empty_deepseek_usage() {
		let mut captured_usage = Some(Usage::default());
		let mut message_data = serde_json::json!({
			"usage": {
				"prompt_tokens": 259,
				"completion_tokens": 16,
				"total_tokens": 275
			}
		});

		capture_usage_tail(&mut captured_usage, &mut message_data, AdapterKind::DeepSeek, true).unwrap();

		let usage = captured_usage.expect("tail usage should be captured");
		assert_eq!(usage.prompt_tokens, Some(259));
		assert_eq!(usage.completion_tokens, Some(16));
		assert_eq!(usage.total_tokens, Some(275));
	}

	#[test]
	fn test_capture_usage_tail_merges_cumulative_snapshots_and_cached_zero() {
		let mut captured = Some(
			serde_json::from_value::<Usage>(serde_json::json!({
				"prompt_tokens":4,"completion_tokens":3,"total_tokens":7,
			"prompt_tokens_details":{"cached_tokens":2,"audio_tokens":2},
				"completion_tokens_details":{"reasoning_tokens":1}
			}))
			.unwrap(),
		);
		let mut partial = serde_json::json!({"usage":{"completion_tokens":6}});
		capture_usage_tail(&mut captured, &mut partial, AdapterKind::OpenAI, true).unwrap();
		let usage = captured.as_ref().unwrap();
		assert_eq!(
			(usage.prompt_tokens, usage.completion_tokens, usage.total_tokens),
			(Some(4), Some(6), Some(7))
		);
		assert_eq!(usage.prompt_tokens_details.as_ref().unwrap().cached_tokens, Some(2));
		let mut missing = serde_json::json!({"usage":null});
		capture_usage_tail(&mut captured, &mut missing, AdapterKind::OpenAI, true).unwrap();
		let mut zero = serde_json::json!({"usage":{"prompt_tokens":0,"completion_tokens":0,"total_tokens":0,"prompt_tokens_details":{"cached_tokens":0}}});
		capture_usage_tail(&mut captured, &mut zero, AdapterKind::OpenAI, true).unwrap();
		let usage = captured.unwrap();
		assert_eq!(
			(usage.prompt_tokens, usage.completion_tokens, usage.total_tokens),
			(Some(0), Some(0), Some(0))
		);
		assert_eq!(usage.prompt_tokens_details.as_ref().unwrap().cached_tokens, Some(0));
		assert_eq!(usage.prompt_tokens_details.as_ref().unwrap().audio_tokens, Some(2));
		assert_eq!(
			usage.completion_tokens_details.as_ref().unwrap().reasoning_tokens,
			Some(1)
		);
	}

	#[test]
	fn test_invalid_usage_observation_is_not_normalized_or_merged() {
		let mut captured =
			Some(serde_json::from_value::<Usage>(serde_json::json!({"prompt_tokens":4,"completion_tokens":3})).unwrap());
		let original = serde_json::to_value(&captured).unwrap();
		for invalid in [
			serde_json::json!("PRIVATE_USAGE_CANARY"),
			serde_json::json!({"completion_tokens":"PRIVATE_USAGE_CANARY"}),
		] {
			let mut data = serde_json::json!({"usage":invalid});
			assert!(capture_usage_tail(&mut captured, &mut data, AdapterKind::OpenAI, true).is_err());
			assert_eq!(serde_json::to_value(&captured).unwrap(), original);
			let mut data = serde_json::json!({"usage":invalid});
			assert!(take_finish_reason_usage(&mut data, AdapterKind::OpenAI, true).is_err());
		}
		for missing in [
			serde_json::json!({}),
			serde_json::json!({"usage":null}),
			serde_json::json!({"usage":{}}),
		] {
			let mut data = missing;
			capture_usage_tail(&mut captured, &mut data, AdapterKind::OpenAI, true).unwrap();
			assert_eq!(serde_json::to_value(&captured).unwrap(), original);
		}
	}

	#[test]
	fn test_take_finish_reason_usage_respects_capture_flag() {
		let mut message_data = serde_json::json!({
			"usage": {
				"prompt_tokens": 11,
				"completion_tokens": 3,
				"total_tokens": 14
			}
		});

		let usage = take_finish_reason_usage(&mut message_data, AdapterKind::OpenAI, false).unwrap();

		assert!(usage.is_none());
		assert_eq!(message_data["usage"]["prompt_tokens"], 11);
	}
}
