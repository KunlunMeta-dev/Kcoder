//! Host-only evidence extraction within the strict tool I/O owner.
use super::{
    workspace_read::{PathRejection, ReadLimits, WorkspaceReadError, WorkspaceRelativePath},
    workspace_tools::{Worker, run_blocking},
};
use crate::ToolContext;
use kcoder_types::group_chat::{
    EvidenceFailureReason as Failure, GROUP_MAX_EVIDENCE_EXCERPT_LINES, UnverifiedEvidenceRef,
    VerifiedEvidenceExcerpt,
};
use regex::RegexSet;
use sha2::{Digest, Sha256};
use std::{path::Path, sync::OnceLock, time::Duration};

// The entire file must fit so credential checks also see lines outside the quote.
const MAX_SOURCE_BYTES: u64 = 1024 * 1024;
const MAX_EXCERPT_BYTES: usize = 8 * 1024;

/// The exact path used by verification, for the host's permission check.
pub fn group_evidence_relative_path(
    context: &ToolContext,
    reference: &UnverifiedEvidenceRef,
) -> Result<WorkspaceRelativePath, Failure> {
    let capability = context.group_workspace_read().ok_or(Failure::ReadDenied)?;
    let path = Path::new(&reference.path);
    if path.is_absolute() {
        capability.relative_from_absolute(path)
    } else {
        WorkspaceRelativePath::parse(path)
    }
    .map_err(read_failure)
}

/// Read a member reference through the capability and I/O scope installed in the
/// call context. The caller must enforce its tool and input permission policy.
pub async fn verify_workspace_evidence(
    context: &ToolContext,
    reference: UnverifiedEvidenceRef,
    budget: Duration,
) -> Result<VerifiedEvidenceExcerpt, Failure> {
    let path = group_evidence_relative_path(context, &reference)?;
    if path.is_root() {
        return Err(Failure::ReadDenied);
    }
    if path
        .components()
        .any(|part| credential_path(&part.to_string_lossy()))
    {
        return Err(Failure::ReadDenied);
    }
    let count = reference
        .end_line
        .checked_sub(reference.start_line)
        .and_then(|n| n.checked_add(1))
        .filter(|_| reference.start_line != 0)
        .ok_or(Failure::LineRangeInvalid)?;
    if count > GROUP_MAX_EVIDENCE_EXCERPT_LINES {
        return Err(Failure::TooLong);
    }
    run_blocking(context, budget, move |worker| {
        extract(worker, &path, reference, count)
    })
    .await
    .map_err(|_| Failure::ReadDenied)?
}

fn extract(
    worker: &Worker,
    path: &WorkspaceRelativePath,
    reference: UnverifiedEvidenceRef,
    count: u32,
) -> Result<VerifiedEvidenceExcerpt, Failure> {
    let limits = ReadLimits::new(MAX_SOURCE_BYTES).map_err(read_failure)?;
    let snapshot = worker
        .control()
        .and_then(|mut control| worker.capability.read_file(path, limits, &mut control))
        .map_err(read_failure)?;
    let text = std::str::from_utf8(snapshot.bytes()).map_err(|_| Failure::ReadDenied)?;
    if text
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
        || credential_patterns().is_match(text)
    {
        return Err(Failure::ReadDenied);
    }
    let mut lines = text
        .split_inclusive('\n')
        .skip((reference.start_line - 1) as usize);
    let mut excerpt = String::new();
    for _ in 0..count {
        let line = lines.next().ok_or(Failure::LineRangeInvalid)?;
        if line.len() > MAX_EXCERPT_BYTES - excerpt.len() {
            return Err(Failure::TooLong);
        }
        excerpt.push_str(line);
    }
    worker.poll().map_err(read_failure)?;
    let digest = format!("{:x}", Sha256::digest(excerpt.as_bytes()));
    VerifiedEvidenceExcerpt::from_coordinator_read(reference, excerpt, digest)
        .map_err(|_| Failure::LineRangeInvalid)
}

fn read_failure(error: WorkspaceReadError) -> Failure {
    match error {
        WorkspaceReadError::TooLarge | WorkspaceReadError::InvalidPath(PathRejection::TooLong) => {
            Failure::TooLong
        }
        WorkspaceReadError::InvalidPath(_) | WorkspaceReadError::MountBoundary => {
            Failure::OutsideWorkspace
        }
        WorkspaceReadError::NotFound => Failure::NotFound,
        _ => Failure::ReadDenied,
    }
}

pub(super) fn credential_path(part: &str) -> bool {
    let part = part.to_ascii_lowercase();
    part == ".env"
        || part.starts_with(".env.")
        || matches!(
            part.as_str(),
            ".envrc"
                | ".netrc"
                | ".npmrc"
                | ".pypirc"
                | ".git-credentials"
                | "id_rsa"
                | "id_ed25519"
                | "credentials"
                | "credentials.json"
                | "secrets.json"
        )
        || part.ends_with(".key")
}

pub(super) fn credential_patterns() -> &'static RegexSet {
    static PATTERNS: OnceLock<RegexSet> = OnceLock::new();
    PATTERNS.get_or_init(|| RegexSet::new([
        r"(?i)-----begin [a-z0-9 -]*private key-----",
        r"(?i)\bbearer[ \t]+[a-z0-9._~+/=-]{8,}",
        r"(?i)\b(?:sk-(?:proj-)?|gh[pousr]_|github_pat_|xox[baprs]-|akia|asia)[a-z0-9_-]{12,}\b",
        r#"(?i)(?:\b|_)(?:api[_-]?key|password|passwd|secret|client[_-]?secret|access[_-]?token|refresh[_-]?token|token|secret[_-]?key|authorization)["']?\s*[:=]\s*["']?[^\s"',;{}]{8,}"#,
        r"(?i)\b[a-z][a-z0-9+.-]*://[^\s/:@]+:[^\s/@]+@",
    ]).expect("static evidence credential patterns"))
}
