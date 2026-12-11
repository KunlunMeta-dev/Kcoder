//! Real-log fixtures shared by the ballot module tests and `tests/group_chat_ballots.rs`, which
//! loads this file by path. Each crate uses a part of it, hence `dead_code`. Rows are committed
//! through the real `GroupEventLog`, so what the store sees is what a coordinator would see.
#![allow(dead_code)]

use super::*;

pub(super) const REASON: &str = "vote-reason-marker-机密";

pub(super) struct Room {
    _root: tempfile::TempDir,
    pub(super) path: PathBuf,
    pub(super) log: GroupEventLog,
    pub(super) script: Script,
    written: usize,
}

impl Room {
    pub(super) fn from_script(script: Script) -> Self {
        let root = tempfile::tempdir().unwrap();
        let path = std::fs::canonicalize(root.path()).unwrap().join("session");
        std::fs::create_dir(&path).unwrap();
        let log = GroupEventLog::create(&path).unwrap();
        let mut room = Self {
            _root: root,
            path,
            log,
            script,
            written: 0,
        };
        room.flush();
        room
    }

    /// Two decisions open at ballot revision 1, with a roster of three.
    pub(super) fn voting() -> Self {
        Self::from_script(voting())
    }

    /// Commits every scripted row not yet in the log.
    pub(super) fn flush(&mut self) {
        for row in &self.script.rows[self.written..] {
            let request = GroupAppendRequest::new(row.sequence() - 1, row).unwrap();
            let outcome = self.log.append(&request).unwrap();
            assert!(
                matches!(outcome, GroupAppendOutcome::Committed(_)),
                "{outcome:?}"
            );
        }
        self.written = self.script.rows.len();
    }

    pub(super) fn ok(&mut self, event: Event) {
        self.script.ok(event);
        self.flush();
    }

    pub(super) fn store(&self) -> GroupBallotCoordinator {
        GroupBallotCoordinator::create(&self.path, room_id()).unwrap()
    }

    pub(super) fn reopen(&self) -> GroupBallotCoordinator {
        GroupBallotCoordinator::open_existing(&self.path, room_id()).unwrap()
    }

    pub(super) fn start(&mut self, id: &str, who: &str) {
        ballot_call(&mut self.script, id, who);
        self.flush();
    }

    /// The one public settlement that makes `receipts` accepted.
    pub(super) fn settle(&mut self, id: &str, receipts: &[SealedBallotReceipt]) {
        self.script.submit(id, sealed(receipts.to_vec()));
        self.flush();
    }

    pub(super) fn fail(&mut self, id: &str, outcome: GroupCallOutcome) {
        self.script.end(id, outcome);
        self.flush();
    }

    pub(super) fn group(&self) -> PathBuf {
        self.path.join("group")
    }

    pub(super) fn ballots(&self) -> PathBuf {
        self.group().join("ballots")
    }

    pub(super) fn records(&self) -> PathBuf {
        self.ballots().join("records")
    }

    pub(super) fn record_file(&self, reference: &str) -> PathBuf {
        self.records()
            .join(format!("{}.ballot", digest_of(reference)))
    }

    pub(super) fn retained_file(&self, reference: &str, slot: u32) -> PathBuf {
        self.records()
            .join(format!("{}.retained-{slot}", digest_of(reference)))
    }

    pub(super) fn record_names(&self) -> BTreeSet<String> {
        std::fs::read_dir(self.records())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect()
    }
}

pub(super) fn digest_of(reference: &str) -> String {
    format!("{:x}", Sha256::digest(reference.as_bytes()))
}

pub(super) fn record(
    reference: &str,
    id: &str,
    who: &str,
    decision: &str,
    choice: BallotChoice,
) -> PrivateBallotRecord {
    PrivateBallotRecord::new(
        SealedBallotRef::new(reference),
        call(id),
        Ballot {
            decision_id: decision_id(decision),
            member_id: member(who),
            option_revision: 1,
            ballot_revision: 1,
            choice,
            reason: REASON.into(),
        },
    )
}

pub(super) fn rank(options: &[&str]) -> BallotChoice {
    BallotChoice::Ranked {
        ranking: options.iter().copied().map(option_id).collect(),
    }
}

/// A ballot of `m1` on `d1`, whose options are `a` and `b`.
pub(super) fn vote(reference: &str, id: &str, options: &[&str]) -> PrivateBallotRecord {
    record(reference, id, "m1", "d1", rank(options))
}

pub(super) fn receipts(records: &[PrivateBallotRecord]) -> Vec<SealedBallotReceipt> {
    records.iter().map(PrivateBallotRecord::receipt).collect()
}

pub(super) fn outcomes(report: &GroupBallotSealReport) -> Vec<GroupBallotWriteOutcome> {
    report.results().iter().map(|item| item.outcome).collect()
}

/// A report already checked to be ready. Most tests need only that check, so unlike the
/// report itself this may be dropped.
#[derive(Debug)]
pub(super) struct Ready(GroupBallotSealReport);

impl std::ops::Deref for Ready {
    type Target = GroupBallotSealReport;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

/// Seals and requires a whole, authoritative answer.
pub(super) fn seal_ready(
    store: &mut GroupBallotCoordinator,
    id: &str,
    records: &[PrivateBallotRecord],
) -> Ready {
    let report = store.seal_call_ballots(&call(id), records).unwrap();
    assert_eq!(
        report.disposition(),
        GroupBallotSealDisposition::Ready,
        "{report:?}"
    );
    assert_eq!(report.settlement_receipts().unwrap(), receipts(records));
    Ready(report)
}

pub(super) fn prepared(store: &mut GroupBallotCoordinator) -> Vec<PrivateBallotRecord> {
    store.prepare_accepted_ballots(1).unwrap().into_records()
}
