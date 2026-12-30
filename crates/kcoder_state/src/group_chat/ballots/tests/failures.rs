//! Failures reported to the publication code, and a source that moves during a seal.
use super::*;
use std::cell::RefCell;
use std::fs;
use std::rc::Rc;

fn sealing_room() -> (Room, GroupBallotCoordinator, PrivateBallotRecord) {
    let mut room = Room::voting();
    let store = room.store();
    room.start("c1", "m1");
    (room, store, vote("r1", "c1", &["a", "b"]))
}

fn seal(store: &mut GroupBallotCoordinator, ballot: &PrivateBallotRecord) -> GroupBallotSealReport {
    store
        .seal_call_ballots(&ballot.call_id, std::slice::from_ref(ballot))
        .unwrap()
}

#[test]
fn a_failure_before_the_link_leaves_nothing_and_a_retry_writes_it() {
    let (room, mut store, ballot) = sealing_room();
    fault::arm(BallotFaultPoint::AfterStaged, FaultAction::Fail);
    let report = seal(&mut store, &ballot);
    assert_eq!(outcomes(&report), [Outcome::NotPublished]);
    assert_eq!(report.settlement_receipts(), None);
    assert!(room.record_names().is_empty(), "staging was cleaned up");
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::Absent
    );

    let report = seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    assert_eq!(outcomes(&report), [Outcome::Written]);
}

#[test]
fn a_receipt_lost_after_publication_is_recovered_by_writing_again() {
    let (mut room, mut store, ballot) = sealing_room();
    fault::arm(BallotFaultPoint::BeforeReceipt, FaultAction::Fail);
    let report = seal(&mut store, &ballot);
    assert_eq!(
        outcomes(&report),
        [Outcome::Unresolved(Unresolved::DurabilityUnconfirmed)]
    );
    assert_eq!(report.settlement_receipts(), None);
    assert!(room.record_file("r1").is_file());

    let report = seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    assert_eq!(outcomes(&report), [Outcome::Reestablished]);
    room.settle("c1", report.settlement_receipts().unwrap());
    assert!(prepared(&mut store) == [ballot]);
}

#[test]
fn a_failed_republication_puts_the_prior_entry_back() {
    let (room, mut store, ballot) = sealing_room();
    seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    let path = room.record_file("r1");
    let bytes = fs::read(&path).unwrap();

    fault::arm(BallotFaultPoint::AfterPreviousRetained, FaultAction::Fail);
    let report = seal(&mut store, &ballot);
    assert_eq!(
        outcomes(&report),
        [Outcome::Unresolved(Unresolved::DurabilityUnconfirmed)]
    );
    assert_eq!(fs::read(&path).unwrap(), bytes);
    assert!(!room.retained_file("r1", 1).exists());
}

#[test]
fn a_batch_interrupted_between_records_is_reported_exactly() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let batch = [
        vote("r1", "c1", &["a", "b"]),
        record("r2", "c1", "m1", "d2", rank(&["x", "y", "z"])),
    ];
    fault::arm(BallotFaultPoint::BetweenRecords, FaultAction::Fail);
    let report = store.seal_call_ballots(&call("c1"), &batch).unwrap();
    assert_eq!(outcomes(&report), [Outcome::Written, Outcome::NotAttempted]);
    assert_eq!(report.disposition(), GroupBallotSealDisposition::Incomplete);
    assert_eq!(report.settlement_receipts(), None);

    let report = seal_ready(&mut store, "c1", &batch);
    assert_eq!(
        outcomes(&report),
        [Outcome::Reestablished, Outcome::Written]
    );
}

/// Moves the live store aside and leaves a stand-in under its name.
#[cfg(unix)]
fn replace_store(room: &Room) -> impl FnOnce() + 'static {
    let (ballots, aside) = (room.ballots(), room.group().join("aside"));
    move || {
        fs::rename(&ballots, aside).unwrap();
        fs::create_dir(&ballots).unwrap();
    }
}

#[test]
#[cfg(unix)]
fn a_store_replaced_during_publication_gets_no_receipt_even_though_the_write_finished() {
    let (room, mut store, ballot) = sealing_room();
    fault::arm(
        BallotFaultPoint::AfterStaged,
        FaultAction::Run(Box::new(replace_store(&room))),
    );
    let report = seal(&mut store, &ballot);
    assert_eq!(
        outcomes(&report),
        [Outcome::Unresolved(Unresolved::StoreChanged)]
    );
    assert_eq!(report.settlement_receipts(), None);
    assert!(
        !room.record_file("r1").exists(),
        "the stand-in was not used"
    );
}

#[test]
#[cfg(unix)]
fn a_store_replaced_inside_a_batch_stops_the_batch_before_the_next_publication() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let batch = [
        vote("r1", "c1", &["a", "b"]),
        record("r2", "c1", "m1", "d2", rank(&["x", "y", "z"])),
    ];
    fault::arm(
        BallotFaultPoint::BetweenRecords,
        FaultAction::Run(Box::new(replace_store(&room))),
    );
    let report = store.seal_call_ballots(&call("c1"), &batch).unwrap();
    assert_eq!(
        outcomes(&report),
        [
            Outcome::Written,
            Outcome::Unresolved(Unresolved::StoreChanged)
        ]
    );
    assert_eq!(report.settlement_receipts(), None);
}

#[cfg(windows)]
#[test]
fn windows_blocks_store_replacement_and_keeps_batch_publication_bound_to_the_original() {
    for point in [
        BallotFaultPoint::AfterStaged,
        BallotFaultPoint::BetweenRecords,
    ] {
        let (room, mut store, ballot) = sealing_room();
        let batch = [
            ballot,
            record("r2", "c1", "m1", "d2", rank(&["x", "y", "z"])),
        ];
        let ballots = room.ballots();
        let aside = room.group().join("aside");
        let blocked = Rc::new(std::cell::Cell::new(false));
        let observed = Rc::clone(&blocked);
        fault::arm(
            point,
            FaultAction::Run(Box::new(move || {
                let error =
                    fs::rename(&ballots, &aside).expect_err("the held Windows store must not move");
                assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
                assert!(ballots.is_dir());
                assert!(!aside.exists());
                observed.set(true);
            })),
        );
        let report = store.seal_call_ballots(&call("c1"), &batch).unwrap();
        assert!(
            blocked.get(),
            "the replacement attempt must actually run at {point:?}"
        );
        assert_eq!(outcomes(&report), [Outcome::Written, Outcome::Written]);
        assert!(report.settlement_receipts().is_some());
        assert!(room.record_file("r1").is_file());
        assert!(room.record_file("r2").is_file());
    }
}

/// Runs `change` on the real log after the private write, before the final source check.
fn seal_while(
    room: Room,
    store: &mut GroupBallotCoordinator,
    ballot: &PrivateBallotRecord,
    change: impl FnOnce(&mut Room) + 'static,
) -> (Room, GroupBallotSealReport) {
    let shared = Rc::new(RefCell::new(Some(room)));
    let moved = Rc::clone(&shared);
    fault::arm(
        BallotFaultPoint::BeforeSourceRecheck,
        FaultAction::Run(Box::new(move || {
            change(moved.borrow_mut().as_mut().unwrap());
        })),
    );
    let report = seal(store, ballot);
    let room = shared.borrow_mut().take().unwrap();
    (room, report)
}

#[test]
fn a_source_that_moved_during_the_write_gets_no_receipt_and_keeps_the_orphan() {
    type Change = fn(&mut Room);
    let changes: [(Change, GroupBallotRejection); 5] = [
        (
            |room| {
                room.script.phase(GroupPhase::Discussing);
                room.flush();
            },
            GroupBallotRejection::RoundStale,
        ),
        (
            |room| {
                room.ok(Event::CharterRevised(CharterRevised {
                    revision: 2,
                    charter: charter("next"),
                }));
            },
            GroupBallotRejection::RoundStale,
        ),
        (
            |room| {
                room.ok(Event::DecisionEdited(DecisionEdited {
                    draft: draft("d1", 2, &["a", "b"]),
                }));
            },
            GroupBallotRejection::DecisionChanged,
        ),
        (
            |room| room.fail("c1", GroupCallOutcome::Cancelled),
            GroupBallotRejection::CallAlreadySettled,
        ),
        (
            |room| {
                room.ok(Event::VotingVoided(VotingVoided {
                    ballot_revision: 1,
                    reason: VotingVoidReason::CharterRevised,
                }));
            },
            GroupBallotRejection::RoundNotOpen,
        ),
    ];
    for (change, expected) in changes {
        let (room, mut store, ballot) = sealing_room();
        let (room, report) = seal_while(room, &mut store, &ballot, change);
        assert_eq!(outcomes(&report), [Outcome::Written]);
        assert_eq!(
            report.disposition(),
            GroupBallotSealDisposition::SourceChanged(expected)
        );
        assert_eq!(report.settlement_receipts(), None);
        assert_eq!(report.source_sequence(), None);
        assert!(room.record_file("r1").is_file(), "the orphan stays");
    }
}

#[test]
fn an_unrelated_row_during_the_write_does_not_cost_the_receipt() {
    let (room, mut store, ballot) = sealing_room();
    let (room, report) = seal_while(room, &mut store, &ballot, |room| room.start("c2", "m2"));
    assert_eq!(report.disposition(), GroupBallotSealDisposition::Ready);
    assert_eq!(report.source_sequence(), Some(room.script.last()));
}

#[test]
fn a_source_that_cannot_be_checked_again_gets_no_receipt() {
    let (room, mut store, ballot) = sealing_room();
    let writer = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(room.group().join("events.lock"))
        .unwrap();
    let held = writer.try_clone().unwrap();
    fault::arm(
        BallotFaultPoint::BeforeSourceRecheck,
        FaultAction::Run(Box::new(move || {
            fs2::FileExt::try_lock_exclusive(&held).unwrap();
        })),
    );
    let report = seal(&mut store, &ballot);
    assert_eq!(outcomes(&report), [Outcome::Written]);
    assert_eq!(
        report.disposition(),
        GroupBallotSealDisposition::SourceUnconfirmed
    );
    assert_eq!(report.settlement_receipts(), None);
    fs2::FileExt::unlock(&writer).unwrap();

    let report = seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    assert_eq!(outcomes(&report), [Outcome::Reestablished]);
}

#[test]
fn a_settlement_held_by_an_open_intent_is_not_a_receipt_until_reconciled() {
    use crate::group_chat::fault::{self as log_fault, FaultAction as LogAction, FaultPoint};

    let (mut room, mut store, ballot) = sealing_room();
    let report = seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    let settled = room
        .script
        .submitted("c1", sealed(report.settlement_receipts().unwrap().to_vec()));
    let envelope = room.script.envelope(Event::CallSettled(settled));
    let request = GroupAppendRequest::new(envelope.sequence() - 1, &envelope).unwrap();

    log_fault::arm(FaultPoint::LogSync, LogAction::Fail);
    assert!(matches!(
        room.log.append(&request).unwrap(),
        GroupAppendOutcome::Uncertain(_)
    ));
    assert!(matches!(
        store.prepare_accepted_ballots(1),
        Err(GroupBallotError::Rejected(
            GroupBallotRejection::PublicLogUnresolved
        ))
    ));
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::Indeterminate
    );

    assert!(matches!(
        room.log.reconcile(request.identity()).unwrap(),
        GroupReconciliation::Committed(_)
    ));
    assert!(prepared(&mut store) == [ballot.clone()]);
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::Accepted {
            settled_sequence: envelope.sequence()
        }
    );
}

#[test]
fn a_void_held_by_an_open_intent_leaves_a_known_receipt_unconfirmed_until_reconciled() {
    use crate::group_chat::fault::{self as log_fault, FaultAction as LogAction, FaultPoint};

    let (mut room, mut store, ballot) = sealing_room();
    let report = seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    room.settle("c1", report.settlement_receipts().unwrap());
    let settled_sequence = room.script.last();
    let envelope = room.script.envelope(Event::VotingVoided(VotingVoided {
        ballot_revision: 1,
        reason: VotingVoidReason::UserAbandoned,
    }));
    let request = GroupAppendRequest::new(envelope.sequence() - 1, &envelope).unwrap();

    log_fault::arm(FaultPoint::LogSync, LogAction::Fail);
    assert!(matches!(
        room.log.append(&request).unwrap(),
        GroupAppendOutcome::Uncertain(_)
    ));
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::AcceptedUnconfirmed {
            settled_sequence,
            known_voided_sequence: None
        }
    );
    assert!(matches!(
        store.prepare_accepted_ballots(1),
        Err(GroupBallotError::Rejected(
            GroupBallotRejection::PublicLogUnresolved
        ))
    ));

    assert!(matches!(
        room.log.reconcile(request.identity()).unwrap(),
        GroupReconciliation::Committed(_)
    ));
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::Voided {
            settled_sequence,
            voided_sequence: envelope.sequence()
        }
    );
}

#[test]
fn a_store_that_lost_the_race_to_be_published_reports_it_and_keeps_its_stage() {
    let room = Room::voting();
    let path = room.path.clone();
    fault::arm(
        BallotFaultPoint::BeforeStorePublish,
        FaultAction::Run(Box::new(move || {
            GroupBallotCoordinator::create(&path, room_id()).unwrap();
        })),
    );
    assert!(matches!(
        GroupBallotCoordinator::create(&room.path, room_id()),
        Err(GroupBallotError::StoreExists)
    ));
    let staged = fs::read_dir(room.group())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .filter(|name| name.starts_with(".ballots-create-"))
        .count();
    assert_eq!(staged, 1, "nothing removes a stage by path");
    room.reopen();
}
