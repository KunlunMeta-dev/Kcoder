//! Keep the recorder's record for the user: a summary of each accepted meeting item, in
//! order, and minutes refreshed as the meeting moves.
//!
//! A piece of record that fails twice since the last resume pauses the room as
//! `RecorderUnavailable`, and so does a recorder that went offline with record still owed.
//! Resuming starts the attempts again, oldest missing piece first, so the record backfills
//! without the meeting having moved on unseen.
use super::*;
use crate::group_chat::record;
use kcoder_state::group_chat::GroupCallFact;
use kcoder_types::group_chat::GroupMemberId;

enum RecordNeed {
    Summary(u64),
    Minutes,
}

impl GroupRoomDriver {
    pub(super) fn maybe_record<'a>(
        &mut self,
        expected: u64,
        at_ms: u64,
        now: Instant,
        engine: &impl Fn(&GroupMemberId) -> Option<&'a QueryEngine>,
    ) -> Result<Option<GroupDriverStep>, GroupDriverError> {
        let projection = self.projection();
        let room = projection.room().expect("a running room has state");
        if room.paused.is_some()
            || matches!(
                room.phase,
                GroupPhase::Configuring | GroupPhase::Finalized | GroupPhase::Closed
            )
        {
            return Ok(None);
        }
        let Some(recorder) = room.summary_recorder().cloned() else {
            return Ok(None);
        };
        // One piece of record at a time keeps the bubbles in their original order.
        if projection.unresolved_calls().any(|call| {
            matches!(
                call.start.purpose,
                GroupCallPurpose::MessageSummary { .. } | GroupCallPurpose::Minutes {}
            )
        }) {
            return Ok(None);
        }
        let Some(need) = self.record_need() else {
            return Ok(None);
        };
        let projection = self.projection();
        let room = projection.room().unwrap();
        let online = room.members.iter().any(|member| {
            member.profile.member_id == recorder && matches!(member.status, MemberStatus::Online {})
        });
        let resumed = projection
            .last_resumed()
            .map_or(0, |(sequence, _)| sequence);
        let failures = projection
            .calls()
            .filter(|call| call.started_sequence > resumed && failed(call))
            .filter(|call| match (&need, &call.start.purpose) {
                (
                    RecordNeed::Summary(source),
                    GroupCallPurpose::MessageSummary { source_sequence },
                ) => source_sequence == source,
                (RecordNeed::Minutes, GroupCallPurpose::Minutes {}) => projection
                    .latest_minutes()
                    .is_none_or(|minutes| call.started_sequence > minutes.sequence),
                _ => false,
            })
            .count();
        if !online || failures >= record::RECORD_ATTEMPTS {
            return self
                .pause(expected, at_ms, PauseReason::RecorderUnavailable)
                .map(Some);
        }
        let purpose = match need {
            RecordNeed::Summary(source_sequence) => {
                GroupCallPurpose::MessageSummary { source_sequence }
            }
            RecordNeed::Minutes => GroupCallPurpose::Minutes {},
        };
        if !self.has_capacity(&recorder) {
            return Ok(None);
        }
        let Some(engine) = engine(&recorder) else {
            return Ok(None);
        };
        let mut start = self.make_start(&recorder, purpose, None)?;
        start.snapshot = self.current_snapshot();
        self.launch(expected, at_ms, now, start, None, Some(engine))
            .map(Some)
    }

    /// The oldest item without a summary, else the minutes when enough is new.
    fn record_need(&self) -> Option<RecordNeed> {
        let projection = self.projection();
        let summarized = projection
            .message_summaries()
            .map(|summary| summary.content.source_sequence)
            .collect::<std::collections::BTreeSet<_>>();
        if let Some((sequence, _)) = projection
            .meeting_items()
            .find(|(sequence, _)| !summarized.contains(sequence))
        {
            return Some(RecordNeed::Summary(sequence));
        }
        let latest = projection.latest_minutes();
        let covered = latest
            .as_ref()
            .map_or(0, |minutes| minutes.content.covers_through_sequence);
        let new_items = summarized.range(covered + 1..).count();
        if new_items == 0 {
            return None;
        }
        let generation = projection.room()?.phase_generation;
        let phase_moved = latest.is_none_or(|minutes| {
            projection
                .call(minutes.call_id)
                .is_some_and(|call| call.start.snapshot.phase_generation != generation)
        });
        (new_items >= record::MINUTES_EVERY || phase_moved).then_some(RecordNeed::Minutes)
    }
}

/// A failed record attempt includes Native admission revocation, whose existing terminal
/// marker is StepAbandoned. Explicit user pauses and host recovery stay neutral.
fn failed(call: &GroupCallFact) -> bool {
    call.settlement.as_ref().is_some_and(|settlement| {
        let end = &settlement.settled;
        match end.outcome {
            GroupCallOutcome::Cancelled => end.cancel_reason == Some(Cancel::StepAbandoned),
            GroupCallOutcome::Submitted => end.submission.is_none(),
            _ => true,
        }
    })
}
