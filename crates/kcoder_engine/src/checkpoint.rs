//! Per-prompt file snapshots for write, edit and apply_patch.
//!
//! A snapshot is captured after permission checks, against the final tool
//! input. The first before-image and last confirmed output define a rollback.
//! Raw shell commands have no file receipt and are deliberately outside it.

use anyhow::{Context, Result, ensure};
use kcoder_config::PrivateDirectory;
use kcoder_tools::{CheckpointTarget, ToolExecutionMetadata, ToolOutput};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::fs::File;
use std::io::{Read, Seek};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

const MAX_METADATA_BYTES: u64 = 4 * 1024 * 1024;
const MAX_CHECKPOINTS: usize = 10_000;
const MAX_FILES: usize = 4096;

/// Only this phase can leave the live transcript counter unconfirmed.
#[derive(Debug, thiserror::Error)]
#[error("conversation rewind commit could not be confirmed")]
pub struct RewindCommitUnconfirmed;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
enum FileRevision {
    Missing,
    Written(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CheckpointFileMeta {
    path: PathBuf,
    snapshot: String,
    existed: bool,
    #[serde(default)]
    before_sha256: Option<String>,
    #[serde(default)]
    after: Option<FileRevision>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CheckpointMeta {
    turn: u64,
    #[serde(default)]
    prompt_id: Option<String>,
    files: Vec<CheckpointFileMeta>,
    /// Observation can veto a partial rewind but never authorizes a write.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    outside_checkpoint: Vec<String>,
}

impl CheckpointMeta {
    /// Older releases retained a before-image even when every attempted
    /// edit failed before writing. Identical input/output revisions confer
    /// no authority to replace a later manual save. Keep ambiguous mixed
    /// sets together so no subset can pass the preflight on its own.
    fn has_only_unchanged_files(&self) -> bool {
        !self.files.is_empty() && self.files.iter().all(|file| {
            matches!((&file.before_sha256, &file.after),
                (Some(before), Some(FileRevision::Written(after))) if file.existed && before == after)
        })
    }

    fn require_complete_coverage(&self) -> Result<()> {
        ensure!(
            self.outside_checkpoint.is_empty(),
            "partial workspace rewind blocked: {}",
            self.outside_checkpoint.join(", ")
        );
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct CheckpointSummary {
    pub turn: u64,
    pub files: Vec<PathBuf>,
}

#[derive(Debug, Default)]
pub struct RewindReport {
    pub restored: Vec<PathBuf>,
    pub deleted: Vec<PathBuf>,
    pub failed: Vec<(PathBuf, String)>,
}

#[derive(Debug)]
pub struct RewindTurn {
    pub turn: u64,
    pub preview: String,
    pub restore_files: usize,
    pub delete_files: usize,
}

#[derive(Debug)]
pub struct RewindPreview {
    pub(crate) turns: Vec<RewindTurn>,
    pub next_before_turn: Option<u64>,
    pub(crate) revision: kcoder_state::MessageRevision,
    pub(crate) checkpoints: [u8; 32],
}

impl RewindPreview {
    pub fn turns(&self) -> &[RewindTurn] {
        &self.turns
    }
}

#[derive(Debug, Clone)]
pub struct CheckpointManager {
    root: Arc<Mutex<PathBuf>>,
}

#[derive(Debug)]
pub(crate) struct Capture {
    turn: u64,
    prompt_id: Option<String>,
    paths: Vec<PathBuf>,
    workspace: PathBuf,
}

/// A preview holds no file handles, file contents or permissions.
#[derive(Debug, Default)]
pub(crate) struct Manifest {
    entries: Vec<CheckpointMeta>,
}

impl Manifest {
    /// An initial digest alone also describes a lost receipt. Ignore a legacy
    /// capture only when its single attempted edit has the exact no-match
    /// result from the runtime in the same retained prompt.
    pub(crate) fn omit_rejected_edits(
        &mut self,
        messages: &kcoder_types::SharedMessages,
        workspace: &Path,
    ) {
        use kcoder_types::{ContentBlock, Message, MessageOrigin};
        let mut candidates = self
            .entries
            .iter_mut()
            .filter(|meta| {
                meta.prompt_id.is_some() && meta.files.len() == 1 && meta.has_only_unchanged_files()
            })
            .peekable();
        if candidates.peek().is_none() {
            return;
        }
        let mut turn = 0;
        let mut calls = 0;
        let mut edit_id = None;
        let mut rejected = false;
        for message in messages.iter().map(Some).chain(std::iter::once(None)) {
            if message.is_none_or(crate::context::compact::is_user_request_message) {
                if let Some(meta) = candidates.next_if(|meta| meta.turn == turn)
                    && calls == 1
                    && rejected
                {
                    meta.files.clear();
                }
                turn += 1;
                calls = 0;
                edit_id = None;
                rejected = false;
            }
            let Some(meta) = candidates.peek() else { break };
            if meta.turn != turn {
                continue;
            }
            let path = &meta.files[0].path;
            match message {
                Some(Message::Assistant { content, .. }) => {
                    for block in content {
                        if let ContentBlock::ToolUse { id, name, input } = block
                            && matches!(name.as_str(), "edit" | "write" | "apply_patch")
                        {
                            calls += 1;
                            if name == "edit"
                                && tool_target_path(input)
                                    .is_some_and(|p| workspace.join(p) == *path)
                            {
                                edit_id = Some(id.as_str());
                            }
                        }
                    }
                }
                Some(Message::User {
                    origin: MessageOrigin::Runtime,
                    content,
                    ..
                }) => {
                    rejected |= content.iter().any(|block| matches!(block,
                        ContentBlock::ToolResult { tool_use_id, content, is_error: Some(true) }
                            if Some(tool_use_id.as_str()) == edit_id &&
                                matches!(content.as_slice(), [ContentBlock::Text { text }]
                                    if text == &format!("old_string not found in file: {}", path.display()))
                    ));
                }
                _ => {}
            }
        }
    }

    pub(crate) fn verify_coverage(&self, turn: u64) -> Result<()> {
        for meta in self.entries.iter().filter(|meta| meta.turn >= turn) {
            meta.require_complete_coverage()?;
        }
        Ok(())
    }

    pub(crate) fn retain_prompts(&mut self, prompts: &[Option<String>]) {
        self.entries.retain(|meta| {
            let Some(index) = meta
                .turn
                .checked_sub(1)
                .and_then(|i| usize::try_from(i).ok())
            else {
                return false;
            };
            prompts
                .get(index)
                .is_some_and(|id| meta.prompt_id.is_none() || &meta.prompt_id == id)
        });
    }
    pub(crate) fn revision(&self) -> Result<[u8; 32]> {
        Ok(Sha256::digest(serde_json::to_vec(&self.entries)?).into())
    }

    /// One reverse traversal serves the entire page, including repeated edits.
    pub(crate) fn counts(&self, turns: impl Iterator<Item = u64>) -> Vec<(usize, usize)> {
        let mut latest = self.entries.iter().rev().peekable();
        let mut files = HashMap::new();
        let mut restore = 0usize;
        turns
            .map(|turn| {
                while let Some(meta) = latest.next_if(|meta| meta.turn >= turn) {
                    for file in &meta.files {
                        if files.insert(&file.path, file.existed) == Some(true) {
                            restore -= 1;
                        }
                        restore += usize::from(file.existed);
                    }
                }
                (restore, files.len() - restore)
            })
            .collect()
    }
}

fn absent(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause
            .downcast_ref::<std::io::Error>()
            .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound)
    })
}

fn turn_directory(root: &Path, turn: u64, create: bool) -> Result<PrivateDirectory> {
    let root = if create {
        PrivateDirectory::open_or_create(root)?
    } else {
        PrivateDirectory::open_existing(root)?
    };
    root.open_child(OsStr::new(&turn.to_string()), create)
}

fn read_meta(directory: &PrivateDirectory, turn: u64) -> Result<Option<CheckpointMeta>> {
    let mut file = match directory.open_single_link_regular_file(OsStr::new("meta.json")) {
        Ok(file) => file,
        Err(error) if absent(&error) => return Ok(None),
        Err(error) => return Err(error),
    };
    ensure!(
        file.metadata()?.len() <= MAX_METADATA_BYTES,
        "checkpoint metadata too large"
    );
    let meta: CheckpointMeta = serde_json::from_reader((&mut file).take(MAX_METADATA_BYTES))?;
    ensure!(
        meta.turn == turn && meta.files.len() <= MAX_FILES,
        "invalid checkpoint identity"
    );
    Ok(Some(meta))
}

fn write_meta(directory: &PrivateDirectory, meta: &CheckpointMeta) -> Result<()> {
    let bytes = serde_json::to_vec(meta)?;
    ensure!(
        bytes.len() as u64 <= MAX_METADATA_BYTES && meta.files.len() <= MAX_FILES,
        "checkpoint metadata too large"
    );
    directory.atomic_replace(OsStr::new("meta.json"), &bytes)
}

fn retire(directory: &PrivateDirectory) -> Result<()> {
    let archived = format!("retired-{}.json", uuid::Uuid::new_v4());
    directory.rename_no_replace(OsStr::new("meta.json"), OsStr::new(&archived))
}

fn content_digest(file: &mut File) -> Result<String> {
    let mut digest = Sha256::new();
    std::io::copy(file, &mut digest)?;
    file.rewind()?;
    Ok(format!("{:x}", digest.finalize()))
}

fn current_revision(target: &CheckpointTarget) -> Result<FileRevision> {
    match target.current_file()? {
        Some(mut file) => Ok(FileRevision::Written(content_digest(&mut file)?)),
        None => Ok(FileRevision::Missing),
    }
}

fn display_leaf(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .chars()
        .filter(|c| !c.is_control())
        .take(100)
        .collect()
}

fn read_manifest(root: &Path) -> Result<Manifest> {
    let directory = match PrivateDirectory::open_existing(root) {
        Ok(directory) => directory,
        Err(error) if absent(&error) => return Ok(Manifest::default()),
        Err(error) => return Err(error),
    };
    let mut entries = Vec::new();
    let mut total = 0usize;
    for name in directory.entry_names_bounded(MAX_CHECKPOINTS)? {
        let Some(turn) = name.to_str().and_then(|s| s.parse::<u64>().ok()) else {
            continue;
        };
        ensure!(
            name == OsStr::new(&turn.to_string()),
            "invalid checkpoint directory"
        );
        let child = directory.open_child(&name, false)?;
        if let Some(meta) = read_meta(&child, turn)? {
            total = total.saturating_add(meta.files.len());
            ensure!(total <= MAX_FILES, "too many checkpoint files");
            entries.push(meta);
        }
    }
    entries.sort_by_key(|entry| entry.turn);
    Ok(Manifest { entries })
}

impl CheckpointManager {
    pub fn new(session_dir: impl AsRef<Path>) -> Self {
        Self {
            root: Arc::new(Mutex::new(session_dir.as_ref().join("checkpoints"))),
        }
    }

    fn root(&self) -> std::sync::MutexGuard<'_, PathBuf> {
        self.root.lock().unwrap_or_else(|err| err.into_inner())
    }

    pub fn rebind(&self, session_dir: impl AsRef<Path>) {
        *self.root() = session_dir.as_ref().join("checkpoints");
    }

    fn snapshot(
        &self,
        turn: u64,
        prompt_id: Option<&str>,
        workspace: &Path,
        path: &Path,
        verified: bool,
    ) -> Result<()> {
        let target = CheckpointTarget::capture(workspace, path)?;
        let root = self.root();
        let directory = turn_directory(&root, turn, true)?;
        let mut existing = read_meta(&directory, turn)?;
        // A prompt number can be reused after a rewind or compaction. Keep
        // historical snapshots intact, but never merge distinct prompt owners.
        if existing
            .as_ref()
            .is_some_and(|meta| meta.prompt_id.as_deref() != prompt_id)
        {
            retire(&directory)?;
            existing = None;
        }
        let mut meta = existing.unwrap_or_else(|| CheckpointMeta {
            turn,
            files: Vec::new(),
            prompt_id: prompt_id.map(str::to_string),
            outside_checkpoint: Vec::new(),
        });
        if meta.files.iter().any(|file| file.path == path) {
            return Ok(());
        }
        let snapshot = format!("f{}.snap", uuid::Uuid::new_v4().simple());
        let mut original = target.current_file()?;
        let before_sha256 = if let Some(file) = &mut original {
            let sha = content_digest(file)?;
            directory.atomic_publish_single_link_from_reader(
                OsStr::new(&snapshot),
                file,
                || {
                    ensure!(
                        CheckpointTarget::capture(workspace, path)? == target,
                        "file changed during checkpoint"
                    );
                    Ok(())
                },
            )?;
            Some(sha)
        } else {
            None
        };
        // Until a confirmed tool receipt arrives only the unchanged input is
        // eligible. A cancellation or lost receipt must not authorize deletion.
        let after = verified.then(|| {
            before_sha256
                .clone()
                .map_or(FileRevision::Missing, FileRevision::Written)
        });
        meta.files.push(CheckpointFileMeta {
            path: path.to_owned(),
            snapshot,
            existed: original.is_some(),
            before_sha256,
            after,
        });
        write_meta(&directory, &meta)
    }

    /// Compatibility for direct snapshot callers; the engine uses capture_tool.
    pub fn snapshot_before_write(&self, turn: u64, path: &Path) {
        if let Some(parent) = path.parent() {
            let _ = self.snapshot(turn, None, parent, path, false);
        }
    }

    pub(crate) fn capture_tool(
        &self,
        workspace: &Path,
        turn: u64,
        prompt_id: Option<String>,
        name: &str,
        input: &serde_json::Value,
    ) -> Option<Capture> {
        let paths: Vec<PathBuf> = match name {
            "write" | "edit" => tool_target_path(input).into_iter().collect(),
            "apply_patch" => {
                kcoder_tools::apply_patch::patch_affected_paths(input.get("patch")?.as_str()?)
                    .into_iter()
                    .map(PathBuf::from)
                    .collect()
            }
            _ => return None,
        };
        let mut captured = Vec::new();
        for path in paths {
            let path = workspace.join(path);
            if self
                .snapshot(turn, prompt_id.as_deref(), workspace, &path, true)
                .is_ok()
            {
                captured.push(path);
            } else {
                tracing::warn!(turn, "could not capture a workspace file checkpoint");
            }
        }
        (!captured.is_empty()).then_some(Capture {
            turn,
            prompt_id,
            paths: captured,
            workspace: workspace.to_owned(),
        })
    }

    pub(crate) fn record_tool_result(
        &self,
        capture: Capture,
        output: Option<&ToolOutput>,
    ) -> Result<()> {
        let root = self.root();
        let directory = turn_directory(&root, capture.turn, false)?;
        let mut meta =
            read_meta(&directory, capture.turn)?.context("checkpoint no longer active")?;
        ensure!(
            meta.prompt_id == capture.prompt_id,
            "checkpoint prompt changed"
        );
        // A failed match must not reserve a file for a future rollback.
        // Keep earlier committed changes and any uncertain side effects.
        let Some(output) = output.filter(|out| !out.is_error) else {
            let original_len = meta.files.len();
            meta.files.retain(|file| {
                if !capture.paths.contains(&file.path) {
                    return true;
                }
                let before = file
                    .before_sha256
                    .clone()
                    .map_or(FileRevision::Missing, FileRevision::Written);
                file.after.as_ref() != Some(&before)
                    || CheckpointTarget::capture(&capture.workspace, &file.path)
                        .and_then(|target| current_revision(&target))
                        .ok()
                        != Some(before)
            });
            if meta.files.len() == original_len {
                return Ok(());
            }
            return if meta.files.is_empty() && meta.outside_checkpoint.is_empty() {
                retire(&directory)
            } else {
                write_meta(&directory, &meta)
            };
        };
        for file in &mut meta.files {
            if !capture.paths.contains(&file.path) {
                continue;
            }
            let digest = output
                .execution_metadata
                .iter()
                .find_map(|item| match item {
                    ToolExecutionMetadata::Artifact { path, sha256 } if path == &file.path => {
                        Some(sha256.clone())
                    }
                    _ => None,
                });
            if let Some(sha) = digest {
                file.after = Some(FileRevision::Written(sha));
            } else if !file.path.try_exists()? {
                file.after = Some(FileRevision::Missing);
            }
        }
        write_meta(&directory, &meta)
    }

    /// Bind a bounded warning to the same prompt as the write receipts.
    /// Never open, restore or delete a path obtained from a workspace diff.
    pub(crate) fn observe_changes<'a>(
        &self,
        turn: u64,
        prompt_id: Option<&str>,
        workspace: &Path,
        paths: impl IntoIterator<Item = &'a str>,
        record: bool,
    ) -> Result<()> {
        if turn == 0 {
            return Ok(());
        }
        let root = self.root();
        let directory = match turn_directory(&root, turn, false) {
            Ok(dir) => dir,
            Err(err) if absent(&err) => return Ok(()),
            Err(err) => return Err(err),
        };
        let Some(mut meta) = read_meta(&directory, turn)? else {
            return Ok(());
        };
        if meta.prompt_id.as_deref() != prompt_id || meta.files.is_empty() {
            return Ok(());
        }
        let tracked: HashSet<_> = meta.files.iter().map(|file| file.path.as_path()).collect();
        let original_len = meta.outside_checkpoint.len();
        for relative in paths {
            let path = Path::new(relative);
            if meta.outside_checkpoint.len() >= 4 {
                break;
            }
            if kcoder_config::TurnFileChangesSettings::is_python_bytecode_cache(path)
                || tracked.contains(workspace.join(path).as_path())
            {
                continue;
            }
            let leaf = display_leaf(path);
            if !meta.outside_checkpoint.contains(&leaf) {
                meta.outside_checkpoint.push(leaf);
            }
        }
        if !record {
            return meta.require_complete_coverage();
        }
        if meta.outside_checkpoint.len() != original_len {
            write_meta(&directory, &meta)?;
        }
        Ok(())
    }

    pub(crate) fn manifest(&self) -> Result<Manifest> {
        read_manifest(&self.root())
    }

    pub fn list(&self) -> Vec<CheckpointSummary> {
        self.manifest()
            .unwrap_or_default()
            .entries
            .into_iter()
            .map(|meta| CheckpointSummary {
                turn: meta.turn,
                files: meta.files.into_iter().map(|file| file.path).collect(),
            })
            .collect()
    }

    /// Direct callers are limited to existing checkpoint targets. Client
    /// requests always provide their bound workspace and verify the manifest.
    pub fn rewind(&self, turn: u64) -> Result<RewindReport> {
        self.restore(turn, None, None, None, None)
    }

    pub(crate) fn restore(
        &self,
        turn: u64,
        workspace: Option<&Path>,
        revision: Option<[u8; 32]>,
        prompts: Option<&[Option<String>]>,
        messages: Option<&kcoder_types::SharedMessages>,
    ) -> Result<RewindReport> {
        ensure!(turn > 0, "rewind requires a positive prompt number");
        let root = self.root();
        let mut manifest = read_manifest(&root)?;
        if let Some(ids) = prompts {
            manifest.retain_prompts(ids);
        }
        if let Some(rev) = revision {
            ensure!(manifest.revision()? == rev, "rewind preview is stale");
        }
        if let (Some(messages), Some(root), Some(_)) = (messages, workspace, prompts) {
            manifest.omit_rejected_edits(messages, root);
        }
        let relevant: Vec<_> = manifest.entries.iter().filter(|m| m.turn >= turn).collect();
        if relevant.is_empty() {
            ensure!(workspace.is_some(), "no checkpoint found for turn {turn}");
            return Ok(RewindReport::default());
        }
        manifest.verify_coverage(turn)?;
        let mut final_state = HashMap::new();
        for meta in &relevant {
            for file in &meta.files {
                final_state.insert(&file.path, file.after.as_ref());
            }
        }
        let mut seen = HashSet::new();
        let mut plan = Vec::new();
        // Check the whole set before making the first change. Revalidate each
        // held target again at the atomic publication boundary.
        for meta in &relevant {
            let directory = turn_directory(&root, meta.turn, false)?;
            for file in &meta.files {
                if !seen.insert(&file.path) {
                    continue;
                }
                let base = workspace
                    .or_else(|| file.path.parent())
                    .context("missing checkpoint root")?;
                let target = CheckpointTarget::capture(base, &file.path).with_context(|| {
                    format!(
                        "workspace rewind target unavailable: {}",
                        display_leaf(&file.path)
                    )
                })?;
                let expected = final_state[&file.path];
                if let Some(expected) = expected {
                    let actual = current_revision(&target)?;
                    ensure!(
                        actual == *expected,
                        "workspace file changed since the last tracked edit: {}",
                        display_leaf(&file.path)
                    );
                } else {
                    ensure!(
                        revision.is_none(),
                        "older checkpoint has no verified write receipt"
                    );
                }
                let snapshot = if file.existed {
                    let mut stored =
                        directory.open_single_link_regular_file(OsStr::new(&file.snapshot))?;
                    if let Some(digest) = &file.before_sha256 {
                        ensure!(
                            content_digest(&mut stored)? == *digest,
                            "checkpoint content changed"
                        );
                    } else {
                        ensure!(revision.is_none(), "unverified checkpoint content");
                    }
                    Some(stored)
                } else {
                    None
                };
                plan.push((file.path.clone(), target, snapshot));
            }
        }

        let mut report = RewindReport::default();
        for (path, target, snapshot) in plan {
            let result = if let Some(mut snapshot) = snapshot {
                target
                    .restore(&mut snapshot)
                    .map(|()| report.restored.push(path.clone()))
            } else {
                target
                    .remove_created()
                    .map(|()| report.deleted.push(path.clone()))
            };
            if let Err(error) = result {
                report.failed.push((path, error.to_string()));
            }
        }
        if report.failed.is_empty() {
            for meta in relevant {
                retire(&turn_directory(&root, meta.turn, false)?)?;
            }
        }
        Ok(report)
    }
}

/// Extract the target path of a write/edit-style tool input, if any.
pub fn tool_target_path(input: &serde_json::Value) -> Option<PathBuf> {
    for key in ["file_path", "path", "target_file", "target_path"] {
        if let Some(value) = input.get(key).and_then(|value| value.as_str())
            && !value.trim().is_empty()
        {
            return Some(PathBuf::from(value));
        }
    }
    None
}

/// Summary line for transcripts after a rewind.
pub fn rewind_summary(report: &RewindReport) -> String {
    let mut parts = Vec::new();
    if !report.restored.is_empty() {
        parts.push(format!("{} file(s) restored", report.restored.len()));
    }
    if !report.deleted.is_empty() {
        parts.push(format!("{} file(s) deleted", report.deleted.len()));
    }
    if !report.failed.is_empty() {
        parts.push(format!("{} file(s) failed", report.failed.len()));
    }
    if parts.is_empty() {
        "nothing to rewind".to_string()
    } else {
        parts.join(", ")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_edit_releases_only_unmodified_checkpoint_targets() {
        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path();
        let manager = CheckpointManager::new(work);
        let file = work.join("label.py");
        std::fs::write(&file, "start").unwrap();
        let capture = || {
            manager
                .capture_tool(
                    work,
                    1,
                    Some("prompt".into()),
                    "edit",
                    &serde_json::json!({"file_path":"label.py"}),
                )
                .unwrap()
        };
        manager
            .record_tool_result(capture(), Some(&ToolOutput::error("no match")))
            .unwrap();
        assert!(manager.list().is_empty());
        std::fs::write(&file, "saved").unwrap();
        let pending = capture();
        std::fs::write(&file, "unconfirmed").unwrap();
        manager.record_tool_result(pending, None).unwrap();
        assert!(manager.rewind(1).is_err());
        assert_eq!(std::fs::read(&file).unwrap(), b"unconfirmed");
    }

    #[test]
    fn legacy_no_effect_snapshot_does_not_own_a_later_manual_edit() {
        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path();
        let file = work.join("label.py");
        std::fs::write(&file, "start").unwrap();
        let manager = CheckpointManager::new(work);
        // The old caller returned early on an error with only a before-image.
        manager
            .snapshot(1, Some("prompt"), work, &file, true)
            .unwrap();
        std::fs::write(&file, "manual").unwrap();
        use kcoder_types::{ContentBlock, Message, MessageOrigin};
        let messages = kcoder_types::SharedMessages::from(vec![
            Message::user_text("replace missing label"),
            Message::Assistant {
                usage: None,
                content: vec![ContentBlock::ToolUse {
                    id: "id".into(),
                    name: "edit".into(),
                    input: serde_json::json!({"file_path":"label.py"}),
                }],
            },
            Message::User {
                origin: MessageOrigin::Runtime,
                agent_message: None,
                content: vec![ContentBlock::ToolResult {
                    tool_use_id: "id".into(),
                    is_error: Some(true),
                    content: vec![ContentBlock::Text {
                        text: format!("old_string not found in file: {}", file.display()),
                    }],
                }],
            },
        ]);
        let mut manifest = manager.manifest().unwrap();
        let revision = manifest.revision().unwrap();
        manifest.omit_rejected_edits(&messages, work);
        assert_eq!(manifest.counts(std::iter::once(1)), [(0, 0)]);
        let report = manager
            .restore(
                1,
                Some(work),
                Some(revision),
                Some(&[Some("prompt".into())]),
                Some(&messages),
            )
            .unwrap();
        assert!(report.restored.is_empty() && report.deleted.is_empty());
        assert_eq!(std::fs::read(&file).unwrap(), b"manual");
        assert!(manager.list().is_empty());
    }

    #[test]
    fn additional_observed_path_blocks_partial_rollback_before_any_writes() {
        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path();
        let manager = CheckpointManager::new(work);
        let file = work.join("cart.py");
        std::fs::write(&file, "amount").unwrap();
        manager.snapshot_before_write(1, &file);
        std::fs::write(&file, "cost").unwrap();
        manager
            .observe_changes(1, Some("wrong"), work, ["another.py"], true)
            .unwrap();
        manager
            .observe_changes(1, None, work, ["cart.py", "__pycache__/cart.pyc"], true)
            .unwrap();
        assert!(
            manager.manifest().unwrap().entries[0]
                .outside_checkpoint
                .is_empty()
        );
        let before = manager.manifest().unwrap().revision().unwrap();
        assert!(
            manager
                .observe_changes(1, None, work, ["cart.py", "src/view.py"], false)
                .is_err()
        );
        assert_eq!(manager.manifest().unwrap().revision().unwrap(), before);
        manager
            .observe_changes(1, None, work, ["cart.py", "src/view.py"], true)
            .unwrap();
        let restored = CheckpointManager::new(work);
        let err = restored.rewind(1).unwrap_err().to_string();
        assert!(err.contains("partial workspace rewind blocked: view.py"));
        assert_eq!(std::fs::read(&file).unwrap(), b"cost");
        assert_eq!(restored.list().len(), 1);
    }

    #[test]
    fn snapshot_and_rewind_restores_content_and_deletes_new_files() {
        let tmp = tempfile::tempdir().unwrap();
        let session = tmp.path().join("session");
        let work = tmp.path().join("work");
        std::fs::create_dir_all(&work).unwrap();
        let manager = CheckpointManager::new(&session);

        let existing = work.join("existing.txt");
        std::fs::write(&existing, b"original").unwrap();
        let created = work.join("created.txt");

        // Turn 1: snapshot both files, then mutate.
        manager.snapshot_before_write(1, &existing);
        manager.snapshot_before_write(1, &created);
        std::fs::write(&existing, b"mutated").unwrap();
        std::fs::write(&created, b"brand new").unwrap();

        // Same file again in the same turn: earliest original is kept.
        manager.snapshot_before_write(1, &existing);
        let report = manager.rewind(1).unwrap();
        assert_eq!(report.restored, vec![existing.clone()]);
        assert_eq!(report.deleted, vec![created.clone()]);
        assert_eq!(std::fs::read(&existing).unwrap(), b"original");
        assert!(!created.exists());
    }

    #[test]
    fn rewind_cascades_earliest_snapshot_across_turns() {
        let tmp = tempfile::tempdir().unwrap();
        let session = tmp.path().join("session");
        let work = tmp.path().join("work");
        std::fs::create_dir_all(&work).unwrap();
        let manager = CheckpointManager::new(&session);

        let file = work.join("f.txt");
        std::fs::write(&file, b"v1").unwrap();
        manager.snapshot_before_write(1, &file);
        std::fs::write(&file, b"v2").unwrap();
        manager.snapshot_before_write(2, &file);
        std::fs::write(&file, b"v3").unwrap();

        // Rewind to turn 2: restores v2 (the state before prompt 2).
        manager.rewind(2).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"v2");

        // Rewind to turn 1: restores v1.
        manager.rewind(1).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"v1");
    }

    #[test]
    fn list_reports_turns_in_order() {
        let tmp = tempfile::tempdir().unwrap();
        let manager = CheckpointManager::new(tmp.path());
        let file = tmp.path().join("a.txt");
        manager.snapshot_before_write(2, &file);
        manager.snapshot_before_write(1, &file);
        let turns = manager.list();
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].turn, 1);
        assert_eq!(turns[1].turn, 2);
    }

    #[test]
    fn rewind_unknown_turn_errors() {
        let tmp = tempfile::tempdir().unwrap();
        let manager = CheckpointManager::new(tmp.path());
        assert!(manager.rewind(9).is_err());
    }

    #[test]
    fn rebind_switches_durable_session_without_leaking_cached_turn_state() {
        let tmp = tempfile::tempdir().unwrap();
        let first = tmp.path().join("first");
        let second = tmp.path().join("second");
        let work = tmp.path().join("work.txt");
        std::fs::write(&work, b"first original").unwrap();
        let manager = CheckpointManager::new(&first);
        manager.snapshot_before_write(1, &work);
        std::fs::write(&work, b"first changed").unwrap();

        manager.rebind(&second);
        assert!(manager.list().is_empty());
        manager.snapshot_before_write(1, &work);
        std::fs::write(&work, b"second changed").unwrap();
        manager.rewind(1).unwrap();
        assert_eq!(std::fs::read(&work).unwrap(), b"first changed");

        manager.rebind(&first);
        manager.rewind(1).unwrap();
        assert_eq!(std::fs::read(&work).unwrap(), b"first original");
    }
}
