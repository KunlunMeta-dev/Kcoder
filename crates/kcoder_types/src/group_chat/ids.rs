//! Distinct identifiers, so a room, member, call or token cannot be swapped by accident.
use super::shape::atom;
use serde::{Deserialize, Serialize};

macro_rules! group_identifier {
    ($($(#[$meta:meta])* $name:ident),+ $(,)?) => {
        $(
            $(#[$meta])*
            #[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
            #[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
            #[serde(transparent)]
            pub struct $name(String);

            impl $name {
                pub fn new(value: impl Into<String>) -> Self {
                    Self(value.into())
                }

                pub fn as_str(&self) -> &str {
                    &self.0
                }

                /// Bounded representation only; existence and ownership are host facts.
                pub fn is_valid(&self) -> bool {
                    atom(&self.0)
                }
            }
        )+
    };
}

group_identifier!(
    /// Equals the host thread identity of the room.
    GroupRoomId,
    GroupMemberId,
    /// Stable across one member call, from `CallStarted` to `CallSettled`.
    GroupCallId,
    DecisionId,
    DecisionOptionId,
    /// Identifies one floor grant. It is data, not a Native authorization proof.
    FloorToken,
    /// Opaque server-generated reference to a privately stored ballot.
    SealedBallotRef,
    /// Client idempotency key for one user message.
    ClientMessageId,
);
