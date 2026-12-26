use crate::owned_process::{OwnedProcess, drain_prefix};
use crate::{Tool, ToolContext, ToolError, ToolOutput, parse_input};
use async_trait::async_trait;
use serde_json::Value;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};

mod strict;
use kcoder_file_search::grep::{
    BROAD_SEARCH_BYTE_LIMIT, BROAD_SEARCH_FILE_LIMIT, EXPENSIVE_SEARCH_BYTE_LIMIT,
    EXPENSIVE_SEARCH_FILE_LIMIT, GrepPage, MAX_GREP_RECORD_BYTES, estimate_broad_search_cost,
    estimate_expensive_search_cost, regex_fallback_scan,
};
pub use kcoder_file_search::grep::{GrepInput, GrepOutputMode};
use kcoder_file_search::{GENERATED_DIRECTORIES_TO_EXCLUDE, VCS_DIRECTORIES_TO_EXCLUDE};
use tokio::process::Command;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};

use crate::process::configure_isolated_process_environment;

/// Search file contents using ripgrep (with a simple regex fallback).
#[derive(Debug, Default)]
pub struct GrepTool;

const MAX_GREP_STDERR_BYTES: usize = 4096;
const RIPGREP_TIMEOUT: Duration = Duration::from_secs(20);

#[async_trait]
impl Tool for GrepTool {
    fn name(&self) -> String {
        "grep".to_string()
    }

    fn description(&self) -> String {
        "Search file contents by regex. For known non-UTF-8 files, set encoding (e.g. gbk) with ripgrep. For a single glob containing spaces, quote the entire pattern inside the glob value. Limit scope by path (file or directory, default cwd), filename glob or file type. KCoder runtime files require a direct path. Escape regex metacharacters when matching literal text; enable multiline only for matches spanning lines. output_mode selects files_with_matches (default, filenames), content (matching lines, line numbers enabled by default), or count (non-overlapping matches, including repeated matches on one line, per file and in total). Results are formatted text. head_limit is 1..=10000, defaults to 250, and limits displayed output rather than scan cost; offset paginates results. Use context for surrounding lines and -i for case-insensitive matching. Windows paths may use forward slashes. No matches is a valid result; truncated output is not an exhaustive result."
            .to_string()
    }

    fn input_schema_is_stable(&self) -> bool {
        true
    }

    fn input_schema(&self) -> Value {
        crate::clean_schema(schemars::schema_for!(GrepInput))
    }

    fn is_read_only(&self) -> bool {
        true
    }

    fn is_concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    async fn call(&self, raw: Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        let mut input: GrepInput = parse_input(&raw)?;
        if let Some(label) = input.encoding.as_deref()
            && encoding_rs::Encoding::for_label(label.as_bytes()).is_none()
        {
            return Err(ToolError::InvalidInput(
                "Unknown text encoding. Try gbk, gb18030 or utf-8.".into(),
            ));
        }
        // Reserve at least one row for the match on small first pages.
        if let Some(limit) = input.head_limit {
            for n in [
                &mut input.context,
                &mut input.context_flag,
                &mut input.before_context,
                &mut input.after_context,
            ]
            .into_iter()
            .flatten()
            {
                *n = (*n).min(limit.saturating_sub(1));
            }
        }
        if input
            .head_limit
            .is_some_and(|limit| limit == 0 || limit > 10_000)
        {
            return Ok(ToolOutput::error(
                "head_limit must be in 1..=10000; zero no longer requests unlimited output. Omit it for 250, or paginate with offset. Count mode still computes the full aggregate.",
            ));
        }
        if let (Some(context), Some(legacy)) = (input.context, input.context_flag)
            && context != legacy
        {
            return Err(ToolError::InvalidInput(
                "Conflicting context and legacy -C values; use context only".into(),
            ));
        }
        // A host-installed group workspace boundary owns every filesystem access of this call.
        if let Some(capability) = ctx.group_workspace_read() {
            if input.encoding.is_some() {
                return Ok(ToolOutput::error(
                    "Explicit decoding is unavailable for group search. Use read with the file encoding.",
                ));
            }
            return strict::grep(capability, &raw, &input, ctx).await;
        }

        let cwd = ctx.state.cwd();
        let base = input
            .path
            .as_ref()
            .map(|p| resolve_path(p, &cwd))
            .unwrap_or_else(|| cwd.clone());

        if let Some(sandbox) = &ctx.sandbox {
            sandbox
                .check_path(&base, false)
                .map_err(ToolError::Execution)?;
        }

        debug!(
            "grep pattern_chars={} under {:?}",
            input.pattern.chars().count(),
            base
        );

        let (input, base) = if search_has_scope(&input, &base, &cwd) {
            (input, base)
        } else {
            // A synchronous tree walk would block other tools in the same batch.
            let cancelled = ctx
                .abort_token
                .as_ref()
                .map_or_else(CancellationToken::new, CancellationToken::child_token);
            let _cancel_on_exit = cancelled.clone().drop_guard();
            let preflight = tokio::task::spawn_blocking(move || {
                let error = unbounded_search_error(&input, &base, &cwd, Some(&cancelled));
                (input, base, error)
            });
            let (input, base, error) = tokio::select! {
                biased;
                _ = ctx.cancelled() => {
                    return Ok(ToolOutput::error("grep cancelled; the search did not finish and no exact count is available."));
                }
                result = preflight => result.map_err(|error| {
                    ToolError::Execution(format!("grep preflight worker failed: {error}"))
                })?,
            };
            if let Some(error) = error {
                return Ok(ToolOutput::error(error));
            }
            (input, base)
        };

        if let Some(rg_path) = crate::ripgrep::find_ripgrep() {
            run_ripgrep(&input, &base, ctx, &rg_path).await
        } else {
            if input.encoding.is_some() {
                return Ok(ToolOutput::error(
                    "Explicit search encoding requires ripgrep. Use read with the file encoding.",
                ));
            }
            warn!("ripgrep not found, falling back to regex scan");
            regex_fallback(&input, &base, ctx).await
        }
    }
}

// Preserve literal backslashes, character classes and explicit CR handling.
fn multiline_pattern(input: &str) -> String {
    if input.contains(r"\r") || input.contains('\r') {
        return input.to_owned();
    }
    let mut result = String::with_capacity(input.len());
    let mut chars = input.chars();
    let mut class_depth = 0usize;
    while let Some(c) = chars.next() {
        match c {
            '\\' => match chars.next() {
                Some('n') if class_depth == 0 => result.push_str(r"(?:\r?\n)"),
                Some(escaped) => {
                    result.push('\\');
                    result.push(escaped);
                }
                None => result.push('\\'),
            },
            '\n' if class_depth == 0 => result.push_str(r"(?:\r?\n)"),
            '[' => {
                class_depth += 1;
                result.push(c);
            }
            ']' => {
                class_depth = class_depth.saturating_sub(1);
                result.push(c);
            }
            _ => result.push(c),
        }
    }
    result
}

#[test]
fn multiline_preserves_escaped_literals_and_character_classes() {
    assert_eq!(multiline_pattern(r"\\n[^\n]"), r"\\n[^\n]");
    assert_eq!(multiline_pattern("a\nb"), r"a(?:\r?\n)b");
    assert_eq!(multiline_pattern(r"a\r?\nb"), r"a\r?\nb");
}

async fn run_ripgrep(
    input: &GrepInput,
    base: &std::path::Path,
    ctx: &ToolContext,
    rg_path: &Path,
) -> Result<ToolOutput, ToolError> {
    run_ripgrep_with_timeout(input, base, ctx, rg_path, RIPGREP_TIMEOUT).await
}

async fn run_ripgrep_with_timeout(
    input: &GrepInput,
    base: &std::path::Path,
    ctx: &ToolContext,
    rg_path: &Path,
    process_timeout: Duration,
) -> Result<ToolOutput, ToolError> {
    let mode = input
        .output_mode
        .unwrap_or(GrepOutputMode::FilesWithMatches);
    let cwd = ctx.state.cwd();
    let mut cmd = Command::new(rg_path);
    cmd.arg("--hidden").arg("--max-columns").arg("32768");
    if let Some(label) = input.encoding.as_deref() {
        cmd.arg(format!("--encoding={}", label.trim()));
    }

    for dir in VCS_DIRECTORIES_TO_EXCLUDE {
        cmd.arg("--glob").arg(format!("!{dir}"));
        cmd.arg("--glob").arg(format!("!{dir}/**"));
    }
    if !path_contains_named_dir(base, GENERATED_DIRECTORIES_TO_EXCLUDE) {
        for dir in GENERATED_DIRECTORIES_TO_EXCLUDE {
            cmd.arg("--glob").arg(format!("!{dir}"));
            cmd.arg("--glob").arg(format!("!{dir}/**"));
        }
    }

    if input.multiline.unwrap_or(false) {
        cmd.arg("-U").arg("--multiline-dotall");
    }

    if input.case_insensitive.unwrap_or(false) {
        cmd.arg("-i");
    }

    match mode {
        GrepOutputMode::FilesWithMatches => {
            cmd.arg("-l").arg("--null");
        }
        GrepOutputMode::Count => {
            cmd.arg("--count-matches")
                .arg("--with-filename")
                .arg("--null");
        }
        GrepOutputMode::Content => {
            // Always emit a NUL-delimited file name, including when rg would
            // ordinarily omit it for an explicit file target. Human output
            // cannot distinguish a colon or newline in a path from a record boundary.
            cmd.arg("--with-filename").arg("--null");
            if input.line_numbers.unwrap_or(true) {
                cmd.arg("-n");
            }
            if let Some(context) = input.context.or(input.context_flag) {
                cmd.arg("-C").arg(context.to_string());
            } else {
                if let Some(before) = input.before_context {
                    cmd.arg("-B").arg(before.to_string());
                }
                if let Some(after) = input.after_context {
                    cmd.arg("-A").arg(after.to_string());
                }
            }
        }
    }

    let pattern = if input.multiline.unwrap_or(false) {
        multiline_pattern(&input.pattern)
    } else {
        input.pattern.clone()
    };
    cmd.arg("-e").arg(pattern);

    if let Some(file_type) = &input.file_type {
        cmd.arg("--type").arg(file_type);
    }

    if let Some(glob) = &input.glob {
        for glob_pattern in split_glob_patterns(glob) {
            cmd.arg("--glob").arg(glob_pattern);
        }
    }

    for pattern in kcoder_file_search::runtime_exclusion_globs(base) {
        cmd.arg("--glob").arg(pattern);
    }
    cmd.arg(base);
    configure_isolated_process_environment(&mut cmd, &cwd);
    cmd.current_dir(&cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut owned = OwnedProcess::spawn(&mut cmd)
        .map_err(|error| ToolError::Execution(format!("failed to run rg: {error}")))?;
    let stdout = owned
        .child
        .stdout
        .take()
        .ok_or_else(|| ToolError::Execution("rg stdout unavailable".to_string()))?;
    let stderr = owned
        .child
        .stderr
        .take()
        .ok_or_else(|| ToolError::Execution("rg stderr unavailable".to_string()))?;
    let work = async {
        let wait = async {
            let status = owned.child.wait().await?;
            owned.terminate_group();
            Ok::<_, std::io::Error>(status)
        };
        tokio::try_join!(
            wait,
            collect_rg_page(stdout, mode, input, base, &cwd),
            drain_prefix(stderr, MAX_GREP_STDERR_BYTES)
        )
    };
    let result = tokio::select! {
        result = timeout(process_timeout, work) => result,
        _ = ctx.cancelled() => {
            owned.finish().await.map_err(|error| ToolError::Execution(format!("rg cleanup failed: {error}")))?;
            return Ok(ToolOutput::error("grep cancelled; the search did not finish and no exact count is available."));
        }
    };
    owned
        .finish()
        .await
        .map_err(|error| ToolError::Execution(format!("rg cleanup failed: {error}")))?;
    let (status, page, stderr) = match result {
        Ok(Ok(output)) => output,
        Ok(Err(error)) => {
            return Ok(ToolOutput::error(format!(
                "grep stopped before the search completed: {error}. No exact total is available; narrow the request or reduce its displayed page."
            )));
        }
        Err(_) => {
            return Ok(ToolOutput::error(grep_timeout_message(
                input,
                base,
                &cwd,
                process_timeout,
            )));
        }
    };
    if !status.success() && status.code() != Some(1) {
        return Ok(ToolOutput::error(format!(
            "ripgrep failed with status {status}: {}",
            String::from_utf8_lossy(&stderr).trim()
        )));
    }
    Ok(ToolOutput::text(ctx.truncate(&page)))
}

async fn collect_rg_page(
    mut stdout: impl AsyncRead + Unpin,
    mode: GrepOutputMode,
    input: &GrepInput,
    base: &Path,
    cwd: &Path,
) -> std::io::Result<String> {
    let mut page = GrepPage::new(input, base, cwd);
    let mut record = Vec::new();
    let mut path_boundary_seen = false;
    let mut chunk = [0u8; 8192];
    let separator = if mode == GrepOutputMode::FilesWithMatches {
        0
    } else {
        b'\n'
    };
    loop {
        let read = stdout.read(&mut chunk).await?;
        let eof = read == 0;
        for byte in chunk[..read]
            .iter()
            .copied()
            .map(Some)
            .chain(eof.then_some(None))
        {
            let boundary = byte.is_none()
                || byte.is_some_and(|b| {
                    b == separator
                        && (mode == GrepOutputMode::FilesWithMatches
                            || path_boundary_seen
                            || record == b"--")
                });
            if !boundary {
                if record.len() >= MAX_GREP_RECORD_BYTES {
                    return Err(std::io::Error::other("grep record byte budget exceeded"));
                }
                let byte = byte.unwrap();
                path_boundary_seen |= byte == 0;
                record.push(byte);
                continue;
            }
            if !record.is_empty() {
                page.push_rg_record(&record)?;
                record.clear();
                path_boundary_seen = false;
            }
        }
        if eof {
            break;
        }
    }
    Ok(page.finish())
}

fn grep_timeout_message(
    input: &GrepInput,
    base: &Path,
    cwd: &Path,
    process_timeout: Duration,
) -> String {
    let mut text = format!(
        "grep stopped after {} ms before the session-level tool timeout. The search did not finish under `{}`. No exact count is available.",
        process_timeout.as_millis(),
        base.display()
    );

    if search_has_scope(input, base, cwd) {
        text.push_str(
            "\n\nThe request had a filter, but filtered searches can still be expensive when the root is broad, the pattern is common, or the filesystem is under load.",
        );
    }

    text.push_str(
        "\n\nUse a narrower grep request:\n- Set `path` to the smallest relevant directory or file, for example `path: \"crates/kcoder_tools/src\"`.\n- Keep `type` or `glob` filters, but do not rely on them as the only bound for a large workspace.\n- Use a more specific `pattern` when possible.\n- For content output, keep `head_limit` small; note that pagination limits output, not the initial search root.",
    );

    text
}

async fn regex_fallback(
    input: &GrepInput,
    base: &Path,
    ctx: &ToolContext,
) -> Result<ToolOutput, ToolError> {
    let cwd = || ctx.state.cwd();
    let scan = regex_fallback_scan(input, base, &cwd);
    let result = tokio::select! {
        result = timeout(RIPGREP_TIMEOUT, scan) => result,
        _ = ctx.cancelled() => return Ok(ToolOutput::error("grep cancelled; no exact count is available.")),
    };
    match result {
        Ok(Ok(text)) => Ok(ToolOutput::text(ctx.truncate(&text))),
        Ok(Err(error)) => Ok(ToolOutput::error(format!(
            "grep fallback stopped before completing its scan: {error}. No exact total is available."
        ))),
        Err(_) => Ok(ToolOutput::error(grep_timeout_message(
            input,
            base,
            &ctx.state.cwd(),
            RIPGREP_TIMEOUT,
        ))),
    }
}

fn resolve_path(path: &str, cwd: &std::path::Path) -> PathBuf {
    let p = PathBuf::from(path);
    if p.is_absolute() { p } else { cwd.join(p) }
}

fn unbounded_search_error(
    input: &GrepInput,
    base: &Path,
    cwd: &Path,
    cancelled: Option<&CancellationToken>,
) -> Option<String> {
    if search_has_scope(input, base, cwd) {
        return None;
    }

    let broad_pattern = broad_pattern_reason(&input.pattern);
    if let Some(reason) = broad_pattern {
        let estimate = estimate_broad_search_cost(base, cancelled);
        if !estimate.is_within_limit() {
            return Some(format!(
                "Refusing to run an unbounded grep because {reason}. Preflight estimated {} over {} under `{}` before starting ripgrep, so this match-all search would scan too much text before pagination is applied.\n\nUse a safer grep request:\n- Narrow `path` to a subdirectory or file, for example `path: \"crates/kcoder_tools/src\"`.\n- Add a ripgrep `type` filter such as `type: \"rust\"`; this is usually faster than a broad `glob`.\n- Add a specific `glob`, for example `glob: \"*.rs\"`.\n- Use a more specific `pattern`, such as `TODO`, `fn main`, an identifier, or an error string.\n- Do not use `head_limit: 0` for whole-repository scans; `head_limit` is applied after grep returns results, so it cannot make a match-all search cheap.",
                estimate.file_count_label(),
                estimate.byte_count_label(),
                base.display()
            ));
        }
    }

    if is_home_directory(base) {
        return Some(format!(
            "Refusing to run an unbounded grep over `{}` because it is a home directory root that commonly contains hidden cache, session, credential, and tool-state folders. This kind of search can appear to hang until the session-level timeout.\n\nUse a safer grep request:\n- Narrow `path` to a project subdirectory or file, for example `path: \"KCoder/crates\"`.\n- Add a ripgrep `type` filter such as `type: \"rust\"`, `type: \"py\"`, or `type: \"ts\"`.\n- Add a specific `glob`, for example `glob: \"*.rs\"` or `glob: \"**/*.py\"`.\n- Avoid searching an entire home directory unless you explicitly need hidden tool caches and session histories.",
            base.display(),
        ));
    }

    // The same traversal already passed the stricter limits for match-all patterns.
    if broad_pattern.is_some() {
        return None;
    }
    let estimate = estimate_expensive_search_cost(base, cancelled);
    if estimate.files <= EXPENSIVE_SEARCH_FILE_LIMIT
        && estimate.bytes <= EXPENSIVE_SEARCH_BYTE_LIMIT
    {
        return None;
    }

    Some(format!(
        "Refusing to run an unbounded grep over `{}` because preflight estimated {} over {} before starting ripgrep. Even with a specific pattern, this root is broad enough that the search can appear to hang before the session-level timeout.\n\nUse a safer grep request:\n- Narrow `path` to the smallest relevant directory or file, for example `path: \"crates/kcoder_tools/src\"`.\n- Add a ripgrep `type` filter such as `type: \"rust\"`, `type: \"py\"`, or `type: \"ts\"`.\n- Add a specific `glob`, for example `glob: \"*.rs\"` or `glob: \"**/*.py\"`.\n- Avoid searching parent workspaces that include generated run artifacts such as `target/tui-lab` unless you explicitly need them.",
        base.display(),
        estimate.file_count_label_with_limit(EXPENSIVE_SEARCH_FILE_LIMIT),
        estimate.byte_count_label_with_limit(EXPENSIVE_SEARCH_BYTE_LIMIT),
    ))
}

fn search_has_scope(input: &GrepInput, base: &Path, cwd: &Path) -> bool {
    if has_type_or_glob_filter(input) {
        return true;
    }

    path_provides_narrow_scope(input, base, cwd)
}

fn has_type_or_glob_filter(input: &GrepInput) -> bool {
    if input
        .glob
        .as_deref()
        .is_some_and(|glob| !glob.trim().is_empty())
    {
        return true;
    }

    input
        .file_type
        .as_deref()
        .is_some_and(|file_type| !file_type.trim().is_empty())
}

fn path_provides_narrow_scope(input: &GrepInput, base: &Path, cwd: &Path) -> bool {
    input
        .path
        .as_deref()
        .is_some_and(|path| !path.trim().is_empty())
        && {
            let base = normalize_path_lexically(base);
            let cwd = normalize_path_lexically(cwd);
            base != cwd && !crate::sandbox::path_starts_with(&cwd, &base)
        }
}

fn path_contains_named_dir(path: &Path, names: &[&str]) -> bool {
    path.components().any(|component| match component {
        Component::Normal(name) => name.to_str().is_some_and(|name| names.contains(&name)),
        _ => false,
    })
}

fn is_home_directory(path: &Path) -> bool {
    let normalized = normalize_path_lexically(path);
    if let Some(home) = dirs::home_dir()
        && normalized == normalize_path_lexically(&home)
    {
        return true;
    }

    false
}

fn broad_pattern_reason(pattern: &str) -> Option<&'static str> {
    if pattern.trim().is_empty() {
        return Some("the pattern is empty or whitespace-only");
    }

    if is_whitespace_class_pattern(pattern) {
        return Some("the pattern searches only for whitespace");
    }

    let regex = regex::Regex::new(pattern).ok()?;
    if regex.is_match("") {
        return Some("the pattern can match the empty string");
    }

    if matches_nearly_every_one_character_line(&regex) {
        return Some("the pattern matches nearly every non-empty line");
    }

    None
}

fn is_whitespace_class_pattern(pattern: &str) -> bool {
    let compact: String = pattern.chars().filter(|c| !c.is_whitespace()).collect();
    matches!(
        compact.as_str(),
        r"\s"
            | r"\s+"
            | r"[[:space:]]"
            | r"[[:space:]]+"
            | r"\p{White_Space}"
            | r"\p{White_Space}+"
    )
}

fn matches_nearly_every_one_character_line(regex: &regex::Regex) -> bool {
    const SAMPLES: &[&str] = &["a", "Z", "0", "_", "/", "{", "}", " ", "\t", "中"];
    SAMPLES.iter().all(|sample| regex.is_match(sample))
}

fn normalize_path_lexically(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() {
                    normalized.push(component.as_os_str());
                }
            }
            Component::Normal(_) | Component::Prefix(_) | Component::RootDir => {
                normalized.push(component.as_os_str());
            }
        }
    }
    if normalized.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        normalized
    }
}

#[cfg(test)]
use kcoder_file_search::grep::{DEFAULT_HEAD_LIMIT, append_pagination_note, relativize_rg_line};

#[cfg(test)]
fn format_count_results(lines: Vec<String>, input: &GrepInput) -> String {
    let total_matches = lines
        .iter()
        .filter_map(|line| line.rsplit_once(':'))
        .filter_map(|(_, count)| count.parse::<usize>().ok())
        .sum::<usize>();
    let file_count = lines
        .iter()
        .filter(|line| {
            line.rsplit_once(':')
                .is_some_and(|(_, count)| count.parse::<usize>().is_ok())
        })
        .count();
    let (items, applied_limit) =
        apply_head_limit(lines, input.head_limit, input.offset.unwrap_or(0));
    if total_matches == 0 {
        return "No matches found".to_string();
    }
    let mut text = items.join("\n");
    text.push_str(&format!(
        "\n\nFound {} total {} across {} {}.",
        total_matches,
        if total_matches == 1 {
            "occurrence"
        } else {
            "occurrences"
        },
        file_count,
        if file_count == 1 { "file" } else { "files" }
    ));
    append_pagination_note(&mut text, applied_limit, input.offset.unwrap_or(0));
    text
}

#[cfg(test)]
fn apply_head_limit<T>(
    items: Vec<T>,
    limit: Option<usize>,
    offset: usize,
) -> (Vec<T>, Option<usize>) {
    // Model and direct-tool entry points reject zero. Internal callers remain bounded.
    let effective_limit = limit.unwrap_or(DEFAULT_HEAD_LIMIT).clamp(1, 10_000);
    let total_after_offset = items.len().saturating_sub(offset);
    let applied_limit = (total_after_offset > effective_limit).then_some(effective_limit);
    (
        items
            .into_iter()
            .skip(offset)
            .take(effective_limit)
            .collect(),
        applied_limit,
    )
}

fn split_glob_patterns(glob: &str) -> Vec<&str> {
    let glob = glob.trim();
    if let Some(quoted) = glob.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
        return vec![quoted];
    }
    // A literal filename may contain spaces. Keep legacy lists of glob expressions.
    if !glob.contains(['*', '?', '[', '{', ',', '!']) && glob.contains(' ') {
        return vec![glob];
    }
    let mut patterns = Vec::new();
    for raw in glob.split_whitespace() {
        if raw.contains('{') && raw.contains('}') {
            patterns.push(raw);
        } else {
            patterns.extend(raw.split(',').filter(|part| !part.is_empty()));
        }
    }
    patterns
}

#[cfg(test)]
mod line_parse_tests {
    use super::*;

    #[test]
    fn nul_delimiter_handles_windows_and_colon_paths() {
        let windows_root = Path::new(r"C:\repo");
        let unix_root = Path::new("/repo");
        assert_eq!(
            relativize_rg_line("C:\\repo\\a.rs\x0012:match", windows_root, windows_root),
            "a.rs:12:match"
        );
        assert_eq!(
            relativize_rg_line("/repo/src/a.rs\x0012:match", unix_root, unix_root),
            "src/a.rs:12:match"
        );
        assert_eq!(
            relativize_rg_line(
                "/repo/src/weird:5:part.rs\x0012:value:99:text",
                unix_root,
                unix_root
            ),
            "src/weird:5:part.rs:12:value:99:text"
        );
        assert_eq!(
            relativize_rg_line("no delimiter here", unix_root, unix_root),
            "no delimiter here"
        );
        assert_eq!(
            relativize_rg_line(
                "C:\\repo\\a.rs\x0012:match",
                windows_root,
                Path::new(r"C:\repo\a.rs"),
            ),
            "12:match"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kcoder_state::AppState;
    use serde_json::json;

    fn grep_input_for_content() -> GrepInput {
        GrepInput {
            encoding: None,
            pattern: "home".to_string(),
            path: None,
            glob: None,
            output_mode: Some(GrepOutputMode::Content),
            before_context: None,
            after_context: None,
            context_flag: None,
            context: None,
            line_numbers: Some(true),
            case_insensitive: None,
            file_type: None,
            head_limit: None,
            offset: None,
            multiline: None,
        }
    }

    fn grep_input_with_pattern(pattern: &str) -> GrepInput {
        let mut input = grep_input_for_content();
        input.pattern = pattern.to_string();
        input.output_mode = None;
        input
    }

    fn tool_text(output: &ToolOutput) -> String {
        output
            .content
            .iter()
            .filter_map(|block| match block {
                kcoder_types::ContentBlock::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<String>()
    }

    #[tokio::test]
    async fn zero_and_excessive_limits_are_rejected_even_for_narrow_count_searches() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("one.txt"), "needle\nneedle\n").unwrap();
        let ctx = ToolContext::new(AppState::new(dir.path()));
        for limit in [0, 10001] {
            let result = GrepTool.call(json!({"pattern":"needle","path":"one.txt","output_mode":"count","head_limit":limit}), &ctx).await.unwrap();
            assert!(result.is_error);
            assert!(tool_text(&result).contains("1..=10000"));
        }
        let result = GrepTool
            .call(
                json!({"pattern":"needle","output_mode":"count","head_limit":1}),
                &ctx,
            )
            .await
            .unwrap();
        assert!(!result.is_error);
        assert!(tool_text(&result).contains("Found 2 total occurrences across 1 file."));
    }

    #[tokio::test]
    async fn ripgrep_pages_keep_only_requested_rows_and_count_unshown_records() {
        let cwd = Path::new("/repo");
        let mut input = grep_input_for_content();
        input.offset = Some(1);
        input.head_limit = Some(1);
        let content = collect_rg_page(
            &b"/repo/a.rs\x001:omitted\r\n/repo/b.rs\x002:selected\r\n/repo/c.rs\x003:\xff\n"[..],
            GrepOutputMode::Content,
            &input,
            cwd,
            cwd,
        )
        .await
        .unwrap();
        assert_eq!(
            content,
            "b.rs:2:selected\n\n[Showing results with pagination = limit: 1, offset: 1]"
        );

        input.output_mode = Some(GrepOutputMode::Count);
        let counts = collect_rg_page(
            &b"/repo/a.rs\x002\n/repo/b.rs\x003\n/repo/c.rs\x004\n"[..],
            GrepOutputMode::Count,
            &input,
            cwd,
            cwd,
        )
        .await
        .unwrap();
        assert!(counts.starts_with("b.rs:3\n\nFound 9 total occurrences across 3 files."));
    }

    #[tokio::test]
    async fn grep_content_paginates_a_single_file_with_many_matches() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("many.txt"),
            "needle matching line\n".repeat(9_000),
        )
        .unwrap();
        let ctx = ToolContext::new(AppState::new(dir.path()));
        let result = GrepTool
            .call(
                json!({
                    "pattern": "needle", "path": "many.txt", "output_mode": "content",
                    "head_limit": 2, "offset": 8_000
                }),
                &ctx,
            )
            .await
            .unwrap();
        let output = tool_text(&result);
        assert!(!result.is_error, "{output}");
        let expected = if crate::ripgrep::find_ripgrep().is_some() {
            "8001:needle matching line\n8002:needle matching line"
        } else {
            "many.txt:8001: needle matching line\nmany.txt:8002: needle matching line"
        };
        assert_eq!(
            output,
            format!("{expected}\n\n[Showing results with pagination = limit: 2, offset: 8000]")
        );
    }

    #[test]
    fn count_aggregate_survives_row_limit_and_empty_pages() {
        let mut input = grep_input_with_pattern("needle");
        input.head_limit = Some(1);
        let lines = vec!["one.txt:2".to_string(), "two.txt:3".to_string()];
        let page = format_count_results(lines.clone(), &input);
        assert!(page.contains("Found 5 total occurrences across 2 files."));
        assert!(page.contains("one.txt:2"));
        assert!(!page.contains("two.txt:3"));
        input.offset = Some(99);
        let empty_page = format_count_results(lines, &input);
        assert!(empty_page.contains("Found 5 total occurrences across 2 files."));
        assert!(!empty_page.contains("No matches found"));
    }

    #[test]
    fn broad_search_guard_rejects_unbounded_match_all_patterns() {
        let tmp = tempfile::tempdir().unwrap();
        for index in 0..=BROAD_SEARCH_FILE_LIMIT {
            std::fs::write(tmp.path().join(format!("file-{index:03}.txt")), "x\n").unwrap();
        }
        let cwd = tmp.path().to_path_buf();
        for pattern in ["", "   ", ".", ".+", ".*", "^", "$", r"\s", r"\s+"] {
            let mut input = grep_input_with_pattern(pattern);
            input.head_limit = Some(0);

            let message = unbounded_search_error(&input, &cwd, &cwd, None)
                .unwrap_or_else(|| panic!("expected broad-search guard for {pattern:?}"));

            assert!(message.contains("Refusing to run an unbounded grep"));
            assert!(message.contains("Preflight estimated"));
            assert!(message.contains("more than 500 files"));
            assert!(message.contains("path"));
            assert!(message.contains("type"));
            assert!(message.contains("glob"));
            assert!(message.contains("head_limit: 0"));
        }
    }

    #[test]
    fn broad_search_guard_allows_specific_patterns_and_scoped_searches() {
        let cwd = PathBuf::from("/repo");
        for pattern in ["TODO", "fn main", "error|warning"] {
            let mut input = grep_input_with_pattern(pattern);
            input.head_limit = Some(0);
            assert!(
                unbounded_search_error(&input, &cwd, &cwd, None).is_none(),
                "specific pattern should be allowed: {pattern}"
            );
        }

        let mut path_scoped = grep_input_with_pattern(".");
        path_scoped.path = Some("src".to_string());
        assert!(unbounded_search_error(&path_scoped, &cwd.join("src"), &cwd, None).is_none());

        let mut file_scoped = grep_input_with_pattern(".");
        file_scoped.path = Some("Cargo.toml".to_string());
        assert!(
            unbounded_search_error(&file_scoped, &cwd.join("Cargo.toml"), &cwd, None).is_none()
        );

        let mut type_scoped = grep_input_with_pattern(".");
        type_scoped.file_type = Some("rust".to_string());
        assert!(unbounded_search_error(&type_scoped, &cwd, &cwd, None).is_none());

        let mut glob_scoped = grep_input_with_pattern(".");
        glob_scoped.glob = Some("*.rs".to_string());
        assert!(unbounded_search_error(&glob_scoped, &cwd, &cwd, None).is_none());

        let tmp = tempfile::tempdir().unwrap();
        for index in 0..=BROAD_SEARCH_FILE_LIMIT {
            std::fs::write(tmp.path().join(format!("file-{index:03}.txt")), "x\n").unwrap();
        }
        let mut current_dir_path = grep_input_with_pattern(".");
        current_dir_path.path = Some(".".to_string());
        assert!(
            unbounded_search_error(&current_dir_path, &tmp.path().join("."), tmp.path(), None)
                .is_some()
        );
    }

    #[test]
    fn broad_search_guard_allows_small_unbounded_match_all_pattern() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("small.txt"), "tiny\n").unwrap();
        let input = grep_input_with_pattern(".");

        assert!(unbounded_search_error(&input, tmp.path(), tmp.path(), None).is_none());
    }

    #[tokio::test]
    async fn broad_search_checks_cancellation_before_reporting_preflight() {
        let workspace = tempfile::tempdir().unwrap();
        std::fs::File::create(workspace.path().join("large.txt"))
            .unwrap()
            .set_len(BROAD_SEARCH_BYTE_LIMIT + 1)
            .unwrap();
        let cancel = CancellationToken::new();
        cancel.cancel();
        let ctx = ToolContext::new(kcoder_state::AppState::new(workspace.path()))
            .with_abort_token(cancel);
        let result = GrepTool.call(json!({"pattern":"."}), &ctx).await.unwrap();
        assert!(result.is_error);
        assert!(tool_text(&result).contains("grep cancelled"));
    }

    #[test]
    fn expensive_search_guard_rejects_large_unbounded_specific_pattern() {
        let tmp = tempfile::tempdir().unwrap();
        for index in 0..=EXPENSIVE_SEARCH_FILE_LIMIT {
            std::fs::write(tmp.path().join(format!("file-{index:04}.txt")), "TODO\n").unwrap();
        }
        let input = grep_input_with_pattern("TODO");

        let message = unbounded_search_error(&input, tmp.path(), tmp.path(), None)
            .expect("large unbounded specific searches should be rejected before ripgrep");

        assert!(
            message.contains("Refusing to run an unbounded grep"),
            "{message}"
        );
        assert!(message.contains("more than 2000 files"), "{message}");
        assert!(message.contains("type: \"rust\""), "{message}");
    }

    #[test]
    fn expensive_search_guard_rejects_home_directory_unbounded_searches() {
        let input = grep_input_with_pattern("TODO");
        let home = dirs::home_dir().expect("the current user's home directory should be available");

        let message = unbounded_search_error(&input, &home, &home, None)
            .expect("home directory searches should be rejected without walking the tree");

        assert!(message.contains("home directory root"), "{message}");
        assert!(message.contains("type: \"rust\""), "{message}");
        assert!(!is_home_directory(Path::new(
            "/data/devuser/20260629_agent"
        )));
    }

    #[test]
    fn search_estimate_skips_generated_dirs_unless_they_are_explicit_root() {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("target");
        std::fs::create_dir_all(&target).unwrap();
        for index in 0..=EXPENSIVE_SEARCH_FILE_LIMIT {
            std::fs::write(target.join(format!("file-{index:04}.txt")), "TODO\n").unwrap();
        }
        std::fs::write(tmp.path().join("visible.txt"), "TODO\n").unwrap();

        let default_root = estimate_expensive_search_cost(tmp.path(), None);
        assert_eq!(default_root.files, 1);
        assert!(default_root.is_within_limit());

        let explicit_target_root = estimate_expensive_search_cost(&target, None);
        assert!(!explicit_target_root.is_within_limit());
        assert!(explicit_target_root.files > EXPENSIVE_SEARCH_FILE_LIMIT);
    }

    #[tokio::test]
    async fn grep_tool_allows_large_type_filtered_specific_search() {
        let tmp = tempfile::tempdir().unwrap();
        for index in 0..=EXPENSIVE_SEARCH_FILE_LIMIT {
            std::fs::write(tmp.path().join(format!("file-{index:04}.txt")), "TODO\n").unwrap();
        }
        std::fs::write(tmp.path().join("src.rs"), "fn target() {}\n").unwrap();

        let ctx = ToolContext::new(AppState::new(tmp.path()));
        let output = GrepTool
            .call(
                json!({ "pattern": "target", "type": "rust", "output_mode": "content" }),
                &ctx,
            )
            .await
            .unwrap();

        assert!(!output.is_error);
        assert!(tool_text(&output).contains("fn target()"));
    }

    #[tokio::test]
    async fn grep_tool_rejects_unbounded_dot_search_before_running_grep() {
        let tmp = tempfile::tempdir().unwrap();
        for index in 0..=BROAD_SEARCH_FILE_LIMIT {
            std::fs::write(
                tmp.path().join(format!("file-{index:03}.txt")),
                "fn main() {}\n",
            )
            .unwrap();
        }

        let ctx = ToolContext::new(AppState::new(tmp.path()));
        let output = GrepTool
            .call(json!({ "pattern": ".", "head_limit": 0 }), &ctx)
            .await
            .unwrap();

        assert!(output.is_error);
        let text = tool_text(&output);
        assert!(text.contains("head_limit must be in 1..=10000"), "{text}");
        assert!(text.contains("zero no longer requests unlimited"), "{text}");
    }

    #[tokio::test]
    async fn grep_tool_allows_small_unbounded_dot_search() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("src.rs"), "fn main() {}\n").unwrap();

        let ctx = ToolContext::new(AppState::new(tmp.path()));
        let output = GrepTool
            .call(json!({ "pattern": ".", "output_mode": "content" }), &ctx)
            .await
            .unwrap();

        assert!(!output.is_error);
        assert!(tool_text(&output).contains("fn main()"));
    }

    #[tokio::test]
    async fn grep_tool_allows_specific_unbounded_pattern() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("src.rs"), "TODO: tighten grep guard\n").unwrap();

        let ctx = ToolContext::new(AppState::new(tmp.path()));
        let output = GrepTool
            .call(json!({ "pattern": "TODO", "output_mode": "content" }), &ctx)
            .await
            .unwrap();

        assert!(!output.is_error);
        assert!(tool_text(&output).contains("TODO: tighten grep guard"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ripgrep_rejects_an_oversized_record_before_collecting_it() {
        let tmp = tempfile::tempdir().unwrap();
        let fake_rg = tmp.path().join("rg-fixture");
        crate::test_executable::write_executable(
            &fake_rg,
            "#!/bin/sh\nhead -c 2097152 /dev/zero | tr '\\000' x\nprintf '\\n'\n",
            0o700,
        );
        let ctx = ToolContext::new(AppState::new(tmp.path()));
        let output = run_ripgrep(&grep_input_for_content(), tmp.path(), &ctx, &fake_rg)
            .await
            .unwrap();
        assert!(
            output.is_error,
            "oversized process records must be rejected during reading"
        );
        assert!(tool_text(&output).contains("budget"));
    }

    #[cfg(unix)]
    fn python_rg_fixture(root: &Path, script: &str) -> PathBuf {
        let path = root.join("rg-fixture");
        crate::test_executable::write_executable(
            &path,
            format!("#!/usr/bin/python3\n{script}"),
            0o700,
        );
        path
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ripgrep_streams_dense_output_past_the_page_with_large_offsets_and_exact_counts() {
        for mode in [GrepOutputMode::Content, GrepOutputMode::Count] {
            let tmp = tempfile::tempdir().unwrap();
            let fake = python_rg_fixture(
                tmp.path(),
                r#"import os, sys
sys.stderr.buffer.write(b'x' * 1048576)
for i in range(600000):
    sys.stdout.buffer.write(f'p{i}\0{2 if "--count-matches" in sys.argv else str(i) + ":needle"}\n'.encode())
sys.stdout.buffer.flush()
with open('scan-finished', 'w') as f: f.write('complete')
"#,
            );
            let mut input = grep_input_for_content();
            input.output_mode = Some(mode);
            input.offset = Some(599999);
            input.head_limit = Some(1);
            let ctx = ToolContext::new(AppState::new(tmp.path()));
            let output = run_ripgrep(&input, tmp.path(), &ctx, &fake).await.unwrap();
            let text = tool_text(&output);
            assert!(!output.is_error, "{text}");
            assert!(text.contains("p599999:"), "{text}");
            assert!(text.len() < 512);
            assert!(
                tmp.path().join("scan-finished").exists(),
                "the permitted scan must complete beyond the retained page"
            );
            if mode == GrepOutputMode::Count {
                assert!(
                    text.contains("1200000 total occurrences across 600000 files"),
                    "{text}"
                );
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ripgrep_count_timeout_never_reports_a_partial_exact_total() {
        let tmp = tempfile::tempdir().unwrap();
        let fake = python_rg_fixture(
            tmp.path(),
            "import sys, time\nsys.stdout.buffer.write(b'p\\x005\\n'); sys.stdout.buffer.flush()\ntime.sleep(60)\n",
        );
        let mut input = grep_input_for_content();
        input.output_mode = Some(GrepOutputMode::Count);
        let ctx = ToolContext::new(AppState::new(tmp.path()));
        let output =
            run_ripgrep_with_timeout(&input, tmp.path(), &ctx, &fake, Duration::from_millis(100))
                .await
                .unwrap();
        assert!(output.is_error);
        assert!(!tool_text(&output).contains("total occurrence"));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn ripgrep_context_cancel_and_future_abort_stop_owned_children() {
        for abort_future in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let fake = python_rg_fixture(
                tmp.path(),
                r#"import os, subprocess, time
child = subprocess.Popen(['sleep', '60'])
with open('pids', 'w') as f: f.write(f'{os.getpid()} {child.pid}')
time.sleep(60)
"#,
            );
            let mut ctx = ToolContext::new(AppState::new(tmp.path()));
            let cancel = tokio_util::sync::CancellationToken::new();
            ctx.abort_token = Some(cancel.clone());
            let root = tmp.path().to_path_buf();
            let task = tokio::spawn(async move {
                run_ripgrep(&grep_input_for_content(), &root, &ctx, &fake).await
            });
            let pids: Vec<u32> = tokio::time::timeout(Duration::from_secs(15), async {
                loop {
                    if let Ok(text) = tokio::fs::read_to_string(tmp.path().join("pids")).await {
                        let pids: Vec<_> = text
                            .split_whitespace()
                            .filter_map(|pid| pid.parse::<u32>().ok())
                            .collect();
                        if pids.len() == 2 {
                            break pids;
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            if abort_future {
                task.abort();
                let _ = task.await;
            } else {
                cancel.cancel();
                let output = task.await.unwrap().unwrap();
                assert!(output.is_error);
                assert!(tool_text(&output).contains("cancelled"));
            }
            let running = |pid| {
                std::fs::read_to_string(format!("/proc/{pid}/stat"))
                    .ok()
                    .and_then(|s| {
                        s.rsplit_once(") ")
                            .map(|(_, fields)| !fields.starts_with('Z'))
                    })
                    .unwrap_or(false)
            };
            let stopped = tokio::time::timeout(Duration::from_secs(2), async {
                while pids.iter().any(|pid| running(*pid)) {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await;
            if stopped.is_err() {
                for pid in &pids {
                    unsafe {
                        libc::kill(*pid as libc::pid_t, libc::SIGKILL);
                    }
                }
            }
            assert!(stopped.is_ok(), "grep descendant survived: {pids:?}");
        }
    }

    #[tokio::test]
    async fn regex_fallback_streams_context_without_duplicates_and_counts_full_scan() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join("file.txt"),
            "one\nneedle needle needle\nthree\nneedle\nfive\n",
        )
        .unwrap();
        let mut input = grep_input_for_content();
        input.pattern = "needle".to_string();
        input.context = Some(1);
        let ctx = ToolContext::new(AppState::new(tmp.path()));
        let output = regex_fallback(&input, tmp.path(), &ctx).await.unwrap();
        let text = tool_text(&output);
        assert_eq!(text.lines().count(), 5, "{text}");
        assert_eq!(text.matches("file.txt:3:").count(), 1);
        input.output_mode = Some(GrepOutputMode::Count);
        input.offset = Some(99999);
        let output = regex_fallback(&input, tmp.path(), &ctx).await.unwrap();
        assert!(tool_text(&output).contains("4 total occurrences across 1 file"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ripgrep_runner_uses_clean_environment_and_session_cwd() {
        let tmp = tempfile::tempdir().unwrap();
        let fake_rg = PathBuf::from(
            std::env::var_os("KCODER_WORKSPACE_ROOT")
                .expect("Cargo 应提供当前 KCoder 工作区根目录"),
        )
        .join("crates/kcoder_tools/tests/fixtures/fake_rg_environment.sh");

        let ctx = ToolContext::new(AppState::new(tmp.path()));
        let output = run_ripgrep(&grep_input_for_content(), tmp.path(), &ctx, &fake_rg)
            .await
            .unwrap();

        let text = output
            .content
            .into_iter()
            .filter_map(|block| match block {
                kcoder_types::ContentBlock::Text { text } => Some(text),
                _ => None,
            })
            .collect::<String>();

        assert!(text.contains("home=unset"), "{text}");
        assert!(
            text.contains(&format!("pwd={}", tmp.path().display())),
            "{text}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ripgrep_runner_returns_tool_error_before_session_timeout() {
        let tmp = tempfile::tempdir().unwrap();
        let fake_rg = PathBuf::from(
            std::env::var_os("KCODER_WORKSPACE_ROOT")
                .expect("Cargo 应提供当前 KCoder 工作区根目录"),
        )
        .join("crates/kcoder_tools/tests/fixtures/fake_rg_slow.sh");

        let ctx = ToolContext::new(AppState::new(tmp.path()));
        let output = run_ripgrep_with_timeout(
            &grep_input_with_pattern("needle"),
            tmp.path(),
            &ctx,
            &fake_rg,
            Duration::from_millis(50),
        )
        .await
        .unwrap();

        assert!(output.is_error);
        let text = tool_text(&output);
        assert!(text.contains("grep stopped after 50 ms"), "{text}");
        assert!(text.contains("Use a narrower grep request"), "{text}");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn ripgrep_runner_keeps_required_windows_runtime_environment() {
        let tmp = tempfile::tempdir().unwrap();
        let fake_rg = tmp.path().join("rg.cmd");
        std::fs::write(
            &fake_rg,
            "@echo off\r\necho env.txt:1:root=%SystemRoot%,path=%PATH%\r\n",
        )
        .unwrap();

        let ctx = ToolContext::new(AppState::new(tmp.path()));
        let output = run_ripgrep(&grep_input_for_content(), tmp.path(), &ctx, &fake_rg)
            .await
            .unwrap();
        let text = tool_text(&output);

        let system_root = std::env::var("SystemRoot").unwrap();
        let path = std::env::var("PATH").unwrap();
        assert!(text.contains(&format!("root={system_root}")), "{text}");
        assert!(text.contains(&format!("path={path}")), "{text}");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn ripgrep_timeout_terminates_windows_wrapper_process_tree() {
        let tmp = tempfile::tempdir().unwrap();
        let fake_rg = tmp.path().join("rg.cmd");
        let pid_path = tmp.path().join("rg-child.pid");
        let escaped_pid_path = pid_path.display().to_string().replace('\'', "''");
        std::fs::write(
            &fake_rg,
            format!(
                "@echo off\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -Command \"\u{24}PID | Set-Content -LiteralPath '{escaped_pid_path}'; Start-Sleep -Seconds 60\"\r\n"
            ),
        )
        .unwrap();

        let ctx = ToolContext::new(AppState::new(tmp.path()));
        let output = run_ripgrep_with_timeout(
            &grep_input_with_pattern("needle"),
            tmp.path(),
            &ctx,
            &fake_rg,
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        assert!(output.is_error);
        assert!(
            tool_text(&output).contains("grep stopped after 5000 ms"),
            "{}",
            tool_text(&output)
        );

        let child_pid = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(text) = tokio::fs::read_to_string(&pid_path).await
                    && let Ok(pid) = text.trim().parse::<u32>()
                {
                    break pid;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("fake rg child did not publish its PID");

        let terminated = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let status = std::process::Command::new("powershell.exe")
                    .args([
                        "-NoLogo",
                        "-NoProfile",
                        "-NonInteractive",
                        "-Command",
                        &format!(
                            "if (Get-Process -Id {child_pid} -ErrorAction SilentlyContinue) {{ exit 1 }}"
                        ),
                    ])
                    .status()
                    .unwrap();
                if status.success() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .is_ok();

        if !terminated {
            let _ = std::process::Command::new("taskkill.exe")
                .args(["/PID", &child_pid.to_string(), "/T", "/F"])
                .status();
        }
        assert!(
            terminated,
            "timed-out ripgrep wrapper left child PID {child_pid} running"
        );
    }

    #[tokio::test]
    async fn grep_tool_preserves_unicode_paths_patterns_and_content() {
        if which::which("rg").is_err() {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let unicode_dir = tmp.path().join("目录 昆仑");
        std::fs::create_dir(&unicode_dir).unwrap();
        std::fs::write(unicode_dir.join("功能 你好.txt"), "前缀\n昆仑匹配内容\n").unwrap();

        let ctx = ToolContext::new(AppState::new(tmp.path()));
        let output = GrepTool
            .call(
                json!({
                    "pattern": "昆仑匹配",
                    "path": unicode_dir,
                    "output_mode": "content"
                }),
                &ctx,
            )
            .await
            .unwrap();
        let text = tool_text(&output);

        assert!(!output.is_error, "{text}");
        assert!(text.contains("功能 你好.txt"), "{text}");
        assert!(text.contains("昆仑匹配内容"), "{text}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn grep_tool_preserves_colon_digit_sequences_in_file_names() {
        if which::which("rg").is_err() {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("weird:5:part.rs");
        std::fs::write(&file, "first\nneedle:99:value\n").unwrap();

        let ctx = ToolContext::new(AppState::new(tmp.path()));
        let output = GrepTool
            .call(
                json!({
                    "pattern": "needle",
                    "output_mode": "content"
                }),
                &ctx,
            )
            .await
            .unwrap();
        let text = tool_text(&output);

        assert!(!output.is_error, "{text}");
        assert!(text.contains("weird:5:part.rs:2:needle:99:value"), "{text}");
    }

    #[tokio::test]
    async fn regex_fallback_rejects_oversized_line_before_building_all_results() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("huge.txt"), "x".repeat(2097152)).unwrap();
        let input = grep_input_for_content();
        let ctx = ToolContext::new(AppState::new(tmp.path()));
        let output = regex_fallback(&input, tmp.path(), &ctx).await.unwrap();
        assert!(output.is_error, "fallback must enforce its reading budget");
        assert!(tool_text(&output).contains("budget"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ripgrep_nul_path_boundary_preserves_newline_in_file_names() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("line\nbreak:5.txt"), "needle\n").unwrap();
        let ctx = ToolContext::new(AppState::new(tmp.path()));
        for mode in ["content", "count", "files_with_matches"] {
            let output = GrepTool
                .call(json!({"pattern":"needle", "output_mode":mode}), &ctx)
                .await
                .unwrap();
            assert!(!output.is_error, "{}", tool_text(&output));
            assert!(
                tool_text(&output).contains("line\nbreak:5.txt"),
                "{}",
                tool_text(&output)
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn regex_fallback_does_not_read_symlinked_file_targets() {
        use std::os::unix::fs::symlink;

        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().join("base");
        let outside = tmp.path().join("outside.txt");
        std::fs::create_dir(&base).unwrap();
        std::fs::write(&outside, "sandbox escape marker").unwrap();
        symlink(&outside, base.join("linked.txt")).unwrap();
        let input: GrepInput = serde_json::from_value(json!({
            "pattern": "sandbox escape marker",
            "output_mode": "content"
        }))
        .unwrap();
        let ctx = ToolContext::new(AppState::new(&base));

        let output = regex_fallback(&input, &base, &ctx).await.unwrap();
        let text = tool_text(&output);

        assert!(!text.contains("sandbox escape marker"), "{text}");
        assert!(!text.contains("linked.txt"), "{text}");
    }
}

#[cfg(test)]
mod context_alias_tests {
    use super::*;
    #[test]
    fn advertises_only_canonical_context() {
        let schema = GrepTool.input_schema();
        assert!(schema["properties"].get("context").is_some());
        assert!(schema["properties"].get("-C").is_none());
        let input: GrepInput =
            serde_json::from_value(serde_json::json!({"pattern":"x", "-C":2})).unwrap();
        assert_eq!(input.context_flag, Some(2));
    }
    #[tokio::test]
    async fn conflicting_aliases_fail_before_search() {
        let ctx = ToolContext::new(kcoder_state::AppState::new("/nonexistent"));
        assert!(matches!(
            GrepTool
                .call(
                    serde_json::json!({"pattern":"x", "context":1, "-C":2}),
                    &ctx
                )
                .await,
            Err(ToolError::InvalidInput(_))
        ));
    }
}
