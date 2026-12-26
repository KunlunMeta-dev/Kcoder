//! Reconcile a retried plaintext response against bytes already published.
//! Keep the full response for accounting and history. Only UI deltas are sliced.
use kcoder_api::ApiErrorKind;
use kcoder_types::{ContentBlock, ContentDelta, StreamEvent};

#[derive(Default)]
pub(super) struct TextRecovery {
    published: String,
    matched: usize,
    started: bool,
    thinking: bool,
    thinking_closed: bool,
    hide_reasoning: bool,
    closed: bool,
    blocked: bool,
}

impl TextRecovery {
    pub fn active(&self) -> bool {
        !self.published.is_empty()
    }

    pub fn hide_reasoning(&self) -> bool {
        self.hide_reasoning || self.active()
    }

    pub fn begin_attempt(&mut self) {
        self.thinking = false;
        self.thinking_closed = false;
        self.matched = 0;
        self.started = false;
        self.closed = false;
        self.blocked = false;
    }

    // Only called for a transient error with retry budget remaining. Move
    // the existing block instead of copying the growing text on each delta.
    pub fn checkpoint(&mut self, blocks: &mut [ContentBlock]) -> bool {
        if self.blocked {
            return false;
        }
        if self.thinking {
            // Never copy a partial thought or signature to a new request.
            self.hide_reasoning = true;
        }
        if let Some(ContentBlock::Text { text }) = blocks.last_mut()
            && self.started
            && text.len() > self.published.len()
            && !text.trim().is_empty()
        {
            self.published = std::mem::take(text);
        }
        self.active() || self.thinking
    }

    pub fn observe(&mut self, event: &StreamEvent) -> Result<usize, ApiErrorKind> {
        if self.blocked {
            // OpenAI may report the terminal stop reason before closing its
            // final text block. Accept that single closure, never more content.
            if self.active()
                && self.started
                && !self.closed
                && matches!(event, StreamEvent::ContentBlockStop { index } if *index == usize::from(self.thinking))
            {
                self.closed = true;
                return Ok(0);
            }
            if self.active()
                && !matches!(
                    event,
                    StreamEvent::Ping
                        | StreamEvent::Error { .. }
                        | StreamEvent::MessageDelta { .. }
                        | StreamEvent::MessageStop
                )
            {
                return Err(mismatch());
            }
            return Ok(0);
        }
        let text = match event {
            StreamEvent::Ping | StreamEvent::Error { .. } => return Ok(0),
            StreamEvent::MessageStart { message }
                if !self.started
                    && message.content.is_empty()
                    && message.stop_reason.is_none()
                    && message.stop_sequence.is_none() =>
            {
                return Ok(0);
            }
            StreamEvent::ContentBlockStart {
                index: 0,
                content_block: ContentBlock::Thinking { .. },
            } if !self.started && !self.thinking => {
                self.thinking = true;
                return Ok(0);
            }
            StreamEvent::ContentBlockDelta {
                index: 0,
                delta: ContentDelta::ThinkingDelta { .. } | ContentDelta::SignatureDelta { .. },
            } if self.thinking && !self.thinking_closed => return Ok(0),
            StreamEvent::ContentBlockStop { index: 0 }
                if self.thinking && !self.thinking_closed =>
            {
                self.thinking_closed = true;
                return Ok(0);
            }
            StreamEvent::ContentBlockStart {
                index,
                content_block: ContentBlock::Text { text },
            } if !self.started
                && (!self.thinking || self.thinking_closed)
                && *index == usize::from(self.thinking) =>
            {
                self.started = true;
                text
            }
            StreamEvent::ContentBlockDelta {
                index,
                delta: ContentDelta::TextDelta { text },
            } if self.started && !self.closed && *index == usize::from(self.thinking) => text,
            StreamEvent::ContentBlockStop { index }
                if self.started && !self.closed && *index == usize::from(self.thinking) =>
            {
                self.closed = true;
                return Ok(0);
            }
            StreamEvent::MessageDelta { delta }
                if delta.stop_reason.is_none() && delta.stop_sequence.is_none() =>
            {
                return Ok(0);
            }
            StreamEvent::MessageDelta { .. } | StreamEvent::MessageStop => {
                self.blocked = true;
                return if self.matched == self.published.len() {
                    Ok(0)
                } else {
                    Err(mismatch())
                };
            }
            _ => {
                self.blocked = true;
                return if self.active() {
                    Err(mismatch())
                } else {
                    Ok(0)
                };
            }
        };
        let remaining = &self.published.as_bytes()[self.matched..];
        let skip = remaining.len().min(text.len());
        if remaining[..skip] != text.as_bytes()[..skip] {
            return Err(mismatch());
        }
        // Both strings are valid UTF-8 and the shorter prefix matched exactly.
        self.matched += skip;
        Ok(skip)
    }
}

fn mismatch() -> ApiErrorKind {
    ApiErrorKind::Api {
        error_type: "stream_resume_mismatch".into(),
        message: "The retried stream did not match the published text.".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn responses_retry_accepts_exact_text_closure_after_terminal_reason_only_once() {
        let mut recovery = TextRecovery::default();
        let start = StreamEvent::ContentBlockStart {
            index: 0,
            content_block: ContentBlock::Text {
                text: String::new(),
            },
        };
        recovery.observe(&start).unwrap();
        assert!(recovery.checkpoint(&mut [ContentBlock::Text {
            text: "hello".into()
        }]));
        recovery.begin_attempt();
        recovery.observe(&start).unwrap();
        let delta = StreamEvent::ContentBlockDelta {
            index: 0,
            delta: ContentDelta::TextDelta {
                text: "hello world".into(),
            },
        };
        assert_eq!(recovery.observe(&delta).unwrap(), 5);
        recovery
            .observe(&StreamEvent::MessageDelta {
                delta: kcoder_types::MessageDeltaFields {
                    stop_reason: Some("end_turn".into()),
                    stop_sequence: None,
                    usage: None,
                },
            })
            .unwrap();
        let close = StreamEvent::ContentBlockStop { index: 0 };
        assert!(
            recovery
                .observe(&StreamEvent::ContentBlockStop { index: 1 })
                .is_err()
        );
        assert!(recovery.observe(&delta).is_err());
        assert_eq!(recovery.observe(&close).unwrap(), 0);
        assert!(recovery.observe(&close).is_err());
        assert!(recovery.observe(&StreamEvent::MessageStop).is_ok());
    }
}
