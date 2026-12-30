//! Settling an intent, and tail repair. These are distinct: reconciliation decides whether
//! a row committed and never removes bytes; repair removes one final fragment, after
//! preserving it, and never touches the checkpoint or the intent.
use super::MAX_GROUP_EVENT_BYTES;
use super::control::{self, IntentRecord};
use super::fault::{self, FaultPoint};
use super::log::GroupEventLog;
use super::model::{
    GroupAppendReceipt, GroupEventIdentity, GroupIncompleteTail, GroupLogCompatibility,
    GroupLogError, GroupPendingAppend, GroupReconciliation, GroupTailRepairOutcome,
    GroupTailRepairReceipt, GroupTailRepairRejection, GroupTailRepairRequest,
    GroupUnresolvedDurability, GroupUnresolvedReason, io_storage, is_sha256_hex, sha256_hex,
    storage,
};
use super::scan::read_span;
use std::ffi::OsStr;
use std::io::Read;

fn unresolved(pending: &GroupPendingAppend, reason: GroupUnresolvedReason) -> GroupReconciliation {
    GroupReconciliation::Unresolved(GroupUnresolvedDurability {
        pending: pending.clone(),
        reason,
    })
}

fn artifact_name(tail: &GroupIncompleteTail) -> String {
    format!("tail-{}-{}-{}.bin", tail.offset, tail.length, tail.sha256)
}

impl GroupEventLog {
    /// Answers for one exact row from durable evidence, under the writer lock. Use it after
    /// any lost or uncertain reply, including from a new process with a kept identity.
    ///
    /// A row in the confirmed prefix is answered from the checkpoint. A complete row held
    /// by its own intent is never upgraded by syncing what is already cached, because a
    /// failed writeback can leave clean pages that a later sync does not write. The row is
    /// written again from the intent's authenticated bytes, that new write is synchronized
    /// and read back, and only then is it committed. Whatever cannot be proven stays
    /// [`GroupReconciliation::Unresolved`] with mutation blocked.
    ///
    /// `Err` leaves the outcome open: repeat the call. It may follow control changes.
    pub fn reconcile(
        &mut self,
        identity: &GroupEventIdentity,
    ) -> Result<GroupReconciliation, GroupLogError> {
        if !identity.is_well_formed() {
            return Err(GroupLogError::InvalidRequest("identity is malformed"));
        }
        let _lease = self.core.exclusive()?;
        self.core.refresh(true)?;
        if let Some(unsettled) = self.settle_covered_intent()? {
            return Ok(unsettled);
        }
        let sequence = identity.sequence();
        let last_sequence = self.core.index.last_sequence();
        if sequence <= last_sequence {
            return self.answer_from_prefix(identity);
        }
        match self.core.intent.clone() {
            Some(intent) if intent.pending.identity == *identity => self.resolve_intent(&intent),
            Some(_) => Ok(GroupReconciliation::Unknown { last_sequence }),
            None => Ok(self.answer_without_intent(sequence, last_sequence)),
        }
    }

    fn answer_from_prefix(
        &mut self,
        identity: &GroupEventIdentity,
    ) -> Result<GroupReconciliation, GroupLogError> {
        let core = &mut self.core;
        let (offset, bytes) =
            core.index
                .row_bytes(&core.file, identity.sequence(), &mut core.counters)?;
        let existing = GroupEventIdentity::of(identity.sequence(), &bytes);
        if existing != *identity {
            return Ok(GroupReconciliation::Conflicting { existing });
        }
        Ok(GroupReconciliation::Committed(GroupAppendReceipt {
            identity: existing,
            offset,
        }))
    }

    fn answer_without_intent(&self, sequence: u64, last_sequence: u64) -> GroupReconciliation {
        if let Some(tail) = self.core.index.tail() {
            return GroupReconciliation::IncompleteTail(tail.clone());
        }
        let is_next = last_sequence.checked_add(1) == Some(sequence);
        if is_next && self.core.index.unconfirmed_suffix().is_none() {
            return GroupReconciliation::Absent { last_sequence };
        }
        GroupReconciliation::Unknown { last_sequence }
    }

    /// Settles an intent whose row a visible checkpoint already covers. `None` means no
    /// such intent remains, otherwise the answer says what stayed open.
    ///
    /// The checkpoint is only proof of the log sync that preceded it; its own publication
    /// may have failed at the directory sync. So it is published again, a new write with
    /// its own sync, before the intent goes.
    pub(super) fn settle_covered_intent(
        &mut self,
    ) -> Result<Option<GroupReconciliation>, GroupLogError> {
        let Some(intent) = self.core.intent.clone() else {
            return Ok(None);
        };
        let checkpoint = self.core.checkpoint.clone();
        if !intent.is_covered_by(&checkpoint) {
            return Ok(None);
        }
        let pending = &intent.pending;
        if !self.core.index.compatibility().allows_mutation() {
            return Ok(Some(unresolved(pending, GroupUnresolvedReason::ReadOnly)));
        }
        let mismatch =
            GroupLogError::CommitMismatch("the checkpoint does not cover the row its intent names");
        if checkpoint.length > self.core.index.observed_size() {
            return Err(mismatch);
        }
        let length = pending.identity.byte_length();
        let row = read_span(&self.core.file, pending.offset, length)?;
        if GroupEventIdentity::of(pending.identity.sequence(), &row) != pending.identity
            || intent.baseline.next(&row).as_ref() != Some(&checkpoint)
        {
            return Err(mismatch);
        }
        if self.core.publish_checkpoint(&checkpoint).is_err() {
            return Ok(Some(unresolved(
                pending,
                GroupUnresolvedReason::CheckpointUnconfirmed,
            )));
        }
        if self.core.clear_intent().is_err() {
            return Ok(Some(unresolved(
                pending,
                GroupUnresolvedReason::CleanupUnconfirmed,
            )));
        }
        self.core.refresh(true)?;
        Ok(None)
    }

    /// The intent owns the next position, and its checkpoint has not been published.
    fn resolve_intent(
        &mut self,
        intent: &IntentRecord,
    ) -> Result<GroupReconciliation, GroupLogError> {
        let pending = &intent.pending;
        if !self.core.index.compatibility().allows_mutation() {
            return Ok(unresolved(pending, GroupUnresolvedReason::ReadOnly));
        }
        let suffix = self.core.index.unconfirmed_suffix();
        if let Some(tail) = self.core.index.tail() {
            if suffix.is_none() {
                return Ok(GroupReconciliation::IncompleteTail(tail.clone()));
            }
            return Ok(unresolved(pending, GroupUnresolvedReason::SuffixMismatch));
        }
        let Some(suffix) = suffix else {
            // Under the lock no writer is in flight, so no byte of this row can still land.
            self.core
                .clear_intent()
                .map_err(storage("remove append intent"))?;
            return Ok(GroupReconciliation::Absent {
                last_sequence: self.core.index.last_sequence(),
            });
        };
        let expected_length = pending.identity.byte_length().checked_add(1);
        if suffix.rows != 1 || Some(suffix.length) != expected_length {
            return Ok(unresolved(pending, GroupUnresolvedReason::SuffixMismatch));
        }
        let group = self.core.binding.group();
        let Some(row) = control::read_intent_row(group, intent)? else {
            return Ok(unresolved(
                pending,
                GroupUnresolvedReason::IntentEvidenceInvalid,
            ));
        };
        self.reestablish(intent, row)
    }

    /// Writes the owned row again over the identical bytes at its position, so this
    /// commit rests on a write and sync of its own. It cannot duplicate the row or reach
    /// committed history: the offset is the baseline and the length is the suffix.
    fn reestablish(
        &mut self,
        intent: &IntentRecord,
        row: Vec<u8>,
    ) -> Result<GroupReconciliation, GroupLogError> {
        let pending = &intent.pending;
        let Some(committed) = intent.baseline.next(&row) else {
            return Ok(unresolved(pending, GroupUnresolvedReason::SuffixMismatch));
        };
        let row_length = row.len();
        let mut line = row;
        line.push(b'\n');
        let offset = pending.offset;
        let span = line.len() as u64;
        if read_span(&self.core.file, offset, span)? != line {
            return Ok(unresolved(pending, GroupUnresolvedReason::SuffixMismatch));
        }
        self.core.verify_binding()?;
        if self.core.rewrite_line(offset, &line).is_err() {
            return Ok(unresolved(pending, GroupUnresolvedReason::RewriteFailed));
        }
        if fault::hit(FaultPoint::RewriteSync) || self.core.sync_log().is_err() {
            return Ok(unresolved(
                pending,
                GroupUnresolvedReason::RewriteUnconfirmed,
            ));
        }
        let size = self
            .core
            .file
            .metadata()
            .map_err(io_storage("inspect event log"))?
            .len();
        if Some(size) != offset.checked_add(span)
            || read_span(&self.core.file, offset, span)? != line
        {
            return Ok(unresolved(
                pending,
                GroupUnresolvedReason::RewriteUnconfirmed,
            ));
        }
        self.core.verify_binding()?;
        if self.core.publish_checkpoint(&committed).is_err() {
            return Ok(unresolved(
                pending,
                GroupUnresolvedReason::CheckpointUnconfirmed,
            ));
        }
        if self.core.clear_intent().is_err() {
            return Ok(unresolved(
                pending,
                GroupUnresolvedReason::CleanupUnconfirmed,
            ));
        }
        self.core.index.record_commit(offset, row_length, committed);
        Ok(GroupReconciliation::Committed(GroupAppendReceipt {
            identity: pending.identity.clone(),
            offset,
        }))
    }

    /// Removes the final fragment named by `request`, after saving its exact bytes under
    /// `group/recovery/`. Complete rows, committed or not, are never touched, and the
    /// checkpoint and any intent are left as they are: the fragment was never committed,
    /// so the prefix is the same before and after, at every crash point.
    ///
    /// An interrupted repair is finished by repeating the same request. If the fragment is
    /// no longer there, the artifact alone proves nothing about the log: the answer is
    /// [`GroupTailRepairOutcome::RemovalObserved`] only at the same revision with the log
    /// ending where the fragment began. `Err` means the fragment was not removed by this
    /// call; its artifact may already exist.
    pub fn repair_tail(
        &mut self,
        request: &GroupTailRepairRequest,
    ) -> Result<GroupTailRepairOutcome, GroupLogError> {
        let tail = &request.tail;
        // The digest and numbers name a file and a byte range, so check them before use.
        if !is_sha256_hex(&tail.sha256)
            || tail.length == 0
            || tail.length > MAX_GROUP_EVENT_BYTES as u64
            || tail.offset.checked_add(tail.length).is_none()
        {
            return Err(GroupLogError::InvalidRequest("tail is malformed"));
        }
        let _lease = self.core.exclusive()?;
        self.core.refresh(true)?;
        let unsettled = self.settle_covered_intent()?.is_some();
        if let GroupLogCompatibility::ReadOnly { first_sequence, .. } =
            self.core.index.compatibility()
        {
            return Ok(GroupTailRepairOutcome::Rejected(
                GroupTailRepairRejection::ReadOnly { first_sequence },
            ));
        }
        if let Some(pending) = self.core.pending().filter(|_| unsettled) {
            return Ok(GroupTailRepairOutcome::Rejected(
                GroupTailRepairRejection::ReconciliationRequired(pending.clone()),
            ));
        }
        let Some(current) = self.core.index.tail().cloned() else {
            return self.repair_finished(request);
        };
        let actual_sequence = self.core.index.last_sequence();
        if request.expected_sequence != actual_sequence {
            return Ok(GroupTailRepairOutcome::Rejected(
                GroupTailRepairRejection::StaleRevision {
                    expected_sequence: request.expected_sequence,
                    actual_sequence,
                },
            ));
        }
        if current != request.tail {
            return Ok(GroupTailRepairOutcome::Rejected(
                GroupTailRepairRejection::TailChanged { current },
            ));
        }
        self.remove_fragment(current)
    }

    /// No fragment is present now. This never syncs and never writes: see
    /// [`GroupTailRepairOutcome::RemovalObserved`] for why a sync would prove nothing.
    fn repair_finished(
        &mut self,
        request: &GroupTailRepairRequest,
    ) -> Result<GroupTailRepairOutcome, GroupLogError> {
        let tail = &request.tail;
        let artifact = artifact_name(tail);
        let Some(preserved) = self.artifact_bytes(&artifact)? else {
            return Ok(GroupTailRepairOutcome::Rejected(
                GroupTailRepairRejection::NothingToRepair,
            ));
        };
        if preserved.len() as u64 != tail.length || sha256_hex(&preserved) != tail.sha256 {
            return Err(GroupLogError::InvalidArtifact(
                "existing artifact does not match its digest",
            ));
        }
        let actual_sequence = self.core.index.last_sequence();
        if request.expected_sequence != actual_sequence {
            return Ok(GroupTailRepairOutcome::Rejected(
                GroupTailRepairRejection::StaleRevision {
                    expected_sequence: request.expected_sequence,
                    actual_sequence,
                },
            ));
        }
        let end_offset = self.core.index.observed_size();
        if end_offset != tail.offset {
            return Ok(GroupTailRepairOutcome::Rejected(
                GroupTailRepairRejection::EndOffsetChanged { end_offset },
            ));
        }
        Ok(GroupTailRepairOutcome::RemovalObserved(
            GroupTailRepairReceipt {
                tail: tail.clone(),
                artifact,
            },
        ))
    }

    fn remove_fragment(
        &mut self,
        tail: GroupIncompleteTail,
    ) -> Result<GroupTailRepairOutcome, GroupLogError> {
        let bytes = read_span(&self.core.file, tail.offset, tail.length)?;
        if sha256_hex(&bytes) != tail.sha256 {
            return Err(GroupLogError::Stale {
                reason: "incomplete tail changed under the lock",
            });
        }
        let artifact = artifact_name(&tail);
        match self.artifact_bytes(&artifact)? {
            Some(existing) if existing == bytes => {}
            // Named by digest, so different content is damage, not a retry to overwrite.
            Some(_) => {
                return Err(GroupLogError::InvalidArtifact(
                    "existing artifact does not match the fragment",
                ));
            }
            None => self
                .core
                .binding
                .recovery()
                .atomic_replace(OsStr::new(&artifact), &bytes)
                .map_err(storage("preserve incomplete tail"))?,
        }
        if fault::hit(FaultPoint::AfterArtifactBeforeTruncate) {
            return Err(io_storage("truncate event log")(std::io::Error::other(
                "injected failure before truncation",
            )));
        }
        self.core.verify_binding()?;
        self.core.counters.log_writes += 1;
        if self.core.file.set_len(tail.offset).is_err() {
            return Ok(GroupTailRepairOutcome::Uncertain { artifact });
        }
        self.core.index.record_repair(tail.offset);
        if fault::hit(FaultPoint::AfterTruncateBeforeSync) || self.core.sync_log().is_err() {
            return Ok(GroupTailRepairOutcome::Uncertain { artifact });
        }
        if fault::hit(FaultPoint::AfterRepairSyncBeforeReceipt) {
            return Ok(GroupTailRepairOutcome::Uncertain { artifact });
        }
        Ok(GroupTailRepairOutcome::Repaired(GroupTailRepairReceipt {
            tail,
            artifact,
        }))
    }

    /// `None` when absent. An unsafe leaf or unexpected length is an error, never replaced.
    fn artifact_bytes(&self, name: &str) -> Result<Option<Vec<u8>>, GroupLogError> {
        let recovery = self.core.binding.recovery();
        let name = OsStr::new(name);
        let file = match recovery.open_single_link_regular_file(name) {
            Ok(file) => file,
            Err(error) if super::binding::is_missing(&error) => return Ok(None),
            Err(error) => return Err(storage("read recovery artifact")(error)),
        };
        recovery
            .portable_regular_handle_identity(&file)
            .map_err(storage("read recovery artifact"))?;
        let mut bytes = Vec::new();
        file.take(super::MAX_GROUP_EVENT_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(io_storage("read recovery artifact"))?;
        if bytes.len() > super::MAX_GROUP_EVENT_BYTES {
            return Err(GroupLogError::InvalidArtifact(
                "artifact exceeds the row limit",
            ));
        }
        Ok(Some(bytes))
    }
}
