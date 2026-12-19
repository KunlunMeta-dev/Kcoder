//! Whether a finished call's content may be written. The fold stays the only authority for
//! what is legal in the log; these checks are stricter, and answer before a row is attempted.
//! The fold accepts a held token during a pause, below the minimum roster or after its holder
//! went offline, because the grant is still a fact until `FloorRevoked` says otherwise. Policy
//! refuses all three.
use super::FloorPolicyError;
use super::facts::FloorFacts;
use kcoder_state::group_chat::{GroupFloorTokenEnd, GroupProjection};
use kcoder_types::group_chat::{
    BidsClearReason, CallStarted, FloorGrant, FloorRevokeReason, GroupCallId, GroupCallPurpose,
    GroupPhase, PauseReason,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FloorSubmissionRejection {
    /// The room cannot accept any submission now.
    Unavailable(FloorPolicyError),
    /// Too few members are online, and this pause has yet to be recorded.
    BelowMinimumRoster(PauseReason),
    UnknownCall,
    AlreadySettled,
    NotSpeakCall,
    UnknownToken,
    TokenSpent,
    TokenRevoked(FloorRevokeReason),
    /// The token is not the one this member holds now.
    ForeignToken,
    /// The token is over, and the row saying so is not in the log yet.
    TokenEnded(FloorRevokeReason),
    /// The call was made for an earlier phase generation or charter.
    StaleSnapshot,
}

/// Checks a Speak call against the current token, holder, roster, phase and charter, and gives
/// the grant it may submit under. A call need not have seen the current round: a token that
/// survived a user message can still speak. Anything other than `Ok` must be settled without a
/// submission.
pub fn check_floor_submission(
    projection: &GroupProjection,
    call_id: &GroupCallId,
) -> Result<FloorGrant, FloorSubmissionRejection> {
    use FloorSubmissionRejection as Rejection;
    let facts = FloorFacts::read(projection).map_err(Rejection::Unavailable)?;
    if let Some(reason) = facts.roster_shortfall() {
        return Err(Rejection::BelowMinimumRoster(reason));
    }
    let call = projection.call(call_id).ok_or(Rejection::UnknownCall)?;
    if call.is_settled() {
        return Err(Rejection::AlreadySettled);
    }
    let GroupCallPurpose::Speak { floor_token } = &call.start.purpose else {
        return Err(Rejection::NotSpeakCall);
    };
    let token = projection
        .floor_token(floor_token)
        .ok_or(Rejection::UnknownToken)?;
    match &token.end {
        Some(GroupFloorTokenEnd::Spent { .. }) => return Err(Rejection::TokenSpent),
        Some(GroupFloorTokenEnd::Revoked { reason, .. }) => {
            return Err(Rejection::TokenRevoked(*reason));
        }
        None => {}
    }
    let grant = facts
        .room
        .floor
        .holder
        .as_ref()
        .filter(|holder| **holder == token.grant && holder.member_id == call.start.member_id)
        .ok_or(Rejection::ForeignToken)?;
    if let Some(reason) = facts.grant_ended_by(grant) {
        return Err(Rejection::TokenEnded(reason));
    }
    if !snapshot_is_current(&facts, &call.start) {
        return Err(Rejection::StaleSnapshot);
    }
    Ok(grant.clone())
}

fn snapshot_is_current(facts: &FloorFacts<'_>, start: &CallStarted) -> bool {
    let snapshot = &start.snapshot;
    snapshot.phase == GroupPhase::Discussing
        && snapshot.phase_generation == facts.room.phase_generation
        && snapshot.charter_revision == facts.room.charter_revision
}

/// What a floor-bid call came back with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FloorBidResult {
    RequestFloor,
    PassTurn,
}

/// What the coordinator should do with that result.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FloorBidDisposition {
    /// Settle as submitted. A bid of an older member-message round lands here too: it stays
    /// eligible, and the member reads the latest context if it gets the floor.
    Queue,
    /// Settle as submitted: an explicit pass of the current round.
    CurrentPass,
    /// Settle as submitted. The fold drops it, and the member still owes this round an answer.
    LatePass,
    /// Settle without a submission.
    Void(FloorBidVoid),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FloorBidVoid {
    ClearedGeneration,
    /// Voided by this fact, and the generation has not caught up yet.
    Invalidated(BidsClearReason),
    StaleSnapshot,
    MemberNotOnline,
    AlreadyQueued,
}

/// Classifies a bid call's result from the call's own round and generation, not from when it
/// arrived. Errors mean the room cannot take the result now, or `call_id` is no live bid call.
pub fn classify_bid_result(
    projection: &GroupProjection,
    call_id: &GroupCallId,
    result: FloorBidResult,
) -> Result<FloorBidDisposition, FloorPolicyError> {
    use FloorBidDisposition as Disposition;
    let facts = FloorFacts::read(projection)?;
    let floor = &facts.room.floor;
    let call = projection
        .call(call_id)
        .filter(|call| !call.is_settled())
        .ok_or(FloorPolicyError::NotALiveBidCall)?;
    let GroupCallPurpose::FloorBid {
        round_sequence,
        bid_generation,
    } = call.start.purpose
    else {
        return Err(FloorPolicyError::NotALiveBidCall);
    };
    let member = &call.start.member_id;
    if bid_generation != floor.bid_generation {
        return Ok(Disposition::Void(FloorBidVoid::ClearedGeneration));
    }
    if !snapshot_is_current(&facts, &call.start) {
        return Ok(Disposition::Void(FloorBidVoid::StaleSnapshot));
    }
    if let Some(reason) = facts.invalidation(round_sequence, call.started_sequence) {
        return Ok(Disposition::Void(FloorBidVoid::Invalidated(reason)));
    }
    if !facts.is_online(member) {
        return Ok(Disposition::Void(FloorBidVoid::MemberNotOnline));
    }
    Ok(match result {
        FloorBidResult::RequestFloor if floor.queued.iter().any(|bid| bid.member_id == *member) => {
            Disposition::Void(FloorBidVoid::AlreadyQueued)
        }
        FloorBidResult::RequestFloor => Disposition::Queue,
        FloorBidResult::PassTurn if round_sequence == floor.round_sequence => {
            Disposition::CurrentPass
        }
        FloorBidResult::PassTurn => Disposition::LatePass,
    })
}
