//! Public contract of the durable group event log, on owned temporary sessions. Failure
//! injection needs `cfg(test)` hooks, so those boundaries are tested in
//! `src/group_chat/tests/`. This suite uses Linux link and permission semantics.
#![cfg(target_os = "linux")]

use kcoder_state::group_chat::{
    GroupAppendOutcome, GroupAppendReceipt, GroupAppendRejection, GroupAppendRequest,
    GroupEventIdentity, GroupEventLog, GroupEventLogReader, GroupIncompleteTail,
    GroupLogCompatibility, GroupLogError, GroupLogStatus, GroupReconciliation,
    GroupTailRepairOutcome, GroupTailRepairRejection, GroupTailRepairRequest,
    MAX_GROUP_EVENT_BYTES, MAX_GROUP_LOG_PAGE_ROWS,
};
use kcoder_types::group_chat::{
    CallStarted, ClientMessageId, GroupCallId, GroupCallPurpose, GroupEvent,
    GroupEventCompatibility, GroupEventEnvelope, GroupMemberId, GroupModelSelection, GroupPhase,
    GroupPhaseSnapshot, PauseReason, Paused, UserMessage,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

const SECRET: &str = "secret-message-body-机密";

struct Session {
    root: tempfile::TempDir,
    path: PathBuf,
}

impl Session {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(root.path()).unwrap().join("session");
        fs::create_dir(&path).unwrap();
        Self { root, path }
    }

    fn with_store() -> (Self, GroupEventLog) {
        let session = Self::new();
        let log = GroupEventLog::create(&session.path).unwrap();
        (session, log)
    }

    fn group(&self) -> PathBuf {
        self.path.join("group")
    }

    fn log_path(&self) -> PathBuf {
        self.group().join("events.jsonl")
    }

    fn log_bytes(&self) -> Vec<u8> {
        fs::read(self.log_path()).unwrap()
    }

    fn append_raw(&self, bytes: &[u8]) {
        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(self.log_path())
            .unwrap();
        file.write_all(bytes).unwrap();
    }

    /// Stands in for a writer of a later build that follows the same commit protocol.
    fn commit_raw_row(&self, row: &[u8]) {
        self.append_raw(row);
        self.append_raw(b"\n");
        let path = self.group().join("events.commit");
        let mut record: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let prefix = &mut record["prefix"];
        let mut chain = Sha256::new();
        chain.update(prefix["chainSha256"].as_str().unwrap().as_bytes());
        chain.update(row);
        prefix["chainSha256"] = json!(format!("{:x}", chain.finalize()));
        prefix["sequence"] = json!(prefix["sequence"].as_u64().unwrap() + 1);
        prefix["length"] = json!(prefix["length"].as_u64().unwrap() + row.len() as u64 + 1);
        fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
    }
}

fn paused(sequence: u64, at_ms: u64) -> GroupAppendRequest {
    let event = GroupEvent::Paused(Paused {
        reason: PauseReason::User,
    });
    GroupAppendRequest::for_event(sequence - 1, at_ms, event).unwrap()
}

fn commit(log: &mut GroupEventLog, sequence: u64) -> GroupAppendRequest {
    let request = paused(sequence, sequence);
    let outcome = log.append(&request).unwrap();
    assert!(
        matches!(outcome, GroupAppendOutcome::Committed(_)),
        "{outcome:?}"
    );
    request
}

fn rows(session: &Path) -> Vec<Vec<u8>> {
    GroupEventLogReader::open(session)
        .unwrap()
        .read_after(0, MAX_GROUP_LOG_PAGE_ROWS)
        .unwrap()
        .rows
        .iter()
        .map(|row| row.bytes().to_vec())
        .collect()
}

fn status(session: &Path) -> GroupLogStatus {
    GroupEventLogReader::open(session).unwrap().status()
}

/// Every entry below `root` with its type, mode and content.
fn tree(root: &Path) -> BTreeMap<PathBuf, (u32, Vec<u8>)> {
    fn visit(path: &Path, entries: &mut BTreeMap<PathBuf, (u32, Vec<u8>)>) {
        let metadata = fs::symlink_metadata(path).unwrap();
        let content = if metadata.is_file() {
            fs::read(path).unwrap()
        } else {
            Vec::new()
        };
        entries.insert(path.to_owned(), (metadata.mode(), content));
        if metadata.is_dir() {
            for entry in fs::read_dir(path).unwrap() {
                visit(&entry.unwrap().path(), entries);
            }
        }
    }
    let mut entries = BTreeMap::new();
    visit(root, &mut entries);
    entries
}

fn unknown_row(sequence: u64) -> Vec<u8> {
    // Key order and spacing no serializer here would produce, to prove bytes are kept.
    format!(
        "{{ \"kind\":\"FutureThing\",  \"schemaVersion\":1,\"atMs\":5,\
         \"sequence\":{sequence},\"payload\":{{\"z\":1.50,\"a\":[ 1 ]}} }}"
    )
    .into_bytes()
}

fn future_row(sequence: u64) -> Vec<u8> {
    format!(
        "{{\"schemaVersion\":2,\"sequence\":{sequence},\"atMs\":5,\"kind\":\"Paused\",\
         \"payload\":{{\"newField\":true}}}}"
    )
    .into_bytes()
}

// --- Normal operation -------------------------------------------------------------------

#[test]
fn append_returns_a_receipt_and_reopen_reads_the_same_bytes() {
    let (session, mut log) = Session::with_store();
    let first = commit(&mut log, 1);
    let second = commit(&mut log, 2);
    drop(log);

    let mut expected = first.bytes().to_vec();
    expected.push(b'\n');
    expected.extend_from_slice(second.bytes());
    expected.push(b'\n');
    assert_eq!(session.log_bytes(), expected);

    let mut log = GroupEventLog::open_existing(&session.path).unwrap();
    assert_eq!(log.status().last_sequence, 2);
    assert_eq!(log.status().committed_length, expected.len() as u64);
    let third = paused(3, 3);
    let outcome = log.append(&third).unwrap();
    let GroupAppendOutcome::Committed(receipt) = outcome else {
        panic!("{outcome:?}");
    };
    assert_eq!(receipt.offset, expected.len() as u64);
    assert_eq!(&receipt.identity, third.identity());
    assert_eq!(rows(&session.path).len(), 3);
    assert!(!session.group().join("events.intent").exists());
}

#[test]
fn sequence_decides_order_and_timestamps_do_not() {
    let (session, mut log) = Session::with_store();
    for (sequence, at_ms) in [(1, 900), (2, 5), (3, 5)] {
        let outcome = log.append(&paused(sequence, at_ms)).unwrap();
        assert!(matches!(outcome, GroupAppendOutcome::Committed(_)));
    }
    let mut reader = GroupEventLogReader::open(&session.path).unwrap();
    let page = reader.read_after(1, 10).unwrap();
    let sequences: Vec<u64> = page
        .rows
        .iter()
        .map(|row| row.envelope().sequence())
        .collect();
    assert_eq!(sequences, [2, 3]);
}

#[test]
fn call_records_keep_their_exact_bytes_and_nothing_synthesizes_a_result() {
    let (session, mut log) = Session::with_store();
    let started = CallStarted {
        call_id: GroupCallId::new("call-1"),
        member_id: GroupMemberId::new("m1"),
        purpose: GroupCallPurpose::Proposal {},
        snapshot: GroupPhaseSnapshot {
            phase: GroupPhase::Proposing,
            charter_revision: 1,
            phase_generation: 1,
            input_event_watermark: 1,
        },
        model_selection: GroupModelSelection {
            provider: "provider-a".into(),
            model: "model-1".into(),
        },
        retry_of: None,
    };
    let start = GroupAppendRequest::for_event(0, 10, GroupEvent::CallStarted(started)).unwrap();
    assert!(matches!(
        log.append(&start).unwrap(),
        GroupAppendOutcome::Committed(_)
    ));

    let settled: GroupEventEnvelope = serde_json::from_value(json!({
        "schemaVersion": 1, "sequence": 2, "atMs": 20, "kind": "CallSettled",
        "payload": {
            "callId": "call-1", "memberId": "m1", "purpose": {"type": "proposal"},
            "outcome": "timeout", "usage": {"accuracy": "unknown"}
        }
    }))
    .unwrap();
    let settle = GroupAppendRequest::new(1, &settled).unwrap();
    assert!(matches!(
        log.append(&settle).unwrap(),
        GroupAppendOutcome::Committed(_)
    ));

    let stored = rows(&session.path);
    assert_eq!(stored, [start.bytes().to_vec(), settle.bytes().to_vec()]);
    let mut reader = GroupEventLogReader::open(&session.path).unwrap();
    let page = reader.read_after(1, 1).unwrap();
    assert_eq!(page.rows[0].envelope(), &settled);
    assert_eq!(page.rows[0].envelope().kind(), "CallSettled");
}

// --- Revisions, retries and reconciliation ------------------------------------------------

#[test]
fn a_stale_request_is_a_no_write_conflict() {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    commit(&mut log, 2);
    let before = session.log_bytes();
    let ahead = log.append(&paused(5, 5)).unwrap();
    assert!(matches!(
        ahead,
        GroupAppendOutcome::Rejected(GroupAppendRejection::StaleRevision {
            expected_sequence: 4,
            actual_sequence: 2
        })
    ));
    assert_eq!(session.log_bytes(), before);
}

#[test]
fn a_second_handle_with_an_old_view_cannot_write_over_a_newer_tail() {
    let (session, mut first) = Session::with_store();
    let mut second = GroupEventLog::open_existing(&session.path).unwrap();
    commit(&mut first, 1);
    assert_eq!(second.status().last_sequence, 0, "not refreshed yet");
    let conflicting = paused(1, 99);
    let outcome = second.append(&conflicting).unwrap();
    assert!(matches!(
        outcome,
        GroupAppendOutcome::Rejected(GroupAppendRejection::SequenceConflict { .. })
    ));
    assert_eq!(rows(&session.path).len(), 1);
}

#[test]
fn an_exact_retry_returns_the_receipt_and_never_duplicates_even_after_reopen() {
    let (session, mut log) = Session::with_store();
    let request = commit(&mut log, 1);
    commit(&mut log, 2);
    let before = session.log_bytes();

    assert!(matches!(
        log.append(&request).unwrap(),
        GroupAppendOutcome::AlreadyCommitted(_)
    ));
    drop(log);
    let mut reopened = GroupEventLog::open_existing(&session.path).unwrap();
    let outcome = reopened.append(&request).unwrap();
    let GroupAppendOutcome::AlreadyCommitted(receipt) = outcome else {
        panic!("{outcome:?}");
    };
    assert_eq!(receipt.offset, 0);
    assert_eq!(reopened.io_counters().log_writes, 0);
    assert_eq!(
        reopened.io_counters().log_syncs,
        0,
        "a sync would prove nothing"
    );
    assert_eq!(session.log_bytes(), before);
}

#[test]
fn reusing_a_sequence_with_different_bytes_is_rejected() {
    let (session, mut log) = Session::with_store();
    let committed = commit(&mut log, 1);
    let other = paused(1, 777);
    let before = session.log_bytes();
    let outcome = log.append(&other).unwrap();
    let GroupAppendOutcome::Rejected(GroupAppendRejection::SequenceConflict { existing }) = outcome
    else {
        panic!("{outcome:?}");
    };
    assert_eq!(&existing, committed.identity());
    assert_eq!(session.log_bytes(), before);
}

#[test]
fn reconciliation_tells_present_conflicting_absent_and_unknown_apart() {
    let (session, mut log) = Session::with_store();
    let committed = commit(&mut log, 1);
    assert!(matches!(
        log.reconcile(committed.identity()).unwrap(),
        GroupReconciliation::Committed(_)
    ));
    assert!(matches!(
        log.reconcile(paused(1, 777).identity()).unwrap(),
        GroupReconciliation::Conflicting { .. }
    ));
    assert!(matches!(
        log.reconcile(paused(2, 2).identity()).unwrap(),
        GroupReconciliation::Absent { last_sequence: 1 }
    ));
    assert!(matches!(
        log.reconcile(paused(9, 9).identity()).unwrap(),
        GroupReconciliation::Unknown { last_sequence: 1 }
    ));
    assert_eq!(rows(&session.path).len(), 1);
}

// --- Competing processes ------------------------------------------------------------------

const WRITER_SESSION: &str = "KCODER_GROUP_LOG_WRITER_SESSION";
const WRITER_ID: &str = "KCODER_GROUP_LOG_WRITER_ID";
const WRITERS: u64 = 4;
const ROWS_PER_WRITER: u64 = 6;

/// Not a test on its own: without the variables it returns immediately.
#[test]
fn competing_writer_child() {
    let (Ok(session), Ok(id)) = (std::env::var(WRITER_SESSION), std::env::var(WRITER_ID)) else {
        return;
    };
    let id: u64 = id.parse().unwrap();
    let mut log = GroupEventLog::open_existing(Path::new(&session)).unwrap();
    let mut committed = 0;
    let mut attempt = 0;
    while committed < ROWS_PER_WRITER {
        let tail = match log.poll() {
            Ok(poll) => poll.status.last_sequence,
            Err(GroupLogError::Busy) => continue,
            Err(error) => panic!("{error}"),
        };
        attempt += 1;
        // `atMs` carries the writer, so every row is attributable and unique.
        let request = paused(tail + 1, id * 1_000_000 + attempt);
        match log.append(&request) {
            Ok(GroupAppendOutcome::Committed(_)) => committed += 1,
            Ok(GroupAppendOutcome::Rejected(
                GroupAppendRejection::StaleRevision { .. }
                | GroupAppendRejection::SequenceConflict { .. },
            ))
            | Err(GroupLogError::Busy) => {}
            other => panic!("{other:?}"),
        }
    }
}

#[test]
fn competing_processes_produce_one_contiguous_history() {
    let (session, log) = Session::with_store();
    drop(log);
    let children: Vec<_> = (1..=WRITERS)
        .map(|id| {
            Command::new(std::env::current_exe().unwrap())
                .args(["competing_writer_child", "--exact", "--test-threads=1"])
                .env(WRITER_SESSION, &session.path)
                .env(WRITER_ID, id.to_string())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .unwrap()
        })
        .collect();
    for child in children {
        let output = child.wait_with_output().unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(output.status.success(), "{stdout}");
        assert!(stdout.contains("1 passed"), "the child must run: {stdout}");
    }
    let mut reader = GroupEventLogReader::open(&session.path).unwrap();
    let page = reader.read_after(0, MAX_GROUP_LOG_PAGE_ROWS).unwrap();
    assert_eq!(page.rows.len() as u64, WRITERS * ROWS_PER_WRITER);
    assert_eq!(page.status.pending, None);
    let mut per_writer = BTreeMap::new();
    for (index, row) in page.rows.iter().enumerate() {
        assert_eq!(row.envelope().sequence(), index as u64 + 1);
        *per_writer
            .entry(row.envelope().at_ms() / 1_000_000)
            .or_insert(0) += 1;
    }
    assert_eq!(per_writer.len() as u64, WRITERS);
    assert!(per_writer.values().all(|count| *count == ROWS_PER_WRITER));
}

// --- Decoding and compatibility -----------------------------------------------------------

#[test]
fn committed_unknown_rows_keep_their_bytes_and_refuse_every_mutation() {
    for (row, compatibility) in [
        (unknown_row(2), GroupEventCompatibility::UnknownKind),
        (future_row(2), GroupEventCompatibility::FutureSchemaVersion),
    ] {
        let (session, mut log) = Session::with_store();
        commit(&mut log, 1);
        session.commit_raw_row(&row);
        session.append_raw(b"{\"torn");
        let before = session.log_bytes();

        let mut reader = GroupEventLogReader::open(&session.path).unwrap();
        let page = reader.read_after(0, 10).unwrap();
        assert_eq!(page.rows.len(), 2);
        assert_eq!(page.rows[1].bytes(), row.as_slice());
        assert_eq!(page.rows[1].envelope().compatibility(), compatibility);
        assert!(matches!(
            page.status.compatibility,
            GroupLogCompatibility::ReadOnly {
                first_sequence: 2,
                ..
            }
        ));

        let mut log = GroupEventLog::open_existing(&session.path).unwrap();
        assert!(matches!(
            log.append(&paused(3, 3)).unwrap(),
            GroupAppendOutcome::Rejected(GroupAppendRejection::ReadOnly { first_sequence: 2 })
        ));
        let repair = GroupTailRepairRequest {
            expected_sequence: 2,
            tail: page.status.incomplete_tail.unwrap(),
        };
        assert!(matches!(
            log.repair_tail(&repair).unwrap(),
            GroupTailRepairOutcome::Rejected(GroupTailRepairRejection::ReadOnly {
                first_sequence: 2
            })
        ));
        assert_eq!(session.log_bytes(), before);
    }
}

#[test]
fn an_unknown_row_cannot_be_appended_so_a_ballot_has_no_raw_route() {
    let ballot: GroupEventEnvelope = serde_json::from_value(json!({
        "schemaVersion": 1, "sequence": 1, "atMs": 1, "kind": "PrivateBallotRecord",
        "payload": {"choice": SECRET}
    }))
    .unwrap();
    assert_eq!(ballot.compatibility(), GroupEventCompatibility::UnknownKind);
    assert!(matches!(
        GroupAppendRequest::new(0, &ballot),
        Err(GroupLogError::InvalidRequest(_))
    ));
}

#[test]
fn a_request_must_directly_follow_its_expected_sequence() {
    let envelope = GroupEventEnvelope::new(
        3,
        1,
        GroupEvent::Paused(Paused {
            reason: PauseReason::User,
        }),
    )
    .unwrap();
    assert!(matches!(
        GroupAppendRequest::new(1, &envelope),
        Err(GroupLogError::InvalidRequest(_))
    ));
}

#[test]
fn malformed_complete_rows_are_errors_and_are_left_in_place() {
    let frame = |sequence: u64, rest: &str| {
        format!("{{\"schemaVersion\":1,\"sequence\":{sequence},\"atMs\":1,{rest}}}")
    };
    let paused_payload = "\"kind\":\"Paused\",\"payload\":{\"reason\":\"user\"}";
    let cases = [
        ("not json", b"not json".to_vec()),
        ("empty line", Vec::new()),
        (
            "bad payload",
            frame(2, "\"kind\":\"Paused\",\"payload\":{}").into_bytes(),
        ),
        (
            "extra frame field",
            frame(2, &format!("{paused_payload},\"extra\":1")).into_bytes(),
        ),
        (
            "duplicate key",
            frame(2, &format!("\"atMs\":2,{paused_payload}")).into_bytes(),
        ),
        ("gap", frame(4, paused_payload).into_bytes()),
        ("repeated sequence", frame(1, paused_payload).into_bytes()),
        ("invalid utf-8", vec![b'{', 0xff, b'}']),
    ];
    for (name, row) in cases {
        for committed in [false, true] {
            let (session, mut log) = Session::with_store();
            commit(&mut log, 1);
            drop(log);
            if committed {
                session.commit_raw_row(&row);
            } else {
                session.append_raw(&row);
                session.append_raw(b"\n");
            }
            let before = session.log_bytes();
            let reader = GroupEventLogReader::open(&session.path);
            assert!(
                matches!(
                    reader,
                    Err(GroupLogError::CorruptRecord { .. } | GroupLogError::SequenceBreak { .. })
                ),
                "{name}, committed {committed}: {:?}",
                reader.err()
            );
            assert!(
                GroupEventLog::open_existing(&session.path).is_err(),
                "{name}"
            );
            assert_eq!(session.log_bytes(), before, "{name}");
        }
    }
}

#[test]
fn an_interior_edit_of_committed_history_is_an_error() {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    commit(&mut log, 2);
    drop(log);
    let mut bytes = session.log_bytes();
    bytes[3] = b'!';
    fs::write(session.log_path(), &bytes).unwrap();
    assert!(GroupEventLogReader::open(&session.path).is_err());
}

#[test]
fn oversized_rows_are_reported_without_being_read_whole() {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    drop(log);
    let offset = session.log_bytes().len() as u64;
    session.append_raw(&vec![b'x'; MAX_GROUP_EVENT_BYTES + 1]);
    let error = GroupEventLogReader::open(&session.path).err().unwrap();
    assert!(
        matches!(error, GroupLogError::OversizedRecord { offset: found, .. } if found == offset),
        "{error}"
    );

    let content = "x".repeat(MAX_GROUP_EVENT_BYTES);
    let message = GroupEvent::UserMessage(UserMessage {
        client_message_id: ClientMessageId::new("c1"),
        content,
        mentions: Vec::new(),
        interrupt: false,
    });
    assert!(matches!(
        GroupAppendRequest::for_event(0, 1, message),
        Err(GroupLogError::EventTooLarge { .. })
    ));
}

// --- Unconfirmed bytes and tail repair ----------------------------------------------------

#[test]
fn a_complete_row_nothing_committed_is_not_history_and_is_never_truncated() {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    let foreign = paused(2, 50);
    session.append_raw(foreign.bytes());
    session.append_raw(b"\n");
    let before = session.log_bytes();

    let mut reader = GroupEventLogReader::open(&session.path).unwrap();
    assert_eq!(reader.read_after(0, 10).unwrap().rows.len(), 1);
    assert_eq!(reader.status().unconfirmed_suffix.unwrap().rows, 1);
    assert_eq!(
        reader.read_unconfirmed(10).unwrap()[0].bytes(),
        foreign.bytes()
    );

    let outcome = log.append(&paused(2, 2)).unwrap();
    assert!(matches!(
        outcome,
        GroupAppendOutcome::Rejected(GroupAppendRejection::UnconfirmedSuffix(_))
    ));
    assert!(matches!(
        log.append(&foreign).unwrap(),
        GroupAppendOutcome::Rejected(GroupAppendRejection::UnconfirmedSuffix(_))
    ));
    assert!(matches!(
        log.reconcile(foreign.identity()).unwrap(),
        GroupReconciliation::Unknown { last_sequence: 1 }
    ));
    let repair = GroupTailRepairRequest {
        expected_sequence: 1,
        tail: kcoder_state::group_chat::GroupIncompleteTail {
            offset: before.len() as u64,
            length: 1,
            sha256: "0".repeat(64),
        },
    };
    assert!(matches!(
        log.repair_tail(&repair).unwrap(),
        GroupTailRepairOutcome::Rejected(GroupTailRepairRejection::NothingToRepair)
    ));
    assert_eq!(session.log_bytes(), before);
}

#[test]
fn an_unknown_row_beyond_the_prefix_also_refuses_mutation_and_stays_exact() {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    let row = unknown_row(2);
    session.append_raw(&row);
    session.append_raw(b"\n");
    let mut reader = GroupEventLogReader::open(&session.path).unwrap();
    assert_eq!(
        reader.read_unconfirmed(10).unwrap()[0].bytes(),
        row.as_slice()
    );
    assert!(!reader.status().compatibility.allows_mutation());
    assert!(matches!(
        log.append(&paused(2, 2)).unwrap(),
        GroupAppendOutcome::Rejected(GroupAppendRejection::ReadOnly { .. })
    ));
}

#[test]
fn a_read_reports_a_tail_without_writing_and_keeps_content_out_of_diagnostics() {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    drop(log);
    let prefix = session.log_bytes();
    session.append_raw(format!("{{\"content\":\"{SECRET}").as_bytes());
    let before = tree(&session.path);
    let modified = fs::metadata(session.log_path())
        .unwrap()
        .modified()
        .unwrap();

    let mut reader = GroupEventLogReader::open(&session.path).unwrap();
    let page = reader.read_after(0, 10).unwrap();
    assert_eq!(page.rows.len(), 1);
    let tail = page.status.incomplete_tail.clone().unwrap();
    assert_eq!(tail.offset, prefix.len() as u64);
    assert!(!format!("{:?}", page).contains(SECRET));
    assert!(!format!("{:?}", page.status).contains(SECRET));

    assert_eq!(tree(&session.path), before);
    assert_eq!(
        fs::metadata(session.log_path())
            .unwrap()
            .modified()
            .unwrap(),
        modified
    );
}

#[test]
fn explicit_repair_preserves_the_exact_fragment_before_removing_it() {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    let prefix = session.log_bytes();
    let fragment = format!("{{\"content\":\"{SECRET}").into_bytes();
    session.append_raw(&fragment);
    log.poll().unwrap();
    let tail = log.status().incomplete_tail.unwrap();

    assert!(matches!(
        log.append(&paused(2, 2)).unwrap(),
        GroupAppendOutcome::Rejected(GroupAppendRejection::IncompleteTail(_))
    ));
    let stale = GroupTailRepairRequest {
        expected_sequence: 9,
        tail: tail.clone(),
    };
    assert!(matches!(
        log.repair_tail(&stale).unwrap(),
        GroupTailRepairOutcome::Rejected(GroupTailRepairRejection::StaleRevision { .. })
    ));
    let mut changed = tail.clone();
    changed.sha256 = "0".repeat(64);
    let wrong = GroupTailRepairRequest {
        expected_sequence: 1,
        tail: changed,
    };
    assert!(matches!(
        log.repair_tail(&wrong).unwrap(),
        GroupTailRepairOutcome::Rejected(GroupTailRepairRejection::TailChanged { .. })
    ));
    assert_eq!(session.log_bytes().len(), prefix.len() + fragment.len());

    let repair = GroupTailRepairRequest {
        expected_sequence: 1,
        tail,
    };
    let outcome = log.repair_tail(&repair).unwrap();
    let GroupTailRepairOutcome::Repaired(receipt) = outcome else {
        panic!("{outcome:?}");
    };
    assert!(!format!("{receipt:?}").contains(SECRET));
    assert_eq!(session.log_bytes(), prefix);
    let artifact = session.group().join("recovery").join(&receipt.artifact);
    assert_eq!(fs::read(&artifact).unwrap(), fragment);
    let metadata = fs::symlink_metadata(&artifact).unwrap();
    assert!(metadata.is_file());
    assert_eq!(metadata.nlink(), 1);

    assert!(matches!(
        log.repair_tail(&repair).unwrap(),
        GroupTailRepairOutcome::RemovalObserved(_)
    ));
    commit(&mut log, 2);
    assert_eq!(rows(&session.path).len(), 2);

    // Once history moved on, the current log proves nothing about that old range.
    let before = session.log_bytes();
    assert!(matches!(
        log.repair_tail(&repair).unwrap(),
        GroupTailRepairOutcome::Rejected(GroupTailRepairRejection::StaleRevision {
            expected_sequence: 1,
            actual_sequence: 2
        })
    ));
    assert_eq!(session.log_bytes(), before);
}

/// A row-2 fragment with its artifact already saved, as a crash after preservation leaves.
fn preserved_fragment(session: &Session, log: &mut GroupEventLog) -> GroupTailRepairRequest {
    commit(log, 1);
    session.append_raw(paused(2, 2).bytes());
    log.poll().unwrap();
    let tail = log.status().incomplete_tail.unwrap();
    let name = format!("tail-{}-{}-{}.bin", tail.offset, tail.length, tail.sha256);
    let artifact = session.group().join("recovery").join(name);
    fs::write(&artifact, paused(2, 2).bytes()).unwrap();
    fs::set_permissions(&artifact, fs::Permissions::from_mode(0o600)).unwrap();
    GroupTailRepairRequest {
        expected_sequence: 1,
        tail,
    }
}

#[test]
fn an_artifact_is_not_a_repair_receipt_while_its_bytes_are_still_in_the_log() {
    let (session, mut log) = Session::with_store();
    let repair = preserved_fragment(&session, &mut log);
    drop(log);

    // The same bytes become a complete, unconfirmed row.
    session.append_raw(b"\n");
    let before = tree(&session.path);
    let mut log = GroupEventLog::open_existing(&session.path).unwrap();
    assert_eq!(log.status().unconfirmed_suffix.unwrap().rows, 1);
    let end_offset = session.log_bytes().len() as u64;
    assert_eq!(
        log.repair_tail(&repair).unwrap(),
        GroupTailRepairOutcome::Rejected(GroupTailRepairRejection::EndOffsetChanged { end_offset })
    );
    assert_eq!(tree(&session.path), before, "a rejection changes nothing");
    assert_eq!(log.io_counters().log_syncs, 0);
    assert_eq!(log.io_counters().log_writes, 0);
    assert_eq!(status(&session.path).unconfirmed_suffix.unwrap().rows, 1);
}

#[test]
fn a_preserved_fragment_is_finished_by_really_removing_it() {
    let (session, mut log) = Session::with_store();
    let repair = preserved_fragment(&session, &mut log);
    let prefix = session.log_bytes().len() as u64 - repair.tail.length;
    assert!(matches!(
        log.repair_tail(&repair).unwrap(),
        GroupTailRepairOutcome::Repaired(_)
    ));
    assert_eq!(session.log_bytes().len() as u64, prefix);
}

#[test]
fn a_different_fragment_at_the_same_offset_is_not_the_preserved_one() {
    let (session, mut log) = Session::with_store();
    let repair = preserved_fragment(&session, &mut log);
    drop(log);
    let mut bytes = session.log_bytes();
    let last = bytes.len() - 1;
    bytes[last] = b'!';
    fs::write(session.log_path(), &bytes).unwrap();
    let mut log = GroupEventLog::open_existing(&session.path).unwrap();
    assert!(matches!(
        log.repair_tail(&repair).unwrap(),
        GroupTailRepairOutcome::Rejected(GroupTailRepairRejection::TailChanged { .. })
    ));
    assert_eq!(session.log_bytes(), bytes);
}

#[test]
fn a_malformed_repair_request_is_refused_before_it_names_a_file() {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    let valid = GroupIncompleteTail {
        offset: 0,
        length: 1,
        sha256: "0".repeat(64),
    };
    let malformed = [
        GroupIncompleteTail {
            sha256: "../../outside".into(),
            ..valid.clone()
        },
        GroupIncompleteTail {
            length: 0,
            ..valid.clone()
        },
        GroupIncompleteTail {
            length: u64::MAX,
            ..valid.clone()
        },
        GroupIncompleteTail {
            offset: u64::MAX,
            ..valid
        },
    ];
    let before = tree(&session.path);
    for tail in malformed {
        let request = GroupTailRepairRequest {
            expected_sequence: 1,
            tail,
        };
        assert!(matches!(
            log.repair_tail(&request),
            Err(GroupLogError::InvalidRequest(_))
        ));
    }
    assert_eq!(tree(&session.path), before);
}

#[test]
fn repair_never_overwrites_an_artifact_that_differs() {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    session.append_raw(b"{\"torn");
    log.poll().unwrap();
    let tail = log.status().incomplete_tail.unwrap();
    let name = format!("tail-{}-{}-{}.bin", tail.offset, tail.length, tail.sha256);
    let artifact = session.group().join("recovery").join(name);
    fs::write(&artifact, b"someone else's bytes").unwrap();
    fs::set_permissions(&artifact, fs::Permissions::from_mode(0o600)).unwrap();
    let before = session.log_bytes();
    let repair = GroupTailRepairRequest {
        expected_sequence: 1,
        tail,
    };
    assert!(matches!(
        log.repair_tail(&repair),
        Err(GroupLogError::InvalidArtifact(_))
    ));
    assert_eq!(fs::read(&artifact).unwrap(), b"someone else's bytes");
    assert_eq!(session.log_bytes(), before);
}

// --- Untrusted control values -------------------------------------------------------------

/// Rewrites the checkpoint's prefix, keeping its real store and log binding.
fn set_checkpoint(session: &Session, sequence: u64, length: u64) {
    let path = session.group().join("events.commit");
    let mut record: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    record["prefix"] = json!({
        "sequence": sequence, "length": length, "chainSha256": "0".repeat(64)
    });
    fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
}

/// A typed intent for this store, with the given numbers and an exact retained row.
fn write_intent(session: &Session, sequence: u64, offset: u64, baseline: (u64, u64), row: &[u8]) {
    let checkpoint: Value =
        serde_json::from_slice(&fs::read(session.group().join("events.commit")).unwrap()).unwrap();
    let header = json!({
        "version": 1,
        "storeId": checkpoint["storeId"],
        "logIdentity": checkpoint["logIdentity"],
        "pending": {
            "identity": {
                "sequence": sequence,
                "byteLength": row.len(),
                "sha256": format!("{:x}", Sha256::digest(row)),
            },
            "offset": offset,
        },
        "baseline": {
            "sequence": baseline.0, "length": baseline.1, "chainSha256": "0".repeat(64)
        },
    });
    let mut bytes = serde_json::to_vec(&header).unwrap();
    bytes.push(b'\n');
    bytes.extend_from_slice(row);
    bytes.push(b'\n');
    let path = session.group().join("events.intent");
    fs::write(&path, bytes).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
}

/// Both cold paths must refuse without a panic, and without echoing the retained row.
fn assert_cold_paths_refuse(session: &Session, case: &str) {
    let before = tree(&session.path);
    let errors = [
        GroupEventLogReader::open(&session.path).err(),
        GroupEventLog::open_existing(&session.path).err(),
    ];
    for error in errors {
        let error = error.unwrap_or_else(|| panic!("{case} was accepted"));
        assert!(
            matches!(
                error,
                GroupLogError::InvalidControlRecord(_) | GroupLogError::CommitMismatch(_)
            ),
            "{case}: {error}"
        );
        assert!(!format!("{error} {error:?}").contains(SECRET), "{case}");
    }
    assert_eq!(tree(&session.path), before, "{case}");
}

fn secret_row() -> Vec<u8> {
    let message = GroupEvent::UserMessage(UserMessage {
        client_message_id: ClientMessageId::new("c1"),
        content: SECRET.into(),
        mentions: Vec::new(),
        interrupt: false,
    });
    GroupAppendRequest::for_event(0, 1, message)
        .unwrap()
        .bytes()
        .to_vec()
}

#[test]
fn an_intent_baseline_at_the_sequence_limit_is_an_invalid_control_record() {
    let (session, log) = Session::with_store();
    drop(log);
    write_intent(&session, 1, 1, (u64::MAX, 1), &secret_row());
    assert!(matches!(
        GroupEventLogReader::open(&session.path),
        Err(GroupLogError::InvalidControlRecord(_))
    ));
    assert_cold_paths_refuse(&session, "the reported intent");
}

#[test]
fn control_values_at_the_arithmetic_limits_are_refused_on_cold_paths() {
    const MAX: u64 = u64::MAX;
    let row = secret_row();
    let length = row.len() as u64;
    // Sequence and length; sequence, offset and baseline.
    type Checkpoint = Option<(u64, u64)>;
    type Intent = Option<(u64, u64, (u64, u64))>;
    let cases: [(&str, Checkpoint, Intent); 8] = [
        ("checkpoint at both limits", Some((MAX, MAX)), None),
        ("checkpoint longer than the log", Some((1, MAX)), None),
        ("checkpoint rows without length", Some((MAX, 1)), None),
        ("offset off its baseline", None, Some((1, MAX, (0, 0)))),
        ("sequence off its baseline", None, Some((MAX, 0, (0, 0)))),
        (
            "row past the end of the file space",
            None,
            Some((2, MAX, (1, MAX))),
        ),
        (
            "baseline equal to a checkpoint with no room for the row",
            Some((MAX - 1, MAX - 1)),
            Some((MAX, MAX - 1, (MAX - 1, MAX - 1))),
        ),
        (
            "row ending exactly at the last offset",
            Some((MAX, MAX)),
            Some((MAX, MAX - length - 1, (MAX - 1, MAX - length - 1))),
        ),
    ];
    for (case, checkpoint, intent) in cases {
        let (session, log) = Session::with_store();
        drop(log);
        // The intent reads its binding from the checkpoint, which keeps it either way.
        if let Some((sequence, offset, baseline)) = intent {
            write_intent(&session, sequence, offset, baseline, &row);
        }
        if let Some((sequence, length)) = checkpoint {
            set_checkpoint(&session, sequence, length);
        }
        assert_cold_paths_refuse(&session, case);
    }
}

#[test]
fn a_held_handle_refuses_a_later_checkpoint_that_is_shorter() {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    commit(&mut log, 2);
    let mut reader = GroupEventLogReader::open(&session.path).unwrap();
    set_checkpoint(&session, 3, 1);
    assert!(matches!(
        reader.poll(),
        Err(GroupLogError::CommitMismatch(_))
    ));
    assert!(log.append(&paused(3, 3)).is_err());
}

#[test]
fn caller_values_at_the_limits_are_answered_without_arithmetic_failure() {
    let (session, mut log) = Session::with_store();
    let row = commit(&mut log, 1);
    let page = log.read_after(u64::MAX, 10).unwrap();
    assert!(page.rows.is_empty());
    assert_eq!(log.read_after(0, usize::MAX).unwrap().rows.len(), 1);
    assert!(matches!(
        log.reconcile(&GroupEventIdentity::of(u64::MAX, row.bytes()))
            .unwrap(),
        GroupReconciliation::Unknown { last_sequence: 1 }
    ));
    let end_of_space = GroupAppendReceipt {
        identity: row.identity().clone(),
        offset: u64::MAX,
    };
    assert_eq!(end_of_space.end_offset(), None);
    assert!(matches!(
        GroupAppendRequest::for_event(
            u64::MAX,
            1,
            GroupEvent::Paused(Paused {
                reason: PauseReason::User
            })
        ),
        Err(GroupLogError::InvalidRequest(_))
    ));
    assert_eq!(rows(&session.path).len(), 1);
}

// --- Create and read-only boundaries ------------------------------------------------------

#[test]
fn a_missing_store_stays_missing_for_every_reader() {
    let session = Session::new();
    let before = tree(&session.path);
    assert!(matches!(
        GroupEventLogReader::open(&session.path),
        Err(GroupLogError::StoreMissing)
    ));
    assert!(matches!(
        GroupEventLog::open_existing(&session.path),
        Err(GroupLogError::StoreMissing)
    ));
    assert_eq!(tree(&session.path), before);

    let absent = session.root.path().join("no-session");
    assert!(matches!(
        GroupEventLogReader::open(&absent),
        Err(GroupLogError::StoreMissing)
    ));
    assert!(matches!(
        GroupEventLog::create(&absent),
        Err(GroupLogError::StoreMissing)
    ));
    assert!(!absent.exists());
}

#[test]
fn a_reader_creates_no_lock_and_repairs_no_mode() {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    drop(log);

    fs::remove_file(session.group().join("events.lock")).unwrap();
    let before = tree(&session.path);
    assert!(GroupEventLogReader::open(&session.path).is_err());
    assert_eq!(tree(&session.path), before);

    let (session, log) = Session::with_store();
    drop(log);
    fs::set_permissions(session.group(), fs::Permissions::from_mode(0o750)).unwrap();
    let before = tree(&session.path);
    assert!(GroupEventLogReader::open(&session.path).is_ok());
    assert_eq!(tree(&session.path), before);
}

#[test]
fn creation_refuses_anything_already_named_group() {
    let session = Session::new();
    fs::create_dir(session.group()).unwrap();
    fs::write(session.group().join("events.jsonl"), b"user data\n").unwrap();
    let before = tree(&session.path);
    assert!(matches!(
        GroupEventLog::create(&session.path),
        Err(GroupLogError::StoreExists)
    ));
    assert_eq!(tree(&session.path), before);

    let session = Session::new();
    fs::write(session.group(), b"a file").unwrap();
    assert!(matches!(
        GroupEventLog::create(&session.path),
        Err(GroupLogError::StoreExists)
    ));

    let session = Session::new();
    let elsewhere = session.root.path().join("elsewhere");
    fs::create_dir(&elsewhere).unwrap();
    symlink(&elsewhere, session.group()).unwrap();
    assert!(GroupEventLog::create(&session.path).is_err());
    assert_eq!(fs::read_dir(&elsewhere).unwrap().count(), 0);

    let (session, log) = Session::with_store();
    drop(log);
    assert!(matches!(
        GroupEventLog::create(&session.path),
        Err(GroupLogError::StoreExists)
    ));
}

#[test]
fn a_directory_without_control_evidence_is_never_adopted() {
    let session = Session::new();
    let group = session.group();
    fs::create_dir(&group).unwrap();
    fs::set_permissions(&group, fs::Permissions::from_mode(0o700)).unwrap();
    fs::create_dir(group.join("recovery")).unwrap();
    fs::set_permissions(group.join("recovery"), fs::Permissions::from_mode(0o700)).unwrap();
    for name in ["events.jsonl", "events.lock"] {
        fs::write(group.join(name), paused(1, 1).bytes()).unwrap();
        fs::set_permissions(group.join(name), fs::Permissions::from_mode(0o600)).unwrap();
    }
    let before = tree(&session.path);
    assert!(matches!(
        GroupEventLogReader::open(&session.path),
        Err(GroupLogError::InvalidControlRecord(_))
    ));
    assert_eq!(tree(&session.path), before);
}

// --- Identity -----------------------------------------------------------------------------

/// A held handle must refuse to read or write after `change`, and write nothing anywhere.
fn assert_held_handle_fails_closed(change: impl FnOnce(&Session)) {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    let mut reader = GroupEventLogReader::open(&session.path).unwrap();
    change(&session);
    assert!(log.append(&paused(2, 2)).is_err());
    assert!(log.poll().is_err());
    assert!(reader.poll().is_err());
    assert!(reader.read_after(0, 10).is_err());
}

#[test]
fn replacing_the_log_with_identical_bytes_invalidates_held_handles() {
    assert_held_handle_fails_closed(|session| {
        let bytes = session.log_bytes();
        let replacement = session.group().join("replacement");
        fs::write(&replacement, &bytes).unwrap();
        fs::set_permissions(&replacement, fs::Permissions::from_mode(0o600)).unwrap();
        fs::rename(&replacement, session.log_path()).unwrap();
    });
}

#[test]
fn a_log_replaced_with_identical_bytes_also_fails_a_cold_open() {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    drop(log);
    let bytes = session.log_bytes();
    let replacement = session.group().join("replacement");
    fs::write(&replacement, &bytes).unwrap();
    fs::set_permissions(&replacement, fs::Permissions::from_mode(0o600)).unwrap();
    fs::rename(&replacement, session.log_path()).unwrap();
    assert!(matches!(
        GroupEventLogReader::open(&session.path),
        Err(GroupLogError::InvalidControlRecord(_))
    ));
}

#[test]
fn replacing_the_lock_invalidates_held_handles() {
    assert_held_handle_fails_closed(|session| {
        let lock = session.group().join("events.lock");
        fs::remove_file(&lock).unwrap();
        fs::write(&lock, b"").unwrap();
        fs::set_permissions(&lock, fs::Permissions::from_mode(0o600)).unwrap();
    });
}

#[test]
fn renaming_or_replacing_the_group_directory_invalidates_held_handles() {
    assert_held_handle_fails_closed(|session| {
        fs::rename(session.group(), session.path.join("moved")).unwrap();
    });
    assert_held_handle_fails_closed(|session| {
        fs::rename(session.group(), session.path.join("moved")).unwrap();
        fs::create_dir(session.group()).unwrap();
        fs::set_permissions(session.group(), fs::Permissions::from_mode(0o700)).unwrap();
    });
}

#[test]
fn renaming_the_session_never_writes_through_the_old_handle() {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    let moved = session.root.path().join("moved");
    fs::rename(&session.path, &moved).unwrap();
    let before = fs::read(moved.join("group/events.jsonl")).unwrap();
    assert!(log.append(&paused(2, 2)).is_err());
    assert_eq!(fs::read(moved.join("group/events.jsonl")).unwrap(), before);
    assert!(!session.path.exists());
}

#[test]
fn a_deleted_session_is_not_recreated() {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    let mut reader = GroupEventLogReader::open(&session.path).unwrap();
    fs::remove_dir_all(&session.path).unwrap();
    assert!(log.append(&paused(2, 2)).is_err());
    assert!(log.reconcile(paused(2, 2).identity()).is_err());
    assert!(reader.poll().is_err());
    assert!(!session.path.exists());

    fs::create_dir(&session.path).unwrap();
    assert!(log.append(&paused(2, 2)).is_err());
    assert_eq!(fs::read_dir(&session.path).unwrap().count(), 0);
}

#[test]
fn symlinked_directories_and_leaves_are_refused() {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    drop(log);

    let alias = session.root.path().join("alias");
    symlink(&session.path, &alias).unwrap();
    assert!(GroupEventLogReader::open(&alias).is_err());
    assert!(GroupEventLog::open_existing(&alias).is_err());

    let elsewhere = session.root.path().join("real-group");
    fs::rename(session.group(), &elsewhere).unwrap();
    symlink(&elsewhere, session.group()).unwrap();
    assert!(GroupEventLogReader::open(&session.path).is_err());
    fs::remove_file(session.group()).unwrap();
    fs::rename(&elsewhere, session.group()).unwrap();

    for leaf in ["events.jsonl", "events.lock", "events.commit"] {
        let path = session.group().join(leaf);
        let kept = session.group().join("kept");
        fs::rename(&path, &kept).unwrap();
        symlink(&kept, &path).unwrap();
        assert!(GroupEventLogReader::open(&session.path).is_err(), "{leaf}");
        assert!(
            GroupEventLog::open_existing(&session.path).is_err(),
            "{leaf}"
        );
        fs::remove_file(&path).unwrap();
        fs::rename(&kept, &path).unwrap();
    }
    assert_eq!(rows(&session.path).len(), 1);
}

#[test]
fn hard_linked_leaves_are_refused_cold_and_held() {
    for leaf in ["events.jsonl", "events.lock"] {
        let (session, mut log) = Session::with_store();
        commit(&mut log, 1);
        let alias = session.root.path().join("alias");
        fs::hard_link(session.group().join(leaf), &alias).unwrap();
        let before = session.log_bytes();
        assert!(log.append(&paused(2, 2)).is_err(), "{leaf}");
        assert!(GroupEventLogReader::open(&session.path).is_err(), "{leaf}");
        assert!(
            GroupEventLog::open_existing(&session.path).is_err(),
            "{leaf}"
        );
        assert_eq!(session.log_bytes(), before);
    }
}

#[test]
fn a_session_directory_link_is_refused_without_changing_host_permissions() {
    let (session, log) = Session::with_store();
    drop(log);
    fs::set_permissions(&session.path, fs::Permissions::from_mode(0o777)).unwrap();
    assert!(GroupEventLogReader::open(&session.path).is_ok());
    assert_eq!(fs::metadata(&session.path).unwrap().mode() & 0o777, 0o777);
    let alias = session.root.path().join("alias");
    symlink(&session.path, &alias).unwrap();
    assert!(GroupEventLogReader::open(&alias).is_err());
    assert_eq!(fs::metadata(&session.path).unwrap().mode() & 0o777, 0o777);
}

// --- Warm path ----------------------------------------------------------------------------

#[test]
fn a_warm_poll_reads_no_log_bytes_and_writes_nothing() {
    let (session, mut log) = Session::with_store();
    for sequence in 1..=20 {
        commit(&mut log, sequence);
    }
    let mut reader = GroupEventLogReader::open(&session.path).unwrap();
    let cold = reader.io_counters();
    assert_eq!(cold.full_scans, 1);
    let before = tree(&session.path);
    let modified = fs::metadata(session.log_path())
        .unwrap()
        .modified()
        .unwrap();

    const POLLS: u64 = 100;
    for _ in 0..POLLS {
        assert_eq!(reader.poll().unwrap().new_rows, 0);
    }
    let warm = reader.io_counters();
    assert_eq!(warm.full_scans, cold.full_scans);
    assert_eq!(warm.log_bytes_read, cold.log_bytes_read);
    assert_eq!(warm.log_writes, 0);
    assert_eq!(warm.log_syncs, 0);
    assert_eq!(warm.control_writes, 0);
    assert_eq!(warm.control_reads, cold.control_reads + 2 * POLLS);
    assert_eq!(warm.identity_checks, cold.identity_checks + POLLS);
    assert_eq!(tree(&session.path), before);
    assert_eq!(
        fs::metadata(session.log_path())
            .unwrap()
            .modified()
            .unwrap(),
        modified
    );
}

#[test]
fn a_new_row_costs_only_its_own_bytes() {
    let (session, mut log) = Session::with_store();
    for sequence in 1..=20 {
        commit(&mut log, sequence);
    }
    let mut reader = GroupEventLogReader::open(&session.path).unwrap();
    let cold = reader.io_counters();
    let next = commit(&mut log, 21);
    assert_eq!(reader.poll().unwrap().new_rows, 1);
    let warm = reader.io_counters();
    assert_eq!(warm.full_scans, cold.full_scans);
    assert_eq!(
        warm.log_bytes_read - cold.log_bytes_read,
        next.bytes().len() as u64 + 1
    );
}

#[test]
fn a_warm_poll_does_not_defend_a_held_prefix_but_a_cold_open_does() {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    commit(&mut log, 2);
    let mut reader = GroupEventLogReader::open(&session.path).unwrap();
    let edited =
        String::from_utf8(session.log_bytes())
            .unwrap()
            .replacen("\"atMs\":1", "\"atMs\":7", 1);
    let mut file = fs::OpenOptions::new()
        .write(true)
        .open(session.log_path())
        .unwrap();
    file.write_all(edited.as_bytes()).unwrap();
    drop(file);

    // The documented limit, and proof that a warm poll does not reread history.
    assert_eq!(reader.poll().unwrap().new_rows, 0);
    assert!(GroupEventLogReader::open(&session.path).is_err());
}

#[test]
fn a_size_regression_invalidates_held_handles_for_good() {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    commit(&mut log, 2);
    let mut reader = GroupEventLogReader::open(&session.path).unwrap();
    let file = fs::OpenOptions::new()
        .write(true)
        .open(session.log_path())
        .unwrap();
    let length = file.metadata().unwrap().len();
    file.set_len(length - 1).unwrap();
    assert!(matches!(reader.poll(), Err(GroupLogError::Stale { .. })));
    assert!(matches!(
        log.append(&paused(3, 3)),
        Err(GroupLogError::Stale { .. })
    ));
    file.set_len(length).unwrap();
    assert!(matches!(reader.poll(), Err(GroupLogError::Stale { .. })));
    assert!(matches!(
        log.append(&paused(3, 3)),
        Err(GroupLogError::Stale { .. })
    ));
}

#[test]
fn a_repair_by_another_handle_requires_a_reopen() {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    session.append_raw(b"{\"torn");
    let mut reader = GroupEventLogReader::open(&session.path).unwrap();
    log.poll().unwrap();
    let repair = GroupTailRepairRequest {
        expected_sequence: 1,
        tail: log.status().incomplete_tail.unwrap(),
    };
    assert!(matches!(
        log.repair_tail(&repair).unwrap(),
        GroupTailRepairOutcome::Repaired(_)
    ));
    assert!(matches!(reader.poll(), Err(GroupLogError::Stale { .. })));
    assert_eq!(status(&session.path).incomplete_tail, None);
}

#[test]
fn a_blocked_reader_recovers_once_the_lock_is_free() {
    let (session, mut log) = Session::with_store();
    commit(&mut log, 1);
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(session.group().join("events.lock"))
        .unwrap();
    fs2::FileExt::lock_exclusive(&lock).unwrap();
    let started = std::time::Instant::now();
    assert!(matches!(
        GroupEventLogReader::open(&session.path),
        Err(GroupLogError::Busy)
    ));
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "the wait is bounded"
    );
    fs2::FileExt::unlock(&lock).unwrap();
    assert_eq!(rows(&session.path).len(), 1);
}
