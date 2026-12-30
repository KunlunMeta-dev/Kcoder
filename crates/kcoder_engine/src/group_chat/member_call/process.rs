//! Capture provider-visible blocks and the tools this worker actually handles.
//! Signed/encrypted reasoning and internal submission payloads are not rendered.

use std::{collections::BTreeMap, sync::Arc};

use kcoder_state::group_chat::{GroupCallProcessWriter, GroupSessionLease};
use kcoder_tools::{ToolOutput, session_read::redact_secrets};
use kcoder_types::{
    ContentBlock,
    group_chat::{CallStarted, GroupCallProcessEntry as Entry},
};
use serde_json::Value;
use sha2::{Digest, Sha256};

const BLOCK_BUFFER: usize = 256 * 1024;
const TEXT_SEGMENT: usize = 8 * 1024;
const TOOL_FIELD: usize = 16 * 1024;

struct Text {
    thinking: bool,
    content: String,
    published: bool,
}

pub(super) struct Capture {
    writer: Option<GroupCallProcessWriter>,
    pending: BTreeMap<u32, Text>,
    pending_bytes: usize,
    request: u32,
    full: bool,
    truncated: bool,
}

impl Capture {
    pub async fn open(lease: Option<&Arc<GroupSessionLease>>, start: &CallStarted) -> Option<Self> {
        if !start.purpose.has_visible_process() {
            return None;
        }
        let lease = Arc::clone(lease?);
        let id = start.call_id.clone();
        let writer =
            tokio::task::spawn_blocking(move || GroupCallProcessWriter::create(&lease, &id))
                .await
                .ok()?
                .ok()?;
        Some(Self {
            writer: Some(writer),
            pending: BTreeMap::new(),
            pending_bytes: 0,
            request: 0,
            full: false,
            truncated: false,
        })
    }

    fn append(&mut self, entry: Entry) {
        if self.full {
            return;
        }
        let Some(writer) = &mut self.writer else {
            return;
        };
        match writer.append(&entry) {
            Ok(true) => {}
            Ok(false) => {
                self.full = true;
                self.truncated = true;
            }
            // A failed write can leave an incomplete row. Never append after it.
            Err(_) => self.writer = None,
        }
    }

    pub fn request(&mut self) {
        self.flush_pending();
        self.request = self.request.saturating_add(1);
        self.append(Entry::ModelRequest {
            number: self.request,
        });
    }

    pub fn block_start(&mut self, index: usize, block: &ContentBlock) {
        let (thinking, text) = match block {
            ContentBlock::Text { text } => (false, text),
            ContentBlock::Thinking { thinking, .. } => (true, thinking),
            _ => return,
        };
        let Ok(index) = u32::try_from(index) else {
            return;
        };
        if self.full || self.writer.is_none() {
            return;
        }
        self.pending.insert(
            index,
            Text {
                thinking,
                content: String::new(),
                published: false,
            },
        );
        self.text(index as usize, thinking, text);
    }

    pub fn text(&mut self, index: usize, thinking: bool, addition: &str) {
        if self.full || self.writer.is_none() {
            return;
        }
        let Ok(index) = u32::try_from(index) else {
            return;
        };
        let Some(block) = self
            .pending
            .get_mut(&index)
            .filter(|block| block.thinking == thinking)
        else {
            return;
        };
        let end =
            addition.floor_char_boundary((BLOCK_BUFFER - self.pending_bytes).min(addition.len()));
        self.truncated |= end < addition.len();
        self.pending_bytes += end;
        block.content.push_str(&addition[..end]);
    }

    pub fn flush_live(&mut self) {
        // Keep incomplete lines together so a credential split across deltas is redacted
        // as one value. Multiline key material is held until the provider closes the block.
        if self.full || self.writer.is_none() {
            return;
        }
        let ready: Vec<_> = self
            .pending
            .iter_mut()
            .filter_map(|(&index, block)| {
                if block.content.contains("-----BEGIN") {
                    return None;
                }
                let end = block.content.rfind('\n')? + 1;
                let suffix = block.content.split_off(end);
                let content = std::mem::replace(&mut block.content, suffix);
                self.pending_bytes -= content.len();
                block.published = true;
                Some((index, block.thinking, content))
            })
            .collect();
        for (index, thinking, content) in ready {
            self.publish_text(index, thinking, &content);
        }
    }

    pub fn block_end(&mut self, index: usize) {
        let Ok(index) = u32::try_from(index) else {
            return;
        };
        if let Some(block) = self.pending.remove(&index) {
            self.pending_bytes -= block.content.len();
            self.finish_text(index, block, false);
        }
    }

    fn flush_pending(&mut self) {
        self.pending_bytes = 0;
        for (index, block) in std::mem::take(&mut self.pending) {
            self.finish_text(index, block, true);
        }
    }

    fn finish_text(&mut self, index: u32, block: Text, interrupted: bool) {
        if block.published || !block.content.is_empty() {
            self.publish_text(index, block.thinking, &block.content);
            self.append(Entry::TextFinished {
                request: self.request,
                block: index,
                interrupted,
            });
        }
    }

    fn publish_text(&mut self, block: u32, thinking: bool, content: &str) {
        if self.full || self.writer.is_none() {
            return;
        }
        let (text, _) = redact_secrets(content);
        let mut tail = text.as_str();
        while !tail.is_empty() && !self.full && self.writer.is_some() {
            let end = tail.floor_char_boundary(TEXT_SEGMENT.min(tail.len()));
            self.append(Entry::Text {
                request: self.request,
                block,
                thinking,
                text: tail[..end].to_owned(),
            });
            tail = &tail[end..];
        }
    }

    pub fn tool_started(&mut self, id: &str, name: &str, input: Option<&Value>) {
        let input = input
            .and_then(visible_arguments)
            .map(|input| self.clean_field(&input));
        self.append(Entry::ToolStarted {
            tool_use_id: tool_key(id),
            name: redact_secrets(name).0,
            input,
        });
    }

    pub fn tool_finished(&mut self, id: &str, result: &ToolOutput, show_output: bool) {
        let tool_use_id = tool_key(id);
        if show_output && !self.full && self.writer.is_some() {
            let text = result
                .content
                .iter()
                .filter_map(|block| match block {
                    ContentBlock::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n");
            let (text, _) = redact_secrets(&text);
            let mut tail = text.as_str();
            while !tail.is_empty() && !self.full && self.writer.is_some() {
                let end = tail.floor_char_boundary(TEXT_SEGMENT.min(tail.len()));
                self.append(Entry::ToolOutput {
                    tool_use_id: tool_use_id.clone(),
                    text: tail[..end].to_owned(),
                });
                tail = &tail[end..];
            }
        }
        self.append(Entry::ToolFinished {
            tool_use_id,
            is_error: result.is_error,
        });
    }

    fn clean_field(&mut self, text: &str) -> String {
        let (mut text, _) = redact_secrets(text);
        if text.len() > TOOL_FIELD {
            text.truncate(text.floor_char_boundary(TOOL_FIELD));
            self.truncated = true;
        }
        text
    }

    pub async fn finish(mut self) {
        self.flush_pending();
        if let Some(mut writer) = self.writer.take() {
            let truncated = self.truncated;
            let _ = tokio::task::spawn_blocking(move || {
                writer.append(&Entry::CaptureFinished { truncated })?;
                writer.sync()
            })
            .await;
        }
    }
}

fn tool_key(id: &str) -> String {
    format!("{:x}", Sha256::digest(id.as_bytes()))
}

/// Only ordinary research arguments are visible. Submission and arbitrary provider
/// arguments use the room's accepted result and the existing short progress captions.
fn visible_arguments(input: &Value) -> Option<String> {
    let allowed = [
        "path",
        "file_path",
        "filePath",
        "pattern",
        "query",
        "url",
        "firstLine",
        "lineLimit",
        "offset",
        "limit",
        "start_line",
        "end_line",
        "startLine",
        "endLine",
    ];
    let selected = input
        .as_object()?
        .iter()
        .filter_map(|(key, value)| {
            if !allowed.contains(&key.as_str()) {
                return None;
            }
            let value = match value {
                Value::String(value) => Value::String(redact_secrets(value).0),
                Value::Number(_) | Value::Bool(_) => value.clone(),
                _ => return None,
            };
            Some((key.clone(), value))
        })
        .collect::<serde_json::Map<_, _>>();
    (!selected.is_empty()).then(|| serde_json::to_string(&selected).unwrap_or_default())
}
