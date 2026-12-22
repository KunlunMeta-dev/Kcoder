use super::*;
use std::sync::LazyLock;

const MAX_SHELL_SNAPSHOT_FILES: usize = 20_000;
const MAX_SHELL_REPORTED_CHANGED_FILES: usize = 200;
const MEMORY_SNAPSHOT_BUDGET: Duration = Duration::from_millis(150);
static MEMORY_SNAPSHOT_WORKERS: LazyLock<Arc<tokio::sync::Semaphore>> =
    LazyLock::new(|| Arc::new(tokio::sync::Semaphore::new(4)));

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ShellFileSnapshotPurpose {
    FileChangedHook,
    Memory,
}

pub(super) fn normalize_tool_path(path: &str, cwd: &Path) -> String {
    let raw = Path::new(path);
    let candidate = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        cwd.join(raw)
    };
    if let Ok(rel) = candidate.strip_prefix(cwd) {
        let rel = rel.to_string_lossy().to_string();
        if !rel.is_empty() {
            return rel;
        }
    }
    candidate.to_string_lossy().to_string()
}

pub(super) fn normalize_existing_path(path: PathBuf, cwd: &Path) -> String {
    if let Ok(rel) = path.strip_prefix(cwd) {
        let rel = rel.to_string_lossy().to_string();
        if !rel.is_empty() {
            return rel;
        }
    }
    path.to_string_lossy().to_string()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct FileSnapshotEntry {
    pub(super) len: u64,
    pub(super) modified_ns: u128,
}

pub(super) type FileSnapshot = HashMap<String, FileSnapshotEntry>;

pub(super) fn should_track_shell_file_changes(
    tool_name: &str,
    tool: &dyn kcoder_tools::Tool,
    input: &Value,
) -> bool {
    is_shell_tool_name(tool_name)
        && !input
            .get("run_in_background")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        && !kcoder_tools::is_builtin_shell_inspection(tool, input)
}

pub(super) fn is_shell_tool_name(tool_name: &str) -> bool {
    matches!(tool_name, "bash" | "PowerShell")
}

pub(super) fn is_direct_file_mutation_tool_name(tool_name: &str) -> bool {
    matches!(
        tool_name,
        "write" | "edit" | "apply_patch" | "FileWriteTool" | "FileEditTool" | "ApplyPatchTool"
    )
}

fn snapshot_files(cwd: &Path, deadline: Option<Instant>) -> Option<FileSnapshot> {
    let mut snapshot = HashMap::new();
    let mut count = 0usize;
    collect_snapshot_files(cwd, cwd, &mut snapshot, &mut count, deadline)?;
    deadline
        .is_none_or(|deadline| Instant::now() < deadline)
        .then_some(snapshot)
}

pub(super) async fn snapshot_files_async(
    cwd: PathBuf,
    purpose: ShellFileSnapshotPurpose,
) -> Option<FileSnapshot> {
    let (permit, deadline) = match purpose {
        ShellFileSnapshotPurpose::FileChangedHook => (None, None),
        ShellFileSnapshotPurpose::Memory => {
            // Keep a worker slot through a blocked filesystem call, even after
            // the tool has stopped waiting for its advisory observation.
            let permit = Arc::clone(&MEMORY_SNAPSHOT_WORKERS)
                .try_acquire_owned()
                .ok()?;
            (Some(permit), Some(Instant::now() + MEMORY_SNAPSHOT_BUDGET))
        }
    };
    let worker = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        snapshot_files(&cwd, deadline)
    });
    let result = if let Some(deadline) = deadline {
        tokio::time::timeout_at(deadline.into(), worker)
            .await
            .ok()?
    } else {
        worker.await
    };
    result.unwrap_or_else(|error| {
        warn!("shell file snapshot worker failed: {error}");
        None
    })
}

fn collect_snapshot_files(
    root: &Path,
    dir: &Path,
    snapshot: &mut FileSnapshot,
    count: &mut usize,
    deadline: Option<Instant>,
) -> Option<()> {
    if *count > MAX_SHELL_SNAPSHOT_FILES
        || deadline.is_some_and(|deadline| Instant::now() >= deadline)
    {
        return None;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return Some(());
    };

    for entry in entries.flatten() {
        if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            return None;
        }
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if should_skip_shell_snapshot_dir(&name) {
                continue;
            }
            collect_snapshot_files(root, &path, snapshot, count, deadline)?;
        } else if file_type.is_file() {
            *count += 1;
            if *count > MAX_SHELL_SNAPSHOT_FILES {
                return None;
            }
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            let modified_ns = metadata
                .modified()
                .ok()
                .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_nanos())
                .unwrap_or_default();
            let key = normalize_existing_path(path, root);
            snapshot.insert(
                key,
                FileSnapshotEntry {
                    len: metadata.len(),
                    modified_ns,
                },
            );
        }
    }

    Some(())
}

fn should_skip_shell_snapshot_dir(name: &str) -> bool {
    matches!(
        name,
        ".git" | "target" | "node_modules" | "dist" | "build" | ".next"
    )
}

pub(super) fn changed_snapshot_paths(
    before: &FileSnapshot,
    after: &FileSnapshot,
) -> (Vec<String>, bool) {
    let mut paths = Vec::new();
    for (path, before_entry) in before {
        if after.get(path) != Some(before_entry) {
            paths.push(path.clone());
        }
    }
    for path in after.keys() {
        if !before.contains_key(path) {
            paths.push(path.clone());
        }
    }
    paths.sort();
    paths.dedup();
    let truncated = paths.len() > MAX_SHELL_REPORTED_CHANGED_FILES;
    if truncated {
        paths.truncate(MAX_SHELL_REPORTED_CHANGED_FILES);
    }
    (paths, truncated)
}

/// Resolve explicit paths for skill matching and advisory file observations.
/// Arbitrary payload strings (commands, document bodies, URLs) are not paths.
pub(super) fn collect_touched_paths(tool_name: &str, input: &Value, cwd: &Path) -> Vec<String> {
    let mut paths = Vec::new();
    if matches!(tool_name, "apply_patch" | "ApplyPatchTool")
        && let Some(patch) = input.get("patch").and_then(Value::as_str)
    {
        for path in kcoder_tools::apply_patch::patch_affected_paths(patch) {
            collect_existing_path(&path, cwd, &mut paths);
        }
    }
    collect_touched_paths_inner(input, cwd, &mut paths);
    paths
}

fn collect_touched_paths_inner(value: &Value, cwd: &Path, out: &mut Vec<String>) {
    match value {
        Value::Array(arr) => {
            for v in arr {
                collect_touched_paths_inner(v, cwd, out);
            }
        }
        Value::Object(map) => {
            for (key, value) in map {
                match key.as_str() {
                    "path" | "file_path" | "target_file" | "target_path" | "source_path"
                    | "output_path" | "directory" => {
                        if let Some(path) = value.as_str() {
                            collect_existing_path(path, cwd, out);
                        }
                    }
                    "paths" | "file_paths" => {
                        if let Some(paths) = value.as_array() {
                            for path in paths.iter().filter_map(Value::as_str) {
                                collect_existing_path(path, cwd, out);
                            }
                        }
                    }
                    _ => collect_touched_paths_inner(value, cwd, out),
                }
            }
        }
        _ => {}
    }
}

fn collect_existing_path(value: &str, cwd: &Path, out: &mut Vec<String>) {
    if value.is_empty() {
        return;
    }
    let candidate = cwd.join(value);
    let relative = candidate
        .strip_prefix(cwd)
        .unwrap_or(&candidate)
        .to_string_lossy();
    if !relative.is_empty()
        && !out.iter().any(|observed| observed == relative.as_ref())
        && candidate.exists()
    {
        out.push(relative.into_owned());
    }
}

impl QueryEngine {
    pub(super) fn shell_file_snapshot_purpose(
        &self,
        tool_name: &str,
        tool: &dyn kcoder_tools::Tool,
        input: &Value,
    ) -> Option<ShellFileSnapshotPurpose> {
        if !should_track_shell_file_changes(tool_name, tool, input) {
            return None;
        }
        if self
            .hook_registry
            .has_hook_actions(kcoder_hooks::HookEvent::FileChanged, None)
        {
            return Some(ShellFileSnapshotPurpose::FileChangedHook);
        }
        (!self.memory_writes_isolated() && self.auto_tool_memory_enabled_for_tool(tool_name))
            .then_some(ShellFileSnapshotPurpose::Memory)
    }

    pub(super) fn record_file_change_observation(
        &self,
        tool_call_id: &str,
        tool_name: &str,
        paths: &[String],
        truncated: bool,
    ) {
        if !self.auto_tool_memory_enabled_for_tool(tool_name) {
            return;
        }
        if paths.is_empty() {
            return;
        }
        let mut bundle = self.memory_observer_event_bundle();
        bundle.add_file_change_event(tool_call_id, tool_name, paths, truncated);
        self.record_memory_observer_bundle(bundle);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_expired_advisory_snapshot_does_not_return_a_partial_baseline() {
        let workspace = tempfile::tempdir().unwrap();
        fs::write(workspace.path().join("file.txt"), "tracked bytes").unwrap();
        assert!(snapshot_files(workspace.path(), Some(Instant::now())).is_none());
        assert_eq!(snapshot_files(workspace.path(), None).unwrap().len(), 1);
    }

    #[test]
    fn memory_snapshot_does_not_wait_for_a_busy_blocking_pool() {
        let workspace = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .max_blocking_threads(1)
            .build()
            .unwrap();
        runtime.block_on(async {
            let (started, starting) = tokio::sync::oneshot::channel();
            let (release, blocked) = std::sync::mpsc::channel();
            let occupation = tokio::task::spawn_blocking(move || {
                started.send(()).unwrap();
                blocked.recv().unwrap();
            });
            starting.await.unwrap();
            let result = tokio::time::timeout(
                Duration::from_secs(2),
                snapshot_files_async(
                    workspace.path().to_owned(),
                    ShellFileSnapshotPurpose::Memory,
                ),
            )
            .await;
            release.send(()).unwrap();
            occupation.await.unwrap();
            assert!(
                result
                    .expect("the advisory deadline should expire")
                    .is_none()
            );
        });
    }
}
