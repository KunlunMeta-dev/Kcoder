//! Build a bounded summary request from common, confirmed room messages only.
use crate::{QueryEngine, context::ContextManager, recover_read_lock};
use kcoder_state::group_chat::{GroupAccepted, GroupProjection};
use kcoder_types::{
    Message,
    group_chat::{AcceptedSummary, GroupCallPurpose},
};
use serde_json::json;

use super::context::{GroupContextError, discussion_data};

const RECENT_MESSAGES: usize = 10;
pub(super) const OUTPUT_TOKENS: u32 = 2048;
pub(super) const OUTPUT_BYTES: usize = 16 * 1024;
const INPUT_BYTES: usize = 256 * 1024;
const SYSTEM_HEADROOM: usize = 512;

pub(super) struct SummaryInput {
    pub(super) messages: Vec<Message>,
    pub(super) from: u64,
    pub(super) through: u64,
}

pub(super) fn window(engine: &QueryEngine) -> Option<usize> {
    recover_read_lock(&engine.settings, "settings")
        .context_window_tokens
        .filter(|window| *window > 0)
}

pub(super) fn latest(
    input: &GroupProjection,
    charter_revision: u32,
) -> Option<GroupAccepted<'_, AcceptedSummary>> {
    input
        .summaries()
        .filter(|summary| {
            input.call(summary.call_id).is_some_and(|call| {
                matches!(call.start.purpose, GroupCallPurpose::Summary {})
                    && call.start.snapshot.charter_revision == charter_revision
                    && summary.content.covers_through_sequence
                        <= call.start.snapshot.input_event_watermark
                    && input
                        .messages_after(summary.content.covers_through_sequence)
                        .take_while(|row| {
                            row.sequence() <= call.start.snapshot.input_event_watermark
                        })
                        .take(RECENT_MESSAGES)
                        .count()
                        == RECENT_MESSAGES
            })
        })
        .max_by_key(|summary| summary.sequence)
}

pub(super) fn data(summary: &AcceptedSummary) -> serde_json::Value {
    json!({"kind": "shared_summary", "content": summary.markdown})
}

pub(super) fn prepare(
    input: &GroupProjection,
    charter_revision: u32,
    window: usize,
) -> Result<Option<SummaryInput>, GroupContextError> {
    if !input.proves_absence() {
        return Err(GroupContextError::Incomplete);
    }
    let room = input.room().ok_or(GroupContextError::Incomplete)?;
    let previous = latest(input, charter_revision);
    let previous_end = previous
        .as_ref()
        .map_or(0, |s| s.content.covers_through_sequence);
    let older = input
        .messages_after(previous_end)
        .count()
        .saturating_sub(RECENT_MESSAGES);
    if older == 0 {
        return Ok(None);
    }
    let max_tokens = window.saturating_sub(OUTPUT_TOKENS as usize + SYSTEM_HEADROOM);
    let mut messages = Vec::new();
    let mut bytes = 0;
    let mut tokens = 0;
    let mut push = |text: String| {
        let size = text.len();
        let message = Message::user_text(text);
        let estimate = ContextManager::estimate_tokens(std::slice::from_ref(&message));
        if size > INPUT_BYTES - bytes || estimate > max_tokens - tokens {
            return false;
        }
        bytes += size;
        tokens += estimate;
        messages.push(message);
        true
    };
    if let Some(previous) = previous.as_ref()
        && !push(data(previous.content).to_string())
    {
        return Ok(None);
    }
    let mut from = previous.as_ref().map(|s| s.content.covers_from_sequence);
    let mut through = None;
    for row in input.messages_after(previous_end).take(older) {
        if !push(discussion_data(room, row)?.to_string()) {
            break;
        }
        from.get_or_insert(row.sequence());
        through = Some(row.sequence());
    }
    Ok(from.zip(through).map(|(from, through)| SummaryInput {
        messages,
        from,
        through,
    }))
}
