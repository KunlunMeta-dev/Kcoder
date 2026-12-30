//! Check the file explicitly selected by the operator, without exporting source text.
use super::*;
use kcoder_types::team_work::feedback::source_path;
use std::{ffi::OsStr, io::Read};

const MAX_SOURCE: u64 = 256 * 1024;

fn current_source(root: &Path, path: &str) -> Result<Vec<u8>> {
    let mut parent = PrivateDirectory::open_existing(root)?;
    let mut parts = path.split('/').peekable();
    while let Some(name) = parts.next() {
        if parts.peek().is_some() {
            parent = parent
                .open_entry_handle(OsStr::new(name))?
                .open_child_directory()?;
        } else {
            let file = parent.open_single_link_regular_file(OsStr::new(name))?;
            let size = file.metadata()?.len();
            ensure!((1..=MAX_SOURCE).contains(&size), "feedback_file_size");
            let mut data = Vec::new();
            file.take(MAX_SOURCE + 1).read_to_end(&mut data)?;
            ensure!(
                size == data.len() as u64 && !data.contains(&0),
                "feedback_source_changed"
            );
            return Ok(data);
        }
    }
    anyhow::bail!("feedback_source_missing")
}

async fn committed(root: &Path, path: &str, original: Option<(&str, u32)>) -> Result<String> {
    ensure!(source_path(path), "feedback_invalid_path");
    let git = LocalGit {
        cwd: dunce::canonicalize(root)?,
        objects: None,
    };
    let identity = git.source_identity().await?;
    let head = git
        .text(&["rev-parse", "--verify", "HEAD^{commit}"])
        .await?;
    ensure!(valid_git_object_id(&head), "feedback_invalid_commit");
    let row = git.text(&["ls-tree", "-z", &head, "--", path]).await?;
    let (info, name) = row.split_once('\t').context("feedback_not_tracked")?;
    let mut parts = info.split(' ');
    let (mode, kind, id) = (
        parts.next(),
        parts.next(),
        parts.next().context("feedback_no_object")?,
    );
    ensure!(
        matches!(mode, Some("100644" | "100755"))
            && kind == Some("blob")
            && valid_git_object_id(id)
            && parts.next().is_none()
            && name == format!("{path}\0"),
        "feedback_not_file"
    );
    let size = git.text(&["cat-file", "-s", id]).await?.parse::<u64>()?;
    ensure!((1..=MAX_SOURCE).contains(&size), "feedback_file_size");
    let blob = git.execute(&["cat-file", "blob", id]).await?;
    ensure!(
        blob.status.success() && blob.stdout.len() as u64 == size,
        "feedback_blob"
    );
    let source = std::str::from_utf8(&blob.stdout)?;
    if let Some((expected, line)) = original {
        ensure!(
            digest(&blob.stdout) == expected
                && (1..=MAX_SOURCE as u32).contains(&line)
                && source
                    .lines()
                    .nth(line as usize - 1)
                    .is_some_and(|s| !s.trim().is_empty()),
            "feedback_source_mismatch"
        );
    }
    ensure!(
        git.source_identity().await? == identity
            && git
                .text(&["rev-parse", "--verify", "HEAD^{commit}"])
                .await?
                == head
            && current_source(&git.cwd, path)? == blob.stdout,
        "feedback_source_changed"
    );
    Ok(head)
}

pub async fn feedback_source(root: &Path, path: &str, digest: &str, line: u32) -> Result<String> {
    committed(root, path, Some((digest, line))).await
}

pub async fn feedback_head(root: &Path, path: &str, base: &str) -> Result<String> {
    ensure!(valid_git_object_id(base), "feedback_invalid_commit");
    let head = committed(root, path, None).await?;
    let git = LocalGit {
        cwd: dunce::canonicalize(root)?,
        objects: None,
    };
    ensure!(
        git.execute(&["merge-base", "--is-ancestor", base, &head])
            .await?
            .status
            .success(),
        "feedback_wrong_branch"
    );
    Ok(head)
}
