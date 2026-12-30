//! A projection and its original writable log handle. Synchronous: a host
//! must serialize its use on a bounded blocking worker.
use super::reader::{GroupProjectionRefresh, GroupProjectionRefreshError, refresh_confirmed};
use super::{
    super::{
        GroupAppendOutcome, GroupAppendReceipt, GroupAppendRequest, GroupBallotCoordinator,
        GroupBallotError, GroupEventIdentity, GroupEventLog, GroupLogError, GroupLogIoCounters,
        GroupReconciliation, MAX_GROUP_LOG_PAGE_ROWS,
    },
    GroupProjection, GroupProjectionError,
};
use kcoder_types::group_chat::{GroupEvent, GroupEventEnvelope, GroupRoomId};

#[derive(Debug, thiserror::Error)]
pub enum GroupProjectionWriteError {
    #[error(transparent)]
    Refresh(#[from] GroupProjectionRefreshError),
    #[error(transparent)]
    Log(#[from] GroupLogError),
    #[error(transparent)]
    Fold(#[from] GroupProjectionError),
    #[error("group event sequence overflow")]
    SequenceOverflow,
    #[error("group event shape is invalid: {0}")]
    InvalidEvent(&'static str),
}

/// Folds candidate rows before writing them and publishes only a confirmed
/// projection. The log handle supplies both the read and write identity.
pub struct GroupProjectionWriter {
    log: GroupEventLog,
    projection: GroupProjection,
    halted: Option<GroupProjectionError>,
}

impl GroupProjectionWriter {
    pub fn new(log: GroupEventLog, room_id: GroupRoomId) -> Self {
        Self {
            log,
            projection: GroupProjection::new(room_id),
            halted: None,
        }
    }

    pub fn projection(&self) -> &GroupProjection {
        &self.projection
    }

    /// Storage to exclude from any member's workspace capability.
    pub fn session_directory(&self) -> &std::path::Path {
        self.log.core.binding.session_directory()
    }

    /// Read a previously confirmed input from this same held log. The caller
    /// can reuse the returned immutable projection for a parallel phase.
    pub fn confirmed_prefix(
        &mut self,
        sequence: u64,
    ) -> Result<GroupProjection, GroupProjectionRefreshError> {
        let confirmed = self.projection.observed_through();
        if sequence > confirmed {
            return Err(GroupProjectionRefreshError::MissingRows {
                after: confirmed,
                confirmed: sequence,
            });
        }
        if sequence == confirmed {
            return Ok(self.projection.clone());
        }
        let mut prefix = GroupProjection::new(self.projection.expected_room().clone());
        while prefix.observed_through() < sequence {
            let after = prefix.observed_through();
            let remaining = usize::try_from(sequence - after).unwrap_or(usize::MAX);
            let page = self
                .log
                .read_after(after, remaining.min(MAX_GROUP_LOG_PAGE_ROWS))?;
            if page.rows.is_empty() {
                return Err(GroupProjectionRefreshError::MissingRows {
                    after,
                    confirmed: sequence,
                });
            }
            for row in &page.rows {
                let _ = prefix.fold(row.envelope())?;
            }
        }
        Ok(prefix)
    }

    pub fn io_counters(&self) -> GroupLogIoCounters {
        self.log.io_counters()
    }

    /// Pairs held handles before the host uses the private ballot store.
    /// Each operation still checks the live namespace and confirmed revision.
    pub fn check_ballot_source(
        &self,
        ballots: &GroupBallotCoordinator,
    ) -> Result<(), GroupBallotError> {
        ballots.ensure_log_binding(&self.log.core.control)
    }

    pub fn refresh(&mut self) -> Result<GroupProjectionRefresh, GroupProjectionRefreshError> {
        let status = self.log.poll()?.status;
        refresh_confirmed(
            &mut self.projection,
            &mut self.halted,
            status,
            MAX_GROUP_LOG_PAGE_ROWS,
            |after, limit| self.log.read_after(after, limit),
        )
    }

    /// Checks the revision, pre-folds the event and appends by compare-and-swap.
    /// Preserve an uncertain outcome's row identity and reconcile it before
    /// constructing another event. This method does not mint a new retry.
    pub fn append(
        &mut self,
        expected_sequence: u64,
        at_ms: u64,
        event: GroupEvent,
    ) -> Result<GroupAppendOutcome, GroupProjectionWriteError> {
        let report = self.refresh()?;
        if let Some(rejection) = report.write_rejection(expected_sequence) {
            return Ok(GroupAppendOutcome::Rejected(rejection));
        }

        let sequence = expected_sequence
            .checked_add(1)
            .ok_or(GroupProjectionWriteError::SequenceOverflow)?;
        let row = GroupEventEnvelope::new(sequence, at_ms, event)
            .map_err(GroupProjectionWriteError::InvalidEvent)?;
        let request = GroupAppendRequest::new(expected_sequence, &row)?;
        let mut next = self.projection.clone();
        let _ = next.fold(&row)?;
        let outcome = self.log.append(&request)?;
        if matches!(
            outcome,
            GroupAppendOutcome::Committed(_) | GroupAppendOutcome::AlreadyCommitted(_)
        ) {
            self.projection = next;
        }
        Ok(outcome)
    }

    /// Recover the outcome from the original identity. Refresh the projection
    /// separately so that a fold or refresh error cannot erase a commit receipt.
    pub fn reconcile(
        &mut self,
        identity: &GroupEventIdentity,
    ) -> Result<GroupReconciliation, GroupLogError> {
        self.log.reconcile(identity)
    }

    /// The exact receipt for one row already folded from this log. Useful
    /// for stable client identities whose original row has been found.
    pub fn receipt(&mut self, sequence: u64) -> Result<Option<GroupAppendReceipt>, GroupLogError> {
        if sequence == 0 || sequence > self.projection.applied_through() {
            return Ok(None);
        }
        let page = self.log.read_after(sequence - 1, 1)?;
        Ok(page
            .rows
            .first()
            .filter(|row| row.envelope().sequence() == sequence)
            .map(|row| GroupAppendReceipt {
                identity: row.identity(),
                offset: row.offset(),
            }))
    }
}
