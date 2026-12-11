//! Deterministic floor policy over a confirmed [`GroupProjection`].
//!
//! # What this is
//!
//! A pure function from folded facts and explicit runtime inputs to one proposal. It reads no
//! clock, file or Provider, writes no row and never changes the projection. A proposal is not
//! authorization and not a fact: the future coordinator still has to append it with a checked
//! sequence, and Native admission stays with that coordinator. Acting on a proposal after the
//! projection moved is the coordinator's race to lose, which its checked append resolves.
//!
//! The projection itself is required, not a `GroupRoomState`: that state decodes from any
//! client's JSON, while a projection can only be folded from the log's first row.
//!
//! # Facts and runtime intent
//!
//! [`FloorRuntime`] holds what the log does not state directly: the injected time, the bid
//! window, the quiet timer, the typing signal and the pending user mentions. It is intent and
//! grants nothing, and every value is checked against facts before it counts.
//!
//! None of it is durable truth, and the two kinds of value recover differently. Timers and
//! windows are simply gone after a restart, which this policy reports instead of advancing. An
//! unserved user mention is a request the user really made, so a restart must not lose it: the
//! coordinator rebuilds the list from the ordered rows. A mention stands from its `UserMessage`
//! until a `FloorGranted` with `forced_by_user` serves it, and it lapses by the rules below.
//! A mention is consumed only by a grant that is confirmed or reconciled in the log, never by
//! a proposal or a lost receipt.
//!
//! A mention lapses when a newer discussion entry passes its message, or when its target is
//! not online. Both are decided from rows: the target's status when the message was recorded,
//! then any `MemberOffline` or `MemberRemoved` after it. A later restore does not bring it back.
//!
//! [`PendingUserMention`] is not an authorization. Its fields are private so that it stays tied
//! to the row and position it was read from, and that row is read again here before it counts,
//! so a member's mention cannot force a grant. The order served is the row order, whatever
//! order the caller holds the list in.
//!
//! # Freshness
//!
//! A bid is judged by the round it reacted to, never by the sequence of its settlement: an old
//! call can settle after a user message. So a bid is stale when its round is older than the
//! latest user message or the phase entry, or when it was accepted before the current charter,
//! whatever the generation says.
//!
//! Scheduling itself is fenced by a durable fact. `GroupProjection::bid_generation` names the
//! row that established the current generation, and a user message, charter revision or
//! discussion entry newer than that row has not been cleared for. Until it is, the only
//! proposal is [`FloorDecision::ClearBids`], even with an empty queue: passes given under the
//! old charter leave nothing queued and still answer nothing. The row advances the fence past
//! the boundary, so one clear per boundary is enough and clearing cannot loop. This includes
//! the entry into discussion.
//!
//! A held Speak token is the opposite case. Neither a new round nor a new generation ends it:
//! only an explicit interrupt or revocation, a phase or charter change, a pause, or the holder
//! going offline or being removed does. It can then pass a round it never saw, and the fold
//! spends the token without counting that as an answer, so nothing here compensates for it.
//!
//! # Minimum roster
//!
//! A discussion needs `GROUP_MIN_MEMBERS` online members. Below that the only proposal is
//! [`FloorDecision::PauseRequired`], which outranks every other rule: no grant, forced or not,
//! no quiet and no submission. This counts members online, not candidates, so a sole candidate
//! with another member online but not queued is an ordinary grant.
//!
//! # Results that are easy to confuse
//!
//! - A pending or timed-out member has not passed. Neither ever enters `passed` here.
//! - A preceding round's explicit pass may defer a request while another voice can take
//!   the floor. If that voice does not bid, the deferred member is asked in this round.
//! - [`FloorDecision::Stalled`] is a window that ended with nothing to do. It is not quiet, and
//!   it asks for nothing: the machine pauses on it, so no retry loop can start from here.
//! - [`FloorDecision::QuietBlocked`] means every member passed, and the user still has a say.
mod eligibility;
mod facts;
mod mentions;
mod submission;
mod timing;

pub use mentions::{PendingUserMention, member_mention_targets, pending_user_mentions};
pub use submission::{
    FloorBidDisposition, FloorBidResult, FloorBidVoid, FloorSubmissionRejection,
    check_floor_submission, classify_bid_result,
};
pub use timing::{BidWindow, FloorInstant, FloorTimer, QuietTimer, USER_TYPING_FRESH_MS};

use eligibility::{Candidate, eligible_bids, select};
use facts::FloorFacts;
use kcoder_state::group_chat::GroupProjection;
use kcoder_types::group_chat::{
    BidsClearReason, FloorGrant, FloorRevokeReason, GroupMemberId, GroupPhase, PauseReason,
    QuietCancelReason, QuietCountdown,
};
use mentions::review_mentions;
use std::fmt;
use timing::{Typing, typing_state};

/// Why no decision can be made from this projection. Every case fails closed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FloorPolicyError {
    MissingRoom,
    /// Frozen at an unknown or future row: the later rows are unread, not absent.
    IncompleteProjection,
    Paused(PauseReason),
    Terminal(GroupPhase),
    NotDiscussing(GroupPhase),
    /// A fold invariant does not hold. Real rows cannot produce this; it is never guessed past.
    InconsistentProjection(&'static str),
    /// `bid_generation` cannot be advanced.
    GenerationExhausted,
    /// The id names no unsettled floor-bid call in this room.
    NotALiveBidCall,
}

impl fmt::Display for FloorPolicyError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingRoom => formatter.write_str("the projection has no room"),
            Self::IncompleteProjection => formatter.write_str("the projection is incomplete"),
            Self::Paused(reason) => write!(formatter, "the room is paused: {reason:?}"),
            Self::Terminal(phase) => write!(formatter, "the room has ended: {phase:?}"),
            Self::NotDiscussing(phase) => {
                write!(formatter, "the room is not discussing: {phase:?}")
            }
            Self::InconsistentProjection(problem) => {
                write!(formatter, "the projection is inconsistent: {problem}")
            }
            Self::GenerationExhausted => formatter.write_str("the bid generation is exhausted"),
            Self::NotALiveBidCall => formatter.write_str("no live bid call has this id"),
        }
    }
}

impl std::error::Error for FloorPolicyError {}

/// Explicit runtime input. See "Facts and runtime intent" in the module documentation.
#[derive(Debug, Clone, Copy)]
pub struct FloorRuntime<'a> {
    pub now: FloorInstant,
    /// The window of the current round. One of another round or generation is ignored.
    pub bid_window: Option<&'a BidWindow>,
    pub quiet_timer: Option<QuietTimer>,
    /// The last typing report from a client.
    pub last_typing: Option<FloorInstant>,
    /// Unserved user mentions. They are served in row order, so their order here is free.
    pub user_mentions: &'a [PendingUserMention],
}

impl<'a> FloorRuntime<'a> {
    /// No window, timer, typing signal or pending mention.
    pub fn at(now: FloorInstant) -> Self {
        Self {
            now,
            bid_window: None,
            quiet_timer: None,
            last_typing: None,
            user_mentions: &[],
        }
    }
}

/// The member to grant. The coordinator generates the token and writes `FloorGranted`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FloorSelection {
    pub member_id: GroupMemberId,
    /// The mention this grant would serve, written as `forced_by_user`. It stays pending until
    /// that row is confirmed or reconciled.
    pub forced_by: Option<PendingUserMention>,
}

/// One proposal. Nothing here has happened yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FloorDecision {
    /// The room is below its minimum roster. Nothing progresses until the machine records this
    /// pause, which also ends a held token.
    PauseRequired {
        reason: PauseReason,
    },
    /// The held token is over. Until this is written nobody else can be granted.
    RevokeHolder {
        grant: FloorGrant,
        reason: FloorRevokeReason,
    },
    /// A newer boundary has no `BidsCleared` row yet, and `reason` names the latest one.
    ClearBids {
        next_generation: u64,
        reason: BidsClearReason,
    },
    Held {
        grant: FloorGrant,
    },
    Grant(FloorSelection),
    /// Start this round's window, then request `request`. `pending` already have a live call,
    /// so they are not asked twice. For a window of this round that expired with members never
    /// asked, such as a holder whose pass did not answer the round, restart its clock and keep
    /// `requested`: the unasked set only shrinks, so this cannot repeat for long.
    OpenBidWindow {
        round_sequence: u64,
        bid_generation: u64,
        request: Vec<GroupMemberId>,
        pending: Vec<GroupMemberId>,
    },
    /// Members the open window has not asked yet.
    RequestBids {
        round_sequence: u64,
        bid_generation: u64,
        members: Vec<GroupMemberId>,
    },
    AwaitBids {
        deadline: FloorInstant,
        pending: Vec<GroupMemberId>,
    },
    /// The window ended with no candidate and some members undecided. Neither `pending` (a
    /// call is still live) nor `unanswered` (no call is live and no answer exists) has passed.
    Stalled {
        pending: Vec<GroupMemberId>,
        unanswered: Vec<GroupMemberId>,
    },
    /// Every online member passed, and the user has an open question or is typing.
    QuietBlocked {
        open_questions: Vec<u64>,
        user_typing: bool,
    },
    StartQuiet {
        round_sequence: u64,
        duration_ms: u64,
    },
    CancelQuiet {
        round_sequence: u64,
        reason: QuietCancelReason,
    },
    QuietCounting {
        deadline: FloorInstant,
    },
    /// The countdown ran out with every condition still true.
    QuietElapsed {
        round_sequence: u64,
    },
    /// This timer cannot be trusted. Nothing advances on it: drop or restart it, or pause.
    TimingInvalid {
        timer: FloorTimer,
    },
}

/// A proposal, and the pending user mentions that can no longer be honoured. These are dropped
/// now, not skipped until later, so a target restored afterwards is not revived by them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FloorOutcome {
    pub decision: FloorDecision,
    pub dropped_user_mentions: Vec<PendingUserMention>,
}

/// Decides the next step of the discussion. Pure: the same projection and runtime input give
/// the same result, and the projection is only read. The cost grows with the room's messages,
/// which this module does not bound: a user can add them without any model spend. There is no
/// I/O.
pub fn decide_floor(
    projection: &GroupProjection,
    runtime: &FloorRuntime<'_>,
) -> Result<FloorOutcome, FloorPolicyError> {
    let facts = FloorFacts::read(projection)?;
    let (forced, dropped_user_mentions) =
        review_mentions(projection, &facts, runtime.user_mentions);
    Ok(FloorOutcome {
        decision: decide(&facts, runtime, forced)?,
        dropped_user_mentions,
    })
}

/// Applies the same revocation fence to a worker result as to scheduling.
pub(super) fn validate_speech_floor(
    projection: &GroupProjection,
    token: &kcoder_types::group_chat::FloorToken,
) -> Result<bool, FloorPolicyError> {
    let facts = FloorFacts::read(projection)?;
    Ok(facts
        .room
        .floor
        .holder
        .as_ref()
        .is_some_and(|grant| &grant.token == token && facts.grant_ended_by(grant).is_none()))
}

fn decide(
    facts: &FloorFacts<'_>,
    runtime: &FloorRuntime<'_>,
    forced: Option<PendingUserMention>,
) -> Result<FloorDecision, FloorPolicyError> {
    let floor = &facts.room.floor;
    if let Some(reason) = facts.roster_shortfall() {
        return Ok(FloorDecision::PauseRequired { reason });
    }
    if let Some(grant) = &floor.holder
        && let Some(reason) = facts.grant_ended_by(grant)
    {
        return Ok(FloorDecision::RevokeHolder {
            grant: grant.clone(),
            reason,
        });
    }
    if let Some(reason) = facts.uncleared_boundary() {
        let next_generation = floor
            .bid_generation
            .checked_add(1)
            .ok_or(FloorPolicyError::GenerationExhausted)?;
        return Ok(FloorDecision::ClearBids {
            next_generation,
            reason,
        });
    }
    let eligible = eligible_bids(facts);
    let round = RoundView::read(facts);
    let typing = typing_state(runtime.now, runtime.last_typing);
    if let Some(quiet) = floor.quiet {
        let blocked = floor.holder.is_some()
            || forced.is_some()
            || !eligible.is_empty()
            || !round.undecided.is_empty()
            || !facts.open_questions.is_empty();
        return Ok(running_quiet(facts, runtime, quiet, typing, blocked));
    }
    if let Some(grant) = &floor.holder {
        return Ok(FloorDecision::Held {
            grant: grant.clone(),
        });
    }
    if let Some(mention) = forced {
        return Ok(FloorDecision::Grant(FloorSelection {
            member_id: mention.member_id().clone(),
            forced_by: Some(mention),
        }));
    }
    Ok(schedule(facts, runtime, &eligible, &round, typing))
}

/// Who still owes the current round an answer. A member with a queued bid does not: it reads
/// the latest context when it speaks. An offline member's live call changes nothing here,
/// because its result can never become a candidate.
struct RoundView<'a> {
    online: Vec<&'a GroupMemberId>,
    undecided: Vec<&'a GroupMemberId>,
    /// Undecided, with a live bid call of this generation.
    pending: Vec<&'a GroupMemberId>,
    /// Undecided, with no live bid call.
    missing: Vec<&'a GroupMemberId>,
}

impl<'a> RoundView<'a> {
    fn read(facts: &FloorFacts<'a>) -> Self {
        let floor = &facts.room.floor;
        let online = facts
            .room
            .members
            .iter()
            .filter(|member| facts.is_online(&member.profile.member_id))
            .map(|member| &member.profile.member_id)
            .collect::<Vec<_>>();
        let undecided = online
            .iter()
            .copied()
            .filter(|id| {
                floor
                    .holder
                    .as_ref()
                    .is_none_or(|grant| grant.member_id != **id)
            })
            .filter(|id| floor.queued.iter().all(|bid| bid.member_id != **id))
            .filter(|id| !floor.passed.contains(*id))
            .collect::<Vec<_>>();
        let (pending, missing) = undecided
            .iter()
            .copied()
            .partition(|id| floor.awaiting.contains(*id));
        Self {
            online,
            undecided,
            pending,
            missing,
        }
    }
}

fn owned(members: &[&GroupMemberId]) -> Vec<GroupMemberId> {
    members.iter().map(|id| (*id).clone()).collect()
}

/// A previous pass is useful for scheduling while another voice can take the floor.
/// An already-started request and the real unanswered set keep their normal semantics.
fn missing_bids<'a>(
    facts: &FloorFacts<'_>,
    round: &RoundView<'a>,
    window: Option<&BidWindow>,
    queued: Option<&GroupMemberId>,
) -> Vec<&'a GroupMemberId> {
    if !facts.open_questions.is_empty() {
        return round.missing.clone();
    }
    let another_voice = |id: &GroupMemberId| Some(id) != facts.last_speaker;
    let fresh: Vec<_> = round
        .missing
        .iter()
        .copied()
        .filter(|id| !facts.member_passed_previous_round(id))
        .collect();
    if queued.is_some_and(another_voice)
        || round.pending.iter().any(|id| another_voice(id))
        || fresh.iter().any(|id| {
            another_voice(id) && window.is_none_or(|window| !window.requested.contains(*id))
        })
    {
        fresh
    } else {
        round.missing.clone()
    }
}

/// Nobody holds the floor and no user mention is due: choose, wait or conclude the round.
fn schedule(
    facts: &FloorFacts<'_>,
    runtime: &FloorRuntime<'_>,
    eligible: &[Candidate<'_>],
    round: &RoundView<'_>,
    typing: Typing,
) -> FloorDecision {
    let floor = &facts.room.floor;
    let next = select(eligible, facts.last_speaker);
    let pick = next.map(|candidate| {
        FloorDecision::Grant(FloorSelection {
            member_id: candidate.member_id.clone(),
            forced_by: None,
        })
    });
    let window = runtime.bid_window.filter(|window| window.matches(floor));
    let missing = missing_bids(
        facts,
        round,
        window,
        next.map(|candidate| candidate.member_id),
    );
    if missing.is_empty() && round.pending.is_empty() {
        return pick.unwrap_or_else(|| conclude_round(facts, round, typing));
    }
    let Some(window) = window else {
        return FloorDecision::OpenBidWindow {
            round_sequence: floor.round_sequence,
            bid_generation: floor.bid_generation,
            request: owned(&missing),
            pending: owned(&round.pending),
        };
    };
    let window_ms = facts.room.policy.bid_window_ms;
    let (Some(elapsed), Some(deadline)) = (
        runtime.now.elapsed_since(window.opened_at),
        window.opened_at.after(window_ms),
    ) else {
        return FloorDecision::TimingInvalid {
            timer: FloorTimer::BidWindow,
        };
    };
    let expired = elapsed >= window_ms;
    if expired && let Some(grant) = pick.clone() {
        return grant;
    }
    let (asked, unasked): (Vec<&GroupMemberId>, Vec<&GroupMemberId>) = missing
        .into_iter()
        .partition(|id| window.requested.contains(*id));
    if !unasked.is_empty() {
        if expired {
            return FloorDecision::OpenBidWindow {
                round_sequence: floor.round_sequence,
                bid_generation: floor.bid_generation,
                request: owned(&unasked),
                pending: owned(&round.pending),
            };
        }
        return FloorDecision::RequestBids {
            round_sequence: floor.round_sequence,
            bid_generation: floor.bid_generation,
            members: owned(&unasked),
        };
    }
    if !expired && !round.pending.is_empty() {
        return FloorDecision::AwaitBids {
            deadline,
            pending: owned(&round.pending),
        };
    }
    pick.unwrap_or_else(|| FloorDecision::Stalled {
        pending: owned(&round.pending),
        unanswered: owned(&asked),
    })
}

/// No candidate and nobody undecided, so only quiet can explain the round.
fn conclude_round(facts: &FloorFacts<'_>, round: &RoundView<'_>, typing: Typing) -> FloorDecision {
    // An online member with a queued bid that was filtered out has not passed either.
    let unanswered = round
        .online
        .iter()
        .copied()
        .filter(|id| !facts.room.floor.passed.contains(*id))
        .collect::<Vec<_>>();
    if !unanswered.is_empty() {
        return FloorDecision::Stalled {
            pending: Vec::new(),
            unanswered: owned(&unanswered),
        };
    }
    let user_typing = match typing {
        Typing::Invalid => {
            return FloorDecision::TimingInvalid {
                timer: FloorTimer::UserTyping,
            };
        }
        Typing::Fresh => true,
        Typing::Idle => false,
    };
    if user_typing || !facts.open_questions.is_empty() {
        return FloorDecision::QuietBlocked {
            open_questions: facts.open_questions.clone(),
            user_typing,
        };
    }
    FloorDecision::StartQuiet {
        round_sequence: facts.room.floor.round_sequence,
        duration_ms: facts.room.policy.quiet_countdown_ms,
    }
}

/// `blocked` says a quiet condition stopped holding. The contract's cancel reasons are all user
/// actions, and restoring a member or adding one is what breaks quiet without a message.
fn running_quiet(
    facts: &FloorFacts<'_>,
    runtime: &FloorRuntime<'_>,
    quiet: QuietCountdown,
    typing: Typing,
    blocked: bool,
) -> FloorDecision {
    let round_sequence = facts.room.floor.round_sequence;
    let cancel = |reason| FloorDecision::CancelQuiet {
        round_sequence,
        reason,
    };
    if facts.latest_user > quiet.started_at_sequence {
        return cancel(QuietCancelReason::UserMessage);
    }
    match typing {
        Typing::Invalid => {
            return FloorDecision::TimingInvalid {
                timer: FloorTimer::UserTyping,
            };
        }
        Typing::Fresh => return cancel(QuietCancelReason::UserTyping),
        Typing::Idle => {}
    }
    if blocked {
        return cancel(QuietCancelReason::UserAction);
    }
    let timing = runtime
        .quiet_timer
        .filter(|timer| timer.started_at_sequence == quiet.started_at_sequence)
        .and_then(|timer| {
            let elapsed = runtime.now.elapsed_since(timer.started_at)?;
            Some((elapsed, timer.started_at.after(quiet.duration_ms)?))
        });
    match timing {
        None => FloorDecision::TimingInvalid {
            timer: FloorTimer::QuietCountdown,
        },
        Some((elapsed, _)) if elapsed >= quiet.duration_ms => {
            FloorDecision::QuietElapsed { round_sequence }
        }
        Some((_, deadline)) => FloorDecision::QuietCounting { deadline },
    }
}

#[cfg(test)]
#[path = "floor/tests.rs"]
mod tests;
