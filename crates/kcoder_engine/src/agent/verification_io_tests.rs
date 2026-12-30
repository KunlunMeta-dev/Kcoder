use super::super::MAX_VERIFIER_BASELINE_BUNDLE_BYTES;
use super::super::verification_workspace::read_bounded_verifier_bundle;
#[cfg(unix)]
use super::super::verification_workspace::verifier_git_output;
use std::time::Duration;

#[tokio::test]
async fn private_snapshot_keeps_git_dir_short_and_reads_only_the_expected_source() {
    use super::super::verification_workspace::{
        verifier_git_output, verifier_snapshot_git_output, verifier_snapshot_pathspec,
    };

    let tmp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(tmp.path()).unwrap();
    let source = root.join("source");
    std::fs::create_dir_all(source.join(".kcoder")).unwrap();
    std::fs::write(source.join("keep.txt"), "candidate\n").unwrap();
    std::fs::write(source.join(".kcoder").join("ignored"), "runtime").unwrap();
    std::fs::write(root.join("outside.txt"), "not a candidate").unwrap();

    // Git for Windows checks the UTF-8 byte length of GIT_DIR before reading
    // core.longpaths. Keep each component short enough for native directory APIs.
    let mut parent = root.clone();
    while parent.as_os_str().len() < 211 {
        parent.push("nested-dir");
    }
    std::fs::create_dir_all(&parent).unwrap();
    let repository = parent.join("repository.git");
    let index = parent.join("candidate.index");
    verifier_git_output(&root, &["init", "--bare", repository.to_str().unwrap()])
        .await
        .unwrap();

    let argument =
        verifier_snapshot_git_output(&repository, None, None, &["rev-parse", "--git-dir"])
            .await
            .unwrap();
    assert_eq!(String::from_utf8(argument).unwrap().trim(), ".");
    for args in [&["read-tree", "--empty"][..], &verifier_snapshot_pathspec()] {
        verifier_snapshot_git_output(&repository, Some(&source), Some(&index), args)
            .await
            .unwrap();
    }
    let paths =
        verifier_snapshot_git_output(&repository, Some(&source), Some(&index), &["ls-files"])
            .await
            .unwrap();
    assert_eq!(String::from_utf8(paths).unwrap().trim(), "keep.txt");
    assert!(index.is_file());
    assert!(!source.join(".git").exists());
}

#[tokio::test]
async fn verifier_rejects_oversized_sparse_bundle_before_reading_it() {
    let tmp = kcoder_config::create_private_temp_dir("kcoder-test-bundle-limit").unwrap();
    let path = tmp.path().join("baseline.bundle");
    std::fs::File::create(&path)
        .unwrap()
        .set_len((MAX_VERIFIER_BASELINE_BUNDLE_BYTES + 1) as u64)
        .unwrap();
    let start = std::time::Instant::now();
    let error = read_bounded_verifier_bundle(&path).await.unwrap_err();
    assert!(error.to_string().contains("256 MiB limit"));
    assert!(start.elapsed() < Duration::from_secs(1));
}

#[cfg(unix)]
#[tokio::test]
async fn verifier_stdout_budget_is_checked_during_git_output() {
    let tmp = tempfile::tempdir().unwrap();
    let error = verifier_git_output(
        tmp.path(),
        &["-c", "alias.flood=!head -c 67117056 /dev/zero", "flood"],
    )
    .await
    .unwrap_err();
    assert!(
        error.to_string().contains("67108864 byte budget"),
        "{error}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn verifier_git_error_does_not_collect_unbounded_stderr() {
    let tmp = tempfile::tempdir().unwrap();
    let error = verifier_git_output(
        tmp.path(),
        &[
            "-c",
            "alias.flood=!head -c 131072 /dev/zero | tr '\\000' x >&2; exit 1",
            "flood",
        ],
    )
    .await
    .unwrap_err();
    assert!(
        error.to_string().len() <= 8192,
        "Git stderr must be bounded during reading"
    );
}
