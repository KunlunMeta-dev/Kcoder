//! Starts the host's convergence check of an open-ended discussion between rounds.
use super::*;
use crate::group_chat::convergence::convergence_view;
use crate::group_chat::machine::{GroupPhaseWork, read_phase_progress};
use kcoder_types::group_chat::AcceptedSubmission;
use kcoder_types::group_chat::GroupMemberId;

pub(super) enum ChairDecision {
    Wait,
    Ask(u32),
    Advance,
}

impl GroupRoomDriver {
    /// Never infer a closing judgment from the clock. Reuse a judgment only for the
    /// same chair, charter, phase and number of usable submissions.
    pub(super) fn parallel_chair_decision(
        &self,
        approaching_target: bool,
    ) -> Result<ChairDecision, GroupDriverError> {
        let projection = self.projection();
        let Some(room) = projection.room() else {
            return Ok(ChairDecision::Wait);
        };
        if !room.phase.permits_partial_check()
            || !room.policy.model_auto_arbitration()
            || room.paused.is_some()
            || projection.pending_user_question().is_some()
        {
            return Ok(ChairDecision::Wait);
        }
        let progress = read_phase_progress(projection).map_err(GroupCommandError::from)?;
        let (GroupPhaseWork::Parallel(work) | GroupPhaseWork::Voting(work)) = progress.work else {
            return Ok(ChairDecision::Wait);
        };
        if work.usable_results == 0
            || work.all_terminal()
            || (!approaching_target && work.usable_results < work.required_results)
        {
            return Ok(ChairDecision::Wait);
        }
        let reports = work.usable_results as u32; // A room contains at most five deliberators.
        let latest = projection
            .calls()
            .filter(|c| {
                c.start.member_id == room.author
                    && c.start.snapshot.phase_generation == room.phase_generation
                    && c.start.snapshot.charter_revision == room.charter_revision
                    && matches!(c.start.purpose, GroupCallPurpose::Converge { .. })
            })
            .max_by_key(|c| c.started_sequence);
        if let Some(call) = latest {
            if !call.is_settled() {
                return Ok(ChairDecision::Wait);
            }
            if matches!(call.start.purpose, GroupCallPurpose::Converge { after_messages } if after_messages == reports)
            {
                let submitted = call
                    .settlement
                    .as_ref()
                    .and_then(|end| end.settled.submission.as_ref());
                return Ok(
                    if matches!(submitted, Some(AcceptedSubmission::ConvergenceJudged(j)) if j.close)
                    {
                        ChairDecision::Advance
                    } else {
                        ChairDecision::Wait
                    },
                );
            }
        }
        let online = room.members.iter().any(|m| {
            m.profile.member_id == room.author && matches!(m.status, MemberStatus::Online {})
        });
        // Convergence uses the chair’s meeting worker, including during a parallel ballot.
        Ok(if online && self.has_capacity(&room.author) {
            ChairDecision::Ask(reports)
        } else {
            ChairDecision::Wait
        })
    }

    /// `Some` when the check owns this step: it is running, so the next grant waits for the
    /// judgment, or it was just started. A check starts only between rounds, when nobody
    /// holds the floor and no bid call is running, because the host has one call at a time.
    /// Queued bids wait and are granted as usual if the discussion goes on. A closing
    /// judgment is applied by the coordinator's discussion step.
    pub(super) fn maybe_converge<'a>(
        &mut self,
        expected: u64,
        at_ms: u64,
        now: Instant,
        engine: &impl Fn(&GroupMemberId) -> Option<&'a QueryEngine>,
    ) -> Result<Option<GroupDriverStep>, GroupDriverError> {
        let Some(view) = convergence_view(self.projection()) else {
            return Ok(None);
        };
        if view.running {
            return Ok(Some(self.idle(None)));
        }
        if !view.due {
            return Ok(None);
        }
        let room = self.projection().room().expect("a running room has state");
        let floor = &room.floor;
        if floor.holder.is_some() || !floor.awaiting.is_empty() {
            return Ok(None);
        }
        let author = room.author.clone();
        let online = room.members.iter().any(|member| {
            member.profile.member_id == author && matches!(member.status, MemberStatus::Online {})
        });
        // An offline host or a full provider only delays the check; discussion goes on.
        if !online || !self.has_capacity(&author) {
            return Ok(None);
        }
        let Some(engine) = engine(&author) else {
            return Ok(None);
        };
        let purpose = GroupCallPurpose::Converge {
            after_messages: view.messages,
        };
        let start = self.make_start(&author, purpose, None)?;
        self.launch(expected, at_ms, now, start, None, Some(engine))
            .map(Some)
    }
}
