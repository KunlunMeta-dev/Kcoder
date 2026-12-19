//! Which queued bids can win, and which of them does. Filtering comes first, because every
//! later rule, such as "another candidate exists", counts candidates and not queue rows.
use super::facts::FloorFacts;
use kcoder_types::group_chat::{BidsClearReason, FloorBid, GroupMemberId, MemberStatus};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum BidExclusion {
    /// Older than the current generation.
    ObsoleteGeneration,
    FutureGeneration,
    /// A round later than the current one, a sequence past the last row, or a bid that does
    /// not come after its own round.
    ImpossibleOrder,
    Invalidated(BidsClearReason),
    UnknownMember,
    /// Offline or removed.
    NotOnline,
    /// The member's recorded speech is later than the last row.
    ImpossibleSpeech,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Candidate<'a> {
    pub(super) member_id: &'a GroupMemberId,
    /// `None` has waited since the room began, longer than any recorded speech.
    last_spoke: Option<u64>,
    speak_count: u64,
    bid_sequence: u64,
}

pub(super) fn eligible_bids<'a>(facts: &FloorFacts<'a>) -> Vec<Candidate<'a>> {
    facts
        .room
        .floor
        .queued
        .iter()
        .filter_map(|bid| assess_bid(facts, bid).ok())
        .collect()
}

pub(super) fn assess_bid<'a>(
    facts: &FloorFacts<'a>,
    bid: &'a FloorBid,
) -> Result<Candidate<'a>, BidExclusion> {
    let room = facts.room;
    if bid.bid_generation < room.floor.bid_generation {
        return Err(BidExclusion::ObsoleteGeneration);
    }
    if bid.bid_generation > room.floor.bid_generation {
        return Err(BidExclusion::FutureGeneration);
    }
    if bid.round_sequence > room.floor.round_sequence
        || bid.bid_sequence > room.last_sequence
        || bid.round_sequence >= bid.bid_sequence
    {
        return Err(BidExclusion::ImpossibleOrder);
    }
    if let Some(reason) = facts.invalidation(bid.round_sequence, bid.bid_sequence) {
        return Err(BidExclusion::Invalidated(reason));
    }
    let member = facts
        .member(&bid.member_id)
        .ok_or(BidExclusion::UnknownMember)?;
    if !matches!(member.status, MemberStatus::Online {}) {
        return Err(BidExclusion::NotOnline);
    }
    if member
        .last_spoke_sequence
        .is_some_and(|sequence| sequence > room.last_sequence)
    {
        return Err(BidExclusion::ImpossibleSpeech);
    }
    Ok(Candidate {
        member_id: &bid.member_id,
        last_spoke: member.last_spoke_sequence,
        speak_count: member.speak_count,
        bid_sequence: bid.bid_sequence,
    })
}

/// Longest wait, then fewest speeches, then earliest bid, then member id so that the result
/// never depends on queue order. The wait is compared as the last speech's sequence, which
/// orders the same as "now minus last speech" and leaves no subtraction to underflow.
/// Importance and tag are not in the key.
pub(super) fn select<'c, 'a>(
    candidates: &'c [Candidate<'a>],
    last_speaker: Option<&GroupMemberId>,
) -> Option<&'c Candidate<'a>> {
    let follows_itself = |candidate: &Candidate<'a>| Some(candidate.member_id) == last_speaker;
    let has_alternative = candidates
        .iter()
        .any(|candidate| !follows_itself(candidate));
    candidates
        .iter()
        .filter(|candidate| !(has_alternative && follows_itself(candidate)))
        .min_by_key(|candidate| {
            (
                candidate.last_spoke,
                candidate.speak_count,
                candidate.bid_sequence,
                candidate.member_id,
            )
        })
}
