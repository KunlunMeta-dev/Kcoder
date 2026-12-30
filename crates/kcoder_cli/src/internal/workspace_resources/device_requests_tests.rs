//! Workspace device RPC tests through the device command dispatcher.
use crate::workspace_fs::tree;
use serde_json::json;
use sha2::Digest as _;

fn initialized_repo(repo: &std::path::Path, branch: &str) -> impl Fn(&[&str]) -> String {
    std::fs::create_dir(repo).unwrap();
    let git = move |args: &[&str]| {
        let result = std::process::Command::new("git")
            .current_dir(repo)
            .args(args)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        String::from_utf8(result.stdout)
            .unwrap()
            .trim_end_matches(['\r', '\n'])
            .to_owned()
    };
    git(&["init", "-b", branch]);
    git(&["config", "user.name", "KCoder"]);
    git(&["config", "user.email", "fixture@example.invalid"]);
    git(&["config", "push.default", "simple"]);
    git
}

#[tokio::test]
async fn git_push_preserves_a_configured_remote_before_the_first_tracking_ref_exists() {
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("local");
    let git = initialized_repo(&repo, "main");
    for remote in ["origin", "review"] {
        let path = root.path().join(remote);
        git(&["init", "--bare", path.to_str().unwrap()]);
        git(&["remote", "add", remote, path.to_str().unwrap()]);
    }
    git(&["commit", "--allow-empty", "-m", "fixture"]);
    git(&["config", "branch.main.remote", "review"]);
    git(&["config", "branch.main.merge", "refs/heads/main"]);
    let head = git(&["rev-parse", "HEAD"]);
    let params = serde_json::from_value(json!({"command_key":"git_push"})).unwrap();
    let push = super::device_execute(&repo, &params).await.unwrap();
    assert!(push.success, "{}", push.stderr);
    assert_eq!(git(&["ls-remote", "--heads", "origin"]), "");
    assert_eq!(git(&["config", "branch.main.remote"]), "review");
    assert_eq!(git(&["rev-parse", "refs/remotes/review/main"]), head);

    git(&["config", "--add", "branch.main.merge", "refs/heads/other"]);
    git(&["commit", "--allow-empty", "-m", "two upstreams"]);
    let ambiguous = super::device_execute(&repo, &params).await.unwrap();
    assert!(!ambiguous.success);
    assert_eq!(
        git(&["ls-remote", "--heads", "review"]),
        format!("{head}\trefs/heads/main")
    );
    git(&["config", "--unset", "branch.main.merge", "refs/heads/other"]);

    git(&["tag", "-a", "local-only", "-m", "not selected"]);
    git(&["config", "push.followTags", "true"]);
    git(&["checkout", "-b", "topic"]);
    git(&["config", "branch.topic.pushRemote", "review"]);
    let first = super::device_execute(&repo, &params).await.unwrap();
    assert!(first.success, "{}", first.stderr);
    assert_eq!(git(&["ls-remote", "--tags", "review"]), "");
    assert_eq!(
        git(&["rev-parse", "--abbrev-ref", "@{upstream}"]),
        "review/topic"
    );
    git(&["checkout", "-b", "fresh"]);
    git(&["config", "remote.pushDefault", "review"]);
    git(&["commit", "--allow-empty", "-m", "fresh"]);
    let before = git(&["ls-remote", "review"]);
    for (key, value) in [
        ("push.default", "matching"),
        ("push.default", "nothing"),
        ("remote.review.push", "main:published"),
        ("remote.review.push", "refs/heads/*:refs/heads/*"),
        ("remote.review.mirror", "true"),
    ] {
        git(&["config", key, value]);
        let refused = super::device_execute(&repo, &params).await.unwrap();
        assert!(!refused.success, "{key}={value}");
        assert_eq!(git(&["ls-remote", "review"]), before);
        git(&["config", "--unset", key]);
    }
    git(&["config", "--add", "remote.review.pushurl", "../review"]);
    git(&["config", "--add", "remote.review.pushurl", "../origin"]);
    assert!(!super::device_execute(&repo, &params).await.unwrap().success);
    assert_eq!(git(&["ls-remote", "review"]), before);
    assert_eq!(git(&["ls-remote", "origin"]), "");
    git(&["config", "--unset-all", "remote.review.pushurl"]);
    git(&["config", "remote.origin.push", "main:elsewhere"]);
    let chosen = super::device_execute(&repo, &params).await.unwrap();
    assert!(chosen.success, "{}", chosen.stderr);
    assert_eq!(
        git(&["rev-parse", "--abbrev-ref", "@{upstream}"]),
        "review/fresh"
    );
    git(&["switch", "--detach"]);
    assert!(!super::device_execute(&repo, &params).await.unwrap().success);
    git(&["switch", "topic"]);
    git(&["remote", "set-url", "review", "../absent"]);
    let unavailable = super::device_execute(&repo, &params).await.unwrap();
    assert!(!unavailable.success);
    assert_eq!(git(&["ls-remote", "--heads", "origin"]), "");
}

#[tokio::test]
async fn git_push_preserves_non_ascii_whitespace_in_the_selected_branch() {
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("work");
    let git = initialized_repo(&repo, "topic");
    git(&["init", "--bare", "../origin.git"]);
    git(&["remote", "add", "origin", "../origin.git"]);
    git(&["commit", "--allow-empty", "-m", "original"]);
    let params = serde_json::from_value(json!({"command_key":"git_push"})).unwrap();
    for branch in ["topic\u{3000}", "topic\u{a0}"] {
        git(&["checkout", "-b", branch, "topic"]);
        git(&["commit", "--allow-empty", "-m", "requested"]);
        let head = git(&["rev-parse", "HEAD"]);
        let pushed = super::device_execute(&repo, &params).await.unwrap();
        assert!(pushed.success, "{}", pushed.stderr);
        assert_eq!(git(&["ls-remote", "origin", "refs/heads/topic"]), "");
        let full_ref = format!("refs/heads/{branch}");
        assert_eq!(
            git(&["ls-remote", "origin", &full_ref]),
            format!("{head}\t{full_ref}")
        );
        assert_eq!(
            git(&["config", &format!("branch.{branch}.merge")]),
            full_ref
        );
    }
}

#[tokio::test]
async fn device_workspace_tree_is_bounded_to_the_configured_root() {
    let workspace = tempfile::tempdir().unwrap();
    std::fs::create_dir(workspace.path().join("src")).unwrap();
    std::fs::write(workspace.path().join("README.md"), "hello").unwrap();
    let result = super::device_execute(
        workspace.path(),
        &serde_json::from_value(json!({"command_key": "workspace_tree", "path": workspace.path()}))
            .unwrap(),
    )
    .await
    .unwrap();
    assert!(result.success);
    assert_eq!(result.stdout["entries"][0]["name"], "src");
    assert_eq!(result.stdout["entries"][0]["is_directory"], true);
    assert!(
        result.stdout["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["name"] == "README.md")
    );
    let file = super::device_execute(
        workspace.path(),
        &serde_json::from_value(json!({
            "command_key": "workspace_read_text_file",
            "path": workspace.path(),
            "args": ["README.md"],
            "max_output_bytes": 1024,
        }))
        .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(file.stdout["content"], "hello");
    assert_eq!(file.stdout["editable"], true);
    assert_eq!(
        file.stdout["revision"],
        format!("sha256:{:x}", sha2::Sha256::digest(b"hello"))
    );

    let revision = file.stdout["revision"].as_str().unwrap().to_string();
    let saved = super::device_execute(
        workspace.path(),
        &serde_json::from_value(json!({
            "command_key": "workspace_write_text_file",
            "path": workspace.path(),
            "args": ["README.md", revision],
            "stdin": "updated",
        }))
        .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(saved.stdout["content"], "updated");
    assert_eq!(
        std::fs::read_to_string(workspace.path().join("README.md")).unwrap(),
        "updated"
    );

    let stale = super::device_execute(
        workspace.path(),
        &serde_json::from_value(json!({
            "command_key": "workspace_write_text_file",
            "path": workspace.path(),
            "args": ["README.md", "sha256:stale"],
            "stdin": "must-not-win",
        }))
        .unwrap(),
    )
    .await
    .unwrap_err();
    assert!(stale.to_string().contains("changed on disk"), "{stale:#}");
    assert_eq!(
        std::fs::read_to_string(workspace.path().join("README.md")).unwrap(),
        "updated"
    );

    std::fs::write(workspace.path().join("bytes.bin"), [0_u8, 1, 2, 3]).unwrap();
    let chunk = super::device_execute(
        workspace.path(),
        &serde_json::from_value(json!({
            "command_key": "workspace_read_file_chunk",
            "path": workspace.path(),
            "args": ["bytes.bin", "1"],
        }))
        .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(chunk.stdout["content_base64"], "AQID");
    assert_eq!(chunk.stdout["offset"], 1);
    assert_eq!(chunk.stdout["eof"], true);

    let outside = tempfile::tempdir().unwrap();
    let error = super::device_execute(
        workspace.path(),
        &serde_json::from_value(json!({"command_key": "workspace_tree", "path": outside.path()}))
            .unwrap(),
    )
    .await
    .unwrap_err();
    assert!(
        error
            .to_string()
            .contains("outside the configured workspace")
    );

    for index in 0..200 {
        std::fs::write(workspace.path().join(format!("entry-{index:03}.txt")), "x").unwrap();
    }
    let full_tree = tree(workspace.path(), workspace.path()).await.unwrap();
    assert_eq!(full_tree["entries"].as_array().unwrap().len(), 203);
    assert!(
        full_tree["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["name"] == "README.md")
    );
}

#[tokio::test]
async fn device_directory_commands_can_select_another_workspace() {
    let workspace = tempfile::tempdir().unwrap();
    std::fs::create_dir(workspace.path().join("existing")).unwrap();
    std::fs::write(workspace.path().join("README.md"), "hello").unwrap();

    let listed = super::device_execute(
        workspace.path(),
        &serde_json::from_value(json!({
            "command_key": "ls_dirs",
            "path": workspace.path(),
        }))
        .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(listed.stdout, json!(["existing"]));

    let created_path = workspace.path().join("created");
    let created = super::device_execute(
        workspace.path(),
        &serde_json::from_value(json!({
            "command_key": "mkdir_p",
            "args": [created_path],
        }))
        .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(created.stdout, json!(created_path));
    assert!(created_path.is_dir());

    let outside = tempfile::tempdir().unwrap();
    std::fs::create_dir(outside.path().join("another-workspace")).unwrap();
    let outside_result = super::device_execute(
        workspace.path(),
        &serde_json::from_value(json!({
            "command_key": "ls_dirs",
            "path": outside.path(),
        }))
        .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(outside_result.stdout, json!(["another-workspace"]));

    let relative_error = super::device_execute(
        workspace.path(),
        &serde_json::from_value(json!({
            "command_key": "ls_dirs",
            "path": "relative/path",
        }))
        .unwrap(),
    )
    .await
    .unwrap_err();
    assert!(relative_error.to_string().contains("must be absolute"));
}

#[cfg(unix)]
#[tokio::test]
async fn two_git_writers_contend_for_same_real_checkout() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    use std::time::{Duration, Instant};
    if let Some(path) = std::env::var_os("KCODER_TEST_GIT_OWNER_PATH") {
        let params =
            serde_json::from_value(json!({"command_key":"git_commit","args":["-m","owned"]}))
                .unwrap();
        let result = super::device_execute(std::path::Path::new(&path), &params)
            .await
            .unwrap();
        assert!(result.success, "{}", result.stderr);
        return;
    }
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("repo");
    let alias = root.path().join("alias");
    let git = initialized_repo(&repo, "main");
    git(&["config", "commit.gpgsign", "false"]);
    git(&["commit", "--allow-empty", "-m", "initial"]);
    std::fs::write(repo.join("intended"), "change").unwrap();
    git(&["add", "intended"]);
    symlink(&repo, &alias).unwrap();
    let marker = root.path().join("ready");
    let release = root.path().join("release");
    let hook = repo.join(".git/hooks/pre-commit");
    std::fs::write(&hook, "#!/bin/sh\n: > ../ready\ni=0\nwhile [ ! -e ../release ] && [ $i -lt 100 ]; do sleep .05; i=$((i+1)); done\n").unwrap();
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o700)).unwrap();
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .arg("two_git_writers_contend_for_same_real_checkout")
        // Libtest otherwise selects a distinct private profile for the child.
        // Share only this test's lock namespace, never the personal locator.
        .env(
            "KCODER_CONFIG_DIR",
            kcoder_config::Settings::config_dir().unwrap(),
        )
        .env("KCODER_TEST_GIT_OWNER_PATH", &repo)
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(4);
    while !marker.exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    let param = |key: &str| serde_json::from_value(json!({"command_key":key})).unwrap();
    let status = super::device_execute(&alias, &param("git_branch")).await;
    std::fs::write(repo.join("unrelated"), "keep").unwrap();
    let second = super::device_execute(&alias, &param("git_add_all")).await;
    std::fs::write(release, "").unwrap();
    assert!(child.wait().unwrap().success() && marker.exists());
    assert!(status.unwrap().success);
    assert!(second.is_err_and(|error| error.to_string().contains("git_workspace_busy")));
    assert_eq!(git(&["status", "--porcelain"]), "?? unrelated");
    assert!(
        super::device_execute(&repo, &param("git_add_all"))
            .await
            .unwrap()
            .success
    );
}

#[tokio::test]
async fn team_workspace_preserves_dirty_and_unowned_paths() {
    use crate::managed_worktrees::{ClientWorkspaceStore, ClientWorktreeStore, worktree_request};
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("project");
    let git = initialized_repo(&repo, "main");
    git(&[
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "base",
    ]);
    let path = root.path().join("worktrees");
    let target = path.join("owned/project");
    std::fs::create_dir_all(&target).unwrap();
    let file = target.join("keep");
    std::fs::write(&file, "private").unwrap();
    let storage = root.path().join("storage/session");
    let worktrees = ClientWorktreeStore::from_client_storage_root(storage.clone(), false);
    let spaces = ClientWorkspaceStore::from_client_storage_root(storage);
    worktree_request(
        &worktrees,
        &spaces,
        &repo,
        "runtime.worktrees.settings.update",
        &json!({"worktreeRoot":path}),
    )
    .await
    .unwrap();
    // An unowned checkout even from this repository is never adopted as a managed archive target.
    std::fs::rename(&target, root.path().join("original")).unwrap();
    git(&["worktree", "add", "--detach", target.to_str().unwrap()]);
    std::fs::write(&file, "private").unwrap();
    let outcome = worktree_request(
        &worktrees,
        &spaces,
        &repo,
        "runtime.worktrees.prepare",
        &json!({"worktreeId":"owned","sourcePath":repo}),
    )
    .await;
    assert!(outcome.is_err(), "an unregistered directory was adopted");
    assert_eq!(std::fs::read_to_string(file).unwrap(), "private");

    let own = worktree_request(
        &worktrees,
        &spaces,
        &repo,
        "runtime.worktrees.prepare",
        &json!({"worktreeId":"managed","sourcePath":repo}),
    )
    .await
    .unwrap();
    let checkout = std::path::PathBuf::from(own["path"].as_str().unwrap());
    let request = json!({"path":checkout});
    let first = worktree_request(
        &worktrees,
        &spaces,
        &repo,
        "runtime.worktrees.archive.preview",
        &request,
    )
    .await
    .unwrap();
    let first = &first["preview"];
    assert_eq!(first["archiveAllowed"], true);
    let token = first["contentToken"].as_str().unwrap();
    let archive = json!({"path":checkout,"expectedContentToken":token,
        "expectedRevision":first["revision"],"riskAccepted":true});
    // An identical tree and HEAD copied under the same pathname still belong
    // to another directory. Its contents are not covered by the old approval.
    let saved = root.path().join("saved");
    std::fs::rename(&checkout, &saved).unwrap();
    std::fs::create_dir(&checkout).unwrap();
    std::fs::copy(saved.join(".git"), checkout.join(".git")).unwrap();
    let replacement = worktree_request(
        &worktrees,
        &spaces,
        &repo,
        "runtime.worktrees.archive.preview",
        &request,
    )
    .await
    .unwrap();
    assert_ne!(replacement["preview"]["contentToken"], token);
    assert!(
        worktree_request(
            &worktrees,
            &spaces,
            &repo,
            "runtime.worktrees.archive",
            &archive
        )
        .await
        .is_err()
    );
    assert!(saved.join(".git").is_file() && checkout.join(".git").is_file());
    let dirty = checkout.join("user.txt");
    std::fs::write(&dirty, "not authorized").unwrap();
    let nested = checkout.join("nested");
    let nested_git = initialized_repo(&nested, "nested");
    nested_git(&[
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "nested",
    ]);
    let observed = worktree_request(
        &worktrees,
        &spaces,
        &repo,
        "runtime.worktrees.archive.preview",
        &request,
    )
    .await
    .unwrap();
    assert_eq!(observed["preview"]["dirty"], true);
    assert_eq!(observed["preview"]["nestedRepositoryCount"], 1);
    assert_eq!(observed["preview"]["archiveAllowed"], false);
    assert!(
        worktree_request(
            &worktrees,
            &spaces,
            &repo,
            "runtime.worktrees.archive",
            &json!({"path":checkout,"expectedRevision":first["revision"],
            "expectedContentToken":observed["preview"]["contentToken"],"riskAccepted":true})
        )
        .await
        .is_err()
    );
    assert_eq!(std::fs::read_to_string(dirty).unwrap(), "not authorized");
    assert!(nested.join(".git").is_dir());
}

#[tokio::test]
async fn worktree_writers_serialize_shared_refs_and_revalidate_held_identities() {
    use crate::managed_worktrees::GitWriteLease;
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("main");
    let git = initialized_repo(&repo, "main");
    git(&[
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "initial",
    ]);
    let other = root.path().join("other");
    git(&["worktree", "add", "-b", "other", other.to_str().unwrap()]);
    let first = GitWriteLease::acquire(&repo, None).await.unwrap();
    assert!(GitWriteLease::acquire(&other, Some("main")).await.is_err());
    let second = GitWriteLease::acquire(&other, None).await.unwrap();
    assert!(GitWriteLease::acquire(&repo, None).await.is_err());
    drop(second);
    #[cfg(unix)]
    {
        std::fs::rename(&repo, root.path().join("old")).unwrap();
        let fresh = initialized_repo(&repo, "main");
        assert!(first.verify().await.is_err());
        let replacement = GitWriteLease::acquire(&repo, None).await.unwrap();
        drop(first);
        assert!(GitWriteLease::acquire(&repo, None).await.is_err());
        replacement.verify().await.unwrap();
        assert_eq!(fresh(&["branch", "--show-current"]), "main");
    }
    #[cfg(not(unix))]
    first.verify().await.unwrap();
}

#[tokio::test]
async fn git_merge_never_aborts_an_existing_user_merge() {
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("repo");
    let git = initialized_repo(&repo, "main");
    git(&[
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "shared",
    ]);
    git(&["checkout", "-b", "topic"]);
    git(&[
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "candidate",
    ]);
    git(&["checkout", "main"]);
    git(&["merge", "--no-ff", "--no-commit", "topic"]);
    let before = git(&["rev-parse", "--verify", "MERGE_HEAD"]);
    assert_eq!(git(&["status", "--porcelain"]), "");
    let params =
        serde_json::from_value(json!({"command_key":"git_merge","args":["topic"]})).unwrap();
    let outcome = super::device_execute(&repo, &params).await.unwrap();
    assert!(!outcome.success);
    assert_eq!(git(&["rev-parse", "--verify", "MERGE_HEAD"]), before);
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn late_checkout_replacement_is_not_used_by_followup_git_step() {
    use crate::{git::run_git_command, managed_worktrees::GitWriteLease};
    let root = tempfile::tempdir().unwrap();
    if std::env::var_os("KCODER_TEAM_PILOT").as_deref() != Some(std::ffi::OsStr::new("1")) {
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .arg("late_checkout_replacement_is_not_used_by_followup_git_step")
            .env("HOME", root.path())
            .env("KCODER_TEAM_PILOT", "1")
            .env("KCODER_CONFIG_DIR", root.path())
            .status()
            .unwrap();
        assert!(status.success());
        return;
    }
    let checkout = root.path().join("repo");
    let _ = initialized_repo(&checkout, "main");
    let lease = GitWriteLease::acquire(&checkout, None).await.unwrap();
    let result = GitWriteLease::during(Some(&lease), async {
        std::fs::rename(&checkout, root.path().join("former"))?;
        let _ = initialized_repo(&checkout, "main");
        std::fs::write(
            checkout.join("private"),
            "identical path, different directory",
        )?;
        run_git_command(
            &checkout,
            &["add", "--all"],
            4096,
            std::time::Duration::from_secs(5),
        )
        .await
    })
    .await;
    assert!(
        result.is_err(),
        "an earlier lease admitted a different checkout"
    );
    assert!(!checkout.join(".git/index").exists());
}
