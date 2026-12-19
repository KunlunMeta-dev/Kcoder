//! The phase policy against real State rows: every room here is folded by `GroupProjection` from
//! validated envelopes, with no parallel model of the fold and no call of a Provider. The tables
//! on their own are in `src/group_chat/machine/tests.rs`.

use kcoder_engine::group_chat::machine::*;
use kcoder_state::group_chat::*;
use kcoder_types::group_chat::*;
use kcoder_types::{ProviderFailureCategory, StudioWorkMode};

use GroupCallPurpose as Purpose;
use GroupEvent as Event;
use GroupProgressionDecision as Decision;
use GroupProgressionTrigger as Trigger;
use PhaseChangeReason as Reason;

#[path = "../../kcoder_state/src/group_chat/projection/tests/fixtures.rs"]
mod fixtures;
#[path = "group_chat_machine/support.rs"]
mod support;

use fixtures::*;
use support::*;

#[path = "group_chat_machine/audit.rs"]
mod audit;
#[path = "group_chat_machine/authors.rs"]
mod authors;
#[path = "group_chat_machine/decisions.rs"]
mod decisions;
#[path = "group_chat_machine/graph.rs"]
mod graph;
#[path = "group_chat_machine/parallel.rs"]
mod parallel;
#[path = "group_chat_machine/voting.rs"]
mod voting;
#[path = "group_chat_machine/voting_fence.rs"]
mod voting_fence;
