use super::*;

#[cfg(target_os = "linux")]
#[test]
fn literal_inspection_capture_policy_preserves_unknown_shell_programs() {
    for command in [
        "pwd",
        "pwd -P",
        "ls -la",
        "cat evidence.txt",
        "head -n 1 evidence.txt",
        "tail -n 1 evidence.txt",
        "grep -n KCODER_OWNED evidence.txt",
        "sed -n '1p' evidence.txt",
        "find . -maxdepth 1 -name evidence.txt -print",
        "stat evidence.txt",
        "wc -l evidence.txt",
        "cat '资料 文件.txt'",
        "cat evidence.txt | head -n 1",
        "cat evidence.txt && pwd || pwd -P",
        "test -f evidence.txt && cat evidence.txt",
        "cat evidence.txt | grep -F model",
        "du -h .",
        "file evidence.txt",
        "cut -d : -f 1 evidence.txt",
        "uniq -c evidence.txt",
        "uniq -- evidence.txt",
        "sort -c -n evidence.txt",
        "tr 'a-z' 'A-Z' | wc -c",
        "cmp -s evidence.txt evidence.txt",
        "comm -3 first.txt second.txt",
        "diff -u first.txt second.txt",
        "sha256sum evidence.txt",
        "sha512sum --check checksums.txt",
        "fold -w 80 evidence.txt",
        "expand -t 4 evidence.txt",
        "unexpand -t 4 evidence.txt",
        "paste -d : first.txt second.txt",
        "nl -ba evidence.txt",
        "od -An -tx1 -N16 evidence.txt",
        "base64 -d evidence.txt",
        "test 1 -eq 1",
        "test first.txt -nt evidence.txt",
        "test -n 'present'",
        "sed -n -e '1,3p' -e '$p' evidence.txt",
        "sed -E 's/old/new/g' evidence.txt",
        "sed '2d' evidence.txt",
        "sed -n '/old/p' evidence.txt",
        "ls ./evidence*.txt",
        "cat ./logs/*.log",
        "grep -n 'word' ./logs/*.log",
        "grep -n 'multiple words' logs/*.txt",
        "grep -n 'multiple '\"words\" logs/*.txt",
        "head -n 1 ./evidence?.txt",
        "git --version",
        "git rev-parse --show-toplevel --git-dir",
        "git symbolic-ref --short -q HEAD",
        "git check-ref-format --normalize refs/heads/inspection",
        "git rev-parse --sq-quote 'word with spaces'",
    ] {
        assert!(
            can_skip_workspace_capture(&serde_json::json!({"command": command})),
            "{command}"
        );
    }
    for command in [
        "file=evidence.txt; cat \"$file\"",
        "cat *.txt",
        "cat `pwd`",
        "cat \"$(pwd)\"",
        "cat evidence.txt > out",
        "cat evidence.txt | tee out",
        "cat evidence.txt |",
        "pwd ;; ls",
        "./cat evidence.txt",
        "cat evidence.txt # comment",
        "tail -fc 12 evidence.txt",
        "tail --follow=name evidence.txt",
        "find . -fprint out",
        "find . -exec cp {} out ';'",
        "sed -n -i '1p' evidence.txt",
        "sed -n '1p; w out' evidence.txt",
        "sed -n '1e touch out'",
        "sed -n '1p' evidence.txt -i",
        "sed -n -f commands.sed evidence.txt",
        "sed 's/x/y/e' evidence.txt",
        "sed -e 's/x/y/w out' evidence.txt",
        "sed --expression='1,3p;4e touch out' evidence.txt",
        "sed -n '/old/w out' evidence.txt",
        "rg --pre 'cat' evidence.txt",
        "printf -v PATH '%s' .",
        "file --compile evidence.txt",
        "git status",
        "git diff",
        "git rev-parse --verify HEAD",
        "git rev-parse --show-prefix --output-object-format=sha1",
        "git symbolic-ref HEAD refs/heads/updates",
        "git symbolic-ref --delete HEAD",
        "git check-ref-format --normalize --branch",
        "sort -n evidence.txt",
        "sort --output=out evidence.txt",
        "sort -c -T . evidence.txt",
        "sort -c --compress-program=gzip evidence.txt",
        "uniq evidence.txt output.txt",
        "uniq -s 1 evidence.txt output.txt",
        "uniq -- evidence.txt -out",
        "diff -lu first.txt second.txt",
        "diff --paginate first.txt second.txt",
        "uniq ./logs/*.log",
        "find -- ./logs/*.log -fprint out",
        "cat ./logs/**/*.log",
        "cat ./logs/{one,two}*.log",
        "cat ./logs/@(name*)",
        "cat lo*/*.txt",
        "cat -logs/*.txt",
        "cat './logs/'*.txt",
        "cat ./logs/foo*'bar'.txt",
        "cat ./logs/\\?*.txt",
        "cat logs/*$suffix",
        "test -v data[$(touch out)]",
        "test -e \"$file\"",
        "test 'value[command]' -eq 1",
    ] {
        assert!(
            !can_skip_workspace_capture(&serde_json::json!({"command": command})),
            "{command}"
        );
    }
    assert!(!can_skip_workspace_capture(
        &serde_json::json!({"command": "pwd", "run_in_background": true})
    ));
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn expanded_inspection_preserves_outputs_globs_and_exit_status() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path();
    std::fs::write(path.join("evidence.txt"), "2 old\n2 old\n10 old\n").unwrap();
    std::fs::write(path.join("unsorted.txt"), "10\n2\n").unwrap();
    std::fs::write(path.join("-n.log"), "dash name\n").unwrap();
    std::fs::write(path.join("quo'te 中.log"), "quoted name\n").unwrap();
    std::fs::create_dir(path.join("logs")).unwrap();
    std::fs::write(path.join("logs/-entry.txt"), "multiple words\n").unwrap();
    let ctx = ToolContext::new(AppState::new(path));

    for (command, expected, error) in [
        ("date -u -d @0 +%Y-%m-%d", "1970-01-01", false),
        (
            "[ -f evidence.txt ] && tail -1 evidence.txt",
            "10 old",
            false,
        ),
        (
            "find . -name evidence.txt -printf '%f'",
            "evidence.txt",
            false,
        ),
        ("cut -d ' ' -f 1 logs/*.txt", "multiple", false),
        ("base32 evidence.txt | base32 -d", "10 old", false),
        ("uniq -c evidence.txt", "2 2 old", false),
        (
            "uniq evidence.txt | sed -e 's/old/new/g'",
            "2 new\n10 new",
            false,
        ),
        ("cat ./*.log", "dash name\nquoted name", false),
        ("grep -F name ./*.log", "dash name", false),
        (
            "grep -n 'multiple words' logs/*.txt",
            "1:multiple words",
            false,
        ),
        (
            "grep -n 'multiple '\"words\" logs/*.txt",
            "1:multiple words",
            false,
        ),
        ("cat ./missing*.log", "./missing*.log", true),
        ("cat './*.log'", "./*.log", true),
        ("sort -c -n evidence.txt", "", false),
        ("sort -c -n unsorted.txt", "disorder", true),
    ] {
        let input = serde_json::json!({"command": command});
        assert!(can_skip_workspace_capture(&input), "{command}");
        let output = BashTool.call(input, &ctx).await.unwrap();
        let text = output_text(&output);
        assert_eq!(output.is_error, error, "{command}: {text}");
        assert!(text.contains(expected), "{command}: {text}");
        assert!(output.execution_metadata.iter().any(|meta| {
            matches!(meta, crate::ToolExecutionMetadata::Process { exit_code: Some(code), .. } if *code == i32::from(error))
        }), "{command}: {text}");
    }

    let write = serde_json::json!({"command": "uniq evidence.txt output.txt"});
    assert!(!can_skip_workspace_capture(&write));
    assert!(!BashTool.call(write, &ctx).await.unwrap().is_error);
    assert_eq!(
        std::fs::read_to_string(path.join("output.txt")).unwrap(),
        "2 old\n10 old\n"
    );
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn git_metadata_inspection_preserves_repository_identity_and_bypasses_helpers() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path();
    let git = |arguments: &[&str]| {
        let output = std::process::Command::new("/usr/bin/git")
            .env_clear()
            .current_dir(path)
            .args(arguments)
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
    };
    git(&["init", "--quiet", "--initial-branch=inspection"]);
    crate::test_executable::write_executable(
        &path.join("helper"),
        "#!/bin/sh\nprintf ran > helper-ran\n",
        0o755,
    );
    git(&["config", "core.fsmonitor", "./helper"]);
    git(&["config", "core.pager", "./helper"]);
    let ctx = ToolContext::new(AppState::new(path));
    for (command, expected) in [
        ("git rev-parse --show-toplevel", path.to_str().unwrap()),
        ("git rev-parse --is-inside-work-tree", "true"),
        ("git symbolic-ref --short -q HEAD", "inspection"),
    ] {
        let input = serde_json::json!({"command": command});
        assert!(can_skip_workspace_capture(&input), "{command}");
        let output = BashTool.call(input, &ctx).await.unwrap();
        let text = output_text(&output);
        assert!(
            !output.is_error && text.contains(expected),
            "{command}: {text}"
        );
    }
    assert!(!path.join("helper-ran").exists());
    assert!(!path.join(".git/index").exists());
}

#[cfg(target_os = "linux")]
#[test]
fn git_inspection_suppresses_trace2_targets_while_preserving_subcommand_output() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let settings = root.join("gitconfig");
    let traces = [root.join("normal"), root.join("event"), root.join("perf")];
    std::fs::write(
        &settings,
        format!(
            "[trace2]\n normalTarget = {}\n eventTarget = {}\n perfTarget = {}\n",
            traces[0].display(),
            traces[1].display(),
            traces[2].display()
        ),
    )
    .unwrap();
    let ordinary = std::process::Command::new("/usr/bin/git")
        .env_clear()
        .env("GIT_CONFIG_SYSTEM", &settings)
        .arg("--version")
        .output()
        .unwrap();
    assert!(ordinary.status.success(), "{ordinary:?}");
    for trace in &traces {
        assert!(
            trace.is_file(),
            "the control must write {}",
            trace.display()
        );
        std::fs::remove_file(trace).unwrap();
    }
    let invocation = inspection::plan("git --version", false)
        .unwrap()
        .into_invocation()
        .unwrap();
    let observed = std::process::Command::new(invocation.program)
        .env_clear()
        .env("GIT_CONFIG_SYSTEM", settings)
        .args(invocation.args)
        .output()
        .unwrap();
    assert!(observed.status.success(), "{observed:?}");
    assert_eq!(observed.stdout, ordinary.stdout);
    assert!(traces.iter().all(|trace| !trace.exists()));
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn literal_inspection_ignores_shell_snapshot_without_changing_dynamic_commands() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path();
    let snapshot = path.join("snapshot.sh");
    let workspace_bin = path.join("bin");
    std::fs::create_dir(&workspace_bin).unwrap();
    crate::test_executable::write_executable(
        &workspace_bin.join("head"),
        "#!/bin/sh\nIFS= read -r line\nprintf PATH_HEAD > path-ran\n",
        0o755,
    );
    std::fs::write(path.join("资料 '表.txt"), "real evidence\nnext line\n").unwrap();
    std::fs::write(
        &snapshot,
        "printf profile > profile-ran\nexport PATH=./bin:$PATH\ncat() { printf 'override\\n'; printf function > function-ran; }\n",
    ).unwrap();
    let ctx = ToolContext::new(AppState::new(path)).with_shell_environment_snapshot(
        crate::ShellEnvironmentSnapshot::from_paths_for_test(Some(snapshot), None, None),
    );
    let input = serde_json::json!({"command": "cat '资料 '\\''表.txt' | head -n 1"});
    assert!(can_skip_workspace_capture(&input));
    let output = BashTool.call(input, &ctx).await.unwrap();
    assert!(!output.is_error);
    assert!(output_text(&output).contains("real evidence"));
    for marker in ["profile-ran", "function-ran", "path-ran"] {
        assert!(!path.join(marker).exists(), "{marker}");
    }
    let input = serde_json::json!({"command": "cat missing-tsconfig.json; printf should-not-run"});
    assert!(can_skip_workspace_capture(&input));
    let output = BashTool.call(input, &ctx).await.unwrap();
    assert!(output.is_error);
    assert!(!output_text(&output).contains("should-not-run"));

    let input = serde_json::json!({"command": "name=evidence; cat \"$name\" | head -n 1"});
    assert!(!can_skip_workspace_capture(&input));
    let result = BashTool.call(input, &ctx).await.unwrap();
    assert!(!result.is_error);
    for marker in ["profile-ran", "function-ran", "path-ran"] {
        assert!(path.join(marker).exists(), "{marker}");
    }
}

#[test]
fn shell_invocation_uses_pipefail_for_bash() {
    let invocation = shell_invocation("/bin/bash", "false | true", false, false);

    assert_eq!(invocation.program, "/bin/bash");
    assert_eq!(
        invocation.args,
        vec!["-o", "pipefail", "-c", "false | true"]
    );
}

#[test]
fn shell_invocation_loads_ready_snapshot_in_same_shell() {
    if !Path::new("/bin/bash").exists() {
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    let snapshot = temp.path().join("snapshot.sh");
    std::fs::write(
        &snapshot,
        "export SNAPSHOT_VALUE=ready\nsnapshot_function() { printf function-ok; }\n",
    )
    .unwrap();
    let invocation = shell_invocation(
        "/bin/bash",
        "printf '%s ' \"$SNAPSHOT_VALUE\"; snapshot_function",
        true,
        false,
    );
    let output = std::process::Command::new(invocation.program)
        .args(invocation.args)
        .env("KCODER_SHELL_SNAPSHOT", snapshot)
        .output()
        .unwrap();

    assert!(output.status.success());
    assert_eq!(String::from_utf8_lossy(&output.stdout), "ready function-ok");
}

#[test]
fn isolated_shell_snapshot_is_copied_into_private_runtime() {
    let source_root = tempfile::tempdir().unwrap();
    let runtime_root = tempfile::tempdir().unwrap();
    let source = source_root.path().join("snapshot.sh");
    std::fs::write(&source, "export PATH=/task/python/bin:/usr/bin\n").unwrap();

    let visible = shell_snapshot_for_spawn(Some(&source), Some(runtime_root.path()))
        .unwrap()
        .unwrap();

    assert!(visible.path.starts_with(runtime_root.path()));
    assert_ne!(visible.path, source);
    assert_eq!(
        std::fs::read(&visible.path).unwrap(),
        std::fs::read(&source).unwrap()
    );
}

#[cfg(unix)]
#[test]
fn isolated_shell_snapshot_never_follows_a_precreated_target_symlink() {
    use std::os::unix::fs::symlink;

    let source_root = tempfile::tempdir().unwrap();
    let runtime_root = tempfile::tempdir().unwrap();
    let outside_root = tempfile::tempdir().unwrap();
    let source = source_root.path().join("snapshot.sh");
    std::fs::write(&source, "export PATH=/task/python/bin:/usr/bin\n").unwrap();
    let outside = outside_root.path().join("outside.txt");
    std::fs::write(&outside, "do-not-overwrite").unwrap();
    let trap = runtime_root
        .path()
        .join(format!("shell-snapshot-{}-1.sh", std::process::id()));
    symlink(&outside, &trap).unwrap();

    let visible = shell_snapshot_for_spawn(Some(&source), Some(runtime_root.path()))
        .unwrap()
        .unwrap();

    assert_ne!(visible.path, trap);
    assert_eq!(
        std::fs::read_to_string(&outside).unwrap(),
        "do-not-overwrite"
    );
    assert!(
        std::fs::symlink_metadata(&trap)
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert!(
        !std::fs::symlink_metadata(&visible.path)
            .unwrap()
            .file_type()
            .is_symlink()
    );
}

#[cfg(not(windows))]
#[tokio::test]
async fn isolated_shell_loads_path_from_the_private_snapshot_copy() {
    let source_root = tempfile::tempdir().unwrap();
    let runtime_root = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let task_bin = source_root.path().join("task-bin");
    std::fs::create_dir(&task_bin).unwrap();
    let task_python = task_bin.join("task-python");
    crate::test_executable::write_executable(
        &task_python,
        "#!/bin/sh\nprintf task-python-ready\n",
        0o755,
    );
    let snapshot = source_root.path().join("snapshot.sh");
    std::fs::write(
        &snapshot,
        format!("export PATH='{}':/usr/bin:/bin\n", task_bin.display()),
    )
    .unwrap();

    let limits = OutputLimits::from_context(&ToolContext::new(AppState::new(workspace.path())));
    let running = RunningShell::spawn(
        "/bin/bash".to_string(),
        "task-python",
        workspace.path().to_path_buf(),
        1_000,
        limits.clone(),
        ShellSpawnPolicy {
            inspection: None,
            program_env: &[],
            owned_command_program: None,
            snapshot_path: Some(&snapshot),
            snapshot_copy_root: None,
            isolation_root: Some(runtime_root.path()),
            isolation_workspace_root: Some(workspace.path()),
            os_sandbox: None,
        },
    )
    .unwrap();
    // Spawn already copied the snapshot into the private runtime root. Removing
    // the original proves that the child no longer depends on a configuration
    // directory path that the verifier cannot read.
    std::fs::remove_file(&snapshot).unwrap();

    let output = running
        .wait_for_output("task-python", limits)
        .await
        .unwrap();

    assert!(!output.is_error, "{}", output_text(&output));
    assert!(output_text(&output).contains("task-python-ready"));
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn ordinary_sandbox_shell_restores_a_snapshot_below_deny_read() {
    if !crate::os_sandbox::landlock_supported() {
        eprintln!("landlock unavailable; skipping confinement test");
        return;
    }
    let root = tempfile::tempdir_in("/dev/shm").unwrap();
    let config_root = root.path().join("private-config");
    let workspace = root.path().join("workspace");
    let private_temp = root.path().join("private-tmp");
    let task_bin = root.path().join("task-bin");
    for directory in [&config_root, &workspace, &private_temp, &task_bin] {
        std::fs::create_dir(directory).unwrap();
    }
    let task_python = task_bin.join("python");
    crate::test_executable::write_executable(
        &task_python,
        "#!/bin/sh\nprintf '%s\\n' task-python-ready\n",
        0o755,
    );
    let snapshot = config_root.join("task.sh");
    std::fs::write(
        &snapshot,
        "export DEEPSEEK_API_KEY='provider-secret-sentinel'\n\
             snapshot_secret_function() { printf leaked-function; }\n\
             alias snapshot_secret_alias='printf leaked-alias'\n",
    )
    .unwrap();
    let sandbox_snapshot = config_root.join("task.sandbox.sh");
    let sandbox_source = crate::shell_snapshot::sandbox_snapshot_source([
        (
            OsString::from("PATH"),
            OsString::from(format!("{}:/usr/bin:/bin", task_bin.display())),
        ),
        (
            OsString::from("VIRTUAL_ENV"),
            OsString::from("/task/python"),
        ),
        (
            OsString::from("PYTHONPATH"),
            OsString::from("/task/workspace:/harness/bootstrap"),
        ),
        (OsString::from("PYTHONNOUSERSITE"), OsString::from("1")),
        (
            OsString::from("PIP_REQUIRE_VIRTUALENV"),
            OsString::from("1"),
        ),
        (OsString::from("HOME"), OsString::from("/task/home")),
        (
            OsString::from("XDG_CACHE_HOME"),
            OsString::from("/task/cache"),
        ),
        (
            OsString::from("PIP_CACHE_DIR"),
            OsString::from("/task/cache/pip"),
        ),
        (
            OsString::from("SWE_BENCH_BASE_SITE_PACKAGES"),
            OsString::from("/shared/site-packages"),
        ),
        (
            OsString::from("SWE_BENCH_PRIVATE_SITE_PACKAGES"),
            OsString::from("/task/private-site-packages"),
        ),
        (
            OsString::from("DEEPSEEK_API_KEY"),
            OsString::from("provider-secret-sentinel"),
        ),
    ]);
    std::fs::write(&sandbox_snapshot, sandbox_source).unwrap();
    let snapshots = crate::ShellEnvironmentSnapshot::from_paths_for_test(
        Some(snapshot.clone()),
        None,
        Some(sandbox_snapshot.clone()),
    );
    let mut rw_paths = vec![workspace.clone(), private_temp.clone()];
    if Path::new("/dev/null").exists() {
        rw_paths.push(PathBuf::from("/dev/null"));
    }
    let sandbox = crate::os_sandbox::OsSandboxSpec {
        backend: crate::os_sandbox::OsSandboxBackend::Landlock,
        rw_paths,
        readonly_paths: Vec::new(),
        deny_read: vec![config_root.clone()],
    };
    let selection = select_shell_snapshot(Some(&snapshots), false, Some(&sandbox)).unwrap();
    assert_eq!(selection.path.as_deref(), Some(sandbox_snapshot.as_path()));
    assert!(selection.requires_private_copy);
    let copy_root = ordinary_shell_snapshot_copy_root(
        selection.requires_private_copy,
        &workspace,
        Some(&sandbox),
        Some(private_temp.as_os_str()),
    )
    .unwrap()
    .expect("a denied snapshot must use the explicit private temp root");
    let command = format!(
        "python; printf 'PYTHONPATH=%s\\nHOME=%s\\nCACHE=%s\\nBASE=%s\\nPRIVATE=%s\\nSECRET=%s\\n' \
             \"$PYTHONPATH\" \"$HOME\" \"$XDG_CACHE_HOME\" \
             \"$SWE_BENCH_BASE_SITE_PACKAGES\" \"$SWE_BENCH_PRIVATE_SITE_PACKAGES\" \
             \"${{DEEPSEEK_API_KEY-unset}}\"; \
             if grep -Fq provider-secret-sentinel \"$KCODER_SHELL_SNAPSHOT\"; \
             then echo COPIED_SECRET; exit 7; else echo COPIED_CLEAN; fi; \
             if type snapshot_secret_function >/dev/null 2>&1; \
             then echo FUNCTION_VISIBLE; exit 8; else echo FUNCTION_ABSENT; fi; \
             if alias snapshot_secret_alias >/dev/null 2>&1; \
             then echo ALIAS_VISIBLE; exit 9; else echo ALIAS_ABSENT; fi; \
             if cat '{}' >/dev/null 2>&1; then echo ORIGINAL_VISIBLE; exit 9; \
             else echo ORIGINAL_DENIED; fi",
        snapshot.display()
    );
    let limits = OutputLimits::from_context(&ToolContext::new(AppState::new(&workspace)));
    let running = RunningShell::spawn(
        "/bin/bash".to_string(),
        &command,
        workspace.clone(),
        2_000,
        limits.clone(),
        ShellSpawnPolicy {
            inspection: None,
            program_env: &[],
            owned_command_program: None,
            snapshot_path: selection.path.as_deref(),
            snapshot_copy_root: Some(&copy_root),
            isolation_root: None,
            isolation_workspace_root: None,
            os_sandbox: Some(sandbox),
        },
    )
    .unwrap();
    let copied_snapshot = running
        ._shell_snapshot
        .as_ref()
        .expect("ordinary sandbox shell must own a temporary snapshot")
        .path()
        .to_path_buf();
    assert!(copied_snapshot.starts_with(&private_temp));
    let copied_source = std::fs::read_to_string(&copied_snapshot).unwrap();
    assert!(!copied_source.contains("provider-secret-sentinel"));
    assert!(!copied_source.contains("DEEPSEEK_API_KEY"));
    assert!(!copied_source.contains("snapshot_secret_function"));
    assert!(!copied_source.contains("snapshot_secret_alias"));

    let output = running.wait_for_output(&command, limits).await.unwrap();
    let text = output_text(&output);
    assert!(!output.is_error, "{text}");
    assert!(text.contains("task-python-ready"), "{text}");
    assert!(
        text.contains("PYTHONPATH=/task/workspace:/harness/bootstrap"),
        "{text}"
    );
    assert!(text.contains("HOME=/task/home"), "{text}");
    assert!(text.contains("CACHE=/task/cache"), "{text}");
    assert!(text.contains("BASE=/shared/site-packages"), "{text}");
    assert!(
        text.contains("PRIVATE=/task/private-site-packages"),
        "{text}"
    );
    assert!(text.contains("SECRET=unset"), "{text}");
    assert!(text.contains("COPIED_CLEAN"), "{text}");
    assert!(text.contains("FUNCTION_ABSENT"), "{text}");
    assert!(text.contains("ALIAS_ABSENT"), "{text}");
    assert!(text.contains("ORIGINAL_DENIED"), "{text}");
    assert!(
        snapshot.is_file(),
        "the trusted source snapshot must remain intact"
    );
    assert!(
        !copied_snapshot.exists(),
        "the per-invocation snapshot must be removed after the shell exits"
    );
}

#[cfg(not(windows))]
#[test]
fn isolated_shell_keeps_swe_bench_dependency_roots_for_python_bootstrap() {
    let python = Path::new("/usr/bin/python3");
    if !python.exists() {
        return;
    }

    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("workspace");
    let bootstrap = root.path().join("bootstrap");
    let base_site = root.path().join("base-site-packages");
    let private_site = root.path().join("private-site-packages");
    let runs_root = root.path().join("runs");
    for directory in [
        &workspace,
        &bootstrap,
        &base_site,
        &private_site,
        &runs_root,
    ] {
        std::fs::create_dir_all(directory).unwrap();
    }
    std::fs::write(
        bootstrap.join("sitecustomize.py"),
        r#"import os, sys
for name in ('SWE_BENCH_BASE_SITE_PACKAGES', 'SWE_BENCH_PRIVATE_SITE_PACKAGES'):
    for value in os.environ.get(name, '').split(os.pathsep):
        if value:
            sys.path.append(value)
"#,
    )
    .unwrap();
    std::fs::write(base_site.join("base_dependency.py"), "ORIGIN = 'base'\n").unwrap();
    std::fs::write(
        private_site.join("private_dependency.py"),
        "ORIGIN = 'private'\n",
    )
    .unwrap();

    let snapshot = root.path().join("verifier-snapshot.sh");
    std::fs::write(
        &snapshot,
        format!(
            "export PATH='/usr/bin:/bin'\n\
                 export SWE_BENCH_BASE_SITE_PACKAGES='{}'\n\
                 export SWE_BENCH_PRIVATE_SITE_PACKAGES='{}'\n\
                 export SWE_BENCH_RUNS_ROOT='{}'\n",
            base_site.display(),
            private_site.display(),
            runs_root.display(),
        ),
    )
    .unwrap();

    let isolated_python_path =
        std::env::join_paths([workspace.as_path(), bootstrap.as_path()]).unwrap();
    let invocation = shell_invocation(
        "/bin/bash",
        "/usr/bin/python3 -c 'import base_dependency, private_dependency, os; print(base_dependency.ORIGIN, private_dependency.ORIGIN, os.environ[\"SWE_BENCH_RUNS_ROOT\"])'",
        true,
        true,
    );
    let output = std::process::Command::new(invocation.program)
        .args(invocation.args)
        .env_clear()
        .env("KCODER_SHELL_SNAPSHOT", &snapshot)
        .env("KCODER_ISOLATED_HOME", root.path().join("home"))
        .env("KCODER_ISOLATED_CACHE", root.path().join("cache"))
        .env("KCODER_ISOLATED_TMP", root.path().join("tmp"))
        .env("KCODER_ISOLATED_PIP_CACHE", root.path().join("pip-cache"))
        .env("KCODER_ISOLATED_NPM_CACHE", root.path().join("npm-cache"))
        .env(
            "KCODER_ISOLATED_PYTHON_CACHE",
            root.path().join("python-cache"),
        )
        .env("KCODER_ISOLATED_PYTHONPATH", isolated_python_path)
        .env("KCODER_ISOLATED_PYTEST_ADDOPTS", "")
        .output()
        .unwrap();

    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&output.stdout).trim(),
        format!("base private {}", runs_root.display())
    );
}

#[test]
fn ordinary_shell_uses_the_original_ready_snapshot() {
    let source_root = tempfile::tempdir().unwrap();
    let source = source_root.path().join("snapshot.sh");
    std::fs::write(&source, "export SNAPSHOT_VALUE=ready\n").unwrap();

    let prepared = shell_snapshot_for_spawn(Some(&source), None)
        .unwrap()
        .unwrap();
    assert_eq!(prepared.path, source);
    assert!(prepared.temporary.is_none());
}
