//! What the policy reads from a projection, gathered once so every rule sees the same facts.
use super::FloorPolicyError;
use kcoder_state::group_chat::{GroupMessage, GroupProjection};
use kcoder_types::group_chat::{
    BidsClearReason, FloorGrant, FloorRevokeReason, GROUP_MIN_MEMBERS, GroupMember, GroupMemberId,
    GroupPhase, GroupRoomState, MemberStatus, PauseReason,
};

/// The room, only if every confirmed row consumed so far was understood. A frozen projection
/// is readable for display and is no basis for acting: later rows are unread, not absent.
pub(super) fn readable_room(
    projection: &GroupProjection,
) -> Result<&GroupRoomState, FloorPolicyError> {
    if projection.is_read_only() {
        return Err(FloorPolicyError::IncompleteProjection);
    }
    let room = projection.room().ok_or(FloorPolicyError::MissingRoom)?;
    let watermarks = projection.watermarks();
    if watermarks.observed_through != watermarks.applied_through {
        return Err(FloorPolicyError::IncompleteProjection);
    }
    Ok(room)
}

pub(super) struct FloorFacts<'a> {
    projection: &'a GroupProjection,
    pub(super) room: &'a GroupRoomState,
    /// The `PhaseChanged` that entered this discussion.
    pub(super) phase_entered_at: u64,
    /// The row that established the current charter.
    pub(super) charter_sequence: u64,
    /// The row that established the current bid generation.
    pub(super) generation_established_at: u64,
    /// Zero when no user message was recorded, like the two below it.
    pub(super) latest_user: u64,
    pub(super) latest_interrupt: u64,
    /// The author of the last message, unless the user wrote it.
    pub(super) last_speaker: Option<&'a GroupMemberId>,
    /// Member questions with neither a skip nor a later user message, in sequence order.
    pub(super) open_questions: Vec<u64>,
}

impl<'a> FloorFacts<'a> {
    /// Fails closed on anything other than an open, running discussion.
    pub(super) fn read(projection: &'a GroupProjection) -> Result<Self, FloorPolicyError> {
        let room = readable_room(projection)?;
        match room.phase {
            GroupPhase::Discussing => {}
            phase @ (GroupPhase::Finalized | GroupPhase::Closed) => {
                return Err(FloorPolicyError::Terminal(phase));
            }
            phase => return Err(FloorPolicyError::NotDiscussing(phase)),
        }
        if let Some(reason) = room.paused {
            return Err(FloorPolicyError::Paused(reason));
        }
        let phase_entered_at = projection
            .phase_history()
            .last()
            .ok_or(FloorPolicyError::InconsistentProjection(
                "discussion has no phase row",
            ))?
            .sequence;
        let charter_sequence = projection
            .charter(room.charter_revision)
            .ok_or(FloorPolicyError::InconsistentProjection(
                "current charter has no row",
            ))?
            .sequence;
        let generation = projection
            .bid_generation()
            .filter(|fact| fact.generation == room.floor.bid_generation)
            .ok_or(FloorPolicyError::InconsistentProjection(
                "current bid generation has no row",
            ))?;
        let mut facts = Self {
            projection,
            room,
            phase_entered_at,
            charter_sequence,
            generation_established_at: generation.sequence,
            latest_user: 0,
            latest_interrupt: 0,
            last_speaker: None,
            open_questions: Vec::new(),
        };
        for message in projection.messages() {
            facts.observe(message);
        }
        Ok(facts)
    }

    fn observe(&mut self, message: GroupMessage<'a>) {
        match message {
            GroupMessage::User(user) => {
                self.latest_user = user.sequence;
                if user.message.interrupt {
                    self.latest_interrupt = user.sequence;
                }
                self.last_speaker = None;
                // Any user message is the reply: there is no field naming a question.
                self.open_questions.clear();
            }
            GroupMessage::Member(member) => {
                self.last_speaker = Some(member.accepted.member_id);
                if member.accepted.sequence > self.phase_entered_at
                    && member.accepted.content.question_for_user
                    && member.question_skipped_at.is_none()
                {
                    self.open_questions.push(member.accepted.sequence);
                }
            }
        }
    }

    pub(super) fn member(&self, id: &GroupMemberId) -> Option<&'a GroupMember> {
        self.room
            .members
            .iter()
            .find(|member| &member.profile.member_id == id)
    }

    pub(super) fn member_passed_previous_round(&self, id: &GroupMemberId) -> bool {
        self.projection.member_passed_previous_round(id)
    }

    /// Online and one of the discussing voices. The recorder is neither asked to bid nor
    /// counted toward the roster a discussion needs.
    pub(super) fn is_online(&self, id: &GroupMemberId) -> bool {
        self.member(id).is_some_and(|member| {
            matches!(member.status, MemberStatus::Online {}) && member.profile.deliberates()
        }) && !self.projection.member_waits_for_discussion_round(id)
    }

    /// The pause a room below its minimum roster needs. One remaining member is not a
    /// discussion, so neither that member's bid nor its silence may move the room.
    pub(super) fn roster_shortfall(&self) -> Option<PauseReason> {
        let online = self
            .room
            .members
            .iter()
            .filter(|member| self.is_online(&member.profile.member_id))
            .count();
        match online {
            0 => Some(PauseReason::AllOffline),
            online if online < GROUP_MIN_MEMBERS => Some(PauseReason::TooFewMembers),
            _ => None,
        }
    }

    /// The latest boundary no `BidsCleared` row has answered yet. This reads rows, not the
    /// queue: an empty queue can hold passes the boundary voided, and it proves no reset.
    pub(super) fn uncleared_boundary(&self) -> Option<BidsClearReason> {
        [
            (self.latest_user, BidsClearReason::UserMessage),
            (self.charter_sequence, BidsClearReason::CharterRevised),
            (self.phase_entered_at, BidsClearReason::PhaseChanged),
        ]
        .into_iter()
        .filter(|(sequence, _)| *sequence > self.generation_established_at)
        .max_by_key(|(sequence, _)| *sequence)
        .map(|(_, reason)| reason)
    }

    /// Whether a bid of `round`, accepted or started at `at`, predates a fact that voids it.
    /// The latest such fact wins. The round decides for a user message and a phase entry,
    /// because an old call can settle after both. A charter revision starts no round, so a
    /// bid made under the new charter can carry an older round and only `at` tells them apart.
    pub(super) fn invalidation(&self, round: u64, at: u64) -> Option<BidsClearReason> {
        [
            (round < self.latest_user).then_some((self.latest_user, BidsClearReason::UserMessage)),
            (round < self.phase_entered_at)
                .then_some((self.phase_entered_at, BidsClearReason::PhaseChanged)),
            (at < self.charter_sequence)
                .then_some((self.charter_sequence, BidsClearReason::CharterRevised)),
        ]
        .into_iter()
        .flatten()
        .max_by_key(|(sequence, _)| *sequence)
        .map(|(_, reason)| reason)
    }

    /// What ended this grant without a row saying so yet. Deliberately absent: the round and
    /// the bid generation. A user message without an interrupt leaves the token alone. The
    /// contract has no charter reason, and `PhaseChanged` is the closest one it offers.
    pub(super) fn grant_ended_by(&self, grant: &FloorGrant) -> Option<FloorRevokeReason> {
        match self.member(&grant.member_id).map(|member| member.status) {
            None | Some(MemberStatus::Removed {}) => return Some(FloorRevokeReason::MemberRemoved),
            Some(MemberStatus::Offline { .. }) => return Some(FloorRevokeReason::MemberOffline),
            Some(MemberStatus::Online {}) => {}
        }
        if self.phase_entered_at > grant.granted_at_sequence
            || self.charter_sequence > grant.granted_at_sequence
        {
            return Some(FloorRevokeReason::PhaseChanged);
        }
        (self.latest_interrupt > grant.granted_at_sequence)
            .then_some(FloorRevokeReason::UserInterrupted)
    }
}
