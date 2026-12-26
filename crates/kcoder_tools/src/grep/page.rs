//! Bounded result retention; count summaries are produced only after a complete scan.
use super::*;

pub struct GrepPage<'a> {
    input: &'a GrepInput,
    mode: GrepOutputMode,
    base: &'a Path,
    cwd: &'a Path,
    rows: Vec<String>,
    files: std::collections::BTreeSet<(std::cmp::Reverse<std::time::SystemTime>, String)>,
    bytes: usize,
    records: usize,
    total_matches: u64,
    matching_files: u64,
    display_truncated: bool,
    snippet: std::cell::OnceCell<Option<regex::Regex>>,
}

impl<'a> GrepPage<'a> {
    pub fn new(input: &'a GrepInput, base: &'a Path, cwd: &'a Path) -> Self {
        Self {
            input,
            mode: input
                .output_mode
                .unwrap_or(GrepOutputMode::FilesWithMatches),
            base,
            cwd,
            rows: Vec::new(),
            files: Default::default(),
            bytes: 0,
            records: 0,
            total_matches: 0,
            matching_files: 0,
            display_truncated: false,
            snippet: Default::default(),
        }
    }

    fn limit(&self) -> usize {
        self.input
            .head_limit
            .unwrap_or(DEFAULT_HEAD_LIMIT)
            .clamp(1, 10000)
    }
    fn offset(&self) -> usize {
        self.input.offset.unwrap_or(0)
    }

    pub fn push_rg_record(&mut self, record: &[u8]) -> std::io::Result<()> {
        let decode = || String::from_utf8_lossy(record);
        match self.mode {
            GrepOutputMode::Content => {
                let (cwd, base) = (self.cwd, self.base);
                let snippet = if record.len() > 500 {
                    self.snippet
                        .get_or_init(|| {
                            regex::RegexBuilder::new(&self.input.pattern)
                                .case_insensitive(self.input.case_insensitive.unwrap_or(false))
                                .build()
                                .ok()
                        })
                        .as_ref()
                        .cloned()
                } else {
                    None
                };
                let numbers = self.input.line_numbers.unwrap_or(true);
                self.push_content_row(|| {
                    let line = decode();
                    let line = line.trim_end_matches(['\r', '\n']);
                    if let Some((path, rest)) = line.split_once('\0')
                        && rest.len() > 500
                    {
                        let prefix = if numbers {
                            rest.find([':', '-']).map_or(0, |n| n + 1)
                        } else {
                            0
                        };
                        let body = &rest[prefix..];
                        let at = snippet
                            .as_ref()
                            .and_then(|re| re.find(body))
                            .map(|m| m.start());
                        let piece = matching_excerpt(body, at);
                        return relativize_rg_line(
                            &format!("{path}\0{}{piece}", &rest[..prefix]),
                            cwd,
                            base,
                        );
                    }
                    relativize_rg_line(line, cwd, base)
                });
            }
            GrepOutputMode::Count => {
                let line = decode();
                let (path, count) = line
                    .trim_end_matches(['\r', '\n'])
                    .rsplit_once([':', '\0'])
                    .ok_or_else(|| std::io::Error::other("invalid ripgrep count record"))?;
                let count = count
                    .parse::<u64>()
                    .map_err(|_| std::io::Error::other("invalid ripgrep count record"))?;
                self.push_count(path, count)?;
            }
            GrepOutputMode::FilesWithMatches => {
                self.push_file(decode().trim_end_matches(['\r', '\n']))?;
            }
        }
        Ok(())
    }

    pub fn push_content(&mut self, row: String) {
        self.push_content_row(|| row);
    }

    fn push_content_row(&mut self, render: impl FnOnce() -> String) {
        if self.records >= self.offset() && self.records - self.offset() < self.limit() {
            let row = render();
            let cost = row.len().saturating_add(std::mem::size_of::<String>());
            if cost <= MAX_GREP_PAGE_BYTES.saturating_sub(self.bytes) {
                self.bytes += cost;
                self.rows.push(row);
            } else {
                self.display_truncated = true;
            }
        }
        self.records = self.records.saturating_add(1);
    }

    pub(super) fn push_count(&mut self, path: &str, count: u64) -> std::io::Result<()> {
        self.total_matches = self
            .total_matches
            .checked_add(count)
            .ok_or_else(|| std::io::Error::other("grep count overflow"))?;
        self.matching_files += 1;
        let (cwd, base) = (self.cwd, self.base);
        self.push_content_row(|| format!("{}:{count}", to_relative_path(path, cwd, base)));
        Ok(())
    }

    /// Count row for already-relative display text; no path is resolved.
    pub fn push_count_display(&mut self, display: &str, count: u64) -> std::io::Result<()> {
        self.total_matches = self
            .total_matches
            .checked_add(count)
            .ok_or_else(|| std::io::Error::other("grep count overflow"))?;
        self.matching_files += 1;
        self.push_content_row(|| format!("{display}:{count}"));
        Ok(())
    }

    pub(super) fn push_file(&mut self, path: &str) -> std::io::Result<()> {
        self.push_file_display(
            to_relative_path(path, self.cwd, self.base),
            file_modified_time(Path::new(path)),
        )
    }

    /// File row for already-relative display text and a modification time the caller
    /// already verified; no path is reopened.
    pub fn push_file_display(
        &mut self,
        display: String,
        modified: std::time::SystemTime,
    ) -> std::io::Result<()> {
        // Keep the newest offset + page entries without preallocating for a
        // caller-controlled offset. Include tree-node overhead in accounting.
        let key = (std::cmp::Reverse(modified), display);
        let cost = key.1.len().saturating_add(128);
        if self.files.insert(key) {
            self.bytes = self.bytes.saturating_add(cost);
        }
        if self.files.len() > self.offset().saturating_add(self.limit())
            && let Some(last) = self.files.pop_last()
        {
            self.bytes = self.bytes.saturating_sub(last.1.len().saturating_add(128));
        }
        if self.bytes > MAX_GREP_PAGE_BYTES {
            return Err(std::io::Error::other(
                "grep sorted page byte budget exceeded",
            ));
        }
        self.records = self.records.saturating_add(1);
        Ok(())
    }

    /// Whether any result row, file or count was recorded.
    pub fn is_empty(&self) -> bool {
        self.records == 0
    }

    pub fn finish(mut self) -> String {
        if self.mode == GrepOutputMode::FilesWithMatches {
            let offset = self.offset();
            let limit = self.limit();
            self.rows = self
                .files
                .into_iter()
                .skip(offset)
                .take(limit)
                .map(|(_, path)| path)
                .collect();
        }
        let mut text = if self.mode == GrepOutputMode::Count && self.total_matches > 0 {
            format!(
                "{}\n\nFound {} total {} across {} {}.",
                self.rows.join("\n"),
                self.total_matches,
                if self.total_matches == 1 {
                    "occurrence"
                } else {
                    "occurrences"
                },
                self.matching_files,
                if self.matching_files == 1 {
                    "file"
                } else {
                    "files"
                }
            )
        } else if self.rows.is_empty()
            && self.records > 0
            && self.input.offset.unwrap_or(0) >= self.records
        {
            format!(
                "End of results ({} entries). Retry with offset=0.",
                self.records
            )
        } else if self.rows.is_empty() {
            if self.mode == GrepOutputMode::FilesWithMatches {
                "No files found".to_string()
            } else {
                "No matches found".to_string()
            }
        } else if self.mode == GrepOutputMode::FilesWithMatches {
            format!("Found {} files\n{}", self.rows.len(), self.rows.join("\n"))
        } else {
            self.rows.join("\n")
        };
        let offset = self.input.offset.unwrap_or(0);
        let limit = self
            .input
            .head_limit
            .unwrap_or(DEFAULT_HEAD_LIMIT)
            .clamp(1, 10000);
        append_pagination_note(
            &mut text,
            (self.records.saturating_sub(offset) > limit).then_some(limit),
            offset,
        );
        if self.display_truncated {
            text.push_str(
                "\n[Displayed page reached the byte budget; remaining rows were omitted.]",
            );
        }
        text
    }
}

pub fn matching_excerpt(body: &str, at: Option<usize>) -> String {
    let index = body.floor_char_boundary(at.unwrap_or(0).min(body.len()));
    let start = body.ceil_char_boundary(index.saturating_sub(140));
    let end = body.floor_char_boundary((index + 300).min(body.len()));
    let label = if at.is_some() {
        format!("column {}", body[..index].chars().count() + 1)
    } else {
        "preview".into()
    };
    format!(
        "[{label}] {}{}{}",
        if start > 0 { "…" } else { "" },
        &body[start..end],
        if end < body.len() { "…" } else { "" }
    )
}
