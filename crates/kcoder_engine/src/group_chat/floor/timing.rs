//! Injected time and the runtime timers. None of this is stored: `FloorState` keeps sequences
//! and durations, and a deadline never outlives the process that set it.
use kcoder_types::group_chat::{FloorState, GroupMemberId};
use std::collections::BTreeSet;

/// A client that stops reporting counts as not typing once more than this has passed.
pub const USER_TYPING_FRESH_MS: u64 = 5_000;

/// A reading of the injected monotonic clock. `epoch` names one run of that clock, so a reading
/// kept across a restart compares as unusable instead of as a long or negative wait.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FloorInstant {
    epoch: u64,
    millis: u64,
}

impl FloorInstant {
    pub const fn new(epoch: u64, millis: u64) -> Self {
        Self { epoch, millis }
    }

    pub const fn millis(self) -> u64 {
        self.millis
    }

    /// `None` across epochs or when time ran backwards.
    pub(super) fn elapsed_since(self, earlier: Self) -> Option<u64> {
        if self.epoch != earlier.epoch {
            return None;
        }
        self.millis.checked_sub(earlier.millis)
    }

    /// `None` when the result does not fit.
    pub(super) fn after(self, duration_ms: u64) -> Option<Self> {
        Some(Self {
            epoch: self.epoch,
            millis: self.millis.checked_add(duration_ms)?,
        })
    }
}

/// The timer a [`super::FloorDecision::TimingInvalid`] refuses to act on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FloorTimer {
    BidWindow,
    QuietCountdown,
    UserTyping,
}

/// The window of one round. The coordinator starts it on `OpenBidWindow` and records each
/// member it asks, so a member is asked at most once per window and a failed call becomes an
/// unanswered member instead of a new request. `requested` is a record, not a result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BidWindow {
    pub round_sequence: u64,
    pub bid_generation: u64,
    pub opened_at: FloorInstant,
    pub requested: BTreeSet<GroupMemberId>,
}

impl BidWindow {
    pub(super) fn matches(&self, floor: &FloorState) -> bool {
        self.round_sequence == floor.round_sequence && self.bid_generation == floor.bid_generation
    }
}

/// When a `QuietStarted` row's countdown began in this run of the clock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuietTimer {
    pub started_at_sequence: u64,
    pub started_at: FloorInstant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Typing {
    Idle,
    Fresh,
    Invalid,
}

/// "More than five seconds" is the plan's wording, so exactly five seconds is still fresh.
pub(super) fn typing_state(now: FloorInstant, last_typing: Option<FloorInstant>) -> Typing {
    let Some(last_typing) = last_typing else {
        return Typing::Idle;
    };
    match now.elapsed_since(last_typing) {
        None => Typing::Invalid,
        Some(elapsed) if elapsed <= USER_TYPING_FRESH_MS => Typing::Fresh,
        Some(_) => Typing::Idle,
    }
}
