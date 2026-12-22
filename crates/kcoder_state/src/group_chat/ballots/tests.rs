//! Boundaries that need failure injection or real process death. The public contract is in
//! `tests/group_chat_ballots.rs`. Failures injected here are reported to the code in user
//! space, and a child's death keeps the page cache: neither is evidence about physical I/O
//! errors or power loss.
use super::super::*;
use super::fault::{self, BallotFaultPoint, FaultAction};
use kcoder_types::StudioWorkMode;
use kcoder_types::group_chat::*;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::path::PathBuf;

use GroupBallotUnresolvedReason as Unresolved;
use GroupBallotWriteOutcome as Outcome;
use GroupCallPurpose as Purpose;
use GroupEvent as Event;

// The projection's copy is private to its own test module, and this batch does not touch it.
#[allow(clippy::duplicate_mod)]
#[path = "../projection/tests/fixtures.rs"]
mod fixtures;
#[path = "tests/support.rs"]
mod support;

use fixtures::*;
use support::*;

// Real process death is observed through Unix signals.
#[cfg(unix)]
mod crash;
mod failures;
mod identity;
