use std::path::{Path, PathBuf};

#[cfg(test)]
mod cancel_tests;
mod commit;
pub use commit::CheckpointTarget;
pub(crate) use commit::FileTarget;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TextEncoding {
    Utf8 { bom: bool },
    Utf16Le { bom: bool },
    Utf16Be { bom: bool },
    Gbk,
    Gb18030,
}

/// Explicit source encoding for existing files, or output encoding for new files.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Deserialize, schemars::JsonSchema)]
pub enum TextEncodingHint {
    #[default]
    #[serde(rename = "auto")]
    Auto,
    #[serde(rename = "utf-8")]
    Utf8,
    #[serde(rename = "utf-16le")]
    Utf16Le,
    #[serde(rename = "utf-16be")]
    Utf16Be,
    #[serde(rename = "gbk")]
    Gbk,
    #[serde(rename = "gb18030")]
    Gb18030,
}

impl TextEncodingHint {
    pub(crate) fn cache_key(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Utf8 => "utf-8",
            Self::Utf16Le => "utf-16le",
            Self::Utf16Be => "utf-16be",
            Self::Gbk => "gbk",
            Self::Gb18030 => "gb18030",
        }
    }

    pub(crate) fn new_file_encoding(self) -> TextEncoding {
        match self {
            Self::Auto | Self::Utf8 => TextEncoding::Utf8 { bom: false },
            Self::Utf16Le => TextEncoding::Utf16Le { bom: true },
            Self::Utf16Be => TextEncoding::Utf16Be { bom: true },
            Self::Gbk => TextEncoding::Gbk,
            Self::Gb18030 => TextEncoding::Gb18030,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LineEndings {
    Lf,
    Crlf,
    Cr,
}

impl TextEncoding {
    /// Stable lowercase label used in read result metadata.
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Utf8 { bom: false } => "utf-8",
            Self::Utf8 { bom: true } => "utf-8 with BOM",
            Self::Utf16Le { bom: false } => "utf-16le",
            Self::Utf16Le { bom: true } => "utf-16le with BOM",
            Self::Utf16Be { bom: false } => "utf-16be",
            Self::Utf16Be { bom: true } => "utf-16be with BOM",
            Self::Gbk => "gbk",
            Self::Gb18030 => "gb18030",
        }
    }
}

/// Line-break facts of the decoded source, observed before CRLF normalization.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct NewlineFacts {
    pub lf: usize,
    pub crlf: usize,
    pub cr: usize,
    /// Terminator of the final line, or `None` when the text does not end with a newline.
    pub trailing: Option<LineEndings>,
}

impl NewlineFacts {
    fn styles(content: &str) -> impl Iterator<Item = LineEndings> + '_ {
        let mut chars = content.bytes().peekable();
        std::iter::from_fn(move || {
            loop {
                match chars.next()? {
                    b'\r' if chars.next_if_eq(&b'\n').is_some() => return Some(LineEndings::Crlf),
                    b'\r' => return Some(LineEndings::Cr),
                    b'\n' => return Some(LineEndings::Lf),
                    _ => {}
                }
            }
        })
    }

    fn scan(content: &str) -> Self {
        let bytes = content.as_bytes();
        let mut facts = Self::default();
        for ending in Self::styles(content) {
            match ending {
                LineEndings::Lf => facts.lf += 1,
                LineEndings::Crlf => facts.crlf += 1,
                LineEndings::Cr => facts.cr += 1,
            }
        }
        facts.trailing = if bytes.ends_with(b"\r\n") {
            Some(LineEndings::Crlf)
        } else if bytes.ends_with(b"\n") {
            Some(LineEndings::Lf)
        } else if bytes.ends_with(b"\r") {
            Some(LineEndings::Cr)
        } else {
            None
        };
        facts
    }

    /// Style used when rewriting the file; ties keep LF.
    fn dominant(self) -> LineEndings {
        if self.cr > self.lf.max(self.crlf) {
            LineEndings::Cr
        } else if self.crlf > self.lf {
            LineEndings::Crlf
        } else {
            LineEndings::Lf
        }
    }

    /// Compact description, e.g. `ends with LF, line endings LF`.
    pub(crate) fn describe(self) -> String {
        let ending = match self.trailing {
            Some(LineEndings::Lf) => "ends with LF",
            Some(LineEndings::Crlf) => "ends with CRLF",
            Some(LineEndings::Cr) => "ends with CR",
            None => "no trailing newline",
        };
        let style = match (self.lf, self.crlf, self.cr) {
            (0, 0, 0) => "none".to_string(),
            (_, 0, 0) => "LF".to_string(),
            (0, _, 0) => "CRLF".to_string(),
            (0, 0, _) => "CR".to_string(),
            (lf, crlf, 0) => format!("mixed ({lf} LF, {crlf} CRLF)"),
            (lf, crlf, cr) => format!("mixed ({lf} LF, {crlf} CRLF, {cr} CR)"),
        };
        format!("{ending}, line endings {style}")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TextFile {
    pub content: String,
    pub encoding: TextEncoding,
    pub line_endings: LineEndings,
    pub newline_facts: NewlineFacts,
    mixed: Option<Vec<LineEndings>>,
}

impl TextFile {
    fn from_decoded(content: String, encoding: TextEncoding) -> Self {
        let newline_facts = NewlineFacts::scan(&content);
        let mixed = ([newline_facts.lf, newline_facts.crlf, newline_facts.cr]
            .into_iter()
            .filter(|v| *v > 0)
            .count()
            > 1)
        .then(|| NewlineFacts::styles(&content).collect());
        let content = if newline_facts.crlf != 0 || newline_facts.cr != 0 {
            normalize_breaks(&content)
        } else {
            content
        };
        Self {
            content,
            encoding,
            line_endings: newline_facts.dominant(),
            newline_facts,
            mixed,
        }
    }

    /// Keep existing physical terminators on equal and replaced lines. Only
    /// inserted lines need a default. Uniform files never need a second diff.
    fn mixed_output(&self, updated: &str) -> Option<String> {
        let endings = self.mixed.as_ref()?;
        let updated = normalize_breaks(updated);
        let diff = similar::TextDiff::configure()
            .timeout(std::time::Duration::from_millis(200))
            .diff_lines(&self.content, &updated);
        let mut result = String::with_capacity(updated.len());
        let mut lines = updated.split_inclusive('\n');
        for op in diff.ops() {
            let mut old = op.old_range();
            for _ in op.new_range() {
                let line = lines.next()?;
                if let Some(body) = line.strip_suffix('\n') {
                    result.push_str(body);
                    let ending = old
                        .next()
                        .and_then(|idx| endings.get(idx))
                        .copied()
                        .unwrap_or(self.line_endings);
                    result.push_str(match ending {
                        LineEndings::Lf => "\n",
                        LineEndings::Crlf => "\r\n",
                        LineEndings::Cr => "\r",
                    });
                } else {
                    result.push_str(line);
                }
            }
        }
        Some(result)
    }

    pub(crate) fn line_count(&self) -> usize {
        self.newline_facts.lf
            + self.newline_facts.crlf
            + self.newline_facts.cr
            + usize::from(self.newline_facts.trailing.is_none() && !self.content.is_empty())
    }
}

pub(crate) fn resolve_path(path: &str, cwd: &Path) -> PathBuf {
    let expanded = expand_home(path);
    let p = PathBuf::from(expanded);
    if p.is_absolute() { p } else { cwd.join(p) }
}

pub(crate) fn decode_text_bytes_with_encoding(
    bytes: Vec<u8>,
    hint: TextEncodingHint,
) -> std::io::Result<TextFile> {
    if hint == TextEncodingHint::Auto {
        return decode_text_bytes(bytes);
    }
    let bom = if bytes.starts_with(&[0xff, 0xfe]) {
        Some(TextEncodingHint::Utf16Le)
    } else if bytes.starts_with(&[0xfe, 0xff]) {
        Some(TextEncodingHint::Utf16Be)
    } else if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        Some(TextEncodingHint::Utf8)
    } else {
        None
    };
    if bom.is_some_and(|encoding| encoding != hint) {
        return Err(invalid_data(
            "Explicit encoding conflicts with the file BOM",
        ));
    }
    let (content, encoding) = match hint {
        TextEncodingHint::Utf8 => (
            decode_utf8(bytes, bom.is_some())
                .map_err(|_| invalid_data("Invalid UTF-8; select the known source encoding"))?,
            TextEncoding::Utf8 { bom: bom.is_some() },
        ),
        TextEncodingHint::Utf16Le => (
            decode_utf16(if bom.is_some() { &bytes[2..] } else { &bytes }, false)?,
            TextEncoding::Utf16Le { bom: bom.is_some() },
        ),
        TextEncodingHint::Utf16Be => (
            decode_utf16(if bom.is_some() { &bytes[2..] } else { &bytes }, true)?,
            TextEncoding::Utf16Be { bom: bom.is_some() },
        ),
        TextEncodingHint::Gbk | TextEncodingHint::Gb18030 => {
            let codec = if hint == TextEncodingHint::Gbk {
                encoding_rs::GBK
            } else {
                encoding_rs::GB18030
            };
            let content = codec.decode_without_bom_handling_and_without_replacement(&bytes).ok_or_else(|| invalid_data("Invalid bytes for the selected encoding; no replacement decoding is allowed"))?;
            let (encoded, _, errors) = codec.encode(&content);
            if errors || encoded.as_ref() != bytes.as_slice() {
                return Err(invalid_data(
                    "Selected encoding cannot round-trip these bytes exactly; refusing lossy decoding",
                ));
            }
            (
                content.into_owned(),
                if hint == TextEncodingHint::Gbk {
                    TextEncoding::Gbk
                } else {
                    TextEncoding::Gb18030
                },
            )
        }
        TextEncodingHint::Auto => unreachable!(),
    };
    Ok(TextFile::from_decoded(content, encoding))
}

fn expand_home(path: &str) -> String {
    let Some(rest) = path.strip_prefix('~') else {
        return path.to_string();
    };
    if !rest.is_empty() && !rest.starts_with('/') && !rest.starts_with('\\') {
        return path.to_string();
    }
    let Some(home) = home_dir() else {
        return path.to_string();
    };
    if rest.is_empty() {
        return home.to_string_lossy().into_owned();
    }
    home.join(rest.trim_start_matches(['/', '\\']))
        .to_string_lossy()
        .into_owned()
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .or_else(|| std::env::var_os("USERPROFILE").filter(|value| !value.is_empty()))
        .map(PathBuf::from)
}

fn decode_text_bytes(bytes: Vec<u8>) -> std::io::Result<TextFile> {
    let (content, encoding) = if bytes.starts_with(&[0xff, 0xfe]) {
        (
            decode_utf16(&bytes[2..], false)?,
            TextEncoding::Utf16Le { bom: true },
        )
    } else if bytes.starts_with(&[0xfe, 0xff]) {
        (
            decode_utf16(&bytes[2..], true)?,
            TextEncoding::Utf16Be { bom: true },
        )
    } else if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        (
            decode_utf8(bytes, true)
                .map_err(|e| invalid_data(format!("invalid UTF-8 text: {e}; select encoding=gbk, gb18030, utf-16le or utf-16be explicitly when appropriate")))?,
            TextEncoding::Utf8 { bom: true },
        )
    } else if looks_like_utf16le(&bytes) {
        // BOM-less UTF-16LE (some Windows tools emit it): NUL is a valid
        // UTF-8 codepoint, so without this probe the bytes decode into
        // "H\0e\0l\0l\0o\0" garbage that later writes bake back into the file.
        (
            decode_utf16(&bytes, false)?,
            TextEncoding::Utf16Le { bom: false },
        )
    } else {
        (
            decode_utf8(bytes, false)
                .map_err(|e| invalid_data(format!("invalid UTF-8 text: {e}; select encoding=gbk, gb18030, utf-16le or utf-16be explicitly when appropriate")))?,
            TextEncoding::Utf8 { bom: false },
        )
    };
    Ok(TextFile::from_decoded(content, encoding))
}

fn decode_utf8(mut bytes: Vec<u8>, bom: bool) -> Result<String, std::string::FromUtf8Error> {
    if bom {
        bytes.drain(..3);
    }
    String::from_utf8(bytes)
}

fn looks_like_utf16le(bytes: &[u8]) -> bool {
    if bytes.len() < 4 || !bytes.len().is_multiple_of(2) {
        return false;
    }
    let sample = &bytes[..bytes.len().min(512)];
    let pairs = sample.len() / 2;
    let nul_odd = sample
        .iter()
        .skip(1)
        .step_by(2)
        .filter(|b| **b == 0)
        .count();
    let nul_even = sample.iter().step_by(2).filter(|b| **b == 0).count();
    // UTF-16LE ASCII-ish text: high bytes (odd index) are mostly NUL while
    // low bytes (even index) are almost never NUL. Binary data with NULs in
    // both positions and plain UTF-8 (no NULs) both fail this probe.
    if nul_odd * 2 > pairs && nul_even * 10 < pairs {
        return true;
    }

    // Non-ASCII BOM-less UTF-16 is ambiguous with legacy multibyte encodings.
    // Never guess: explicit encoding is required for such inputs.
    false
}

#[cfg(test)]
mod decode_tests {
    use super::*;

    #[test]
    fn decodes_bomless_utf16le() {
        let bytes: Vec<u8> = "Hello world"
            .encode_utf16()
            .flat_map(|unit| unit.to_le_bytes())
            .collect();
        let file = decode_text_bytes(bytes).unwrap();
        assert_eq!(file.content, "Hello world");
        assert!(matches!(
            file.encoding,
            TextEncoding::Utf16Le { bom: false }
        ));
    }

    #[test]
    fn decodes_bomless_utf16le_without_ascii_nul_pattern() {
        let bytes: Vec<u8> = "KCoder"
            .encode_utf16()
            .flat_map(|unit| unit.to_le_bytes())
            .collect();

        let file = decode_text_bytes(bytes).unwrap();

        assert_eq!(file.content, "KCoder");
        assert!(matches!(
            file.encoding,
            TextEncoding::Utf16Le { bom: false }
        ));
    }

    #[test]
    fn plain_utf8_is_not_misdetected_as_utf16le() {
        let file = decode_text_bytes(b"plain ascii text".to_vec()).unwrap();
        assert_eq!(file.content, "plain ascii text");
        assert!(matches!(file.encoding, TextEncoding::Utf8 { bom: false }));
    }

    #[test]
    fn utf8_reuses_owned_input_and_reports_the_normalized_line_count() {
        for input in ["", "\n", "a\né", "a\r\n\n", "last\r", "\r\r\n"] {
            let bytes = input.as_bytes().to_vec();
            let allocation = bytes.as_ptr();
            let file = decode_text_bytes(bytes).unwrap();
            assert_eq!(
                file.content,
                input.replace("\r\n", "\n").replace('\r', "\n")
            );
            assert_eq!(file.line_count(), file.content.lines().count());
            if !input.contains('\r') {
                assert_eq!(file.content.as_ptr(), allocation);
            }
        }
    }
}

fn decode_utf16(bytes: &[u8], big_endian: bool) -> std::io::Result<String> {
    let name = if big_endian { "UTF-16BE" } else { "UTF-16LE" };
    if !bytes.len().is_multiple_of(2) {
        return Err(invalid_data(format!(
            "invalid {name} text: odd byte length"
        )));
    }
    let decode = if big_endian {
        u16::from_be_bytes
    } else {
        u16::from_le_bytes
    };
    let units = bytes
        .chunks_exact(2)
        .map(|chunk| decode([chunk[0], chunk[1]]));
    std::char::decode_utf16(units)
        .map(|result| result.map_err(|e| invalid_data(format!("invalid {name} text: {e}"))))
        .collect()
}

fn encode_text(
    content: &str,
    encoding: TextEncoding,
    line_endings: LineEndings,
) -> std::io::Result<Vec<u8>> {
    let content = match line_endings {
        LineEndings::Lf => content.to_string(),
        LineEndings::Crlf => normalize_breaks(content).replace('\n', "\r\n"),
        LineEndings::Cr => normalize_breaks(content).replace('\n', "\r"),
    };

    let bytes = match encoding {
        TextEncoding::Gbk | TextEncoding::Gb18030 => {
            let codec = if encoding == TextEncoding::Gbk {
                encoding_rs::GBK
            } else {
                encoding_rs::GB18030
            };
            let (bytes, _, errors) = codec.encode(&content);
            if errors {
                return Err(invalid_data(
                    "Text cannot be represented in the selected encoding; file was not modified",
                ));
            }
            bytes.into_owned()
        }
        TextEncoding::Utf8 { bom } => {
            let mut bytes = Vec::with_capacity(content.len() + if bom { 3 } else { 0 });
            if bom {
                bytes.extend_from_slice(&[0xef, 0xbb, 0xbf]);
            }
            bytes.extend_from_slice(content.as_bytes());
            bytes
        }
        TextEncoding::Utf16Le { bom } | TextEncoding::Utf16Be { bom } => {
            let encode = if matches!(encoding, TextEncoding::Utf16Be { .. }) {
                u16::to_be_bytes
            } else {
                u16::to_le_bytes
            };
            let mut bytes = Vec::with_capacity(content.len() * 2 + if bom { 2 } else { 0 });
            if bom {
                bytes.extend_from_slice(&encode(0xfeff));
            }
            for unit in content.encode_utf16() {
                bytes.extend_from_slice(&encode(unit));
            }
            bytes
        }
    };
    Ok(bytes)
}

fn normalize_breaks(content: &str) -> String {
    let mut normalized = content.replace("\r\n", "\n");
    if normalized.contains('\r') {
        normalized = normalized.replace('\r', "\n");
    }
    normalized
}

fn invalid_data(message: impl Into<String>) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, message.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf16le_round_trip_preserves_bom_and_crlf() {
        let encoded = encode_text(
            "alpha\nbeta\n",
            TextEncoding::Utf16Le { bom: true },
            LineEndings::Crlf,
        )
        .unwrap();
        assert!(encoded.starts_with(&[0xff, 0xfe]));

        let decoded = decode_text_bytes(encoded).unwrap();
        assert_eq!(decoded.content, "alpha\nbeta\n");
        assert_eq!(decoded.encoding, TextEncoding::Utf16Le { bom: true });
        assert_eq!(decoded.line_endings, LineEndings::Crlf);
    }

    #[test]
    fn expands_current_user_home_prefix_only() {
        let cwd = std::env::temp_dir();
        let expected = home_dir()
            .map(|home| home.join("file.txt"))
            .unwrap_or_else(|| cwd.join("~/file.txt"));
        assert_eq!(resolve_path("~/file.txt", &cwd), expected);
        assert_eq!(
            resolve_path("~other/file.txt", &cwd),
            cwd.join("~other/file.txt")
        );
    }
}

#[cfg(test)]
mod legacy_encoding_tests {
    use super::*;

    #[tokio::test]
    async fn edit_keeps_original_terminators_and_utf16be_bytes() {
        use crate::{Tool, ToolContext};
        let dir = tempfile::tempdir().unwrap();
        for (index, (input, expected, encoding)) in [
            (
                "甲\n乙\r\n丙\r\n",
                "甲\n修改\r\n丙\r\n",
                TextEncoding::Utf8 { bom: false },
            ),
            (
                "甲\r乙\r丙\r",
                "甲\r修改\r丙\r",
                TextEncoding::Utf16Be { bom: true },
            ),
            (
                "甲\r\n乙\r丙\n",
                "甲\r\n修改\r丙\n",
                TextEncoding::Utf16Le { bom: true },
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let path = dir.path().join(format!("{index}.txt"));
            let ctx = ToolContext::new(kcoder_state::AppState::new(dir.path()));
            let bytes = encode_text(input, encoding, LineEndings::Lf).unwrap();
            tokio::fs::write(&path, bytes).await.unwrap();
            let result = crate::file::FileReadTool
                .call(
                    serde_json::json!({"file_path":path, "offset":2, "limit":1}),
                    &ctx,
                )
                .await
                .unwrap();
            assert!(result.content.iter().any(
                |b| matches!(b, kcoder_types::ContentBlock::Text {text} if text.contains("2\t乙"))
            ));
            let edit = crate::edit::FileEditTool
                .call(
                    serde_json::json!({"file_path":path, "old_string":"乙","new_string":"修改"}),
                    &ctx,
                )
                .await
                .unwrap();
            assert!(!edit.is_error, "{edit:?}");
            assert_eq!(
                tokio::fs::read(&path).await.unwrap(),
                encode_text(expected, encoding, LineEndings::Lf).unwrap()
            );
        }
    }

    #[test]
    fn big_endian_decoder_rejects_bad_input_and_contradictory_boms() {
        assert!(decode_text_bytes(vec![0xfe, 0xff, 0]).is_err());
        assert!(decode_text_bytes(vec![0xfe, 0xff, 0xd8, 0]).is_err());
        assert!(
            decode_text_bytes_with_encoding(vec![0xfe, 0xff, 0, 65], TextEncodingHint::Utf16Le)
                .is_err()
        );
        let bytes = vec![0, 65, 0x4e, 0x2d];
        let text =
            decode_text_bytes_with_encoding(bytes.clone(), TextEncodingHint::Utf16Be).unwrap();
        assert_eq!(text.content, "A中");
        assert_eq!(
            encode_text(&text.content, text.encoding, text.line_endings).unwrap(),
            bytes
        );
    }

    #[test]
    fn unchanged_mixed_lines_retain_breaks_across_insertions_and_deletions() {
        let file =
            TextFile::from_decoded("a\nb\r\nc\r\nd\r".into(), TextEncoding::Utf8 { bom: false });
        assert_eq!(
            file.mixed_output("a\nb\nadded\nc\nd\n").unwrap(),
            "a\nb\r\nadded\r\nc\r\nd\r"
        );
        assert_eq!(file.mixed_output("a\nc\nd\n").unwrap(), "a\nc\r\nd\r");
    }
    #[test]
    fn ambiguous_gbk_is_never_inferred_as_utf16() {
        let bytes = vec![0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4];
        assert!(decode_text_bytes(bytes.clone()).is_err());
        let file = decode_text_bytes_with_encoding(bytes.clone(), TextEncodingHint::Gbk).unwrap();
        assert_eq!(file.content, "中文测试");
        assert_eq!(
            encode_text(&file.content, file.encoding, file.line_endings).unwrap(),
            bytes
        );
        assert!(decode_text_bytes_with_encoding(bytes, TextEncodingHint::Utf8).is_err());
    }
    #[test]
    fn explicit_unicode_and_gb18030_round_trip() {
        for (text, encoding, hint) in [
            ("中文\n第二行\n", TextEncoding::Gbk, TextEncodingHint::Gbk),
            (
                "中文😀\n第二行\n",
                TextEncoding::Gb18030,
                TextEncodingHint::Gb18030,
            ),
            (
                "中文\n",
                TextEncoding::Utf16Le { bom: false },
                TextEncodingHint::Utf16Le,
            ),
        ] {
            let bytes = encode_text(text, encoding, LineEndings::Crlf).unwrap();
            let decoded = decode_text_bytes_with_encoding(bytes.clone(), hint).unwrap();
            assert_eq!(decoded.content, text);
            assert_eq!(decoded.encoding, encoding);
            assert_eq!(decoded.line_endings, LineEndings::Crlf);
            assert_eq!(
                encode_text(&decoded.content, decoded.encoding, decoded.line_endings).unwrap(),
                bytes
            );
        }
        assert!(
            decode_text_bytes_with_encoding(vec![0xff, 0xfe, 65, 0], TextEncodingHint::Gbk)
                .is_err()
        );
        assert!(decode_text_bytes_with_encoding(vec![0x81], TextEncodingHint::Gbk).is_err());
    }
    #[tokio::test]
    async fn unrepresentable_write_preserves_original_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("legacy.txt");
        let original = encode_text("中文\n", TextEncoding::Gbk, LineEndings::Crlf).unwrap();
        tokio::fs::write(&path, &original).await.unwrap();
        let ctx = crate::ToolContext::new(kcoder_state::AppState::new(dir.path()));
        assert!(
            FileTarget::capture(&ctx, &path)
                .unwrap()
                .write(
                    &ctx,
                    "不能编码😀",
                    TextEncoding::Gbk,
                    LineEndings::Crlf,
                    None
                )
                .await
                .is_err()
        );
        assert_eq!(tokio::fs::read(&path).await.unwrap(), original);
    }
    #[tokio::test]
    async fn cached_reads_are_bound_to_the_selected_encoding() {
        use crate::{Tool, ToolContext};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cached.txt");
        tokio::fs::write(&path, [0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4])
            .await
            .unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(dir.path()));
        let input = serde_json::json!({"file_path":path,"encoding":"gbk"});
        assert!(
            !crate::file::FileReadTool
                .call(input.clone(), &ctx)
                .await
                .unwrap()
                .is_error
        );
        let repeated = crate::file::FileReadTool.call(input, &ctx).await.unwrap();
        assert!(repeated.content.iter().any(|b| matches!(b, kcoder_types::ContentBlock::Text {text} if text.contains("File unchanged"))));
        assert!(
            crate::file::FileReadTool
                .call(serde_json::json!({"file_path":path}), &ctx)
                .await
                .is_err()
        );
        let alternate = crate::file::FileReadTool
            .call(
                serde_json::json!({"file_path":path,"encoding":"utf-16le"}),
                &ctx,
            )
            .await
            .unwrap();
        assert!(!alternate.content.iter().any(|b| matches!(b, kcoder_types::ContentBlock::Text {text} if text.contains("File unchanged"))));
    }

    #[tokio::test]
    async fn read_edit_write_tools_preserve_legacy_encoding() {
        use crate::{Tool, ToolContext};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("legacy.txt");
        let ctx = ToolContext::new(kcoder_state::AppState::new(dir.path()));
        let original = encode_text("中文\n测试\n", TextEncoding::Gbk, LineEndings::Crlf).unwrap();
        tokio::fs::write(&path, &original).await.unwrap();
        assert!(
            crate::file::FileReadTool
                .call(serde_json::json!({"file_path":path}), &ctx)
                .await
                .is_err()
        );
        let result = crate::file::FileReadTool
            .call(serde_json::json!({"file_path":path,"encoding":"gbk"}), &ctx)
            .await
            .unwrap();
        assert!(!result.is_error);
        let result=crate::edit::FileEditTool.call(serde_json::json!({"file_path":path,"encoding":"gbk","old_string":"测试","new_string":"替换"}),&ctx).await.unwrap();
        assert!(!result.is_error);
        assert_eq!(
            tokio::fs::read(&path).await.unwrap(),
            encode_text("中文\n替换\n", TextEncoding::Gbk, LineEndings::Crlf).unwrap()
        );
        let before = tokio::fs::read(&path).await.unwrap();
        assert!(crate::edit::FileEditTool.call(serde_json::json!({"file_path":path,"encoding":"gbk","old_string":"替换","new_string":"😀"}),&ctx).await.is_err());
        assert_eq!(tokio::fs::read(&path).await.unwrap(), before);
        let result = crate::write::FileWriteTool
            .call(
                serde_json::json!({"file_path":path,"encoding":"gbk","content":"重写\n"}),
                &ctx,
            )
            .await
            .unwrap();
        assert!(!result.is_error);
        assert_eq!(
            tokio::fs::read(&path).await.unwrap(),
            encode_text("重写\n", TextEncoding::Gbk, LineEndings::Crlf).unwrap()
        );
        let newpath = dir.path().join("new.txt");
        let result = crate::write::FileWriteTool
            .call(
                serde_json::json!({"file_path":newpath,"encoding":"gb18030","content":"中文😀"}),
                &ctx,
            )
            .await
            .unwrap();
        assert!(!result.is_error);
        assert_eq!(
            FileTarget::capture(&ctx, &newpath)
                .unwrap()
                .read(TextEncodingHint::Gb18030)
                .await
                .unwrap()
                .content,
            "中文😀"
        );
    }
}
