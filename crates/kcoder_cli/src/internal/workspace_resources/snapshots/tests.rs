use super::*;

async fn capture_worktree_tree(
    workspace: &Path,
    artifact_dir: &Path,
    turn_id: &str,
    stage: &str,
) -> Result<Option<GitTreeSnapshot>> {
    capture_worktree_tree_with_policy(
        workspace,
        artifact_dir,
        turn_id,
        stage,
        &kcoder_config::TurnFileChangesSettings::default(),
    )
    .await
}

#[tokio::test]
async fn completed_capture_projects_exact_file_sizes_and_reads_older_records() {
    let fixture = tempfile::tempdir().unwrap();
    let workspace = fixture.path().join("workspace");
    let artifacts = fixture.path().join("artifacts");
    std::fs::create_dir(&workspace).unwrap();
    std::fs::write(workspace.join("gone.txt"), "old").unwrap();
    let before = capture_worktree_tree(&workspace, &artifacts, "outputs", "before")
        .await
        .unwrap()
        .unwrap();
    std::fs::remove_file(workspace.join("gone.txt")).unwrap();
    let html = "<title>行程</title>\n";
    std::fs::write(workspace.join("路线.html"), html).unwrap();
    std::fs::write(workspace.join("image.png"), [0, 1, 2, 3]).unwrap();
    let result = finalize_turn_file_changes_with_policy(
        &workspace,
        &artifacts,
        "thread",
        "outputs",
        before,
        &kcoder_config::TurnFileChangesSettings::default(),
        |_, _, _| Ok(()),
    )
    .await
    .unwrap();
    let files = result.artifact.unwrap().files;
    let size = |name: &str| files.iter().find(|f| f.path == name).unwrap().size_bytes;
    assert_eq!(size("路线.html"), Some(html.len() as u64));
    assert_eq!(size("image.png"), Some(4));
    assert_eq!(size("gone.txt"), None);
    let mut value = serde_json::to_value(&files[0]).unwrap();
    value.as_object_mut().unwrap().remove("size_bytes");
    assert_eq!(
        serde_json::from_value::<TurnFileChangeItem>(value)
            .unwrap()
            .size_bytes,
        None
    );
}

#[tokio::test]
async fn workspace_snapshot_timing_requires_opt_in_and_distinguishes_capture_stages() {
    use std::sync::{Arc, Mutex};
    use tracing::{Event, Metadata, Subscriber, field, span};

    #[derive(Default)]
    struct Observation {
        stage: String,
        phase: String,
        microseconds: Option<u64>,
    }

    impl field::Visit for Observation {
        fn record_debug(&mut self, field: &field::Field, _: &dyn std::fmt::Debug) {
            assert_eq!(field.name(), "message");
        }

        fn record_str(&mut self, field: &field::Field, value: &str) {
            match field.name() {
                "phase" => assert_eq!(value, "studio_snapshot_phase"),
                "snapshot_stage" => self.stage = value.into(),
                "snapshot_phase" => self.phase = value.into(),
                name => panic!("unexpected snapshot diagnostic string: {name}"),
            }
        }

        fn record_u64(&mut self, field: &field::Field, value: u64) {
            assert_eq!(field.name(), "phase_us");
            self.microseconds = Some(value);
        }
    }

    struct Recorder(Arc<Mutex<Vec<Observation>>>);

    impl Subscriber for Recorder {
        fn enabled(&self, metadata: &Metadata<'_>) -> bool {
            metadata.target() == "kcoder::tool_timing"
        }

        fn new_span(&self, _: &span::Attributes<'_>) -> span::Id {
            span::Id::from_u64(1)
        }

        fn record(&self, _: &span::Id, _: &span::Record<'_>) {}
        fn record_follows_from(&self, _: &span::Id, _: &span::Id) {}
        fn enter(&self, _: &span::Id) {}
        fn exit(&self, _: &span::Id) {}

        fn event(&self, event: &Event<'_>) {
            let mut observation = Observation::default();
            event.record(&mut observation);
            self.0.lock().unwrap().push(observation);
        }
    }

    tracing::subscriber::with_default(tracing::subscriber::NoSubscriber::default(), || {
        let timing = SnapshotTiming::new("before");
        assert!(!timing.trace);
        if !timing.benchmark {
            assert!(timing.start().is_none());
        }
    });

    let observations = Arc::new(Mutex::new(Vec::new()));
    let subscriber = tracing::subscriber::set_default(Recorder(Arc::clone(&observations)));
    let fixture = tempfile::tempdir().unwrap();
    let workspace = fixture.path().join("workspace");
    let artifacts = fixture.path().join("artifacts");
    std::fs::create_dir(&workspace).unwrap();
    let file = workspace.join("result.txt");
    std::fs::write(&file, "before\n").unwrap();
    let before = capture_worktree_tree(&workspace, &artifacts, "timing", "before")
        .await
        .unwrap()
        .unwrap();
    std::fs::write(file, "after\n").unwrap();
    let result = finalize_turn_file_changes_with_policy(
        &workspace,
        &artifacts,
        "thread",
        "timing",
        before,
        &kcoder_config::TurnFileChangesSettings::default(),
        |_, artifact, patch| {
            assert_eq!(artifact.file_count, 1);
            assert!(patch.is_some_and(|bytes| !bytes.is_empty()));
            Ok(())
        },
    )
    .await
    .unwrap();
    assert!(result.artifact.is_some());
    drop(subscriber);

    let observations = observations.lock().unwrap();
    for stage in ["before", "after"] {
        for phase in [
            "setup",
            "input_inventory",
            "input_open",
            "input_copy",
            "git_tree",
            "verify_inventory",
            "verify_revisions",
            "view_cleanup",
            "capture_total",
        ] {
            assert!(
                observations.iter().any(|event| {
                    event.stage == stage && event.phase == phase && event.microseconds.is_some()
                }),
                "missing {stage} {phase} timing"
            );
        }
    }
    assert!(
        observations
            .iter()
            .any(|event| event.stage == "after" && event.phase == "finalize")
    );
}

#[tokio::test]
async fn turn_end_snapshot_retries_verified_inventory_or_revision_changes() {
    for use_pack in [false, true] {
        let fixture = tempfile::tempdir().unwrap();
        let workspace = fixture.path().join("workspace");
        let artifacts = fixture.path().join("artifacts");
        std::fs::create_dir(&workspace).unwrap();
        let marker = workspace.join("job.txt");
        std::fs::write(&marker, "before\n").unwrap();
        let policy = kcoder_config::TurnFileChangesSettings::default();
        let before = capture_worktree_tree_with_backend(
            &workspace,
            &artifacts,
            "background",
            CaptureStage::Before,
            GitSnapshotBackend::Isolated,
            &policy,
            use_pack,
        )
        .await
        .unwrap();
        let repository = private_snapshot_repository(&artifacts, "background");
        let attempts = std::cell::Cell::new(0);
        let after = capture_after_with_retry(|| async {
            attempts.set(attempts.get() + 1);
            if attempts.get() == 1 {
                let view = worktree_capture::CaptureView::copy_inputs(
                    &workspace,
                    &repository,
                    &policy,
                    before.private_repository_owner.clone(),
                    use_pack,
                    None,
                    SnapshotTiming::new("before"),
                )
                .await?;
                std::fs::write(&marker, "background job recorded its result\n")?;
                if use_pack {
                    std::fs::write(workspace.join("new.txt"), "background job output\n")?;
                }
                let error = view.verify(&workspace, &repository).await.unwrap_err();
                assert!(error.is::<SnapshotInputsChanged>(), "{error:?}");
                return Err(error);
            }
            capture_worktree_tree_with_backend(
                &workspace,
                &artifacts,
                "background",
                CaptureStage::After(
                    before.private_repository_owner.clone(),
                    &before.workspace_identity,
                ),
                before.backend,
                &policy,
                use_pack,
            )
            .await
        })
        .await
        .unwrap();
        assert_eq!(attempts.get(), 2);
        assert_ne!(before.tree, after.tree);
        for (tree, expected) in [
            (&before.tree, "before"),
            (&after.tree, "background job recorded its result"),
        ] {
            let result = run_git_command_with_private_repository(
                &workspace,
                &["show", &format!("{tree}:job.txt")],
                &repository,
                None,
                None,
                None,
                4096,
                Duration::from_secs(10),
            )
            .await
            .unwrap();
            assert!(result.success, "{}", result.stderr);
            assert_eq!(result.stdout.as_str().unwrap().trim(), expected);
        }
        drop((before, after));
        assert!(!repository.exists());
    }
}

#[tokio::test]
async fn turn_end_snapshot_retry_is_bounded_and_preserves_other_errors() {
    let mut attempts = 0;
    let result = capture_after_with_retry(|| {
        attempts += 1;
        std::future::ready(Err::<(), _>(SnapshotInputsChanged("still writing").into()))
    })
    .await;
    assert!(result.unwrap_err().is::<SnapshotInputsChanged>());
    assert_eq!(attempts, 2);

    let mut attempts = 0;
    let result = capture_after_with_retry(|| {
        attempts += 1;
        std::future::ready(Err::<(), _>(anyhow::anyhow!(
            "snapshot workspace identity changed"
        )))
    })
    .await;
    assert_eq!(
        result.unwrap_err().to_string(),
        "snapshot workspace identity changed"
    );
    assert_eq!(attempts, 1);
}

#[tokio::test]
async fn packed_snapshot_matches_the_private_index_tree() {
    let fixture = tempfile::tempdir().unwrap();
    let workspace = fixture.path().join("workspace");
    let artifacts = fixture.path().join("artifacts");
    std::fs::create_dir_all(workspace.join("nested")).unwrap();
    std::fs::create_dir_all(workspace.join("tracked")).unwrap();
    for (path, bytes) in [
        (".gitignore", &b"ignored.txt\ntracked/\n"[..]),
        (".gitattributes", &b"*.txt text eol=lf\n"[..]),
        ("ignored.txt", &b"ignored bytes"[..]),
        ("tracked/kept.txt", &b"tracked ignored bytes"[..]),
        ("tracked/missing.txt", &b"recorded in the source index"[..]),
        (
            "nested/中文 and 'apostrophe'.txt",
            &b"first\r\nsecond\r\n"[..],
        ),
        ("nested/empty.txt", &b""[..]),
        (
            "nested/data.bin",
            &b"\0\xff\x01\nreset refs/heads/fixture\nend\ndone\n"[..],
        ),
        ("excluded.tmp", &b"policy-excluded bytes"[..]),
    ] {
        std::fs::write(workspace.join(path), bytes).unwrap();
    }
    std::fs::write(workspace.join("oversized.txt"), [0x5a; 129]).unwrap();
    let mut expected = vec![
        ".gitattributes",
        ".gitignore",
        "nested/data.bin",
        "nested/empty.txt",
        "nested/中文 and 'apostrophe'.txt",
        "tracked/kept.txt",
    ];
    let mut exclusions = vec!["excluded.tmp", "oversized.txt"];
    #[cfg(unix)]
    {
        use std::os::unix::fs::{PermissionsExt, symlink};

        let executable_name = "nested/quoted\"tab\tline\nbreak\\name.sh";
        let executable = workspace.join(executable_name);
        std::fs::write(&executable, b"#!/bin/sh\n").unwrap();
        std::fs::set_permissions(executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        expected.push(executable_name);
        let outside = fixture.path().join("outside.txt");
        std::fs::write(&outside, b"external bytes").unwrap();
        symlink(outside, workspace.join("alias.txt")).unwrap();
        exclusions.push("alias.txt");
    }
    expected.sort_unstable();
    exclusions.sort_unstable();

    for args in [
        &["-c", "init.templateDir=", "init"][..],
        &["add", "--force", "--", "tracked"][..],
    ] {
        let result = run_git_command(&workspace, args, 4096, Duration::from_secs(10))
            .await
            .unwrap();
        assert!(result.success, "{}", result.stderr);
    }
    std::fs::remove_file(workspace.join("tracked/missing.txt")).unwrap();
    let index_path = workspace.join(".git/index");
    let index = std::fs::read(&index_path).unwrap();
    let head_path = workspace.join(".git/HEAD");
    let head = std::fs::read(&head_path).unwrap();

    let policy = kcoder_config::TurnFileChangesSettings {
        max_file_bytes: 128,
        ignore_globs: vec!["excluded.tmp".into()],
        ..Default::default()
    };
    let mut trees = Vec::new();
    for (turn, use_pack) in [("private-index", false), ("packed", true)] {
        let snapshot = capture_worktree_tree_with_backend(
            &workspace,
            &artifacts,
            turn,
            CaptureStage::Before,
            GitSnapshotBackend::Isolated,
            &policy,
            use_pack,
        )
        .await
        .unwrap();
        let repository = private_snapshot_repository(&artifacts, turn);
        let listing = run_git_command_with_private_repository(
            &workspace,
            &["ls-tree", "-rz", "--name-only", &snapshot.tree],
            &repository,
            None,
            None,
            None,
            4096,
            Duration::from_secs(10),
        )
        .await
        .unwrap();
        assert!(listing.success, "{}", listing.stderr);
        let mut paths: Vec<_> = listing
            .stdout
            .as_str()
            .unwrap()
            .split_terminator('\0')
            .collect();
        paths.sort_unstable();
        assert_eq!(paths, expected);
        assert!(snapshot.has_exclusions);
        let mut excluded: Vec<_> = snapshot.excluded_paths.iter().map(String::as_str).collect();
        excluded.sort_unstable();
        assert_eq!(excluded, exclusions);

        let crlf = format!("{}:nested/中文 and 'apostrophe'.txt", snapshot.tree);
        let bytes = run_git_command_with_private_repository(
            &workspace,
            &["cat-file", "blob", &crlf],
            &repository,
            None,
            None,
            None,
            4096,
            Duration::from_secs(10),
        )
        .await
        .unwrap();
        assert!(bytes.success, "{}", bytes.stderr);
        assert_eq!(bytes.stdout.as_str(), Some("first\r\nsecond\r\n"));
        trees.push(snapshot.tree.clone());
        drop(snapshot);
        assert!(!repository.exists());
    }
    assert_eq!(trees[0], trees[1]);
    assert_eq!(std::fs::read(index_path).unwrap(), index);
    assert_eq!(std::fs::read(head_path).unwrap(), head);
    let source_refs = run_git_command(
        &workspace,
        &["for-each-ref", "refs"],
        4096,
        Duration::from_secs(10),
    )
    .await
    .unwrap();
    assert!(source_refs.success, "{}", source_refs.stderr);
    assert_eq!(source_refs.stdout.as_str(), Some(""));
    assert!(!workspace.join("tracked/missing.txt").exists());
}

#[tokio::test]
async fn packed_snapshot_matches_an_empty_tree_and_rejects_a_shared_budget_overrun() {
    let workspace = tempfile::tempdir().unwrap();
    let artifacts = tempfile::tempdir().unwrap();
    let policy = kcoder_config::TurnFileChangesSettings {
        max_total_bytes: 7,
        max_file_bytes: 0,
        ..Default::default()
    };
    let mut trees = Vec::new();
    for (turn, use_pack) in [("empty-index", false), ("empty-pack", true)] {
        let snapshot = capture_worktree_tree_with_backend(
            workspace.path(),
            artifacts.path(),
            turn,
            CaptureStage::Before,
            GitSnapshotBackend::Isolated,
            &policy,
            use_pack,
        )
        .await
        .unwrap();
        assert!(!snapshot.has_exclusions);
        trees.push(snapshot.tree.clone());
    }
    assert_eq!(trees[0], trees[1]);

    std::fs::write(workspace.path().join("first.bin"), b"1234").unwrap();
    std::fs::write(workspace.path().join("second.bin"), b"5678").unwrap();
    for (turn, use_pack) in [("limit-index", false), ("limit-pack", true)] {
        let error = capture_worktree_tree_with_backend(
            workspace.path(),
            artifacts.path(),
            turn,
            CaptureStage::Before,
            GitSnapshotBackend::Isolated,
            &policy,
            use_pack,
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("configured storage budget"));
        assert!(!private_snapshot_repository(artifacts.path(), turn).exists());
    }
    assert_eq!(
        std::fs::read(workspace.path().join("first.bin")).unwrap(),
        b"1234"
    );
    assert_eq!(
        std::fs::read(workspace.path().join("second.bin")).unwrap(),
        b"5678"
    );
}

#[tokio::test]
async fn packed_snapshot_rejects_a_hard_link_and_leaves_the_source_untouched() {
    let fixture = tempfile::tempdir().unwrap();
    let workspace = fixture.path().join("workspace");
    let artifacts = fixture.path().join("artifacts");
    let outside = fixture.path().join("outside.txt");
    std::fs::create_dir(&workspace).unwrap();
    std::fs::write(&outside, b"external fixture bytes").unwrap();
    std::fs::hard_link(&outside, workspace.join("alias.txt")).unwrap();
    let policy = kcoder_config::TurnFileChangesSettings::default();
    for (turn, use_pack) in [("link-index", false), ("link-pack", true)] {
        let error = capture_worktree_tree_with_backend(
            &workspace,
            &artifacts,
            turn,
            CaptureStage::Before,
            GitSnapshotBackend::Isolated,
            &policy,
            use_pack,
        )
        .await
        .unwrap_err();
        assert!(format!("{error:#}").contains("link"));
        assert!(!private_snapshot_repository(&artifacts, turn).exists());
    }
    assert_eq!(std::fs::read(outside).unwrap(), b"external fixture bytes");
    assert_eq!(
        std::fs::read(workspace.join("alias.txt")).unwrap(),
        b"external fixture bytes"
    );
}

#[tokio::test]
async fn packed_snapshot_removes_deleted_paths_and_retains_the_before_tree() {
    let workspace = tempfile::tempdir().unwrap();
    let artifacts = tempfile::tempdir().unwrap();
    let policy = kcoder_config::TurnFileChangesSettings::default();
    let original = workspace.path().join("removed.txt");
    std::fs::write(&original, b"original bytes\n").unwrap();
    let turn = "packed-before-after";
    let before = capture_worktree_tree_with_backend(
        workspace.path(),
        artifacts.path(),
        turn,
        CaptureStage::Before,
        GitSnapshotBackend::Isolated,
        &policy,
        true,
    )
    .await
    .unwrap();
    std::fs::remove_file(original).unwrap();
    let after = capture_worktree_tree_with_backend(
        workspace.path(),
        artifacts.path(),
        turn,
        CaptureStage::After(
            before.private_repository_owner.clone(),
            &before.workspace_identity,
        ),
        GitSnapshotBackend::Isolated,
        &policy,
        true,
    )
    .await
    .unwrap();
    assert_ne!(before.tree, after.tree);
    let repository = private_snapshot_repository(artifacts.path(), turn);
    for (tree, expected) in [(&before.tree, "removed.txt\0"), (&after.tree, "")] {
        let listing = run_git_command_with_private_repository(
            workspace.path(),
            &["ls-tree", "-rz", "--name-only", tree],
            &repository,
            None,
            None,
            None,
            4096,
            Duration::from_secs(10),
        )
        .await
        .unwrap();
        assert!(listing.success, "{}", listing.stderr);
        assert_eq!(listing.stdout.as_str(), Some(expected));
    }
    drop(before);
    assert!(repository.exists());
    drop(after);
    assert!(!repository.exists());
}

#[cfg(windows)]
#[tokio::test]
async fn packed_snapshot_falls_back_for_ntfs_parent_aliases_in_the_index() {
    async fn source_git(workspace: &Path, args: &[&str]) -> String {
        let result = run_git_command_with_private_repository(
            workspace,
            args,
            &workspace.join(".git"),
            Some(workspace),
            None,
            None,
            4096,
            Duration::from_secs(10),
        )
        .await
        .unwrap();
        assert!(result.success, "{}", result.stderr);
        result.stdout.as_str().unwrap().to_owned()
    }

    let fixture = tempfile::tempdir().unwrap();
    let workspace = fixture.path().join("workspace");
    let artifacts = fixture.path().join("artifacts");
    std::fs::create_dir_all(workspace.join("Foo")).unwrap();
    std::fs::write(workspace.join("Foo/a.txt"), b"alpha\n").unwrap();
    std::fs::write(workspace.join("Foo/b.txt"), b"beta\n").unwrap();
    let root = kcoder_config::PrivateDirectory::open_existing(&workspace).unwrap();
    let directory_id = |name| {
        root.open_child(std::ffi::OsStr::new(name), false)
            .unwrap()
            .directory_identity()
            .unwrap()
    };
    assert_eq!(directory_id("Foo"), directory_id("foo"));

    source_git(&workspace, &["init"]).await;
    source_git(&workspace, &["config", "core.ignoreCase", "false"]).await;
    source_git(
        &workspace,
        &["config", "core.excludesFile", crate::git::NULL_DEVICE_PATH],
    )
    .await;
    std::fs::create_dir_all(workspace.join(".git/info")).unwrap();
    std::fs::write(workspace.join(".git/info/exclude"), b"/Foo/\n/foo/\n").unwrap();
    let a = source_git(&workspace, &["hash-object", "-w", "--", "Foo/a.txt"]).await;
    let b = source_git(&workspace, &["hash-object", "-w", "--", "Foo/b.txt"]).await;
    let a = format!("100644,{},Foo/a.txt", a.trim());
    let b = format!("100644,{},foo/b.txt", b.trim());
    source_git(
        &workspace,
        &[
            "update-index",
            "--add",
            "--cacheinfo",
            &a,
            "--cacheinfo",
            &b,
        ],
    )
    .await;
    let inventory = source_git(
        &workspace,
        &[
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            ".",
        ],
    )
    .await;
    assert_eq!(inventory, "Foo/a.txt\0foo/b.txt\0");
    let index_path = workspace.join(".git/index");
    let index = std::fs::read(&index_path).unwrap();

    let policy = kcoder_config::TurnFileChangesSettings::default();
    let staged = capture_worktree_tree_with_backend(
        &workspace,
        &artifacts,
        "alias-staged",
        CaptureStage::Before,
        GitSnapshotBackend::Isolated,
        &policy,
        false,
    )
    .await
    .unwrap();
    let staged_repository = private_snapshot_repository(&artifacts, "alias-staged");
    let error = worktree_capture::CaptureView::copy_inputs(
        &workspace,
        &staged_repository,
        &policy,
        staged.private_repository_owner.clone(),
        true,
        None,
        SnapshotTiming::new("before"),
    )
    .await
    .err()
    .expect("the two index paths refer to the same directory");
    assert!(error.is::<packed_paths::PackedPathAlias>(), "{error:#}");

    let fallback = capture_worktree_tree_with_backend(
        &workspace,
        &artifacts,
        "alias-fallback",
        CaptureStage::Before,
        GitSnapshotBackend::Isolated,
        &policy,
        true,
    )
    .await
    .unwrap();
    assert_eq!(fallback.tree, staged.tree);
    assert!(!fallback.has_exclusions);
    let fallback_repository = private_snapshot_repository(&artifacts, "alias-fallback");
    let refs = run_git_command_with_private_repository(
        &workspace,
        &["for-each-ref", "refs"],
        &fallback_repository,
        None,
        None,
        None,
        4096,
        Duration::from_secs(10),
    )
    .await
    .unwrap();
    assert!(refs.success, "{}", refs.stderr);
    assert_eq!(refs.stdout.as_str(), Some(""));
    assert_eq!(std::fs::read(index_path).unwrap(), index);
}

#[tokio::test]
#[ignore = "manual I/O benchmark; run with and without KCODER_TEST_SERIAL_TURN_SNAPSHOT"]
async fn snapshot_worktree_io_benchmark() {
    let fixture = tempfile::tempdir().unwrap();
    let workspace = fixture.path().join("workspace");
    let artifacts = fixture.path().join("artifacts");
    let files = std::env::var("KCODER_TEST_SNAPSHOT_FILES")
        .ok()
        .map(|count| count.parse::<usize>().unwrap())
        .unwrap_or(3_001);
    assert!((1..=3_001).contains(&files));
    for index in 0..files {
        let directory = workspace.join(format!("group-{}", index / 125));
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(
            directory.join(format!("file-{index}.txt")),
            format!("file-{index}\n").repeat(128),
        )
        .unwrap();
    }
    let start = std::time::Instant::now();
    let snapshot = capture_worktree_tree(&workspace, &artifacts, "timing", "before")
        .await
        .unwrap()
        .unwrap();
    let elapsed = start.elapsed();
    assert!(!snapshot.has_exclusions);
    assert!(!snapshot.tree.is_empty());
    let repository = private_snapshot_repository(&artifacts, "timing");
    drop(snapshot);
    assert!(!repository.exists());
    println!("snapshot_worktree_ms={:.3}", elapsed.as_secs_f64() * 1000.0);
}

#[tokio::test]
async fn snapshot_input_view_rejects_edits_and_inventory_changes_before_publication() {
    let workspace = tempfile::tempdir().unwrap();
    let artifacts = tempfile::tempdir().unwrap();
    std::fs::write(workspace.path().join("result.txt"), "before\n").unwrap();
    let before = capture_worktree_tree(workspace.path(), artifacts.path(), "view", "before")
        .await
        .unwrap()
        .unwrap();
    let repository = private_snapshot_repository(artifacts.path(), "view");
    let policy = kcoder_config::TurnFileChangesSettings::default();
    let view = worktree_capture::CaptureView::copy_inputs(
        workspace.path(),
        &repository,
        &policy,
        before.private_repository_owner.clone(),
        false,
        None,
        SnapshotTiming::new("before"),
    )
    .await
    .unwrap();
    let view_path = view.path.clone();
    std::fs::write(workspace.path().join("result.txt"), "after!\n").unwrap();
    assert!(
        view.verify(workspace.path(), &repository).await.is_err(),
        "changed bytes retained a valid capture"
    );
    drop(view);
    assert!(!view_path.exists());
    let view = worktree_capture::CaptureView::copy_inputs(
        workspace.path(),
        &repository,
        &policy,
        before.private_repository_owner.clone(),
        false,
        None,
        SnapshotTiming::new("before"),
    )
    .await
    .unwrap();
    std::fs::write(workspace.path().join("new.txt"), "new\n").unwrap();
    assert!(
        view.verify(workspace.path(), &repository).await.is_err(),
        "changed inventory retained a valid capture"
    );
    drop(view);
    drop(before);
    assert!(!repository.exists());
}

#[tokio::test]
async fn snapshot_input_view_rejects_replaced_workspace_with_identical_inputs() {
    let fixture = tempfile::tempdir().unwrap();
    let workspace = fixture.path().join("workspace");
    let artifacts = fixture.path().join("artifacts");
    std::fs::create_dir_all(workspace.join("nested")).unwrap();
    let relative = "nested/result.txt";
    std::fs::write(workspace.join(relative), "original\n").unwrap();
    let before = capture_worktree_tree(&workspace, &artifacts, "replace-path", "before")
        .await
        .unwrap()
        .unwrap();
    let repository = private_snapshot_repository(&artifacts, "replace-path");
    let view = worktree_capture::CaptureView::copy_inputs(
        &workspace,
        &repository,
        &kcoder_config::TurnFileChangesSettings::default(),
        before.private_repository_owner.clone(),
        false,
        None,
        SnapshotTiming::new("before"),
    )
    .await
    .unwrap();
    let displaced = fixture.path().join("displaced");
    std::fs::rename(&workspace, &displaced).unwrap();
    std::fs::create_dir_all(workspace.join("nested")).unwrap();
    std::fs::copy(displaced.join(relative), workspace.join(relative)).unwrap();
    let error = view.verify(&workspace, &repository).await.unwrap_err();
    assert!(error.to_string().contains("workspace identity changed"));
    let error = capture_worktree_tree_with_backend(
        &workspace,
        &artifacts,
        "replace-path",
        CaptureStage::After(
            before.private_repository_owner.clone(),
            &before.workspace_identity,
        ),
        before.backend,
        &Default::default(),
        false,
    )
    .await
    .unwrap_err();
    assert_eq!(error.to_string(), "snapshot workspace identity changed");
    assert!(!error.is::<SnapshotInputsChanged>());
    drop(view);
    drop(before);
}

#[tokio::test]
#[cfg(unix)]
async fn snapshot_policy_never_follows_links_and_reports_partial_coverage() {
    use std::os::unix::fs::symlink;
    let workspace = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let artifacts = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret.txt"), "outside bytes\n").unwrap();
    symlink(
        outside.path().join("secret.txt"),
        workspace.path().join("alias.txt"),
    )
    .unwrap();
    std::fs::write(workspace.path().join("visible.txt"), "inside\n").unwrap();
    let snapshot = capture_worktree_tree(workspace.path(), artifacts.path(), "links", "before")
        .await
        .unwrap()
        .unwrap();
    assert!(snapshot.has_exclusions);
    let tree = run_git_command_with_private_repository(
        workspace.path(),
        &["ls-tree", "-r", "--name-only", &snapshot.tree],
        &private_snapshot_repository(artifacts.path(), "links"),
        None,
        None,
        None,
        4096,
        Duration::from_secs(10),
    )
    .await
    .unwrap();
    assert!(tree.success, "{}", tree.stderr);
    assert_eq!(tree.stdout.as_str().unwrap().trim(), "visible.txt");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn snapshot_parallel_capture_preserves_nested_files_and_shares_the_total_budget() {
    let workspace = tempfile::tempdir().unwrap();
    let artifacts = tempfile::tempdir().unwrap();
    let files: Vec<_> = (0..48)
        .map(|index| {
            (
                format!("group-{}/nested/file-{index:02}.txt", index % 6),
                format!("capture-{index:02}-{}", "x".repeat(17 + index)),
            )
        })
        .collect();
    for (relative, contents) in &files {
        let path = workspace.path().join(relative);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, contents).unwrap();
    }
    let total_bytes = files.iter().map(|(_, text)| text.len() as u64).sum();
    let policy = kcoder_config::TurnFileChangesSettings {
        max_total_bytes: total_bytes,
        max_file_bytes: 0,
        ..Default::default()
    };
    let before = capture_worktree_tree_with_policy(
        workspace.path(),
        artifacts.path(),
        "parallel",
        "before",
        &policy,
    )
    .await
    .unwrap()
    .unwrap();
    assert!(!before.has_exclusions);
    let repository = private_snapshot_repository(artifacts.path(), "parallel");
    let requests: String = files
        .iter()
        .map(|(path, _)| format!("{}:{path}\n", before.tree))
        .collect();
    let blobs = run_git_command_with_private_repository(
        workspace.path(),
        &["cat-file", "--batch"],
        &repository,
        None,
        None,
        Some(&requests),
        64 * 1024,
        Duration::from_secs(10),
    )
    .await
    .unwrap();
    assert!(blobs.success, "{}", blobs.stderr);
    let mut lines = blobs.stdout.as_str().unwrap().lines();
    for (relative, contents) in &files {
        let header = lines.next().unwrap();
        assert!(
            header.ends_with(&format!(" blob {}", contents.len())),
            "{relative}: {header}"
        );
        assert_eq!(lines.next(), Some(contents.as_str()), "{relative}");
    }
    assert!(lines.next().is_none());

    let limited = kcoder_config::TurnFileChangesSettings {
        max_total_bytes: total_bytes - 1,
        ..policy
    };
    let error = capture_worktree_tree_with_policy(
        workspace.path(),
        artifacts.path(),
        "total",
        "before",
        &limited,
    )
    .await
    .unwrap_err();
    assert!(error.to_string().contains("configured storage budget"));
    assert!(!private_snapshot_repository(artifacts.path(), "total").exists());
    assert!(std::fs::read_dir(&repository).unwrap().all(|entry| {
        !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with("capture-view-")
    }));
    for (relative, contents) in &files {
        assert_eq!(
            std::fs::read_to_string(workspace.path().join(relative)).unwrap(),
            *contents
        );
    }
    assert!(!workspace.path().join(".git").exists());
    drop(before);
    assert!(!repository.exists());
}

#[tokio::test]
async fn snapshot_input_view_rejects_a_missing_tracked_file_with_unchanged_inventory() {
    let workspace = tempfile::tempdir().unwrap();
    let artifacts = tempfile::tempdir().unwrap();
    let relative = "nested/tracked.txt";
    std::fs::create_dir(workspace.path().join("nested")).unwrap();
    std::fs::write(workspace.path().join(relative), "tracked bytes\n").unwrap();
    for index in 0..16 {
        std::fs::write(
            workspace
                .path()
                .join(format!("nested/other-{index:02}.txt")),
            format!("other file {index}\n"),
        )
        .unwrap();
    }
    for args in [&["init"][..], &["add", "--", "nested"][..]] {
        let result = run_git_command(workspace.path(), args, 4096, Duration::from_secs(10))
            .await
            .unwrap();
        assert!(result.success, "{}", result.stderr);
    }
    let index = workspace.path().join(".git/index");
    let index_bytes = std::fs::read(&index).unwrap();
    let before = capture_worktree_tree(workspace.path(), artifacts.path(), "missing", "before")
        .await
        .unwrap()
        .unwrap();
    let repository = private_snapshot_repository(artifacts.path(), "missing");
    let view = worktree_capture::CaptureView::copy_inputs(
        workspace.path(),
        &repository,
        &kcoder_config::TurnFileChangesSettings::default(),
        before.private_repository_owner.clone(),
        false,
        None,
        SnapshotTiming::new("before"),
    )
    .await
    .unwrap();
    let view_path = view.path.clone();
    std::fs::remove_file(workspace.path().join(relative)).unwrap();
    let error = view
        .verify(workspace.path(), &repository)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("input changed during capture"));
    assert_eq!(
        std::fs::read_to_string(view_path.join(relative)).unwrap(),
        "tracked bytes\n"
    );
    drop(view);
    assert!(!view_path.exists());
    drop(before);
    assert!(!repository.exists());
    assert_eq!(std::fs::read(index).unwrap(), index_bytes);
    assert!(!workspace.path().join(relative).exists());
    assert_eq!(
        std::fs::read_to_string(workspace.path().join("nested/other-15.txt")).unwrap(),
        "other file 15\n"
    );
}

#[test]
fn turn_file_change_summary_parses_literal_quotes_tabs_and_binary_counts() {
    let files = parse_turn_file_change_items(
        "M\0report \"draft\".txt\0R100\0old\tname.txt\0new\tname.txt\0A\0image.bin\0",
        concat!(
            "2\t1\treport \"draft\".txt\0",
            "0\t0\t\0old\tname.txt\0new\tname.txt\0",
            "-\t-\timage.bin\0",
        ),
    )
    .unwrap();
    assert_eq!(files[0].path, "report \"draft\".txt");
    assert_eq!(files[1].old_path.as_deref(), Some("old\tname.txt"));
    assert_eq!(files[1].path, "new\tname.txt");
    assert!(files[2].binary);
    assert!(parse_turn_file_change_items("M\0path", "1\t0\tpath\0").is_err());
    assert!(parse_turn_file_change_items("M\0path\0", "1\t0\tother\0").is_err());
}
