//! The narrow facade for the trusted group coordinator. It owns its projection reader, so the
//! public facts it acts on always come from this session's own log.
use super::super::{GroupProjectionReader, GroupProjectionRefresh, control::ControlBinding};
use super::envelope::encode;
use super::fault::{self, BallotFaultPoint};
use super::model::{
    GroupBallotError, GroupBallotIoCounters, GroupBallotReconciliation, GroupBallotRecordProblem,
    GroupBallotRejection, GroupBallotSealDisposition, GroupBallotSealReport,
    GroupBallotWriteOutcome, GroupBallotWriteResult, GroupPreparedBallots,
};
use super::store::{PrivateStore, SourceBinding};
use super::validate;
use crate::group_chat::GroupLogIoCounters;
use kcoder_config::PrivateLeaseMode;
use kcoder_types::group_chat::{GroupCallId, GroupRoomId, PrivateBallotRecord};
use std::fmt;
use std::path::Path;

/// Trusted-coordinator access to one room's private ballots. Synchronous, like the log: run it
/// on a bounded blocking worker owned by the host. See the module documentation.
pub struct GroupBallotCoordinator {
    store: PrivateStore,
    reader: GroupProjectionReader,
}

/// The only way public facts reach a decision here. The two held bindings are compared first,
/// so rows of another log are never even folded, and the live checks follow the refresh.
/// The caller holds the public shared lease.
fn refresh_source(
    store: &PrivateStore,
    reader: &mut GroupProjectionReader,
) -> Result<GroupProjectionRefresh, GroupBallotError> {
    store.source().ensure_same_log(reader.control_binding())?;
    let refresh = reader.refresh()?;
    store.verify()?;
    Ok(refresh)
}

impl GroupBallotCoordinator {
    pub(in super::super) fn ensure_log_binding(
        &self,
        binding: &ControlBinding,
    ) -> Result<(), GroupBallotError> {
        self.store.source().ensure_same_log(binding)
    }

    /// Publishes a new private store for an existing room. The room is read from the public
    /// log, so a store can only ever be bound to a room that log actually created.
    pub fn create(
        session_directory: &Path,
        expected_room: GroupRoomId,
    ) -> Result<Self, GroupBallotError> {
        let source = SourceBinding::open(session_directory)?;
        fault::hit(BallotFaultPoint::BeforeReaderOpen);
        let mut reader = GroupProjectionReader::open(session_directory, expected_room.clone())?;
        fault::hit(BallotFaultPoint::AfterReaderOpen);
        source.ensure_same_log(reader.control_binding())?;
        {
            let _source = source.lock_shared()?;
            let refresh = reader.refresh()?;
            source.verify()?;
            validate::ensure_clean(reader.projection(), &refresh)?;
        }
        let store = PrivateStore::create(source, &expected_room)?;
        store.verify()?;
        Ok(Self { store, reader })
    }

    /// Opens a store that already exists. This creates, repairs and chmods nothing, and a
    /// missing store stays missing.
    ///
    /// The reader opens the session separately, so the store id and pinned log identity it
    /// actually holds are compared with the private side's. A matching room id is not enough,
    /// and neither is both sides passing a live check, which each does at its own moment.
    pub fn open_existing(
        session_directory: &Path,
        expected_room: GroupRoomId,
    ) -> Result<Self, GroupBallotError> {
        let source = SourceBinding::open(session_directory)?;
        let store = PrivateStore::open(source, &expected_room)?;
        fault::hit(BallotFaultPoint::BeforeReaderOpen);
        let reader = GroupProjectionReader::open(session_directory, expected_room)?;
        fault::hit(BallotFaultPoint::AfterReaderOpen);
        store.source().ensure_same_log(reader.control_binding())?;
        store.verify()?;
        Ok(Self { store, reader })
    }

    /// Pairs this store with another reader, which no shipped path can do, so that the check
    /// made before each operation can be exercised on its own.
    #[cfg(test)]
    pub(super) fn replace_reader(&mut self, reader: GroupProjectionReader) {
        self.reader = reader;
    }

    /// Work done by the private store through this handle.
    pub fn io_counters(&self) -> GroupBallotIoCounters {
        self.store.counters()
    }

    /// Work done on the public log through this handle's reader.
    pub fn source_io_counters(&self) -> GroupLogIoCounters {
        self.reader.io_counters()
    }

    /// One incremental refresh under the public shared lease, then the check of `records`
    /// against what it confirmed. The lease is released before this returns.
    fn admit(
        &mut self,
        call_id: &GroupCallId,
        records: &[PrivateBallotRecord],
    ) -> Result<u64, GroupBallotError> {
        let _source = self.store.source().lock_shared()?;
        let refresh = refresh_source(&self.store, &mut self.reader)?;
        let projection = self.reader.projection();
        validate::ensure_clean(projection, &refresh)?;
        validate::admit_seal(projection, call_id, records)?;
        Ok(projection.observed_through())
    }

    /// Writes one call's ballots privately, before any public row mentions them.
    ///
    /// `Err` means no record was attempted. The answer otherwise is the report, which may be
    /// partial. This never writes a public row: a [`GroupBallotSealDisposition::Ready`] report
    /// gives receipts for the caller's single `CallSettled`, and until that row commits every
    /// record here is an orphan with no standing as a vote.
    pub fn seal_call_ballots(
        &mut self,
        call_id: &GroupCallId,
        records: &[PrivateBallotRecord],
    ) -> Result<GroupBallotSealReport, GroupBallotError> {
        self.admit(call_id, records)?;
        // Encoding everything first means an oversized record fails before any write.
        let encoded = records
            .iter()
            .map(|record| encode(&self.store.binding, record))
            .collect::<Result<Vec<_>, _>>()?;
        let results = self.write_batch(records, &encoded)?;
        fault::hit(BallotFaultPoint::BeforeSourceRecheck);
        let durable = results.iter().all(|item| item.outcome.is_durable());
        if !durable {
            return Ok(GroupBallotSealReport {
                results,
                disposition: GroupBallotSealDisposition::Incomplete,
                receipts: Vec::new(),
                source_sequence: None,
            });
        }
        // The public lease was not held across the syncs, so that a slow disk cannot stall the
        // writer. An unrelated row is fine; what matters is whether these records still fit.
        let (disposition, source_sequence) = match self.admit(call_id, records) {
            Ok(sequence) => (GroupBallotSealDisposition::Ready, Some(sequence)),
            Err(GroupBallotError::Rejected(rejection)) => {
                (GroupBallotSealDisposition::SourceChanged(rejection), None)
            }
            Err(_) => (GroupBallotSealDisposition::SourceUnconfirmed, None),
        };
        let receipts = match disposition {
            GroupBallotSealDisposition::Ready => {
                records.iter().map(PrivateBallotRecord::receipt).collect()
            }
            _ => Vec::new(),
        };
        Ok(GroupBallotSealReport {
            results,
            disposition,
            receipts,
            source_sequence,
        })
    }

    /// Stops at the first reference without an authoritative receipt, so the batch never
    /// spends more writes on what cannot be settled. Each reference still gets its own answer.
    fn write_batch(
        &self,
        records: &[PrivateBallotRecord],
        encoded: &[Vec<u8>],
    ) -> Result<Vec<GroupBallotWriteResult>, GroupBallotError> {
        let _private = self.store.lock(PrivateLeaseMode::Exclusive)?;
        self.store.verify()?;
        let mut results = Vec::with_capacity(records.len());
        let mut stopped = false;
        for (index, (record, bytes)) in records.iter().zip(encoded).enumerate() {
            let outcome = if stopped {
                GroupBallotWriteOutcome::NotAttempted
            } else {
                self.store.write_record(record, bytes)
            };
            stopped |= !outcome.is_durable();
            results.push(GroupBallotWriteResult {
                ballot_ref: record.ballot_ref.clone(),
                outcome,
            });
            if index + 1 < records.len() && fault::hit(BallotFaultPoint::BetweenRecords) {
                stopped = true;
            }
        }
        Ok(results)
    }

    /// Answers where one exact record stands after a lost reply or a restart. It only reads,
    /// so [`GroupBallotReconciliation::Orphan`] stays an orphan: to make it durable, seal it
    /// again while its call is pending.
    ///
    /// A hit in the understood rows stays a fact, whatever follows it, and a mismatch or a
    /// damaged record still fails. Only the current standing depends on the rest of the log, so
    /// [`GroupBallotReconciliation::Accepted`] and [`GroupBallotReconciliation::Voided`] need
    /// every confirmed row understood and nothing open. Otherwise the answer is
    /// [`GroupBallotReconciliation::AcceptedUnconfirmed`], which keeps the receipt and claims
    /// nothing about the round now.
    ///
    /// The answer compares a candidate with the stored record, and a ballot has few possible
    /// values, so this is a guessing oracle for anyone who can choose the candidate. Pass only
    /// a record the coordinator itself retained, and never expose this to a member or client.
    pub fn reconcile_record(
        &mut self,
        record: &PrivateBallotRecord,
    ) -> Result<GroupBallotReconciliation, GroupBallotError> {
        use GroupBallotReconciliation as Answer;

        record
            .validate_shape()
            .map_err(|_| GroupBallotRejection::InvalidRecord)?;
        let expected = encode(&self.store.binding, record)?;
        let _source = self.store.source().lock_shared()?;
        let refresh = refresh_source(&self.store, &mut self.reader)?;
        let projection = self.reader.projection();
        let clean = validate::ensure_clean(projection, &refresh).is_ok();
        let public = projection.ballot_receipt(&record.ballot_ref);
        let _private = self.store.lock(PrivateLeaseMode::Shared)?;
        let copy = match self.store.lookup(&record.ballot_ref).copy() {
            Ok(copy) => copy,
            Err(problem) => return Ok(Answer::Unreadable(problem)),
        };
        Ok(match (copy, public) {
            (Some(copy), _) if copy.bytes != expected => Answer::Conflict,
            (Some(_), Some(fact)) => {
                if fact.call_id != record.call_id || fact.receipt != record.receipt() {
                    Answer::Conflict
                } else if !clean {
                    Answer::AcceptedUnconfirmed {
                        settled_sequence: fact.sequence,
                        known_voided_sequence: fact.voided_at,
                    }
                } else if let Some(voided_sequence) = fact.voided_at {
                    Answer::Voided {
                        settled_sequence: fact.sequence,
                        voided_sequence,
                    }
                } else {
                    Answer::Accepted {
                        settled_sequence: fact.sequence,
                    }
                }
            }
            (None, Some(_)) => Answer::Unreadable(GroupBallotRecordProblem::Missing),
            (_, None) if !clean => Answer::Indeterminate,
            (Some(_), None) => Answer::Orphan,
            (None, None) => Answer::Absent,
        })
    }

    /// Loads the record behind every accepted receipt of one open round, for the coordinator
    /// to tally before it records `BallotsRevealed`. This is not a public query, and it grants
    /// no reveal permission: timing, tally policy and Native authorization belong to the host.
    ///
    /// Any receipt that cannot be resolved to exactly its record fails the whole call. It is
    /// never turned into an abstention or a missing response. Locks are taken public first.
    pub fn prepare_accepted_ballots(
        &mut self,
        ballot_revision: u32,
    ) -> Result<GroupPreparedBallots, GroupBallotError> {
        let _source = self.store.source().lock_shared()?;
        let refresh = refresh_source(&self.store, &mut self.reader)?;
        let projection = self.reader.projection();
        validate::ensure_clean(projection, &refresh)?;
        let accepted = validate::accepted_round(projection, ballot_revision)?;
        let _private = self.store.lock(PrivateLeaseMode::Shared)?;
        let mut records = Vec::with_capacity(accepted.len());
        for (reference, fact) in accepted {
            let failed = |problem| GroupBallotError::AcceptedRecord {
                ballot_ref: reference.clone(),
                problem,
            };
            let copy = self
                .store
                .lookup(reference)
                .copy()
                .map_err(failed)?
                .ok_or_else(|| failed(GroupBallotRecordProblem::Missing))?;
            validate::match_receipt(projection, fact, &copy.record).map_err(failed)?;
            records.push(copy.record);
        }
        self.store.verify()?;
        Ok(GroupPreparedBallots {
            ballot_revision,
            through_sequence: projection.observed_through(),
            records,
        })
    }
}

impl fmt::Debug for GroupBallotCoordinator {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("GroupBallotCoordinator")
            .field("counters", &self.store.counters())
            .finish_non_exhaustive()
    }
}
