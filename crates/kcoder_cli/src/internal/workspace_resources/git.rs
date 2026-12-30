pub use super::git_observation::{
    GitObservationExecutableUnavailable, run_git_observation_command,
};
use anyhow::{Context, Result};
use kcoder_app_protocol::DeviceExecuteResult;
use kcoder_process_supervisor::owned_process::OwnedProcess;
use std::borrow::Cow;
use std::fs::File;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

#[cfg(test)]
#[path = "git_branch_diff_tests.rs"]
mod branch_diff_tests;

#[cfg(windows)]
#[path = "../../app_server/git/windows_paths.rs"]
mod windows_paths;

#[cfg(windows)]
pub const NULL_DEVICE_PATH: &str = "NUL";
#[cfg(not(windows))]
pub const NULL_DEVICE_PATH: &str = "/dev/null";

pub async fn git_branch_diff_shortstat(
    cwd: &Path,
    max_bytes: usize,
    timeout: Duration,
    json: bool,
) -> Result<DeviceExecuteResult> {
    let deadline = tokio::time::Instant::now() + timeout;
    let comparison = git_branch_comparison(cwd, deadline).await?;
    // Legacy clients add their own untracked-file estimate to this text output.
    // Complete line totals and comparison metadata are explicitly opt-in.
    if !json {
        return run_git_command(
            cwd,
            &[
                "diff",
                "--shortstat",
                comparison.commit.as_deref().unwrap_or("HEAD"),
                "--",
                ".",
            ],
            max_bytes,
            remaining_git_timeout(deadline),
        )
        .await;
    }
    let result = branch_diff_output(cwd, &comparison, "--numstat", max_bytes, deadline).await?;
    if !result.success {
        return Ok(result);
    }
    let (mut additions, mut deletions, mut files, mut binary_files) = (0_u64, 0_u64, 0, 0);
    for line in result.stdout.as_str().unwrap_or_default().lines() {
        let mut fields = line.splitn(3, '\t');
        let added = fields.next().unwrap_or_default();
        let removed = fields.next().context("Invalid Git numstat output")?;
        files += 1;
        if added == "-" && removed == "-" {
            binary_files += 1;
        } else {
            additions += added.parse::<u64>().context("Invalid Git additions")?;
            deletions += removed.parse::<u64>().context("Invalid Git deletions")?;
        }
    }
    let stdout = serde_json::json!({
        "additions": additions, "deletions": deletions,
        "fileCount": files, "binaryFiles": binary_files,
        "comparison": comparison,
    });
    let output_bytes = serde_json::to_vec(&stdout)?.len();
    if output_bytes > max_bytes {
        return Ok(DeviceExecuteResult {
            success: false,
            exit_code: 1,
            stdout: "".into(),
            stderr: "git command output was truncated".into(),
        });
    }
    Ok(DeviceExecuteResult { stdout, ..result })
}

#[derive(serde::Serialize)]
struct GitBranchComparison {
    kind: &'static str,
    reference: Option<String>,
    commit: Option<String>,
}

async fn git_branch_comparison(
    cwd: &Path,
    deadline: tokio::time::Instant,
) -> Result<GitBranchComparison> {
    if let Some((reference, commit)) = git_default_merge_base(cwd, deadline).await? {
        return Ok(GitBranchComparison {
            kind: "merge-base",
            reference: Some(reference),
            commit: Some(commit),
        });
    }
    let head = run_git_command(
        cwd,
        &["rev-parse", "--verify", "--quiet", "HEAD"],
        4096,
        remaining_git_timeout(deadline),
    )
    .await?;
    if head.success {
        Ok(GitBranchComparison {
            kind: "head",
            reference: Some("HEAD".into()),
            commit: Some(head.stdout.as_str().unwrap_or_default().trim().to_string()),
        })
    } else {
        anyhow::ensure!(
            head.exit_code == 1,
            "Failed to resolve Git HEAD: {}",
            head.stderr
        );
        Ok(GitBranchComparison {
            kind: "empty",
            reference: None,
            commit: None,
        })
    }
}

async fn git_default_merge_base(
    cwd: &Path,
    deadline: tokio::time::Instant,
) -> Result<Option<(String, String)>> {
    let origin_head = run_git_command(
        cwd,
        &[
            "symbolic-ref",
            "--quiet",
            "--short",
            "refs/remotes/origin/HEAD",
        ],
        4096,
        remaining_git_timeout(deadline),
    )
    .await?;
    let mut candidates = Vec::new();
    if origin_head.success {
        let candidate = origin_head.stdout.as_str().unwrap_or_default().trim();
        if !candidate.is_empty() {
            candidates.push(candidate.to_string());
        }
    }
    candidates.extend(
        ["origin/main", "main", "origin/master", "master"]
            .into_iter()
            .map(str::to_string),
    );
    let mut base = None;
    for candidate in candidates {
        let revision = format!("{candidate}^{{commit}}");
        let result = run_git_command(
            cwd,
            &["rev-parse", "--verify", "--quiet", &revision],
            4096,
            remaining_git_timeout(deadline),
        )
        .await?;
        if result.success {
            base = Some(candidate);
            break;
        }
    }
    if let Some(base) = base {
        let merge_base = run_git_command(
            cwd,
            &["merge-base", &base, "HEAD"],
            4096,
            remaining_git_timeout(deadline),
        )
        .await?;
        if merge_base.success {
            let merge_base = merge_base.stdout.as_str().unwrap_or_default().trim();
            if !merge_base.is_empty() {
                return Ok(Some((base, merge_base.to_string())));
            }
        }
    }
    Ok(None)
}

pub async fn git_branch_diff(
    cwd: &Path,
    max_bytes: usize,
    timeout: Duration,
) -> Result<DeviceExecuteResult> {
    let deadline = tokio::time::Instant::now() + timeout;
    let comparison = git_branch_comparison(cwd, deadline).await?;
    branch_diff_output(cwd, &comparison, "--patch", max_bytes, deadline).await
}

async fn branch_diff_output(
    cwd: &Path,
    comparison: &GitBranchComparison,
    format: &str,
    max_bytes: usize,
    deadline: tokio::time::Instant,
) -> Result<DeviceExecuteResult> {
    let tracked = if let Some(commit) = &comparison.commit {
        run_git_command(
            cwd,
            &["diff", format, commit, "--", "."],
            max_bytes,
            remaining_git_timeout(deadline),
        )
        .await?
    } else {
        DeviceExecuteResult {
            success: true,
            exit_code: 0,
            stdout: "".into(),
            stderr: String::new(),
        }
    };
    append_untracked_git_output(
        cwd,
        tracked,
        format,
        comparison.commit.is_none(),
        max_bytes,
        deadline,
    )
    .await
}

/// Return text hunks and binary summaries relative to the index, including untracked files absent from native Git diff.
pub async fn git_working_diff(
    cwd: &Path,
    max_bytes: usize,
    timeout: Duration,
) -> Result<DeviceExecuteResult> {
    let deadline = tokio::time::Instant::now() + timeout;
    let tracked = run_git_command(
        cwd,
        &["-c", "core.quotePath=false", "diff", "--"],
        max_bytes,
        remaining_git_timeout(deadline),
    )
    .await?;
    append_untracked_git_output(cwd, tracked, "--patch", false, max_bytes, deadline).await
}

pub async fn git_last_commit_diff(
    cwd: &Path,
    max_bytes: usize,
    timeout: Duration,
) -> Result<DeviceExecuteResult> {
    let deadline = tokio::time::Instant::now() + timeout;
    let parent = run_git_command(
        cwd,
        &["rev-parse", "--verify", "--quiet", "HEAD^"],
        4096,
        remaining_git_timeout(deadline),
    )
    .await?;
    let args = if parent.success {
        vec!["-c", "core.quotePath=false", "diff", "HEAD^..HEAD", "--"]
    } else {
        vec![
            "-c",
            "core.quotePath=false",
            "show",
            "--format=",
            "HEAD",
            "--",
        ]
    };
    run_git_command(cwd, &args, max_bytes, remaining_git_timeout(deadline)).await
}

async fn append_untracked_git_output(
    cwd: &Path,
    tracked: DeviceExecuteResult,
    format: &str,
    include_tracked: bool,
    max_bytes: usize,
    deadline: tokio::time::Instant,
) -> Result<DeviceExecuteResult> {
    if !tracked.success {
        return Ok(tracked);
    }
    let mut output = tracked
        .stdout
        .as_str()
        .unwrap_or_default()
        .as_bytes()
        .to_vec();
    let mut args = vec!["ls-files", "--others", "--exclude-standard", "-z"];
    if include_tracked {
        args.extend(["--cached", "--deduplicate"]);
    }
    let files = run_git_command(cwd, &args, max_bytes, remaining_git_timeout(deadline)).await?;
    if !files.success {
        return Ok(files);
    }
    for file in files
        .stdout
        .as_str()
        .unwrap_or_default()
        .split('\0')
        .filter(|file| !file.is_empty())
    {
        if include_tracked {
            match std::fs::symlink_metadata(cwd.join(file)) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                result => {
                    result?;
                }
            }
        }
        let remaining = max_bytes.saturating_sub(output.len());
        if remaining == 0 {
            return Ok(DeviceExecuteResult {
                success: false,
                exit_code: 1,
                stdout: String::from_utf8_lossy(&output).into_owned().into(),
                stderr: "git command output was truncated".into(),
            });
        }
        let patch = run_git_command(
            cwd,
            &["diff", format, "--no-index", "--", NULL_DEVICE_PATH, file],
            remaining,
            remaining_git_timeout(deadline),
        )
        .await?;
        if !matches!(patch.exit_code, 0 | 1)
            || patch.stderr.contains("timed out")
            || patch.stderr.contains("truncated")
        {
            return Ok(patch);
        }
        output.extend_from_slice(patch.stdout.as_str().unwrap_or_default().as_bytes());
    }
    Ok(DeviceExecuteResult {
        success: true,
        exit_code: 0,
        stdout: String::from_utf8_lossy(&output).into_owned().into(),
        stderr: String::new(),
    })
}

fn remaining_git_timeout(deadline: tokio::time::Instant) -> Duration {
    deadline
        .checked_duration_since(tokio::time::Instant::now())
        .unwrap_or_else(|| Duration::from_millis(1))
}

/// Project stored reversible patches for review without modifying their persisted bytes or hash.
pub fn review_diff_without_binary_payload(patch: &str) -> Cow<'_, str> {
    if !patch.lines().any(|line| line == "GIT binary patch") {
        return Cow::Borrowed(patch);
    }
    let mut review = String::with_capacity(patch.len().min(64 * 1024));
    let mut in_binary_payload = false;
    for line in patch.split_inclusive('\n') {
        if line.starts_with("diff --git ") {
            in_binary_payload = false;
        }
        if line.trim_end_matches(['\r', '\n']) == "GIT binary patch" {
            review.push_str("Binary files differ\n");
            in_binary_payload = true;
        } else if !in_binary_payload {
            review.push_str(line);
        }
    }
    Cow::Owned(review)
}

pub async fn run_git_command(
    cwd: &Path,
    args: &[&str],
    max_stdout_bytes: usize,
    timeout: Duration,
) -> Result<DeviceExecuteResult> {
    run_git_command_inner(
        cwd,
        args,
        max_stdout_bytes,
        timeout,
        false,
        GitStdin::Null,
        None,
        None,
    )
    .await
}

pub async fn run_git_command_with_auth(
    cwd: &Path,
    args: &[&str],
    max_stdout_bytes: usize,
    timeout: Duration,
) -> Result<DeviceExecuteResult> {
    run_git_command_inner(
        cwd,
        args,
        max_stdout_bytes,
        timeout,
        true,
        GitStdin::Null,
        None,
        None,
    )
    .await
}

pub async fn run_git_command_with_stdin(
    cwd: &Path,
    args: &[&str],
    stdin: &str,
    max_stdout_bytes: usize,
    timeout: Duration,
) -> Result<DeviceExecuteResult> {
    run_git_command_inner(
        cwd,
        args,
        max_stdout_bytes,
        timeout,
        false,
        GitStdin::Text(stdin),
        None,
        None,
    )
    .await
}

pub async fn run_git_command_with_index(
    cwd: &Path,
    args: &[&str],
    index_file: &Path,
    max_stdout_bytes: usize,
    timeout: Duration,
) -> Result<DeviceExecuteResult> {
    run_git_command_inner(
        cwd,
        args,
        max_stdout_bytes,
        timeout,
        false,
        GitStdin::Null,
        Some(index_file),
        None,
    )
    .await
}

/// Same as [`run_git_command_with_index`] but with stdin (pathspec pruning).
pub async fn run_git_command_with_index_and_stdin(
    cwd: &Path,
    args: &[&str],
    index_file: &Path,
    stdin: &str,
    max_stdout_bytes: usize,
    timeout: Duration,
) -> Result<DeviceExecuteResult> {
    run_git_command_inner(
        cwd,
        args,
        max_stdout_bytes,
        timeout,
        false,
        GitStdin::Text(stdin),
        Some(index_file),
        None,
    )
    .await
}

// Private-repository commands require explicit isolated git-dir, work-tree, index,
// stdin, and output bounds. Keeping these security parameters visible at call sites
// is easier to audit than hiding them in an untyped tuple.
#[allow(clippy::too_many_arguments)]
/// A bare repository needs `HEAD` and `config`; a Git build whose template directory is
/// unavailable creates only `objects/` and `refs/`, and standard tools then refuse to open the
/// snapshot repository ("not a git repository"). Write the two files ourselves so snapshots
/// stay inspectable, and repair repositories created before this fix.
pub fn ensure_bare_snapshot_layout(repository: &Path) -> std::io::Result<bool> {
    let mut repaired = false;
    let head = repository.join("HEAD");
    if !head.exists() {
        std::fs::write(&head, "ref: refs/heads/main\n")?;
        repaired = true;
    }
    let config = repository.join("config");
    if !config.exists() {
        std::fs::write(
            &config,
            "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = true\n",
        )?;
        repaired = true;
    }
    Ok(repaired)
}

#[expect(
    clippy::too_many_arguments,
    reason = "Preserve explicit process, repository, timeout and output ownership inputs"
)]
pub async fn run_git_command_with_private_repository(
    cwd: &Path,
    args: &[&str],
    git_dir: &Path,
    work_tree: Option<&Path>,
    index_file: Option<&Path>,
    stdin: Option<&str>,
    max_stdout_bytes: usize,
    timeout: Duration,
) -> Result<DeviceExecuteResult> {
    run_git_command_inner(
        cwd,
        args,
        max_stdout_bytes,
        timeout,
        false,
        stdin.map_or(GitStdin::Null, GitStdin::Text),
        index_file,
        Some((git_dir, work_tree)),
    )
    .await
}

/// Supply bytes from a caller-owned, already positioned spool to an isolated
/// repository. Only the open handle is passed, with no worktree override.
pub async fn run_git_command_with_private_repository_input_file(
    cwd: &Path,
    args: &[&str],
    git_dir: &Path,
    input: File,
    max_stdout_bytes: usize,
    timeout: Duration,
) -> Result<DeviceExecuteResult> {
    run_git_command_inner(
        cwd,
        args,
        max_stdout_bytes,
        timeout,
        false,
        GitStdin::File(input),
        None,
        Some((git_dir, None)),
    )
    .await
}

enum GitStdin<'a> {
    Null,
    Text(&'a str),
    File(File),
}

#[allow(clippy::too_many_arguments)]
async fn run_git_command_inner(
    cwd: &Path,
    args: &[&str],
    max_stdout_bytes: usize,
    timeout: Duration,
    preserve_ssh_agent: bool,
    stdin: GitStdin<'_>,
    index_file: Option<&Path>,
    private_repository: Option<(&Path, Option<&Path>)>,
) -> Result<DeviceExecuteResult> {
    let deadline = tokio::time::Instant::now() + timeout;
    #[cfg(windows)]
    let executable = tokio::time::timeout_at(deadline, super::windows_git_executable::resolve(cwd))
        .await
        .context("Git executable lookup timed out")??;
    // Declared before the process owner: aliases remain pinned until its Drop kills the Job.
    #[cfg(windows)]
    let aliases = private_repository
        .filter(|(git_dir, work_tree)| {
            windows_paths::GitPaths::needed(cwd, git_dir, *work_tree, index_file)
        })
        .map(|(git_dir, work_tree)| {
            windows_paths::GitPaths::new(
                cwd,
                git_dir,
                work_tree,
                index_file,
                args == ["init", "--bare"],
            )
        })
        .transpose()?;
    #[cfg(windows)]
    let (cwd, args, index_file, private_repository) = if let Some(alias) = &aliases {
        (
            alias.cwd.as_path(),
            if alias.initialized {
                &["rev-parse", "--is-bare-repository"][..]
            } else {
                args
            },
            alias.index.as_deref(),
            Some((alias.git_dir.as_path(), alias.work_tree.as_deref())),
        )
    } else {
        (cwd, args, index_file, private_repository)
    };
    #[cfg(windows)]
    let mut command = Command::new(&executable.path);
    #[cfg(not(windows))]
    let mut command = Command::new("git");
    if private_repository.is_some() {
        // Snapshot/review children must not inherit executable user configuration.
        command.args([
            "-c",
            "init.templateDir=",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.untrackedCache=false",
            "-c",
            "core.autocrlf=false",
            "-c",
            "core.safecrlf=false",
        ]);
        command.args([
            "-c",
            &format!("core.attributesFile={NULL_DEVICE_PATH}"),
            "-c",
            &format!("core.hooksPath={NULL_DEVICE_PATH}"),
        ]);
    }
    #[cfg(windows)]
    if private_repository.is_some() {
        // Private snapshot paths include the target profile and can exceed MAX_PATH.
        // Keep the override scoped to this child, without changing user Git settings.
        command.args(["-c", "core.longpaths=true"]);
    }
    let (stdin, input_text) = match stdin {
        GitStdin::Null => (Stdio::null(), None),
        GitStdin::Text(input) => (Stdio::piped(), Some(input)),
        GitStdin::File(input) => (Stdio::from(input), None),
    };
    command
        .args(args)
        .current_dir(cwd)
        .stdin(stdin)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .env_clear()
        .env(
            "PATH",
            std::env::var_os("PATH").unwrap_or_else(|| "/usr/local/bin:/usr/bin:/bin".into()),
        )
        .env("LC_ALL", "C")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0");
    if let Some(index_file) = index_file {
        command.env("GIT_INDEX_FILE", index_file);
    }
    if let Some((git_dir, work_tree)) = private_repository {
        command
            .env("GIT_DIR", git_dir)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_SYSTEM", NULL_DEVICE_PATH)
            .env("GIT_CONFIG_GLOBAL", NULL_DEVICE_PATH)
            .env("GIT_ATTR_NOSYSTEM", "1");
        if let Some(work_tree) = work_tree {
            command.env("GIT_WORK_TREE", work_tree);
        }
    }
    for key in ["HOME", "USER", "LOGNAME", "XDG_CONFIG_HOME"] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    #[cfg(windows)]
    {
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        for key in [
            "SystemRoot",
            "WINDIR",
            "TEMP",
            "TMP",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "COMSPEC",
            "PATHEXT",
        ] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
    }
    if preserve_ssh_agent && let Some(value) = std::env::var_os("SSH_AUTH_SOCK") {
        command.env("SSH_AUTH_SOCK", value);
    }
    #[cfg(target_os = "linux")]
    crate::managed_worktrees::pilot::retain_in_git(&mut command)?;
    let mut owned = OwnedProcess::spawn(&mut command).context("failed to start git")?;
    let stdout = owned
        .child
        .stdout
        .take()
        .context("git stdout was not captured")?;
    let stderr = owned
        .child
        .stderr
        .take()
        .context("git stderr was not captured")?;
    let child_stdin = owned.child.stdin.take();
    let mut stdout_output = (Vec::new(), false);
    let mut stderr_output = (Vec::new(), false);
    let work = async {
        let write = async {
            if let Some(input) = input_text {
                let mut child_stdin = child_stdin.context("git stdin was not captured")?;
                child_stdin
                    .write_all(input.as_bytes())
                    .await
                    .context("failed to write git stdin")?;
                child_stdin
                    .shutdown()
                    .await
                    .context("failed to close git stdin")?;
            }
            Ok::<_, anyhow::Error>(())
        };
        let wait = async {
            let status = owned.child.wait().await.context("failed to wait for git")?;
            // Git can exit before an owned hook/filter closes its inherited pipes.
            owned.terminate_group();
            Ok::<_, anyhow::Error>(status)
        };
        let (status, (), (), ()) = tokio::try_join!(
            wait,
            read_bounded_output(stdout, max_stdout_bytes, &mut stdout_output),
            read_bounded_output(stderr, 64 * 1024, &mut stderr_output),
            write,
        )?;
        Ok::<_, anyhow::Error>(status)
    };
    let result = tokio::time::timeout_at(deadline, Box::pin(work)).await;
    // The same owner also cleans a dropped future. Normal errors await bounded reaping.
    owned
        .finish()
        .await
        .context("failed to clean up owned git processes")?;
    let (status, timed_out) = match result {
        Ok(result) => (Some(result?), false),
        Err(_) => (None, true),
    };
    let (stdout, stdout_truncated) = stdout_output;
    let (stderr, stderr_truncated) = stderr_output;
    let mut stderr = String::from_utf8_lossy(&stderr).into_owned();
    if timed_out {
        stderr.push_str(if stderr.is_empty() {
            "git command timed out; it may have changed repository state, refresh status before retrying"
        } else {
            "\ngit command timed out; it may have changed repository state, refresh status before retrying"
        });
    }
    if stdout_truncated || stderr_truncated {
        stderr.push_str(if stderr.is_empty() {
            "git command output was truncated"
        } else {
            "\ngit command output was truncated"
        });
    }
    Ok(DeviceExecuteResult {
        success: status
            .as_ref()
            .is_some_and(std::process::ExitStatus::success)
            && !timed_out
            && !stdout_truncated,
        exit_code: status
            .and_then(|status| status.code())
            .unwrap_or(if timed_out { 124 } else { 1 }),
        stdout: String::from_utf8_lossy(&stdout).into_owned().into(),
        stderr,
    })
}

type GitOutput = (Vec<u8>, bool);

async fn read_bounded_output<R>(mut reader: R, limit: usize, output: &mut GitOutput) -> Result<()>
where
    R: tokio::io::AsyncRead + Unpin,
{
    let (retained, truncated) = output;
    let mut buffer = [0_u8; 8192];
    loop {
        let read = reader.read(&mut buffer).await?;
        if read == 0 {
            break;
        }
        let remaining = limit.saturating_sub(retained.len());
        retained.extend_from_slice(&buffer[..read.min(remaining)]);
        *truncated |= read > remaining;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn isolated_git_reads_binary_input_from_the_held_file_position() {
        use std::io::{Seek, SeekFrom, Write};

        let fixture = tempfile::tempdir().unwrap();
        let repository = fixture.path().join("private.git");
        let timeout = Duration::from_secs(15);
        let initialized = run_git_command_with_private_repository(
            fixture.path(),
            &["init", "--bare"],
            &repository,
            None,
            None,
            None,
            4096,
            timeout,
        )
        .await
        .unwrap();
        assert!(initialized.success, "{}", initialized.stderr);
        ensure_bare_snapshot_layout(&repository).unwrap();

        let binary = [0, 0xff, b'\r', b'\n'];
        std::fs::write(fixture.path().join("expected.bin"), binary).unwrap();
        let mut input = tempfile::tempfile_in(fixture.path()).unwrap();
        input.write_all(b"skip").unwrap();
        input.write_all(b"blob\nmark :1\ndata 4\n").unwrap();
        input.write_all(&binary).unwrap();
        input
            .write_all(b"\ncommit refs/heads/fixture\ncommitter Fixture <fixture@invalid> 1700000000 +0000\ndata 7\nfixture\nM 100644 :1 evidence.bin\n\ndone\n")
            .unwrap();
        input.seek(SeekFrom::Start(4)).unwrap();
        let imported = run_git_command_with_private_repository_input_file(
            fixture.path(),
            &["fast-import", "--quiet", "--done"],
            &repository,
            input,
            4096,
            timeout,
        )
        .await
        .unwrap();
        assert!(imported.success, "{}", imported.stderr);
        let actual = run_git_command_with_private_repository(
            fixture.path(),
            &["rev-parse", "refs/heads/fixture:evidence.bin"],
            &repository,
            None,
            None,
            None,
            4096,
            timeout,
        )
        .await
        .unwrap();
        assert!(actual.success, "{}", actual.stderr);
        let expected = run_git_command_with_private_repository(
            fixture.path(),
            &["hash-object", "--", "expected.bin"],
            &repository,
            None,
            None,
            None,
            4096,
            timeout,
        )
        .await
        .unwrap();
        assert!(expected.success, "{}", expected.stderr);
        assert_eq!(actual.stdout.as_str(), expected.stdout.as_str());
    }

    #[tokio::test]
    async fn git_output_drain_preserves_output_and_truncation_markers() {
        let mut output = (Vec::new(), false);
        read_bounded_output(&b"output"[..], 3, &mut output)
            .await
            .unwrap();
        assert_eq!(output, (b"out".to_vec(), true));
        let mut diagnostic = (Vec::new(), false);
        read_bounded_output(&b"warning"[..], 64, &mut diagnostic)
            .await
            .unwrap();
        assert_eq!(diagnostic, (b"warning".to_vec(), false));
    }

    #[cfg(target_os = "linux")]
    fn fixture_running(pid: u32) -> bool {
        std::fs::read_to_string(format!("/proc/{pid}/stat"))
            .ok()
            .and_then(|stat| {
                stat.rsplit_once(") ")
                    .map(|(_, fields)| !fields.starts_with('Z'))
            })
            .unwrap_or(false)
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn git_timeout_cleans_owned_hook_and_job() {
        use std::os::unix::fs::PermissionsExt;
        let workspace = tempfile::tempdir().unwrap();
        let cwd = workspace.path();
        git(cwd, &["init", "-b", "main"]).await;
        git(cwd, &["config", "user.name", "Fixture"]).await;
        git(cwd, &["config", "user.email", "fixture@example.invalid"]).await;
        let hook = cwd.join(".git/hooks/pre-commit");
        std::fs::write(&hook, "#!/bin/sh\necho $PPID > git-leader\necho $$ > git-hook\nsleep 30 &\necho $! > git-job\nwait\n").unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        let result = run_git_command(
            cwd,
            &["commit", "--allow-empty", "-m", "fixture"],
            4096,
            Duration::from_millis(250),
        )
        .await;
        let pids = ["git-leader", "git-hook", "git-job"].map(|name| {
            std::fs::read_to_string(cwd.join(name))
                .unwrap()
                .trim()
                .parse::<u32>()
                .unwrap()
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        let alive = pids
            .into_iter()
            .filter(|pid| fixture_running(*pid))
            .collect::<Vec<_>>();
        for pid in &alive {
            unsafe {
                libc::kill(*pid as libc::pid_t, libc::SIGKILL);
            }
        }
        assert!(
            alive.is_empty(),
            "Git timeout leaked owned processes {alive:?}"
        );
        assert_eq!(result.unwrap().exit_code, 124);
        assert!(
            run_git_command(
                cwd,
                &["status", "--porcelain"],
                4096,
                Duration::from_secs(2)
            )
            .await
            .unwrap()
            .success
        );
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn git_leader_exit_closes_owned_inherited_pipes() {
        let workspace = tempfile::tempdir().unwrap();
        git(workspace.path(), &["init", "-b", "main"]).await;
        let result = run_git_command(
            workspace.path(),
            &[
                "-c",
                "alias.fixture=!sleep 30 & echo $! > git-job",
                "fixture",
            ],
            4096,
            Duration::from_secs(1),
        )
        .await;
        let pid = std::fs::read_to_string(workspace.path().join("git-job"))
            .unwrap()
            .trim()
            .parse::<u32>()
            .unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        let alive = fixture_running(pid);
        if alive {
            unsafe {
                libc::kill(pid as libc::pid_t, libc::SIGKILL);
            }
        }
        assert!(!alive, "Git leader exit retained an owned inherited pipe");
        assert!(result.unwrap().success);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn git_dropped_future_cleans_owned_job() {
        let workspace = tempfile::tempdir().unwrap();
        let cwd = workspace.path().to_path_buf();
        git(&cwd, &["init", "-b", "main"]).await;
        let task = tokio::spawn(async move {
            run_git_command(
                &cwd,
                &[
                    "-c",
                    "alias.fixture=!sleep 30 & echo $! > git-job; wait",
                    "fixture",
                ],
                4096,
                Duration::from_secs(30),
            )
            .await
        });
        let pid = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let Ok(value) = std::fs::read_to_string(workspace.path().join("git-job"))
                    && let Ok(pid) = value.trim().parse::<u32>()
                {
                    break pid;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
        while fixture_running(pid) && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let alive = fixture_running(pid);
        if alive {
            unsafe {
                libc::kill(pid as libc::pid_t, libc::SIGKILL);
            }
        }
        assert!(!alive, "cancelled Git future leaked owned job {pid}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn git_stdin_write_uses_the_operation_deadline() {
        let workspace = tempfile::tempdir().unwrap();
        let input = "x".repeat(2 * 1024 * 1024);
        let started = std::time::Instant::now();
        let result = run_git_command_with_stdin(
            workspace.path(),
            &["-c", "alias.fixture=!sleep 2", "fixture"],
            &input,
            4096,
            Duration::from_millis(100),
        )
        .await;
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "stdin write escaped operation deadline: {:?}",
            started.elapsed()
        );
        assert_eq!(result.unwrap().exit_code, 124);
    }

    async fn git(cwd: &Path, args: &[&str]) {
        let result = run_git_command(cwd, args, 4096, Duration::from_secs(10))
            .await
            .unwrap();
        assert!(result.success, "git {args:?}: {}", result.stderr);
    }

    #[tokio::test]
    async fn text_review_still_enforces_the_output_limit() {
        let workspace = tempfile::tempdir().unwrap();
        git(workspace.path(), &["init", "-b", "main"]).await;
        std::fs::write(
            workspace.path().join("large.txt"),
            "text line\n".repeat(10_000),
        )
        .unwrap();
        let result = git_working_diff(workspace.path(), 4096, Duration::from_secs(10))
            .await
            .unwrap();
        assert!(!result.success);
        assert!(result.stderr.contains("git command output was truncated"));
        assert!(result.stdout.as_str().unwrap().len() <= 4096);
    }

    #[test]
    fn stored_patch_review_preserves_neighboring_text_hunks_and_original_bytes() {
        let text = "diff --git a/readme b/readme\n--- a/readme\n+++ b/readme\n@@ -1 +1 @@\n-old\n+GIT binary patch\n";
        assert!(matches!(
            review_diff_without_binary_payload(text),
            Cow::Borrowed(_)
        ));
        let binary = "diff --git a/picture.png b/picture.png\nindex 123..456 100644\nGIT binary patch\nliteral 1300000\nzOpaquePayload\n\nliteral 0\nHcmV?d00001\n\n";
        let patch = format!("{text}{binary}{text}");
        let expected = format!(
            "{text}diff --git a/picture.png b/picture.png\nindex 123..456 100644\nBinary files differ\n{text}"
        );
        assert_eq!(review_diff_without_binary_payload(&patch), expected);
        assert_eq!(patch, format!("{text}{binary}{text}"));
    }
}

#[cfg(test)]
mod bare_snapshot_layout_tests {
    use super::*;

    fn git_is_bare(repository: &Path) -> String {
        let output = std::process::Command::new("git")
            .arg(format!("--git-dir={}", repository.display()))
            .args(["rev-parse", "--is-bare-repository"])
            .output()
            .expect("git must be available in tests");
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    #[test]
    fn repairs_a_template_less_repository_and_stays_idempotent() {
        let temp = tempfile::tempdir().unwrap();
        let repository = temp.path().join("snapshot-repository");
        std::fs::create_dir_all(repository.join("objects")).unwrap();
        std::fs::create_dir_all(repository.join("refs")).unwrap();
        assert_ne!(git_is_bare(&repository), "true");

        assert!(ensure_bare_snapshot_layout(&repository).unwrap());
        assert_eq!(git_is_bare(&repository), "true");
        assert!(!ensure_bare_snapshot_layout(&repository).unwrap());
    }
}
