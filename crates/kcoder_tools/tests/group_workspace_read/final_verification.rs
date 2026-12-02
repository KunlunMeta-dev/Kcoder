//! Mutations at `BeforeFinalVerification`, the last observer notification. Every result
//! must be re-verified after it; the first three cases reproduce the coordinator's
//! independent probe (review 0001) through the public API.
use super::support::*;
use kcoder_tools::group_chat::workspace_read::{
    PathRejection, ReadCheckpoint, ReadControl, ScanCompletion, ScanLimits, ScanStop,
    WorkspaceReadCapability, WorkspaceReadError, WorkspaceRelativePath, WorkspaceScan,
};
use std::fs;
use std::os::unix::fs::symlink;
use std::path::PathBuf;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

fn at_final(point: ReadCheckpoint) -> bool {
    point == ReadCheckpoint::BeforeFinalVerification
}

fn scan_mutating(
    capability: &WorkspaceReadCapability,
    limits: ScanLimits,
    mutate: impl FnOnce(),
) -> Result<WorkspaceScan, WorkspaceReadError> {
    let mut mutate = Some(mutate);
    let mut observer = |point| {
        if at_final(point)
            && let Some(mutate) = mutate.take()
        {
            mutate();
        }
    };
    let result = capability.scan(
        &WorkspaceRelativePath::root(),
        limits,
        &mut ReadControl::new().with_observer(&mut observer),
    );
    assert!(mutate.is_none(), "final checkpoint not reached");
    result
}

/// `ws/nested/file = "original"` and nothing else.
fn nested_fixture() -> (Fixture, WorkspaceReadCapability) {
    let fixture = Fixture::new();
    for name in ["README.md", "private.txt"] {
        fs::remove_file(fixture.path(name)).unwrap();
    }
    for name in ["src", "secret"] {
        fs::remove_dir_all(fixture.path(name)).unwrap();
    }
    fs::create_dir(fixture.path("nested")).unwrap();
    write(&fixture.path("nested/file"), b"original");
    let capability = fixture.open(&[]);
    (fixture, capability)
}

fn coordinator_limits() -> ScanLimits {
    ScanLimits::new(100, 8).unwrap()
}

#[test]
fn scan_refuses_a_leaf_renamed_and_recreated_at_final_verification() {
    let (fixture, capability) = nested_fixture();
    let unchanged = capability
        .scan(
            &WorkspaceRelativePath::root(),
            coordinator_limits(),
            &mut ReadControl::new(),
        )
        .unwrap();
    assert_eq!(names(&unchanged), ["nested", "nested/file"]);
    assert_eq!(unchanged.completion(), ScanCompletion::Complete);
    let error = scan_mutating(&capability, coordinator_limits(), || {
        fs::rename(fixture.path("nested/file"), fixture.path("nested/old")).unwrap();
        write(&fixture.path("nested/file"), b"replacement-long");
    })
    .unwrap_err();
    assert_eq!(error, WorkspaceReadError::Changed);
}

#[test]
fn scan_refuses_a_directory_swapped_for_a_link_at_final_verification() {
    let (fixture, capability) = nested_fixture();
    let error = scan_mutating(&capability, coordinator_limits(), || {
        fs::rename(fixture.path("nested"), fixture.path("old-dir")).unwrap();
        symlink(fixture.path("old-dir"), fixture.path("nested")).unwrap();
    })
    .unwrap_err();
    assert!(matches!(error, WorkspaceReadError::Changed), "{error:?}");
}

#[test]
fn read_refuses_a_same_length_rewrite_at_final_verification() {
    let (fixture, capability) = nested_fixture();
    let path = fixture.path("nested/file");
    let mut observer = |point| {
        if at_final(point) {
            fs::write(&path, b"changed!").unwrap();
        }
    };
    let error = capability
        .read_file(
            &rel("nested/file"),
            limits(),
            &mut ReadControl::new().with_observer(&mut observer),
        )
        .unwrap_err();
    assert_eq!(error, WorkspaceReadError::Changed);
    // Same length with the modification time restored: only the bytes differ.
    write(&path, b"original");
    let modified = fs::metadata(&path).unwrap().modified().unwrap();
    let mut observer = |point| {
        if at_final(point) {
            use std::io::Write;
            let mut file = fs::OpenOptions::new().write(true).open(&path).unwrap();
            file.write_all(b"ORIGINAL").unwrap();
            file.set_times(fs::FileTimes::new().set_modified(modified))
                .unwrap();
        }
    };
    let error = capability
        .read_file(
            &rel("nested/file"),
            limits(),
            &mut ReadControl::new().with_observer(&mut observer),
        )
        .unwrap_err();
    assert_eq!(error, WorkspaceReadError::Changed);
    // The unchanged positive case still returns the observed bytes.
    write(&path, b"original");
    assert_eq!(
        read(&capability, "nested/file").unwrap().bytes(),
        b"original"
    );
}

#[test]
fn scan_refuses_names_added_or_removed_at_final_verification() {
    let (fixture, capability) = nested_fixture();
    let added = scan_mutating(&capability, coordinator_limits(), || {
        write(&fixture.path("nested/new"), b"n");
    });
    assert_eq!(added.unwrap_err(), WorkspaceReadError::Changed);
    fs::remove_file(fixture.path("nested/new")).unwrap();
    let root_added = scan_mutating(&capability, coordinator_limits(), || {
        fs::create_dir(fixture.path("late-dir")).unwrap();
    });
    assert_eq!(root_added.unwrap_err(), WorkspaceReadError::Changed);
    fs::remove_dir(fixture.path("late-dir")).unwrap();
    let removed = scan_mutating(&capability, coordinator_limits(), || {
        fs::remove_file(fixture.path("nested/file")).unwrap();
    });
    assert_eq!(removed.unwrap_err(), WorkspaceReadError::Changed);
}

#[test]
fn identity_lookup_refuses_a_leaf_replaced_at_final_verification() {
    let (fixture, capability) = nested_fixture();
    let mut observer = |point| {
        if at_final(point) {
            fs::rename(fixture.path("nested/file"), fixture.path("nested/old")).unwrap();
            write(&fixture.path("nested/file"), b"original");
        }
    };
    let error = capability
        .entry_identity(
            &rel("nested/file"),
            &mut ReadControl::new().with_observer(&mut observer),
        )
        .unwrap_err();
    assert_eq!(error, WorkspaceReadError::Changed);
}

#[test]
fn cancellation_or_deadline_during_final_verification_never_succeeds() {
    let (_fixture, capability) = nested_fixture();
    let cancel = CancellationToken::new();
    let mut observer = |point| {
        if at_final(point) {
            cancel.cancel();
        }
    };
    let error = capability
        .read_file(
            &rel("nested/file"),
            limits(),
            &mut ReadControl::new()
                .with_cancellation(&cancel)
                .with_observer(&mut observer),
        )
        .unwrap_err();
    assert_eq!(error, WorkspaceReadError::Cancelled);
    let mut observer = |point| {
        if at_final(point) {
            std::thread::sleep(Duration::from_millis(80));
        }
    };
    let error = capability
        .scan(
            &WorkspaceRelativePath::root(),
            coordinator_limits(),
            &mut ReadControl::new()
                .with_timeout(Duration::from_millis(50))
                .unwrap()
                .with_observer(&mut observer),
        )
        .unwrap_err();
    assert_eq!(error, WorkspaceReadError::TimedOut);
}

#[test]
fn scan_and_absolute_conversion_never_produce_over_limit_paths() {
    let fixture = Fixture::new();
    // 63 components below the root, then two more levels below that.
    let start: PathBuf = std::iter::repeat_n("d", 63).collect();
    fs::create_dir_all(fixture.root.join(&start).join("d/d")).unwrap();
    write(&fixture.root.join(&start).join("d/d/leaf"), b"x");
    let capability = fixture.open(&[]);
    let start = WorkspaceRelativePath::parse(&start).unwrap();
    let result = capability
        .scan(
            &start,
            ScanLimits::new(100, 8).unwrap(),
            &mut ReadControl::new(),
        )
        .unwrap();
    assert_eq!(
        result.completion(),
        ScanCompletion::Incomplete(ScanStop::PathLimit)
    );
    assert_eq!(
        result.entries().len(),
        1,
        "only the 64-component child is published"
    );
    assert!(
        result
            .entries()
            .iter()
            .all(|entry| entry.path.components().len() <= 64)
    );
    let too_long = WorkspaceReadError::InvalidPath(PathRejection::TooLong);
    let deep: PathBuf = std::iter::repeat_n("d", 65).collect();
    assert_eq!(
        capability
            .relative_from_absolute(&fixture.root.join(deep))
            .unwrap_err(),
        too_long
    );
    let wide: PathBuf = std::iter::repeat_n("x".repeat(200), 21).collect();
    assert_eq!(
        capability
            .relative_from_absolute(&fixture.root.join(wide))
            .unwrap_err(),
        too_long
    );
    let at_limit: PathBuf = std::iter::repeat_n("d", 64).collect();
    assert_eq!(
        capability
            .relative_from_absolute(&fixture.root.join(&at_limit))
            .unwrap(),
        WorkspaceRelativePath::parse(&at_limit).unwrap()
    );
}
