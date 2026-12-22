//! Floor bids, grants and quiet facts. Stored values are sequences and durations; a
//! running timer's monotonic deadline stays in the coordinator's memory.
use super::ids::{FloorToken, GroupMemberId};
use super::shape::{Shape, all_unique, require};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

pub const FLOOR_BID_MIN_IMPORTANCE: u8 = 1;
pub const FLOOR_BID_MAX_IMPORTANCE: u8 = 5;

pub(super) fn valid_importance(importance: u8) -> bool {
    (FLOOR_BID_MIN_IMPORTANCE..=FLOOR_BID_MAX_IMPORTANCE).contains(&importance)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum BidTag {
    Add,
    Challenge,
    Object,
}

/// A queued bid. A user message advances the room's `bid_generation`, which invalidates
/// every bid and in-flight bid call of an older generation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FloorBid {
    pub member_id: GroupMemberId,
    /// Server order: the sequence of the event that accepted this bid.
    pub bid_sequence: u64,
    pub round_sequence: u64,
    pub bid_generation: u64,
    pub tag: BidTag,
    /// Display only; it never affects selection.
    pub importance: u8,
}

impl FloorBid {
    pub fn validate_shape(&self) -> Shape {
        require(self.member_id.is_valid(), "bid member is invalid")?;
        require(
            self.bid_sequence > 0 && self.round_sequence > 0,
            "bid sequences must be positive",
        )?;
        require(self.bid_generation > 0, "bid generation must be positive")?;
        require(
            valid_importance(self.importance),
            "bid importance is out of range",
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FloorGrant {
    pub token: FloorToken,
    pub member_id: GroupMemberId,
    pub granted_at_sequence: u64,
    pub forced_by_user: bool,
}

impl FloorGrant {
    pub fn validate_shape(&self) -> Shape {
        require(
            self.token.is_valid() && self.member_id.is_valid(),
            "floor grant identity is invalid",
        )?;
        require(
            self.granted_at_sequence > 0,
            "floor grant sequence must be positive",
        )
    }
}

/// A countdown that started; recovery restarts or cancels it, never resumes a deadline.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuietCountdown {
    pub started_at_sequence: u64,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FloorState {
    /// The message this round reacts to.
    pub round_sequence: u64,
    pub bid_generation: u64,
    pub queued: Vec<FloorBid>,
    pub passed: BTreeSet<GroupMemberId>,
    pub awaiting: BTreeSet<GroupMemberId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub holder: Option<FloorGrant>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quiet: Option<QuietCountdown>,
}

impl FloorState {
    pub fn validate_shape(&self) -> Shape {
        require(self.bid_generation > 0, "bid generation must be positive")?;
        for bid in &self.queued {
            bid.validate_shape()?;
        }
        require(
            all_unique(self.queued.iter().map(|bid| &bid.member_id)),
            "a member can hold one queued bid",
        )?;
        self.holder
            .as_ref()
            .map_or(Ok(()), FloorGrant::validate_shape)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum FloorRevokeReason {
    UserInterrupted,
    Timeout,
    MemberRemoved,
    MemberOffline,
    RoomPaused,
    PhaseChanged,
    HostRestarted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum BidsClearReason {
    UserMessage,
    CharterRevised,
    PhaseChanged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum QuietCancelReason {
    UserMessage,
    UserTyping,
    UserAction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FloorRevoked {
    pub token: FloorToken,
    pub member_id: GroupMemberId,
    pub reason: FloorRevokeReason,
}

impl FloorRevoked {
    pub fn validate_shape(&self) -> Shape {
        require(
            self.token.is_valid() && self.member_id.is_valid(),
            "floor revocation identity is invalid",
        )
    }
}

/// `bid_generation` is the new generation; every older bid is void.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BidsCleared {
    pub bid_generation: u64,
    pub reason: BidsClearReason,
}

impl BidsCleared {
    pub fn validate_shape(&self) -> Shape {
        require(self.bid_generation > 0, "bid generation must be positive")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuietStarted {
    pub round_sequence: u64,
    pub duration_ms: u64,
}

impl QuietStarted {
    pub fn validate_shape(&self) -> Shape {
        require(self.round_sequence > 0, "quiet round must be positive")?;
        require(self.duration_ms > 0, "quiet duration must be positive")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuietCancelled {
    pub round_sequence: u64,
    pub reason: QuietCancelReason,
}

impl QuietCancelled {
    pub fn validate_shape(&self) -> Shape {
        require(self.round_sequence > 0, "quiet round must be positive")
    }
}
