//! Replacement races coordinated through the public checkpoint observer, plus
//! uncoordinated concurrent mutation. The observer runs real filesystem mutations at
//! precise points; it cannot skip any verification.
use super::support::*;
use kcoder_tools::group_chat::workspace_read::{
    ReadCheckpoint, ReadControl, WorkspaceFileSnapshot, WorkspaceReadCapability, WorkspaceReadError,
};
use std::fs;
use std::os::unix::fs::symlink;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// Read `path`, running `mutate` once at the first checkpoint matching `at`.
fn read_racing(
    capability: &WorkspaceReadCapability,
    path: &str,
    at: impl Fn(&ReadCheckpoint) -> bool,
    mutate: impl FnOnce(),
) -> Result<WorkspaceFileSnapshot, WorkspaceReadError> {
    let mut mutate = Some(mutate);
    let mut observer = |point: ReadCheckpoint| {
        if at(&point)
            && let Some(mutate) = mutate.take()
        {
            mutate();
        }
    };
    let result = capability.read_file(
        &rel(path),
        limits(),
        &mut ReadControl::new().with_observer(&mut observer),
    );
    assert!(mutate.is_none(), "checkpoint was not reached");
    result
}

fn leaf_opened(point: &ReadCheckpoint) -> bool {
    *point == ReadCheckpoint::LeafOpened
}

#[test]
fn ancestor_moved_outside_or_replaced_during_a_read_fails_closed() {
    let fixture = Fixture::new();
    let capability = fixture.open(&[]);
    // Moved outside the workspace after the ancestor handle was opened.
    let error = read_racing(
        &capability,
        "src/nested/deep.txt",
        |point| *point == ReadCheckpoint::AncestorOpened { depth: 1 },
        || fs::rename(fixture.path("src"), fixture.outside.join("src")).unwrap(),
    )
    .unwrap_err();
    assert_eq!(error, WorkspaceReadError::Changed);
    fs::rename(fixture.outside.join("src"), fixture.path("src")).unwrap();

    // Swapped for a different directory with outside bytes at the same name.
    let error = read_racing(&capability, "src/nested/deep.txt", leaf_opened, || {
        fs::rename(fixture.path("src"), fixture.base.join("held-src")).unwrap();
        fs::create_dir_all(fixture.path("src/nested")).unwrap();
        fs::write(fixture.path("src/nested/deep.txt"), &fixture.sentinel).unwrap();
    })
    .unwrap_err();
    assert_eq!(error, WorkspaceReadError::Changed);

    // ABA: the same ancestor object moves out and back; the bytes are its own.
    fs::remove_dir_all(fixture.path("src")).unwrap();
    fs::rename(fixture.base.join("held-src"), fixture.path("src")).unwrap();
    let mut moved = false;
    let mut observer = |point: ReadCheckpoint| match point {
        ReadCheckpoint::LeafOpened => {
            fs::rename(fixture.path("src"), fixture.outside.join("src")).unwrap();
            moved = true;
        }
        ReadCheckpoint::Reading { .. } if moved => {
            moved = false;
            fs::rename(fixture.outside.join("src"), fixture.path("src")).unwrap();
        }
        _ => {}
    };
    let snapshot = capability
        .read_file(
            &rel("src/nested/deep.txt"),
            limits(),
            &mut ReadControl::new().with_observer(&mut observer),
        )
        .unwrap();
    assert_eq!(snapshot.bytes(), DEEP);
}

#[test]
fn root_rename_replacement_and_link_swap_fail_before_publishing() {
    let fixture = Fixture::new();
    let capability = fixture.open(&[]);
    let moved = fixture.base.join("ws-moved");
    let error = read_racing(&capability, "README.md", leaf_opened, || {
        fs::rename(&fixture.root, &moved).unwrap();
    })
    .unwrap_err();
    assert_eq!(error, WorkspaceReadError::RootChanged);
    // Replaced by a new directory at the same pathname.
    fs::create_dir(&fixture.root).unwrap();
    fs::write(fixture.path("README.md"), &fixture.sentinel).unwrap();
    assert_eq!(
        read(&capability, "README.md").unwrap_err(),
        WorkspaceReadError::RootChanged
    );
    assert_eq!(
        scan(&capability, "").unwrap_err(),
        WorkspaceReadError::RootChanged
    );
    // Replaced by a link back to the original object: still not the bound pathname.
    fs::remove_dir_all(&fixture.root).unwrap();
    symlink(&moved, &fixture.root).unwrap();
    assert_eq!(
        read(&capability, "README.md").unwrap_err(),
        WorkspaceReadError::RootChanged
    );
    // Restoring the original object restores access (root ABA): same identity.
    fs::remove_file(&fixture.root).unwrap();
    fs::rename(&moved, &fixture.root).unwrap();
    assert_eq!(read(&capability, "README.md").unwrap().bytes(), README);
}

#[test]
fn leaf_replacements_during_a_read_are_never_published() {
    let fixture = Fixture::new();
    let capability = fixture.open(&[]);
    let path = fixture.path("src/lib.rs");
    let original = fs::read(&path).unwrap();
    // Atomic rename of different bytes over the name after the leaf was opened.
    let error = read_racing(&capability, "src/lib.rs", leaf_opened, || {
        fs::write(fixture.path("src/new"), &fixture.sentinel).unwrap();
        fs::rename(fixture.path("src/new"), &path).unwrap();
    })
    .unwrap_err();
    assert_eq!(error, WorkspaceReadError::Changed);
    // Swapped for a link to outside bytes.
    fs::write(&path, &original).unwrap();
    let error = read_racing(&capability, "src/lib.rs", leaf_opened, || {
        fs::remove_file(&path).unwrap();
        symlink(fixture.outside.join("sentinel.txt"), &path).unwrap();
    })
    .unwrap_err();
    assert_eq!(error, WorkspaceReadError::Changed);
    fs::remove_file(&path).unwrap();
    fs::write(&path, &original).unwrap();
    // A new hard link appears during the read.
    let error = read_racing(&capability, "src/lib.rs", leaf_opened, || {
        fs::hard_link(&path, fixture.base.join("late-hard-link")).unwrap();
    })
    .unwrap_err();
    assert_eq!(error, WorkspaceReadError::Changed);
}

#[test]
fn transient_outside_hard_link_invalidates_the_original_name() {
    let fixture = Fixture::new();
    let capability = fixture.open(&[]);
    let target = fixture.path("src/lib.rs");
    let parked = fixture.path("src/parked");
    let outside = fixture.outside.join("sentinel.txt");
    let before = capability.counters();
    let error = read_racing(&capability, "src/lib.rs", leaf_opened, || {
        fs::rename(&target, &parked).unwrap();
        fs::hard_link(&outside, &target).unwrap();
        fs::remove_file(&target).unwrap();
        fs::rename(&parked, &target).unwrap();
    })
    .unwrap_err();
    assert_eq!(error, WorkspaceReadError::Changed);
    assert_eq!(capability.counters().bytes_read, before.bytes_read);
    assert_eq!(
        read(&capability, "src/lib.rs").unwrap().bytes(),
        fs::read(&target).unwrap()
    );
}

const REWRITE_LEN: usize = 256 * 1024;

/// Overwrite the same inode with the same length of `b'b'` and restore its mtime.
fn rewrite_in_place(path: &std::path::Path, modified: std::time::SystemTime) {
    use std::io::Write;
    let mut file = fs::OpenOptions::new().write(true).open(path).unwrap();
    file.write_all(&vec![b'b'; REWRITE_LEN]).unwrap();
    file.set_times(fs::FileTimes::new().set_modified(modified))
        .unwrap();
}

#[test]
fn same_size_rewrite_after_bytes_were_observed_is_refused() {
    let fixture = Fixture::new();
    let path = fixture.path("big.bin");
    write(&path, &vec![b'a'; REWRITE_LEN]);
    let capability = fixture.open(&[]);
    let modified = fs::metadata(&path).unwrap().modified().unwrap();
    // Old bytes were already observed at both points, so the byte recheck through the
    // same descriptor must see a difference regardless of timestamps.
    for at in [
        ReadCheckpoint::Reading { bytes: 64 * 1024 },
        ReadCheckpoint::BeforeFinalVerification,
    ] {
        let error = read_racing(
            &capability,
            "big.bin",
            |point| *point == at,
            || rewrite_in_place(&path, modified),
        )
        .unwrap_err();
        assert_eq!(error, WorkspaceReadError::Changed, "{at:?}");
        write(&path, &vec![b'a'; REWRITE_LEN]);
    }
    // Growth past the observed length is also detected.
    let error = read_racing(&capability, "big.bin", leaf_opened, || {
        use std::io::Write;
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"grown").unwrap();
    })
    .unwrap_err();
    assert_eq!(error, WorkspaceReadError::Changed);
}

/// Opening a descriptor does not freeze contents. A same-inode, same-length rewrite that
/// completes before the first byte is read leaves nothing old to compare against, and
/// stamps can stay equal within one clock tick. Exactly two outcomes are permitted:
/// `Changed` when metadata exposes the write, or a snapshot of the complete new bytes
/// with their correct digest when both byte passes agree. Old, mixed or truncated bytes
/// never pass.
#[test]
fn same_size_rewrite_before_the_first_byte_yields_changed_or_the_complete_new_bytes() {
    use sha2::{Digest, Sha256};
    let fixture = Fixture::new();
    let path = fixture.path("big.bin");
    let old = vec![b'a'; REWRITE_LEN];
    let new = vec![b'b'; REWRITE_LEN];
    write(&path, &old);
    let capability = fixture.open(&[]);
    let inode = std::os::unix::fs::MetadataExt::ino(&fs::metadata(&path).unwrap());
    // Positive control: an unchanged file returns its exact bytes and digest.
    let control = read(&capability, "big.bin").unwrap();
    assert_eq!(control.bytes(), old.as_slice());
    assert_eq!(control.sha256(), format!("{:x}", Sha256::digest(&old)));
    let modified = fs::metadata(&path).unwrap().modified().unwrap();
    let (mut changed, mut new_snapshots) = (0, 0);
    for _ in 0..8 {
        let result = read_racing(&capability, "big.bin", leaf_opened, || {
            rewrite_in_place(&path, modified)
        });
        match result {
            Err(WorkspaceReadError::Changed) => changed += 1,
            Ok(snapshot) => {
                assert_eq!(snapshot.bytes().len(), REWRITE_LEN);
                assert!(
                    snapshot.bytes() == new.as_slice(),
                    "only the complete new bytes may be published"
                );
                assert_eq!(snapshot.sha256(), format!("{:x}", Sha256::digest(&new)));
                assert_eq!(snapshot.identity().inode, inode);
                new_snapshots += 1;
            }
            Err(other) => panic!("unexpected outcome {other:?}"),
        }
        write(&path, &old);
    }
    eprintln!("rewrite before first byte: {changed} Changed, {new_snapshots} new-byte snapshots");
}

#[test]
fn deny_targets_appearing_during_a_scan_fail_the_whole_scan() {
    let fixture = Fixture::new();
    let capability = fixture.open(&["late"]);
    let mut done = false;
    let mut observer = |point: ReadCheckpoint| {
        if matches!(point, ReadCheckpoint::DirectoryListed { .. }) && !done {
            done = true;
            // The already-listed `src` subtree becomes the denied target.
            fs::rename(fixture.path("src"), fixture.path("late")).unwrap();
            fs::create_dir(fixture.path("src")).unwrap();
        }
    };
    let error = capability
        .scan(
            &rel(""),
            scan_limits(),
            &mut ReadControl::new().with_observer(&mut observer),
        )
        .unwrap_err();
    assert!(
        matches!(
            error,
            WorkspaceReadError::Changed | WorkspaceReadError::Denied
        ),
        "{error:?}"
    );
}

#[test]
fn concurrent_swaps_never_return_outside_bytes_or_names() {
    let fixture = Arc::new(Fixture::new());
    fs::create_dir(fixture.path("swap")).unwrap();
    fs::write(fixture.path("swap/f.txt"), b"INSIDE").unwrap();
    fs::create_dir(fixture.outside.join("swap-out")).unwrap();
    fs::write(fixture.outside.join("swap-out/f.txt"), &fixture.sentinel).unwrap();
    fs::write(
        fixture.outside.join("swap-out/outside-only.txt"),
        &fixture.sentinel,
    )
    .unwrap();
    let capability = fixture.open(&[]);
    let stop = Arc::new(AtomicBool::new(false));
    let mutator = {
        let fixture = fixture.clone();
        let stop = stop.clone();
        std::thread::spawn(move || {
            // Outside content is never moved into the workspace (that would be a
            // legitimate exposure); only adversarial redirections are attempted.
            let held = fixture.base.join("swap-held");
            let sentinel = fixture.outside.join("swap-out/f.txt");
            let mut swaps = 0u64;
            while !stop.load(Ordering::Relaxed) {
                // The inside directory leaves the workspace and a link to outside appears.
                fs::rename(fixture.path("swap"), &held).unwrap();
                symlink(fixture.outside.join("swap-out"), fixture.path("swap")).unwrap();
                fs::remove_file(fixture.path("swap")).unwrap();
                fs::rename(&held, fixture.path("swap")).unwrap();
                // The leaf becomes a link, then a hard link, to outside bytes.
                fs::rename(fixture.path("swap/f.txt"), fixture.path("swap/f.held")).unwrap();
                symlink(&sentinel, fixture.path("swap/f.txt")).unwrap();
                fs::remove_file(fixture.path("swap/f.txt")).unwrap();
                fs::hard_link(&sentinel, fixture.path("swap/f.txt")).unwrap();
                fs::remove_file(fixture.path("swap/f.txt")).unwrap();
                fs::rename(fixture.path("swap/f.held"), fixture.path("swap/f.txt")).unwrap();
                swaps += 1;
            }
            swaps
        })
    };
    let deadline = Instant::now() + Duration::from_secs(3);
    let (mut inside, mut errors) = (0u64, 0u64);
    let mut unexpected_bytes = None;
    let mut outside_name = false;
    while Instant::now() < deadline {
        match read(&capability, "swap/f.txt") {
            Ok(snapshot) => {
                if snapshot.bytes() != b"INSIDE" {
                    unexpected_bytes = Some(snapshot.into_bytes());
                    break;
                }
                inside += 1;
            }
            Err(_) => errors += 1,
        }
        if let Ok(listed) = scan(&capability, "")
            && names(&listed)
                .iter()
                .any(|name| name.contains("outside-only"))
        {
            outside_name = true;
            break;
        }
    }
    stop.store(true, Ordering::Relaxed);
    let swaps = mutator.join().unwrap();
    if let Some(bytes) = unexpected_bytes {
        fixture.assert_no_sentinel(&bytes);
        assert!(
            bytes == b"INSIDE",
            "unexpected bytes returned during link swaps"
        );
    }
    assert!(
        !outside_name,
        "outside name returned during directory swaps"
    );
    eprintln!("concurrent swaps: {swaps} cycles, {inside} verified reads, {errors} refused");
    assert!(swaps > 0 && inside + errors > 0);
}
