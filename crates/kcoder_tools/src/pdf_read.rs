//! Bounded PDF text extraction plus page rendering for pages without a text
//! layer. No shell, source-path forwarding or OCR engine: rendered pages are
//! returned as images for the model's native vision.
use crate::{ToolContext, ToolError, ToolOutput};
use std::{path::Path, process::Stdio, sync::Arc, time::Duration};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

#[path = "pdf_read/render.rs"]
mod render;

const MAX_PDF_BYTES: u64 = 32 * 1024 * 1024;
const MAX_TEXT_BYTES: usize = 512 * 1024;
const MAX_PAGES: u32 = 20;

fn page_range(value: Option<&str>) -> Result<(u32, u32), ToolError> {
    let value = value.unwrap_or("1-10").trim();
    let (first, last) = value.split_once('-').unwrap_or((value, value));
    let parse = |s: &str| {
        s.trim().parse::<u32>().map_err(|_| {
            ToolError::InvalidInput("PDF pages must be a positive page or range such as 1-5".into())
        })
    };
    let (first, last) = (parse(first)?, parse(last)?);
    if first == 0 || last < first || last > i32::MAX as u32 || last - first >= MAX_PAGES {
        return Err(ToolError::InvalidInput(
            "PDF page range must be positive, ordered, and contain at most 20 pages".into(),
        ));
    }
    Ok((first, last))
}

async fn bounded_read(reader: impl AsyncRead + Unpin, limit: usize) -> Result<Vec<u8>, ToolError> {
    let mut bytes = Vec::new();
    reader
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| ToolError::Execution("Failed to read PDF extraction stream".into()))?;
    if bytes.len() > limit {
        return Err(ToolError::Execution(
            "PDF extraction output limit exceeded; request fewer pages".into(),
        ));
    }
    Ok(bytes)
}

pub(crate) async fn read_pdf(
    path: &Path,
    pages: Option<&str>,
    ctx: &ToolContext,
) -> Result<ToolOutput, ToolError> {
    let range = page_range(pages)?;
    if ctx.is_aborted() {
        return Err(ToolError::Aborted);
    }
    let source = async {
        let resolved = tokio::fs::canonicalize(path)
            .await
            .map_err(|_| ToolError::Execution("Cannot resolve PDF file".into()))?;
        if let Some(sandbox) = &ctx.sandbox {
            sandbox
                .check_path(&resolved, false)
                .map_err(ToolError::Execution)?;
        }
        crate::file::read_access::read_actual(&resolved, MAX_PDF_BYTES)
            .await
            .map_err(|_| ToolError::Execution("Cannot read bounded PDF file".into()))
    };
    let (bytes, access) = tokio::select! {
        _ = ctx.cancelled() => return Err(ToolError::Aborted),
        result = tokio::time::timeout(Duration::from_secs(20), source) => match result {
            Ok(Ok(bytes)) => bytes,
            Ok(Err(error)) => return Ok(ToolOutput::error(error.to_string())),
            Err(_) => return Err(ToolError::Execution("PDF source read timed out".into())),
        },
    };
    if !bytes.starts_with(b"%PDF-") {
        return Ok(ToolOutput::error("Invalid PDF header"));
    }
    let runtime = match find_pdf_runtime() {
        Ok(Some(runtime)) => runtime,
        Ok(None) => {
            return Ok(ToolOutput::error(
                "PDF text extraction requires pdftotext on the execution host. Reinstall the full Windows Studio package for its bundled reader, or install Poppler pdftotext on the host. No OCR or visual inspection was performed.",
            ));
        }
        Err(error) => return Ok(ToolOutput::error(error)),
    };
    let bytes = Arc::new(bytes);
    let text = match extract_raw(
        &runtime.executable,
        bytes.clone(),
        Some(range),
        ctx,
        Duration::from_secs(20),
        runtime.configuration_dir.as_deref(),
        MAX_TEXT_BYTES,
        false,
    )
    .await
    {
        Ok(text) => text,
        Err(ToolError::Execution(message))
            if message.starts_with("PDF text extraction failed:") =>
        {
            return Ok(ToolOutput::error(message));
        }
        Err(error) => return Err(error),
    };
    let text = String::from_utf8_lossy(&text);
    let pages = render::split_pages(&text, range);
    let output = if pages.iter().all(|page| render::has_text_layer(&page.text)) {
        text_only_output(&text, range)
    } else {
        render::compose_with_rendering(pages, range, bytes, ctx).await?
    };
    Ok(crate::file::read_access::attach(output, access))
}

struct PdfRuntime {
    executable: std::path::PathBuf,
    configuration_dir: Option<std::path::PathBuf>,
}

fn bundled_pdf_runtime(executable: &Path, command: &str) -> Result<Option<PdfRuntime>, String> {
    let Some(bin) = executable.parent() else {
        return Ok(None);
    };
    for directory in [bin.join("pdf"), bin.join("../lib/kcoder/pdf")] {
        let program = directory.join(command);
        if !program.is_file() {
            continue;
        }
        if !directory.join("xpdfrc").is_file() || !directory.join(".kcoder-pdf.json").is_file() {
            return Err(
                "Bundled PDF reader resources are incomplete; reinstall the full Studio package"
                    .into(),
            );
        }
        return Ok(Some(PdfRuntime {
            executable: program,
            configuration_dir: Some(directory),
        }));
    }
    Ok(None)
}

fn find_pdf_runtime() -> Result<Option<PdfRuntime>, String> {
    let command = if cfg!(windows) {
        "pdftotext.exe"
    } else {
        "pdftotext"
    };
    if let Ok(executable) = std::env::current_exe()
        && let Some(runtime) = bundled_pdf_runtime(&executable, command)?
    {
        return Ok(Some(runtime));
    }
    Ok(which::which(command).ok().map(|executable| PdfRuntime {
        executable,
        configuration_dir: None,
    }))
}

#[cfg(test)]
async fn extract(
    executable: &Path,
    bytes: Vec<u8>,
    range: (u32, u32),
    ctx: &ToolContext,
    budget: Duration,
) -> Result<ToolOutput, ToolError> {
    extract_configured(executable, bytes, range, ctx, budget, None).await
}

#[cfg(test)]
async fn extract_configured(
    executable: &Path,
    bytes: Vec<u8>,
    (first, last): (u32, u32),
    ctx: &ToolContext,
    budget: Duration,
    configuration_dir: Option<&Path>,
) -> Result<ToolOutput, ToolError> {
    let result = extract_raw(
        executable,
        Arc::new(bytes),
        Some((first, last)),
        ctx,
        budget,
        configuration_dir,
        MAX_TEXT_BYTES,
        false,
    )
    .await;
    let text = match result {
        Ok(text) => text,
        Err(ToolError::Execution(message))
            if message.starts_with("PDF text extraction failed:") =>
        {
            return Ok(ToolOutput::error(message));
        }
        Err(error) => return Err(error),
    };
    Ok(text_only_output(
        &String::from_utf8_lossy(&text),
        (first, last),
    ))
}

/// Output for ranges where every page has a meaningful text layer.
fn text_only_output(text: &str, (first, last): (u32, u32)) -> ToolOutput {
    if text.trim().is_empty() {
        return ToolOutput::text(format!(
            "[PDF text extraction, requested pages {first}-{last}] No extractable text in the selected pages. This is not a visual inspection."
        ));
    }
    ToolOutput::text(format!(
        "[PDF text extraction, requested pages {first}-{last}; source may end earlier. Text only, not OCR or a screenshot.]\n{text}"
    ))
}

pub(crate) async fn extract_all_text(
    bytes: Vec<u8>,
    ctx: &ToolContext,
    limit: usize,
) -> Result<Vec<u8>, ToolError> {
    let runtime = find_pdf_runtime()
        .map_err(ToolError::Execution)?
        .ok_or_else(|| {
            ToolError::Execution(
                "PDF text extraction requires pdftotext on the execution host".into(),
            )
        })?;
    extract_raw(
        &runtime.executable,
        Arc::new(bytes),
        None,
        ctx,
        Duration::from_secs(20),
        runtime.configuration_dir.as_deref(),
        limit,
        false,
    )
    .await
}

pub(crate) async fn extract_group_pdf_text(
    bytes: Vec<u8>,
    ctx: &ToolContext,
    limit: usize,
) -> Result<Vec<u8>, ToolError> {
    let executable = Path::new("/usr/bin/pdftotext")
        .canonicalize()
        .map_err(|_| ToolError::Execution("GROUP_OFFICE_PDF_PARSER_UNAVAILABLE".into()))?;
    extract_raw(
        &executable,
        Arc::new(bytes),
        None,
        ctx,
        Duration::from_secs(8),
        None,
        limit,
        true,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn extract_raw(
    executable: &Path,
    bytes: Arc<Vec<u8>>,
    range: Option<(u32, u32)>,
    ctx: &ToolContext,
    budget: Duration,
    configuration_dir: Option<&Path>,
    output_limit: usize,
    group_pdf: bool,
) -> Result<Vec<u8>, ToolError> {
    // Official Xpdf reads a seekable file, unlike Poppler's stdin interface.
    // Only a private copy of the already-authorized bounded bytes is forwarded.
    let (private_input, stdin_bytes) = if configuration_dir.is_some() {
        let prepare = tokio::task::spawn_blocking(move || -> Result<_, ToolError> {
            let directory = kcoder_config::create_private_temp_dir("kcoder-pdf").map_err(|_| {
                ToolError::Execution("Cannot create private PDF staging directory".into())
            })?;
            let private = kcoder_config::PrivateDirectory::open_or_create(directory.path())
                .map_err(|_| ToolError::Execution("Cannot secure PDF staging directory".into()))?;
            private
                .atomic_replace(std::ffi::OsStr::new("input.pdf"), &bytes)
                .map_err(|_| ToolError::Execution("Cannot stage private PDF input".into()))?;
            Ok(directory)
        });
        let directory = tokio::select! {
            _ = ctx.cancelled() => return Err(ToolError::Aborted),
            result = tokio::time::timeout(budget, prepare) => result
                .map_err(|_| ToolError::Execution("PDF staging timed out".into()))?
                .map_err(|_| ToolError::Execution("PDF staging worker failed".into()))??,
        };
        (Some(directory), Arc::new(Vec::new()))
    } else {
        (None, bytes)
    };
    let mut command = tokio::process::Command::new(executable);
    // Bundled Xpdf uses a relative, packaged configuration so installation paths
    // containing spaces or non-ASCII characters never enter its config syntax.
    if let Some(directory) = configuration_dir {
        command.current_dir(directory).args(["-cfg", "xpdfrc"]);
    }

    if let Some((first, last)) = range {
        command.args(["-f", &first.to_string(), "-l", &last.to_string()]);
    }
    command.args(["-enc", "UTF-8"]);
    if let Some(directory) = &private_input {
        command.arg(directory.path().join("input.pdf"));
    } else {
        command.arg("-");
    }
    command
        .arg("-")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let child_cwd = configuration_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(|| ctx.state.cwd());
    // The helper receives only already-authorized bytes and writes to pipes.
    confine_helper(&mut command, ctx, &child_cwd, None, None);
    if group_pdf {
        crate::os_sandbox::configure_group_pdf(command.as_std_mut(), executable)
            .map_err(|_| ToolError::Execution("GROUP_OFFICE_PDF_SANDBOX_UNAVAILABLE".into()))?;
    }
    let mut child = command
        .spawn()
        .map_err(|_| ToolError::Execution("Cannot start pdftotext on the execution host".into()))?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let work = async {
        let write = async {
            // Invalid/encrypted PDFs may close stdin before consuming all bytes.
            if let Err(error) = stdin.write_all(stdin_bytes.as_slice()).await
                && error.kind() != std::io::ErrorKind::BrokenPipe
            {
                return Err(ToolError::Execution("Cannot send PDF to extractor".into()));
            }
            drop(stdin);
            Ok::<_, ToolError>(())
        };
        let wait = async {
            child
                .wait()
                .await
                .map_err(|_| ToolError::Execution("Cannot wait for PDF extractor".into()))
        };
        let (_, text, _, status) = tokio::try_join!(
            write,
            bounded_read(stdout, output_limit),
            bounded_read(stderr, 8192),
            wait
        )?;
        if !status.success() {
            return Err(ToolError::Execution("PDF text extraction failed: the file may be damaged, encrypted, or the requested pages may not exist. No visual inspection was performed.".into()));
        }
        Ok(text)
    };
    let result = tokio::select! {
        _ = ctx.cancelled() => Err(ToolError::Aborted),
        result = tokio::time::timeout(budget, work) => result.unwrap_or_else(|_| Err(ToolError::Execution("PDF extraction timed out after its execution budget".into()))),
    };
    // Reap before deleting the staging file, including timeout/cancel paths.
    if child.try_wait().ok().flatten().is_none() {
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
    drop(private_input);
    result
}

/// Apply the shared PDF helper confinement: isolated environment, the OS
/// sandbox read tree with only `writable` (if any) granted for writes, and
/// Unix memory/CPU limits plus an optional per-file size limit.
fn confine_helper(
    command: &mut tokio::process::Command,
    ctx: &ToolContext,
    child_cwd: &Path,
    writable: Option<&Path>,
    file_size_limit: Option<u64>,
) {
    command.current_dir(child_cwd);
    crate::process::configure_isolated_process_environment(command, child_cwd);
    #[cfg(target_os = "linux")]
    if let Some(mut spec) = ctx.sandbox.as_ref().and_then(|sandbox| sandbox.os_spec()) {
        spec.rw_paths.clear();
        spec.rw_paths.extend(writable.map(Path::to_path_buf));
        unsafe {
            command
                .pre_exec(move || crate::os_sandbox::apply(&spec).map_err(std::io::Error::other));
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = (ctx, writable);
    #[cfg(unix)]
    unsafe {
        command.pre_exec(move || {
            let memory = libc::rlimit {
                rlim_cur: 512 * 1024 * 1024,
                rlim_max: 512 * 1024 * 1024,
            };
            let cpu = libc::rlimit {
                rlim_cur: 15,
                rlim_max: 15,
            };
            if libc::setrlimit(libc::RLIMIT_AS, &memory) != 0
                || libc::setrlimit(libc::RLIMIT_CPU, &cpu) != 0
            {
                return Err(std::io::Error::last_os_error());
            }
            if let Some(limit) = file_size_limit {
                let size = libc::rlimit {
                    rlim_cur: limit as libc::rlim_t,
                    rlim_max: limit as libc::rlim_t,
                };
                if libc::setrlimit(libc::RLIMIT_FSIZE, &size) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    #[cfg(not(unix))]
    let _ = file_size_limit;
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_page_ranges_without_unbounded_expansion() {
        assert_eq!(page_range(None).unwrap(), (1, 10));
        assert_eq!(page_range(Some("2-4")).unwrap(), (2, 4));
        for invalid in ["0", "4-2", "1-21", "1-2-3", "all", "4294967295"] {
            assert!(page_range(Some(invalid)).is_err(), "{invalid}");
        }
    }
    #[tokio::test]
    async fn caps_streams_before_unbounded_allocation() {
        assert!(bounded_read(&b"12345"[..], 4).await.is_err());
        assert_eq!(bounded_read(&b"1234"[..], 4).await.unwrap(), b"1234");
    }
}

#[cfg(test)]
mod extraction_tests {
    use super::*;
    fn sample_pdf() -> Vec<u8> {
        let stream = "BT /F1 12 Tf 20 100 Td (KCoder PDF fixture) Tj ET";
        let objects = ["<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".into(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>".into(),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".into(),
            format!("<< /Length {} >>\nstream\n{stream}\nendstream", stream.len())];
        let mut pdf = "%PDF-1.4\n".to_owned();
        let mut offsets = vec![0];
        for (i, object) in objects.iter().enumerate() {
            offsets.push(pdf.len());
            pdf += &format!("{} 0 obj\n{object}\nendobj\n", i + 1);
        }
        let xref = pdf.len();
        pdf += "xref\n0 6\n0000000000 65535 f \n";
        for offset in offsets.iter().skip(1) {
            pdf += &format!("{offset:010} 00000 n \n");
        }
        pdf += &format!("trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n");
        pdf.into_bytes()
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    #[tokio::test]
    #[ignore = "requires the trusted system pdftotext and Landlock v3"]
    async fn real_group_pdf_helper_extracts_under_the_strict_process_policy() {
        let directory = tempfile::tempdir().unwrap();
        let context = ToolContext::new(kcoder_state::AppState::new(directory.path()));
        let text = extract_group_pdf_text(sample_pdf(), &context, 16 * 1024)
            .await
            .expect("the actual confined parser");
        assert!(
            String::from_utf8(text)
                .unwrap()
                .contains("KCoder PDF fixture")
        );
    }

    #[tokio::test]
    async fn real_pdf_extraction_and_invalid_page_have_distinct_results() {
        let Ok(executable) = which::which("pdftotext") else {
            eprintln!("NOT RUN: pdftotext unavailable");
            return;
        };
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()));
        let result = extract(
            &executable,
            sample_pdf(),
            (1, 1),
            &ctx,
            Duration::from_secs(10),
        )
        .await
        .unwrap();
        assert!(!result.is_error);
        assert!(result.content.iter().any(|b| matches!(b, kcoder_types::ContentBlock::Text {text} if text.contains("KCoder PDF fixture") && text.contains("not OCR"))));
        let result = extract(
            &executable,
            sample_pdf(),
            (2, 2),
            &ctx,
            Duration::from_secs(10),
        )
        .await
        .unwrap();
        assert!(result.is_error);
        let result = extract(
            &executable,
            b"%PDF-invalid".to_vec(),
            (1, 1),
            &ctx,
            Duration::from_secs(10),
        )
        .await
        .unwrap();
        assert!(result.is_error);
    }
    #[tokio::test]
    async fn file_tool_routes_pdf_text_without_line_semantics() {
        use crate::Tool;
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("sample.pdf");
        std::fs::write(&path, sample_pdf()).unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()));
        let result = crate::file::FileReadTool
            .call(serde_json::json!({"file_path":path,"pages":"1"}), &ctx)
            .await
            .unwrap();
        if which::which("pdftotext").is_ok() {
            assert!(!result.is_error);
        } else {
            assert!(result.is_error);
        }
        for argument in ["offset", "limit"] {
            let mut input = serde_json::json!({"file_path":path, "pages":"1"});
            input[argument] = serde_json::json!(1);
            assert!(matches!(
                crate::file::FileReadTool.call(input, &ctx).await,
                Err(ToolError::InvalidInput(_))
            ));
        }
        let large = std::fs::File::create(temp.path().join("large.pdf")).unwrap();
        large.set_len(MAX_PDF_BYTES + 1).unwrap();
        assert!(
            read_pdf(&temp.path().join("large.pdf"), None, &ctx)
                .await
                .unwrap()
                .is_error
        );
    }

    #[tokio::test]
    async fn already_cancelled_read_does_not_open_source_or_spawn() {
        let token = tokio_util::sync::CancellationToken::new();
        token.cancel();
        let ctx = ToolContext::new(kcoder_state::AppState::new("/tmp")).with_abort_token(token);
        assert!(matches!(
            read_pdf(Path::new("/missing.pdf"), None, &ctx).await,
            Err(ToolError::Aborted)
        ));
    }
}

#[cfg(all(test, unix))]
mod process_limit_tests {
    use super::*;
    fn helper(dir: &Path, body: &str) -> std::path::PathBuf {
        let path = dir.join("pdf-fixture-helper");
        // Written out of process so a concurrent fork cannot cause ETXTBSY.
        crate::test_executable::write_executable(&path, format!("#!/bin/sh\n{body}\n"), 0o700);
        path
    }
    #[tokio::test]
    async fn live_process_timeout_and_cancellation_are_bounded() {
        let temp = tempfile::tempdir().unwrap();
        let executable = helper(temp.path(), "exec /bin/sleep 10");
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()));
        let started = std::time::Instant::now();
        let result = extract(
            &executable,
            Vec::new(),
            (1, 1),
            &ctx,
            Duration::from_millis(50),
        )
        .await;
        assert!(matches!(result, Err(ToolError::Execution(ref e)) if e.contains("timed out")));
        assert!(started.elapsed() < Duration::from_secs(2));
        let token = tokio_util::sync::CancellationToken::new();
        let ctx = ctx.with_abort_token(token.clone());
        let cancel = async {
            tokio::time::sleep(Duration::from_millis(50)).await;
            token.cancel();
        };
        let (result, _) = tokio::join!(
            extract(
                &executable,
                Vec::new(),
                (1, 1),
                &ctx,
                Duration::from_secs(10)
            ),
            cancel
        );
        assert!(matches!(result, Err(ToolError::Aborted)));
    }
    #[tokio::test]
    async fn configured_reader_uses_private_copy_and_cleans_it() {
        let temp = tempfile::tempdir().unwrap();
        let executable = helper(
            temp.path(),
            "for arg in \"$@\"; do case \"$arg\" in */input.pdf) printf '%s' \"$arg\" > input-path; cat \"$arg\";; esac; done",
        );
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()));
        let result = extract_configured(
            &executable,
            b"PRIVATE_PDF_BYTES".to_vec(),
            (1, 1),
            &ctx,
            Duration::from_secs(2),
            Some(temp.path()),
        )
        .await
        .unwrap();
        assert!(!result.is_error);
        assert!(result.content.iter().any(|block| matches!(block, kcoder_types::ContentBlock::Text { text } if text.contains("PRIVATE_PDF_BYTES"))));
        let path = std::fs::read_to_string(temp.path().join("input-path")).unwrap();
        assert!(
            !Path::new(&path).exists(),
            "private input must be removed after helper completion"
        );
    }

    #[tokio::test]
    async fn runaway_output_is_rejected() {
        let temp = tempfile::tempdir().unwrap();
        let executable = helper(temp.path(), "exec /bin/cat");
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()));
        let result = extract(
            &executable,
            vec![b'x'; MAX_TEXT_BYTES + 1024],
            (1, 1),
            &ctx,
            Duration::from_secs(2),
        )
        .await;
        assert!(matches!(result, Err(ToolError::Execution(ref e)) if e.contains("output limit")));
    }
}

#[cfg(test)]
mod bundle_tests {
    use super::*;
    #[test]
    fn finds_complete_sibling_bundle_and_rejects_partial_installation() {
        let temp = tempfile::tempdir().unwrap();
        let bin = temp.path().join("Program Files 中文/resources/bin");
        let pdf = bin.join("pdf");
        std::fs::create_dir_all(&pdf).unwrap();
        let current = bin.join("kcoder.exe");
        assert!(
            bundled_pdf_runtime(&current, "pdftotext.exe")
                .unwrap()
                .is_none()
        );
        std::fs::write(pdf.join("pdftotext.exe"), b"fixture").unwrap();
        assert!(bundled_pdf_runtime(&current, "pdftotext.exe").is_err());
        std::fs::write(pdf.join("xpdfrc"), b"textEncoding UTF-8").unwrap();
        std::fs::write(pdf.join(".kcoder-pdf.json"), b"{}").unwrap();
        let runtime = bundled_pdf_runtime(&current, "pdftotext.exe")
            .unwrap()
            .unwrap();
        assert_eq!(runtime.executable, pdf.join("pdftotext.exe"));
        assert_eq!(runtime.configuration_dir.as_deref(), Some(pdf.as_path()));
    }
}

/// Metadata-only deployment probe: no PDF, executable launch, OCR, or file writes.
/// Unknown means PATH could not be fully inspected within this probe's bound.
pub(crate) fn runtime_availability() -> (Option<bool>, Option<&'static str>) {
    let command = if cfg!(windows) {
        "pdftotext.exe"
    } else {
        "pdftotext"
    };
    let mut limited = false;
    let paths = std::env::var_os("PATH").and_then(|path| {
        let mut entries = std::env::split_paths(&path);
        let safe = entries
            .by_ref()
            .take(64)
            .filter(|directory| {
                let safe =
                    directory.is_absolute() && !directory.to_string_lossy().starts_with("\\\\");
                limited |= !safe;
                safe
            })
            .collect::<Vec<_>>();
        limited |= entries.next().is_some();
        match std::env::join_paths(safe) {
            Ok(paths) => Some(paths),
            Err(_) => {
                limited = true;
                None
            }
        }
    });
    probe_pdf_runtime(
        std::env::current_exe().ok().as_deref(),
        command,
        || paths.and_then(|paths| which::which_in(command, Some(paths), Path::new("/")).ok()),
        limited,
    )
}
fn probe_pdf_runtime(
    executable: Option<&Path>,
    command: &str,
    lookup: impl FnOnce() -> Option<std::path::PathBuf>,
    limited: bool,
) -> (Option<bool>, Option<&'static str>) {
    if let Some(executable) = executable {
        match bundled_pdf_runtime(executable, command) {
            Ok(Some(runtime)) => {
                return if which::which(&runtime.executable).is_ok() {
                    (Some(true), None)
                } else {
                    (Some(false), Some("pdf_runtime_incomplete"))
                };
            }
            Err(_) => return (Some(false), Some("pdf_runtime_incomplete")),
            Ok(None) => {}
        }
    }
    if lookup().is_some() {
        (Some(true), None)
    } else if limited {
        (None, Some("pdf_runtime_probe_limited"))
    } else {
        (Some(false), Some("pdf_runtime_missing"))
    }
}
#[cfg(test)]
mod availability_tests {
    use super::*;
    #[test]
    fn deployment_probe_distinguishes_missing_incomplete_bundled_path_and_unknown_without_launching()
     {
        let command = if cfg!(windows) {
            "pdftotext.exe"
        } else {
            "pdftotext"
        };
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        let executable = bin.join("kcoder");
        assert_eq!(
            probe_pdf_runtime(Some(&executable), command, || None, false),
            (Some(false), Some("pdf_runtime_missing"))
        );
        assert_eq!(
            probe_pdf_runtime(Some(&executable), command, || None, true),
            (None, Some("pdf_runtime_probe_limited"))
        );
        std::fs::write(bin.join(command), b"metadata-only PATH reader fixture").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(bin.join(command), std::fs::Permissions::from_mode(0o755))
                .unwrap();
        }
        assert_eq!(
            probe_pdf_runtime(
                Some(&executable),
                command,
                || which::which_in(command, Some(bin.as_os_str()), Path::new("/")).ok(),
                false
            ),
            (Some(true), None)
        );
        let pdf = bin.join("pdf");
        std::fs::create_dir(&pdf).unwrap();
        std::fs::write(pdf.join(command), b"this file must never execute").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(pdf.join(command), std::fs::Permissions::from_mode(0o755))
                .unwrap();
        }
        assert_eq!(
            probe_pdf_runtime(
                Some(&executable),
                command,
                || panic!("incomplete bundle must not be disguised by PATH"),
                false
            ),
            (Some(false), Some("pdf_runtime_incomplete"))
        );
        std::fs::write(pdf.join("xpdfrc"), b"fixture").unwrap();
        std::fs::write(pdf.join(".kcoder-pdf.json"), b"{}").unwrap();
        assert_eq!(
            probe_pdf_runtime(
                Some(&executable),
                command,
                || panic!("bundle lookup completes first"),
                false
            ),
            (Some(true), None)
        );
    }
}
