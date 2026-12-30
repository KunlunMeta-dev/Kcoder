//! Per-call group-chat submission tools.
//!
//! A host builds [`GroupCallTools`] for exactly one member call. The factory validates a
//! runtime-only binding (intended fork session, room/call/member identity, purpose,
//! phase snapshot, policy limits and the visible labels or decision identities of this
//! call) and returns the phase's tool additions together with a host-only
//! [`GroupSubmissionHandle`]. None of these tools enter a builtin registry.
//!
//! Every tool of one call shares a single in-memory slot:
//!
//! - At most one submission succeeds across all alternative tools of the call. The first
//!   success is final; `take` or `close_and_take` never reopens the slot.
//! - Invalid model input counts against the call: the first invalid attempt may be
//!   corrected at most [`GROUP_SUBMISSION_MAX_CORRECTIONS`] times, so the third invalid
//!   call exhausts the slot while a valid third call still succeeds. Only failures
//!   reported by `Tool::call` for the model's own input count (shape, size and semantic
//!   checks). A call from another session, a call after success, exhaustion or close,
//!   and an unavailable slot are refused without counting. Rejections that Engine makes
//!   before `Tool::call` (unknown tool, schema pre-check, permission or Hook denial) are
//!   outside this counter; the member call needs its own bounded turn and repair policy.
//! - A stored result is a [`GroupProposedSubmission`]: a raw, validated proposal bound to
//!   the call. It is not an `AcceptedSubmission`, not durable and not published; only the
//!   coordinator may turn it into a settlement. Ballots stay private [`Ballot`] rows; no
//!   sealed receipt is created here.
//!
//! Diagnostics never echo the model's values or unknown property names. Debug output of
//! results and handles names types and identities only.
//!
//! [`Ballot`]: kcoder_types::group_chat::Ballot
mod binding;
mod diagnostics;
mod document;
mod evidence;
mod input;
mod semantic;
mod shape;
mod slot;
mod tool;
pub mod workspace_read;
pub(crate) mod workspace_tools;
pub use diagnostics::GroupLspTool;
pub use document::{
    group_document_output_allowed, group_document_path_allowed, read_group_document_snapshot,
};
pub use evidence::{group_evidence_relative_path, verify_workspace_evidence};
pub use workspace_tools::scope::{WorkspaceIoScope, WorkspaceIoScopeClosed};

pub use binding::{
    GroupCallScope, GroupCallToolsRequest, GroupSubmissionBinding, GroupToolBindingError,
    GroupVisibleLabel,
};
pub use slot::{
    GroupProposedContent, GroupProposedSubmission, GroupSlotClosed, GroupSlotError,
    GroupSlotStatus, GroupSubmissionHandle, ProposedBallots, ProposedDecision,
    ProposedDecisionList, ProposedDecisionOption, ProposedPlan,
};
pub use tool::{GroupCallTools, GroupSubmissionToolName};

/// Corrections allowed after the first invalid attempt of one call.
pub const GROUP_SUBMISSION_MAX_CORRECTIONS: u8 = 2;
/// Upper bound for every list a submission tool accepts, such as risks or issues.
pub const GROUP_SUBMISSION_MAX_LIST_ITEMS: usize = 64;
/// Unicode scalar limit for short text fields that have no room policy limit, such as a
/// reason, title, summary, question, option, section or audit problem.
pub const GROUP_SUBMISSION_MAX_SHORT_TEXT_CHARS: usize = 8_000;
/// Unicode scalar limit for `SubmitPlan.markdown`. Room policy has no plan limit, and the
/// speech or proposal limits do not apply to a plan.
pub const GROUP_PLAN_MAX_MARKDOWN_CHARS: usize = 131_072;
