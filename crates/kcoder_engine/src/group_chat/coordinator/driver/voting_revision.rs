//! The edit is the durable fence. A resumed driver can finish the void and re-entry.

use super::*;
use kcoder_state::group_chat::GroupVotingEnd;
use kcoder_types::group_chat::{
    DecisionState, GroupPhaseSnapshot, PhaseChangeReason, PhaseChanged, VotingVoidReason,
    VotingVoided,
};

impl GroupRoomDriver {
    pub(super) fn obsolete_voting_revision(&self) -> Option<u32> {
        let projection = self.projection();
        let room = projection.room()?;
        let round = projection.open_voting()?;
        round
            .opened
            .decisions
            .iter()
            .any(|pinned| {
                !room.decisions.iter().any(|decision| {
                    decision.draft.decision_id == pinned.decision_id
                        && decision.draft.option_revision == pinned.option_revision
                        && decision.state == DecisionState::Voting
                })
            })
            .then_some(round.opened.ballot_revision)
    }

    pub(super) fn reconcile_voting_edit(
        &mut self,
        expected: u64,
        at_ms: u64,
    ) -> Result<Option<GroupDriverStep>, GroupDriverError> {
        let projection = self.projection();
        let Some(room) = projection
            .room()
            .filter(|room| room.phase == GroupPhase::Voting)
        else {
            return Ok(None);
        };
        if let Some(ballot_revision) = self.obsolete_voting_revision() {
            if projection.unresolved_calls().any(|call| matches!(call.start.purpose,
                GroupCallPurpose::Ballot { ballot_revision: revision } if revision == ballot_revision)) {
                return Ok(Some(self.idle(None)));
            }
            return self
                .append(
                    expected,
                    at_ms,
                    GroupEvent::VotingVoided(VotingVoided {
                        ballot_revision,
                        reason: VotingVoidReason::DecisionEdited,
                    }),
                )
                .map(Some);
        }
        let edited = projection.voting_rounds().last().is_some_and(|round| {
            round.opened.snapshot.phase_generation == room.phase_generation
                && matches!(
                    round.end,
                    Some(GroupVotingEnd::Voided {
                        reason: VotingVoidReason::DecisionEdited,
                        ..
                    })
                )
        });
        if !edited {
            return Ok(None);
        }
        if projection
            .unresolved_calls()
            .any(|call| call.start.snapshot.phase_generation == room.phase_generation)
        {
            return Ok(Some(self.idle(None)));
        }
        let phase_generation =
            room.phase_generation
                .checked_add(1)
                .ok_or(GroupCommandError::InvalidState(
                    "group phase generation exhausted",
                ))?;
        self.append(
            expected,
            at_ms,
            GroupEvent::PhaseChanged(PhaseChanged {
                from: GroupPhase::Voting,
                snapshot: GroupPhaseSnapshot {
                    phase: GroupPhase::ListingDecisions,
                    charter_revision: room.charter_revision,
                    phase_generation,
                    input_event_watermark: expected,
                },
                reason: PhaseChangeReason::DecisionEdited,
            }),
        )
        .map(Some)
    }
}
