//! `glob` through a host-installed group workspace capability.
//!
//! One verified capability inventory below the base replaces ripgrep and the pathname
//! walker. The default scan tier is the only one available: the capability bounds an
//! inventory to its own entry and depth ceilings, so `expanded`/`large` are refused
//! instead of pretending a larger scan ran. Results are sorted newest first by the
//! modification time the inventory verified, then by path, like the ordinary search.
//! Ignore files are not consulted; VCS and generated directories are pruned by the scan
//! before descent, like the ordinary exclusions. Sorting and formatting run on the
//! worker inside the call deadline.
use super::{
    DEFAULT_GLOB_LIMIT, GENERATED_DIRECTORIES_TO_EXCLUDE, GlobInput, GlobOutputMode,
    GlobScanBudget, VCS_DIRECTORIES_TO_EXCLUDE, is_top_level_search_root,
};
use crate::group_chat::workspace_read::WorkspaceReadCapability;
use crate::group_chat::workspace_tools::{
    self as strict, OutputBound,
    search::{self, Exclusions},
};
use crate::{ToolContext, ToolError, ToolOutput};

use std::time::Duration;

/// One deadline for the whole strict glob, including inventory verification.
const STRICT_GLOB_DURATION: Duration = Duration::from_secs(10);
/// Path cap of the only strict scan tier.
const STRICT_GLOB_MAX_RESULTS: usize = 100;

/// Every result, including early refusals, is bounded as a whole.
pub(super) async fn glob(
    capability: &WorkspaceReadCapability,
    input: &GlobInput,
    ctx: &ToolContext,
) -> Result<ToolOutput, ToolError> {
    let bound = OutputBound::of(ctx);
    run(capability, input, ctx)
        .await
        .map(|output| bound.output(output))
}

async fn run(
    capability: &WorkspaceReadCapability,
    input: &GlobInput,
    ctx: &ToolContext,
) -> Result<ToolOutput, ToolError> {
    if input.scan_budget != GlobScanBudget::Default {
        return Ok(ToolOutput::error(format!(
            "The `{}` glob scan budget is not available in a group workspace: the workspace inventory is bounded to the default tier. Use the default budget with a narrower `path`.",
            input.scan_budget.as_str()
        )));
    }
    let output_mode = input.output_mode.unwrap_or_default();
    let limit = input.limit.unwrap_or(DEFAULT_GLOB_LIMIT);
    if output_mode == GlobOutputMode::Paths && limit > STRICT_GLOB_MAX_RESULTS {
        return Ok(ToolOutput::error(format!(
            "Requested glob limit {limit} exceeds the group workspace result cap of {STRICT_GLOB_MAX_RESULTS}. Use a smaller `limit` or a narrower `path`/`pattern`."
        )));
    }
    let base = strict::parse_model_path(capability, input.path.as_deref().unwrap_or(""))?;
    let matcher = globset::GlobBuilder::new(&input.pattern)
        .case_insensitive(input.ignore_case)
        .build()
        .map_err(|e| ToolError::InvalidInput(format!("invalid glob pattern: {e}")))?
        .compile_matcher();
    if is_top_level_search_root(&capability.root_path().join(base.to_path_buf())) {
        return Ok(ToolOutput::error(
            "Refusing a default glob scan over a top-level directory. Narrow `path` to a concrete project/subdirectory of the group workspace.",
        ));
    }
    let bound = OutputBound::of(ctx);
    strict::run_blocking(ctx, STRICT_GLOB_DURATION, move |worker| {
        let exclusions = Exclusions {
            always: VCS_DIRECTORIES_TO_EXCLUDE,
            generated: GENERATED_DIRECTORIES_TO_EXCLUDE,
        };
        let inventory = match search::inventory(worker, &base, &exclusions, &|relative| {
            matcher.is_match(relative)
        }) {
            Ok(inventory) => inventory,
            Err(error) => return strict::failure("glob", error),
        };
        let output = render(inventory, output_mode, limit);
        // Nothing is published once the call was cancelled or its deadline passed.
        match worker.poll() {
            Ok(()) => Ok(bound.output(output)),
            Err(error) => strict::failure("glob", error),
        }
    })
    .await?
}

fn render(
    mut inventory: search::Inventory,
    output_mode: GlobOutputMode,
    limit: usize,
) -> ToolOutput {
    let complete = inventory.coverage.is_complete();
    let total = inventory.files.len();
    let text = if output_mode == GlobOutputMode::Count {
        let mut text =
            format!("matched_files: {total}\ncomplete: {complete}\nscan_budget: default");
        if !complete {
            text.push_str(&format!(
                "\ncount_note: lower bound; {}. Narrow `path` or `pattern` and retry for a complete count.",
                inventory.coverage.describe()
            ));
        }
        text
    } else {
        // Newest first, then by path, using the verified stamps.
        inventory.files.sort_by(|a, b| {
            b.modified
                .cmp(&a.modified)
                .then_with(|| a.text.cmp(&b.text))
        });
        let shown = inventory
            .files
            .iter()
            .take(limit)
            .map(|file| file.text.as_str())
            .collect::<Vec<_>>();
        let mut text = if shown.is_empty() {
            if complete {
                "No files matched.".to_string()
            } else {
                "No files matched in the covered part of the group workspace inventory.".to_string()
            }
        } else if total > shown.len() {
            format!(
                "Matched {total} files (showing first {} sorted by modification time; results truncated):\n{}",
                shown.len(),
                shown.join("\n")
            )
        } else {
            format!(
                "Matched {total} files sorted by modification time:\n{}",
                shown.join("\n")
            )
        };
        if !complete {
            text.push_str(&format!(
                "\n\n[Partial results: {}. The result set is not complete. Narrow `path` and retry.]",
                inventory.coverage.describe()
            ));
        }
        text
    };
    if complete {
        ToolOutput::text(text)
    } else {
        ToolOutput::error(text)
    }
}
