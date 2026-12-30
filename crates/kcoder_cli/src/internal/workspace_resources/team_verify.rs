//! Verify two reviewed local branch tips and their exact merge tree. No source refs are updated.
use crate::managed_worktrees::{GitWriteLease, valid_git_object_id};
use anyhow::{Context, Result, ensure};
use kcoder_config::PrivateDirectory;
use kcoder_process_supervisor::owned_process;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::{
    path::{Component, Path, PathBuf},
    process::Output,
    time::Duration,
};
use tokio::process::Command;

mod feedback;
pub use feedback::{feedback_head, feedback_source};
mod retention;
pub use retention::{PreparedRetention, RetentionSpec};
mod site;
pub mod worker;
pub use site::{Checkout, changed_lines, inspect_checkout};

#[cfg(test)]
mod tests;

const OUTPUT_LIMIT: usize = 4 * 1024 * 1024;
const MAX_CONTENT: u64 = 256 * 1024 * 1024;
const GIT: &str = "/usr/bin/git";

fn digest(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

// No new network sockets for either Git or Node. Node additionally denies subprocesses,
// native add-ons and writes. The explicit authorization still requires trusted tests.
fn offline(command: &mut Command) {
    let mut filter = vec![libc::sock_filter {
        code: 0x20,
        jt: 0,
        jf: 0,
        k: 0,
    }];
    for nr in [
        libc::SYS_socket,
        libc::SYS_connect,
        libc::SYS_sendto,
        libc::SYS_sendmsg,
        libc::SYS_io_uring_setup,
        libc::SYS_setsid,
        libc::SYS_setpgid,
    ] {
        filter.push(libc::sock_filter {
            code: 0x15,
            jt: 0,
            jf: 1,
            k: nr as u32,
        });
        filter.push(libc::sock_filter {
            code: 0x06,
            jt: 0,
            jf: 0,
            k: libc::SECCOMP_RET_ERRNO | libc::EPERM as u32,
        });
    }
    filter.push(libc::sock_filter {
        code: 0x06,
        jt: 0,
        jf: 0,
        k: libc::SECCOMP_RET_ALLOW,
    });
    // SAFETY: the child uses only inherited memory and async-signal-safe syscalls before exec.
    unsafe {
        command.pre_exec(move || {
            let program = libc::sock_fprog {
                len: filter.len() as u16,
                filter: filter.as_ptr().cast_mut(),
            };
            if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0
                || libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &program) != 0
            {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

async fn run(command: &mut Command) -> Result<Output> {
    run_input(command, None).await
}

async fn run_input(command: &mut Command, input: Option<&[u8]>) -> Result<Output> {
    offline(command);
    let out = owned_process::output(
        command,
        input,
        OUTPUT_LIMIT,
        32768,
        Duration::from_secs(30),
        None,
    )
    .await?;
    ensure!(
        out.stdout.len() <= OUTPUT_LIMIT && out.stderr.len() <= 32768,
        "output_limit_exceeded"
    );
    Ok(out)
}

struct LocalGit {
    cwd: PathBuf,
    objects: Option<PathBuf>,
}
impl LocalGit {
    fn command(&self, args: &[&str]) -> Command {
        let mut cmd = Command::new(GIT);
        cmd.current_dir(&self.cwd)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("GIT_NO_REPLACE_OBJECTS", "1")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_ATTR_NOSYSTEM", "1")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_TERMINAL_PROMPT", "0")
            .args([
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "protocol.allow=never",
                "-c",
                "core.attributesFile=/dev/null",
                "-c",
                "init.templateDir=",
            ])
            .args(args);
        if let Some(objects) = &self.objects {
            cmd.env("GIT_ALTERNATE_OBJECT_DIRECTORIES", objects);
        }
        cmd
    }
    async fn execute(&self, args: &[&str]) -> Result<Output> {
        run(&mut self.command(args)).await
    }
    async fn text(&self, args: &[&str]) -> Result<String> {
        let out = self.execute(args).await?;
        ensure!(out.status.success(), "local Git {} failed", args[0]);
        Ok(String::from_utf8(out.stdout)?
            .trim_end_matches(['\n', '\r'])
            .to_owned())
    }
    async fn source_identity(&self) -> Result<(String, PathBuf)> {
        let top = self.text(&["rev-parse", "--show-toplevel"]).await?;
        ensure!(Path::new(&top) == self.cwd, "repo_must_be_checkout_root");
        let common = self
            .text(&["rev-parse", "--path-format=absolute", "--git-common-dir"])
            .await?;
        ensure!(
            Path::new(&common).is_absolute() && !common.contains([':', '\n', '\r']),
            "invalid_object_store"
        );
        let path = dunce::canonicalize(common)?;
        ensure!(
            !path.as_os_str().as_encoded_bytes().contains(&b':'),
            "invalid_object_store"
        );
        let common = PrivateDirectory::open_existing(&path)?.directory_identity()?;
        let objects = path.join("objects");
        ensure!(
            dunce::canonicalize(&objects)? == objects,
            "invalid_object_store"
        );
        Ok((common, objects))
    }
    async fn snapshot(&self, names: [&str; 3]) -> Result<Snapshot> {
        let root = PrivateDirectory::open_existing(&self.cwd)?.directory_identity()?;
        let (common, objects) = self.source_identity().await?;
        let store = PrivateDirectory::open_existing(&objects)?.directory_identity()?;
        let _lease = GitWriteLease::reserve(&self.cwd, &root, &common, &names)?;
        let tips = self.tips(names).await?;
        ensure!(
            self.source_identity().await? == (common.clone(), objects.clone())
                && PrivateDirectory::open_existing(&self.cwd)?.directory_identity()? == root
                && PrivateDirectory::open_existing(&objects)?.directory_identity()? == store,
            "source_identity_changed"
        );
        Ok(Snapshot {
            root,
            common,
            objects,
            store,
            tips,
        })
    }
    async fn tips(&self, names: [&str; 3]) -> Result<[String; 3]> {
        let mut result = [String::new(), String::new(), String::new()];
        for (i, name) in names.into_iter().enumerate() {
            ensure!(
                !name.starts_with('-') && name.len() <= 255,
                "invalid_branch"
            );
            let r = format!("refs/heads/{name}");
            self.text(&["check-ref-format", &r]).await?;
            let oid = self
                .text(&[
                    "rev-parse",
                    "--verify",
                    "--end-of-options",
                    &format!("{r}^{{commit}}"),
                ])
                .await?;
            ensure!(valid_git_object_id(&oid), "invalid_commit");
            result[i] = oid;
        }
        Ok(result)
    }
    async fn validate_tree(&self, id: &str, test: &str) -> Result<()> {
        let entries = self.text(&["ls-tree", "-rlz", id]).await?;
        let mut size = 0u64;
        let mut found = false;
        for (index, entry) in entries.split_terminator('\0').enumerate() {
            let (metadata, name) = entry.split_once('\t').context("invalid_tree")?;
            let fields: Vec<_> = metadata.split_ascii_whitespace().collect();
            ensure!(
                matches!(fields.as_slice(), ["100644" | "100755", "blob", _, _]),
                "symlinks_or_submodules_unsupported"
            );
            size = size
                .checked_add(fields[3].parse::<u64>()?)
                .context("tree_size")?;
            ensure!(size <= MAX_CONTENT && index < 20000, "tree_limit_exceeded");
            found |= name == test;
        }
        ensure!(found, "test_file_missing");
        Ok(())
    }
    async fn materialize(&self, id: &str, path: &Path) -> Result<()> {
        std::fs::create_dir(path)?;
        self.text(&["read-tree", id]).await?;
        let prefix = format!("--prefix={}/", path.to_str().context("invalid_workspace")?);
        self.text(&["checkout-index", "--all", &prefix]).await?;
        Ok(())
    }
}

const REPORTER: &str = include_str!("team_verify/reporter.mjs");

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct EventReceipt {
    tests: u32,
    passed: u32,
    failed: u32,
    cancelled: u32,
    skipped: u32,
    todo: u32,
    observed: u32,
    foreign: bool,
    success: bool,
    failed_lines: Vec<u32>,
    events: Vec<kcoder_types::team_work::integration::TeamIntegrationEvent>,
}

fn test_events(bytes: &[u8], marker: &str) -> Option<EventReceipt> {
    let mut candidates = std::str::from_utf8(bytes)
        .ok()?
        .lines()
        .filter_map(|s| s.strip_prefix(marker));
    let result = candidates.next()?;
    if candidates.next().is_some() || result.len() > 4096 {
        return None;
    }
    serde_json::from_str(result).ok()
}

pub type ExecutionGuard<'a> = dyn Fn(&Path, &Path) -> Result<()> + Send + Sync + 'a;

async fn check_tree(
    git: &LocalGit,
    tree: &str,
    path: &Path,
    test: &str,
    node: &Path,
    guard: &ExecutionGuard<'_>,
) -> Result<Value> {
    git.materialize(tree, path).await?;
    let captured = PrivateDirectory::open_existing(path)?.directory_identity()?;
    // Direct script mode avoids Node's synthetic file-only passing test.
    // Per-invocation framing separates reporter evidence from stdout logs.
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let marker = format!("KCODER_TEST_RECEIPT_V1:{}:", uuid::Uuid::new_v4().simple());
    let reporter = format!(
        "--test-reporter=data:text/javascript;base64,{}",
        STANDARD.encode(REPORTER.replace("KCODER_TEST_RECEIPT_V1:", &marker))
    );
    let mut command = Command::new(node);
    command
        .current_dir(path)
        .env_clear()
        .env("HOME", path)
        .env("TMPDIR", path)
        .args(["--permission", "--allow-fs-read=.", &reporter, "--", test]);
    let actual = command
        .as_std()
        .get_current_dir()
        .context("verification_root_missing")?;
    guard(actual, path)?;
    let out = run(&mut command).await?;
    ensure!(
        PrivateDirectory::open_existing(path)?.directory_identity()? == captured,
        "verification_root_changed"
    );
    guard(
        command
            .as_std()
            .get_current_dir()
            .context("verification_root_missing")?,
        path,
    )?;
    let result = test_events(&out.stdout, &marker);
    let observed = result.as_ref();
    let matched = observed.map_or(0, |events| events.observed);
    let events = observed.map_or(&[][..], |ev| ev.events.as_slice());
    ensure!(
        events.len() == (matched as usize).min(32)
            && events
                .iter()
                .all(|e| e.line > 0 && matches!(e.kind.as_str(), "test:pass" | "test:fail")),
        "verification_evidence_invalid"
    );
    let passed = out.status.success()
        && matched > 0
        && observed.is_some_and(|ev| {
            ev.success
                && !ev.foreign
                && ev.tests == matched
                && ev.passed == matched
                && ev.failed == 0
                && ev.cancelled == 0
                && ev.skipped == 0
                && ev.todo == 0
                && ev.failed_lines.is_empty()
                && events.iter().all(|e| e.kind == "test:pass")
        });
    let reason = if passed {
        "passed"
    } else if observed.is_some_and(|events| events.foreign || events.tests != matched) {
        "invalid_evidence"
    } else if !out.status.success() {
        "process_failed"
    } else if matched == 0 {
        "no_tests"
    } else {
        "incomplete_tests"
    };
    let lines = observed
        .filter(|r| r.failed_lines.len() <= r.failed as usize)
        .map(|r| r.failed_lines.as_slice())
        .unwrap_or_default();
    ensure!(
        lines.len() <= 32 && !lines.contains(&0),
        "verification_evidence_invalid"
    );
    Ok(json!({
        "revision":tree, "exitCode":out.status.code(), "matched":matched, "passed":passed, "reason":reason,
        "failures":observed.map(|r|r.failed),"skipped":observed.map(|r|r.skipped),
        "cancelled":observed.map(|r|r.cancelled),"todo":observed.map(|r|r.todo),"failedLines":lines,
        "events":events,"outputSha256":digest(&out.stdout),"diagnosticSha256":digest(&out.stderr)
    }))
}

#[derive(PartialEq, Eq, serde::Serialize)]
struct Snapshot {
    root: String,
    common: String,
    objects: PathBuf,
    store: String,
    tips: [String; 3],
}

// Pin the reviewed executable identity as well as the test path. A different
// PATH on the confirmation invocation cannot silently substitute a runner.
fn runner(repo: &Path, requested: Option<&Path>) -> Result<Option<(PathBuf, String)>> {
    let lookup = std::env::var_os("PATH").unwrap_or_default();
    let found = std::env::split_paths(&lookup)
        .map(|dir| dir.join("node"))
        .find(|path| {
            path.metadata()
                .is_ok_and(|m| m.is_file() && m.mode() & 0o111 != 0)
        });
    let Some(path) = requested.or(found.as_deref()) else {
        return Ok(None);
    };
    let executable = dunce::canonicalize(path)?;
    let m = executable.metadata()?;
    ensure!(
        path.is_absolute()
            && !path.starts_with(repo)
            && !executable.starts_with(repo)
            && m.is_file()
            && m.mode() & 0o111 != 0
            && m.mode() & 0o022 == 0,
        "trusted_node_required"
    );
    Ok(Some((
        executable,
        format!(
            "{}:{}:{}:{}:{}",
            m.dev(),
            m.ino(),
            m.len(),
            m.ctime(),
            m.ctime_nsec()
        ),
    )))
}

/// `node` is supplied only on explicit local test authorization, never from a model prompt.
pub async fn check(
    repo: &Path,
    base: &str,
    left: &str,
    right: &str,
    test: &str,
    node: Option<&Path>,
    expected: Option<&str>,
) -> Result<Value> {
    ensure!(
        node.is_some() == expected.is_some(),
        "both --allow-local-tests and --expect-candidate are required"
    );
    check_selected(repo, [base, left, right], test, node, expected, &|_, _| {
        Ok(())
    })
    .await
}

/// Capture the operator-selected runner identity without executing the test.
pub async fn preview_with_runner(
    repo: &Path,
    names: [&str; 3],
    test: &str,
    node: &Path,
) -> Result<Value> {
    check_selected(repo, names, test, Some(node), None, &|_, _| Ok(())).await
}

pub async fn check_for_project(
    repo: &Path,
    names: [&str; 3],
    test: &str,
    node: &Path,
    expected: &str,
    guard: &ExecutionGuard<'_>,
) -> Result<Value> {
    check_selected(repo, names, test, Some(node), Some(expected), guard).await
}

async fn check_selected(
    repo: &Path,
    names: [&str; 3],
    test: &str,
    node: Option<&Path>,
    expected: Option<&str>,
    guard: &ExecutionGuard<'_>,
) -> Result<Value> {
    let [base, left, right] = names;
    ensure!(
        base != left && base != right && left != right,
        "choose_three_distinct_branches"
    );
    ensure!(
        test.len() <= 512
            && !test.starts_with('-')
            && test
                .split('/')
                .all(|s| !matches!(s, "" | "." | ".." | ".git"))
            && test
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b))
            && Path::new(test)
                .components()
                .all(|c| matches!(c, Component::Normal(_)))
            && [".test.js", ".test.cjs", ".test.mjs"]
                .iter()
                .any(|s| test.ends_with(s)),
        "invalid_relative_node_test"
    );
    let source = LocalGit {
        cwd: dunce::canonicalize(repo)?,
        objects: None,
    };
    let snapshot = source.snapshot(names).await?;
    let runtime = runner(&source.cwd, node)?;
    let private = tempfile::Builder::new()
        .permissions(std::fs::Permissions::from_mode(0o700))
        .prefix("kcoder-combined-")
        .tempdir_in("/tmp")?;
    let result = evaluate(
        &source,
        snapshot,
        names,
        test,
        runtime,
        (expected, guard),
        private.path(),
    )
    .await;
    private
        .close()
        .context("verification_cleanup_unconfirmed")?;
    result
}

async fn evaluate(
    source: &LocalGit,
    snapshot: Snapshot,
    names: [&str; 3],
    test: &str,
    runtime: Option<(PathBuf, String)>,
    approval: (Option<&str>, &ExecutionGuard<'_>),
    private: &Path,
) -> Result<Value> {
    let (expected, guard) = approval;
    let tips = &snapshot.tips;
    let git = LocalGit {
        cwd: private.to_owned(),
        objects: Some(snapshot.objects.clone()),
    };
    let format = if tips[0].len() == 64 {
        "--object-format=sha256"
    } else {
        "--object-format=sha1"
    };
    git.text(&["init", format, "-q"]).await?;
    ensure!(
        git.text(&["merge-base", "--all", &tips[1], &tips[2]])
            .await?
            == tips[0],
        "common_base_mismatch"
    );
    let merged = git
        .execute(&[
            "merge-tree",
            "--write-tree",
            "--no-messages",
            "--name-only",
            "-z",
            &tips[1],
            &tips[2],
        ])
        .await?;
    let mut fields = std::str::from_utf8(&merged.stdout)?.split_terminator('\0');
    let tree = fields
        .next()
        .filter(|s| valid_git_object_id(s))
        .context("merge_tree_unavailable")?;
    let mut report = json!({"baseCommit":tips[0],"leftCommit":tips[1],"rightCommit":tips[2],"combinedTree":tree,"test":test});
    if merged.status.code() == Some(1) {
        report["state"] = json!("conflict");
        report["paths"] = json!(
            fields
                .filter(|s| !s.is_empty())
                .take(50)
                .collect::<Vec<_>>()
        );
        return Ok(report);
    }
    ensure!(merged.status.success(), "candidate_merge_failed");
    let candidate = digest(&serde_json::to_vec(&(
        "team-verify-v2",
        digest(REPORTER.as_bytes()),
        &snapshot,
        &runtime,
        names,
        tree,
        test,
    ))?);
    report["candidateId"] = json!(candidate);
    report["state"] = json!("preview");
    if expected.is_some_and(|value| value != candidate) {
        report["state"] = json!("stale");
        return Ok(report);
    }
    for id in [tips[1].as_str(), tips[2].as_str(), tree] {
        git.validate_tree(id, test).await?;
    }
    if let Some((node, _)) = runtime.as_ref().filter(|_| expected.is_some()) {
        let mut pass = true;
        for (label, revision) in [
            ("left", tips[1].as_str()),
            ("right", tips[2].as_str()),
            ("combined", tree),
        ] {
            if source.snapshot(names).await? != snapshot
                || runner(&source.cwd, Some(node))? != runtime
            {
                report["state"] = json!("stale");
                return Ok(report);
            }
            let check = check_tree(&git, revision, &private.join(label), test, node, guard).await?;
            pass &= check["passed"] == true;
            report[label] = check;
        }
        report["state"] = json!(if pass { "verified" } else { "failed" });
    }
    if source.snapshot(names).await? != snapshot
        || runner(
            &source.cwd,
            runtime.as_ref().map(|(program, _)| program.as_path()),
        )? != runtime
    {
        report["state"] = json!("stale");
    }
    Ok(report)
}
