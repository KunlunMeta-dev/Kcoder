//! Real process death at each boundary. A child process of this test binary aborts at the
//! armed point, and the parent inspects the store with fresh handles. Death of a process
//! keeps the page cache, so these are process-death tests of the protocol's evidence. They
//! are not acceptance of physical storage failure or power loss.
use super::super::fault::{self, ABORT_MARKER, FaultAction, FaultPoint};
use super::super::*;
use super::{Session, assert_blocked, assert_committed, commit, request, rows, status};
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const SESSION: &str = "KCODER_GROUP_LOG_CRASH_SESSION";
const POINT: &str = "KCODER_GROUP_LOG_CRASH_POINT";

const POINTS: [(&str, FaultPoint); 7] = [
    ("before-intent", FaultPoint::BeforeIntent),
    ("after-intent", FaultPoint::AfterIntent),
    ("partial-write", FaultPoint::AfterPartialWrite),
    ("after-write", FaultPoint::AfterWriteBeforeSync),
    ("after-sync", FaultPoint::AfterSyncBeforeCheckpoint),
    ("after-checkpoint", FaultPoint::AfterCheckpoint),
    (
        "before-receipt",
        FaultPoint::AfterIntentRemovalBeforeReceipt,
    ),
];

/// Not a test on its own: without the variables it returns immediately.
#[test]
fn crash_child_entry() {
    let (Ok(session), Ok(name)) = (std::env::var(SESSION), std::env::var(POINT)) else {
        return;
    };
    let (_, point) = POINTS.iter().find(|(label, _)| *label == name).unwrap();
    let mut log = GroupEventLog::open_existing(&PathBuf::from(session)).unwrap();
    if *point == FaultPoint::AfterPartialWrite {
        fault::arm(FaultPoint::PartialWrite, FaultAction::Fail);
    }
    fault::arm(*point, FaultAction::Abort);
    let _ = log.append(&request(2, 2));
    unreachable!("the armed point must end this process");
}

/// A store with one committed row, after a child died appending row 2.
fn died_at(label: &str) -> (Session, GroupAppendRequest) {
    let session = Session::new();
    let mut log = GroupEventLog::create(&session.path).unwrap();
    commit(&mut log, 1);
    drop(log);
    kill_child(&session.path, label);
    (session, request(2, 2))
}

fn run_child(session: &Path, label: &str) -> Output {
    Command::new(std::env::current_exe().unwrap())
        .args([
            "group_chat::tests::crash::crash_child_entry",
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
fn died_by_injection(output: &Output, point: FaultPoint) -> bool {
    let marker = format!("{ABORT_MARKER}{point:?}");
    output.status.signal() == Some(libc::SIGABRT)
        && String::from_utf8_lossy(&output.stderr)
            .lines()
            .any(|line| line == marker)
}

fn kill_child(session: &Path, label: &str) {
    let (_, point) = POINTS.iter().find(|(name, _)| *name == label).unwrap();
    let output = run_child(session, label);
    assert!(
        died_by_injection(&output, *point),
        "the child must die at {label}: {:?}\n{}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn any_other_child_ending_is_not_counted_as_the_injected_death() {
    // The store does not exist, so the child panics during setup, before any armed point.
    let session = Session::new();
    let output = run_child(&session.path, "before-intent");
    assert!(!output.status.success());
    assert!(!died_by_injection(&output, FaultPoint::BeforeIntent));

    // A real death at one point does not pass for another.
    let session = Session::new();
    let mut log = GroupEventLog::create(&session.path).unwrap();
    commit(&mut log, 1);
    drop(log);
    let output = run_child(&session.path, "after-intent");
    assert!(died_by_injection(&output, FaultPoint::AfterIntent));
    assert!(!died_by_injection(&output, FaultPoint::BeforeIntent));
}

#[test]
fn death_before_the_intent_leaves_an_absent_row() {
    let (session, request) = died_at("before-intent");
    assert_eq!(status(&session.path).pending, None);
    let mut log = GroupEventLog::open_existing(&session.path).unwrap();
    assert!(matches!(
        log.reconcile(request.identity()).unwrap(),
        GroupReconciliation::Absent { last_sequence: 1 }
    ));
    assert!(matches!(
        log.append(&request).unwrap(),
        GroupAppendOutcome::Committed(_)
    ));
}

#[test]
fn death_after_the_intent_blocks_until_reported_absent() {
    let (session, request) = died_at("after-intent");
    let observed = status(&session.path);
    assert_eq!(observed.pending.unwrap().identity, *request.identity());
    assert_eq!(observed.unconfirmed_suffix, None);
    let mut log = GroupEventLog::open_existing(&session.path).unwrap();
    assert_blocked(log.append(&request).unwrap());
    assert!(matches!(
        log.reconcile(request.identity()).unwrap(),
        GroupReconciliation::Absent { last_sequence: 1 }
    ));
    assert!(matches!(
        log.append(&request).unwrap(),
        GroupAppendOutcome::Committed(_)
    ));
    assert_eq!(rows(&session.path).len(), 2);
}

#[test]
fn death_during_the_row_write_leaves_a_blocking_fragment() {
    let (session, request) = died_at("partial-write");
    let observed = status(&session.path);
    assert_eq!(observed.last_sequence, 1);
    assert!(observed.pending.is_some());
    assert!(observed.incomplete_tail.is_some());
    let mut log = GroupEventLog::open_existing(&session.path).unwrap();
    assert_blocked(log.append(&request).unwrap());
    assert!(matches!(
        log.reconcile(request.identity()).unwrap(),
        GroupReconciliation::IncompleteTail(_)
    ));
    assert_eq!(rows(&session.path).len(), 1);
}

/// The two deaths that leave a complete row and no checkpoint must look the same: neither
/// is history, a fresh handle must not adopt it, and only the rewrite commits it.
fn assert_complete_row_is_not_adopted(label: &str) {
    let (session, request) = died_at(label);
    let observed = status(&session.path);
    assert_eq!(observed.last_sequence, 1);
    assert_eq!(observed.pending.unwrap().identity, *request.identity());
    assert_eq!(observed.unconfirmed_suffix.unwrap().rows, 1);
    assert_eq!(rows(&session.path).len(), 1);

    let mut reader = GroupEventLogReader::open(&session.path).unwrap();
    let unconfirmed = reader.read_unconfirmed(10).unwrap();
    assert_eq!(unconfirmed.len(), 1);
    assert_eq!(unconfirmed[0].bytes(), request.bytes());

    let before = session.log_bytes();
    let mut log = GroupEventLog::open_existing(&session.path).unwrap();
    assert_blocked(log.append(&request).unwrap());
    let writes = log.io_counters().log_writes;
    assert_committed(log.reconcile(request.identity()).unwrap(), &request);
    assert_eq!(log.io_counters().log_writes, writes + 1);
    assert_eq!(session.log_bytes(), before);
    assert_eq!(rows(&session.path).len(), 2);
}

#[test]
fn death_after_the_row_write_is_not_adopted_as_history() {
    assert_complete_row_is_not_adopted("after-write");
}

#[test]
fn death_after_the_log_sync_is_not_adopted_as_history() {
    assert_complete_row_is_not_adopted("after-sync");
}

#[test]
fn death_after_the_checkpoint_commits_without_rewriting_the_row() {
    let (session, request) = died_at("after-checkpoint");
    let observed = status(&session.path);
    assert_eq!(observed.last_sequence, 1, "the intent still holds it open");
    assert!(observed.pending.is_some());

    let before = session.log_bytes();
    let mut log = GroupEventLog::open_existing(&session.path).unwrap();
    let writes = log.io_counters().log_writes;
    assert_committed(log.reconcile(request.identity()).unwrap(), &request);
    assert_eq!(
        log.io_counters().log_writes,
        writes,
        "the log sync happened"
    );
    assert_eq!(session.log_bytes(), before);
    assert_eq!(rows(&session.path).len(), 2);
}

#[test]
fn death_before_the_acknowledgement_retries_without_a_duplicate() {
    let (session, request) = died_at("before-receipt");
    assert_eq!(status(&session.path).pending, None);
    assert_eq!(rows(&session.path).len(), 2);
    let before = session.log_bytes();
    let mut log = GroupEventLog::open_existing(&session.path).unwrap();
    assert!(matches!(
        log.append(&request).unwrap(),
        GroupAppendOutcome::AlreadyCommitted(_)
    ));
    assert_committed(log.reconcile(request.identity()).unwrap(), &request);
    assert_eq!(session.log_bytes(), before);
}

#[test]
fn a_conflicting_request_cannot_claim_a_dead_writers_position() {
    let (session, _) = died_at("after-write");
    let conflicting = request(2, 77);
    let mut log = GroupEventLog::open_existing(&session.path).unwrap();
    assert!(matches!(
        log.reconcile(conflicting.identity()).unwrap(),
        GroupReconciliation::Unknown { last_sequence: 1 }
    ));
    assert_blocked(log.append(&conflicting).unwrap());
    assert_eq!(rows(&session.path).len(), 1);
}
