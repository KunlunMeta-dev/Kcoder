use super::*;
use tokio_util::sync::CancellationToken;

async fn git(cwd: &Path, args: &[&str]) -> kcoder_app_protocol::DeviceExecuteResult {
    let hooks = format!("core.hooksPath={}", super::git::NULL_DEVICE_PATH);
    let attributes = format!("core.attributesFile={}", super::git::NULL_DEVICE_PATH);
    let mut safe = vec![
        "-c",
        &hooks,
        "-c",
        &attributes,
        "-c",
        "core.fsmonitor=false",
        "-c",
        "commit.gpgsign=false",
    ];
    safe.extend_from_slice(args);
    super::git::run_git_command(cwd, &safe, 4096, Duration::from_secs(10))
        .await
        .unwrap()
}

async fn success(cwd: &Path, args: &[&str]) -> String {
    let result = git(cwd, args).await;
    assert!(
        result.success,
        "Owned Git fixture failed: {}",
        result.stderr
    );
    result.stdout.as_str().unwrap().trim().into()
}

async fn fixture() -> tempfile::TempDir {
    let root = tempfile::tempdir().unwrap();
    let template = root.path().join("empty-template");
    std::fs::create_dir(&template).unwrap();
    let repository = root.path().join("repository");
    std::fs::create_dir(&repository).unwrap();
    success(
        &repository,
        &[
            "init",
            "-b",
            "main",
            "--template",
            template.to_str().unwrap(),
        ],
    )
    .await;
    success(
        &repository,
        &["config", "user.name", "Owned baseline fixture"],
    )
    .await;
    success(
        &repository,
        &["config", "user.email", "baseline@example.invalid"],
    )
    .await;
    root
}

async fn assert_baseline(cwd: &Path, head: Option<&str>, branch: Option<&str>, dirty: u64) {
    let actual = capture_baseline(cwd, &CancellationToken::new())
        .await
        .unwrap();
    let WorkspaceBaseline::Git {
        head: actual_head,
        branch: actual_branch,
        dirty_file_count,
        dirty_diff_sha256,
    } = actual
    else {
        panic!("Expected a Git baseline")
    };
    assert_eq!(actual_head.as_deref(), head);
    assert_eq!(actual_branch.as_deref(), branch);
    assert_eq!(dirty_file_count, dirty);
    assert_eq!(dirty_diff_sha256.is_some(), dirty != 0);
    if let Some(digest) = dirty_diff_sha256 {
        // Compare the persisted digest with the original sequential byte order.
        let status = super::git::run_git_observation_command(
            cwd,
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--no-renames",
                "--untracked-files=all",
                "--",
                ".",
            ],
            GIT_OUTPUT_LIMIT,
            GIT_DEADLINE,
        )
        .await
        .unwrap();
        assert!(status.success);
        let args = if head.is_some() {
            &["diff", "--binary", "HEAD", "--", "."][..]
        } else {
            &["diff", "--binary", "--", "."][..]
        };
        let diff =
            super::git::run_git_observation_command(cwd, args, GIT_OUTPUT_LIMIT, GIT_DEADLINE)
                .await
                .unwrap();
        assert!(diff.success);
        let mut expected = Sha256::new();
        expected.update(status.stdout.as_str().unwrap().as_bytes());
        expected.update([0]);
        expected.update(diff.stdout.as_str().unwrap().as_bytes());
        if head.is_none() {
            let index = super::git::run_git_observation_command(
                cwd,
                &["diff", "--binary", "--cached", "--", "."],
                GIT_OUTPUT_LIMIT,
                GIT_DEADLINE,
            )
            .await
            .unwrap();
            assert!(index.success);
            expected.update([0]);
            expected.update(index.stdout.as_str().unwrap().as_bytes());
        }
        assert_eq!(digest, format!("{:x}", expected.finalize()));
    }
}

#[tokio::test]
async fn windows_group_baseline_preserves_unborn_clean_dirty_and_detached_states() {
    let root = fixture().await;
    let cwd = root.path().join("repository");
    assert_baseline(&cwd, None, Some("main"), 0).await;
    std::fs::write(cwd.join("answer.txt"), "original\n").unwrap();
    success(&cwd, &["add", "answer.txt"]).await;
    success(&cwd, &["commit", "-m", "owned baseline"]).await;
    let head = success(&cwd, &["rev-parse", "HEAD"]).await;
    assert_baseline(&cwd, Some(&head), Some("main"), 0).await;
    std::fs::write(cwd.join("answer.txt"), "changed\n").unwrap();
    std::fs::write(cwd.join("notes with spaces.txt"), "owned note\n").unwrap();
    success(&cwd, &["add", "answer.txt"]).await;
    let index = std::fs::read(cwd.join(".git/index")).unwrap();
    assert_baseline(&cwd, Some(&head), Some("main"), 2).await;
    assert_eq!(std::fs::read(cwd.join(".git/index")).unwrap(), index);
    success(&cwd, &["checkout", "--detach", "HEAD"]).await;
    let detached_index = std::fs::read(cwd.join(".git/index")).unwrap();
    assert_baseline(&cwd, Some(&head), None, 2).await;
    assert_eq!(
        std::fs::read(cwd.join(".git/index")).unwrap(),
        detached_index
    );
}

#[tokio::test]
async fn windows_group_baseline_keeps_filters_disabled_and_index_bytes_unchanged() {
    let root = fixture().await;
    let cwd = root.path().join("repository");
    std::fs::write(cwd.join("answer.txt"), "original\n").unwrap();
    success(&cwd, &["add", "answer.txt"]).await;
    success(&cwd, &["commit", "-m", "owned filter baseline"]).await;
    let head = success(&cwd, &["rev-parse", "HEAD"]).await;
    success(&cwd, &["config", "filter.trap.clean", "exit 99"]).await;
    success(&cwd, &["config", "filter.trap.required", "true"]).await;
    std::fs::write(cwd.join(".gitattributes"), "answer.txt filter=trap\n").unwrap();
    std::fs::write(cwd.join("answer.txt"), "changed\n").unwrap();
    // Prove this fixture's filter fails if invoked; the observation must disable it.
    let unsafe_probe = git(&cwd, &["hash-object", "--path=answer.txt", "answer.txt"]).await;
    assert!(
        !unsafe_probe.success,
        "The filter fixture did not fail: {}",
        unsafe_probe.stderr
    );
    let index = std::fs::read(cwd.join(".git/index")).unwrap();
    assert_baseline(&cwd, Some(&head), Some("main"), 2).await;
    assert_eq!(std::fs::read(cwd.join(".git/index")).unwrap(), index);
}

#[tokio::test]
async fn windows_group_baseline_handles_non_repositories_and_cancelled_observations() {
    let root = tempfile::tempdir().unwrap();
    assert!(matches!(
        capture_baseline(root.path(), &CancellationToken::new())
            .await
            .unwrap(),
        WorkspaceBaseline::NoRepository {}
    ));
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    assert!(
        tokio::time::timeout(
            Duration::from_secs(1),
            capture_baseline(root.path(), &cancelled)
        )
        .await
        .unwrap()
        .is_err()
    );
}
