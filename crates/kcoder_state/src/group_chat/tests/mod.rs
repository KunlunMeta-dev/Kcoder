//! Failure-boundary tests. They need the `cfg(test)` failure points, so they live beside the
//! implementation; `tests/group_chat_log.rs` covers the public contract. Injected failures
//! model errors reported to this code, not physical storage behavior.
use super::control;
use super::fault::{self, FaultAction, FaultPoint};
use super::*;
use kcoder_types::group_chat::{GroupEvent, PauseReason, Paused};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

mod crash;
mod failures;

/// One owned session directory. The tempdir is removed with this value.
pub(super) struct Session {
    _root: tempfile::TempDir,
    pub(super) path: PathBuf,
}

impl Session {
    pub(super) fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(root.path()).unwrap().join("session");
        fs::create_dir(&path).unwrap();
        Self { _root: root, path }
    }

    pub(super) fn group_file(&self, name: &str) -> PathBuf {
        self.path.join("group").join(name)
    }

    pub(super) fn log_bytes(&self) -> Vec<u8> {
        fs::read(self.group_file("events.jsonl")).unwrap()
    }
}

/// A row for `sequence`, distinct by `at_ms`.
pub(super) fn request(sequence: u64, at_ms: u64) -> GroupAppendRequest {
    let event = GroupEvent::Paused(Paused {
        reason: PauseReason::User,
    });
    GroupAppendRequest::for_event(sequence - 1, at_ms, event).unwrap()
}

pub(super) fn commit(log: &mut GroupEventLog, sequence: u64) -> GroupAppendRequest {
    let request = request(sequence, sequence);
    let outcome = log.append(&request).unwrap();
    assert!(matches!(outcome, GroupAppendOutcome::Committed(_)));
    request
}

pub(super) fn rows(session: &Path) -> Vec<Vec<u8>> {
    let mut reader = GroupEventLogReader::open(session).unwrap();
    reader
        .read_after(0, MAX_GROUP_LOG_PAGE_ROWS)
        .unwrap()
        .rows
        .iter()
        .map(|row| row.bytes().to_vec())
        .collect()
}

pub(super) fn status(session: &Path) -> GroupLogStatus {
    GroupEventLogReader::open(session).unwrap().status()
}

pub(super) fn assert_uncertain(outcome: GroupAppendOutcome, expected: GroupWriteStage) {
    match outcome {
        GroupAppendOutcome::Uncertain(uncertain) => assert_eq!(uncertain.stage, expected),
        other => panic!("expected an uncertain append, got {other:?}"),
    }
}

pub(super) fn assert_committed(outcome: GroupReconciliation, request: &GroupAppendRequest) {
    match outcome {
        GroupReconciliation::Committed(receipt) => {
            assert_eq!(receipt.identity, *request.identity());
        }
        other => panic!("expected a committed row, got {other:?}"),
    }
}

pub(super) fn assert_blocked(outcome: GroupAppendOutcome) {
    assert!(
        matches!(
            outcome,
            GroupAppendOutcome::Rejected(GroupAppendRejection::ReconciliationRequired(_))
        ),
        "{outcome:?}"
    );
}

#[test]
fn zero_prefix_is_explicit_and_a_missing_checkpoint_is_not_all_committed() {
    let session = Session::new();
    let mut log = GroupEventLog::create(&session.path).unwrap();
    assert_eq!(log.status().last_sequence, 0);
    commit(&mut log, 1);
    drop(log);
    fs::remove_file(session.group_file(control::CHECKPOINT_FILE)).unwrap();
    assert!(matches!(
        GroupEventLogReader::open(&session.path),
        Err(GroupLogError::InvalidControlRecord(_))
    ));
    assert!(matches!(
        GroupEventLog::open_existing(&session.path),
        Err(GroupLogError::InvalidControlRecord(_))
    ));
}

#[test]
fn an_invalid_checkpoint_fails_closed_and_is_not_overwritten() {
    let session = Session::new();
    let mut log = GroupEventLog::create(&session.path).unwrap();
    commit(&mut log, 1);
    drop(log);
    let path = session.group_file(control::CHECKPOINT_FILE);
    fs::write(&path, b"{\"not\":\"a checkpoint\"}").unwrap();
    assert!(GroupEventLog::open_existing(&session.path).is_err());
    assert_eq!(fs::read(&path).unwrap(), b"{\"not\":\"a checkpoint\"}");
}

#[test]
fn an_unknown_intent_sidecar_fails_closed_and_is_not_overwritten() {
    let session = Session::new();
    let mut log = GroupEventLog::create(&session.path).unwrap();
    commit(&mut log, 1);
    let path = session.group_file(control::INTENT_FILE);

    fs::write(&path, b"someone else's file\n").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    assert!(log.append(&request(2, 2)).is_err());
    assert!(GroupEventLogReader::open(&session.path).is_err());
    assert_eq!(fs::read(&path).unwrap(), b"someone else's file\n");
    fs::remove_file(&path).unwrap();

    let target = session.path.join("target");
    fs::write(&target, b"kept").unwrap();
    std::os::unix::fs::symlink(&target, &path).unwrap();
    assert!(GroupEventLogReader::open(&session.path).is_err());
    assert!(GroupEventLog::open_existing(&session.path).is_err());
    assert_eq!(fs::read(&target).unwrap(), b"kept");
    assert!(fs::symlink_metadata(&path).unwrap().is_symlink());
}

#[test]
fn a_committed_prefix_edited_at_the_same_length_fails_the_chain_on_cold_open() {
    let session = Session::new();
    let mut log = GroupEventLog::create(&session.path).unwrap();
    commit(&mut log, 1);
    commit(&mut log, 2);
    drop(log);
    let path = session.group_file("events.jsonl");
    let edited =
        String::from_utf8(session.log_bytes())
            .unwrap()
            .replacen("\"atMs\":1", "\"atMs\":7", 1);
    fs::write(&path, edited).unwrap();
    assert!(matches!(
        GroupEventLogReader::open(&session.path),
        Err(GroupLogError::CommitMismatch(_))
    ));
}

#[test]
fn control_files_are_private_single_link_leaves() {
    let session = Session::new();
    let mut log = GroupEventLog::create(&session.path).unwrap();
    commit(&mut log, 1);
    drop(log);
    let checkpoint = session.group_file(control::CHECKPOINT_FILE);
    let alias = session.path.join("alias");
    fs::hard_link(&checkpoint, &alias).unwrap();
    assert!(GroupEventLogReader::open(&session.path).is_err());
    fs::remove_file(&alias).unwrap();
    assert!(GroupEventLogReader::open(&session.path).is_ok());
}

#[test]
fn fault_points_fire_once_on_the_arming_thread() {
    fault::arm(FaultPoint::LogSync, FaultAction::Fail);
    assert!(!fault::hit(FaultPoint::RewriteSync));
    assert!(fault::hit(FaultPoint::LogSync));
    assert!(!fault::hit(FaultPoint::LogSync));
}
