//! Follows the confirmed prefix of an event log with a projection. It only ever uses
//! `poll` and `read_after`, and it never touches a row beyond the confirmed prefix, whatever
//! its newlines suggest. It owns no writer handle, so it cannot repair or append anything.
use super::super::control::ControlBinding;
use super::super::{
    GroupAppendRejection, GroupEventLogReader, GroupLogCompatibility, GroupLogError,
    GroupLogIoCounters, GroupLogPage, GroupLogStatus, MAX_GROUP_LOG_PAGE_ROWS,
};
use super::{
    GroupProjection, GroupProjectionCompleteness, GroupProjectionError, GroupProjectionWatermarks,
};
use kcoder_types::group_chat::{GroupRoomId, PublicGroupEvent};
use std::fmt;
use std::path::Path;

#[derive(Debug, thiserror::Error)]
pub enum GroupProjectionRefreshError {
    #[error(transparent)]
    Log(#[from] GroupLogError),
    /// A confirmed row cannot be folded. The fold is deterministic and the prefix cannot
    /// change, so this repeats until someone looks; it is reported, never repaired here.
    #[error(transparent)]
    Fold(#[from] GroupProjectionError),
    #[error("group event log confirms {confirmed} rows, behind the projection at {observed}")]
    PrefixRegressed { confirmed: u64, observed: u64 },
    #[error("group event log returned no row after {after}, though it confirms {confirmed}")]
    MissingRows { after: u64, confirmed: u64 },
}

/// One refresh, including everything the log reports beyond what was folded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupProjectionRefresh {
    /// Rows consumed by this call; zero means no event row was read.
    pub rows_read: u64,
    pub watermarks: GroupProjectionWatermarks,
    pub completeness: GroupProjectionCompleteness,
    /// The log as of this refresh: its confirmed tail, a pending append, an unconfirmed
    /// suffix, a torn tail, and whether unsupported rows make it read-only. A later commit
    /// can put `last_sequence` ahead of the watermarks; the next refresh picks that up.
    /// While any of this is open, a miss in the projection's indexes says nothing about it.
    pub log: GroupLogStatus,
}

impl GroupProjectionRefresh {
    /// Whether this confirmed view can be used to propose a new row. The
    /// eventual write must still check the revision under the log lock.
    pub fn write_rejection(&self, expected_sequence: u64) -> Option<GroupAppendRejection> {
        let status = &self.log;
        if let GroupLogCompatibility::ReadOnly { first_sequence, .. } = status.compatibility {
            Some(GroupAppendRejection::ReadOnly { first_sequence })
        } else if let Some(pending) = &status.pending {
            Some(GroupAppendRejection::ReconciliationRequired(
                pending.clone(),
            ))
        } else if let Some(suffix) = status.unconfirmed_suffix {
            Some(GroupAppendRejection::UnconfirmedSuffix(suffix))
        } else if let Some(tail) = &status.incomplete_tail {
            Some(GroupAppendRejection::IncompleteTail(tail.clone()))
        } else if expected_sequence != self.watermarks.observed_through
            || expected_sequence != status.last_sequence
        {
            Some(GroupAppendRejection::StaleRevision {
                expected_sequence,
                actual_sequence: status.last_sequence,
            })
        } else {
            None
        }
    }
}

/// A projection and the read handle that feeds it. The projection is replaced only after a
/// whole refresh succeeded, so every error leaves the previous one exactly as it was.
///
/// Synchronous, like the log: run it on a bounded blocking worker owned by the host.
pub struct GroupProjectionReader {
    log: GroupEventLogReader,
    projection: GroupProjection,
    page_rows: usize,
    /// The error that stopped folding, so repeating it reads no rows.
    halted: Option<GroupProjectionError>,
}

impl GroupProjectionReader {
    /// Only a visible call in this authorized room can resolve a process file.
    pub fn read_call_process(
        &mut self,
        id: &kcoder_types::group_chat::GroupCallId,
        after: u64,
    ) -> anyhow::Result<Option<crate::group_chat::GroupCallProcessPage>> {
        let Some(call) = self.projection.call(id) else {
            anyhow::bail!("GROUP_CHAT_ROOM_UNAVAILABLE");
        };
        if !call.start.purpose.has_visible_process() {
            return Ok(None);
        }
        self.log.read_call_process(id, after)
    }

    /// Hold the shared store lease through poll, paging and the caller's inspection.
    /// Each inner operation still validates the live namespace and confirmed rows.
    pub(in crate::group_chat) fn snapshot_lease(
        &self,
    ) -> Result<kcoder_config::VerifiedPrivateLease, GroupLogError> {
        self.log.snapshot_lease()
    }

    /// Opens an existing log and starts from an empty projection. Nothing is folded until
    /// the first [`Self::refresh`].
    pub fn open(
        session_directory: &Path,
        expected_room: GroupRoomId,
    ) -> Result<Self, GroupProjectionRefreshError> {
        let log = GroupEventLogReader::open(session_directory)?;
        Ok(Self::new(log, expected_room))
    }

    pub fn new(log: GroupEventLogReader, expected_room: GroupRoomId) -> Self {
        Self {
            log,
            projection: GroupProjection::new(expected_room),
            page_rows: MAX_GROUP_LOG_PAGE_ROWS,
            halted: None,
        }
    }

    /// Rows read per page, between 1 and [`MAX_GROUP_LOG_PAGE_ROWS`].
    pub fn with_page_rows(mut self, page_rows: usize) -> Self {
        self.page_rows = page_rows.clamp(1, MAX_GROUP_LOG_PAGE_ROWS);
        self
    }

    pub fn projection(&self) -> &GroupProjection {
        &self.projection
    }

    /// Read a bounded page through the already folded watermark. A writer may
    /// confirm more rows meanwhile; those belong to the next projection.
    pub fn read_confirmed_events(
        &mut self,
        after: u64,
        limit: usize,
    ) -> Result<Vec<PublicGroupEvent>, GroupProjectionRefreshError> {
        let confirmed = self.projection.observed_through();
        let count = usize::try_from(confirmed.saturating_sub(after)).unwrap_or(usize::MAX);
        let limit = count.min(limit).min(MAX_GROUP_LOG_PAGE_ROWS);
        if limit == 0 {
            return Ok(Vec::new());
        }
        let page = self.log.read_after(after, limit)?;
        if page.rows.len() != limit {
            return Err(GroupProjectionRefreshError::MissingRows { after, confirmed });
        }
        Ok(page
            .rows
            .iter()
            .map(|row| row.envelope().to_public())
            .collect())
    }

    pub(in super::super) fn confirmed_receipt(
        &mut self,
        sequence: u64,
    ) -> Result<Option<super::super::GroupAppendReceipt>, GroupLogError> {
        if sequence == 0 || sequence > self.projection.applied_through() {
            return Ok(None);
        }
        let page = self.log.read_after(sequence - 1, 1)?;
        Ok(page
            .rows
            .first()
            .filter(|row| row.envelope().sequence() == sequence)
            .map(|row| super::super::GroupAppendReceipt {
                identity: row.identity(),
                offset: row.offset(),
            }))
    }

    pub fn io_counters(&self) -> GroupLogIoCounters {
        self.log.io_counters()
    }

    /// The log this reader actually holds. See [`GroupEventLogReader::control_binding`].
    pub(in super::super) fn control_binding(&self) -> &ControlBinding {
        self.log.control_binding()
    }

    /// Brings the projection up to the prefix confirmed when this call began, reading only
    /// rows after its watermark. An unchanged log costs the bounded poll and no row read.
    pub fn refresh(&mut self) -> Result<GroupProjectionRefresh, GroupProjectionRefreshError> {
        let status = self.log.poll()?.status;
        refresh_confirmed(
            &mut self.projection,
            &mut self.halted,
            status,
            self.page_rows,
            |after, limit| self.log.read_after(after, limit),
        )
    }
}

pub(super) fn refresh_confirmed(
    projection: &mut GroupProjection,
    halted: &mut Option<GroupProjectionError>,
    mut status: GroupLogStatus,
    page_rows: usize,
    mut read_after: impl FnMut(u64, usize) -> Result<GroupLogPage, GroupLogError>,
) -> Result<GroupProjectionRefresh, GroupProjectionRefreshError> {
    let confirmed = status.last_sequence;
    let observed = projection.observed_through();
    if confirmed < observed {
        return Err(GroupProjectionRefreshError::PrefixRegressed {
            confirmed,
            observed,
        });
    }
    if let Some(error) = *halted {
        return Err(error.into());
    }
    if confirmed > observed {
        let mut next = projection.clone();
        while next.observed_through() < confirmed {
            let after = next.observed_through();
            let remaining = usize::try_from(confirmed - after).unwrap_or(usize::MAX);
            let page = read_after(after, remaining.min(page_rows))?;
            status = page.status;
            if page.rows.is_empty() {
                return Err(GroupProjectionRefreshError::MissingRows { after, confirmed });
            }
            for row in &page.rows {
                if let Err(error) = next.fold(row.envelope()) {
                    *halted = Some(error);
                    return Err(error.into());
                }
            }
        }
        *projection = next;
    }
    Ok(GroupProjectionRefresh {
        rows_read: confirmed - observed,
        watermarks: projection.watermarks(),
        completeness: projection.completeness(),
        log: status,
    })
}

impl fmt::Debug for GroupProjectionReader {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("GroupProjectionReader")
            .field("projection", &self.projection)
            .field("page_rows", &self.page_rows)
            .finish_non_exhaustive()
    }
}
