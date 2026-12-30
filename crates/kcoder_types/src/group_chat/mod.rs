//! Runtime-free group-chat data contract: durable events, room configuration and the
//! private ballot row. Nothing here reads a clock, a file or a Provider, and no
//! reference or digest is authorization. Structural checks are pure; whether an event
//! is legal at its position in a room is decided by State and Engine.
mod ballots;
mod budget;
mod calls;
mod decisions;
mod draft;
mod envelope;
#[cfg(feature = "json-schema")]
mod envelope_schema;
mod events;
mod evidence;
mod floor;
mod ids;
mod legacy_recorder;
mod plan;
mod process;
mod room;
mod shape;
mod strict_json;
mod submissions;
#[cfg(test)]
mod tests;

/// The closed schema this build reads and writes.
pub const GROUP_CHAT_SCHEMA_VERSION: u32 = 1;

pub use ballots::*;
pub use budget::*;
pub use calls::*;
pub use decisions::*;
pub use draft::*;
pub use envelope::*;
pub use events::*;
pub use evidence::*;
pub use floor::*;
pub use ids::*;
pub use legacy_recorder::*;
pub use plan::*;
pub use process::*;
pub use room::*;
pub use submissions::*;
