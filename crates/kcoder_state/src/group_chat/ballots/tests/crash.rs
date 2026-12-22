//! Real process death at the publication boundaries that have a hook. A child process of this
//! test binary aborts at the armed point, and the parent inspects the store with fresh
//! handles. Death keeps the page cache, so this covers the protocol's evidence and not physical
//! storage failure or power loss. The window between the link and the unlink inside
//! `atomic_publish_observed_from_reader` has no hook; `tests/group_chat_ballots.rs` builds the
//! state it leaves instead.
use super::fault::ABORT_MARKER;
use super::*;
use std::fs;
use std::os::unix::process::ExitStatusExt;
use std::path::Path;
use std::process::{Command, Output};

const SESSION: &str = "KCODER_GROUP_BALLOT_CRASH_SESSION";
const POINT: &str = "KCODER_GROUP_BALLOT_CRASH_POINT";

const POINTS: [(&str, BallotFaultPoint); 5] = [
    ("store", BallotFaultPoint::BeforeStorePublish),
    ("staged", BallotFaultPoint::AfterStaged),
    ("receipt", BallotFaultPoint::BeforeReceipt),
    ("retained", BallotFaultPoint::AfterPreviousRetained),
    ("between", BallotFaultPoint::BetweenRecords),
];

fn batch() -> [PrivateBallotRecord; 2] {
    [
        vote("r1", "c1", &["a", "b"]),
        record("r2", "c1", "m1", "d2", rank(&["x", "y", "z"])),
    ]
}

fn point(label: &str) -> BallotFaultPoint {
    POINTS.iter().find(|(name, _)| *name == label).unwrap().1
}

/// Not a test on its own: without the variables it returns immediately.
#[test]
fn crash_child_entry() {
    let (Ok(session), Ok(label)) = (std::env::var(SESSION), std::env::var(POINT)) else {
        return;
    };
    let session = PathBuf::from(session);
    fault::arm(point(&label), FaultAction::Abort);
    if label == "store" {
        let _ = GroupBallotCoordinator::create(&session, room_id());
    } else {
        let mut store = GroupBallotCoordinator::open_existing(&session, room_id()).unwrap();
        let _ = store.seal_call_ballots(&call("c1"), &batch());
    }
    unreachable!("the armed point must end this process");
}

fn run_child(session: &Path, label: &str) -> Output {
    Command::new(std::env::current_exe().unwrap())
        .args([
            "group_chat::ballots::tests::crash::crash_child_entry",
            "--exact",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(SESSION, session)
        .env(POINT, label)
        .output()
        .unwrap()
}

/// Whether the child died by SIGABRT, having reached exactly this point first. A startup
/// panic or failed setup also ends in a nonzero status, and proves nothing about a boundary.
fn died_by_injection(output: &Output, point: BallotFaultPoint) -> bool {
    let marker = format!("{ABORT_MARKER}{point:?}");
    output.status.signal() == Some(libc::SIGABRT)
        && String::from_utf8_lossy(&output.stderr)
            .lines()
            .any(|line| line == marker)
}

fn kill_child(session: &Path, label: &str) {
    let output = run_child(session, label);
    assert!(
        died_by_injection(&output, point(label)),
        "the child must die at {label}: {:?}\n{}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
}

/// A room whose `c1` call is pending, with an empty store.
fn pending_room() -> Room {
    let mut room = Room::voting();
    drop(room.store());
    room.start("c1", "m1");
    room
}

/// The batch settles through the real log and must come back unchanged.
fn settle_and_prepare(room: &mut Room, store: &mut GroupBallotCoordinator) {
    let ballots = batch();
    room.settle("c1", &receipts(&ballots));
    assert!(prepared(store) == ballots);
}

#[test]
fn any_other_child_ending_is_not_counted_as_the_injected_death() {
    // There is no store, so the child panics during setup, before any armed point.
    let room = Room::voting();
    let output = run_child(&room.path, "staged");
    assert!(!output.status.success());
    assert!(!died_by_injection(&output, BallotFaultPoint::AfterStaged));

    // A real death at one point does not pass for another.
    let room = pending_room();
    let output = run_child(&room.path, "staged");
    assert!(died_by_injection(&output, BallotFaultPoint::AfterStaged));
    assert!(!died_by_injection(&output, BallotFaultPoint::BeforeReceipt));
}

#[test]
fn death_before_the_store_is_published_leaves_no_store_and_an_unadopted_stage() {
    let room = Room::voting();
    kill_child(&room.path, "store");
    assert!(matches!(
        GroupBallotCoordinator::open_existing(&room.path, room_id()),
        Err(GroupBallotError::StoreMissing)
    ));
    let stage = |room: &Room| {
        fs::read_dir(room.group())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|name| name.starts_with(".ballots-create-"))
            .collect::<BTreeSet<_>>()
    };
    let staged = stage(&room);
    assert_eq!(staged.len(), 1);
    drop(room.store());
    assert_eq!(
        stage(&room),
        staged,
        "it is preserved, and it was not adopted"
    );
}

#[test]
fn death_before_the_link_leaves_no_record_and_a_retry_writes_it() {
    let mut room = pending_room();
    kill_child(&room.path, "staged");
    assert!(!room.record_file("r1").exists());

    // Staging is the only trace. It is preserved, and it is not a vote.
    let leftovers = room.record_names();
    assert_eq!(leftovers.len(), 1);
    assert!(leftovers.iter().all(|name| name.ends_with(".tmp")));

    let mut store = room.reopen();
    assert_eq!(
        store.reconcile_record(&batch()[0]).unwrap(),
        GroupBallotReconciliation::Absent
    );
    let report = seal_ready(&mut store, "c1", &batch());
    assert_eq!(outcomes(&report), [Outcome::Written, Outcome::Written]);
    assert!(room.record_names().is_superset(&leftovers));
    settle_and_prepare(&mut room, &mut store);
}

#[test]
fn death_before_the_receipt_is_an_orphan_that_only_a_new_write_makes_authoritative() {
    let mut room = pending_room();
    kill_child(&room.path, "receipt");
    assert!(room.record_file("r1").is_file());

    let mut store = room.reopen();
    assert_eq!(
        store.reconcile_record(&batch()[0]).unwrap(),
        GroupBallotReconciliation::Orphan
    );
    assert!(prepared(&mut store).is_empty());

    let report = seal_ready(&mut store, "c1", &batch());
    assert_eq!(
        outcomes(&report),
        [Outcome::Reestablished, Outcome::Written]
    );
    settle_and_prepare(&mut room, &mut store);
}

#[test]
fn death_inside_a_batch_leaves_exactly_the_records_written_before_it() {
    let mut room = pending_room();
    kill_child(&room.path, "between");
    assert!(room.record_file("r1").is_file());
    assert!(!room.record_file("r2").exists());

    let mut store = room.reopen();
    let answers = batch().map(|item| store.reconcile_record(&item).unwrap());
    assert_eq!(
        answers,
        [
            GroupBallotReconciliation::Orphan,
            GroupBallotReconciliation::Absent
        ]
    );
    let report = seal_ready(&mut store, "c1", &batch());
    assert_eq!(
        outcomes(&report),
        [Outcome::Reestablished, Outcome::Written]
    );
    settle_and_prepare(&mut room, &mut store);
}

/// A batch with authoritative receipts, then a retry that dies between its two renames, so
/// the first reference has no named entry.
fn died_while_republishing() -> (Room, Vec<SealedBallotReceipt>) {
    let room = pending_room();
    let mut store = room.reopen();
    let report = seal_ready(&mut store, "c1", &batch());
    let receipts = report.settlement_receipts().unwrap().to_vec();
    drop(store);
    kill_child(&room.path, "retained");
    assert!(!room.record_file("r1").exists());
    assert!(room.retained_file("r1", 1).is_file());
    (room, receipts)
}

#[test]
fn a_receipt_issued_before_a_republication_died_still_resolves_to_its_record() {
    let (mut room, receipts) = died_while_republishing();
    room.settle("c1", &receipts);

    let mut store = room.reopen();
    assert!(prepared(&mut store) == batch());
    assert_eq!(
        store.reconcile_record(&batch()[0]).unwrap(),
        GroupBallotReconciliation::Accepted {
            settled_sequence: room.script.last()
        }
    );
    assert!(!room.record_file("r1").exists(), "reading repaired nothing");
}

#[test]
fn a_retry_after_a_republication_died_publishes_the_same_bytes_again() {
    let (mut room, receipts) = died_while_republishing();
    let retained = fs::read(room.retained_file("r1", 1)).unwrap();

    let mut store = room.reopen();
    let report = seal_ready(&mut store, "c1", &batch());
    assert_eq!(
        outcomes(&report),
        [Outcome::Written, Outcome::Reestablished]
    );
    assert_eq!(fs::read(room.record_file("r1")).unwrap(), retained);
    assert_eq!(fs::read(room.retained_file("r1", 1)).unwrap(), retained);
    assert_eq!(report.settlement_receipts().unwrap(), receipts);
    settle_and_prepare(&mut room, &mut store);
}

#[test]
fn different_content_after_a_republication_died_is_still_a_conflict() {
    let (room, _) = died_while_republishing();
    let retained = fs::read(room.retained_file("r1", 1)).unwrap();
    let mut store = room.reopen();
    let other = vote("r1", "c1", &["b", "a"]);
    let report = store
        .seal_call_ballots(&call("c1"), std::slice::from_ref(&other))
        .unwrap();
    assert_eq!(outcomes(&report), [Outcome::Conflict]);
    assert!(!room.record_file("r1").exists());
    assert_eq!(fs::read(room.retained_file("r1", 1)).unwrap(), retained);
}
