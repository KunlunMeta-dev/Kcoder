//! Bounded, read-only local checkout evidence for explicit user inspections.
use super::*;
use std::ffi::OsStr;

pub struct Checkout {
    pub identity: String,
    pub token: String,
    pub branch: String,
    pub head: String,
    pub files: Vec<String>,
    pub dirty: bool,
    pub diff: String,
    pub truncated: bool,
}

fn line(s: &str) -> Result<()> {
    ensure!(
        !s.is_empty() && s.len() <= 1024 && !s.chars().any(char::is_control),
        "team_site_unsafe_name"
    );
    Ok(())
}

/// Include dirt which has no Git object. Never traverse a replaced directory
/// or open a special file just to produce a preview.
fn untracked_fact(root: &Path, relative: &str) -> Result<(u64, u64, u64, i64, i64, i64, i64)> {
    let mut parent = PrivateDirectory::open_existing(root)?;
    let mut items = Path::new(relative).components().peekable();
    while let Some(part) = items.next() {
        let Component::Normal(name) = part else {
            anyhow::bail!("team_site_unsafe_name")
        };
        ensure!(name != OsStr::new(".git"), "team_site_unsafe_name");
        if items.peek().is_some() {
            parent = parent.open_entry_handle(name)?.open_child_directory()?;
        } else {
            let metadata = parent.open_single_link_regular_file(name)?.metadata()?;
            ensure!(metadata.is_file(), "team_site_unsafe_entry");
            return Ok((
                metadata.dev(),
                metadata.ino(),
                metadata.len(),
                metadata.mtime(),
                metadata.mtime_nsec(),
                metadata.ctime(),
                metadata.ctime_nsec(),
            ));
        }
    }
    anyhow::bail!("team_site_unsafe_name")
}

impl LocalGit {
    async fn site_status(&self) -> Result<Output> {
        let result = self
            .execute(&[
                "status",
                "--porcelain=v1",
                "-z",
                "--no-renames",
                "--untracked-files=all",
                "--ignore-submodules=all",
            ])
            .await?;
        ensure!(
            result.status.success() && result.stdout.len() <= 128 * 1024,
            "team_site_status_unavailable"
        );
        Ok(result)
    }

    async fn changes(&self, cached: bool) -> Result<Vec<u8>> {
        let mut args = vec![
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--ignore-submodules=all",
            "--binary",
        ];
        if cached {
            args.push("--cached");
        }
        args.extend(["HEAD", "--"]);
        let out = self.execute(&args).await?;
        ensure!(
            out.status.success() && out.stdout.len() < OUTPUT_LIMIT,
            "team_site_diff_unavailable"
        );
        Ok(out.stdout)
    }
}

pub async fn inspect_checkout(source: &Path, selected: &Path, binding: &str) -> Result<Checkout> {
    let source = LocalGit {
        cwd: dunce::canonicalize(source)?,
        objects: None,
    };
    let git = LocalGit {
        cwd: dunce::canonicalize(selected)?,
        objects: None,
    };
    let handle = PrivateDirectory::open_existing(&git.cwd)?;
    let directory = handle.directory_identity()?;
    let (common, _) = git.source_identity().await?;
    if source.cwd != git.cwd {
        ensure!(
            source.source_identity().await?.0 == common,
            "team_site_foreign_repository"
        );
    }
    // Local filters can execute programs on read. Do not consult a working
    // directory with such configuration or descend into submodules.
    let filter = git
        .execute(&[
            "config",
            "--name-only",
            "--get-regexp",
            r"^(filter\.|submodule\.|diff\..*\.(command|textconv)$)",
        ])
        .await?;
    ensure!(
        filter.status.code() == Some(1) && filter.stdout.is_empty() && filter.stderr.is_empty(),
        "team_site_filters_unsupported"
    );
    let link = git.execute(&["ls-files", "--stage", "-z"]).await?;
    ensure!(
        link.status.success()
            && link.stdout.len() < OUTPUT_LIMIT
            && !link
                .stdout
                .split(|v| *v == 0)
                .any(|row| row.starts_with(b"160000 ")),
        "team_site_submodules_unsupported"
    );
    let head = git.text(&["rev-parse", "--verify", "HEAD"]).await?;
    ensure!(valid_git_object_id(&head), "team_site_unborn");
    let branch = git.text(&["rev-parse", "--abbrev-ref", "HEAD"]).await?;
    line(&branch)?;
    let status = git.site_status().await?.stdout;
    let mut files = Vec::new();
    let mut extra = Vec::new();
    for raw in status.split(|v| *v == 0).filter(|s| !s.is_empty()) {
        ensure!(files.len() < 256, "team_site_change_limit");
        let row = std::str::from_utf8(raw)?;
        line(row)?;
        let name = row.get(3..).context("team_site_unsafe_name")?;
        if row.starts_with("?? ") {
            extra.push(untracked_fact(&git.cwd, name)?);
        }
        files.push(row.to_owned());
    }
    let diff = git.changes(false).await?;
    let cached = git.changes(true).await?;
    ensure!(
        git.site_status().await?.stdout == status
            && git.text(&["rev-parse", "--verify", "HEAD"]).await? == head
            && git.text(&["rev-parse", "--abbrev-ref", "HEAD"]).await? == branch
            && git.source_identity().await?.0 == common
            && PrivateDirectory::open_existing(&git.cwd)?.directory_identity()? == directory,
        "team_site_changed"
    );
    let identity = digest(&serde_json::to_vec(&(
        "team-site-v1",
        directory,
        common,
        binding,
    ))?);
    let token = digest(&serde_json::to_vec(&(
        &identity,
        &head,
        &branch,
        &files,
        extra,
        digest(&link.stdout),
        digest(&diff),
        digest(&cached),
    ))?);
    let dirty = !files.is_empty() || !diff.is_empty() || !cached.is_empty();
    // Never echo Git binary-patch payloads into a client surface.
    const MAX_TEXT: usize = 24 * 1024;
    let binary = diff.windows(16).any(|s| s == b"GIT binary patch");
    let truncated = binary || diff.len() > MAX_TEXT || files.len() > 40;
    let display = if binary {
        String::new()
    } else {
        String::from_utf8_lossy(&diff[..diff.len().min(MAX_TEXT)])
            .chars()
            .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
            .collect()
    };
    files.truncate(40);
    Ok(Checkout {
        identity,
        token,
        branch,
        head,
        files,
        dirty,
        diff: display,
        truncated,
    })
}

/// Line anchors are taken from an exact pair of local objects. A marker in a
/// hunk's content cannot change the file associated with the next hunk.
pub async fn changed_lines(
    source: &Path,
    base: &str,
    revision: &str,
) -> Result<Vec<kcoder_types::team_work::integration::TeamIntegrationRange>> {
    use kcoder_types::team_work::integration::{TeamIntegrationRange, review_path};
    ensure!(
        valid_git_object_id(base) && valid_git_object_id(revision),
        "team_integration_invalid"
    );
    let git = LocalGit {
        cwd: dunce::canonicalize(source)?,
        objects: None,
    };
    let out = git
        .execute(&[
            "-c",
            "core.quotePath=false",
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--unified=0",
            base,
            revision,
            "--",
        ])
        .await?;
    ensure!(
        out.status.success() && out.stdout.len() < OUTPUT_LIMIT,
        "team_integration_diff_unavailable"
    );
    let mut ranges = Vec::new();
    let mut current = None;
    let mut in_header = false;
    for line in std::str::from_utf8(&out.stdout)?.lines() {
        if line.starts_with("diff --git ") {
            current = None;
            in_header = true;
        } else if in_header && let Some(path) = line.strip_prefix("+++ b/") {
            let path = path.trim_end_matches('\t');
            ensure!(review_path(path), "team_integration_path");
            current = Some(path);
            in_header = false;
        } else if let Some(hunk) = line.strip_prefix("@@ -") {
            in_header = false;
            let Some(path) = current else { continue };
            let new_lines = hunk
                .split_ascii_whitespace()
                .nth(1)
                .and_then(|item| item.strip_prefix('+'))
                .context("team_integration_diff_unavailable")?;
            let (first, count) = new_lines.split_once(',').unwrap_or((new_lines, "1"));
            let count = count.parse::<u32>()?;
            if count == 0 {
                continue;
            }
            ensure!(ranges.len() < 64, "team_integration_line_limit");
            ranges.push(TeamIntegrationRange {
                path: path.to_owned(),
                line: first.parse()?,
                count,
            });
        }
    }
    Ok(ranges)
}
