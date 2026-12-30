//! Reported failures at each boundary, each followed by a fresh handle.
use super::super::control;
use super::super::fault::{self, FaultAction, FaultPoint};
use super::super::*;
use super::{
    Session, assert_blocked, assert_committed, assert_uncertain, commit, request, rows, status,
};
use std::fs;
use std::sync::mpsc;
use std::time::Duration;

fn arm_fail(point: FaultPoint) {
    fault::arm(point, FaultAction::Fail);
}

/// A store with one committed row, whose next append hit `point`.
fn failed_at(
    point: FaultPoint,
) -> (
    Session,
    GroupEventLog,
    GroupAppendRequest,
    GroupAppendOutcome,
) {
    let session = Session::new();
    let mut log = GroupEventLog::create(&session.path).unwrap();
    commit(&mut log, 1);
    let request = request(2, 2);
    arm_fail(point);
    let outcome = log.append(&request).unwrap();
    (session, log, request, outcome)
}

#[test]
fn a_reader_never_sees_a_row_held_before_its_log_sync() {
    let session = Session::new();
    let mut log = GroupEventLog::create(&session.path).unwrap();
    commit(&mut log, 1);
    let (reached, hold) = (mpsc::channel(), mpsc::channel::<()>());
    let (reached_tx, reached_rx) = reached;
    let (release_tx, release_rx) = hold;
    let writer = std::thread::spawn(move || {
        fault::arm(
            FaultPoint::AfterWriteBeforeSync,
            FaultAction::Run(Box::new(move || {
                reached_tx.send(()).unwrap();
                release_rx.recv().unwrap();
            })),
        );
        let outcome = log.append(&request(2, 2)).unwrap();
        assert!(matches!(outcome, GroupAppendOutcome::Committed(_)));
    });
    reached_rx.recv_timeout(Duration::from_secs(10)).unwrap();

    // The complete row and newline are in the file at this moment.
    let bytes = session.log_bytes();
    assert_eq!(bytes.iter().filter(|byte| **byte == b'\n').count(), 2);

    // The independent reader has to wait for the writer and is told so; it gets no row.
    assert!(matches!(
        GroupEventLogReader::open(&session.path),
        Err(GroupLogError::Busy)
    ));

    release_tx.send(()).unwrap();
    writer.join().unwrap();
    assert_eq!(rows(&session.path).len(), 2);
}

#[test]
fn a_held_reader_keeps_the_prefix_while_a_writer_is_inside_an_append() {
    let session = Session::new();
    let mut log = GroupEventLog::create(&session.path).unwrap();
    commit(&mut log, 1);
    let mut reader = GroupEventLogReader::open(&session.path).unwrap();
    let (reached_tx, reached_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let writer = std::thread::spawn(move || {
        fault::arm(
            FaultPoint::AfterWriteBeforeSync,
            FaultAction::Run(Box::new(move || {
                reached_tx.send(()).unwrap();
                release_rx.recv().unwrap();
            })),
        );
        let _ = log.append(&request(2, 2)).unwrap();
    });
    reached_rx.recv_timeout(Duration::from_secs(10)).unwrap();
    assert!(matches!(reader.poll(), Err(GroupLogError::Busy)));
    assert!(matches!(reader.read_after(0, 10), Err(GroupLogError::Busy)));
    assert_eq!(reader.status().last_sequence, 1);
    release_tx.send(()).unwrap();
    writer.join().unwrap();
    assert_eq!(reader.read_after(0, 10).unwrap().rows.len(), 2);
}

#[test]
fn failure_before_the_intent_leaves_nothing_behind() {
    let session = Session::new();
    let mut log = GroupEventLog::create(&session.path).unwrap();
    commit(&mut log, 1);
    let before = session.log_bytes();
    let request = request(2, 2);
    arm_fail(FaultPoint::BeforeIntent);
    assert!(log.append(&request).is_err());
    assert_eq!(session.log_bytes(), before);
    assert_eq!(status(&session.path).pending, None);
    assert!(matches!(
        log.append(&request).unwrap(),
        GroupAppendOutcome::Committed(_)
    ));
}

#[test]
fn an_unpublished_intent_attempts_no_log_byte() {
    let (session, mut log, request, outcome) = failed_at(FaultPoint::IntentNotPublished);
    assert!(matches!(
        outcome,
        GroupAppendOutcome::IntentUnconfirmed { .. }
    ));
    assert_eq!(rows(&session.path).len(), 1);
    assert_eq!(status(&session.path).pending, None);
    assert_eq!(log.io_counters().log_writes, 1, "only the first row");
    assert!(matches!(
        log.append(&request).unwrap(),
        GroupAppendOutcome::Committed(_)
    ));
}

#[test]
fn a_visible_but_unconfirmed_intent_blocks_until_reported_absent() {
    let (session, log, request, outcome) = failed_at(FaultPoint::IntentPublishedUnconfirmed);
    assert!(matches!(
        outcome,
        GroupAppendOutcome::IntentUnconfirmed { .. }
    ));
    drop(log);
    let mut fresh = GroupEventLog::open_existing(&session.path).unwrap();
    assert_eq!(
        fresh.status().pending.unwrap().identity,
        *request.identity()
    );
    assert_eq!(fresh.status().unconfirmed_suffix, None);
    assert_blocked(fresh.append(&request).unwrap());
    assert!(matches!(
        fresh.reconcile(request.identity()).unwrap(),
        GroupReconciliation::Absent { last_sequence: 1 }
    ));
    assert!(matches!(
        fresh.append(&request).unwrap(),
        GroupAppendOutcome::Committed(_)
    ));
}

#[test]
fn a_partial_write_needs_repair_and_then_reports_absent() {
    let (session, log, request, outcome) = failed_at(FaultPoint::PartialWrite);
    assert_uncertain(outcome, GroupWriteStage::Write);
    drop(log);
    let mut fresh = GroupEventLog::open_existing(&session.path).unwrap();
    assert_blocked(fresh.append(&request).unwrap());
    let GroupReconciliation::IncompleteTail(tail) = fresh.reconcile(request.identity()).unwrap()
    else {
        panic!("a fragment must be reported");
    };
    let repaired = fresh
        .repair_tail(&GroupTailRepairRequest {
            expected_sequence: 1,
            tail,
        })
        .unwrap();
    assert!(matches!(repaired, GroupTailRepairOutcome::Repaired(_)));
    assert!(fresh.status().pending.is_some(), "repair leaves the intent");
    assert_blocked(fresh.append(&request).unwrap());
    assert!(matches!(
        fresh.reconcile(request.identity()).unwrap(),
        GroupReconciliation::Absent { last_sequence: 1 }
    ));
    assert!(matches!(
        fresh.append(&request).unwrap(),
        GroupAppendOutcome::Committed(_)
    ));
    assert_eq!(rows(&session.path).len(), 2);
}

#[test]
fn a_failed_sync_is_not_committed_by_a_later_sync_that_succeeds() {
    let (session, log, request, outcome) = failed_at(FaultPoint::LogSync);
    assert_uncertain(outcome, GroupWriteStage::Sync);
    drop(log);

    // Fresh handle, and a plain sync of the same cached bytes would succeed right now.
    let mut fresh = GroupEventLog::open_existing(&session.path).unwrap();
    fresh.core.file.sync_all().unwrap();

    let status = fresh.status();
    assert_eq!(status.last_sequence, 1);
    assert_eq!(status.unconfirmed_suffix.unwrap().rows, 1);
    assert_eq!(rows(&session.path).len(), 1, "the row is not history yet");
    assert_blocked(fresh.append(&request).unwrap());

    // With no new write there is no receipt, however healthy sync looks.
    arm_fail(FaultPoint::RewriteWrite);
    let unresolved = fresh.reconcile(request.identity()).unwrap();
    assert!(matches!(
        unresolved,
        GroupReconciliation::Unresolved(GroupUnresolvedDurability {
            reason: GroupUnresolvedReason::RewriteFailed,
            ..
        })
    ));
    assert_eq!(rows(&session.path).len(), 1);
    assert_blocked(fresh.append(&request).unwrap());
}

#[test]
fn a_failed_rewrite_sync_stays_unresolved_across_a_reopen() {
    let (session, log, request, _) = failed_at(FaultPoint::LogSync);
    drop(log);
    let mut fresh = GroupEventLog::open_existing(&session.path).unwrap();
    arm_fail(FaultPoint::RewriteSync);
    assert!(matches!(
        fresh.reconcile(request.identity()).unwrap(),
        GroupReconciliation::Unresolved(GroupUnresolvedDurability {
            reason: GroupUnresolvedReason::RewriteUnconfirmed,
            ..
        })
    ));
    drop(fresh);
    let mut again = GroupEventLog::open_existing(&session.path).unwrap();
    assert_eq!(again.status().last_sequence, 1);
    assert_blocked(again.append(&request).unwrap());
}

#[test]
fn recovery_commits_only_through_a_new_write_and_sync_of_retained_bytes() {
    let (session, log, request, _) = failed_at(FaultPoint::LogSync);
    drop(log);
    let before = session.log_bytes();
    let mut fresh = GroupEventLog::open_existing(&session.path).unwrap();
    let counters = fresh.io_counters();
    assert_committed(fresh.reconcile(request.identity()).unwrap(), &request);
    let after = fresh.io_counters();
    assert_eq!(after.log_writes, counters.log_writes + 1);
    assert_eq!(after.log_syncs, counters.log_syncs + 1);
    assert_eq!(session.log_bytes(), before, "identical bytes, no duplicate");
    assert_eq!(rows(&session.path).len(), 2);
    assert_eq!(fresh.status().pending, None);
    assert!(!session.group_file(control::INTENT_FILE).exists());
}

#[test]
fn recovery_uses_retained_bytes_and_refuses_a_row_they_do_not_match() {
    let (session, log, request, _) = failed_at(FaultPoint::LogSync);
    drop(log);
    // Same length and still a valid event, so only the retained bytes can tell.
    let path = session.group_file("events.jsonl");
    let edited =
        String::from_utf8(session.log_bytes())
            .unwrap()
            .replacen("\"atMs\":2", "\"atMs\":9", 1);
    fs::write(&path, &edited).unwrap();
    let mut fresh = GroupEventLog::open_existing(&session.path).unwrap();
    assert!(matches!(
        fresh.reconcile(request.identity()).unwrap(),
        GroupReconciliation::Unresolved(GroupUnresolvedDurability {
            reason: GroupUnresolvedReason::SuffixMismatch,
            ..
        })
    ));
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        edited,
        "nothing rewritten"
    );
    assert_eq!(rows(&session.path).len(), 1);
}

#[test]
fn intent_evidence_that_does_not_authenticate_stays_unresolved() {
    let (session, log, request, _) = failed_at(FaultPoint::LogSync);
    drop(log);
    let path = session.group_file(control::INTENT_FILE);
    let mut intent = fs::read(&path).unwrap();
    let last = intent.len() - 2;
    intent[last] ^= 1;
    fs::write(&path, &intent).unwrap();
    for _ in 0..2 {
        let mut fresh = GroupEventLog::open_existing(&session.path).unwrap();
        assert!(matches!(
            fresh.reconcile(request.identity()).unwrap(),
            GroupReconciliation::Unresolved(GroupUnresolvedDurability {
                reason: GroupUnresolvedReason::IntentEvidenceInvalid,
                ..
            })
        ));
        assert_blocked(fresh.append(&request).unwrap());
    }
    assert_eq!(rows(&session.path).len(), 1);
}

#[test]
fn a_checkpoint_that_never_published_leaves_the_row_unconfirmed() {
    let (session, log, request, outcome) = failed_at(FaultPoint::CheckpointNotPublished);
    assert_uncertain(outcome, GroupWriteStage::Commit);
    drop(log);
    assert_eq!(rows(&session.path).len(), 1);
    let mut fresh = GroupEventLog::open_existing(&session.path).unwrap();
    arm_fail(FaultPoint::CheckpointNotPublished);
    assert!(matches!(
        fresh.reconcile(request.identity()).unwrap(),
        GroupReconciliation::Unresolved(GroupUnresolvedDurability {
            reason: GroupUnresolvedReason::CheckpointUnconfirmed,
            ..
        })
    ));
    assert_eq!(rows(&session.path).len(), 1);
    assert_committed(fresh.reconcile(request.identity()).unwrap(), &request);
    assert_eq!(rows(&session.path).len(), 2);
}

#[test]
fn a_visible_checkpoint_is_not_confirmed_while_its_intent_remains() {
    let (session, log, request, outcome) = failed_at(FaultPoint::CheckpointPublishedUnconfirmed);
    assert_uncertain(outcome, GroupWriteStage::Commit);
    drop(log);

    // The checkpoint already names row 2, yet readers stay at the intent's baseline.
    let status = status(&session.path);
    assert_eq!(status.last_sequence, 1);
    assert!(status.pending.is_some());
    assert_eq!(status.unconfirmed_suffix.unwrap().rows, 1);
    assert_eq!(rows(&session.path).len(), 1);

    let mut fresh = GroupEventLog::open_existing(&session.path).unwrap();
    let counters = fresh.io_counters();
    arm_fail(FaultPoint::CheckpointNotPublished);
    assert!(matches!(
        fresh.reconcile(request.identity()).unwrap(),
        GroupReconciliation::Unresolved(GroupUnresolvedDurability {
            reason: GroupUnresolvedReason::CheckpointUnconfirmed,
            ..
        })
    ));
    assert_eq!(rows(&session.path).len(), 1);
    assert_committed(fresh.reconcile(request.identity()).unwrap(), &request);
    assert!(fresh.io_counters().control_writes >= counters.control_writes + 2);
    assert_eq!(rows(&session.path).len(), 2);
}

#[test]
fn a_failure_after_the_commit_point_is_a_lost_receipt_not_a_failed_append() {
    let (session, log, request, outcome) = failed_at(FaultPoint::IntentRemoval);
    assert_uncertain(outcome, GroupWriteStage::Cleanup);
    assert!(session.group_file(control::INTENT_FILE).exists());
    drop(log);
    let mut fresh = GroupEventLog::open_existing(&session.path).unwrap();
    assert_committed(fresh.reconcile(request.identity()).unwrap(), &request);
    assert_eq!(rows(&session.path).len(), 2);
}

#[test]
fn a_lost_receipt_after_cleanup_reconciles_from_the_prefix() {
    let (session, log, request, outcome) = failed_at(FaultPoint::AfterIntentRemovalBeforeReceipt);
    assert_uncertain(outcome, GroupWriteStage::Cleanup);
    drop(log);
    let before = session.log_bytes();
    let mut fresh = GroupEventLog::open_existing(&session.path).unwrap();
    let writes = fresh.io_counters();
    assert_committed(fresh.reconcile(request.identity()).unwrap(), &request);
    assert!(matches!(
        fresh.append(&request).unwrap(),
        GroupAppendOutcome::AlreadyCommitted(_)
    ));
    assert_eq!(fresh.io_counters().log_writes, writes.log_writes);
    assert_eq!(fresh.io_counters().log_syncs, writes.log_syncs);
    assert_eq!(session.log_bytes(), before);
}

#[test]
fn another_writer_settles_a_covered_intent_instead_of_blocking_forever() {
    let (session, log, request, _) = failed_at(FaultPoint::AfterCheckpoint);
    drop(log);
    let mut other = GroupEventLog::open_existing(&session.path).unwrap();
    let next = super::request(3, 3);
    assert!(matches!(
        other.append(&next).unwrap(),
        GroupAppendOutcome::Committed(_)
    ));
    assert_eq!(rows(&session.path).len(), 3);
    assert_committed(other.reconcile(request.identity()).unwrap(), &request);
}

#[test]
fn every_rejection_leaves_the_committed_prefix_alone() {
    let session = Session::new();
    let mut log = GroupEventLog::create(&session.path).unwrap();
    commit(&mut log, 1);
    let committed = commit(&mut log, 2);
    let before = (session.log_bytes(), status(&session.path));
    for outcome in [
        log.append(&request(2, 99)).unwrap(),
        log.append(&request(5, 5)).unwrap(),
    ] {
        assert!(matches!(outcome, GroupAppendOutcome::Rejected(_)));
    }
    assert!(matches!(
        log.append(&committed).unwrap(),
        GroupAppendOutcome::AlreadyCommitted(_)
    ));
    assert_eq!((session.log_bytes(), status(&session.path)), before);
}

#[test]
fn an_interrupted_repair_is_finished_by_repeating_the_request() {
    for point in [
        FaultPoint::AfterArtifactBeforeTruncate,
        FaultPoint::AfterTruncateBeforeSync,
        FaultPoint::AfterRepairSyncBeforeReceipt,
    ] {
        let session = Session::new();
        let mut log = GroupEventLog::create(&session.path).unwrap();
        commit(&mut log, 1);
        let prefix = session.log_bytes();
        let mut torn = prefix.clone();
        torn.extend_from_slice(b"{\"schemaVersion\":1,\"seq");
        fs::write(session.group_file("events.jsonl"), &torn).unwrap();
        drop(log);
        let mut log = GroupEventLog::open_existing(&session.path).unwrap();
        let repair = GroupTailRepairRequest {
            expected_sequence: 1,
            tail: log.status().incomplete_tail.unwrap(),
        };
        arm_fail(point);
        let first = log.repair_tail(&repair);
        assert!(!matches!(first, Ok(GroupTailRepairOutcome::Repaired(_))));
        drop(log);

        let mut log = GroupEventLog::open_existing(&session.path).unwrap();
        let finished = log.repair_tail(&repair).unwrap();
        // Only a repeat that really truncates may report a synchronized repair.
        let receipt = match (point, finished) {
            (FaultPoint::AfterArtifactBeforeTruncate, GroupTailRepairOutcome::Repaired(r)) => r,
            (
                FaultPoint::AfterTruncateBeforeSync | FaultPoint::AfterRepairSyncBeforeReceipt,
                GroupTailRepairOutcome::RemovalObserved(r),
            ) => {
                assert_eq!(
                    log.io_counters().log_syncs,
                    0,
                    "a no-op sync proves nothing"
                );
                assert_eq!(log.io_counters().log_writes, 0);
                r
            }
            (_, other) => panic!("repair did not finish at {point:?}: {other:?}"),
        };
        assert_eq!(session.log_bytes(), prefix);
        let artifact = session.group_file("recovery").join(&receipt.artifact);
        assert_eq!(fs::read(artifact).unwrap(), torn[prefix.len()..]);
        assert_eq!(rows(&session.path).len(), 1);
    }
}

/// Runs `create`, calling `interfere` with the stage's name just before it publishes.
fn create_with_interference(
    session: &Session,
    interfere: impl FnOnce(&str) + 'static,
) -> Result<GroupEventLog, GroupLogError> {
    let path = session.path.clone();
    fault::arm(
        FaultPoint::BeforeStorePublish,
        FaultAction::Run(Box::new(move || {
            let stage = fs::read_dir(&path)
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .find(|name| name.starts_with(".group-create-"))
                .unwrap();
            interfere(&stage);
        })),
    );
    GroupEventLog::create(&session.path)
}

#[test]
fn losing_the_creation_race_keeps_the_winner_and_leaves_the_stage_inert() {
    let session = Session::new();
    let group = session.path.join("group");
    let unknown = group.clone();
    let result = create_with_interference(&session, move |_| {
        fs::create_dir(&unknown).unwrap();
        fs::write(unknown.join("winner"), b"kept").unwrap();
    });
    assert!(matches!(result, Err(GroupLogError::StoreExists)));
    assert_eq!(fs::read(group.join("winner")).unwrap(), b"kept");
    assert!(!group.join("events.jsonl").exists(), "nothing was adopted");
    let stages = fs::read_dir(&session.path)
        .unwrap()
        .filter(|entry| {
            let name = entry.as_ref().unwrap().file_name();
            name.to_string_lossy().starts_with(".group-create-")
        })
        .count();
    assert_eq!(stages, 1, "the stage stays for owned lifecycle work");
}

#[test]
fn a_failed_creation_touches_nothing_that_replaced_its_namespace() {
    let session = Session::new();
    let original = session.path.clone();
    let moved = original.with_file_name("moved");
    let (from, to) = (original.clone(), moved.clone());
    let captured = std::rc::Rc::new(std::cell::RefCell::new(String::new()));
    let stage_name = captured.clone();
    let result = create_with_interference(&session, move |stage| {
        // The held session handle now points at `moved`, where publication collides. An
        // unrelated session takes the path, with an empty directory under the stage's name.
        fs::rename(&from, &to).unwrap();
        fs::create_dir(to.join("group")).unwrap();
        fs::create_dir_all(from.join(stage).join("recovery")).unwrap();
        *stage_name.borrow_mut() = stage.to_owned();
    });
    assert!(matches!(result, Err(GroupLogError::StoreExists)));
    let replacement = original.join(captured.borrow().as_str());
    assert!(replacement.join("recovery").is_dir());
    assert!(
        moved
            .join(captured.borrow().as_str())
            .join("recovery")
            .is_dir()
    );
}
