//! Model auto arbitration: the author settles what the revealed vote left open.
use super::*;
use kcoder_types::group_chat::{GroupMemberId, GroupResponseEffect};

/// Arbitration attempts since the room last resumed. A response that did not count is
/// retried; a submission that still left decisions open is followed by a fresh call.
const MAX_ARBITRATION_ATTEMPTS: usize = 2;

impl GroupRoomDriver {
    /// Starts the host's arbitration of the open decisions. Called only while model auto
    /// arbitration is on and no pending decision has a tally with a single leader. The
    /// host has to settle them: when it cannot (offline, attempts spent, a failure that
    /// cannot be retried) the room pauses as `AuthorUnavailable` instead of waiting
    /// silently, and a resume tries again. Nothing is resolved without a submission.
    pub(super) fn arbitrate<'a>(
        &mut self,
        expected: u64,
        at_ms: u64,
        now: Instant,
        engine: impl Fn(&GroupMemberId) -> Option<&'a QueryEngine>,
    ) -> Result<GroupDriverStep, GroupDriverError> {
        let projection = self.projection();
        let room = projection.room().expect("a running room has state");
        let open = room.decisions.iter().any(|decision| {
            matches!(
                decision.state,
                DecisionState::Draft | DecisionState::Tallied
            ) && decision
                .tally
                .as_ref()
                .is_none_or(|tally| tally.suggested.is_none())
        });
        if !open {
            return Ok(self.idle(None));
        }
        let resumed = projection
            .last_resumed()
            .map_or(0, |(sequence, _)| sequence);
        let attempts: Vec<_> = projection
            .calls()
            .filter(|call| {
                matches!(call.start.purpose, GroupCallPurpose::Arbitrate {})
                    && call.started_sequence > resumed
                    && call.start.snapshot.phase_generation == room.phase_generation
                    && call.start.snapshot.charter_revision == room.charter_revision
            })
            .collect();
        // A running arbitration settles first.
        if attempts.iter().any(|call| !call.is_settled()) {
            return Ok(self.idle(None));
        }
        // Switching to manual mode cancels work; it is not a model failure. Keep
        // those calls in the retry chain so the original starts remain traceable.
        // An accepted arbitration settles at least one open decision. Give the remaining
        // decisions their own failure budget so a long ballot can finish in batches.
        let last_progress = attempts
            .iter()
            .filter_map(|call| call.settlement.as_ref())
            .filter(|end| end.settled.outcome == GroupCallOutcome::Submitted)
            .map(|end| end.sequence)
            .max()
            .unwrap_or(resumed);
        let spent = attempts
            .iter()
            .filter(|call| call.started_sequence > last_progress)
            .filter(|call| {
                !call.settlement.as_ref().is_some_and(|end| {
                    end.settled.outcome == GroupCallOutcome::Cancelled
                        && end.settled.cancel_reason == Some(Cancel::UserInterrupted)
                })
            })
            .count();
        let retry_of = match attempts.iter().max_by_key(|call| call.started_sequence) {
            None => None,
            Some(_) if spent >= MAX_ARBITRATION_ATTEMPTS => {
                return self.pause(expected, at_ms, PauseReason::AuthorUnavailable);
            }
            Some(last) => {
                let settled = last.settlement.as_ref().map(|end| &end.settled);
                let submitted =
                    settled.is_some_and(|end| end.outcome == GroupCallOutcome::Submitted);
                let retryable = settled.is_some_and(|end| {
                    end.response_effect == Some(GroupResponseEffect::NotCounted)
                        && !matches!(
                            end.provider_failure,
                            Some(
                                ProviderFailureCategory::AuthenticationError
                                    | ProviderFailureCategory::Forbidden
                            )
                        )
                });
                if submitted {
                    None
                } else if retryable {
                    Some(last.start.call_id.clone())
                } else {
                    return self.pause(expected, at_ms, PauseReason::AuthorUnavailable);
                }
            }
        };
        let author = room.author.clone();
        let online = room.members.iter().any(|member| {
            member.profile.member_id == author && matches!(member.status, MemberStatus::Online {})
        });
        if !online {
            return self.pause(expected, at_ms, PauseReason::AuthorUnavailable);
        }
        if !self.has_capacity(&author) {
            return Ok(self.idle(None));
        }
        let Some(engine) = engine(&author) else {
            return Ok(self.idle(None));
        };
        let start = self.make_start(&author, GroupCallPurpose::Arbitrate {}, retry_of)?;
        self.launch(expected, at_ms, now, start, None, Some(engine))
    }
}
