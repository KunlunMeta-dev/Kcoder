//! `grep` through a host-installed group workspace capability.
//!
//! The search base is classified through the capability, directories are inventoried
//! with one verified scan that prunes VCS and generated directories before descent, and
//! every eligible file is read as a verified snapshot, which rechecks the current deny
//! rules independently of the inventory. No ripgrep, walker, `File::open` or path
//! metadata is used. Matching is byte-faithful and follows ripgrep's counting rules (see
//! [`matcher`]); output keeps the ordinary row shapes (`path:N:text` for matches,
//! `path:N-text` for context, `--` between context groups) and the same bounded
//! [`GrepPage`]. Files containing NUL bytes are skipped as binary and ignore files are
//! not consulted.
//!
//! One deadline bounds the whole search, including matching, rendering and paging,
//! which poll it cooperatively and once more before publication. Attempted reads and
//! their reserved bytes are budgeted whether a read succeeds or not; a budget, the
//! deadline, an unreadable eligible file or an incomplete inventory makes the result
//! explicitly partial, and count mode then reports no total at all.
mod matcher;

use super::{
    BROAD_SEARCH_BYTE_LIMIT, BROAD_SEARCH_FILE_LIMIT, GENERATED_DIRECTORIES_TO_EXCLUDE, GrepInput,
    GrepOutputMode, VCS_DIRECTORIES_TO_EXCLUDE, broad_pattern_reason, has_type_or_glob_filter,
    split_glob_patterns,
};
use crate::group_chat::workspace_read::{
    MAX_WORKSPACE_READ_BYTES, ReadLimits, WorkspaceEntryKind, WorkspaceReadCapability,
    WorkspaceReadError, WorkspaceRelativePath,
};
use crate::group_chat::workspace_tools::{
    self as strict, OutputBound, Worker,
    search::{self, Candidate, Coverage, Exclusions},
};
use crate::{ToolContext, ToolError, ToolOutput, parse_input};
use globset::{Glob, GlobSet, GlobSetBuilder};
use kcoder_file_search::grep::GrepPage;
use matcher::{Matcher, Render, Stop, Syntax};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// One deadline for the whole strict search.
const STRICT_GREP_DURATION: Duration = Duration::from_secs(20);
/// Read attempts, successful or not, one strict search may make.
pub(super) const STRICT_GREP_MAX_FILES: usize = 5_000;
/// Aggregate bytes one strict search may reserve for reads, successful or not.
pub(super) const STRICT_GREP_MAX_BYTES: u64 = 64 * 1024 * 1024;
const MAX_PATTERN_BYTES: usize = 4096;
const REGEX_SIZE_LIMIT: usize = 4 * 1024 * 1024;
const REGEX_DFA_SIZE_LIMIT: usize = 8 * 1024 * 1024;
const REGEX_NEST_LIMIT: u32 = 64;

/// Ripgrep type names supported in strict mode, as filename globs.
const TYPES: &[(&str, &[&str])] = &[
    ("c", &["*.c", "*.h"]),
    (
        "cpp",
        &[
            "*.cpp", "*.cc", "*.cxx", "*.hpp", "*.hh", "*.hxx", "*.h", "*.inl",
        ],
    ),
    ("css", &["*.css", "*.scss"]),
    ("go", &["*.go"]),
    ("html", &["*.html", "*.htm"]),
    ("java", &["*.java"]),
    ("js", &["*.js", "*.jsx", "*.mjs", "*.cjs", "*.vue"]),
    ("json", &["*.json"]),
    ("kotlin", &["*.kt", "*.kts"]),
    ("markdown", &["*.md", "*.markdown", "*.mdx"]),
    ("md", &["*.md", "*.markdown", "*.mdx"]),
    ("py", &["*.py", "*.pyi"]),
    ("python", &["*.py", "*.pyi"]),
    ("ruby", &["*.rb"]),
    ("rust", &["*.rs"]),
    ("sh", &["*.sh", "*.bash", "*.zsh"]),
    ("swift", &["*.swift"]),
    ("toml", &["*.toml"]),
    ("ts", &["*.ts", "*.tsx", "*.mts", "*.cts"]),
    ("txt", &["*.txt"]),
    ("yaml", &["*.yaml", "*.yml"]),
];

/// Filename filters of one request, evaluated on exact UTF-8 relative paths.
struct Filters {
    types: Option<GlobSet>,
    include_name: GlobSet,
    include_path: GlobSet,
    has_include: bool,
    exclude: GlobSet,
}

impl Filters {
    fn new(input: &GrepInput) -> Result<Self, ToolError> {
        let invalid = |e: globset::Error| ToolError::InvalidInput(format!("invalid glob: {e}"));
        let types = match input.file_type.as_deref().map(str::trim) {
            None | Some("") => None,
            Some(name) => {
                let globs = TYPES
                    .iter()
                    .find(|(known, _)| *known == name)
                    .map(|(_, globs)| *globs)
                    .ok_or_else(|| {
                        ToolError::InvalidInput(format!(
                            "type `{name}` is not supported in a group workspace; supported types: {}. Use the glob filter instead.",
                            TYPES.iter().map(|(known, _)| *known).collect::<Vec<_>>().join(", ")
                        ))
                    })?;
                let mut set = GlobSetBuilder::new();
                for glob in globs {
                    set.add(Glob::new(glob).map_err(invalid)?);
                }
                Some(set.build().map_err(invalid)?)
            }
        };
        let (mut name, mut path, mut exclude) = (
            GlobSetBuilder::new(),
            GlobSetBuilder::new(),
            GlobSetBuilder::new(),
        );
        let mut has_include = false;
        for pattern in input
            .glob
            .as_deref()
            .map(split_glob_patterns)
            .unwrap_or_default()
        {
            if let Some(negated) = pattern.strip_prefix('!') {
                exclude.add(Glob::new(negated.trim_end_matches('/')).map_err(invalid)?);
            } else if pattern.contains('/') {
                has_include = true;
                path.add(Glob::new(pattern.trim_start_matches('/')).map_err(invalid)?);
            } else {
                has_include = true;
                name.add(Glob::new(pattern).map_err(invalid)?);
            }
        }
        Ok(Self {
            types,
            include_name: name.build().map_err(invalid)?,
            include_path: path.build().map_err(invalid)?,
            has_include,
            exclude: exclude.build().map_err(invalid)?,
        })
    }

    fn eligible(&self, relative: &str) -> bool {
        let name = relative.rsplit('/').next().unwrap_or(relative);
        if self
            .types
            .as_ref()
            .is_some_and(|types| !types.is_match(name))
        {
            return false;
        }
        // An exclusion matching any component (a directory or the file) removes it.
        if relative
            .split('/')
            .any(|component| self.exclude.is_match(component))
            || self.exclude.is_match(relative)
        {
            return false;
        }
        !self.has_include
            || self.include_name.is_match(name)
            || self.include_path.is_match(relative)
    }
}

/// Everything the worker needs, owned so it can move to the blocking thread.
struct Request {
    raw: Value,
    root: PathBuf,
    base: WorkspaceRelativePath,
    filters: Filters,
    matcher: Matcher,
    render: Render,
    broad: Option<&'static str>,
    bound: OutputBound,
}

/// Every result, including early refusals, is bounded as a whole.
pub(super) async fn grep(
    capability: &WorkspaceReadCapability,
    raw: &Value,
    input: &GrepInput,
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
    input: &GrepInput,
    ctx: &ToolContext,
    bound: OutputBound,
) -> Result<ToolOutput, ToolError> {
    if input.pattern.len() > MAX_PATTERN_BYTES {
        return Err(ToolError::InvalidInput(format!(
            "pattern exceeds {MAX_PATTERN_BYTES} bytes in a group workspace"
        )));
    }
    let matcher = Matcher::new(
        &input.pattern,
        &Syntax {
            case_insensitive: input.case_insensitive.unwrap_or(false),
            multiline: input.multiline.unwrap_or(false),
            size_limit: REGEX_SIZE_LIMIT,
            dfa_size_limit: REGEX_DFA_SIZE_LIMIT,
            nest_limit: REGEX_NEST_LIMIT,
        },
    )
    .map_err(|e| ToolError::InvalidInput(format!("invalid regex: {e}")))?;
    let filters = Filters::new(input)?;
    let base = strict::parse_model_path(capability, input.path.as_deref().unwrap_or(""))?;
    let scoped = has_type_or_glob_filter(input) || !base.is_root();
    let context = input.context.or(input.context_flag).unwrap_or(0);
    let request = Request {
        raw: raw.clone(),
        root: capability.root_path().to_path_buf(),
        broad: (!scoped)
            .then(|| broad_pattern_reason(&input.pattern))
            .flatten(),
        base,
        filters,
        matcher,
        render: Render {
            mode: input
                .output_mode
                .unwrap_or(GrepOutputMode::FilesWithMatches),
            line_numbers: input.line_numbers.unwrap_or(true),
            before: input.before_context.unwrap_or(context),
            after: input.after_context.unwrap_or(context),
            with_filename: true,
        },
        bound,
    };
    strict::run_blocking(ctx, STRICT_GREP_DURATION, move |worker| {
        let output = match search_all(worker, &request) {
            Ok(output) => output,
            Err(error) => return strict::failure("grep", error),
        };
        // Nothing is published once the call was cancelled or its deadline passed.
        match worker.poll() {
            Ok(()) => Ok(request.bound.output(output)),
            Err(error) => strict::failure("grep", error),
        }
    })
    .await?
}

/// Inventory or classify the base, then read and match every eligible file.
fn search_all(worker: &Worker, request: &Request) -> Result<ToolOutput, WorkspaceReadError> {
    let base = &request.base;
    let identity = worker
        .capability
        .entry_identity(base, &mut worker.control()?)?;
    let (files, mut coverage) = match identity.kind {
        WorkspaceEntryKind::File => {
            let text = strict::exact_text(base).ok_or(WorkspaceReadError::NotFound)?;
            // An explicit file is searched regardless of filename filters, like ripgrep.
            let file = Candidate {
                path: base.clone(),
                text,
                len: identity.len,
                modified: search::system_time(Some(identity.modified)),
            };
            (vec![file], Coverage::default())
        }
        WorkspaceEntryKind::Directory => {
            let exclusions = Exclusions {
                always: VCS_DIRECTORIES_TO_EXCLUDE,
                generated: GENERATED_DIRECTORIES_TO_EXCLUDE,
            };
            let inventory = search::inventory(worker, base, &exclusions, &|relative| {
                request.filters.eligible(relative)
            })?;
            (inventory.files, inventory.coverage)
        }
        WorkspaceEntryKind::Link => return Err(WorkspaceReadError::Link),
        WorkspaceEntryKind::MultiplyLinkedFile => return Err(WorkspaceReadError::MultiplyLinked),
        WorkspaceEntryKind::MountPoint => return Err(WorkspaceReadError::MountBoundary),
        WorkspaceEntryKind::Special | WorkspaceEntryKind::Unavailable => {
            return Err(WorkspaceReadError::SpecialFile);
        }
    };
    if let Some(reason) = request.broad {
        let bytes = files
            .iter()
            .fold(0u64, |total, file| total.saturating_add(file.len));
        if files.len() > BROAD_SEARCH_FILE_LIMIT || bytes > BROAD_SEARCH_BYTE_LIMIT {
            return Ok(ToolOutput::error(format!(
                "Refusing to run an unbounded grep because {reason}. The group workspace inventory has {} eligible files over {bytes} bytes. Narrow `path`, add a `type` or `glob` filter, or use a more specific `pattern`.",
                files.len()
            )));
        }
    }
    // The page borrows its request, so the worker owns a re-parsed copy; it already
    // parsed successfully once on the calling side.
    let input: GrepInput = parse_input(&request.raw)
        .map_err(|_| WorkspaceReadError::Io(std::io::ErrorKind::InvalidInput))?;
    let root: &Path = &request.root;
    let render = Render {
        with_filename: identity.kind != WorkspaceEntryKind::File,
        ..request.render
    };
    let mut page = GrepPage::new(&input, root, root);
    let poll = || worker.poll();
    let mut reserved = 0u64;
    let mut attempts = 0usize;
    let mut emitted_group = false;
    for file in &files {
        match worker.poll() {
            Err(WorkspaceReadError::TimedOut) => {
                coverage.deadline_after = Some(attempts);
                break;
            }
            other => other?,
        }
        if attempts >= STRICT_GREP_MAX_FILES {
            coverage.budget = Some("read-attempt budget");
            break;
        }
        if file.len > MAX_WORKSPACE_READ_BYTES {
            coverage.unreadable += 1;
            continue;
        }
        // Reserve the inventory length before reading; a file that grew past it is
        // refused as changed instead of consuming more of the budget.
        let reserve = file.len.max(1);
        if reserve > STRICT_GREP_MAX_BYTES.saturating_sub(reserved) {
            coverage.budget = Some("aggregate byte budget");
            break;
        }
        reserved = reserved.saturating_add(reserve);
        attempts += 1;
        let read = worker.control().and_then(|mut control| {
            worker
                .capability
                .read_file(&file.path, ReadLimits::new(reserve)?, &mut control)
        });
        let snapshot = match read {
            Ok(snapshot) => snapshot,
            Err(WorkspaceReadError::TimedOut) => {
                coverage.deadline_after = Some(attempts - 1);
                break;
            }
            Err(
                error @ (WorkspaceReadError::Cancelled
                | WorkspaceReadError::RootChanged
                | WorkspaceReadError::NamespaceUnverifiable
                | WorkspaceReadError::DenyRuleUnverifiable),
            ) => return Err(error),
            Err(_) => {
                coverage.unreadable += 1;
                continue;
            }
        };
        let modified = search::system_time(Some(snapshot.identity().modified));
        match matcher::search_file(
            snapshot.bytes(),
            &file.text,
            modified,
            &request.matcher,
            &render,
            &mut page,
            &mut emitted_group,
            &poll,
        ) {
            Ok(()) => {}
            Err(Stop::Poll(WorkspaceReadError::TimedOut)) => {
                // The file was not fully matched, so it is not covered.
                coverage.deadline_after = Some(attempts - 1);
                break;
            }
            Err(Stop::Poll(error)) => return Err(error),
            Err(Stop::Output) => {
                coverage.budget = Some("retained output budget");
                break;
            }
        }
    }
    worker.poll()?;
    let empty = page.is_empty();
    let text = page.finish();
    if coverage.is_complete() {
        return Ok(ToolOutput::text(text));
    }
    let reasons = coverage.describe();
    let text = if request.render.mode == GrepOutputMode::Count {
        format!(
            "grep count requires a complete eligible scan, but {reasons}. No exact total is available; narrow `path`, `glob` or `type` and retry."
        )
    } else if empty {
        format!(
            "No matches in the searched portion of the group workspace. The search was incomplete: {reasons}. This does not establish that no match exists."
        )
    } else {
        format!(
            "{text}\n\n[Incomplete group workspace search: {reasons}. Results cover only the searched portion.]"
        )
    };
    Ok(ToolOutput::error(text))
}
