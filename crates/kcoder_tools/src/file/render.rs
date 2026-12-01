//! Pure selector validation and byte/text rendering shared by ordinary and group
//! workspace reads. Nothing here touches the filesystem.
use super::{DEFAULT_MAX_LINES_TO_READ, FileReadFormat, FileReadInput, image_media_type};
use crate::{ToolError, ToolOutput};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64_STANDARD};
use kcoder_types::{ContentBlock, ImageSource};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::path::Path;

/// Format, encoding and selector rules that depend only on the file extension.
pub(super) fn validate_format(input: &FileReadInput, ext: &str) -> Result<(), ToolError> {
    if input.format == FileReadFormat::Raw && (ext == "pdf" || image_media_type(ext).is_some()) {
        return Err(ToolError::InvalidInput(
            "raw format is for decoded text files, not PDF or image extraction".into(),
        ));
    }
    if input.encoding != crate::text_file::TextEncodingHint::Auto
        && (ext == "pdf"
            || image_media_type(ext).is_some()
            || (ext == "ipynb" && input.encoding != crate::text_file::TextEncodingHint::Utf8))
    {
        return Err(ToolError::InvalidInput("encoding applies to text files; PDF/images use their own formats and notebooks require UTF-8".into()));
    }
    if ext == "pdf" {
        if input.offset.is_some() || input.limit.is_some() {
            return Err(ToolError::InvalidInput(
                "Use pages for PDF text extraction, not line offset/limit".into(),
            ));
        }
    } else if input.pages.is_some() {
        return Err(ToolError::InvalidInput(
            "pages applies only to PDF files".into(),
        ));
    }
    Ok(())
}

/// Render decoded text as raw data or a numbered line range. `truncate` bounds the
/// displayed text; raw output that would be truncated fails instead.
pub(super) fn render_text(
    content: &str,
    input: &FileReadInput,
    display: &str,
    file_facts: &str,
    truncate: impl Fn(&str) -> String,
) -> Result<ToolOutput, ToolError> {
    if input.format == FileReadFormat::Raw {
        if truncate(content) != content {
            return Err(ToolError::Execution("raw text exceeds the tool output budget; provide a smaller data file instead of parsing truncated content".into()));
        }
        return Ok(ToolOutput::text(content));
    }
    let lines: Vec<&str> = content.lines().collect();
    let offset = input.offset.unwrap_or(1).saturating_sub(1);
    let limit = input
        .limit
        .unwrap_or(DEFAULT_MAX_LINES_TO_READ)
        .min(lines.len().saturating_sub(offset));

    let selected: Vec<&str> = lines.iter().skip(offset).take(limit).copied().collect();
    let result = format_numbered_lines(&selected, offset + 1);

    // Cap the produced text. Even though the caller may pass `limit`, a
    // single very long line can blow past the byte budget and freeze the
    // TUI on the next render. Truncating here keeps the output bounded
    // regardless of how the model invokes the tool.
    let result = truncate(&result);

    Ok(if content.is_empty() {
        ToolOutput::text(format!(
            "<system-reminder>Warning: {display} exists but the contents are empty.</system-reminder>"
        ))
    } else if selected.is_empty() && offset >= lines.len() {
        ToolOutput::text(format!(
            "<system-reminder>Warning: {display} is shorter than the provided offset ({}). The file has {} lines.</system-reminder>",
            offset + 1,
            lines.len()
        ))
    } else if selected.len() < lines.len() || input.offset.is_some() || input.limit.is_some() {
        ToolOutput::text(format!(
            "Showing lines {}-{} of {} from {display}:\n{file_facts}\n\n{result}",
            offset + 1,
            offset + selected.len(),
            lines.len(),
        ))
    } else {
        ToolOutput::text(format!("Contents of {display}:\n{file_facts}\n\n{result}"))
    })
}

/// Render image bytes for native model vision after the shared format, byte,
/// dimension and pixel checks. `artifact` names the read source in metadata.
pub(super) fn render_image(
    bytes: Vec<u8>,
    media_type: &str,
    display: &str,
    artifact: &Path,
) -> ToolOutput {
    if bytes.is_empty() {
        return ToolOutput::error(format!("Image file is empty: {display}"));
    }
    let info = match crate::image_input::inspect(&bytes, media_type) {
        Ok(info) => info,
        Err(error) => return ToolOutput::error(error),
    };
    let notice = info.small_warning().unwrap_or_else(|| format!("Image dimensions: {}x{}. Use native model vision; do not run OCR unless the user explicitly asks for OCR.", info.width, info.height));
    let sha256 = format!("{:x}", Sha256::digest(&bytes));
    ToolOutput {
        content: vec![
            ContentBlock::Text {
                text: format!(
                    "Read image {display} ({} bytes, {media_type}). {notice}",
                    bytes.len(),
                ),
            },
            ContentBlock::Image {
                source: ImageSource::base64(media_type, BASE64_STANDARD.encode(bytes)),
            },
        ],
        is_error: false,
        execution_metadata: vec![crate::ToolExecutionMetadata::Artifact {
            path: artifact.to_path_buf(),
            sha256,
        }],
        user_context: Vec::new(),
    }
}

pub(super) fn render_notebook(notebook: &Value, display: &str, file_bytes: usize) -> String {
    let mut out = format!("Notebook: {display}\n[file: {file_bytes} bytes]\n");
    let Some(cells) = notebook.get("cells").and_then(|cells| cells.as_array()) else {
        out.push_str("No cells found.");
        return out;
    };

    for (index, cell) in cells.iter().enumerate() {
        let cell_type = cell
            .get("cell_type")
            .and_then(|value| value.as_str())
            .unwrap_or("unknown");
        out.push_str(&format!("\nCell {} [{}]\n", index + 1, cell_type));
        let source = notebook_string(cell.get("source"));
        if source.trim().is_empty() {
            out.push_str("<empty>\n");
        } else {
            out.push_str(source.trim_end());
            out.push('\n');
        }

        if let Some(outputs) = cell.get("outputs").and_then(|outputs| outputs.as_array()) {
            let mut rendered_outputs = Vec::new();
            for output in outputs {
                if let Some(text) = output.get("text") {
                    rendered_outputs.push(notebook_string(Some(text)));
                } else if let Some(data) = output.get("data")
                    && let Some(text) = data.get("text/plain")
                {
                    rendered_outputs.push(notebook_string(Some(text)));
                }
            }
            if !rendered_outputs.is_empty() {
                out.push_str("Outputs:\n");
                out.push_str(rendered_outputs.join("\n").trim_end());
                out.push('\n');
            }
        }
    }

    out
}

fn notebook_string(value: Option<&Value>) -> Cow<'_, str> {
    match value {
        Some(Value::String(text)) => Cow::Borrowed(text),
        Some(Value::Array(parts)) => Cow::Owned(
            parts
                .iter()
                .filter_map(|part| part.as_str())
                .collect::<Vec<_>>()
                .join(""),
        ),
        Some(other) => Cow::Owned(other.to_string()),
        None => Cow::Borrowed(""),
    }
}

fn format_numbered_lines(lines: &[&str], start_line: usize) -> String {
    lines
        .iter()
        .enumerate()
        .map(|(index, line)| format!("{:>6}\t{}", start_line + index, line))
        .collect::<Vec<_>>()
        .join("\n")
}
