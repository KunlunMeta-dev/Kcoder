//! Limits, budgets, cancellation, concurrent clones and descriptor ownership.
use super::support::*;
use kcoder_tools::group_chat::workspace_read::{
    LimitRejection, MAX_WORKSPACE_OPERATION_DURATION, MAX_WORKSPACE_READ_BYTES,
    MAX_WORKSPACE_SCAN_DEPTH, MAX_WORKSPACE_SCAN_ENTRIES, ReadCheckpoint, ReadControl, ReadLimits,
    ScanCompletion, ScanLimits, ScanStop, WorkspaceReadError,
};
use std::fs;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

#[test]
fn out_of_range_limits_are_rejected() {
    let invalid = |reason| WorkspaceReadError::InvalidLimits(reason);
    assert_eq!(
        ReadLimits::new(0).unwrap_err(),
        invalid(LimitRejection::ReadBytes)
    );
    assert_eq!(
        ReadLimits::new(MAX_WORKSPACE_READ_BYTES + 1).unwrap_err(),
        invalid(LimitRejection::ReadBytes)
    );
    assert!(ReadLimits::new(MAX_WORKSPACE_READ_BYTES).is_ok());
    assert_eq!(
        ScanLimits::new(0, 1).unwrap_err(),
        invalid(LimitRejection::ScanEntries)
    );
    assert_eq!(
        ScanLimits::new(MAX_WORKSPACE_SCAN_ENTRIES + 1, 1).unwrap_err(),
        invalid(LimitRejection::ScanEntries)
    );
    assert_eq!(
        ScanLimits::new(1, 0).unwrap_err(),
        invalid(LimitRejection::ScanDepth)
    );
    assert_eq!(
        ScanLimits::new(1, MAX_WORKSPACE_SCAN_DEPTH + 1).unwrap_err(),
        invalid(LimitRejection::ScanDepth)
    );
    assert!(ReadControl::new().with_timeout(Duration::ZERO).is_err());
    assert!(
        ReadControl::new()
            .with_timeout(MAX_WORKSPACE_OPERATION_DURATION + Duration::from_secs(1))
            .is_err()
    );
}

#[test]
fn byte_limit_is_exact_and_never_truncates() {
    let fixture = Fixture::new();
    write(&fixture.path("sized"), &[7; 1000]);
    let capability = fixture.open(&[]);
    let exact = capability
        .read_file(
            &rel("sized"),
            ReadLimits::new(1000).unwrap(),
            &mut ReadControl::new(),
        )
        .unwrap();
    assert_eq!(exact.bytes().len(), 1000);
    assert_eq!(
        capability
            .read_file(
                &rel("sized"),
                ReadLimits::new(999).unwrap(),
                &mut ReadControl::new()
            )
            .unwrap_err(),
        WorkspaceReadError::TooLarge
    );
}

#[test]
fn scan_budgets_label_incomplete_results_and_never_claim_completeness() {
    let fixture = Fixture::new();
    fs::create_dir(fixture.path("flat")).unwrap();
    for index in 0..10 {
        write(&fixture.path(&format!("flat/{index}")), b"x");
    }
    fs::create_dir_all(fixture.path("tree/a/b")).unwrap();
    write(&fixture.path("tree/a/b/leaf"), b"x");
    let capability = fixture.open(&[]);
    let budget = |entries, depth, path: &str| {
        capability
            .scan(
                &rel(path),
                ScanLimits::new(entries, depth).unwrap(),
                &mut ReadControl::new(),
            )
            .unwrap()
    };
    let partial = budget(5, 4, "flat");
    assert_eq!(
        partial.completion(),
        ScanCompletion::Incomplete(ScanStop::EntryBudget)
    );
    assert_eq!(partial.entries().len(), 5);
    assert!(budget(10, 4, "flat").is_complete());
    let shallow = budget(100, 1, "tree");
    assert_eq!(
        shallow.completion(),
        ScanCompletion::Incomplete(ScanStop::DepthLimit)
    );
    assert_eq!(names(&shallow), ["tree/a"]);
    let deep = budget(100, 3, "tree");
    assert!(deep.is_complete());
    assert_eq!(names(&deep), ["tree/a", "tree/a/b", "tree/a/b/leaf"]);
}

#[test]
fn cancellation_and_timeouts_return_errors_without_partial_results() {
    let fixture = Fixture::new();
    write(&fixture.path("big"), &vec![1; 512 * 1024]);
    let capability = fixture.open(&[]);
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    assert_eq!(
        capability
            .read_file(
                &rel("big"),
                limits(),
                &mut ReadControl::new().with_cancellation(&cancelled)
            )
            .unwrap_err(),
        WorkspaceReadError::Cancelled
    );
    let cancel = CancellationToken::new();
    let mut observer = |point| {
        if matches!(point, ReadCheckpoint::Reading { .. }) {
            cancel.cancel();
        }
    };
    assert_eq!(
        capability
            .read_file(
                &rel("big"),
                limits(),
                &mut ReadControl::new()
                    .with_cancellation(&cancel)
                    .with_observer(&mut observer)
            )
            .unwrap_err(),
        WorkspaceReadError::Cancelled
    );
    let cancel = CancellationToken::new();
    let mut observer = |point| {
        if matches!(point, ReadCheckpoint::DirectoryListed { .. }) {
            cancel.cancel();
        }
    };
    assert_eq!(
        capability
            .scan(
                &rel(""),
                scan_limits(),
                &mut ReadControl::new()
                    .with_cancellation(&cancel)
                    .with_observer(&mut observer)
            )
            .unwrap_err(),
        WorkspaceReadError::Cancelled
    );
    let mut slow = |_| std::thread::sleep(Duration::from_millis(20));
    assert_eq!(
        capability
            .read_file(
                &rel("big"),
                limits(),
                &mut ReadControl::new()
                    .with_timeout(Duration::from_millis(30))
                    .unwrap()
                    .with_observer(&mut slow)
            )
            .unwrap_err(),
        WorkspaceReadError::TimedOut
    );
}

#[test]
fn concurrent_clones_read_and_list_consistently() {
    let fixture = Fixture::new();
    let capability = fixture.open(&["secret"]);
    let expected = names(&scan(&capability, "").unwrap());
    std::thread::scope(|scope| {
        for _ in 0..8 {
            let clone = capability.clone();
            let expected = &expected;
            scope.spawn(move || {
                for _ in 0..50 {
                    assert_eq!(read(&clone, "src/nested/deep.txt").unwrap().bytes(), DEEP);
                    assert_eq!(&names(&scan(&clone, "").unwrap()), expected);
                }
            });
        }
    });
}

#[test]
fn operations_release_their_descriptors_and_dropping_releases_the_root() {
    let fixture = Fixture::new();
    std::os::unix::fs::symlink(&fixture.outside, fixture.path("link")).unwrap();
    assert_eq!(open_descriptors_under(&fixture.base), 0);
    let capability = fixture.open(&["secret"]);
    let held = open_descriptors_under(&fixture.base);
    assert_eq!(held, 1, "only the root handle is retained");
    let cancel = CancellationToken::new();
    cancel.cancel();
    for _ in 0..50 {
        let _ = read(&capability, "src/nested/deep.txt");
        let _ = read(&capability, "secret/key.txt");
        let _ = read(&capability, "link/sentinel.txt");
        let _ = read(&capability, "missing");
        let _ = scan(&capability, "");
        let _ = capability.read_file(
            &rel("README.md"),
            limits(),
            &mut ReadControl::new().with_cancellation(&cancel),
        );
    }
    assert_eq!(open_descriptors_under(&fixture.base), held);
    let clone = capability.clone();
    drop(capability);
    assert_eq!(
        open_descriptors_under(&fixture.base),
        held,
        "a clone keeps the shared root"
    );
    drop(clone);
    assert_eq!(open_descriptors_under(&fixture.base), 0);
}
