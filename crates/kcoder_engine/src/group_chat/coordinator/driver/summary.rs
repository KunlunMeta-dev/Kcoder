//! Schedule at most one shared summary from an idle discussion.
use super::*;
use crate::group_chat::{
    context::{GroupContextError, project_call_input},
    summary,
};
use kcoder_types::group_chat::GroupMemberId;

impl GroupRoomDriver {
    pub(super) fn maybe_summarize<'a>(
        &mut self,
        expected: u64,
        at_ms: u64,
        now: Instant,
        engine: impl Fn(&GroupMemberId) -> Option<&'a QueryEngine>,
    ) -> Result<Option<GroupDriverStep>, GroupDriverError> {
        let projection = self.projection();
        if projection
            .unresolved_calls()
            .any(|call| matches!(call.start.purpose, GroupCallPurpose::Summary {}))
        {
            return Ok(Some(self.idle(None)));
        }
        let room = projection.room().expect("discussion requires a room");
        if !self.active.is_empty() || room.floor.holder.is_some() {
            return Ok(None);
        }
        let mut available = room.members.iter().filter_map(|member| {
            if !matches!(member.status, MemberStatus::Online {}) {
                return None;
            }
            let id = &member.profile.member_id;
            let engine = engine(id)?;
            Some((id, engine, summary::window(engine)?))
        });
        let Some(first) = available.next() else {
            return Ok(None);
        };
        let (smallest, largest) = available.fold((first.2, first), |(smallest, largest), item| {
            (
                smallest.min(item.2),
                if item.2 > largest.2 { item } else { largest },
            )
        });
        let Some(input) = summary::prepare(projection, room.charter_revision, largest.2)
            .map_err(GroupMemberAdmissionError::from)?
        else {
            return Ok(None);
        };
        // A failure, including recovery from a lost worker, consumes this prefix.
        if projection
            .calls()
            .filter(|call| {
                matches!(call.start.purpose, GroupCallPurpose::Summary {})
                    && call.start.snapshot.charter_revision == room.charter_revision
            })
            .max_by_key(|call| call.started_sequence)
            .is_some_and(|call| {
                call.start.snapshot.input_event_watermark >= input.through
                    && call
                        .settlement
                        .as_ref()
                        .is_none_or(|end| end.settled.outcome != GroupCallOutcome::Submitted)
            })
        {
            return Ok(None);
        }
        let mut start = self.make_start(largest.0, GroupCallPurpose::Summary {}, None)?;
        start.purpose = GroupCallPurpose::FloorBid {
            round_sequence: room.floor.round_sequence,
            bid_generation: room.floor.bid_generation,
        };
        let oversized =
            match project_call_input(projection, projection, &start, expected, 512 * 1024) {
                Ok(messages) => {
                    let estimated =
                        crate::context::ContextManager::estimate_tokens(&messages) as u128;
                    estimated * 100
                        > smallest as u128 * u128::from(room.policy.summary_trigger_percent)
                }
                Err(GroupContextError::InputTooLarge) => true,
                Err(error) => return Err(GroupMemberAdmissionError::from(error).into()),
            };
        if !oversized {
            return Ok(None);
        }
        start.purpose = GroupCallPurpose::Summary {};
        self.launch(expected, at_ms, now, start, None, Some(largest.1))
            .map(Some)
    }
}
