//! The host may close a discussion early once the user’s goal is covered.
//!
//! With model auto arbitration on and no discussion limit, nothing else guarantees that a
//! discussion ends: quiet needs every member to pass in one round. So every few member
//! messages the host judges whether the discussion has given enough to list and settle the
//! decisions. A failed check is not retried; the next interval asks again, and the user can
//! still advance at any time.
use kcoder_state::group_chat::{GroupCallFact, GroupProjection};
use kcoder_types::group_chat::{AcceptedSubmission, GroupCallPurpose, GroupPhase, MemberStatus};

/// Fewest member messages between two checks.
pub const MIN_CONVERGENCE_INTERVAL: u32 = 6;

/// What the checks of the current discussion say.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConvergenceView {
    /// Member messages of this discussion so far.
    pub messages: u32,
    /// Messages between checks: twice the deliberating members online, at least
    /// [`MIN_CONVERGENCE_INTERVAL`].
    pub interval: u32,
    /// A check is running; the floor waits for it.
    pub running: bool,
    /// The latest settled check closed the discussion.
    pub close: bool,
    /// A new check is due.
    pub due: bool,
}

fn submission(call: &GroupCallFact) -> Option<&AcceptedSubmission> {
    call.settlement
        .as_ref()
        .and_then(|end| end.settled.submission.as_ref())
}

/// Finite budgets allow the host to close early. Open-ended manual rooms have an upper bound
/// but never dispatch an automatic host judgment.
pub fn convergence_view(projection: &GroupProjection) -> Option<ConvergenceView> {
    let room = projection.room()?;
    if room.phase != GroupPhase::Discussing
        || room.paused.is_some()
        || projection.pending_user_question().is_some()
        || (room.budget.discussion_messages.is_some()
            && (!room.policy.model_auto_arbitration()
                || room
                    .budget
                    .discussion_limit_reached(room.usage.discussion_messages)))
    {
        return None;
    }
    let generation = room.phase_generation;
    let this_discussion =
        |call: &&GroupCallFact| call.start.snapshot.phase_generation == generation;
    let messages = projection
        .calls()
        .filter(this_discussion)
        .filter(|call| matches!(call.start.purpose, GroupCallPurpose::Speak { .. }))
        .filter(|call| matches!(submission(call), Some(AcceptedSubmission::MemberMessage(_))))
        .count();
    let messages = u32::try_from(messages).unwrap_or(u32::MAX);
    let checks: Vec<(&GroupCallFact, u32)> = projection
        .calls()
        .filter(this_discussion)
        .filter_map(|call| match call.start.purpose {
            GroupCallPurpose::Converge { after_messages } => Some((call, after_messages)),
            _ => None,
        })
        .collect();
    let running = checks.iter().any(|(call, _)| !call.is_settled());
    let latest = checks.iter().max_by_key(|(call, _)| call.started_sequence);
    let close = latest.is_some_and(|(call, _)| {
        matches!(
            submission(call),
            Some(AcceptedSubmission::ConvergenceJudged(judgment)) if judgment.close
        )
    });
    let deliberating = room
        .members
        .iter()
        .filter(|member| {
            member.profile.deliberates() && matches!(member.status, MemberStatus::Online {})
        })
        .count();
    let interval = if room.budget.discussion_messages.is_some() {
        u32::try_from(deliberating).unwrap_or(u32::MAX).max(2)
    } else {
        u32::try_from(deliberating.saturating_mul(2))
            .unwrap_or(u32::MAX)
            .max(MIN_CONVERGENCE_INTERVAL)
    };
    // After three full discussion intervals the remaining disagreements become
    // decision items even when the judge keeps asking for more discussion.
    let close = close
        || (room.budget.discussion_messages.is_none() && messages >= interval.saturating_mul(3));
    let last = latest.map_or(0, |(_, after)| *after);
    Some(ConvergenceView {
        messages,
        interval,
        running,
        close,
        due: room.policy.model_auto_arbitration()
            && !running
            && !close
            && messages >= last.saturating_add(interval),
    })
}
