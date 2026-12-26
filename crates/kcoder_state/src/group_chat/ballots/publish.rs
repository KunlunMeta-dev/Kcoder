//! Writing and reading one record. See the module documentation for what each outcome claims.
use super::super::binding::is_missing;
use super::envelope::{decode, read_bounded, record_file_name, retained_file_name};
use super::fault::{self, BallotFaultPoint};
use super::model::{
    GroupBallotRecordProblem as Problem, GroupBallotUnresolvedReason as Unresolved,
    GroupBallotWriteOutcome as Outcome,
};
use super::store::PrivateStore;
use super::{MAX_GROUP_BALLOT_RECORD_BYTES, MAX_RETAINED_BALLOT_COPIES};
use kcoder_config::PortableLeaseIdentity;
use kcoder_types::group_chat::{PrivateBallotRecord, SealedBallotRef};
use std::ffi::OsStr;

enum EntryRead {
    Absent,
    Bytes(Vec<u8>, PortableLeaseIdentity),
    Problem(Problem),
}

/// A decoded copy of one record. It must not leave this module group.
pub(super) struct StoredCopy {
    pub(super) bytes: Vec<u8>,
    pub(super) record: PrivateBallotRecord,
    identity: PortableLeaseIdentity,
}

/// What exists for one reference. A retained copy only stands in when the named entry is gone,
/// which happens if a process dies between the two renames of a re-publication.
pub(super) enum Lookup {
    Absent,
    Named(StoredCopy),
    Retained(StoredCopy),
    Broken(Problem),
}

impl Lookup {
    pub(super) fn copy(self) -> Result<Option<StoredCopy>, Problem> {
        match self {
            Self::Absent => Ok(None),
            Self::Named(copy) | Self::Retained(copy) => Ok(Some(copy)),
            Self::Broken(problem) => Err(problem),
        }
    }
}

fn unresolved_for(problem: Problem) -> Outcome {
    Outcome::Unresolved(match problem {
        Problem::UnsafeEntry => Unresolved::UnsafeEntry,
        Problem::ForeignStore => Unresolved::ForeignEntry,
        _ => Unresolved::InvalidEntry,
    })
}

impl PrivateStore {
    /// Opens no link and no alias: the handle's identity applies the private owner, mode and
    /// single-link checks to the object actually opened.
    fn read_entry(&self, name: &str) -> EntryRead {
        let file = match self.records.open_regular_file(OsStr::new(name)) {
            Ok(file) => file,
            Err(error) if is_missing(&error) => return EntryRead::Absent,
            Err(_) => return EntryRead::Problem(Problem::UnsafeEntry),
        };
        let Ok(identity) = self.records.portable_regular_handle_identity(&file) else {
            return EntryRead::Problem(Problem::UnsafeEntry);
        };
        self.count(|counters| counters.record_reads += 1);
        match read_bounded(&file, MAX_GROUP_BALLOT_RECORD_BYTES) {
            Ok(Some(bytes)) => {
                self.count(|counters| counters.record_bytes_read += bytes.len() as u64);
                EntryRead::Bytes(bytes, identity)
            }
            Ok(None) => EntryRead::Problem(Problem::Oversized),
            Err(_) => EntryRead::Problem(Problem::Unreadable),
        }
    }

    fn read_copy(
        &self,
        reference: &SealedBallotRef,
        name: &str,
    ) -> Result<Option<StoredCopy>, Problem> {
        match self.read_entry(name) {
            EntryRead::Absent => Ok(None),
            EntryRead::Problem(problem) => Err(problem),
            EntryRead::Bytes(bytes, identity) => {
                let record = decode(&self.binding, reference, &bytes)?;
                Ok(Some(StoredCopy {
                    bytes,
                    record,
                    identity,
                }))
            }
        }
    }

    /// One exact open in the normal case. It reads, and it changes nothing.
    pub(super) fn lookup(&self, reference: &SealedBallotRef) -> Lookup {
        match self.read_copy(reference, &record_file_name(reference)) {
            Ok(Some(copy)) => Lookup::Named(copy),
            Ok(None) => self.lookup_retained(reference),
            Err(problem) => Lookup::Broken(problem),
        }
    }

    /// Slots fill upward and only the newest is ever released, by a failed re-publication
    /// restoring it, so the first gap ends the search.
    fn lookup_retained(&self, reference: &SealedBallotRef) -> Lookup {
        let mut found: Option<StoredCopy> = None;
        for slot in 1..=MAX_RETAINED_BALLOT_COPIES {
            match self.read_copy(reference, &retained_file_name(reference, slot)) {
                Ok(None) => break,
                Ok(Some(copy)) => match &found {
                    Some(first) if first.bytes != copy.bytes => {
                        return Lookup::Broken(Problem::Ambiguous);
                    }
                    Some(_) => {}
                    None => found = Some(copy),
                },
                Err(problem) => return Lookup::Broken(problem),
            }
        }
        found.map_or(Lookup::Absent, Lookup::Retained)
    }

    /// Writes one record. The caller holds the exclusive private lock. Existing bytes are
    /// never adopted as durable: identical content is published again by this call.
    pub(super) fn write_record(&self, record: &PrivateBallotRecord, expected: &[u8]) -> Outcome {
        let reference = &record.ballot_ref;
        let name = record_file_name(reference);
        match self.lookup(reference) {
            Lookup::Absent => self.publish_new(reference, &name, expected),
            Lookup::Retained(copy) if copy.bytes == expected => {
                self.publish_new(reference, &name, expected)
            }
            Lookup::Named(copy) if copy.bytes == expected => {
                self.republish(reference, &name, expected, &copy.identity)
            }
            Lookup::Named(_) | Lookup::Retained(_) => Outcome::Conflict,
            Lookup::Broken(problem) => unresolved_for(problem),
        }
    }

    /// No-replace publication. The temporary file is flushed before any name exists, and the
    /// final name is linked to it, so a visible name always has complete bytes. An `Err` does
    /// not prove the name is absent: the directory sync comes after the link.
    fn publish_new(&self, reference: &SealedBallotRef, name: &str, expected: &[u8]) -> Outcome {
        let mut observed = None;
        self.count(|counters| counters.record_writes += 1);
        let published = self.records.atomic_publish_observed_from_reader(
            OsStr::new(name),
            &mut &expected[..],
            false,
            || {
                self.verify()?;
                Ok(())
            },
            |file| {
                observed = Some(self.records.portable_regular_handle_identity(file)?);
                anyhow::ensure!(
                    !fault::hit(BallotFaultPoint::AfterStaged),
                    "injected failure after staging"
                );
                Ok(())
            },
        );
        match (published, observed) {
            (Ok(length), Some(identity)) if length == expected.len() as u64 => {
                self.confirm(name, expected, &identity, Outcome::Written)
            }
            _ => self.classify_failure(reference, expected),
        }
    }

    /// Re-establishes durability for bytes that are already there, whose earlier sync may have
    /// failed. A sync with nothing new to write proves nothing, so this writes a fresh file and
    /// syncs it, moves the actual prior entry to a retained name and validates it there, then
    /// publishes without replacing. Failure leaves the prior entry named or retained.
    fn republish(
        &self,
        reference: &SealedBallotRef,
        name: &str,
        expected: &[u8],
        prior: &PortableLeaseIdentity,
    ) -> Outcome {
        let slot = match self.free_slot(reference) {
            Ok(Some(slot)) => slot,
            Ok(None) => return Outcome::Unresolved(Unresolved::RetentionExhausted),
            Err(outcome) => return outcome,
        };
        let mut checks = 0;
        self.count(|counters| counters.record_writes += 1);
        let published = self.records.publish_retaining_previous(
            OsStr::new(name),
            &mut &expected[..],
            OsStr::new(&slot),
            |file| {
                checks += 1;
                anyhow::ensure!(
                    checks < 2 || !fault::hit(BallotFaultPoint::AfterPreviousRetained),
                    "injected failure after retaining the prior entry"
                );
                let identity = self.records.portable_regular_handle_identity(file)?;
                anyhow::ensure!(identity == *prior, "the prior entry changed");
                let bytes = read_bounded(file, MAX_GROUP_BALLOT_RECORD_BYTES)?;
                anyhow::ensure!(
                    bytes.as_deref() == Some(expected),
                    "the prior entry changed"
                );
                Ok(())
            },
        );
        let identity = published
            .ok()
            .and_then(|file| self.records.portable_regular_handle_identity(&file).ok());
        match identity {
            Some(identity) => self.confirm(name, expected, &identity, Outcome::Reestablished),
            None => self.classify_failure(reference, expected),
        }
    }

    /// The first retained slot not in use. A bounded probe of fixed names, never a listing.
    fn free_slot(&self, reference: &SealedBallotRef) -> Result<Option<String>, Outcome> {
        for slot in 1..=MAX_RETAINED_BALLOT_COPIES {
            let name = retained_file_name(reference, slot);
            match self.records.open_entry_handle(OsStr::new(&name)) {
                Err(error) if is_missing(&error) => return Ok(Some(name)),
                Ok(_) => {}
                Err(_) => return Err(Outcome::Unresolved(Unresolved::UnsafeEntry)),
            }
        }
        Ok(None)
    }

    /// The final identity check of a publication that reported success. It reads the name
    /// again as a safe single-link file holding exactly the bytes that were flushed.
    fn confirm(
        &self,
        name: &str,
        expected: &[u8],
        identity: &PortableLeaseIdentity,
        success: Outcome,
    ) -> Outcome {
        let matches = match self.read_entry(name) {
            EntryRead::Bytes(bytes, found) => found == *identity && bytes == expected,
            EntryRead::Absent | EntryRead::Problem(_) => false,
        };
        if !matches {
            return Outcome::Unresolved(Unresolved::DurabilityUnconfirmed);
        }
        if self.verify().is_err() {
            return Outcome::Unresolved(Unresolved::StoreChanged);
        }
        if fault::hit(BallotFaultPoint::BeforeReceipt) {
            return Outcome::Unresolved(Unresolved::DurabilityUnconfirmed);
        }
        success
    }

    /// What a failed publication left behind, without touching any of it.
    fn classify_failure(&self, reference: &SealedBallotRef, expected: &[u8]) -> Outcome {
        if self.verify().is_err() {
            return Outcome::Unresolved(Unresolved::StoreChanged);
        }
        match self.lookup(reference) {
            Lookup::Absent => Outcome::NotPublished,
            Lookup::Named(copy) if copy.bytes == expected => {
                Outcome::Unresolved(Unresolved::DurabilityUnconfirmed)
            }
            Lookup::Retained(copy) if copy.bytes == expected => {
                Outcome::Unresolved(Unresolved::RetainedCopyOnly)
            }
            Lookup::Named(_) | Lookup::Retained(_) => Outcome::Conflict,
            Lookup::Broken(problem) => unresolved_for(problem),
        }
    }
}
