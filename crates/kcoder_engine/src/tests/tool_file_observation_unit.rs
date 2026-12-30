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
