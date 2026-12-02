//! Strict-mode plumbing shared by the actual `read`, `glob` and `grep` builtins.
//!
//! When a [`ToolContext`] carries a [`WorkspaceReadCapability`], those builtins keep
//! their registered identity and schema but execute through this module instead of
//! pathname APIs, ripgrep or PDF subprocesses:
//!
//! - Model paths are parsed before any normalization: relative text is parsed against
//!   the bound root (not the session cwd), absolute text goes through the capability's
//!   strict converter, and `~`, `..`, platform prefixes and outside absolute paths are
//!   input errors. Nothing is canonicalized, joined and reopened.
//! - Every filesystem call runs on one blocking worker enrolled in the context's
//!   [`scope::WorkspaceIoScope`], with one deadline for the whole tool call and a
//!   cancellation token derived from the turn's abort token, so cancellation reaches
//!   the running operation between bounded system calls. The awaiting future waits for
//!   the worker before reporting cancellation, so its descriptors are closed when the
//!   call settles. When the awaiting future itself is dropped (an outer timeout), a
//!   guard cancels the token and the scope keeps observing the worker until it really
//!   returns; one system call the kernel keeps blocked cannot be interrupted, so the
//!   host uses `close_and_drain` and treats an unfinished drain as unresolved.
//! - Output is bounded without spilling to a file, so a strict call never creates
//!   files in the workspace or session directories.
//! - Errors are content-free: they never echo a rejected outside path, link target or
//!   bytes. Only a real sandbox refusal is `ToolError::SandboxDenied`; capability
//!   refusals are ordinary tool errors.
pub(crate) mod scope;
pub(crate) mod search;
#[cfg(test)]
mod tests;

use super::workspace_read::{
    MAX_WORKSPACE_OPERATION_DURATION, PathRejection, ReadControl, WorkspaceReadCapability,
    WorkspaceReadError, WorkspaceRelativePath,
};
use crate::{ToolContext, ToolError, ToolOutput};
use std::path::Path;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/// Retained output ceiling of one strict call when the context has no smaller cap.
pub(crate) const STRICT_MAX_OUTPUT_BYTES: usize = 256 * 1024;

/// Parse model path text without touching the filesystem or the session cwd.
pub(crate) fn parse_model_path(
    capability: &WorkspaceReadCapability,
    text: &str,
) -> Result<WorkspaceRelativePath, ToolError> {
    let parsed = if Path::new(text).is_absolute() {
        capability.relative_from_absolute(Path::new(text))
    } else {
        WorkspaceRelativePath::parse(text)
    };
    parsed.map_err(|error| ToolError::InvalidInput(path_message(error)))
}

fn path_message(error: WorkspaceReadError) -> String {
    let reason = match error {
        WorkspaceReadError::InvalidPath(PathRejection::ParentTraversal) => "`..` is not accepted",
        WorkspaceReadError::InvalidPath(PathRejection::HomeExpansion) => {
            "`~` home paths are not expanded"
        }
        WorkspaceReadError::InvalidPath(PathRejection::OutsideWorkspace) => {
            "an absolute path must be canonical and below the group workspace root"
        }
        WorkspaceReadError::InvalidPath(PathRejection::TooLong) => "the path is too long",
        WorkspaceReadError::InvalidPath(PathRejection::PlatformPrefix) => {
            "platform path prefixes are not accepted"
        }
        _ => "the path has an invalid component",
    };
    format!(
        "path is not a group workspace path: {reason}. Use a path relative to the group workspace root, or an absolute path below it."
    )
}

/// Exact `/`-joined UTF-8 text of a relative path, or `None` when a component is not
/// UTF-8. Lossy text would relabel a name as a different valid path, so callers treat
/// `None` as unsupported coverage instead.
pub(crate) fn exact_text(path: &WorkspaceRelativePath) -> Option<String> {
    let mut text = String::new();
    for (index, component) in path.components().enumerate() {
        if index > 0 {
            text.push('/');
        }
        text.push_str(component.to_str()?);
    }
    Some(text)
}

/// Absolute display text under the host-supplied root, for messages and evidence.
pub(crate) fn absolute_display(
    capability: &WorkspaceReadCapability,
    path: &WorkspaceRelativePath,
) -> String {
    capability
        .root_path()
        .join(path.to_path_buf())
        .display()
        .to_string()
}

/// Ceiling for every model-visible text block of one strict call, copied out of the
/// context so the worker can apply it. It never spills to a file.
#[derive(Clone, Copy, Debug)]
pub(crate) struct OutputBound {
    cap: usize,
    head: usize,
    tail: usize,
}

/// Notice used when the cap is too small for the ordinary truncation marker.
const SHORT_MARKER: &str = "\n[truncated]";
/// Smallest cap that uses the ordinary truncation marker.
const ORDINARY_MARKER_MIN_CAP: usize = 1024;

impl OutputBound {
    /// The context cap when set, never above [`STRICT_MAX_OUTPUT_BYTES`].
    pub(crate) fn of(ctx: &ToolContext) -> Self {
        let cap = match ctx.max_output_bytes {
            0 => STRICT_MAX_OUTPUT_BYTES,
            cap => cap.min(STRICT_MAX_OUTPUT_BYTES),
        };
        Self {
            cap,
            head: ctx.output_head_bytes,
            tail: ctx.output_tail_bytes,
        }
    }

    pub(crate) fn fits(&self, text: &str) -> bool {
        text.len() <= self.cap
    }

    /// The whole text when it fits; otherwise a truncation that is itself at most the
    /// cap and says it was truncated.
    pub(crate) fn apply(&self, text: &str) -> String {
        if self.fits(text) {
            return text.to_string();
        }
        // Large caps keep the ordinary head/tail marker; small ones would spend the
        // whole cap on that marker, so they keep a head and a short notice instead.
        if self.cap >= ORDINARY_MARKER_MIN_CAP {
            let head = self.head.min(self.cap * 3 / 5);
            let tail = self.tail.min(self.cap - head);
            let ordinary = crate::truncate::truncate_text(text, self.cap, head, tail).text;
            if ordinary.len() <= self.cap {
                return ordinary;
            }
        }
        // The cap is smaller than the ordinary marker: keep a head and a short notice,
        // or only as much of the notice as fits.
        match self.cap.checked_sub(SHORT_MARKER.len()) {
            Some(room) => {
                let mut end = room.min(text.len());
                while !text.is_char_boundary(end) {
                    end -= 1;
                }
                format!("{}{SHORT_MARKER}", &text[..end])
            }
            None => SHORT_MARKER[SHORT_MARKER.len() - self.cap..].to_string(),
        }
    }

    /// Bound every text block of `output`; image payloads keep their own limits.
    pub(crate) fn output(&self, mut output: ToolOutput) -> ToolOutput {
        for block in &mut output.content {
            if let kcoder_types::ContentBlock::Text { text } = block
                && !self.fits(text)
            {
                *text = self.apply(text);
            }
        }
        output
    }
}

/// The worker side of one strict call: the capability, the call's cancellation token
/// and its single deadline.
pub(crate) struct Worker {
    pub(crate) capability: WorkspaceReadCapability,
    cancel: CancellationToken,
    deadline: Instant,
}

impl Worker {
    /// Control for one capability operation, bounded by the remaining call time.
    pub(crate) fn control(&self) -> Result<ReadControl<'_>, WorkspaceReadError> {
        self.poll()?;
        let remaining = self
            .deadline
            .saturating_duration_since(Instant::now())
            .min(MAX_WORKSPACE_OPERATION_DURATION);
        if remaining.is_zero() {
            return Err(WorkspaceReadError::TimedOut);
        }
        ReadControl::new()
            .with_cancellation(&self.cancel)
            .with_timeout(remaining)
    }

    pub(crate) fn poll(&self) -> Result<(), WorkspaceReadError> {
        if self.cancel.is_cancelled() {
            return Err(WorkspaceReadError::Cancelled);
        }
        if Instant::now() >= self.deadline {
            return Err(WorkspaceReadError::TimedOut);
        }
        Ok(())
    }
}

/// Cancel the worker token when the awaiting future is dropped.
struct CancelOnDrop(CancellationToken);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

/// Run `work` on a blocking worker owned by the context's [`WorkspaceIoScope`], with
/// one deadline of `budget`.
///
/// The work is enrolled before it is queued and its enrollment is owned by the
/// blocking closure, so the scope observes it until it actually finishes even when
/// this future is dropped. Turn cancellation or a scope close cancels the worker
/// token; this future then waits for the worker to return, so its handles are closed
/// before it returns [`ToolError::Aborted`].
pub(crate) async fn run_blocking<T, F>(
    ctx: &ToolContext,
    budget: Duration,
    work: F,
) -> Result<T, ToolError>
where
    T: Send + 'static,
    F: FnOnce(&Worker) -> T + Send + 'static,
{
    let Some((capability, scope)) = ctx.group_workspace_parts() else {
        return Err(ToolError::Execution(
            "group workspace read boundary is not installed".to_string(),
        ));
    };
    if ctx.is_aborted() {
        return Err(ToolError::Aborted);
    }
    // A child of the turn token: turn cancellation reaches the worker even while this
    // future is not polled, and cancelling it never cancels the turn or a peer.
    let cancel = ctx
        .abort_token
        .as_ref()
        .map_or_else(CancellationToken::new, CancellationToken::child_token);
    let enrollment = scope.enroll(&cancel).map_err(|closed| {
        ToolError::Execution(format!("{closed}; no new group workspace work is accepted"))
    })?;
    let _guard = CancelOnDrop(cancel.clone());
    let worker = Worker {
        capability: capability.clone(),
        cancel: cancel.clone(),
        deadline: Instant::now() + budget.min(MAX_WORKSPACE_OPERATION_DURATION),
    };
    let mut handle = tokio::task::spawn_blocking(move || {
        // Declared first so it is dropped last, after the worker and everything the
        // work opened, including during a panic unwind or when the closure never runs.
        let _enrollment = enrollment;
        let worker = worker;
        work(&worker)
    });
    let joined = tokio::select! {
        biased;
        joined = &mut handle => joined,
        _ = cancel.cancelled() => {
            // Wait for the worker so its descriptors are released before settling.
            let _ = (&mut handle).await;
            return Err(ToolError::Aborted);
        }
    };
    let value =
        joined.map_err(|_| ToolError::Execution("group workspace worker failed".to_string()))?;
    if cancel.is_cancelled() {
        return Err(ToolError::Aborted);
    }
    Ok(value)
}

/// Map a capability failure of `action` to a content-free tool result.
pub(crate) fn failure(action: &str, error: WorkspaceReadError) -> Result<ToolOutput, ToolError> {
    use WorkspaceReadError as E;
    let detail = match error {
        E::Cancelled => return Err(ToolError::Aborted),
        E::InvalidPath(_) => return Err(ToolError::InvalidInput(path_message(error))),
        E::UnsupportedPlatform
        | E::NamespaceUnverifiable
        | E::InvalidRoot(_)
        | E::InvalidDeniedPath { .. }
        | E::TooManyDeniedPaths
        | E::InvalidLimits(_) => {
            return Err(ToolError::Execution(format!(
                "{action} cannot run: the group workspace read boundary is unavailable ({error})"
            )));
        }
        E::Io(_) => {
            return Err(ToolError::Execution(format!("{action} failed: {error}")));
        }
        E::TimedOut => format!(
            "{action} stopped at the group workspace deadline before completing; no complete result is available. Narrow the path and retry."
        ),
        E::Changed | E::RootChanged => format!(
            "{action} stopped: {error}. No result is returned for content that changed while it was observed; retry when the workspace is stable."
        ),
        _ => format!("{action}: {error}"),
    };
    Ok(ToolOutput::error(detail))
}
