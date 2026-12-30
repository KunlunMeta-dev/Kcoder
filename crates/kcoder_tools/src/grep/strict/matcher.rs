//! Byte-faithful matching and linear rendering for strict grep.
//!
//! Matching runs on the snapshot bytes with `regex::bytes`, so invalid UTF-8 is never
//! replaced before matching: U+FFFD matches only real `EF BF BD` bytes. Lines are shown
//! lossily, which only affects display.
//!
//! Count non-overlapping occurrences like ripgrep --count-matches. Without
//! multiline, or when the expression cannot match a line terminator, search
//! line by line. When multiline is requested and the expression can match `\n`
//! (decided from its HIR, parsed with the matcher's own flags), ripgrep searches the
//! whole buffer and counts the non-overlapping matches that start before the end
//! of the buffer. Content rows show every line a match touches.
//!
//! Every pass is linear in the file: lines are visited by a forward cursor,
//! before-context walks back only over lines not yet emitted, and each emitted line is
//! visited once. Cancellation and the call deadline are polled at bounded intervals.
use super::super::GrepOutputMode;
use crate::group_chat::workspace_read::WorkspaceReadError;
use kcoder_file_search::grep::GrepPage;
use regex_syntax::hir::{Class, Hir, HirKind};
use std::time::SystemTime;

/// Matches ordinary `--max-columns 500`.
const MAX_COLUMNS: usize = 500;
/// Lines or matches between two cooperative polls.
const POLL_INTERVAL: usize = 1024;

/// Compiled request: the matcher and how ripgrep would count with it.
pub(in super::super) struct Matcher {
    regex: regex::bytes::Regex,
    /// ripgrep's whole-buffer mode: multiline requested and `\n` matchable.
    whole_buffer: bool,
}

/// Flags shared by the matcher and its syntax analysis.
pub(in super::super) struct Syntax {
    pub(in super::super) case_insensitive: bool,
    pub(in super::super) multiline: bool,
    pub(in super::super) size_limit: usize,
    pub(in super::super) dfa_size_limit: usize,
    pub(in super::super) nest_limit: u32,
}

impl Matcher {
    pub(in super::super) fn new(pattern: &str, syntax: &Syntax) -> Result<Self, String> {
        let regex = regex::bytes::RegexBuilder::new(pattern)
            .case_insensitive(syntax.case_insensitive)
            .multi_line(syntax.multiline)
            .dot_matches_new_line(syntax.multiline)
            .size_limit(syntax.size_limit)
            .dfa_size_limit(syntax.dfa_size_limit)
            .nest_limit(syntax.nest_limit)
            .build()
            .map_err(|error| error.to_string())?;
        let whole_buffer = syntax.multiline && {
            // The same flags as the bytes matcher: Unicode on, UTF-8-only matching off.
            let hir = regex_syntax::ParserBuilder::new()
                .case_insensitive(syntax.case_insensitive)
                .multi_line(syntax.multiline)
                .dot_matches_new_line(syntax.multiline)
                .utf8(false)
                .nest_limit(syntax.nest_limit)
                .build()
                .parse(pattern)
                .map_err(|error| error.to_string())?;
            can_match_newline(&hir)
        };
        Ok(Self {
            regex,
            whole_buffer,
        })
    }
}

/// Whether any byte the expression can consume is `\n`. Assertions consume nothing.
fn can_match_newline(hir: &Hir) -> bool {
    match hir.kind() {
        HirKind::Empty | HirKind::Look(_) => false,
        HirKind::Literal(literal) => literal.0.contains(&b'\n'),
        HirKind::Class(Class::Unicode(class)) => class
            .ranges()
            .iter()
            .any(|range| range.start() <= '\n' && '\n' <= range.end()),
        HirKind::Class(Class::Bytes(class)) => class
            .ranges()
            .iter()
            .any(|range| range.start() <= b'\n' && b'\n' <= range.end()),
        HirKind::Repetition(repetition) => {
            repetition.max != Some(0) && can_match_newline(&repetition.sub)
        }
        HirKind::Capture(capture) => can_match_newline(&capture.sub),
        HirKind::Concat(parts) | HirKind::Alternation(parts) => parts.iter().any(can_match_newline),
    }
}

/// Why matching one file stopped early.
pub(in super::super) enum Stop {
    /// Cancellation or the call deadline.
    Poll(WorkspaceReadError),
    /// The retained result page reached its byte budget.
    Output,
}

#[derive(Clone, Copy)]
pub(in super::super) struct Render {
    pub(in super::super) mode: GrepOutputMode,
    pub(in super::super) line_numbers: bool,
    pub(in super::super) before: usize,
    pub(in super::super) after: usize,
    /// False when the request named one file; set by the search, not the caller.
    pub(in super::super) with_filename: bool,
}

/// One run of consecutive matched lines and the byte start of its first line.
#[derive(Clone, Copy)]
struct Span {
    first: usize,
    first_start: usize,
    last: usize,
}

fn line_end(bytes: &[u8], start: usize) -> usize {
    bytes[start..]
        .iter()
        .position(|byte| *byte == b'\n')
        .map_or(bytes.len(), |offset| start + offset)
}

/// Forward cursor tracking the line index and line start of a byte offset.
struct Cursor {
    pos: usize,
    line: usize,
    line_start: usize,
}

impl Cursor {
    fn advance(&mut self, bytes: &[u8], target: usize) {
        for (offset, byte) in bytes[self.pos..target].iter().enumerate() {
            if *byte == b'\n' {
                self.line += 1;
                self.line_start = self.pos + offset + 1;
            }
        }
        self.pos = target;
    }
}

/// Matched spans in order, merged when they touch the same lines, plus the ripgrep count.
fn spans(
    bytes: &[u8],
    matcher: &Matcher,
    mode: GrepOutputMode,
    poll: &dyn Fn() -> Result<(), WorkspaceReadError>,
    mut sink: impl FnMut(Span) -> Result<(), Stop>,
) -> Result<u64, Stop> {
    let mut count = 0u64;
    let mut pending: Option<Span> = None;
    if matcher.whole_buffer {
        let mut cursor = Cursor {
            pos: 0,
            line: 0,
            line_start: 0,
        };
        for (index, found) in matcher.regex.find_iter(bytes).enumerate() {
            if index.is_multiple_of(POLL_INTERVAL) {
                poll().map_err(Stop::Poll)?;
            }
            if found.start() >= bytes.len() {
                break;
            }
            count += 1;
            cursor.advance(bytes, found.start());
            let (first, first_start) = (cursor.line, cursor.line_start);
            let last_byte = found.end().max(found.start() + 1).min(bytes.len()) - 1;
            cursor.advance(bytes, last_byte);
            let span = Span {
                first,
                first_start,
                last: cursor.line,
            };
            match pending.as_mut() {
                Some(open) if span.first <= open.last => open.last = span.last,
                _ => {
                    if let Some(done) = pending.replace(span) {
                        sink(done)?;
                    }
                }
            }
            if mode == GrepOutputMode::FilesWithMatches {
                break;
            }
        }
    } else {
        let (mut start, mut line) = (0usize, 0usize);
        while start < bytes.len() {
            if line.is_multiple_of(POLL_INTERVAL) {
                poll().map_err(Stop::Poll)?;
            }
            let end = line_end(bytes, start);
            if mode == GrepOutputMode::Count {
                for (index, _) in matcher.regex.find_iter(&bytes[start..end]).enumerate() {
                    if index > 0 && index.is_multiple_of(POLL_INTERVAL) {
                        poll().map_err(Stop::Poll)?;
                    }
                    count += 1;
                }
            } else if matcher.regex.is_match(&bytes[start..end]) {
                count += 1;
                sink(Span {
                    first: line,
                    first_start: start,
                    last: line,
                })?;
                if mode == GrepOutputMode::FilesWithMatches {
                    return Ok(count);
                }
            }
            start = end + 1;
            line += 1;
        }
    }
    if let Some(done) = pending {
        sink(done)?;
    }
    Ok(count)
}

/// Match one snapshot and record its rows in `page`. Files containing NUL are binary
/// and skipped, like ripgrep's default.
#[allow(clippy::too_many_arguments)]
pub(in super::super) fn search_file(
    bytes: &[u8],
    display: &str,
    modified: SystemTime,
    matcher: &Matcher,
    render: &Render,
    page: &mut GrepPage<'_>,
    emitted_group: &mut bool,
    poll: &dyn Fn() -> Result<(), WorkspaceReadError>,
) -> Result<(), Stop> {
    if bytes.contains(&0) {
        return Ok(());
    }
    // The page fails only when its retained bytes would exceed the page budget.
    let output = |_: std::io::Error| Stop::Output;
    match render.mode {
        GrepOutputMode::FilesWithMatches => {
            if spans(bytes, matcher, render.mode, poll, |_| Ok(()))? > 0 {
                page.push_file_display(display.to_string(), modified)
                    .map_err(output)?;
            }
            Ok(())
        }
        GrepOutputMode::Count => {
            let count = spans(bytes, matcher, render.mode, poll, |_| Ok(()))?;
            if count > 0 {
                page.push_count_display(display, count).map_err(output)?;
            }
            Ok(())
        }
        GrepOutputMode::Content => {
            let mut rows = Rows {
                bytes,
                display,
                matcher,
                render,
                page,
                emitted_group,
                next_line: 0,
                next_pos: 0,
                after_until: None,
                previous: None,
                emitted: 0,
                poll,
            };
            spans(bytes, matcher, render.mode, poll, |span| rows.span(span))?;
            rows.finish()
        }
    }
}

/// Linear content renderer over increasing spans.
struct Rows<'a, 'p, 'q> {
    bytes: &'a [u8],
    display: &'a str,
    matcher: &'a Matcher,
    render: &'a Render,
    page: &'p mut GrepPage<'q>,
    emitted_group: &'p mut bool,
    /// First line not yet emitted or passed, and its byte start.
    next_line: usize,
    next_pos: usize,
    after_until: Option<usize>,
    previous: Option<usize>,
    emitted: usize,
    poll: &'a dyn Fn() -> Result<(), WorkspaceReadError>,
}

impl Rows<'_, '_, '_> {
    fn grouped(&self) -> bool {
        self.render.before > 0 || self.render.after > 0
    }

    fn emit(&mut self, line: usize, start: usize, is_match: bool) -> Result<usize, Stop> {
        if self.emitted.is_multiple_of(POLL_INTERVAL) {
            (self.poll)().map_err(Stop::Poll)?;
        }
        self.emitted += 1;
        let end = line_end(self.bytes, start);
        let gap = match self.previous {
            Some(previous) => line > previous + 1,
            None => *self.emitted_group,
        };
        if self.grouped() && gap {
            self.page.push_content("--".to_string());
        }
        let raw = &self.bytes[start..end];
        let raw = raw.strip_suffix(b"\r").unwrap_or(raw);
        let text = if raw.len() > MAX_COLUMNS {
            if is_match {
                let at = self.matcher.regex.find(raw).map(|m| m.start());
                kcoder_file_search::grep::matching_excerpt(&String::from_utf8_lossy(raw), at)
            } else {
                "[Omitted long context line]".to_string()
            }
        } else {
            String::from_utf8_lossy(raw).into_owned()
        };
        let separator = if is_match { ':' } else { '-' };
        // ripgrep omits the file name when it searches one explicitly named file.
        let prefix = if self.render.with_filename {
            format!("{}:", self.display)
        } else {
            String::new()
        };
        self.page.push_content(if self.render.line_numbers {
            format!("{prefix}{}{separator}{text}", line + 1)
        } else {
            format!("{prefix}{text}")
        });
        self.previous = Some(line);
        *self.emitted_group = true;
        self.next_line = line + 1;
        self.next_pos = (end + 1).min(self.bytes.len());
        Ok(end + 1)
    }

    /// After-context lines up to `limit` (exclusive).
    fn after_context(&mut self, limit: usize) -> Result<(), Stop> {
        while let Some(until) = self.after_until {
            if self.next_line > until
                || self.next_line >= limit
                || self.next_pos >= self.bytes.len()
            {
                break;
            }
            self.emit(self.next_line, self.next_pos, false)?;
        }
        Ok(())
    }

    fn span(&mut self, span: Span) -> Result<(), Stop> {
        self.after_context(span.first)?;
        // Before-context walks back only over lines that were not emitted yet.
        let wanted = span
            .first
            .saturating_sub(self.render.before)
            .max(self.next_line);
        let mut start = span.first_start;
        let mut line = span.first;
        while line > wanted {
            let previous_end = start - 1;
            start = self.bytes[..previous_end]
                .iter()
                .rposition(|byte| *byte == b'\n')
                .map_or(0, |index| index + 1);
            line -= 1;
        }
        while line < span.first {
            start = self.emit(line, start, false)?;
            line += 1;
        }
        while line <= span.last {
            start = self.emit(line, start, true)?;
            line += 1;
        }
        self.after_until = Some(span.last.saturating_add(self.render.after));
        Ok(())
    }

    fn finish(mut self) -> Result<(), Stop> {
        self.after_context(usize::MAX)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn matcher(pattern: &str, multiline: bool) -> Matcher {
        Matcher::new(
            pattern,
            &Syntax {
                case_insensitive: false,
                multiline,
                size_limit: 1 << 20,
                dfa_size_limit: 1 << 20,
                nest_limit: 64,
            },
        )
        .unwrap()
    }

    fn count(text: &[u8], pattern: &str, multiline: bool) -> u64 {
        spans(
            text,
            &matcher(pattern, multiline),
            GrepOutputMode::Count,
            &|| Ok(()),
            |_| Ok(()),
        )
        .unwrap_or(0)
    }

    /// The count contract includes every non-overlapping match on each line.
    #[test]
    fn counts_match_the_observed_ripgrep_matrix() {
        for (text, pattern, multiline, expected) in [
            ("xxx\n", "x", false, 3),
            ("xxx\n", "x", true, 3),
            ("cat cat cat\ncat\n", "cat", false, 4),
            ("x\nx\n", "^", true, 2),
            ("x\nx\n", "$", true, 2),
            ("a\nb\na\nb\n", "a\\nb", true, 2),
            ("", "^", true, 0),
            ("x\nx\n", "x.*x", true, 1),
            ("xxx\na\nb\n", "x|a\\nb", true, 4),
            ("xxxx\n", "x|a\\nb", true, 4),
            ("a\nb\na\nb\n", "a\\nb|b", true, 2),
            ("a\nb\na\nb\n", "a\\nb|a", true, 2),
            ("xx\nxx\n", "x\\nx|x", true, 3),
            ("x\nx\n", "x*", true, 2),
            ("x\nx\n", "^|x\\nx", true, 2),
        ] {
            assert_eq!(
                count(text.as_bytes(), pattern, multiline),
                expected,
                "{text:?} {pattern:?} multiline={multiline}"
            );
        }
    }

    #[test]
    fn newline_capability_comes_from_the_hir_not_the_text() {
        for (pattern, capable) in [
            ("x", false),
            ("[^a]", true),
            ("\\s", true),
            ("[a-z]", false),
            ("(?-s:.)", false),
            (".", true),
            ("\\x0A", true),
            ("[\\n]{0}x", false),
            ("\\\\n", false),
            ("(?i)N", false),
        ] {
            assert_eq!(matcher(pattern, true).whole_buffer, capable, "{pattern}");
        }
    }

    #[test]
    fn invalid_utf8_is_never_matched_as_a_replacement_character() {
        assert_eq!(count(b"\xff\n", "\u{FFFD}", false), 0);
        assert_eq!(count("\u{FFFD}\n".as_bytes(), "\u{FFFD}", false), 1);
        assert_eq!(count(b"a\xffb\n", "a.b", false), 0);
        assert_eq!(count(b"\xffab\n", "ab", false), 1);
    }
}
