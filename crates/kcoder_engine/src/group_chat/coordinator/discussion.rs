//! Durable discussion actions from the pure floor policy. The host retains
//! timer state and schedules the returned call requests.
use super::{
    GroupCommandError, GroupCoordinator, GroupProgressionStep, commands, progression_event,
};
use crate::group_chat::{
    convergence::convergence_view,
    floor::{FloorDecision, FloorOutcome, FloorRuntime, decide_floor},
    machine::finish_discussion,
};
use kcoder_state::group_chat::GroupAppendOutcome;
use kcoder_types::group_chat::{
    BidsCleared, FloorGrant, FloorRevoked, FloorToken, GroupEvent, Paused, QuietCancelled,
    QuietStarted,
};

#[derive(Debug)]
pub enum GroupDiscussionStep {
    Floor {
        proposal: FloorOutcome,
        append: Option<GroupAppendOutcome>,
    },
    Finish(GroupProgressionStep),
}

impl GroupCoordinator {
    pub fn discussion(
        &mut self,
        expected_sequence: u64,
        at_ms: u64,
        runtime: &FloorRuntime<'_>,
    ) -> Result<GroupDiscussionStep, GroupCommandError> {
        commands::check_current(&self.refresh()?, expected_sequence)?;
        let proposal = decide_floor(self.projection(), runtime)?;
        let room = commands::open_room(self.projection())?;
        let reached_limit = room
            .budget
            .discussion_limit_reached(room.usage.discussion_messages)
            && room.floor.holder.is_none()
            && !matches!(proposal.decision, FloorDecision::PauseRequired { .. });
        // A fully exhausted bid window can close discussion without casting a
        // vote. Manual decision gates still apply in the following stages.
        let needs_reply = self.projection().pending_user_question().is_some();
        let stalled = room.floor.holder.is_none()
            && matches!(
                &proposal.decision, FloorDecision::Stalled { pending, .. } if pending.is_empty()
            );
        // The host judged that an open-ended discussion has done its work.
        let converged = room.floor.holder.is_none()
            && !matches!(proposal.decision, FloorDecision::PauseRequired { .. })
            && convergence_view(self.projection()).is_some_and(|view| view.close);
        if !needs_reply
            && (reached_limit
                || stalled
                || converged
                || matches!(proposal.decision, FloorDecision::QuietElapsed { .. }))
        {
            let proposal = finish_discussion(self.projection())?;
            let append = progression_event(&proposal)
                .map(|event| self.writer.append(expected_sequence, at_ms, event))
                .transpose()?;
            return Ok(GroupDiscussionStep::Finish(GroupProgressionStep {
                proposal,
                append,
            }));
        }
        let event = floor_event(&proposal.decision, expected_sequence)?;
        let append = event
            .map(|event| self.writer.append(expected_sequence, at_ms, event))
            .transpose()?;
        Ok(GroupDiscussionStep::Floor { proposal, append })
    }
}

fn floor_event(
    decision: &FloorDecision,
    expected_sequence: u64,
) -> Result<Option<GroupEvent>, GroupCommandError> {
    let event = match decision {
        FloorDecision::PauseRequired { reason } => GroupEvent::Paused(Paused { reason: *reason }),
        FloorDecision::RevokeHolder { grant, reason } => GroupEvent::FloorRevoked(FloorRevoked {
            token: grant.token.clone(),
            member_id: grant.member_id.clone(),
            reason: *reason,
        }),
        FloorDecision::ClearBids {
            next_generation,
            reason,
        } => GroupEvent::BidsCleared(BidsCleared {
            bid_generation: *next_generation,
            reason: *reason,
        }),
        FloorDecision::Grant(selection) => GroupEvent::FloorGranted(FloorGrant {
            token: FloorToken::new(uuid::Uuid::new_v4().to_string()),
            member_id: selection.member_id.clone(),
            granted_at_sequence: expected_sequence.checked_add(1).ok_or(
                GroupCommandError::InvalidState("group event sequence overflow"),
            )?,
            forced_by_user: selection.forced_by.is_some(),
        }),
        FloorDecision::StartQuiet {
            round_sequence,
            duration_ms,
        } => GroupEvent::QuietStarted(QuietStarted {
            round_sequence: *round_sequence,
            duration_ms: *duration_ms,
        }),
        FloorDecision::CancelQuiet {
            round_sequence,
            reason,
        } => GroupEvent::QuietCancelled(QuietCancelled {
            round_sequence: *round_sequence,
            reason: *reason,
        }),
        _ => return Ok(None),
    };
    Ok(Some(event))
}
