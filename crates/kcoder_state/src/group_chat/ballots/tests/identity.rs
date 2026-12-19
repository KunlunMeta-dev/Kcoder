//! The reader and the private store must hold the same public log. Every room here has the
//! same room id and the same rows, so nothing but the held identities can tell them apart.
use super::*;
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

/// Two valid logs of one logical room. `a` has a store and a pending call; `b` has its own
/// store holding one unrelated orphan, and the same pending call.
fn twin_rooms() -> (Room, GroupBallotCoordinator, Room) {
    let mut a = Room::voting();
    let store = a.store();
    a.start("c1", "m1");
    let mut b = Room::voting();
    let mut other = b.store();
    b.start("c1", "m1");
    let _ = seal_ready(&mut other, "c1", &[vote("unrelated", "c1", &["b", "a"])]);
    (a, store, b)
}

/// Every name and byte below a directory; a missing directory is empty.
fn files(directory: &Path) -> BTreeMap<String, Vec<u8>> {
    let Ok(entries) = fs::read_dir(directory) else {
        return BTreeMap::new();
    };
    entries
        .map(|entry| {
            let entry = entry.unwrap();
            (
                entry.file_name().into_string().unwrap(),
                fs::read(entry.path()).unwrap(),
            )
        })
        .collect()
}

fn mismatched<T>(result: Result<T, GroupBallotError>) -> bool {
    matches!(result, Err(GroupBallotError::SourceMismatch))
}

/// Exchanges the two sessions' whole `group` stores. Doing it twice restores both.
#[cfg(unix)]
fn swap_groups(a: &Path, b: &Path) {
    let held = a.join("held-aside");
    fs::rename(a.join("group"), &held).unwrap();
    fs::rename(b.join("group"), a.join("group")).unwrap();
    fs::rename(&held, b.join("group")).unwrap();
}

/// The namespace is B only while the reader opens. By the time the two sides are compared it
/// is A again, so every live check of the private side passes.
#[cfg(unix)]
fn arm_aba(a: &Room, b: &Room) {
    for point in [
        BallotFaultPoint::BeforeReaderOpen,
        BallotFaultPoint::AfterReaderOpen,
    ] {
        let (a, b) = (a.path.clone(), b.path.clone());
        fault::arm(
            point,
            FaultAction::Run(Box::new(move || swap_groups(&a, &b))),
        );
    }
}

#[test]
fn a_reader_of_the_same_log_passes_the_comparison() {
    let (a, mut store, _b) = twin_rooms();
    let ballot = vote("r1", "c1", &["a", "b"]);
    store.replace_reader(GroupProjectionReader::open(&a.path, room_id()).unwrap());
    let _ = seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::Orphan
    );
}

#[test]
fn a_reader_of_another_log_with_the_same_room_id_is_refused_before_any_write() {
    let (a, mut store, b) = twin_rooms();
    let ballot = vote("r1", "c1", &["a", "b"]);
    let before = (files(&a.records()), files(&b.records()));
    let counters = store.io_counters();
    store.replace_reader(GroupProjectionReader::open(&b.path, room_id()).unwrap());
    let opened = store.source_io_counters();

    let sealed = store.seal_call_ballots(&call("c1"), std::slice::from_ref(&ballot));
    assert!(mismatched(sealed));
    assert!(mismatched(store.reconcile_record(&ballot)));
    assert!(mismatched(store.prepare_accepted_ballots(1)));

    assert_eq!(store.io_counters().record_writes, counters.record_writes);
    assert_eq!(store.io_counters().record_reads, counters.record_reads);
    assert_eq!((files(&a.records()), files(&b.records())), before);
    assert_eq!(
        store.source_io_counters(),
        opened,
        "the other log was not even polled"
    );
}

#[test]
fn a_mismatch_does_not_poison_the_store_for_a_correct_handle() {
    let (a, mut store, b) = twin_rooms();
    store.replace_reader(GroupProjectionReader::open(&b.path, room_id()).unwrap());
    assert!(mismatched(store.prepare_accepted_ballots(1)));
    drop(store);
    assert!(prepared(&mut a.reopen()).is_empty());
}

#[test]
#[cfg(unix)]
fn opening_across_an_aba_replacement_is_refused_though_every_live_check_passes() {
    let (a, store, b) = twin_rooms();
    drop(store);
    let before = (files(&a.records()), files(&b.records()));

    arm_aba(&a, &b);
    assert!(mismatched(GroupBallotCoordinator::open_existing(
        &a.path,
        room_id()
    )));

    assert_eq!((files(&a.records()), files(&b.records())), before);
    assert!(prepared(&mut a.reopen()).is_empty(), "A is back and intact");
}

#[test]
#[cfg(unix)]
fn creating_across_an_aba_replacement_publishes_nothing_in_either_room() {
    let a = Room::voting();
    let b = Room::voting();
    arm_aba(&a, &b);
    assert!(mismatched(GroupBallotCoordinator::create(
        &a.path,
        room_id()
    )));
    assert!(!a.ballots().exists());
    assert!(!b.ballots().exists());
    drop(a.store());
}

#[cfg(windows)]
#[test]
fn windows_blocks_group_replacement_while_opening_and_creating_bound_readers() {
    for create in [false, true] {
        for point in [
            BallotFaultPoint::BeforeReaderOpen,
            BallotFaultPoint::AfterReaderOpen,
        ] {
            let a = Room::voting();
            if !create {
                drop(a.store());
            }
            let before = files(&a.records());
            let group = a.path.join("group");
            let aside = a.path.join("held-aside");
            let blocked = std::rc::Rc::new(std::cell::Cell::new(false));
            let observed = std::rc::Rc::clone(&blocked);
            fault::arm(
                point,
                FaultAction::Run(Box::new(move || {
                    let error = fs::rename(&group, &aside)
                        .expect_err("the held Windows source must not move");
                    assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
                    assert!(group.is_dir());
                    assert!(!aside.exists());
                    observed.set(true);
                })),
            );
            let mut store = if create {
                GroupBallotCoordinator::create(&a.path, room_id()).unwrap()
            } else {
                GroupBallotCoordinator::open_existing(&a.path, room_id()).unwrap()
            };
            assert!(
                blocked.get(),
                "the replacement attempt must actually run at {point:?}"
            );
            assert!(prepared(&mut store).is_empty());
            assert_eq!(files(&a.records()), before);
        }
    }
}
