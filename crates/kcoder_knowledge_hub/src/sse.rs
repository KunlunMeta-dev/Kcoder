//! Incremental `text/event-stream` parsing with size limits.
//!
//! Follows the WHATWG event-stream rules that matter for a knowledge server: `\n`, `\r\n` and
//! `\r` line endings, multi-line `data`, comment lines, and dispatch on a blank line only. An
//! event still incomplete when the stream ends is discarded, never delivered half-read.
use crate::error::{SourceResult, source_error};
use kcoder_types::knowledge_hub::KnowledgeHubErrorCode as Code;
use std::collections::VecDeque;

/// Largest single event (field names and values) the parser accepts.
pub(crate) const MAX_EVENT_BYTES: usize = 1024 * 1024;
/// Largest total stream a relay reads before giving up.
pub(crate) const MAX_STREAM_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SseItem {
    /// A `:` comment line, e.g. the server's `: keep-alive`.
    Comment,
    Event {
        id: Option<String>,
        event: Option<String>,
        data: String,
    },
}

#[derive(Default)]
pub(crate) struct SseParser {
    line: Vec<u8>,
    /// The previous byte was `\r`; a following `\n` belongs to the same line ending.
    after_cr: bool,
    id: Option<String>,
    event: Option<String>,
    data: Option<String>,
    data_lines: usize,
    event_bytes: usize,
    total_bytes: usize,
}

pub(crate) fn too_large() -> crate::SourceError {
    source_error(
        Code::IncompatibleResponse,
        "the knowledge server stream exceeded the size limit",
    )
    .with_reason("responseTooLarge")
}

fn malformed() -> crate::SourceError {
    source_error(
        Code::IncompatibleResponse,
        "the knowledge server sent a malformed event stream",
    )
    .with_reason("malformedStream")
}

impl SseParser {
    pub fn feed(&mut self, bytes: &[u8], out: &mut VecDeque<SseItem>) -> SourceResult<()> {
        self.total_bytes = self.total_bytes.saturating_add(bytes.len());
        if self.total_bytes > MAX_STREAM_BYTES {
            return Err(too_large());
        }
        for &byte in bytes {
            match byte {
                b'\n' if self.after_cr => self.after_cr = false,
                b'\n' | b'\r' => {
                    self.after_cr = byte == b'\r';
                    self.end_line(out)?;
                }
                _ => {
                    self.after_cr = false;
                    self.line.push(byte);
                    self.event_bytes += 1;
                    if self.event_bytes > MAX_EVENT_BYTES {
                        return Err(too_large());
                    }
                }
            }
        }
        Ok(())
    }

    fn end_line(&mut self, out: &mut VecDeque<SseItem>) -> SourceResult<()> {
        let line = std::mem::take(&mut self.line);
        if line.is_empty() {
            self.dispatch(out);
            return Ok(());
        }
        let line = String::from_utf8(line).map_err(|_| malformed())?;
        if line.starts_with(':') {
            out.push_back(SseItem::Comment);
            return Ok(());
        }
        let (field, value) = match line.split_once(':') {
            Some((field, value)) => (field, value.strip_prefix(' ').unwrap_or(value)),
            None => (line.as_str(), ""),
        };
        match field {
            "data" => {
                let data = self.data.get_or_insert_with(String::new);
                // A further `data` line continues the payload on a new line.
                if self.data_lines > 0 {
                    data.push('\n');
                }
                data.push_str(value);
                self.data_lines += 1;
            }
            "event" => self.event = Some(value.to_owned()),
            "id" if !value.contains('\0') => self.id = Some(value.to_owned()),
            // `retry` and unknown fields are ignored.
            _ => {}
        }
        Ok(())
    }

    fn dispatch(&mut self, out: &mut VecDeque<SseItem>) {
        let event = self.event.take();
        let data = self.data.take();
        let id = self.id.take();
        self.event_bytes = 0;
        self.data_lines = 0;
        if let Some(data) = data {
            out.push_back(SseItem::Event { id, event, data });
        }
    }
}

/// Read SSE items from an HTTP response body. Chunks are read lazily, so dropping the reader
/// closes the connection to the server.
pub(crate) struct SseReader {
    response: reqwest::Response,
    parser: SseParser,
    pending: VecDeque<SseItem>,
    ended: bool,
}

impl SseReader {
    pub fn new(response: reqwest::Response) -> Self {
        Self {
            response,
            parser: SseParser::default(),
            pending: VecDeque::new(),
            ended: false,
        }
    }

    /// The next item, or `None` when the server closed the stream.
    pub async fn next(&mut self) -> SourceResult<Option<SseItem>> {
        loop {
            if let Some(item) = self.pending.pop_front() {
                return Ok(Some(item));
            }
            if self.ended {
                return Ok(None);
            }
            match self.response.chunk().await {
                Ok(Some(bytes)) => self.parser.feed(&bytes, &mut self.pending)?,
                Ok(None) => self.ended = true,
                Err(_) => {
                    return Err(source_error(
                        Code::Unreachable,
                        "the connection to the knowledge server was lost",
                    )
                    .with_reason("streamLost"));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(chunks: &[&[u8]]) -> SourceResult<Vec<SseItem>> {
        let mut parser = SseParser::default();
        let mut out = VecDeque::new();
        for chunk in chunks {
            parser.feed(chunk, &mut out)?;
        }
        Ok(out.into_iter().collect())
    }

    fn event(id: &str, name: &str, data: &str) -> SseItem {
        SseItem::Event {
            id: Some(id.into()),
            event: Some(name.into()),
            data: data.into(),
        }
    }

    #[test]
    fn events_split_across_chunks_and_line_endings() {
        let items = parse(&[
            b"id: 1\nevent: answer\nda",
            b"ta: {\"seq\":1}\n\n: keep-alive\r\n\r\nid: 2\r\nevent: answer\r\ndata: {\"seq\":2}\r",
            b"\n\r\nid: 3\revent: done\rdata: {}\r\r",
        ])
        .unwrap();
        assert_eq!(
            items,
            vec![
                event("1", "answer", "{\"seq\":1}"),
                SseItem::Comment,
                event("2", "answer", "{\"seq\":2}"),
                event("3", "done", "{}"),
            ]
        );
    }

    #[test]
    fn multi_line_data_is_joined_and_incomplete_events_are_held() {
        let items = parse(&[b"data: a\ndata:b\ndata\n\nevent: x\ndata: partial"]).unwrap();
        assert_eq!(
            items,
            vec![SseItem::Event {
                id: None,
                event: None,
                data: "a\nb\n".into()
            }]
        );
        // An event line without data is not dispatched.
        assert!(parse(&[b"event: x\n\n"]).unwrap().is_empty());
    }

    #[test]
    fn oversized_events_and_invalid_utf8_fail() {
        let big = vec![b'a'; MAX_EVENT_BYTES + 1];
        let error = parse(&[b"data: ", &big]).unwrap_err();
        assert!(error.has_reason("responseTooLarge"));
        let error = parse(&[b"data: \xff\xfe\n\n"]).unwrap_err();
        assert!(error.has_reason("malformedStream"));
    }
}
