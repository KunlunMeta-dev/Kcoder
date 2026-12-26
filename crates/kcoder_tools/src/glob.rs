use crate::{Tool, ToolContext, ToolError, ToolOutput, parse_input};
use async_trait::async_trait;
use globset::Glob;
use kcoder_file_search::glob::{
    GlobMatch, GlobScanError, GlobScanLimits, GlobScanRequest, GlobScanResult, ScanStop, scan_glob,
    to_relative_path,
};
use kcoder_file_search::{GENERATED_DIRECTORIES_TO_EXCLUDE, VCS_DIRECTORIES_TO_EXCLUDE};
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::Value;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::Command;
use tokio::task::spawn_blocking;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;
use tracing::debug;

use crate::process::configure_isolated_process_environment;

mod strict;
use kcoder_tool_input::{GLOB_BUDGET_GUIDANCE, GLOB_PATH_GUIDANCE};

/// Find files matching a glob pattern.
#[derive(Debug, Default)]
pub struct GlobTool;

#[derive(Debug, Clone, Copy, Deserialize, JsonSchema, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum GlobOutputMode {
    /// Return matching paths.
    #[default]
    Paths,
    /// Count matching files only.
    Count,
}

#[derive(Debug, Clone, Copy, Deserialize, JsonSchema, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum GlobScanBudget {
    /// Standard project search.
    #[default]
    Default,
    /// Larger scoped search.
    Expanded,
    /// Largest scoped search.
    Large,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct GlobInput {
    /// Filesystem glob pattern such as `src/**/*.rs` or `**/*.test.ts`.
    pub pattern: String,
    /// Match filename case insensitively, for example both .txt and .TXT.
    #[serde(default)]
    pub ignore_case: bool,
    /// Existing project/subdirectory to search. Omit only when cwd is the intended project; avoid home and drive roots.
    pub path: Option<String>,
    /// Positive path limit: default budget <=100, expanded <=500, large <=2000. Omit for 100.
    /// Model-facing searches reject zero because an unbounded result set is not responsive.
    #[schemars(range(min = 1, max = 2000))]
    pub limit: Option<usize>,
    /// Output mode. `paths` returns paths by default; `count` returns only the total
    /// matching-file count. Count mode ignores `limit` but still observes scan budgets, timeouts, and cancellation.
    pub output_mode: Option<GlobOutputMode>,
    /// default: 100 paths; expanded: 500; large: 2000. Larger tiers require an explicit scoped path other than cwd or its ancestors.
    #[serde(default)]
    pub scan_budget: GlobScanBudget,
}

impl GlobScanBudget {
    fn limits(self) -> GlobScanLimits {
        match self {
            Self::Default => GlobScanLimits {
                max_entries: 50_000,
                max_duration: Duration::from_secs(2),
                max_results: 100,
            },
            Self::Expanded => GlobScanLimits {
                max_entries: 500_000,
                max_duration: Duration::from_secs(10),
                max_results: 500,
            },
            Self::Large => GlobScanLimits {
                max_entries: 5_000_000,
                max_duration: Duration::from_secs(30),
                max_results: 2_000,
            },
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Expanded => "expanded",
            Self::Large => "large",
        }
    }
}

const DEFAULT_GLOB_LIMIT: usize = 100;
const RIPGREP_GLOB_TIMEOUT: Duration = Duration::from_secs(20);
fn glob_limit_error(limit: usize, budget: GlobScanBudget, max_results: usize) -> String {
    if budget == GlobScanBudget::Large {
        return format!(
            "Requested glob limit {} exceeds the maximum `{}` scan budget result cap of {}. Set `limit` to {} or lower, or narrow `path`/`pattern`; unbounded glob results are disabled.",
            limit,
            budget.as_str(),
            max_results,
            max_results,
        );
    }

    let next_budget = match budget {
        GlobScanBudget::Default => GlobScanBudget::Expanded,
        GlobScanBudget::Expanded => GlobScanBudget::Large,
        GlobScanBudget::Large => unreachable!("large budget handled above"),
    };
    format!(
        "Requested glob limit {} exceeds the `{}` scan budget result cap of {}. Retry with `scan_budget: \"{}\"` and an explicit narrow `path`, or use a smaller `limit`.",
        limit,
        budget.as_str(),
        max_results,
        next_budget.as_str(),
    )
}

#[async_trait]
impl Tool for GlobTool {
    fn name(&self) -> String {
        "glob".to_string()
    }

    fn description(&self) -> String {
        "Find files by glob (e.g. **/*.rs) relative to path (default cwd). Set path explicitly to inspect KCoder runtime data. \
         Root policy: scan_budget=default refuses filesystem/drive roots (/ or C:/), the current user's home and on Unix direct children of / (/home, /tmp, /data). A narrow pattern, small limit or count mode does not exempt these roots. This limit says nothing about access or file existence. \
         Narrow path to the relevant project/subdirectory. Expanded/large require an explicit path other than cwd or its ancestors. Changing scan_budget alone cannot override a refused root. \
         output_mode=paths returns paths sorted by modification time; count reports matched_files and complete. Path caps are default=100, expanded=500, large=2000; limit defaults to 100, must be positive when supplied and does not raise the scan budget. Without ripgrep a broad default scan may also be refused by fallback preflight. \
         Check complete and truncation notices before treating results as exhaustive. No files matched is valid, including trees containing only directories. Windows paths may use forward slashes."
            .to_string()
    }

    fn input_schema_is_stable(&self) -> bool {
        true
    }

    fn input_schema(&self) -> Value {
        let mut schema = crate::clean_schema(schemars::schema_for!(GlobInput));
        schema["properties"]["path"]["description"] = Value::String(GLOB_PATH_GUIDANCE.into());
        schema["properties"]["scan_budget"]["description"] =
            Value::String(GLOB_BUDGET_GUIDANCE.into());
        schema
    }

    fn is_read_only(&self) -> bool {
        true
    }

    fn is_concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    async fn call(&self, input: Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        if ctx.is_aborted() {
            return Err(ToolError::Aborted);
        }

        let input: GlobInput = parse_input(&input)?;
        if input.limit.is_some_and(|limit| limit == 0 || limit > 2000) {
            return Ok(ToolOutput::error(
                "Unbounded glob results are disabled. limit must be in 1..=2000; use a positive limit or omit it. Count mode ignores a valid positive limit and reports the full scan count.",
            ));
        }
        // A host-installed group workspace boundary owns every filesystem access of this call.
        if let Some(capability) = ctx.group_workspace_read() {
            return strict::glob(capability, &input, ctx).await;
        }
        let base = input
            .path
            .as_ref()
            .map(|p| resolve_path(p, &ctx.state.cwd()))
            .unwrap_or_else(|| ctx.state.cwd());

        if let Some(sandbox) = &ctx.sandbox {
            sandbox
                .check_path(&base, false)
                .map_err(ToolError::Execution)?;
        }

        debug!(
            "glob pattern_chars={} under {:?} with scan_budget={}",
            input.pattern.chars().count(),
            base,
            input.scan_budget.as_str()
        );

        let Ok(metadata) = base.metadata() else {
            return Ok(ToolOutput::error(format!(
                "Directory does not exist: {}",
                base.display()
            )));
        };
        if !metadata.is_dir() {
            return Ok(ToolOutput::error(format!(
                "Path is not a directory: {}",
                base.display()
            )));
        }

        // Validate the pattern before starting a worker so invalid input fails quickly.
        Glob::new(&input.pattern)
            .map_err(|e| ToolError::InvalidInput(format!("invalid glob pattern: {}", e)))?;

        let limits = input.scan_budget.limits();
        let output_mode = input.output_mode.unwrap_or_default();
        let result_limit = match output_mode {
            GlobOutputMode::Count => 0,
            GlobOutputMode::Paths => match input.limit {
                Some(0) => {
                    return Ok(ToolOutput::error(
                        "Unbounded glob results are disabled. Set a positive `limit` and, if needed, retry with `scan_budget: \"expanded\"` or `scan_budget: \"large\"` plus an explicit `path`.",
                    ));
                }
                Some(limit) if limit > limits.max_results => {
                    return Ok(ToolOutput::error(glob_limit_error(
                        limit,
                        input.scan_budget,
                        limits.max_results,
                    )));
                }
                Some(limit) => limit,
                None => DEFAULT_GLOB_LIMIT,
            },
        };

        if input.scan_budget != GlobScanBudget::Default
            && !path_provides_narrow_scope(&input, &base, &ctx.state.cwd())
        {
            return Ok(ToolOutput::error(format!(
                "The `{}` glob scan budget requires an explicit path that is neither the current working directory nor one of its ancestors after normalization. Choose a concrete project/subdirectory; changing only the budget or using path=\".\" does not satisfy this rule.",
                input.scan_budget.as_str(),
            )));
        }

        if input.scan_budget == GlobScanBudget::Default && is_top_level_search_root(&base) {
            return Ok(ToolOutput::error(format!(
                "Refusing a default glob scan over top-level directory `{}`. Narrow `path` to a concrete project/subdirectory. Expanded/large are accepted only with an explicit path that is neither cwd nor its ancestor; if this refused root is cwd or an ancestor, changing only scan_budget will also be refused. A narrower pattern, smaller limit, or count mode does not bypass this root check.",
                base.display(),
            )));
        }

        // The rg search reads limit + 1 records to detect truncation instead of
        // performing a complete directory pre-scan. This prevents large workspaces
        // from exhausting the preflight budget and being mislabeled as too broad.
        // Use the Rust fallback below only when rg is unavailable.
        if let Some(rg_path) = crate::ripgrep::find_ripgrep() {
            return run_ripgrep_glob(
                &input,
                &base,
                ctx,
                &rg_path,
                result_limit,
                output_mode,
                limits,
            )
            .await;
        }

        let pattern = input.pattern.clone();
        let cwd = ctx.state.cwd();
        let abort_token = ctx.abort_token.clone();
        let scan_budget = input.scan_budget;
        let skip_generated = !path_contains_named_dir(&base, GENERATED_DIRECTORIES_TO_EXCLUDE);
        let worker_cancel = CancellationToken::new();
        let _worker_cancel_guard = CancelOnDrop(worker_cancel.clone());
        let scan = spawn_blocking(move || {
            scan_glob(GlobScanRequest {
                base,
                cwd,
                pattern,
                ignore_case: input.ignore_case,
                result_limit,
                default_budget: scan_budget == GlobScanBudget::Default,
                limits,
                skip_generated,
                abort_token,
                worker_cancel,
            })
        });

        let scan = tokio::select! {
            biased;
            _ = ctx.cancelled() => return Err(ToolError::Aborted),
            result = scan => result.map_err(|error| {
                ToolError::Execution(format!("glob worker failed: {}", error))
            })?,
        };

        let scan = match scan {
            Ok(scan) => scan,
            Err(GlobScanError::Aborted) => return Err(ToolError::Aborted),
            Err(error) => return Ok(ToolOutput::error(error.to_string())),
        };

        let output = if output_mode == GlobOutputMode::Count {
            format_scan_count_output(scan, scan_budget)
        } else {
            format_scan_output(scan, scan_budget, result_limit)
        };
        if output.truncated {
            Ok(ToolOutput::error(ctx.truncate(&output.text)))
        } else {
            Ok(ToolOutput::text(ctx.truncate(&output.text)))
        }
    }
}

async fn run_ripgrep_glob(
    input: &GlobInput,
    base: &Path,
    ctx: &ToolContext,
    rg_path: &Path,
    result_limit: usize,
    output_mode: GlobOutputMode,
    limits: GlobScanLimits,
) -> Result<ToolOutput, ToolError> {
    let cwd = ctx.state.cwd();
    let mut command = Command::new(rg_path);
    command.arg("--no-config").arg("--files").arg("--hidden");
    // Positive --glob overrides ignore files in rg. Filter the already
    // ignore-aware stream instead, retaining the existing time and count caps.
    let matcher = globset::GlobBuilder::new(&input.pattern)
        .case_insensitive(input.ignore_case)
        .literal_separator(true)
        .build()
        .map_err(|error| ToolError::InvalidInput(error.to_string()))?
        .compile_matcher();
    let path_pattern = input.pattern.contains('/');

    for directory in VCS_DIRECTORIES_TO_EXCLUDE {
        command
            .arg(format!("--glob=!{directory}"))
            .arg(format!("--glob=!{directory}/**"));
    }
    if !path_contains_named_dir(base, GENERATED_DIRECTORIES_TO_EXCLUDE) {
        for directory in GENERATED_DIRECTORIES_TO_EXCLUDE {
            command
                .arg(format!("--glob=!{directory}"))
                .arg(format!("--glob=!{directory}/**"));
        }
    }

    for pattern in kcoder_file_search::runtime_exclusion_globs(base) {
        command.arg(format!("--glob={pattern}"));
    }
    command.arg("--").arg(base);
    configure_isolated_process_environment(&mut command, &cwd);
    command
        .current_dir(&cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    command.process_group(0);

    let mut child = command
        .spawn()
        .map_err(|error| ToolError::Execution(format!("failed to run rg for glob: {error}")))?;
    let guard = child
        .id()
        .map(GlobProcessTreeTerminator::new)
        .ok_or_else(|| {
            ToolError::Execution("rg process did not expose a process id".to_string())
        })?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| ToolError::Execution("rg glob stdout was not captured".to_string()))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| ToolError::Execution("rg glob stderr was not captured".to_string()))?;
    let stderr_task = tokio::spawn(async move {
        let mut bytes = Vec::new();
        let mut reader = BufReader::new(stderr);
        let _ = reader.read_to_end(&mut bytes).await;
        bytes
    });

    let timeout_limit = if output_mode == GlobOutputMode::Count {
        RIPGREP_GLOB_TIMEOUT.min(limits.max_duration)
    } else {
        RIPGREP_GLOB_TIMEOUT
    };
    let scan = timeout(timeout_limit, async {
        let mut lines = BufReader::new(stdout).lines();
        let mut matches = Vec::with_capacity(result_limit.saturating_add(1));
        let mut total_matches = 0usize;
        let mut truncated = false;

        loop {
            let line = tokio::select! {
                biased;
                _ = ctx.cancelled() => return Err(ToolError::Aborted),
                line = lines.next_line() => line.map_err(|error| {
                    ToolError::Execution(format!("failed to read rg glob output: {error}"))
                })?,
            };
            let Some(line) = line else { break };
            if line.is_empty() {
                continue;
            }
            let candidate = Path::new(&line);
            let relative = candidate.strip_prefix(base).unwrap_or(candidate);
            let matched = if path_pattern {
                matcher.is_match(relative)
            } else {
                relative
                    .file_name()
                    .is_some_and(|name| matcher.is_match(Path::new(name)))
            };
            if !matched {
                continue;
            }
            total_matches = total_matches.saturating_add(1);
            if output_mode == GlobOutputMode::Count {
                if total_matches > limits.max_entries {
                    truncated = true;
                    break;
                }
                continue;
            }
            let path = PathBuf::from(&line);
            let absolute = if path.is_absolute() {
                path
            } else {
                cwd.join(path)
            };
            matches.push(GlobMatch {
                path: to_relative_path(&absolute, &cwd, base),
                modified: absolute
                    .metadata()
                    .ok()
                    .and_then(|metadata| metadata.modified().ok())
                    .unwrap_or(SystemTime::UNIX_EPOCH),
            });
            if matches.len() > result_limit {
                truncated = true;
                break;
            }
        }

        if truncated {
            return Ok((matches, true, total_matches));
        }

        let status = child
            .wait()
            .await
            .map_err(|error| ToolError::Execution(format!("failed to wait for rg: {error}")))?;
        let stderr = stderr_task.await.unwrap_or_default();
        if !status.success() && status.code() != Some(1) {
            let message = String::from_utf8_lossy(&stderr).trim().to_string();
            if status.code() == Some(2) {
                return Err(ToolError::InvalidInput(if message.is_empty() {
                    format!("invalid glob pattern: {}", input.pattern)
                } else {
                    format!("invalid glob pattern: {message}")
                }));
            }
            return Err(ToolError::Execution(format!(
                "ripgrep failed with status {status}: {message}"
            )));
        }
        Ok((matches, false, total_matches))
    })
    .await;

    let (mut matches, truncated, total_matches) = match scan {
        Ok(result) => result?,
        Err(_) => {
            return Ok(ToolOutput::error(format!(
                "glob stopped after {} ms while ripgrep searched `{}`. Narrow `path` or `pattern` and retry.",
                timeout_limit.as_millis(),
                base.display(),
            )));
        }
    };

    // Terminate rg after reading limit + 1 records; dropping the guard kills the entire process group.
    if truncated {
        drop(guard);
    } else {
        guard.disarm();
    }

    if output_mode == GlobOutputMode::Count {
        return Ok(ToolOutput::text(format_ripgrep_count_output(
            total_matches,
            truncated,
            input.scan_budget,
            limits.max_entries,
        )));
    }

    matches.sort_by(|a, b| {
        b.modified
            .cmp(&a.modified)
            .then_with(|| a.path.cmp(&b.path))
    });
    if truncated {
        matches.truncate(result_limit);
    }
    let mut text = if matches.is_empty() {
        "No files found".to_string()
    } else {
        matches
            .iter()
            .map(|item| item.path.as_str())
            .collect::<Vec<_>>()
            .join("\n")
    };
    if truncated {
        text.push_str(&format!(
            "\n\n(Results are truncated: showing first {} results. Consider using a more specific path or pattern.)",
            result_limit
        ));
    }
    Ok(ToolOutput::text(ctx.truncate(&text)))
}

struct GlobProcessTreeTerminator {
    pid: u32,
    armed: bool,
}

impl GlobProcessTreeTerminator {
    fn new(pid: u32) -> Self {
        Self { pid, armed: true }
    }

    fn disarm(mut self) {
        self.armed = false;
    }

    fn terminate(&mut self) {
        if !self.armed {
            return;
        }
        self.armed = false;
        #[cfg(unix)]
        unsafe {
            let pid = self.pid as libc::pid_t;
            if libc::kill(-pid, libc::SIGKILL) != 0 {
                let _ = libc::kill(pid, libc::SIGKILL);
            }
        }
        #[cfg(windows)]
        {
            let _ = std::process::Command::new("taskkill.exe")
                .args(["/PID", &self.pid.to_string(), "/T", "/F"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }
}

impl Drop for GlobProcessTreeTerminator {
    fn drop(&mut self) {
        self.terminate();
    }
}

/// Ask a still-running worker to exit promptly when an outer timeout drops the calling future.
struct CancelOnDrop(CancellationToken);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

fn format_scan_output(
    result: GlobScanResult,
    budget: GlobScanBudget,
    result_limit: usize,
) -> FormattedGlobOutput {
    let visible_paths = result
        .matches
        .iter()
        .map(|item| item.path.as_str())
        .collect::<Vec<_>>();
    let mut text = if visible_paths.is_empty() {
        "No files matched.".to_string()
    } else if result.total_matches > visible_paths.len() {
        format!(
            "Matched {} files (showing first {} sorted by modification time; results truncated):\n{}",
            result.total_matches,
            visible_paths.len(),
            visible_paths.join("\n")
        )
    } else {
        format!(
            "Matched {} files sorted by modification time:\n{}",
            visible_paths.len(),
            visible_paths.join("\n")
        )
    };

    if let Some(stop) = result.stopped {
        let reason = match stop {
            ScanStop::EntryLimit => format!("{} entries", result.scanned_entries),
            ScanStop::TimeLimit => format!("{} ms", result.elapsed.as_millis()),
        };
        text.push_str(&format!(
            "\n\n[Partial results: `{}` scan budget stopped after {}. The result set is not complete. Narrow `path` or retry with a larger `scan_budget`; keep `limit` at or below {}.]",
            budget.as_str(),
            reason,
            result_limit,
        ));
    }

    FormattedGlobOutput {
        text,
        truncated: result.stopped.is_some(),
    }
}

fn format_scan_count_output(result: GlobScanResult, budget: GlobScanBudget) -> FormattedGlobOutput {
    let complete = result.stopped.is_none();
    let mut text = format!(
        "matched_files: {}\ncomplete: {}\nscan_budget: {}",
        result.total_matches,
        complete,
        budget.as_str(),
    );
    if let Some(stop) = result.stopped {
        let reason = match stop {
            ScanStop::EntryLimit => format!("{} entries", result.scanned_entries),
            ScanStop::TimeLimit => format!("{} ms", result.elapsed.as_millis()),
        };
        text.push_str(&format!(
            "\ncount_note: lower bound; scan stopped after {}. Narrow `path` or `pattern` and retry for a complete count.",
            reason,
        ));
    }
    FormattedGlobOutput {
        text,
        truncated: !complete,
    }
}

fn format_ripgrep_count_output(
    matched_files: usize,
    truncated: bool,
    budget: GlobScanBudget,
    max_entries: usize,
) -> String {
    let mut text = format!(
        "matched_files: {}\ncomplete: {}\nscan_budget: {}",
        matched_files,
        !truncated,
        budget.as_str(),
    );
    if truncated {
        text.push_str(&format!(
            "\ncount_note: lower bound; rg output exceeded the `{}` scan entry budget. Narrow `path` or `pattern` and retry for a complete count.",
            max_entries,
        ));
    }
    text
}

struct FormattedGlobOutput {
    text: String,
    truncated: bool,
}

fn path_provides_narrow_scope(input: &GlobInput, base: &Path, cwd: &Path) -> bool {
    input
        .path
        .as_deref()
        .is_some_and(|path| !path.trim().is_empty())
        && {
            let base = normalize_path_lexically(base);
            let cwd = normalize_path_lexically(cwd);
            base != cwd && !cwd.starts_with(&base)
        }
}

fn is_top_level_search_root(path: &Path) -> bool {
    let normalized = normalize_path_lexically(path);
    if dirs::home_dir().is_some_and(|home| normalize_path_lexically(&home) == normalized) {
        return true;
    }
    match normalized.parent() {
        None => true,
        Some(parent) => parent.as_os_str().is_empty() || parent == Path::new("/"),
    }
}

fn path_contains_named_dir(path: &Path, names: &[&str]) -> bool {
    path.components().any(|component| match component {
        Component::Normal(name) => name.to_str().is_some_and(|name| names.contains(&name)),
        _ => false,
    })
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

fn resolve_path(path: &str, cwd: &Path) -> PathBuf {
    let p = PathBuf::from(path);
    if p.is_absolute() { p } else { cwd.join(p) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kcoder_state::AppState;
    use tokio_util::sync::CancellationToken;

    fn make_file_tree(root: &Path, count: usize) {
        for index in 0..count {
            std::fs::write(root.join(format!("file-{index:05}.rs")), "").unwrap();
        }
    }

    #[test]
    fn top_level_search_roots_are_rejected_by_default() {
        let home = dirs::home_dir().expect("home directory should be available");
        assert!(is_top_level_search_root(&home));
        assert!(!is_top_level_search_root(&home.join("project")));

        #[cfg(unix)]
        {
            assert!(is_top_level_search_root(Path::new("/")));
            assert!(is_top_level_search_root(Path::new("/root")));
            assert!(!is_top_level_search_root(Path::new("/root/project")));
        }
    }

    #[tokio::test]
    async fn workspace_discovery_excludes_runtime_data_but_keeps_project_sources() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for path in [
            ".kcoder/sessions/one/hidden.txt",
            "nested/.kcoder/sessions/two/hidden.txt",
            ".kcoder/tool-results/hidden.txt",
            ".kcoder/settings.json.lock",
            ".kcoder/credentials.json",
            ".kcoder/settings.json",
            ".kcoder/skills/local/SKILL.md",
            "source/sessions/ordinary.txt",
        ] {
            let target = root.join(path);
            std::fs::create_dir_all(target.parent().unwrap()).unwrap();
            std::fs::write(target, "trace-marker").unwrap();
        }
        let ctx = ToolContext::new(AppState::new(root));
        for output in [
            GlobTool
                .call(serde_json::json!({"pattern":"**/*"}), &ctx)
                .await
                .unwrap(),
            crate::grep::GrepTool
                .call(
                    serde_json::json!({"pattern":"trace-marker","glob":"**/*"}),
                    &ctx,
                )
                .await
                .unwrap(),
        ] {
            let kcoder_types::ContentBlock::Text { text } = &output.content[0] else {
                panic!("expected file names");
            };
            for path in ["ordinary.txt", "SKILL.md", "settings.json"] {
                assert!(text.contains(path), "missing {path} in {text}");
            }
            for path in ["hidden.txt", "settings.json.lock", "credentials.json"] {
                assert!(!text.contains(path), "unexpected {path} in {text}");
            }
        }
        let output = GlobTool
            .call(
                serde_json::json!({"path":".kcoder/sessions","pattern":"**/*"}),
                &ctx,
            )
            .await
            .unwrap();
        assert!(
            matches!(&output.content[0], kcoder_types::ContentBlock::Text{text} if text.contains("hidden.txt"))
        );
    }

    #[tokio::test]
    async fn count_ignores_positive_limit_but_rejects_zero() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("one.txt"), "one").unwrap();
        std::fs::write(dir.path().join("two.txt"), "two").unwrap();
        let ctx = ToolContext::new(AppState::new(dir.path()));
        let count = GlobTool
            .call(
                serde_json::json!({"pattern":"*.txt","output_mode":"count","limit":1}),
                &ctx,
            )
            .await
            .unwrap();
        assert!(!count.is_error);
        let kcoder_types::ContentBlock::Text { text } = &count.content[0] else {
            panic!("text count");
        };
        assert!(text.contains("matched_files: 2"), "{text}");
        assert!(text.contains("complete: true"), "{text}");
        let invalid = GlobTool
            .call(
                serde_json::json!({"pattern":"*.txt","output_mode":"count","limit":0}),
                &ctx,
            )
            .await
            .unwrap();
        assert!(invalid.is_error);
    }

    #[tokio::test]
    async fn expanded_budget_requires_an_explicit_narrow_path() {
        let tmp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(AppState::new(tmp.path()));
        let output = GlobTool
            .call(
                serde_json::json!({
                    "pattern": "**/*",
                    "scan_budget": "expanded",
                    "limit": 100
                }),
                &ctx,
            )
            .await
            .unwrap();

        assert!(output.is_error);
        let text = match &output.content[0] {
            kcoder_types::ContentBlock::Text { text } => text,
            _ => panic!("expected text output"),
        };
        assert!(text.contains("requires an explicit path"));
    }

    #[tokio::test]
    async fn glob_worker_stops_when_cancelled() {
        let tmp = tempfile::tempdir().unwrap();
        make_file_tree(tmp.path(), 5_000);
        let token = CancellationToken::new();
        let ctx = ToolContext::new(AppState::new(tmp.path())).with_abort_token(token.clone());
        let input = serde_json::json!({
            "pattern": "**/*",
            "limit": 100
        });
        let mut call = std::pin::pin!(GlobTool.call(input, &ctx));

        // Cancel only after the call has started and suspended. A yield-based
        // trigger raced the scan and could arrive after it had finished.
        assert!(
            futures::poll!(call.as_mut()).is_pending(),
            "the scan must still be running when cancellation arrives"
        );
        token.cancel();
        let result = call.await;

        assert!(matches!(result, Err(ToolError::Aborted)));
    }

    #[tokio::test]
    async fn zero_limit_is_rejected_before_scanning() {
        let tmp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(AppState::new(tmp.path()));
        let output = GlobTool
            .call(serde_json::json!({ "pattern": "**/*", "limit": 0 }), &ctx)
            .await
            .unwrap();

        assert!(output.is_error);
        let text = match &output.content[0] {
            kcoder_types::ContentBlock::Text { text } => text,
            _ => panic!("expected text output"),
        };
        assert!(text.contains("Unbounded glob results are disabled"));
    }

    #[test]
    fn large_budget_limit_error_does_not_suggest_unavailable_budget() {
        let text = glob_limit_error(20_000, GlobScanBudget::Large, 2_000);

        assert!(text.contains("maximum `large` scan budget result cap of 2000"));
        assert!(text.contains("Set `limit` to 2000 or lower"));
        assert!(!text.contains("larger `scan_budget`"));
    }

    #[test]
    fn smaller_budgets_point_to_the_next_available_budget() {
        let default_text = glob_limit_error(500, GlobScanBudget::Default, 100);
        let expanded_text = glob_limit_error(2_000, GlobScanBudget::Expanded, 500);

        assert!(default_text.contains("scan_budget: \"expanded\""));
        assert!(expanded_text.contains("scan_budget: \"large\""));
    }
}
