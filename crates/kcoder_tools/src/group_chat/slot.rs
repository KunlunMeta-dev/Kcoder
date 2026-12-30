//! The single in-memory submission slot of one member call and the host handle to it.
use super::GROUP_SUBMISSION_MAX_CORRECTIONS;
use super::binding::{CallRules, GroupSubmissionBinding};
use super::tool::GroupSubmissionToolName;
use kcoder_types::group_chat::{
    AcceptedArbitration, AcceptedConvergence, AcceptedFloorRequest, AcceptedMemberMessage,
    AcceptedPass, AcceptedProposal, AcceptedReview, Ballot, PlanAction, PlanAuditReport,
    PlanDecisionCoverage,
};
use std::sync::{Arc, Mutex, MutexGuard};

/// Invalid attempts that exhaust a slot: the first one plus every allowed correction.
const MAX_INVALID_ATTEMPTS: u8 = GROUP_SUBMISSION_MAX_CORRECTIONS + 1;

/// One decision option as the author wrote it. The coordinator assigns its identity.
#[derive(Clone, PartialEq, Eq)]
pub struct ProposedDecisionOption {
    pub label: String,
    pub detail: String,
}

/// One decision as the author wrote it. The coordinator assigns its identity and
/// option revision.
#[derive(Clone, PartialEq, Eq)]
pub struct ProposedDecision {
    pub question: String,
    pub options: Vec<ProposedDecisionOption>,
}

#[derive(Clone, PartialEq, Eq)]
pub struct ProposedDecisionList {
    pub decisions: Vec<ProposedDecision>,
    pub agreed: Vec<String>,
}

/// Private raw ballots, one per frozen decision in frozen order. They are for the
/// private ballot store; no receipt exists until State seals them.
#[derive(Clone, PartialEq, Eq)]
pub struct ProposedBallots {
    pub ballots: Vec<Ballot>,
}

/// A plan text and its coverage. The coordinator assigns its version and digest.
#[derive(Clone, PartialEq, Eq)]
pub struct ProposedPlan {
    pub markdown: String,
    pub decision_coverage: Vec<PlanDecisionCoverage>,
    pub conclusion: String,
    pub actions: Vec<PlanAction>,
}

/// Validated model content with every label resolved through the host binding.
#[derive(Clone, PartialEq, Eq)]
pub enum GroupProposedContent {
    FloorRequest(AcceptedFloorRequest),
    Pass(AcceptedPass),
    Message(AcceptedMemberMessage),
    Proposal(AcceptedProposal),
    Review(AcceptedReview),
    Decisions(ProposedDecisionList),
    Ballots(ProposedBallots),
    Plan(ProposedPlan),
    /// Plan version and digest come from the binding, never from the model.
    Audit(PlanAuditReport),
    /// Option revisions come from the binding, never from the model.
    Arbitration(AcceptedArbitration),
    Convergence(AcceptedConvergence),
}

impl GroupProposedContent {
    fn kind(&self) -> &'static str {
        match self {
            Self::FloorRequest(_) => "FloorRequest",
            Self::Pass(_) => "Pass",
            Self::Message(_) => "Message",
            Self::Proposal(_) => "Proposal",
            Self::Review(_) => "Review",
            Self::Decisions(_) => "Decisions",
            Self::Ballots(_) => "Ballots",
            Self::Plan(_) => "Plan",
            Self::Audit(_) => "Audit",
            Self::Arbitration(_) => "Arbitration",
            Self::Convergence(_) => "Convergence",
        }
    }
}

/// The first valid submission of a call. It is a proposal for the coordinator, not an
/// accepted, durable or public result. It has no serde form.
#[derive(Clone, PartialEq, Eq)]
pub struct GroupProposedSubmission {
    binding: Arc<GroupSubmissionBinding>,
    tool: GroupSubmissionToolName,
    tool_use_id: Option<String>,
    content: GroupProposedContent,
}

impl GroupProposedSubmission {
    pub fn binding(&self) -> &GroupSubmissionBinding {
        &self.binding
    }
    pub fn tool(&self) -> GroupSubmissionToolName {
        self.tool
    }
    /// The host tool-use identity of the call that stored this result, if any.
    pub fn tool_use_id(&self) -> Option<&str> {
        self.tool_use_id.as_deref()
    }
    pub fn content(&self) -> &GroupProposedContent {
        &self.content
    }
    pub fn into_content(self) -> GroupProposedContent {
        self.content
    }
}

macro_rules! redacted {
    ($($name:ident),+) => {
        $(impl std::fmt::Debug for $name {
            fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.debug_struct(stringify!($name)).finish_non_exhaustive()
            }
        })+
    };
}
redacted!(
    ProposedDecisionOption,
    ProposedDecision,
    ProposedDecisionList,
    ProposedBallots,
    ProposedPlan
);

impl std::fmt::Debug for GroupProposedContent {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("GroupProposedContent")
            .field("kind", &self.kind())
            .finish_non_exhaustive()
    }
}

impl std::fmt::Debug for GroupProposedSubmission {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("GroupProposedSubmission")
            .field("tool", &self.tool)
            .field("call_id", self.binding.call_id())
            .finish_non_exhaustive()
    }
}

enum SlotState {
    Open {
        invalid_attempts: u8,
    },
    /// `result` is `None` once the host took it; the slot stays submitted.
    Submitted {
        result: Option<GroupProposedSubmission>,
    },
    Exhausted,
    Closed {
        submitted: bool,
    },
}

/// What the host sees without changing the slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupSlotStatus {
    Open { invalid_attempts: u8 },
    Submitted { taken: bool },
    Exhausted,
    Closed { submitted: bool },
}

/// The result of closing a slot. After it, every tool of the call is refused.
#[derive(Debug, PartialEq, Eq)]
pub enum GroupSlotClosed {
    Submitted(GroupProposedSubmission),
    /// A submission succeeded, and its content was already taken.
    AlreadyTaken,
    NoSubmission {
        invalid_attempts: u8,
    },
    Exhausted,
    AlreadyClosed {
        submitted: bool,
    },
}

/// The slot lock was poisoned. The slot then refuses everything; nothing is recovered
/// from a state another thread may have left half written.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("group submission slot is unavailable")]
pub struct GroupSlotError;

pub(super) struct SlotShared {
    pub(super) binding: Arc<GroupSubmissionBinding>,
    pub(super) rules: CallRules,
    state: Mutex<SlotState>,
}

/// Why a tool call was refused without consuming or counting anything.
pub(super) enum Refusal {
    AlreadySubmitted,
    Exhausted,
    Closed,
    Unavailable,
}

/// What an invalid attempt did to the slot.
pub(super) enum InvalidOutcome {
    CorrectionsLeft(u8),
    NowExhausted,
}

impl SlotShared {
    pub(super) fn new(binding: GroupSubmissionBinding, rules: CallRules) -> Self {
        Self {
            binding: Arc::new(binding),
            rules,
            state: Mutex::new(SlotState::Open {
                invalid_attempts: 0,
            }),
        }
    }

    fn lock(&self) -> Result<MutexGuard<'_, SlotState>, GroupSlotError> {
        self.state.lock().map_err(|_| GroupSlotError)
    }

    pub(super) fn ensure_open(&self) -> Result<(), Refusal> {
        let state = self.lock().map_err(|_| Refusal::Unavailable)?;
        refusal(&state).map_or(Ok(()), Err)
    }

    pub(super) fn record_invalid(&self) -> Result<InvalidOutcome, Refusal> {
        let mut state = self.lock().map_err(|_| Refusal::Unavailable)?;
        if let Some(refused) = refusal(&state) {
            return Err(refused);
        }
        let SlotState::Open { invalid_attempts } = &mut *state else {
            return Err(Refusal::Unavailable);
        };
        *invalid_attempts += 1;
        if *invalid_attempts >= MAX_INVALID_ATTEMPTS {
            *state = SlotState::Exhausted;
            return Ok(InvalidOutcome::NowExhausted);
        }
        Ok(InvalidOutcome::CorrectionsLeft(
            MAX_INVALID_ATTEMPTS - *invalid_attempts,
        ))
    }

    pub(super) fn store(
        &self,
        tool: GroupSubmissionToolName,
        tool_use_id: Option<String>,
        content: GroupProposedContent,
    ) -> Result<(), Refusal> {
        let mut state = self.lock().map_err(|_| Refusal::Unavailable)?;
        if let Some(refused) = refusal(&state) {
            return Err(refused);
        }
        *state = SlotState::Submitted {
            result: Some(GroupProposedSubmission {
                binding: Arc::clone(&self.binding),
                tool,
                tool_use_id,
                content,
            }),
        };
        Ok(())
    }
}

fn refusal(state: &SlotState) -> Option<Refusal> {
    match state {
        SlotState::Open { .. } => None,
        SlotState::Submitted { .. } => Some(Refusal::AlreadySubmitted),
        SlotState::Exhausted => Some(Refusal::Exhausted),
        SlotState::Closed { .. } => Some(Refusal::Closed),
    }
}

/// Host-only access to one call's slot. Clones share the slot; none can reopen it.
#[derive(Clone)]
pub struct GroupSubmissionHandle {
    pub(super) shared: Arc<SlotShared>,
}

impl GroupSubmissionHandle {
    pub fn binding(&self) -> &GroupSubmissionBinding {
        &self.shared.binding
    }

    pub fn status(&self) -> Result<GroupSlotStatus, GroupSlotError> {
        Ok(match &*self.shared.lock()? {
            SlotState::Open { invalid_attempts } => GroupSlotStatus::Open {
                invalid_attempts: *invalid_attempts,
            },
            SlotState::Submitted { result } => GroupSlotStatus::Submitted {
                taken: result.is_none(),
            },
            SlotState::Exhausted => GroupSlotStatus::Exhausted,
            SlotState::Closed { submitted } => GroupSlotStatus::Closed {
                submitted: *submitted,
            },
        })
    }

    /// Takes a stored result without closing. The slot stays submitted, so no later
    /// tool call can store another result.
    pub fn take(&self) -> Result<Option<GroupProposedSubmission>, GroupSlotError> {
        Ok(match &mut *self.shared.lock()? {
            SlotState::Submitted { result } => result.take(),
            _ => None,
        })
    }

    /// Atomically refuses every later tool call and returns any result not yet taken.
    pub fn close_and_take(&self) -> Result<GroupSlotClosed, GroupSlotError> {
        let mut state = self.shared.lock()?;
        let closed = match &mut *state {
            SlotState::Open { invalid_attempts } => GroupSlotClosed::NoSubmission {
                invalid_attempts: *invalid_attempts,
            },
            SlotState::Submitted { result } => match result.take() {
                Some(result) => GroupSlotClosed::Submitted(result),
                None => GroupSlotClosed::AlreadyTaken,
            },
            SlotState::Exhausted => GroupSlotClosed::Exhausted,
            SlotState::Closed { submitted } => {
                return Ok(GroupSlotClosed::AlreadyClosed {
                    submitted: *submitted,
                });
            }
        };
        let submitted = matches!(
            closed,
            GroupSlotClosed::Submitted(_) | GroupSlotClosed::AlreadyTaken
        );
        *state = SlotState::Closed { submitted };
        Ok(closed)
    }
}

impl std::fmt::Debug for GroupSubmissionHandle {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("GroupSubmissionHandle")
            .field("call_id", self.shared.binding.call_id())
            .finish_non_exhaustive()
    }
}
