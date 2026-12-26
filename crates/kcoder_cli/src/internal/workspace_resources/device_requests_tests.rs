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
    assert!(stale.to_string().contains("changed on disk"));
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
