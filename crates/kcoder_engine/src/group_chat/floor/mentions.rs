//! User mentions force a grant. Member mentions only ask for a decision. The two never share
//! a type: model output has no route to a [`PendingUserMention`].
use super::FloorPolicyError;
use super::facts::{FloorFacts, readable_room};
use kcoder_state::group_chat::{GroupMessage, GroupProjection};
use kcoder_types::group_chat::GroupMemberId;
use std::collections::BTreeSet;

/// One pending exception to the fairness order, tied to the position in the `UserMessage` row
/// that asked for it. It is runtime intent and authorizes nothing: the policy reads that row
/// again before it counts. See the module documentation of [`super`] for how the list survives
/// a restart and when an entry is consumed or lapses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingUserMention {
    message_sequence: u64,
    position: usize,
    member_id: GroupMemberId,
}

impl PendingUserMention {
    pub fn message_sequence(&self) -> u64 {
        self.message_sequence
    }

    pub fn member_id(&self) -> &GroupMemberId {
        &self.member_id
    }
}

/// The mentions of the user message at this sequence, in message order and without repeats.
/// Any other row, a member's message included, has none.
pub fn pending_user_mentions(
    projection: &GroupProjection,
    message_sequence: u64,
) -> Result<Vec<PendingUserMention>, FloorPolicyError> {
    readable_room(projection)?;
    let Some(GroupMessage::User(user)) = projection.message_at(message_sequence) else {
        return Ok(Vec::new());
    };
    let mut seen = BTreeSet::new();
    Ok(user
        .message
        .mentions
        .iter()
        .enumerate()
        .filter(|(_, member_id)| seen.insert(*member_id))
        .map(|(position, member_id)| PendingUserMention {
            message_sequence,
            position,
            member_id: member_id.clone(),
        })
        .collect())
}

/// The online members this member's message asks for a fresh decision: not its author, and not
/// a member who already holds a queued bid or the floor and reads this message when it speaks.
/// Only the message that opened the current round counts. That message cleared every earlier
/// pass, so the round's ordinary bid requests already reach these members. This only names
/// them, for the future call context, and no target gains any priority from it.
pub fn member_mention_targets(
    projection: &GroupProjection,
    message_sequence: u64,
) -> Result<Vec<GroupMemberId>, FloorPolicyError> {
    let facts = FloorFacts::read(projection)?;
    let floor = &facts.room.floor;
    let Some(GroupMessage::Member(message)) = projection.message_at(message_sequence) else {
        return Ok(Vec::new());
    };
    if message_sequence != floor.round_sequence {
        return Ok(Vec::new());
    }
    let mut seen = BTreeSet::new();
    Ok(message
        .accepted
        .content
        .mentions
        .iter()
        .filter(|target| seen.insert(*target))
        .filter(|target| *target != message.accepted.member_id && facts.is_online(target))
        .filter(|target| floor.queued.iter().all(|bid| bid.member_id != **target))
        .filter(|target| {
            floor
                .holder
                .as_ref()
                .is_none_or(|grant| grant.member_id != **target)
        })
        .cloned()
        .collect())
}

/// The earliest mention by row order that can still be served, and every mention that no
/// longer can. Offline targets go with the second group at once, so a later restore cannot
/// revive the mention.
pub(super) fn review_mentions(
    projection: &GroupProjection,
    facts: &FloorFacts<'_>,
    pending: &[PendingUserMention],
) -> (Option<PendingUserMention>, Vec<PendingUserMention>) {
    let (live, dropped): (Vec<_>, Vec<_>) = pending
        .iter()
        .cloned()
        .partition(|mention| is_live(projection, facts, mention));
    let next = live
        .into_iter()
        .min_by_key(|mention| (mention.message_sequence, mention.position));
    (next, dropped)
}

fn is_live(
    projection: &GroupProjection,
    facts: &FloorFacts<'_>,
    mention: &PendingUserMention,
) -> bool {
    let recorded = matches!(
        projection.message_at(mention.message_sequence),
        Some(GroupMessage::User(user))
            if user.message.mentions.get(mention.position) == Some(&mention.member_id)
    );
    recorded
        && mention.message_sequence >= facts.phase_entered_at
        && facts.is_online(&mention.member_id)
}
