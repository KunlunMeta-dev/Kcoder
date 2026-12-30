use super::*;
use std::process::Command;
const TEST: &str = "combined.test.js";

#[tokio::test]
async fn feedback_requires_a_selected_line_in_the_committed_source() -> Result<()> {
    let text = "function check() {\n    return true\n}\n";
    let repo = candidate(text);
    let root = repo.path();
    let file = digest(text.as_bytes());
    let head = git(root, &["rev-parse", "HEAD"]);
    assert_eq!(feedback_source(root, TEST, &file, 2).await?, head);
    for (path, line) in [
        (TEST, 0),
        (TEST, 4),
        ("private", 1),
        ("../example.js", 1),
        (".git/config", 1),
        ("*.js", 1),
        ("--all.js", 1),
    ] {
        assert!(feedback_source(root, path, &file, line).await.is_err());
    }
    assert!(
        feedback_source(root, TEST, &digest(b"different"), 1)
            .await
            .is_err()
    );
    std::os::unix::fs::symlink(TEST, root.join("alias.js"))?;
    git(root, &["add", "alias.js"]);
    git(root, &["commit", "-m", "link"]);
    assert!(
        feedback_source(root, "alias.js", &digest(TEST.as_bytes()), 1)
            .await
            .is_err()
    );
    std::fs::write(root.join(TEST), "new code")?;
    assert!(feedback_source(root, TEST, &file, 2).await.is_err());
    Ok(())
}

fn git(repo: &Path, args: &[&str]) -> String {
    let status = Command::new("/usr/bin/git")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .current_dir(repo)
        .args([
            "-c",
            "user.name=Owned",
            "-c",
            "user.email=owned@example.invalid",
            "-c",
            "core.hooksPath=/dev/null",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(status.status.success(), "git {args:?}");
    String::from_utf8(status.stdout).unwrap().trim().to_string()
}
fn candidate(source: &str) -> tempfile::TempDir {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    git(dir, &["init", "-b", "main"]);
    std::fs::write(dir.join(TEST), source).unwrap();
    for file in ["a", "b"] {
        std::fs::write(dir.join(file), "0").unwrap();
    }
    git(dir, &["add", "."]);
    git(dir, &["commit", "-m", "base"]);
    for (branch, path) in [("left", "a"), ("right", "b")] {
        git(dir, &["checkout", "-b", branch, "main"]);
        std::fs::write(dir.join(path), "1").unwrap();
        git(dir, &["commit", "-am", branch]);
    }
    git(dir, &["checkout", "main"]);
    std::fs::write(dir.join("private"), "not part of the candidate").unwrap();
    temp
}
fn node() -> std::path::PathBuf {
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .map(|p| p.join("node"))
        .find(|p| p.is_file())
        .expect("Node 22+ is required for actual team candidate tests")
}
#[tokio::test]
async fn two_passing_branches_can_fail_together() {
    let repo = candidate(
        r#"const test=require('node:test'),fs=require('node:fs'),assert=require('node:assert/strict')
test('pair',()=>{
  assert(!fs.existsSync('private'))
  assert(Number(fs.readFileSync('a'))+Number(fs.readFileSync('b'))<=1)
})"#,
    );
    let dir = repo.path();
    let preview = check(dir, "main", "left", "right", TEST, None, None)
        .await
        .unwrap();
    assert_eq!(preview["state"], "preview");
    let c1 = preview["candidateId"].as_str().unwrap();
    let report = check(dir, "main", "left", "right", TEST, Some(&node()), Some(c1))
        .await
        .unwrap();
    assert_eq!(report["left"]["passed"], true, "{report}");
    assert_eq!(report["right"]["passed"], true, "{report}");
    assert_eq!(report["combined"]["passed"], false);
    assert_eq!(report["state"], "failed");
    git(dir, &["checkout", "right"]);
    std::fs::write(dir.join("b"), "-1").unwrap();
    git(dir, &["commit", "--amend", "-am", "repair"]);
    git(dir, &["checkout", "main"]);
    let stale = check(dir, "main", "left", "right", TEST, Some(&node()), Some(c1))
        .await
        .unwrap();
    assert_eq!(stale["state"], "stale");
    assert!(stale.get("combined").is_none());
    let c2 = stale["candidateId"].as_str().unwrap();
    assert_ne!(c1, c2);
    let report = check(dir, "main", "left", "right", TEST, Some(&node()), Some(c2))
        .await
        .unwrap();
    assert_eq!(report["state"], "verified", "{report}");
    assert_eq!(git(dir, &["status", "--porcelain"]), "?? private");
    assert_eq!(git(dir, &["branch", "--show-current"]), "main");
}
#[tokio::test]
async fn zero_matched_checks_never_verify_a_candidate() {
    let repo = candidate("// empty test file");
    let preview = check(repo.path(), "main", "left", "right", TEST, None, None)
        .await
        .unwrap();
    let report = check(
        repo.path(),
        "main",
        "left",
        "right",
        TEST,
        Some(&node()),
        preview["candidateId"].as_str(),
    )
    .await
    .unwrap();
    assert_eq!(report["state"], "failed");
    assert_eq!(report["combined"]["matched"], 0);
}

#[tokio::test]
async fn conflicts_stop_before_any_script_and_do_not_dirty_the_source() {
    let repo = candidate("throw Error('never run an unresolved candidate')");
    let dir = repo.path();
    git(dir, &["checkout", "right"]);
    std::fs::write(dir.join("a"), "incompatible").unwrap();
    git(dir, &["commit", "-am", "conflict"]);
    git(dir, &["checkout", "main"]);
    let result = check(dir, "main", "left", "right", TEST, None, None)
        .await
        .unwrap();
    assert_eq!(result["state"], "conflict");
    assert_eq!(result["paths"], json!(["a"]));
    assert_eq!(git(dir, &["status", "--porcelain"]), "?? private");
}

#[tokio::test]
async fn skipped_and_empty_cases_cannot_record_acceptance() {
    let repo = candidate("require('node:test').skip('omitted',()=>{})");
    let dir = repo.path();
    let preview = check(dir, "main", "left", "right", TEST, None, None)
        .await
        .unwrap();
    let result = check(
        dir,
        "main",
        "left",
        "right",
        TEST,
        Some(&node()),
        preview["candidateId"].as_str(),
    )
    .await
    .unwrap();
    assert_eq!(result["state"], "failed");
    assert_eq!(result["combined"]["reason"], "incomplete_tests");
}

#[tokio::test]
async fn review_is_bound_to_the_checkout_and_runtime_not_just_the_display_path() {
    let fixture = candidate("require('node:test')('fixed',()=>{})");
    let dir = fixture.path();
    let preview = check(dir, "main", "left", "right", TEST, None, None)
        .await
        .unwrap();
    let id = preview["candidateId"].as_str();
    let changed = check(
        dir,
        "main",
        "left",
        "right",
        TEST,
        Some(Path::new("/usr/bin/true")),
        id,
    )
    .await
    .unwrap();
    assert_eq!(changed["state"], "stale");
    assert!(changed.get("left").is_none());
    // Recreate the same paths and refs under a replacement Git directory.
    std::fs::rename(dir.join(".git"), dir.join("original-admin")).unwrap();
    std::fs::create_dir(dir.join(".git")).unwrap();
    for entry in std::fs::read_dir(dir.join("original-admin")).unwrap() {
        let entry = entry.unwrap();
        std::fs::rename(entry.path(), dir.join(".git").join(entry.file_name())).unwrap();
    }
    let replaced = check(dir, "main", "left", "right", TEST, Some(&node()), id)
        .await
        .unwrap();
    assert_eq!(replaced["state"], "stale");
    assert!(replaced.get("left").is_none());
}

#[tokio::test]
async fn preview_refuses_ambiguous_paths_options_and_non_root_directories() {
    let fixture = candidate("throw Error('preview may not execute tests')");
    let dir = fixture.path();
    for invalid in [
        "../combined.test.js",
        "./combined.test.js",
        "src//combined.test.js",
        "/combined.test.js",
        "--help.test.js",
        "sub\\parent.test.js",
        "missing.test.js",
    ] {
        assert!(
            check(dir, "main", "left", "right", invalid, None, None)
                .await
                .is_err(),
            "{invalid}"
        );
    }
    for invalid in ["--help", "", "left^", "refs/heads/left", "@{-1}"] {
        assert!(
            check(dir, "main", invalid, "right", TEST, None, None)
                .await
                .is_err(),
            "{invalid}"
        );
    }
    std::fs::create_dir(dir.join("sub")).unwrap();
    assert!(
        check(&dir.join("sub"), "main", "left", "right", TEST, None, None)
            .await
            .is_err()
    );
    assert!(
        check(dir, "main", "left", "right", TEST, None, Some("unapproved"))
            .await
            .is_err()
    );
    assert!(
        check(dir, "main", "left", "right", TEST, Some(&node()), None)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn preview_never_resolves_git_from_the_test_workspace_or_home_profile() {
    if let Some(repo) = std::env::var_os("KCODER_TEST_PREVIEW_REPO") {
        check(Path::new(&repo), "main", "left", "right", TEST, None, None)
            .await
            .unwrap();
        return;
    }
    use std::os::unix::fs::PermissionsExt;
    let fixture = candidate("// Never run a test during preview.");
    let dir = fixture.path();
    let git = dir.join("git");
    std::fs::write(
        &git,
        "#!/bin/sh\n: > invoked-from-path\nexec /usr/bin/git \"$@\"\n",
    )
    .unwrap();
    std::fs::set_permissions(&git, std::fs::Permissions::from_mode(0o700)).unwrap();
    let child = Command::new(std::env::current_exe().unwrap())
        .env_clear()
        .env("PATH", dir)
        .env("HOME", dir)
        .env("KCODER_CONFIG_DIR", dir.join("profile"))
        .env("KCODER_TEST_PREVIEW_REPO", dir)
        .arg("preview_never_resolves_git_from_the_test_workspace_or_home_profile")
        .output()
        .unwrap();
    assert!(
        child.status.success(),
        "{}",
        String::from_utf8_lossy(&child.stdout)
    );
    assert!(!dir.join("invoked-from-path").exists());
}

#[tokio::test]
async fn no_inherited_settings_no_writes_and_no_test_subprocesses() {
    let fixture = candidate(
        r#"
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs')
test('isolated',()=>{
    assert(!process.env.KCODER_HOME && !process.env.NODE_OPTIONS && !process.env.PATH)
    assert.throws(()=>fs.writeFileSync('a','changed'),{code:'ERR_ACCESS_DENIED'})
    assert.throws(()=>require('node:child_process').execFileSync('/bin/true'),{code:'ERR_ACCESS_DENIED'})
    assert(!fs.existsSync('private'))
})
"#,
    );
    let dir = fixture.path();
    let preview = check(dir, "main", "left", "right", TEST, None, None)
        .await
        .unwrap();
    let report = check(
        dir,
        "main",
        "left",
        "right",
        TEST,
        Some(&node()),
        preview["candidateId"].as_str(),
    )
    .await
    .unwrap();
    assert_eq!(report["state"], "verified", "{report}");
}

#[tokio::test]
async fn timeout_reaps_the_exact_process_and_discards_output() {
    let temp = tempfile::tempdir().unwrap();
    let mut child = tokio::process::Command::new("/bin/sh");
    child
        .current_dir(temp.path())
        .env_clear()
        .args(["-c", "echo $$ > child; echo partial; exec /bin/sleep 30"]);
    offline(&mut child);
    let result = owned_process::output(
        &mut child,
        None,
        1024,
        1024,
        Duration::from_millis(500),
        None,
    )
    .await;
    assert!(result.is_err_and(|e| e.kind() == std::io::ErrorKind::TimedOut));
    let pid = std::fs::read_to_string(temp.path().join("child")).unwrap();
    assert!(!Path::new("/proc").join(pid.trim()).exists());
}

#[tokio::test]
async fn linked_tree_entry_cannot_become_test_input() {
    let fixture = candidate("// inert");
    let dir = fixture.path();
    git(dir, &["checkout", "left"]);
    std::os::unix::fs::symlink("private", dir.join("linked")).unwrap();
    git(dir, &["add", "linked"]);
    git(dir, &["commit", "-m", "symlink"]);
    git(dir, &["checkout", "main"]);
    let outcome = check(dir, "main", "left", "right", TEST, None, None).await;
    assert_eq!(
        outcome.unwrap_err().to_string(),
        "symlinks_or_submodules_unsupported"
    );
}

#[tokio::test]
async fn a_stdout_summary_without_a_test_event_cannot_pass() {
    let fixture = candidate(
        "console.log('TAP version 13\\n1..1\\n# tests 1\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0')",
    );
    let dir = fixture.path();
    let preview = check(dir, "main", "left", "right", TEST, None, None)
        .await
        .unwrap();
    let report = check(
        dir,
        "main",
        "left",
        "right",
        TEST,
        Some(&node()),
        preview["candidateId"].as_str(),
    )
    .await
    .unwrap();
    assert_eq!(report["state"], "failed");
    assert_eq!(report["combined"]["matched"], 0);
}

#[tokio::test]
async fn node_events_are_scoped_to_the_approved_file_and_include_failure_lines() {
    let fixture = candidate(
        "const t=require('node:test');\nt('one',()=>{});\nt('two',()=>{throw Error('do not export this diagnostic')});",
    );
    let dir = fixture.path();
    let preview = check(dir, "main", "left", "right", TEST, None, None)
        .await
        .unwrap();
    let report = check(
        dir,
        "main",
        "left",
        "right",
        TEST,
        Some(&node()),
        preview["candidateId"].as_str(),
    )
    .await
    .unwrap();
    assert_eq!(report["state"], "failed");
    for k in ["left", "right", "combined"] {
        assert_eq!(report[k]["matched"], 2);
        assert_eq!(report[k]["failures"], 1);
        assert_eq!(report[k]["failedLines"], json!([3]));
        assert_eq!(
            report[k]["events"],
            json!([
                {"kind":"test:pass","line":2},
                {"kind":"test:fail","line":3}
            ])
        );
    }
    assert!(!report.to_string().contains("do not export"));
}

#[tokio::test]
async fn checks_from_an_imported_file_alone_cannot_claim_the_named_test() {
    let fixture = candidate("require('./a')");
    let dir = fixture.path();
    git(dir, &["checkout", "left"]);
    std::fs::write(dir.join("a"), "require('node:test')('unselected',()=>{})").unwrap();
    git(dir, &["commit", "-am", "register a different file"]);
    git(dir, &["checkout", "main"]);
    let preview = check(dir, "main", "left", "right", TEST, None, None)
        .await
        .unwrap();
    let report = check(
        dir,
        "main",
        "left",
        "right",
        TEST,
        Some(&node()),
        preview["candidateId"].as_str(),
    )
    .await
    .unwrap();
    assert_eq!(report["state"], "failed");
    assert_eq!(report["left"]["passed"], false);
    assert_eq!(report["combined"]["passed"], false);
}

#[tokio::test]
async fn only_the_dedicated_checkout_can_keep_the_reviewed_merge() {
    let repo = candidate("require('node:test')('one',()=>{})");
    let main = repo.path();
    let branch = "kcoder/integration/local";
    let folder = tempfile::tempdir().unwrap();
    let target = folder.path().join("target");
    git(
        main,
        &[
            "worktree",
            "add",
            "-qb",
            branch,
            target.to_str().unwrap(),
            "main",
        ],
    );
    let parent = git(main, &["rev-parse", "main"]);
    let other = git(main, &["rev-parse", "left"]);
    let last = git(main, &["rev-parse", "right"]);
    let report = check(&target, branch, "left", "right", TEST, None, None)
        .await
        .unwrap();
    let scope = RetentionSpec {
        names: [branch.into(), "left".into(), "right".into()],
        commits: [parent.clone(), other.clone(), last.clone()],
        test: TEST.into(),
        candidate: report["candidateId"].as_str().unwrap().into(),
        tree: report["combinedTree"].as_str().unwrap().into(),
    };
    let mut wrong = scope.clone();
    assert_eq!(scope.primary_checkout(&target).await.unwrap(), main);
    assert!(scope.primary_checkout(main).await.is_err());
    wrong.tree = "a".repeat(40);
    assert!(wrong.prepare(&target).await.is_err());
    wrong = scope.clone();
    wrong.names[0] = "main".into();
    assert!(wrong.prepare(main).await.is_err());
    assert!(scope.prepare(main).await.is_err());
    let plan = scope.prepare(&target).await.unwrap();
    assert_eq!(git(&target, &["rev-parse", "HEAD"]), parent);
    assert!(plan.write(|| anyhow::bail!("revoked")).await.is_err());
    assert_eq!(git(&target, &["rev-parse", "HEAD"]), parent);
    let plan = scope.prepare(&target).await.unwrap();
    std::fs::write(target.join("a"), "manual").unwrap();
    assert!(plan.write(|| Ok(())).await.is_err());
    assert_eq!(std::fs::read_to_string(target.join("a")).unwrap(), "manual");
    std::fs::write(target.join("a"), "0").unwrap();
    assert!(scope.prepare(&target).await.is_ok());
    let marker = main.join("hook-was-called");
    let hook = main.join(".git/hooks/reference-transaction");
    std::fs::write(&hook, format!("#!/bin/sh\ntouch '{}'\n", marker.display())).unwrap();
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o700)).unwrap();
    let plan = scope.prepare(&target).await.unwrap();
    let expected = plan.commit().to_owned();
    plan.write(|| Ok(())).await.unwrap();
    assert_eq!(git(&target, &["rev-parse", "HEAD"]), expected);
    assert_eq!(git(&target, &["rev-parse", "HEAD^{tree}"]), scope.tree);
    assert_eq!(
        git(&target, &["show", "-s", "--format=%P", "HEAD"]),
        format!("{other} {last}")
    );
    assert_eq!(git(&target, &["status", "--porcelain"]), "");
    assert_eq!(git(main, &["rev-parse", "main"]), parent);
    assert_eq!(git(main, &["status", "--porcelain"]), "?? private");
    assert_eq!(std::fs::read_to_string(main.join("a")).unwrap(), "0");
    assert_eq!(std::fs::read_to_string(target.join("a")).unwrap(), "1");
    assert!(!marker.exists());
    assert!(scope.prepare(&target).await.is_err());
    scope.verify_kept(&target, &expected).await.unwrap();
    std::fs::write(target.join("a"), "manual").unwrap();
    assert!(scope.verify_kept(&target, &expected).await.is_err());
}

#[tokio::test]
async fn branch_movement_after_launch_rejects_a_passing_result() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let fixture = candidate("require('node:test')('one',()=>{})");
    let dir = fixture.path();
    let names = ["main", "left", "right"];
    let reference = preview_with_runner(dir, names, TEST, &node())
        .await
        .unwrap();
    let count = AtomicUsize::new(0);
    let result = check_for_project(
        dir,
        names,
        TEST,
        &node(),
        reference["candidateId"].as_str().unwrap(),
        &|cwd, actual| {
            assert_eq!(cwd, actual);
            if count.fetch_add(1, Ordering::SeqCst) == 1 {
                // Concurrent update after the first approved process exits.
                git(
                    dir,
                    &[
                        "update-ref",
                        "refs/heads/right",
                        "main",
                        reference["rightCommit"].as_str().unwrap(),
                    ],
                );
            }
            Ok(())
        },
    )
    .await
    .unwrap();
    assert_eq!(result["left"]["passed"], true);
    assert_eq!(result["state"], "stale");
    assert_eq!(count.load(Ordering::SeqCst), 2);
    assert!(result.get("right").is_none() && result.get("combined").is_none());
    assert_eq!(git(dir, &["rev-parse", "main"]), reference["baseCommit"]);
}
