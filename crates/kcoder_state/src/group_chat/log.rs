//! Reader and writer handles and the append transaction. See the module documentation for
//! the commit protocol and the outcome contract.
use super::binding::{LogAccess, StoreBinding};
use super::control::{self, CommitPrefix, ControlBinding, IntentRecord};
use super::fault::{self, FaultPoint};
use super::model::{
    GroupAppendOutcome, GroupAppendReceipt, GroupAppendRejection, GroupAppendRequest,
    GroupEventIdentity, GroupLogCompatibility, GroupLogError, GroupLogIoCounters, GroupLogPage,
    GroupLogPoll, GroupLogRow, GroupLogStatus, GroupPendingAppend, GroupUncertainAppend,
    GroupWriteStage, io_storage,
};
use super::scan::LogIndex;
use kcoder_config::{PrivateLeaseMode, VerifiedPrivateLease};
use std::fs::File;
use std::io::{Seek, SeekFrom, Write};
use std::path::Path;

/// State shared by both handle kinds.
pub(super) struct LogCore {
    pub(super) binding: StoreBinding,
    pub(super) control: ControlBinding,
    pub(super) file: File,
    pub(super) index: LogIndex,
    pub(super) counters: GroupLogIoCounters,
    /// Set once a stale or invalid store is seen; the handle never recovers.
    stale: Option<&'static str>,
    /// As last read under the lock.
    pub(super) checkpoint: CommitPrefix,
    pub(super) intent: Option<IntentRecord>,
}

impl LogCore {
    fn cold_open(binding: StoreBinding, file: File) -> Result<Self, GroupLogError> {
        let lease = binding.lock(PrivateLeaseMode::Shared)?;
        let (control, checkpoint) = control::read_checkpoint(binding.group(), None)?;
        if control.log_identity != *binding.log_identity() {
            return Err(GroupLogError::InvalidControlRecord(
                "commit checkpoint names another log file",
            ));
        }
        let mut core = Self {
            binding,
            control,
            file,
            index: LogIndex::new(),
            counters: GroupLogIoCounters::default(),
            stale: None,
            checkpoint,
            intent: None,
        };
        core.refresh(false)?;
        drop(lease);
        Ok(core)
    }

    pub(super) fn exclusive(&self) -> Result<VerifiedPrivateLease, GroupLogError> {
        self.binding.lock(PrivateLeaseMode::Exclusive)
    }

    /// Runs with the lock held, shared or exclusive, so the checkpoint, the intent and the
    /// log length all belong to one moment. Without new data the cost is the path depth
    /// plus two small control reads. Returns the rows confirmed now.
    pub(super) fn refresh(&mut self, rescan_suffix: bool) -> Result<u64, GroupLogError> {
        if let Some(reason) = self.stale {
            return Err(GroupLogError::Stale { reason });
        }
        let refreshed = self.refresh_bound(rescan_suffix);
        match &refreshed {
            Err(GroupLogError::Stale { reason }) => self.stale = Some(reason),
            Err(GroupLogError::Storage { .. } | GroupLogError::Busy) | Ok(_) => {}
            // The index stopped partway through something invalid; it cannot resume.
            Err(_) => self.stale = Some("store failed validation"),
        }
        refreshed
    }

    fn refresh_bound(&mut self, rescan_suffix: bool) -> Result<u64, GroupLogError> {
        self.verify_binding()?;
        let group = self.binding.group();
        let (_, checkpoint) = control::read_checkpoint(group, Some(&self.control))?;
        let intent = control::read_intent(group, &self.control)?;
        self.counters.control_reads += 2;
        let target = confirmed_target(&checkpoint, intent.as_ref())?;
        let size = self
            .file
            .metadata()
            .map_err(io_storage("inspect event log"))?
            .len();
        let new_rows =
            self.index
                .advance(&self.file, &target, size, rescan_suffix, &mut self.counters)?;
        self.checkpoint = checkpoint;
        self.intent = intent;
        Ok(new_rows)
    }

    pub(super) fn verify_binding(&mut self) -> Result<(), GroupLogError> {
        self.counters.identity_checks += 1;
        self.binding.verify(&self.file)
    }

    pub(super) fn pending(&self) -> Option<&GroupPendingAppend> {
        self.intent.as_ref().map(|intent| &intent.pending)
    }

    fn status(&self) -> GroupLogStatus {
        GroupLogStatus {
            last_sequence: self.index.last_sequence(),
            committed_length: self.index.committed_length(),
            compatibility: self.index.compatibility(),
            pending: self.pending().cloned(),
            unconfirmed_suffix: self.index.unconfirmed_suffix(),
            incomplete_tail: self.index.tail().cloned(),
        }
    }

    fn poll(&mut self) -> Result<GroupLogPoll, GroupLogError> {
        let _lease = self.binding.lock(PrivateLeaseMode::Shared)?;
        let new_rows = self.refresh(false)?;
        Ok(GroupLogPoll {
            new_rows,
            status: self.status(),
        })
    }

    fn read_after(
        &mut self,
        after_sequence: u64,
        limit: usize,
    ) -> Result<GroupLogPage, GroupLogError> {
        let _lease = self.binding.lock(PrivateLeaseMode::Shared)?;
        self.refresh(false)?;
        let rows = self
            .index
            .read_rows(&self.file, after_sequence, limit, &mut self.counters)?;
        Ok(GroupLogPage {
            rows,
            status: self.status(),
        })
    }

    fn read_unconfirmed(&mut self, limit: usize) -> Result<Vec<GroupLogRow>, GroupLogError> {
        let _lease = self.binding.lock(PrivateLeaseMode::Shared)?;
        self.refresh(false)?;
        self.index
            .read_suffix_rows(&self.file, limit, &mut self.counters)
    }

    /// Every byte position is uncertain from the first write attempt on.
    fn write_line(&mut self, offset: u64, line: &[u8]) -> std::io::Result<()> {
        self.counters.log_writes += 1;
        let mut file = &self.file;
        file.seek(SeekFrom::Start(offset))?;
        if fault::hit(FaultPoint::PartialWrite) {
            file.write_all(&line[..line.len() / 2])?;
            fault::hit(FaultPoint::AfterPartialWrite);
            return Err(std::io::Error::other("injected partial write"));
        }
        file.write_all(line)
    }

    /// Writes the row again at its position. The bytes come from retained evidence.
    pub(super) fn rewrite_line(&mut self, offset: u64, line: &[u8]) -> std::io::Result<()> {
        if fault::hit(FaultPoint::RewriteWrite) {
            return Err(std::io::Error::other("injected rewrite failure"));
        }
        self.write_line(offset, line)
    }

    pub(super) fn sync_log(&mut self) -> std::io::Result<()> {
        self.counters.log_syncs += 1;
        self.file.sync_all()
    }

    pub(super) fn publish_checkpoint(&mut self, prefix: &CommitPrefix) -> anyhow::Result<()> {
        self.counters.control_writes += 1;
        control::write_checkpoint(self.binding.group(), &self.control, prefix)?;
        self.checkpoint = prefix.clone();
        Ok(())
    }

    pub(super) fn clear_intent(&mut self) -> anyhow::Result<()> {
        self.counters.control_writes += 1;
        control::remove_intent(self.binding.group())?;
        self.intent = None;
        Ok(())
    }
}

/// While an intent exists the confirmed prefix is its baseline. A checkpoint for its row
/// may be visible but not durable, and removing the intent is what confirms it. The
/// checkpoint can only be the baseline or the prefix covering that one row.
fn confirmed_target(
    checkpoint: &CommitPrefix,
    intent: Option<&IntentRecord>,
) -> Result<CommitPrefix, GroupLogError> {
    let Some(intent) = intent else {
        return Ok(checkpoint.clone());
    };
    if *checkpoint != intent.baseline && !intent.is_covered_by(checkpoint) {
        return Err(GroupLogError::InvalidControlRecord(
            "append intent and commit checkpoint disagree",
        ));
    }
    Ok(intent.baseline.clone())
}

/// Read-only access to an existing store. Opening creates and repairs nothing and leaves a
/// missing store missing. It takes a shared lease on the lock file that already exists, so
/// `Busy` is a normal answer while a writer is inside an append.
pub struct GroupEventLogReader {
    core: LogCore,
}

impl GroupEventLogReader {
    pub(super) fn read_call_process(
        &mut self,
        id: &kcoder_types::group_chat::GroupCallId,
        after: u64,
    ) -> anyhow::Result<Option<super::GroupCallProcessPage>> {
        let _snapshot = self.snapshot_lease()?;
        self.core.verify_binding()?;
        super::process::read_group_call_process(self.core.binding.group(), id, after)
    }

    /// Keep a multi-operation Native observation at one committed prefix.
    pub(super) fn snapshot_lease(&self) -> Result<VerifiedPrivateLease, GroupLogError> {
        self.core.binding.lock(PrivateLeaseMode::Shared)
    }

    /// A cold open scans the log once and fails on any invalid complete row.
    pub fn open(session_directory: &Path) -> Result<Self, GroupLogError> {
        let (binding, file) = StoreBinding::open(session_directory, LogAccess::ReadOnly)?;
        Ok(Self {
            core: LogCore::cold_open(binding, file)?,
        })
    }

    /// The store id and log identity this handle bound when it opened, without I/O. It never
    /// changes for the life of the handle, whose held file pins that identity. It says which
    /// log this is, not that the log is still current, and it authorizes nothing.
    pub(super) fn control_binding(&self) -> &ControlBinding {
        &self.core.control
    }

    /// The state after the latest refresh, without I/O.
    pub fn status(&self) -> GroupLogStatus {
        self.core.status()
    }

    /// Bounded identity and control-record checks; only new bytes are read. Never writes.
    pub fn poll(&mut self) -> Result<GroupLogPoll, GroupLogError> {
        self.core.poll()
    }

    /// Up to `limit` confirmed rows after `after_sequence`, capped at
    /// [`super::MAX_GROUP_LOG_PAGE_ROWS`]. Anything beyond the confirmed prefix is only
    /// described in the status, even if it has a complete newline.
    pub fn read_after(
        &mut self,
        after_sequence: u64,
        limit: usize,
    ) -> Result<GroupLogPage, GroupLogError> {
        self.core.read_after(after_sequence, limit)
    }

    /// The exact complete rows beyond the confirmed prefix, for diagnosis. They are not
    /// committed history and must not be folded into state.
    pub fn read_unconfirmed(&mut self, limit: usize) -> Result<Vec<GroupLogRow>, GroupLogError> {
        self.core.read_unconfirmed(limit)
    }

    pub fn io_counters(&self) -> GroupLogIoCounters {
        self.core.counters
    }
}

/// Writer access. Every mutation holds the cross-process lock and rechecks the namespace
/// and control records, so a handle cannot act on what it saw earlier.
pub struct GroupEventLog {
    pub(super) core: LogCore,
}

impl GroupEventLog {
    /// Publishes a new store under an existing session directory. Any entry already named
    /// `group` is refused, never adopted.
    pub fn create(session_directory: &Path) -> Result<Self, GroupLogError> {
        let (binding, file) = StoreBinding::create(session_directory)?;
        Ok(Self {
            core: LogCore::cold_open(binding, file)?,
        })
    }

    /// Opens a store that already exists; a missing one stays missing.
    pub fn open_existing(session_directory: &Path) -> Result<Self, GroupLogError> {
        let (binding, file) = StoreBinding::open(session_directory, LogAccess::ReadWrite)?;
        Ok(Self {
            core: LogCore::cold_open(binding, file)?,
        })
    }

    /// The state after the latest refresh, without I/O.
    pub fn status(&self) -> GroupLogStatus {
        self.core.status()
    }

    /// See [`GroupEventLogReader::poll`].
    pub fn poll(&mut self) -> Result<GroupLogPoll, GroupLogError> {
        self.core.poll()
    }

    /// See [`GroupEventLogReader::read_after`].
    pub fn read_after(
        &mut self,
        after_sequence: u64,
        limit: usize,
    ) -> Result<GroupLogPage, GroupLogError> {
        self.core.read_after(after_sequence, limit)
    }

    /// See [`GroupEventLogReader::read_unconfirmed`].
    pub fn read_unconfirmed(&mut self, limit: usize) -> Result<Vec<GroupLogRow>, GroupLogError> {
        self.core.read_unconfirmed(limit)
    }

    pub fn io_counters(&self) -> GroupLogIoCounters {
        self.core.counters
    }

    /// Appends one row if `expected_sequence` is still the tail. An exact retry of a
    /// committed row returns its receipt instead of writing. `Err` means no log byte was
    /// attempted; settling an earlier intent may still have changed control records.
    pub fn append(
        &mut self,
        request: &GroupAppendRequest,
    ) -> Result<GroupAppendOutcome, GroupLogError> {
        let _lease = self.core.exclusive()?;
        self.core.refresh(true)?;
        // An intent this cannot settle stays in place, and `blocked` then reports it.
        self.settle_covered_intent()?;
        if let Some(rejection) = self.blocked() {
            return Ok(GroupAppendOutcome::Rejected(rejection));
        }
        let sequence = request.identity().sequence();
        let last_sequence = self.core.index.last_sequence();
        if sequence <= last_sequence {
            return self.answer_committed(request);
        }
        if request.expected_sequence() != last_sequence {
            return Ok(GroupAppendOutcome::Rejected(
                GroupAppendRejection::StaleRevision {
                    expected_sequence: request.expected_sequence(),
                    actual_sequence: last_sequence,
                },
            ));
        }
        self.write_row(request)
    }

    fn blocked(&self) -> Option<GroupAppendRejection> {
        if let Some(pending) = self.core.pending() {
            return Some(GroupAppendRejection::ReconciliationRequired(
                pending.clone(),
            ));
        }
        if let GroupLogCompatibility::ReadOnly { first_sequence, .. } =
            self.core.index.compatibility()
        {
            return Some(GroupAppendRejection::ReadOnly { first_sequence });
        }
        if let Some(suffix) = self.core.index.unconfirmed_suffix() {
            return Some(GroupAppendRejection::UnconfirmedSuffix(suffix));
        }
        self.core
            .index
            .tail()
            .cloned()
            .map(GroupAppendRejection::IncompleteTail)
    }

    /// The row is inside the confirmed prefix, so its checkpoint is the durability proof.
    /// Nothing here syncs, because a sync of existing bytes would prove nothing.
    fn answer_committed(
        &mut self,
        request: &GroupAppendRequest,
    ) -> Result<GroupAppendOutcome, GroupLogError> {
        let core = &mut self.core;
        let sequence = request.identity().sequence();
        let (offset, bytes) = core
            .index
            .row_bytes(&core.file, sequence, &mut core.counters)?;
        if bytes != request.bytes() {
            let existing = GroupEventIdentity::of(sequence, &bytes);
            return Ok(GroupAppendOutcome::Rejected(
                GroupAppendRejection::SequenceConflict { existing },
            ));
        }
        Ok(GroupAppendOutcome::AlreadyCommitted(GroupAppendReceipt {
            identity: request.identity().clone(),
            offset,
        }))
    }

    fn write_row(
        &mut self,
        request: &GroupAppendRequest,
    ) -> Result<GroupAppendOutcome, GroupLogError> {
        let baseline = self.core.index.prefix().clone();
        let offset = baseline.length;
        let committed = baseline
            .next(request.bytes())
            .ok_or(GroupLogError::InvalidRequest(
                "the log has no room for a row",
            ))?;
        let pending = GroupPendingAppend {
            identity: request.identity().clone(),
            offset,
        };
        let uncertain = |stage| {
            Ok(GroupAppendOutcome::Uncertain(GroupUncertainAppend {
                pending: pending.clone(),
                stage,
            }))
        };
        if fault::hit(FaultPoint::BeforeIntent) {
            return Err(io_storage("publish append intent")(std::io::Error::other(
                "injected failure before intent",
            )));
        }
        self.core.counters.control_writes += 1;
        let published = control::write_intent(
            self.core.binding.group(),
            &self.core.control,
            &pending,
            &baseline,
            request.bytes(),
        );
        match published {
            Ok(intent) => self.core.intent = Some(intent),
            Err(_) => {
                return Ok(GroupAppendOutcome::IntentUnconfirmed {
                    identity: request.identity().clone(),
                });
            }
        }
        // From here on the intent is durable, and every exit below leaves it in place
        // until the checkpoint that resolves it is durable too.
        if fault::hit(FaultPoint::AfterIntent) || self.core.verify_binding().is_err() {
            return uncertain(GroupWriteStage::Write);
        }
        let mut line = Vec::with_capacity(request.bytes().len() + 1);
        line.extend_from_slice(request.bytes());
        line.push(b'\n');
        if self.core.write_line(offset, &line).is_err() {
            return uncertain(GroupWriteStage::Write);
        }
        if fault::hit(FaultPoint::AfterWriteBeforeSync)
            || fault::hit(FaultPoint::LogSync)
            || self.core.sync_log().is_err()
        {
            return uncertain(GroupWriteStage::Sync);
        }
        if fault::hit(FaultPoint::AfterSyncBeforeCheckpoint) || self.core.verify_binding().is_err()
        {
            return uncertain(GroupWriteStage::Sync);
        }
        if self.core.publish_checkpoint(&committed).is_err() {
            return uncertain(GroupWriteStage::Commit);
        }
        if fault::hit(FaultPoint::AfterCheckpoint)
            || self.core.verify_binding().is_err()
            || self.core.clear_intent().is_err()
        {
            return uncertain(GroupWriteStage::Cleanup);
        }
        self.core
            .index
            .record_commit(offset, request.bytes().len(), committed);
        if fault::hit(FaultPoint::AfterIntentRemovalBeforeReceipt) {
            return uncertain(GroupWriteStage::Cleanup);
        }
        Ok(GroupAppendOutcome::Committed(GroupAppendReceipt {
            identity: request.identity().clone(),
            offset,
        }))
    }
}
