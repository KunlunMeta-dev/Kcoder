//! Public contract of the private ballot store, against a real committed event log on owned
//! temporary sessions. Boundaries that need failure injection or process death are in
//! `src/group_chat/ballots/tests/`. Everything is offline.
#![cfg(target_os = "linux")]

use kcoder_config::PrivateDirectory;
use kcoder_state::group_chat::*;
use kcoder_types::StudioWorkMode;
use kcoder_types::group_chat::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Barrier};

use GroupBallotRecordProblem as Problem;
use GroupBallotRejection as Rejection;
use GroupBallotUnresolvedReason as Unresolved;
use GroupBallotWriteOutcome as Outcome;
use GroupCallPurpose as Purpose;
use GroupEvent as Event;

#[path = "../src/group_chat/projection/tests/fixtures.rs"]
mod fixtures;
#[path = "../src/group_chat/ballots/tests/support.rs"]
mod support;

use fixtures::*;
use support::*;

type SourceChange = fn(&mut Room);
type RecordDamage = fn(&Path);
type StoreChange = fn(&Room);

/// Everything observable about a tree, so that a read can be shown to have changed nothing.
type Tree = BTreeMap<PathBuf, (u32, u64, u64, i64, Vec<u8>)>;

fn tree(root: &Path) -> Tree {
    fn visit(path: &Path, entries: &mut Tree) {
        let metadata = fs::symlink_metadata(path).unwrap();
        let content = if metadata.is_file() {
            fs::read(path).unwrap()
        } else {
            Vec::new()
        };
        entries.insert(
            path.to_owned(),
            (
                metadata.mode(),
                metadata.ino(),
                metadata.nlink(),
                metadata.mtime_nsec(),
                content,
            ),
        );
        if metadata.is_dir() {
            for entry in fs::read_dir(path).unwrap() {
                visit(&entry.unwrap().path(), entries);
            }
        }
    }
    let mut entries = Tree::new();
    visit(root, &mut entries);
    entries
}

fn rejected(result: Result<GroupBallotSealReport, GroupBallotError>) -> Rejection {
    match result {
        Err(GroupBallotError::Rejected(rejection)) => rejection,
        other => panic!("expected a rejection, got {other:?}"),
    }
}

fn prepare_problem(store: &mut GroupBallotCoordinator, reference: &str) -> Problem {
    match store.prepare_accepted_ballots(1) {
        Err(GroupBallotError::AcceptedRecord {
            ballot_ref,
            problem,
        }) => {
            assert_eq!(ballot_ref.as_str(), reference);
            problem
        }
        other => panic!("expected an accepted-record failure, got {other:?}"),
    }
}

/// A room where `m1` has one accepted ballot on `d1`, under reference `r1` and call `c1`.
fn accepted_room() -> (Room, GroupBallotCoordinator, PrivateBallotRecord) {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let ballot = vote("r1", "c1", &["a", "b"]);
    seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    room.settle("c1", &receipts(std::slice::from_ref(&ballot)));
    (room, store, ballot)
}

/// Rewrites a record's envelope field and keeps the file otherwise valid JSON.
fn edit_record(path: &Path, change: impl FnOnce(&mut Value)) {
    let mut envelope: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    change(&mut envelope);
    fs::write(path, serde_json::to_vec(&envelope).unwrap()).unwrap();
}

// --- Create, seal, reopen ---------------------------------------------------------------

#[test]
fn a_sealed_and_settled_batch_resolves_to_the_same_records_after_reopening() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let ballots = [
        vote("r1", "c1", &["b", "a"]),
        record("r2", "c1", "m1", "d2", BallotChoice::Abstain {}),
    ];
    let report = seal_ready(&mut store, "c1", &ballots);
    assert_eq!(outcomes(&report), [Outcome::Written, Outcome::Written]);
    assert_eq!(report.source_sequence(), Some(room.script.last()));
    room.settle("c1", report.settlement_receipts().unwrap());
    drop(store);

    let mut reopened = room.reopen();
    let accepted = reopened.prepare_accepted_ballots(1).unwrap();
    assert_eq!(accepted.ballot_revision(), 1);
    assert_eq!(accepted.through_sequence(), room.script.last());
    assert!(accepted.records() == ballots);
    assert_eq!(
        reopened.reconcile_record(&ballots[0]).unwrap(),
        GroupBallotReconciliation::Accepted {
            settled_sequence: room.script.last()
        }
    );
}

#[test]
fn a_revealed_vote_folds_from_the_prepared_records() {
    let (mut room, mut store, ballot) = accepted_room();
    let records = prepared(&mut store);
    assert!(records == [ballot]);

    let item = records.into_iter().next().unwrap().into_revealed();
    let d1 = decision_reveal("d1", 1, &["a", "b"], vec![item], 3);
    let d2 = decision_reveal("d2", 1, &["x", "y", "z"], Vec::new(), 3);
    room.ok(reveal(1, &["m1", "m2", "m3"], vec![d1, d2]));

    assert!(matches!(
        store.prepare_accepted_ballots(1),
        Err(GroupBallotError::Rejected(Rejection::RoundRevealed))
    ));
}

#[test]
fn the_store_has_unaliased_entries_addressed_only_by_the_reference_digest() {
    let (room, _, _) = accepted_room();
    for directory in [room.ballots(), room.records()] {
        assert!(fs::symlink_metadata(directory).unwrap().is_dir());
    }
    for file in [
        room.ballots().join("store.json"),
        room.ballots().join("store.lock"),
        room.record_file("r1"),
    ] {
        let metadata = fs::symlink_metadata(file).unwrap();
        assert!(metadata.is_file());
        assert_eq!(metadata.nlink(), 1);
    }
    assert_eq!(
        room.record_names(),
        BTreeSet::from([format!("{}.ballot", digest_of("r1"))])
    );
}

#[test]
fn a_reference_shaped_like_a_path_never_reaches_a_path() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let before: BTreeSet<_> = tree(&room.path).into_keys().collect();
    for (index, reference) in ["../../escape", "/etc/passwd", "a/b", ".."]
        .into_iter()
        .enumerate()
    {
        let ballot = vote(reference, "c1", &["a", "b"]);
        assert!(ballot.ballot_ref.is_valid(), "{reference}");
        seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
        assert_eq!(room.record_names().len(), index + 1);
        assert!(room.record_file(reference).is_file());
    }
    let after: BTreeSet<_> = tree(&room.path).into_keys().collect();
    assert!(
        after
            .difference(&before)
            .all(|path| { path.parent() == Some(room.records().as_path()) })
    );
}

#[test]
fn creating_needs_the_room_the_log_actually_created_and_never_adopts_a_store() {
    let root = tempfile::tempdir().unwrap();
    let path = fs::canonicalize(root.path()).unwrap().join("session");
    fs::create_dir(&path).unwrap();
    GroupEventLog::create(&path).unwrap();
    assert!(matches!(
        GroupBallotCoordinator::create(&path, room_id()),
        Err(GroupBallotError::Rejected(Rejection::RoomNotCreated))
    ));
    assert!(!path.join("group/ballots").exists());

    let room = Room::voting();
    assert!(matches!(
        GroupBallotCoordinator::create(&room.path, GroupRoomId::new("other")),
        Err(GroupBallotError::Source(_))
    ));
    assert!(!room.ballots().exists());
    assert!(matches!(
        GroupBallotCoordinator::open_existing(&room.path, room_id()),
        Err(GroupBallotError::StoreMissing)
    ));
    assert!(!room.ballots().exists(), "opening creates nothing");

    drop(room.store());
    let before = tree(&room.ballots());
    assert!(matches!(
        GroupBallotCoordinator::create(&room.path, room_id()),
        Err(GroupBallotError::StoreExists)
    ));
    assert!(matches!(
        GroupBallotCoordinator::open_existing(&room.path, GroupRoomId::new("other")),
        Err(GroupBallotError::ForeignStore(_))
    ));
    assert_eq!(tree(&room.ballots()), before);
}

// --- Immutability and retries -----------------------------------------------------------

#[test]
fn an_exact_repeat_writes_again_and_keeps_the_prior_entry() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let ballot = vote("r1", "c1", &["a", "b"]);
    seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    let path = room.record_file("r1");
    let first = fs::metadata(&path).unwrap().ino();
    let bytes = fs::read(&path).unwrap();

    let report = seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    assert_eq!(outcomes(&report), [Outcome::Reestablished]);

    // A fresh write, not a rename of the old file back or a sync of the old inode.
    assert_ne!(fs::metadata(&path).unwrap().ino(), first);
    assert_eq!(fs::read(&path).unwrap(), bytes);
    let retained = room.retained_file("r1", 1);
    assert_eq!(fs::metadata(&retained).unwrap().ino(), first);
    assert_eq!(fs::read(&retained).unwrap(), bytes);
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::Orphan
    );
}

#[test]
fn reusing_a_reference_with_any_other_content_is_a_conflict_and_changes_nothing() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    room.start("c2", "m1");
    room.start("c3", "m2");
    let original = vote("r1", "c1", &["a", "b"]);
    seal_ready(&mut store, "c1", std::slice::from_ref(&original));
    let before = tree(&room.records());

    let mut other_reason = original.clone();
    other_reason.ballot.reason = "another reason".into();
    let mut other_decision = record("r1", "c1", "m1", "d2", rank(&["x", "y", "z"]));
    other_decision.ballot.reason = REASON.into();
    let attempts = [
        ("c1", vote("r1", "c1", &["b", "a"])),
        ("c1", other_reason),
        ("c1", other_decision),
        (
            "c1",
            record("r1", "c1", "m1", "d1", BallotChoice::Abstain {}),
        ),
        ("c2", vote("r1", "c2", &["a", "b"])),
        ("c3", record("r1", "c3", "m2", "d1", rank(&["a", "b"]))),
    ];
    for (id, attempt) in attempts {
        let report = store
            .seal_call_ballots(&call(id), std::slice::from_ref(&attempt))
            .unwrap();
        assert_eq!(outcomes(&report), [Outcome::Conflict]);
        assert_eq!(report.disposition(), GroupBallotSealDisposition::Incomplete);
        assert_eq!(report.settlement_receipts(), None);
        assert_eq!(
            store.reconcile_record(&attempt).unwrap(),
            GroupBallotReconciliation::Conflict
        );
    }
    assert_eq!(tree(&room.records()), before);
}

#[test]
fn a_partial_batch_reports_each_reference_and_issues_no_receipts() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    room.start("c2", "m1");
    let taken = record("r2", "c2", "m1", "d2", rank(&["x", "y", "z"]));
    seal_ready(&mut store, "c2", std::slice::from_ref(&taken));
    let taken_bytes = fs::read(room.record_file("r2")).unwrap();

    let batch = [
        vote("r1", "c1", &["a", "b"]),
        record("r2", "c1", "m1", "d2", rank(&["z", "y", "x"])),
    ];
    let report = store.seal_call_ballots(&call("c1"), &batch).unwrap();
    assert_eq!(outcomes(&report), [Outcome::Written, Outcome::Conflict]);
    assert_eq!(report.disposition(), GroupBallotSealDisposition::Incomplete);
    assert_eq!(report.settlement_receipts(), None);
    assert_eq!(report.source_sequence(), None);
    assert!(room.record_file("r1").is_file(), "what was written stays");
    assert_eq!(fs::read(room.record_file("r2")).unwrap(), taken_bytes);
    assert_eq!(
        store.reconcile_record(&batch[0]).unwrap(),
        GroupBallotReconciliation::Orphan
    );
    assert!(prepared(&mut store).is_empty());
}

#[test]
fn a_batch_stops_at_the_first_failure_and_names_what_it_did_not_attempt() {
    let mut room = Room::from_script({
        let mut script = Script::new();
        script.phase(GroupPhase::ListingDecisions);
        script.call(
            "list",
            "m1",
            Purpose::ListDecisions {},
            decision_list(vec![
                draft("d1", 1, &["a", "b"]),
                draft("d2", 1, &["x", "y"]),
                draft("d3", 1, &["p", "q"]),
            ]),
        );
        script.phase(GroupPhase::Voting);
        script.ok(script.voting_open(1, &["m1", "m2"], &[("d1", 1), ("d2", 1), ("d3", 1)]));
        script
    });
    let mut store = room.store();
    room.start("c1", "m1");
    fs::create_dir(room.record_file("r2")).unwrap();

    let batch = [
        vote("r1", "c1", &["a", "b"]),
        record("r2", "c1", "m1", "d2", rank(&["x", "y"])),
        record("r3", "c1", "m1", "d3", rank(&["p", "q"])),
    ];
    let report = store.seal_call_ballots(&call("c1"), &batch).unwrap();
    assert_eq!(
        outcomes(&report),
        [
            Outcome::Written,
            Outcome::Unresolved(Unresolved::UnsafeEntry),
            Outcome::NotAttempted
        ]
    );
    assert_eq!(report.settlement_receipts(), None);
    assert!(!room.record_file("r3").exists());
}

#[test]
fn retained_copies_are_bounded_and_running_out_is_explicit() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let ballot = vote("r1", "c1", &["a", "b"]);
    seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    for _ in 0..MAX_RETAINED_BALLOT_COPIES {
        let report = seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
        assert_eq!(outcomes(&report), [Outcome::Reestablished]);
    }
    let before = tree(&room.records());
    let report = store
        .seal_call_ballots(&call("c1"), std::slice::from_ref(&ballot))
        .unwrap();
    assert_eq!(
        outcomes(&report),
        [Outcome::Unresolved(Unresolved::RetentionExhausted)]
    );
    assert_eq!(report.settlement_receipts(), None);
    assert_eq!(tree(&room.records()), before);
}

#[test]
fn an_oversized_record_is_refused_before_anything_is_written() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let mut large = vote("r2", "c1", &["a", "b"]);
    large.ballot.reason = "x".repeat(MAX_GROUP_BALLOT_RECORD_BYTES);
    assert_eq!(
        rejected(store.seal_call_ballots(&call("c1"), &[large])),
        Rejection::RecordTooLarge
    );
    assert!(room.record_names().is_empty());
}

// --- Lost acknowledgements --------------------------------------------------------------

fn fail_next_records_sync(room: &Room) {
    PrivateDirectory::open_existing(&room.records())
        .unwrap()
        .inject_pre_sync_failure_once()
        .unwrap();
}

#[test]
fn a_failed_directory_sync_is_neither_success_nor_absence_until_written_again() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let ballot = vote("r1", "c1", &["a", "b"]);

    fail_next_records_sync(&room);
    let report = store
        .seal_call_ballots(&call("c1"), std::slice::from_ref(&ballot))
        .unwrap();
    assert_eq!(
        outcomes(&report),
        [Outcome::Unresolved(Unresolved::DurabilityUnconfirmed)]
    );
    assert_eq!(report.settlement_receipts(), None);

    // The bytes are there, and that is exactly not enough.
    assert!(room.record_file("r1").is_file());
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::Orphan
    );

    let report = seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    assert_eq!(outcomes(&report), [Outcome::Reestablished]);
    assert!(room.retained_file("r1", 1).is_file());
    room.settle("c1", report.settlement_receipts().unwrap());
    assert!(prepared(&mut store) == [ballot]);
}

#[test]
fn a_failed_sync_while_writing_again_restores_the_entry_and_claims_nothing() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let ballot = vote("r1", "c1", &["a", "b"]);
    seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    let bytes = fs::read(room.record_file("r1")).unwrap();

    fail_next_records_sync(&room);
    let report = store
        .seal_call_ballots(&call("c1"), std::slice::from_ref(&ballot))
        .unwrap();
    assert_eq!(
        outcomes(&report),
        [Outcome::Unresolved(Unresolved::DurabilityUnconfirmed)]
    );
    assert_eq!(fs::read(room.record_file("r1")).unwrap(), bytes);
    assert!(!room.retained_file("r1", 1).exists());

    let report = seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    assert_eq!(outcomes(&report), [Outcome::Reestablished]);
}

// --- Orphans and public receipts --------------------------------------------------------

#[test]
fn a_record_is_an_orphan_until_its_settlement_commits() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let ballot = vote("r1", "c1", &["a", "b"]);
    seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));

    assert!(prepared(&mut store).is_empty(), "a file is not a vote");
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::Orphan
    );
    assert!(
        room.script
            .projection
            .ballot_receipt(&ballot.ballot_ref)
            .is_none()
    );

    room.settle("c1", &receipts(std::slice::from_ref(&ballot)));
    assert!(prepared(&mut store) == [ballot]);
}

#[test]
fn a_failed_call_leaves_an_orphan_that_does_not_reserve_the_members_slot() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let abandoned = vote("r1", "c1", &["a", "b"]);
    seal_ready(&mut store, "c1", std::slice::from_ref(&abandoned));
    room.fail("c1", GroupCallOutcome::Timeout);

    // The settled call takes no more writes, and its orphan stays where it is.
    assert_eq!(
        rejected(store.seal_call_ballots(&call("c1"), std::slice::from_ref(&abandoned))),
        Rejection::CallAlreadySettled
    );
    assert!(room.record_file("r1").is_file());

    room.start("c2", "m1");
    let retry = vote("r2", "c2", &["b", "a"]);
    seal_ready(&mut store, "c2", std::slice::from_ref(&retry));
    room.settle("c2", &receipts(std::slice::from_ref(&retry)));

    assert!(prepared(&mut store) == [retry], "only the receipt counts");
    assert_eq!(
        store.reconcile_record(&abandoned).unwrap(),
        GroupBallotReconciliation::Orphan
    );
}

#[test]
fn an_accepted_slot_refuses_a_second_ballot_for_that_member_and_decision() {
    let (mut room, mut store, ballot) = accepted_room();
    room.start("c2", "m1");
    let second = vote("r2", "c2", &["b", "a"]);
    assert_eq!(
        rejected(store.seal_call_ballots(&call("c2"), &[second])),
        Rejection::SlotAccepted
    );
    let same_reference = vote("r1", "c2", &["a", "b"]);
    assert_eq!(
        rejected(store.seal_call_ballots(&call("c2"), &[same_reference])),
        Rejection::ReferenceAccepted
    );
    assert!(prepared(&mut store) == [ballot]);
}

/// A complete row with no checkpoint: bytes only, as a writer that died would leave them.
fn append_unconfirmed(room: &Room, row: &GroupEventEnvelope) {
    let mut file = fs::OpenOptions::new()
        .append(true)
        .open(room.group().join("events.jsonl"))
        .unwrap();
    file.write_all(&serde_json::to_vec(row).unwrap()).unwrap();
    file.write_all(b"\n").unwrap();
}

#[test]
fn an_unconfirmed_settlement_is_not_a_receipt() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let ballot = vote("r1", "c1", &["a", "b"]);
    seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));

    let settled = room
        .script
        .submitted("c1", sealed(receipts(std::slice::from_ref(&ballot))));
    append_unconfirmed(&room, &room.script.envelope(Event::CallSettled(settled)));

    assert!(matches!(
        store.prepare_accepted_ballots(1),
        Err(GroupBallotError::Rejected(Rejection::PublicLogUnresolved))
    ));
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::Indeterminate,
        "the row may still commit, and this is not proof either way"
    );
    assert_eq!(
        rejected(store.seal_call_ballots(&call("c1"), std::slice::from_ref(&ballot))),
        Rejection::PublicLogUnresolved
    );
}

#[test]
fn unsupported_public_rows_stop_every_answer_that_depends_on_a_miss() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let ballot = vote("r1", "c1", &["a", "b"]);
    seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    let row = unknown_row(room.script.next());
    commit_raw_row(&room, &row);

    assert_eq!(
        rejected(store.seal_call_ballots(&call("c1"), std::slice::from_ref(&ballot))),
        Rejection::PublicLogUnresolved
    );
    assert!(matches!(
        store.prepare_accepted_ballots(1),
        Err(GroupBallotError::Rejected(Rejection::PublicLogUnresolved))
    ));
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::Indeterminate
    );
}

/// Stands in for a writer of a later build that follows the same commit protocol.
fn commit_raw_row(room: &Room, row: &[u8]) {
    let mut file = fs::OpenOptions::new()
        .append(true)
        .open(room.group().join("events.jsonl"))
        .unwrap();
    file.write_all(row).unwrap();
    file.write_all(b"\n").unwrap();
    let path = room.group().join("events.commit");
    let mut control: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let prefix = &mut control["prefix"];
    let mut chain = Sha256::new();
    chain.update(prefix["chainSha256"].as_str().unwrap().as_bytes());
    chain.update(row);
    prefix["chainSha256"] = json!(format!("{:x}", chain.finalize()));
    prefix["sequence"] = json!(prefix["sequence"].as_u64().unwrap() + 1);
    prefix["length"] = json!(prefix["length"].as_u64().unwrap() + row.len() as u64 + 1);
    fs::write(&path, serde_json::to_vec(&control).unwrap()).unwrap();
}

// --- A known receipt is not current status ----------------------------------------------

fn append_fragment(room: &Room) {
    let mut file = fs::OpenOptions::new()
        .append(true)
        .open(room.group().join("events.jsonl"))
        .unwrap();
    file.write_all(b"{\"schemaVersion\":1").unwrap();
}

/// Every way the public log can stop proving what its later rows did.
fn unresolved_states() -> [(&'static str, StoreChange); 4] {
    [
        ("future version", |room| {
            commit_raw_row(room, &future_row(room.script.next()));
        }),
        ("unknown kind", |room| {
            commit_raw_row(room, &unknown_row(room.script.next()));
        }),
        ("unconfirmed suffix", |room| {
            let row = room.script.envelope(Event::Paused(Paused {
                reason: PauseReason::User,
            }));
            append_unconfirmed(room, &row);
        }),
        ("torn tail", append_fragment),
    ]
}

fn unconfirmed(settled_sequence: u64, voided: Option<u64>) -> GroupBallotReconciliation {
    GroupBallotReconciliation::AcceptedUnconfirmed {
        settled_sequence,
        known_voided_sequence: voided,
    }
}

fn assert_nothing_can_act(store: &mut GroupBallotCoordinator, ballot: &PrivateBallotRecord) {
    assert!(matches!(
        store.prepare_accepted_ballots(1),
        Err(GroupBallotError::Rejected(Rejection::PublicLogUnresolved))
    ));
    assert_eq!(
        rejected(store.seal_call_ballots(&ballot.call_id, std::slice::from_ref(ballot))),
        Rejection::PublicLogUnresolved,
        "nothing offers a retry that could duplicate the vote"
    );
}

#[test]
fn a_private_vote_goes_from_orphan_to_accepted_to_unconfirmed_on_a_future_row() {
    // The reported history: orphan, successful settlement, then a future writer's valid row.
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let ballot = vote("r1", "c1", &["a", "b"]);
    seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::Orphan
    );

    room.settle("c1", &[ballot.receipt()]);
    let settled = room.script.last();
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::Accepted {
            settled_sequence: settled
        }
    );

    commit_raw_row(&room, &future_row(settled + 1));
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        unconfirmed(settled, None)
    );
    assert_nothing_can_act(&mut store, &ballot);
}

#[test]
fn a_known_receipt_never_claims_current_acceptance_while_the_log_is_unresolved() {
    for (label, obscure) in unresolved_states() {
        let (room, mut store, ballot) = accepted_room();
        let settled = room.script.last();
        assert_eq!(
            store.reconcile_record(&ballot).unwrap(),
            GroupBallotReconciliation::Accepted {
                settled_sequence: settled
            },
            "{label}"
        );
        obscure(&room);
        assert_eq!(
            store.reconcile_record(&ballot).unwrap(),
            unconfirmed(settled, None),
            "{label}"
        );
        assert_nothing_can_act(&mut store, &ballot);

        // A new handle reaches the same answer from a cold replay.
        assert_eq!(
            room.reopen().reconcile_record(&ballot).unwrap(),
            unconfirmed(settled, None),
            "{label}"
        );
    }
}

#[test]
fn a_known_void_is_kept_but_not_stated_as_the_final_status_while_the_log_is_unresolved() {
    for (label, obscure) in unresolved_states() {
        let (mut room, mut store, ballot) = accepted_room();
        let settled = room.script.last();
        room.ok(Event::VotingVoided(VotingVoided {
            ballot_revision: 1,
            reason: VotingVoidReason::UserAbandoned,
        }));
        let voided = room.script.last();
        assert_eq!(
            store.reconcile_record(&ballot).unwrap(),
            GroupBallotReconciliation::Voided {
                settled_sequence: settled,
                voided_sequence: voided
            },
            "{label}"
        );
        obscure(&room);
        assert_eq!(
            store.reconcile_record(&ballot).unwrap(),
            unconfirmed(settled, Some(voided)),
            "{label}"
        );
    }
}

#[test]
fn an_unresolved_log_does_not_soften_any_failure_of_a_known_receipt() {
    for (label, obscure) in unresolved_states() {
        // Other content under the accepted reference.
        let (room, mut store, _) = accepted_room();
        obscure(&room);
        assert_eq!(
            store
                .reconcile_record(&vote("r1", "c1", &["b", "a"]))
                .unwrap(),
            GroupBallotReconciliation::Conflict,
            "{label}"
        );

        // A public receipt that disagrees with the exact private record.
        let mut room = Room::voting();
        let mut store = room.store();
        room.start("c1", "m1");
        let ballot = vote("r1", "c1", &["a", "b"]);
        seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
        let mut other_decision = ballot.receipt();
        other_decision.decision_id = decision_id("d2");
        room.settle("c1", &[other_decision]);
        obscure(&room);
        assert_eq!(
            store.reconcile_record(&ballot).unwrap(),
            GroupBallotReconciliation::Conflict,
            "{label}"
        );

        // A damaged record, and one that is gone.
        let (room, mut store, ballot) = accepted_room();
        obscure(&room);
        let path = room.record_file("r1");
        fs::write(&path, b"{\"version\":1").unwrap();
        assert_eq!(
            store.reconcile_record(&ballot).unwrap(),
            GroupBallotReconciliation::Unreadable(Problem::Corrupt),
            "{label}"
        );
        fs::remove_file(&path).unwrap();
        assert_eq!(
            store.reconcile_record(&ballot).unwrap(),
            GroupBallotReconciliation::Unreadable(Problem::Missing),
            "{label}"
        );
    }
}

#[test]
fn a_settlement_after_the_understood_rows_is_not_known_to_exist() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let ballot = vote("r1", "c1", &["a", "b"]);
    seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    let settled = room
        .script
        .submitted("c1", sealed(receipts(std::slice::from_ref(&ballot))));
    let row = room.script.envelope(Event::CallSettled(settled));
    commit_raw_row(&room, &future_row(row.sequence()));
    let later = GroupEventEnvelope::new(row.sequence() + 1, 1, row.known_event().unwrap().clone());
    commit_raw_row(&room, &serde_json::to_vec(&later.unwrap()).unwrap());

    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::Indeterminate,
        "the projection froze before this row, so it holds no receipt"
    );
}

#[test]
fn the_unconfirmed_answer_shows_positions_and_nothing_else() {
    let (room, mut store, ballot) = accepted_room();
    let settled = room.script.last();
    let envelope: Value =
        serde_json::from_slice(&fs::read(room.record_file("r1")).unwrap()).unwrap();
    commit_raw_row(&room, &future_row(settled + 1));

    let rendered = format!("{:?}", store.reconcile_record(&ballot).unwrap());
    assert_eq!(
        rendered,
        format!(
            "AcceptedUnconfirmed {{ settled_sequence: {settled}, known_voided_sequence: None }}"
        )
    );
    assert!(!rendered.contains(envelope["recordSha256"].as_str().unwrap()));
    assert!(!rendered.contains(REASON));
}

// --- Competing writers ------------------------------------------------------------------

fn race(room: &Room, ballots: [(GroupCallId, PrivateBallotRecord); 2]) -> Vec<Outcome> {
    let barrier = Arc::new(Barrier::new(2));
    let writers: Vec<_> = ballots
        .into_iter()
        .map(|(id, ballot)| {
            let path = room.path.clone();
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                let mut store = GroupBallotCoordinator::open_existing(&path, room_id()).unwrap();
                barrier.wait();
                let report = store.seal_call_ballots(&id, &[ballot]).unwrap();
                outcomes(&report)[0]
            })
        })
        .collect();
    writers
        .into_iter()
        .map(|writer| writer.join().unwrap())
        .collect()
}

#[test]
fn two_writers_with_different_content_for_a_reference_leave_exactly_one_record() {
    let mut room = Room::voting();
    drop(room.store());
    room.start("c1", "m1");
    room.start("c2", "m1");
    let first = vote("r1", "c1", &["a", "b"]);
    let second = vote("r1", "c2", &["b", "a"]);
    let mut results = race(
        &room,
        [(call("c1"), first.clone()), (call("c2"), second.clone())],
    );
    results.sort_by_key(|outcome| *outcome != Outcome::Written);
    assert_eq!(results, [Outcome::Written, Outcome::Conflict]);

    let mut store = room.reopen();
    let answers = [
        store.reconcile_record(&first).unwrap(),
        store.reconcile_record(&second).unwrap(),
    ];
    assert_eq!(
        answers
            .iter()
            .filter(|answer| **answer == GroupBallotReconciliation::Orphan)
            .count(),
        1
    );
    assert_eq!(room.record_names().len(), 1);
}

#[test]
fn two_writers_with_the_same_record_both_end_durable() {
    let mut room = Room::voting();
    drop(room.store());
    room.start("c1", "m1");
    let ballot = vote("r1", "c1", &["a", "b"]);
    let mut results = race(
        &room,
        [(call("c1"), ballot.clone()), (call("c1"), ballot.clone())],
    );
    results.sort_by_key(|outcome| *outcome != Outcome::Written);
    assert_eq!(results, [Outcome::Written, Outcome::Reestablished]);
    room.settle("c1", &receipts(std::slice::from_ref(&ballot)));
    assert!(prepared(&mut room.reopen()) == [ballot]);
}

#[test]
fn two_writers_for_one_slot_are_settled_by_the_public_log_alone() {
    let mut room = Room::voting();
    drop(room.store());
    room.start("c1", "m1");
    room.start("c2", "m1");
    let first = vote("r1", "c1", &["a", "b"]);
    let second = vote("r2", "c2", &["b", "a"]);
    let results = race(
        &room,
        [(call("c1"), first.clone()), (call("c2"), second.clone())],
    );
    assert_eq!(results, [Outcome::Written, Outcome::Written]);

    room.settle("c1", &receipts(std::slice::from_ref(&first)));
    assert_eq!(
        room.script
            .refuse_submission("c2", sealed(receipts(std::slice::from_ref(&second)))),
        "the member already sealed that decision"
    );
    let mut store = room.reopen();
    assert!(prepared(&mut store) == [first]);
    assert_eq!(
        store.reconcile_record(&second).unwrap(),
        GroupBallotReconciliation::Orphan
    );
}

// --- The source decides what may be sealed ----------------------------------------------

#[test]
fn a_seal_needs_the_actual_pending_ballot_call() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let seal = |store: &mut GroupBallotCoordinator, id: &str, ballot: PrivateBallotRecord| {
        rejected(store.seal_call_ballots(&call(id), &[ballot]))
    };
    let good = || vote("r1", "c1", &["a", "b"]);

    assert_eq!(seal(&mut store, "ghost", good()), Rejection::UnknownCall);
    assert_eq!(
        seal(&mut store, "list", good()),
        Rejection::CallAlreadySettled
    );
    assert_eq!(
        seal(&mut store, "c1", vote("r1", "other", &["a", "b"])),
        Rejection::WrongCall
    );
    assert_eq!(
        seal(
            &mut store,
            "c1",
            record("r1", "c1", "m2", "d1", rank(&["a", "b"]))
        ),
        Rejection::WrongMember
    );
    let mut stale_round = good();
    stale_round.ballot.ballot_revision = 2;
    assert_eq!(
        seal(&mut store, "c1", stale_round),
        Rejection::WrongRevision
    );
    let mut stale_options = good();
    stale_options.ballot.option_revision = 2;
    assert_eq!(
        seal(&mut store, "c1", stale_options),
        Rejection::DecisionNotOpened
    );
    assert_eq!(
        seal(
            &mut store,
            "c1",
            record("r1", "c1", "m1", "d9", rank(&["a", "b"]))
        ),
        Rejection::DecisionNotOpened
    );
    let mut unnamed = good();
    unnamed.ballot.reason = " ".into();
    assert_eq!(seal(&mut store, "c1", unnamed), Rejection::InvalidRecord);
    assert_eq!(
        rejected(store.seal_call_ballots(&call("c1"), &[])),
        Rejection::EmptyBatch
    );
    assert_eq!(
        rejected(store.seal_call_ballots(
            &call("c1"),
            &[
                good(),
                record("r1", "c1", "m1", "d2", rank(&["x", "y", "z"]))
            ]
        )),
        Rejection::DuplicateInBatch
    );
    assert_eq!(
        rejected(store.seal_call_ballots(&call("c1"), &[good(), vote("r2", "c1", &["b", "a"])])),
        Rejection::DuplicateInBatch
    );
    assert_eq!(
        rejected(store.seal_call_ballots(
            &call("c1"),
            &[
                good(),
                vote("r2", "c1", &["a", "b"]),
                vote("r3", "c1", &["a", "b"])
            ]
        )),
        Rejection::BatchTooLarge
    );
    assert!(
        room.record_names().is_empty(),
        "every refusal wrote nothing"
    );
}

#[test]
fn a_ranked_ballot_must_be_a_full_permutation_of_the_pinned_options() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let d2 = |choice| record("r1", "c1", "m1", "d2", choice);
    for ranking in [
        rank(&["x"]),
        rank(&["x", "y"]),
        rank(&["x", "y", "q"]),
        rank(&["x", "y", "z", "q"]),
    ] {
        assert_eq!(
            rejected(store.seal_call_ballots(&call("c1"), &[d2(ranking)])),
            Rejection::InvalidChoice
        );
    }
    assert_eq!(
        rejected(store.seal_call_ballots(&call("c1"), &[d2(rank(&["x", "x", "y"]))])),
        Rejection::InvalidRecord
    );
    assert!(room.record_names().is_empty());

    seal_ready(&mut store, "c1", &[d2(rank(&["z", "x", "y"]))]);
    let abstention = record("r2", "c1", "m1", "d1", BallotChoice::Abstain {});
    seal_ready(&mut store, "c1", &[abstention]);
}

#[test]
fn a_changed_source_refuses_a_new_seal() {
    let scenarios: [(&str, SourceChange, Rejection); 6] = [
        (
            "phase",
            |room| {
                room.script.phase(GroupPhase::Discussing);
                room.flush();
            },
            Rejection::RoundStale,
        ),
        (
            "charter",
            |room| {
                room.ok(Event::CharterRevised(CharterRevised {
                    revision: 2,
                    charter: charter("next"),
                }));
            },
            Rejection::RoundStale,
        ),
        (
            "decision edit",
            |room| {
                room.ok(Event::DecisionEdited(DecisionEdited {
                    draft: draft("d1", 2, &["a", "b"]),
                }));
            },
            Rejection::DecisionChanged,
        ),
        (
            "decision removal",
            |room| {
                room.ok(Event::DecisionRemoved(DecisionRemoved {
                    decision_id: decision_id("d2"),
                }));
            },
            Rejection::DecisionChanged,
        ),
        (
            "member",
            |room| {
                room.ok(Event::MemberRemoved(MemberRemoved {
                    member_id: member("m1"),
                }));
            },
            Rejection::MemberRemoved,
        ),
        (
            "void",
            |room| {
                room.ok(Event::VotingVoided(VotingVoided {
                    ballot_revision: 1,
                    reason: VotingVoidReason::UserAbandoned,
                }));
            },
            Rejection::RoundNotOpen,
        ),
    ];
    for (label, change, expected) in scenarios {
        let mut room = Room::voting();
        let mut store = room.store();
        room.start("c1", "m1");
        change(&mut room);
        assert_eq!(
            rejected(store.seal_call_ballots(&call("c1"), &[vote("r1", "c1", &["a", "b"])])),
            expected,
            "{label}"
        );
        assert!(room.record_names().is_empty(), "{label}");
    }
}

#[test]
fn a_call_from_the_voided_round_cannot_seal_into_the_next_one() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    room.ok(Event::VotingVoided(VotingVoided {
        ballot_revision: 1,
        reason: VotingVoidReason::UserAbandoned,
    }));
    room.ok(room.script.voting_open(2, &["m1", "m2"], &[("d1", 1)]));
    assert_eq!(
        rejected(store.seal_call_ballots(&call("c1"), &[vote("r1", "c1", &["a", "b"])])),
        Rejection::RoundNotOpen
    );
}

#[test]
fn a_call_that_is_not_a_ballot_call_cannot_seal() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.script.start("summary", "m1", Purpose::Summary {});
    room.flush();
    assert_eq!(
        rejected(store.seal_call_ballots(&call("summary"), &[vote("r1", "summary", &["a", "b"])])),
        Rejection::NotBallotCall
    );
}

// --- Preparing accepted ballots ---------------------------------------------------------

#[test]
fn only_the_requested_open_round_can_be_prepared() {
    let (mut room, mut store, ballot) = accepted_room();
    assert!(matches!(
        store.prepare_accepted_ballots(9),
        Err(GroupBallotError::Rejected(Rejection::RoundUnknown))
    ));
    let settled = room.script.last();
    room.ok(Event::VotingVoided(VotingVoided {
        ballot_revision: 1,
        reason: VotingVoidReason::UserAbandoned,
    }));
    let voided = room.script.last();
    assert!(matches!(
        store.prepare_accepted_ballots(1),
        Err(GroupBallotError::Rejected(Rejection::RoundVoided))
    ));
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::Voided {
            settled_sequence: settled,
            voided_sequence: voided
        }
    );

    // The next round starts empty: a voided receipt is not carried into it.
    room.ok(room
        .script
        .voting_open(2, &["m1", "m2", "m3"], &[("d1", 1), ("d2", 1)]));
    let next = store.prepare_accepted_ballots(2).unwrap();
    assert!(next.records().is_empty());
    assert!(room.record_file("r1").is_file(), "voiding deletes nothing");
}

#[test]
fn a_round_the_room_has_left_is_stale_until_its_void_is_recorded() {
    let (mut room, mut store, _) = accepted_room();
    room.ok(Event::DecisionEdited(DecisionEdited {
        draft: draft("d1", 2, &["a", "b", "c"]),
    }));
    assert!(matches!(
        store.prepare_accepted_ballots(1),
        Err(GroupBallotError::Rejected(Rejection::DecisionChanged))
    ));
}

#[test]
fn every_accepted_receipt_of_several_calls_is_accounted_for_once_and_in_order() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    room.start("c2", "m2");
    room.start("c3", "m3");
    room.start("orphan", "m3");
    let first = [
        vote("r1", "c1", &["a", "b"]),
        record("r2", "c1", "m1", "d2", rank(&["x", "y", "z"])),
    ];
    let second = [record("r3", "c2", "m2", "d1", BallotChoice::Abstain {})];
    let failed = [record("r4", "c3", "m3", "d1", rank(&["b", "a"]))];
    let orphan = [record("r5", "orphan", "m3", "d2", rank(&["y", "x", "z"]))];
    seal_ready(&mut store, "c1", &first);
    seal_ready(&mut store, "c2", &second);
    seal_ready(&mut store, "c3", &failed);
    seal_ready(&mut store, "orphan", &orphan);
    room.settle("c2", &receipts(&second));
    room.fail("c3", GroupCallOutcome::ProviderError);
    room.settle("c1", &receipts(&first));

    let records = prepared(&mut store);
    let order: Vec<_> = records
        .iter()
        .map(|item| item.ballot_ref.as_str())
        .collect();
    assert_eq!(order, ["r3", "r1", "r2"]);
}

#[test]
fn a_missing_accepted_record_fails_and_never_becomes_a_missing_response() {
    let (room, mut store, ballot) = accepted_room();
    fs::remove_file(room.record_file("r1")).unwrap();
    assert_eq!(prepare_problem(&mut store, "r1"), Problem::Missing);
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::Unreadable(Problem::Missing)
    );
}

#[test]
fn a_damaged_accepted_record_fails_explicitly() {
    let cases: [(RecordDamage, Problem); 7] = [
        (|path| fs::write(path, b"").unwrap(), Problem::Corrupt),
        (
            |path| {
                let bytes = fs::read(path).unwrap();
                fs::write(path, &bytes[..bytes.len() / 2]).unwrap();
            },
            Problem::Corrupt,
        ),
        (
            // Still valid JSON and a valid ballot, with the vote changed.
            |path| {
                edit_record(path, |envelope| {
                    envelope["record"]["ballot"]["choice"]["ranking"] = json!(["b", "a"]);
                });
            },
            Problem::Corrupt,
        ),
        (
            |path| {
                let mut bytes = fs::read(path).unwrap();
                bytes.push(b' ');
                fs::write(path, bytes).unwrap();
            },
            Problem::Corrupt,
        ),
        (
            |path| edit_record(path, |envelope| envelope["version"] = json!(2)),
            Problem::UnsupportedVersion,
        ),
        (
            |path| {
                edit_record(path, |envelope| {
                    envelope["record"]["schemaVersion"] = json!(9)
                })
            },
            Problem::UnsupportedVersion,
        ),
        (
            |path| fs::write(path, vec![b' '; MAX_GROUP_BALLOT_RECORD_BYTES + 1]).unwrap(),
            Problem::Oversized,
        ),
    ];
    for (damage, expected) in cases {
        let (room, mut store, _) = accepted_room();
        damage(&room.record_file("r1"));
        let before = fs::read(room.record_file("r1")).unwrap();
        assert_eq!(prepare_problem(&mut store, "r1"), expected);
        assert_eq!(fs::read(room.record_file("r1")).unwrap(), before);
    }
}

#[test]
fn a_record_copied_from_another_room_authorizes_nothing_here() {
    let (victim, mut store, ballot) = accepted_room();
    let (other, _, _) = accepted_room();
    let path = victim.record_file("r1");
    let foreign_bytes = fs::read(other.record_file("r1")).unwrap();
    fs::remove_file(&path).unwrap();
    fs::write(&path, &foreign_bytes).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();

    assert_eq!(prepare_problem(&mut store, "r1"), Problem::ForeignStore);
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::Unreadable(Problem::ForeignStore)
    );
}

#[test]
fn a_foreign_entry_blocks_a_seal_and_stays_in_place() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let (other, _, _) = accepted_room();
    let path = room.record_file("r1");
    fs::write(&path, fs::read(other.record_file("r1")).unwrap()).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    let before = tree(&room.records());

    let report = store
        .seal_call_ballots(&call("c1"), &[vote("r1", "c1", &["a", "b"])])
        .unwrap();
    assert_eq!(
        outcomes(&report),
        [Outcome::Unresolved(Unresolved::ForeignEntry)]
    );
    assert_eq!(tree(&room.records()), before);
}

#[test]
fn a_store_moved_or_copied_to_another_room_does_not_open_there() {
    let (victim, _, _) = accepted_room();
    let target = Room::voting();
    fs::rename(victim.ballots(), target.ballots()).unwrap();
    assert!(matches!(
        GroupBallotCoordinator::open_existing(&target.path, room_id()),
        Err(GroupBallotError::ForeignStore(_))
    ));
    assert!(target.ballots().join("store.json").is_file());
}

#[test]
fn a_record_swapped_with_another_reference_of_the_same_store_is_refused() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let ballots = [
        vote("r1", "c1", &["a", "b"]),
        record("r2", "c1", "m1", "d2", rank(&["x", "y", "z"])),
    ];
    seal_ready(&mut store, "c1", &ballots);
    room.settle("c1", &receipts(&ballots));
    let swap = room.records().join("swap");
    fs::rename(room.record_file("r1"), &swap).unwrap();
    fs::rename(room.record_file("r2"), room.record_file("r1")).unwrap();
    fs::rename(&swap, room.record_file("r2")).unwrap();
    assert_eq!(prepare_problem(&mut store, "r1"), Problem::WrongReference);
}

#[test]
fn a_private_record_must_agree_with_its_public_receipt() {
    // The fold cannot see the private side, so a settlement for different facts commits.
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    room.start("c2", "m1");
    let ballot = vote("r1", "c1", &["a", "b"]);
    seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    let mut wrong_decision = ballot.receipt();
    wrong_decision.decision_id = decision_id("d2");
    room.settle("c1", &[wrong_decision]);
    assert_eq!(prepare_problem(&mut store, "r1"), Problem::ReceiptMismatch);

    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    room.start("c2", "m1");
    let ballot = vote("r1", "c1", &["a", "b"]);
    seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    room.settle("c2", &[ballot.receipt()]);
    assert_eq!(prepare_problem(&mut store, "r1"), Problem::CallMismatch);
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::Conflict
    );
}

#[test]
fn a_retained_copy_resolves_a_record_whose_name_is_gone() {
    let (room, mut store, ballot) = accepted_room();
    fs::rename(room.record_file("r1"), room.retained_file("r1", 1)).unwrap();
    assert!(prepared(&mut store) == [ballot.clone()]);
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::Accepted {
            settled_sequence: room.script.last()
        }
    );
    assert!(!room.record_file("r1").exists(), "reads repair nothing");
}

#[test]
fn retained_copies_that_disagree_are_ambiguous_and_are_not_chosen_between() {
    // Both copies are valid records of this store for this reference, with different votes.
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let accepted = vote("r1", "c1", &["a", "b"]);
    seal_ready(&mut store, "c1", &[vote("r1", "c1", &["b", "a"])]);
    fs::rename(room.record_file("r1"), room.retained_file("r1", 2)).unwrap();
    seal_ready(&mut store, "c1", std::slice::from_ref(&accepted));
    fs::rename(room.record_file("r1"), room.retained_file("r1", 1)).unwrap();
    room.settle("c1", &[accepted.receipt()]);
    let before = tree(&room.records());

    assert_eq!(prepare_problem(&mut store, "r1"), Problem::Ambiguous);
    assert_eq!(
        store.reconcile_record(&accepted).unwrap(),
        GroupBallotReconciliation::Unreadable(Problem::Ambiguous)
    );
    assert_eq!(tree(&room.records()), before);
}

#[test]
fn a_damaged_retained_copy_is_not_skipped_over() {
    let (room, mut store, _) = accepted_room();
    fs::rename(room.record_file("r1"), room.retained_file("r1", 1)).unwrap();
    let mut bytes = fs::read(room.retained_file("r1", 1)).unwrap();
    bytes.push(b' ');
    fs::write(room.retained_file("r1", 2), &bytes).unwrap();
    fs::set_permissions(
        room.retained_file("r1", 2),
        fs::Permissions::from_mode(0o600),
    )
    .unwrap();
    assert_eq!(prepare_problem(&mut store, "r1"), Problem::Corrupt);
}

// --- Unsafe entries ---------------------------------------------------------------------

/// Plants `entry` at the reference and checks that a seal and a prepare both refuse it.
fn assert_unsafe_entry(plant: fn(&Room, &Path)) {
    let (mut room, mut store, _) = accepted_room();
    let path = room.record_file("r1");
    fs::rename(&path, room.records().join("moved-aside")).unwrap();
    plant(&room, &path);
    assert_eq!(prepare_problem(&mut store, "r1"), Problem::UnsafeEntry);

    room.start("c2", "m2");
    let planted = room.record_file("r2");
    plant(&room, &planted);
    let before = tree(&room.records());
    let report = store
        .seal_call_ballots(
            &call("c2"),
            &[record("r2", "c2", "m2", "d1", rank(&["a", "b"]))],
        )
        .unwrap();
    assert_eq!(
        outcomes(&report),
        [Outcome::Unresolved(Unresolved::UnsafeEntry)]
    );
    assert_eq!(report.settlement_receipts(), None);
    assert_eq!(tree(&room.records()), before);
}

#[test]
fn a_symlink_at_a_record_name_is_refused_and_not_followed() {
    assert_unsafe_entry(|room, path| symlink(room.records().join("moved-aside"), path).unwrap());
}

#[test]
fn a_dangling_symlink_at_a_record_name_is_not_an_absent_record() {
    assert_unsafe_entry(|room, path| symlink(room.path.join("nowhere"), path).unwrap());
}

#[test]
fn a_hard_link_alias_is_refused_and_both_names_survive() {
    assert_unsafe_entry(|room, path| {
        let aside = room.records().join("moved-aside");
        fs::hard_link(aside, path).unwrap();
    });
}

#[test]
fn a_directory_at_a_record_name_is_refused() {
    assert_unsafe_entry(|_, path| fs::create_dir(path).unwrap());
}

#[test]
fn a_fifo_at_a_record_name_is_refused_without_blocking() {
    assert_unsafe_entry(|_, path| {
        let path = std::ffi::CString::new(path.to_str().unwrap()).unwrap();
        // SAFETY: a valid NUL-terminated path inside this test's owned directory.
        assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
    });
}

#[test]
fn a_record_with_host_permissions_can_be_read_without_changing_its_mode() {
    let (room, mut store, ballot) = accepted_room();
    let path = room.record_file("r1");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
    assert!(prepared(&mut store) == [ballot]);
    assert_eq!(fs::metadata(&path).unwrap().mode() & 0o777, 0o640);
}

#[test]
fn a_leftover_hard_link_from_an_interrupted_publication_stays_unresolved_and_preserved() {
    // Not a real death: the window between the link and the unlink has no hook, so this
    // builds the state such a death leaves. Its temporary name cannot be derived.
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let ballot = vote("r1", "c1", &["a", "b"]);
    seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));
    let leftover = room
        .records()
        .join(format!(".{}.ballot.1.1.tmp", digest_of("r1")));
    fs::hard_link(room.record_file("r1"), &leftover).unwrap();
    let before = tree(&room.records());

    let report = store
        .seal_call_ballots(&call("c1"), std::slice::from_ref(&ballot))
        .unwrap();
    assert_eq!(
        outcomes(&report),
        [Outcome::Unresolved(Unresolved::UnsafeEntry)]
    );
    assert_eq!(
        store.reconcile_record(&ballot).unwrap(),
        GroupBallotReconciliation::Unreadable(Problem::UnsafeEntry)
    );
    assert_eq!(tree(&room.records()), before);

    // The way out is a new attempt under a new reference, not cleaning up by guesswork.
    let retry = vote("r2", "c1", &["a", "b"]);
    seal_ready(&mut store, "c1", std::slice::from_ref(&retry));
    assert!(leftover.is_file());
}

#[test]
fn unsafe_store_directories_are_refused_and_not_repaired() {
    let (room, store, _) = accepted_room();
    drop(store);
    let directory = room.records();
    fs::set_permissions(&directory, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(GroupBallotCoordinator::open_existing(&room.path, room_id()).is_ok());
    assert_eq!(fs::metadata(&directory).unwrap().mode() & 0o777, 0o755);

    let aside = room.group().join("aside");
    fs::rename(room.ballots(), &aside).unwrap();
    symlink(&aside, room.ballots()).unwrap();
    assert!(matches!(
        GroupBallotCoordinator::open_existing(&room.path, room_id()),
        Err(GroupBallotError::InvalidStore(_))
    ));
    assert!(fs::symlink_metadata(room.ballots()).unwrap().is_symlink());
}

#[test]
fn a_lock_or_manifest_that_is_not_a_safe_file_stops_opening() {
    for name in ["store.lock", "store.json"] {
        let (room, store, _) = accepted_room();
        drop(store);
        let path = room.ballots().join(name);
        let alias = room.ballots().join("alias");
        fs::hard_link(&path, &alias).unwrap();
        assert!(matches!(
            GroupBallotCoordinator::open_existing(&room.path, room_id()),
            Err(GroupBallotError::InvalidStore(_))
        ));
        fs::remove_file(&alias).unwrap();
        fs::remove_file(&path).unwrap();
        assert!(matches!(
            GroupBallotCoordinator::open_existing(&room.path, room_id()),
            Err(GroupBallotError::InvalidStore(_))
        ));
        assert!(!path.exists(), "opening never recreates {name}");
    }
}

#[test]
fn an_unknown_or_future_manifest_is_refused() {
    let (room, store, _) = accepted_room();
    drop(store);
    let path = room.ballots().join("store.json");
    let original = fs::read(&path).unwrap();
    let mut manifest: Value = serde_json::from_slice(&original).unwrap();
    manifest["version"] = json!(2);
    fs::write(&path, serde_json::to_vec(&manifest).unwrap()).unwrap();
    assert!(matches!(
        GroupBallotCoordinator::open_existing(&room.path, room_id()),
        Err(GroupBallotError::InvalidStore(
            "the manifest version is unsupported"
        ))
    ));
    fs::write(&path, b"not json").unwrap();
    assert!(matches!(
        GroupBallotCoordinator::open_existing(&room.path, room_id()),
        Err(GroupBallotError::InvalidStore("the manifest is malformed"))
    ));
    let mut manifest: Value = serde_json::from_slice(&original).unwrap();
    manifest["ballotsIdentity"] = json!("unix:0:0");
    fs::write(&path, serde_json::to_vec(&manifest).unwrap()).unwrap();
    assert!(matches!(
        GroupBallotCoordinator::open_existing(&room.path, room_id()),
        Err(GroupBallotError::ForeignStore(_))
    ));
}

// --- A changed namespace ----------------------------------------------------------------

fn assert_stale(store: &mut GroupBallotCoordinator, ballot: &PrivateBallotRecord) {
    let result = store.seal_call_ballots(&ballot.call_id, std::slice::from_ref(ballot));
    assert!(
        matches!(result, Err(GroupBallotError::Stale { .. })),
        "{result:?}"
    );
    assert!(matches!(
        store.prepare_accepted_ballots(1),
        Err(GroupBallotError::Stale { .. })
    ));
    assert!(matches!(
        store.reconcile_record(ballot),
        Err(GroupBallotError::Stale { .. })
    ));
}

#[test]
fn a_deleted_session_stays_deleted() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let ballot = vote("r1", "c1", &["a", "b"]);
    fs::remove_dir_all(&room.path).unwrap();

    assert_stale(&mut store, &ballot);
    assert!(!room.path.exists(), "nothing recreated a deleted parent");
    assert!(matches!(
        GroupBallotCoordinator::open_existing(&room.path, room_id()),
        Err(GroupBallotError::Source(_))
    ));
    assert!(!room.path.exists());
}

#[test]
fn replaced_store_objects_make_a_handle_stale_for_good() {
    let changes: [(&str, StoreChange); 5] = [
        ("store directory", |room| {
            let aside = room.group().join("aside");
            fs::rename(room.ballots(), &aside).unwrap();
            fs::create_dir(room.ballots()).unwrap();
            fs::set_permissions(room.ballots(), fs::Permissions::from_mode(0o700)).unwrap();
        }),
        ("records directory", |room| {
            let aside = room.ballots().join("aside");
            fs::rename(room.records(), &aside).unwrap();
            fs::create_dir(room.records()).unwrap();
            fs::set_permissions(room.records(), fs::Permissions::from_mode(0o700)).unwrap();
        }),
        ("manifest in place", |room| {
            let path = room.ballots().join("store.json");
            let mut bytes = fs::read(&path).unwrap();
            bytes.push(b' ');
            fs::write(&path, bytes).unwrap();
        }),
        ("manifest by rename", |room| {
            let path = room.ballots().join("store.json");
            let aside = room.ballots().join("aside");
            let bytes = fs::read(&path).unwrap();
            fs::rename(&path, &aside).unwrap();
            fs::write(&path, bytes).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        }),
        ("lock", |room| {
            let path = room.ballots().join("store.lock");
            fs::remove_file(&path).unwrap();
            fs::write(&path, b"").unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        }),
    ];
    for (label, change) in changes {
        let mut room = Room::voting();
        let mut store = room.store();
        room.start("c1", "m1");
        let ballot = vote("r1", "c1", &["a", "b"]);
        change(&room);
        assert_stale(&mut store, &ballot);
        assert!(!room.record_file("r1").exists(), "{label}");
    }
}

#[test]
fn a_replaced_public_log_makes_a_handle_stale() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let ballot = vote("r1", "c1", &["a", "b"]);
    let path = room.group().join("events.jsonl");
    let bytes = fs::read(&path).unwrap();
    fs::rename(&path, room.group().join("aside")).unwrap();
    fs::write(&path, bytes).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    assert_stale(&mut store, &ballot);
    assert!(room.record_names().is_empty());
}

// --- The earlier layout -----------------------------------------------------------------

#[test]
fn an_old_ballots_file_blocks_the_store_and_is_preserved() {
    let room = Room::voting();
    let legacy = room.group().join("ballots.jsonl");
    let bytes = b"{\"sealed\":true}\n";
    fs::write(&legacy, bytes).unwrap();

    assert!(matches!(
        GroupBallotCoordinator::create(&room.path, room_id()),
        Err(GroupBallotError::LegacyStorePresent)
    ));
    assert!(!room.ballots().exists(), "nothing was created beside it");
    assert_eq!(fs::read(&legacy).unwrap(), bytes);

    fs::remove_file(&legacy).unwrap();
    drop(room.store());
    fs::write(&legacy, bytes).unwrap();
    assert!(matches!(
        GroupBallotCoordinator::open_existing(&room.path, room_id()),
        Err(GroupBallotError::LegacyStorePresent)
    ));
    assert_eq!(fs::read(&legacy).unwrap(), bytes);
}

#[test]
fn an_old_ballots_file_that_appears_later_stops_a_live_handle() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    symlink(
        room.path.join("nowhere"),
        room.group().join("ballots.jsonl"),
    )
    .unwrap();
    assert_stale(&mut store, &vote("r1", "c1", &["a", "b"]));
}

// --- Reads change nothing ---------------------------------------------------------------

#[test]
fn opening_reconciling_and_preparing_change_nothing_on_disk() {
    let (mut room, store, ballot) = accepted_room();
    drop(store);
    room.start("c2", "m2");
    let mut store = room.reopen();
    let orphan = record("r2", "c2", "m2", "d1", rank(&["a", "b"]));
    seal_ready(&mut store, "c2", std::slice::from_ref(&orphan));
    drop(store);
    let before = tree(&room.path);

    let mut store = room.reopen();
    assert!(prepared(&mut store) == [ballot.clone()]);
    for candidate in [&ballot, &orphan, &vote("r9", "c2", &["a", "b"])] {
        let _ = store.reconcile_record(candidate).unwrap();
    }
    drop(store);
    assert_eq!(tree(&room.path), before);
}

#[test]
fn a_refused_seal_changes_nothing_on_disk() {
    let (room, mut store, ballot) = accepted_room();
    let before = tree(&room.path);
    assert_eq!(
        rejected(store.seal_call_ballots(&call("c1"), std::slice::from_ref(&ballot))),
        Rejection::CallAlreadySettled
    );
    assert_eq!(tree(&room.path), before);
}

// --- Privacy ----------------------------------------------------------------------------

#[test]
fn nothing_outside_the_private_file_shows_a_vote_or_its_digest() {
    const OPTION: &str = "option-secret-alpha";
    let mut room = Room::from_script({
        let mut script = Script::new();
        script.phase(GroupPhase::ListingDecisions);
        script.call(
            "list",
            "m1",
            Purpose::ListDecisions {},
            decision_list(vec![
                draft("d1", 1, &[OPTION, "option-secret-beta"]),
                draft("d2", 1, &["p", "q"]),
            ]),
        );
        script.phase(GroupPhase::Voting);
        script.ok(script.voting_open(1, &["m1", "m2"], &[("d1", 1), ("d2", 1)]));
        script
    });
    let mut store = room.store();
    room.start("c1", "m1");
    let ballots = [
        vote("r1", "c1", &[OPTION, "option-secret-beta"]),
        record("r2", "c1", "m1", "d2", BallotChoice::Abstain {}),
    ];
    let ready = seal_ready(&mut store, "c1", &ballots);
    let repeated = seal_ready(&mut store, "c1", &ballots);
    let conflict = store
        .seal_call_ballots(
            &call("c1"),
            &[vote("r1", "c1", &["option-secret-beta", OPTION])],
        )
        .unwrap();

    let bytes = fs::read(room.record_file("r1")).unwrap();
    let envelope: Value = serde_json::from_slice(&bytes).unwrap();
    let stored_digest = envelope["recordSha256"].as_str().unwrap().to_owned();
    let bytes_digest = digest_of(std::str::from_utf8(&bytes).unwrap());
    let vote_digest = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&ballots[0]).unwrap())
    );

    room.settle("c1", ready.settlement_receipts().unwrap());
    let prepared_ballots = store.prepare_accepted_ballots(1).unwrap();
    let reconciled = store.reconcile_record(&ballots[0]).unwrap();
    fs::write(room.record_file("r1"), b"{\"version\":1").unwrap();
    let corrupt = store.prepare_accepted_ballots(1).unwrap_err();
    fs::remove_file(room.record_file("r1")).unwrap();
    fs::remove_file(room.retained_file("r1", 1)).unwrap();
    let missing = store.prepare_accepted_ballots(1).unwrap_err();
    let refused = store
        .seal_call_ballots(&call("ghost"), &ballots)
        .unwrap_err();

    let rendered = [
        format!("{ready:?}"),
        format!("{repeated:?}"),
        format!("{conflict:?}"),
        format!("{prepared_ballots:?}"),
        format!("{reconciled:?}"),
        format!("{store:?}"),
        format!("{:?}", store.io_counters()),
        format!("{corrupt:?} {corrupt}"),
        format!("{missing:?} {missing}"),
        format!("{refused:?} {refused}"),
        serde_json::to_string(ready.settlement_receipts().unwrap()).unwrap(),
    ]
    .join("\n");

    let log = fs::read_to_string(room.group().join("events.jsonl")).unwrap();
    for needle in [
        REASON,
        OPTION,
        "option-secret-beta\",\"",
        "abstain",
        "ranked",
        stored_digest.as_str(),
        bytes_digest.as_str(),
        vote_digest.as_str(),
    ] {
        assert!(!rendered.contains(needle), "output leaked {needle}");
    }
    for needle in [
        REASON,
        "abstain",
        stored_digest.as_str(),
        bytes_digest.as_str(),
        vote_digest.as_str(),
    ] {
        assert!(!log.contains(needle), "the public log leaked {needle}");
    }
}

// --- Warm-path cost ---------------------------------------------------------------------

#[test]
fn a_warm_exact_lookup_reads_one_record_and_no_public_history() {
    let mut room = Room::voting();
    let mut store = room.store();
    for index in 0..40 {
        let id = format!("c{index}");
        room.start(&id, "m1");
        let ballot = vote(&format!("r{index}"), &id, &["a", "b"]);
        seal_ready(&mut store, &id, std::slice::from_ref(&ballot));
    }
    let target = vote("r7", "c7", &["a", "b"]);
    assert_eq!(
        store.reconcile_record(&target).unwrap(),
        GroupBallotReconciliation::Orphan
    );
    let source = store.source_io_counters();
    let private = store.io_counters();

    for _ in 0..10 {
        let _ = store.reconcile_record(&target).unwrap();
    }

    let warm_source = store.source_io_counters();
    let warm_private = store.io_counters();
    assert_eq!(warm_source.full_scans, source.full_scans);
    assert_eq!(warm_source.log_bytes_read, source.log_bytes_read);
    assert_eq!(warm_private.record_reads, private.record_reads + 10);
    assert_eq!(warm_private.record_writes, private.record_writes);
    assert_eq!(
        warm_private.record_bytes_read - private.record_bytes_read,
        10 * fs::metadata(room.record_file("r7")).unwrap().len()
    );
    assert_eq!(warm_private.manifest_reads, private.manifest_reads + 10);
}

#[test]
fn preparing_reads_each_accepted_record_once_whatever_else_the_store_holds() {
    let mut room = Room::voting();
    let mut store = room.store();
    for index in 0..30 {
        let id = format!("orphan-{index}");
        room.start(&id, "m3");
        let ballot = record(&format!("o{index}"), &id, "m3", "d1", rank(&["a", "b"]));
        seal_ready(&mut store, &id, &[ballot]);
    }
    room.start("c1", "m1");
    room.start("c2", "m2");
    let first = vote("r1", "c1", &["a", "b"]);
    let second = record("r2", "c2", "m2", "d1", rank(&["b", "a"]));
    seal_ready(&mut store, "c1", std::slice::from_ref(&first));
    seal_ready(&mut store, "c2", std::slice::from_ref(&second));
    room.settle("c1", &[first.receipt()]);
    room.settle("c2", &[second.receipt()]);
    assert_eq!(prepared(&mut store).len(), 2);

    let source = store.source_io_counters();
    let private = store.io_counters();
    assert_eq!(prepared(&mut store).len(), 2);
    assert_eq!(store.io_counters().record_reads, private.record_reads + 2);
    assert_eq!(store.source_io_counters().full_scans, source.full_scans);
    assert_eq!(
        store.source_io_counters().log_bytes_read,
        source.log_bytes_read
    );
}

#[test]
fn a_refresh_after_new_rows_reads_only_those_rows() {
    let (mut room, mut store, _) = accepted_room();
    assert_eq!(prepared(&mut store).len(), 1);
    let before = store.source_io_counters();
    room.start("c2", "m2");
    assert_eq!(prepared(&mut store).len(), 1);
    let after = store.source_io_counters();
    assert_eq!(after.full_scans, before.full_scans);
    let row = serde_json::to_vec(room.script.rows.last().unwrap()).unwrap();
    assert!(after.log_bytes_read - before.log_bytes_read <= 3 * (row.len() as u64 + 1));
}

// --- Locks ------------------------------------------------------------------------------

#[test]
fn no_lock_outlives_a_call_so_the_settlement_can_be_appended_at_once() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let ballot = vote("r1", "c1", &["a", "b"]);
    let report = seal_ready(&mut store, "c1", std::slice::from_ref(&ballot));

    // `settle` goes through the real exclusive writer lock while `store` stays open.
    let started = std::time::Instant::now();
    room.settle("c1", report.settlement_receipts().unwrap());
    assert!(prepared(&mut store) == [ballot]);
    assert!(started.elapsed() < std::time::Duration::from_secs(1));
}

#[test]
fn a_held_private_lock_is_busy_and_writes_nothing() {
    let mut room = Room::voting();
    let mut store = room.store();
    room.start("c1", "m1");
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(room.ballots().join("store.lock"))
        .unwrap();
    fs2::FileExt::try_lock_exclusive(&lock).unwrap();
    let ballot = vote("r1", "c1", &["a", "b"]);
    assert!(matches!(
        store.seal_call_ballots(&call("c1"), std::slice::from_ref(&ballot)),
        Err(GroupBallotError::Busy)
    ));
    assert!(matches!(
        store.reconcile_record(&ballot),
        Err(GroupBallotError::Busy)
    ));
    assert!(room.record_names().is_empty());
    fs2::FileExt::unlock(&lock).unwrap();
    seal_ready(&mut store, "c1", &[ballot]);
}
