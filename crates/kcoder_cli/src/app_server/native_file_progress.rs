//! Git-independent, bounded text baselines for live workspace progress.
use anyhow::Result;
use kcoder_config::{NativeEntryFacts, PrivateDirectory};
use kcoder_types::tool_ui::WorkspaceFileProgress;
use kcoder_workspace_resources::workspace_io;
use sha2::{Digest, Sha256};
use similar::{ChangeTag, TextDiff};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::{ffi::OsStr, fs::File};
use std::{path::Path, sync::Arc, time::Duration};

const MAX_ENTRIES: usize = 10_000;
const MAX_BYTES: u64 = 16 * 1024 * 1024;
const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Clone)]
struct Entry {
    revision: NativeEntryFacts,
    digest: [u8; 32],
    text: Option<Arc<str>>,
}

pub(super) struct Snapshot {
    entries: HashMap<String, Entry>,
    skipped: HashSet<String>,
    complete: bool,
}

pub(super) async fn capture(
    root: &Path,
    policy: &kcoder_config::TurnFileChangesSettings,
    previous: Option<&Snapshot>,
) -> Result<Snapshot> {
    use tokio::io::AsyncReadExt;
    let ignore = policy.compile_ignore_globs()?;
    let mut result = Snapshot {
        entries: HashMap::new(),
        skipped: HashSet::new(),
        complete: true,
    };
    let mut directories = vec![(root.to_path_buf(), 0)];
    let mut count = 0;
    let mut total_bytes = 0_u64;
    let deadline = std::time::Instant::now() + Duration::from_millis(1500);
    while let Some((directory, depth)) = directories.pop() {
        let Ok((_, parent)) = workspace_io::parent(root, &directory) else {
            result.complete = false;
            continue;
        };
        let Ok(identity) = parent.directory_identity() else {
            result.complete = false;
            continue;
        };
        let mut children = match tokio::fs::read_dir(&directory).await {
            Ok(children) => children,
            Err(_) => {
                result.complete = false;
                continue;
            }
        };
        let mut captured = Vec::new();
        let mut subdirectories = Vec::new();
        let mut bounded = false;
        while let Some(child) = children.next_entry().await? {
            count += 1;
            if count > MAX_ENTRIES || std::time::Instant::now() >= deadline {
                result.complete = false;
                bounded = true;
                break;
            }
            let path = child.path();
            let relative = path.strip_prefix(root)?;
            if relative
                .components()
                .any(|component| component.as_os_str() == ".git")
                || policy.excludes(relative, &ignore)
            {
                continue;
            }
            let key = relative.to_string_lossy().into_owned();
            let kind = match child.file_type().await {
                Ok(kind) => kind,
                Err(_) => {
                    result.skipped.insert(key);
                    continue;
                }
            };
            if kind.is_dir() {
                if depth < 32 {
                    subdirectories.push((path, depth + 1));
                } else {
                    result.complete = false;
                }
                continue;
            }
            if !kind.is_file() {
                result.skipped.insert(key);
                continue;
            }
            let leaf = child.file_name();
            if leaf
                .to_str()
                .is_none_or(|name| workspace_io::validate_name(name).is_err())
            {
                result.skipped.insert(key);
                continue;
            }
            // Use the checked directory handle throughout this sweep. Reopening
            // the workspace root and all parents for every leaf is expensive.
            let Ok((opened, revision)) = open_input(&parent, &leaf) else {
                result.skipped.insert(key);
                continue;
            };
            if revision.len > MAX_FILE_BYTES
                || policy.file_exceeds_limit(revision.len)
                || total_bytes.saturating_add(revision.len) > MAX_BYTES
            {
                result.skipped.insert(key);
                continue;
            }
            total_bytes += revision.len;
            if let Some(old) = previous
                .and_then(|value| value.entries.get(&key))
                .filter(|old| old.revision == revision)
            {
                captured.push((key, old.clone()));
                continue;
            }
            let mut file = tokio::fs::File::from_std(opened);
            let mut bytes = Vec::new();
            let read = (&mut file)
                .take(MAX_FILE_BYTES + 1)
                .read_to_end(&mut bytes)
                .await;
            let opened = file.into_std().await;
            if read.is_err()
                || bytes.len() as u64 > MAX_FILE_BYTES
                || NativeEntryFacts::of_file(&opened).ok() != Some(revision)
                || open_input(&parent, &leaf)
                    .map(|(_, revision)| revision)
                    .ok()
                    != Some(revision)
            {
                result.skipped.insert(key);
                continue;
            }
            let digest = Sha256::digest(&bytes).into();
            let text = if bytes.iter().take(8000).any(|byte| *byte == 0) {
                None
            } else {
                String::from_utf8(bytes).ok().map(Arc::from)
            };
            captured.push((
                key,
                Entry {
                    revision,
                    digest,
                    text,
                },
            ));
        }
        // An obsolete directory handle must not publish entries using this
        // path after the directory has moved or been replaced.
        if workspace_io::parent(root, &directory)
            .and_then(|(_, current)| current.directory_identity())
            .is_ok_and(|current| current == identity)
        {
            result.entries.extend(captured);
            directories.extend(subdirectories);
        } else {
            result.complete = false;
        }
        if bounded {
            break;
        }
    }
    Ok(result)
}

fn open_input(parent: &PrivateDirectory, leaf: &OsStr) -> Result<(File, NativeEntryFacts)> {
    #[cfg(windows)]
    let (file, facts) = parent.open_single_link_regular_file_with_facts(leaf)?;
    #[cfg(not(windows))]
    let (file, facts) = {
        let file = parent.open_regular_file(leaf)?;
        let facts = NativeEntryFacts::of_file(&file)?;
        (file, facts)
    };
    anyhow::ensure!(
        facts.is_file && !facts.is_link && facts.link_count == 1 && facts.file_id != 0,
        "live snapshot input is not a single-link regular file"
    );
    Ok((file, facts))
}

pub(super) fn compare(before: &Snapshot, after: &Snapshot) -> WorkspaceFileProgress {
    compare_with_outputs(before, after, |_, _| {})
}

pub(super) fn compare_with_outputs(
    before: &Snapshot,
    after: &Snapshot,
    mut observe: impl FnMut(&str, [u8; 32]),
) -> WorkspaceFileProgress {
    let mut counts = WorkspaceFileProgress {
        partial: !before.complete
            || !after.complete
            || !before.skipped.is_empty()
            || !after.skipped.is_empty(),
        ..WorkspaceFileProgress::default()
    };
    // Sorting only changed candidates keeps an unchanged probe linear in the
    // number of verified leaves and retains deterministic bounded diff order.
    let paths = before
        .entries
        .iter()
        .filter_map(|(path, old)| {
            after
                .entries
                .get(path)
                .is_none_or(|new| old.digest != new.digest)
                .then_some(path)
        })
        .chain(
            after
                .entries
                .keys()
                .filter(|path| !before.entries.contains_key(*path)),
        )
        .collect::<BTreeSet<_>>();
    let deadline = std::time::Instant::now() + Duration::from_millis(100);
    for path in paths {
        if std::time::Instant::now() >= deadline {
            counts.partial = true;
            break;
        }
        if before.skipped.contains(path) || after.skipped.contains(path) {
            continue;
        }
        let old = before.entries.get(path);
        let new = after.entries.get(path);
        if (old.is_none() && !before.complete) || (new.is_none() && !after.complete) {
            counts.partial = true;
            continue;
        }
        counts.files += 1;
        if let Some(file) = new {
            observe(path, file.digest);
        }
        if old.is_some_and(|entry| entry.text.is_none())
            || new.is_some_and(|entry| entry.text.is_none())
        {
            counts.binary_files += 1;
            continue;
        }
        let old_text = old
            .and_then(|entry| entry.text.as_deref())
            .unwrap_or_default();
        let new_text = new
            .and_then(|entry| entry.text.as_deref())
            .unwrap_or_default();
        let diff = TextDiff::configure()
            .timeout(deadline.saturating_duration_since(std::time::Instant::now()))
            .diff_lines(old_text, new_text);
        for change in diff.iter_all_changes() {
            match change.tag() {
                ChangeTag::Insert => counts.additions += 1,
                ChangeTag::Delete => counts.deletions += 1,
                ChangeTag::Equal => {}
            }
        }
    }
    counts
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn counts_text_and_binary_changes_without_git_or_a_repository() {
        let workspace = tempfile::tempdir().unwrap();
        let policy = kcoder_config::TurnFileChangesSettings::default();
        std::fs::write(workspace.path().join("old.txt"), "before\nsecond\n").unwrap();
        std::fs::write(workspace.path().join("gone.txt"), "gone\n").unwrap();
        let before = capture(workspace.path(), &policy, None).await.unwrap();
        std::fs::write(workspace.path().join("old.txt"), "after\n").unwrap();
        std::fs::remove_file(workspace.path().join("gone.txt")).unwrap();
        std::fs::write(workspace.path().join("new.txt"), "new\nmore\n").unwrap();
        std::fs::write(workspace.path().join("binary.bin"), [0, 1, 2]).unwrap();
        let after = capture(workspace.path(), &policy, Some(&before))
            .await
            .unwrap();
        let counts = compare(&before, &after);
        assert_eq!(
            (
                counts.additions,
                counts.deletions,
                counts.files,
                counts.binary_files
            ),
            (3, 3, 4, 1)
        );
        assert!(!counts.partial);
        assert!(!workspace.path().join(".git").exists());
    }

    #[tokio::test]
    async fn cached_file_revision_cannot_admit_a_new_hard_link() {
        let workspace = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let path = workspace.path().join("ordinary.txt");
        let alias = outside.path().join("alias.txt");
        let policy = kcoder_config::TurnFileChangesSettings::default();
        std::fs::write(&path, "original\n").unwrap();
        let before = capture(workspace.path(), &policy, None).await.unwrap();
        assert!(before.entries.contains_key("ordinary.txt"));
        std::fs::hard_link(&path, &alias).unwrap();
        std::fs::write(&alias, "changed through outside alias\n").unwrap();
        let observed = capture(workspace.path(), &policy, Some(&before))
            .await
            .unwrap();
        assert!(observed.skipped.contains("ordinary.txt"));
        assert!(!observed.entries.contains_key("ordinary.txt"));
        let counts = compare(&before, &observed);
        assert!(counts.partial);
        assert_eq!(counts.files, 0);
    }
}
