//! `read` through a host-installed group workspace capability.
//!
//! The model path is parsed against the bound root before any normalization; there is
//! no sandbox pathname check, screenshot-name fallback, existence probe, conversational
//! cache stub, compaction anchor or read-state record. The snapshot, decoding, notebook
//! parsing, image inspection and rendering all run on the owned worker under the call's
//! single deadline and cancellation, which are polled again before a result is
//! published; the complete final text is then bounded. PDF extraction needs a confined
//! parser worker that does not exist yet, so a strict PDF read is refused before any
//! process could be launched.
use super::{
    FileReadFormat, FileReadInput, MAX_IMAGE_READ_BYTES, has_binary_extension, image_media_type,
    read_access, render,
};
use crate::group_chat::workspace_read::{
    MAX_WORKSPACE_READ_BYTES, ReadLimits, WorkspaceReadCapability, WorkspaceReadError,
    WorkspaceRelativePath,
};
use crate::group_chat::workspace_tools::{self as strict, OutputBound, Worker};
use crate::{ToolContext, ToolError, ToolOutput, parse_input};
use serde_json::Value;
use std::path::Path;
use std::time::Duration;

/// One deadline for the whole strict read, including final verification and rendering.
const STRICT_READ_DURATION: Duration = Duration::from_secs(30);

pub(super) const STRICT_PDF_UNSUPPORTED: &str = "PDF text extraction is not available in a group workspace: it requires a confined parser worker that is not enabled yet. No PDF parser was started and the bytes were not read as text. Use a text export of the document instead.";

#[derive(Clone, Copy)]
enum Kind {
    Text,
    Notebook,
    Image(&'static str),
}

/// Every result, including early refusals, is bounded as a whole.
pub(super) async fn read(
    capability: &WorkspaceReadCapability,
    raw: &Value,
    input: &FileReadInput,
    ctx: &ToolContext,
) -> Result<ToolOutput, ToolError> {
    let bound = OutputBound::of(ctx);
    run(capability, raw, input, ctx, bound)
        .await
        .map(|output| bound.output(output))
}

async fn run(
    capability: &WorkspaceReadCapability,
    raw: &Value,
    input: &FileReadInput,
    ctx: &ToolContext,
    bound: OutputBound,
) -> Result<ToolOutput, ToolError> {
    let path = strict::parse_model_path(capability, &input.file_path)?;
    let Some(name) = path.file_name() else {
        return Err(ToolError::InvalidInput(
            "read needs a file path; the group workspace root is a directory".into(),
        ));
    };
    let ext = Path::new(name)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .unwrap_or_default();
    render::validate_format(input, &ext)?;
    if ext == "pdf" {
        return Ok(bound.output(ToolOutput::error(STRICT_PDF_UNSUPPORTED)));
    }
    if has_binary_extension(&ext) {
        return Ok(bound.output(ToolOutput::error(format!(
            "This tool cannot read binary files. The file appears to be a binary .{ext} file. Please use an appropriate binary analysis tool."
        ))));
    }
    let kind = match image_media_type(&ext) {
        Some(media_type) => Kind::Image(media_type),
        None if ext == "ipynb" && input.format != FileReadFormat::Raw => Kind::Notebook,
        None => Kind::Text,
    };
    let raw = raw.clone();
    let output = strict::run_blocking(ctx, STRICT_READ_DURATION, move |worker| {
        // The request is re-parsed so the worker owns it; parsing already succeeded once.
        let input: FileReadInput = parse_input(&raw)?;
        let output = read_and_render(worker, &path, &input, kind, bound)?;
        // Nothing is published once the call was cancelled or its deadline passed.
        match worker.poll() {
            Ok(()) => Ok(bound.output(output)),
            Err(error) => strict::failure("read", error),
        }
    })
    .await??;
    Ok(output)
}

fn read_and_render(
    worker: &Worker,
    path: &WorkspaceRelativePath,
    input: &FileReadInput,
    kind: Kind,
    bound: OutputBound,
) -> Result<ToolOutput, ToolError> {
    let capability = &worker.capability;
    let max_bytes = match kind {
        Kind::Image(_) => MAX_IMAGE_READ_BYTES,
        Kind::Text | Kind::Notebook => MAX_WORKSPACE_READ_BYTES,
    };
    let limits = ReadLimits::new(max_bytes)
        .map_err(|error| ToolError::Execution(format!("read limit is out of range ({error})")))?;
    let display = strict::absolute_display(capability, path);
    let snapshot = match worker
        .control()
        .and_then(|mut control| capability.read_file(path, limits, &mut control))
    {
        Ok(snapshot) => snapshot,
        Err(WorkspaceReadError::TooLarge) => {
            return Ok(ToolOutput::error(match kind {
                Kind::Image(_) => format!(
                    "Image file is larger than {} MB: {display}",
                    MAX_IMAGE_READ_BYTES / 1024 / 1024
                ),
                Kind::Text | Kind::Notebook => format!(
                    "Cannot read '{display}': file exceeds the {MAX_WORKSPACE_READ_BYTES} byte group workspace read limit. Provide a smaller file."
                ),
            }));
        }
        Err(error) => return strict::failure("read", error),
    };
    let evidence = read_access::from_workspace_snapshot(capability, &snapshot);
    // Cancellation or the deadline between CPU-bound steps ends the call with its result.
    macro_rules! poll {
        () => {
            if let Err(error) = worker.poll() {
                return strict::failure("read", error);
            }
        };
    }
    poll!();
    let output = match kind {
        Kind::Image(media_type) => render::render_image(
            snapshot.into_bytes(),
            media_type,
            &display,
            &capability.root_path().join(path.to_path_buf()),
            Some(evidence.observed_sha256()),
        ),
        Kind::Notebook => {
            let raw = String::from_utf8(snapshot.into_bytes())
                .map_err(|e| ToolError::Execution(format!("invalid notebook UTF-8: {e}")))?;
            poll!();
            let notebook: Value = serde_json::from_str(&raw)
                .map_err(|e| ToolError::Execution(format!("invalid notebook JSON: {e}")))?;
            poll!();
            ToolOutput::text(render::render_notebook(&notebook, &display, raw.len()))
        }
        Kind::Text => {
            let byte_count = snapshot.bytes().len();
            let text = crate::text_file::decode_text_bytes_with_encoding(
                snapshot.into_bytes(),
                input.encoding,
            )
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::InvalidData {
                    ToolError::Execution(format!(
                        "This tool cannot read binary, unknown-encoding files as text; specify the known encoding explicitly: {display} ({e})"
                    ))
                } else {
                    ToolError::Execution(format!("failed to read {display}: {e}"))
                }
            })?;
            let facts = format!(
                "[file: {} bytes, {}, {}]",
                byte_count,
                text.encoding.label(),
                text.newline_facts.describe()
            );
            poll!();
            render::render_text(&text, input, &display, &facts, |text| bound.apply(text))?
        }
    };
    Ok(read_access::attach(output, Some(evidence)))
}
