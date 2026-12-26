//! Module tests of the projection. The fold rules are grouped by domain in `tests/`, and the
//! boundaries here need the log's `cfg(test)` failure points: rows held open by a durable
//! intent. The public contract is in `tests/group_chat_projection.rs`.
use super::super::fault::{self, FaultAction, FaultPoint};
use super::super::*;
use kcoder_types::StudioWorkMode;
use kcoder_types::group_chat::*;
use std::fs;
use std::path::PathBuf;

use GroupCallPurpose as Purpose;
use GroupEvent as Event;

mod call_rules;
mod decision_rules;
mod fixtures;
mod message_rules;
mod phase_entry_rules;
mod plan_rules;
mod response_rules;
mod room_rules;

use fixtures::*;

fn paused() -> GroupAppendRequest {
    let event = Event::Paused(Paused {
        reason: PauseReason::User,
    });
    GroupAppendRequest::for_event(1, 2, event).unwrap()
}

#[test]
fn projection_writer_keeps_a_pending_row_out_of_state_until_reconciled() {
    let held = Held::new();
    let mut writer = GroupProjectionWriter::new(held.log, room_id());
    writer.refresh().unwrap();
    let pause = Event::Paused(Paused {
        reason: PauseReason::User,
    });
    fault::arm(FaultPoint::AfterWriteBeforeSync, FaultAction::Fail);
    let GroupAppendOutcome::Uncertain(uncertain) = writer.append(1, 2, pause.clone()).unwrap()
    else {
        panic!("expected an uncertain append");
    };
    assert_eq!(writer.projection().applied_through(), 1);
    assert_eq!(writer.projection().room().unwrap().paused, None);
    assert!(matches!(
        writer.append(1, 3, pause).unwrap(),
        GroupAppendOutcome::Rejected(GroupAppendRejection::ReconciliationRequired(_))
    ));
    drop(writer);

    let mut recovered =
        GroupProjectionWriter::new(GroupEventLog::open_existing(&held.path).unwrap(), room_id());
    assert_eq!(recovered.refresh().unwrap().watermarks.applied_through, 1);
    let GroupReconciliation::Committed(receipt) =
        recovered.reconcile(&uncertain.pending.identity).unwrap()
    else {
        panic!("expected the original row receipt");
    };
    assert_eq!(receipt.identity, uncertain.pending.identity);
    assert_eq!(recovered.refresh().unwrap().rows_read, 1);
    assert_eq!(
        recovered.projection().room().unwrap().paused,
        Some(PauseReason::User)
    );
    assert_eq!(recovered.receipt(2).unwrap(), Some(receipt));
    let counters = recovered.io_counters();
    assert_eq!(recovered.refresh().unwrap().rows_read, 0);
    assert_eq!(recovered.io_counters().log_writes, counters.log_writes);
    assert_eq!(
        recovered.io_counters().log_bytes_read,
        counters.log_bytes_read
    );
}

#[test]
fn projection_writer_does_not_append_a_causally_invalid_row() {
    let held = Held::new();
    let mut writer = GroupProjectionWriter::new(held.log, room_id());
    writer.refresh().unwrap();
    let before = writer.io_counters();
    assert!(matches!(
        writer.append(
            1,
            2,
            Event::Resumed(Resumed {
                reason: PauseReason::User
            })
        ),
        Err(GroupProjectionWriteError::Fold(_))
    ));
    assert_eq!(writer.refresh().unwrap().log.last_sequence, 1);
    assert_eq!(writer.io_counters().log_writes, before.log_writes);
}

/// One owned session holding the room's first row, a writer and a warm follower.
struct Held {
    _root: tempfile::TempDir,
    path: PathBuf,
    log: GroupEventLog,
    follower: GroupProjectionReader,
}

impl Held {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(root.path()).unwrap().join("session");
        fs::create_dir(&path).unwrap();
        let mut log = GroupEventLog::create(&path).unwrap();
        let first = GroupAppendRequest::new(0, &Script::new().rows[0]).unwrap();
        assert!(matches!(
            log.append(&first).unwrap(),
            GroupAppendOutcome::Committed(_)
        ));
        let mut follower = GroupProjectionReader::open(&path, room_id()).unwrap();
        assert_eq!(follower.refresh().unwrap().rows_read, 1);
        Self {
            _root: root,
            path,
            log,
            follower,
        }
    }

    /// Asserts the follower still stands at row 1 and sees `identity` as pending.
    fn assert_pending_is_not_folded(&mut self, identity: &GroupEventIdentity) {
        let before = self.follower.projection().clone();
        let refresh = self.follower.refresh().unwrap();
        assert_eq!(refresh.rows_read, 0);
        assert_eq!(refresh.log.last_sequence, 1);
        assert_eq!(&refresh.log.pending.unwrap().identity, identity);
        assert!(*self.follower.projection() == before);
        assert_eq!(self.follower.projection().room().unwrap().paused, None);

        let mut cold = GroupProjectionReader::open(&self.path, room_id()).unwrap();
        cold.refresh().unwrap();
        assert!(*cold.projection() == before);
    }
}

fn assert_stage(outcome: GroupAppendOutcome, expected: GroupWriteStage) {
    match outcome {
        GroupAppendOutcome::Uncertain(uncertain) => assert_eq!(uncertain.stage, expected),
        other => panic!("expected an uncertain append, got {other:?}"),
    }
}

#[test]
fn a_row_held_by_an_unwritten_intent_is_not_folded() {
    let mut held = Held::new();
    let request = paused();
    fault::arm(FaultPoint::AfterIntent, FaultAction::Fail);
    assert_stage(held.log.append(&request).unwrap(), GroupWriteStage::Write);
    held.assert_pending_is_not_folded(request.identity());
}

#[test]
fn a_written_row_held_before_its_sync_is_not_folded() {
    let mut held = Held::new();
    let request = paused();
    fault::arm(FaultPoint::LogSync, FaultAction::Fail);
    assert_stage(held.log.append(&request).unwrap(), GroupWriteStage::Sync);
    held.assert_pending_is_not_folded(request.identity());
}

#[test]
fn a_visible_checkpoint_does_not_fold_its_row_until_the_intent_settles() {
    let mut held = Held::new();
    let request = paused();
    fault::arm(FaultPoint::AfterCheckpoint, FaultAction::Fail);
    assert_stage(held.log.append(&request).unwrap(), GroupWriteStage::Cleanup);
    held.assert_pending_is_not_folded(request.identity());

    assert!(matches!(
        held.log.reconcile(request.identity()).unwrap(),
        GroupReconciliation::Committed(_)
    ));
    let refresh = held.follower.refresh().unwrap();
    assert_eq!(refresh.rows_read, 1);
    assert_eq!(refresh.log.pending, None);
    assert_eq!(
        held.follower.projection().room().unwrap().paused,
        Some(PauseReason::User)
    );
}
