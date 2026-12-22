//! Host-side binding of one member call. Nothing here is deserializable, model supplied
//! or an authorization claim: it fixes what the call's tools may accept.
use kcoder_types::group_chat::{
    DecisionDraft, DecisionId, GroupCallId, GroupCallPurpose, GroupMemberId, GroupPhase,
    GroupPhaseSnapshot, GroupRoomId, GroupRoomPolicy,
};
use std::collections::BTreeSet;

const MAX_LABEL_BYTES: usize = 256;
const MAX_LIST: usize = super::GROUP_SUBMISSION_MAX_LIST_ITEMS;
// Audit `known_decisions` is deliberately uncapped: an audit names only the decisions
// it has issues with, so the 64-issue bound never requires covering all of them.

/// A label shown to the model and the identity it stands for, such as the alias
/// "Member B" or "Proposal 2". Resolution is exact; the label is never a model name.
#[derive(Clone, PartialEq, Eq)]
pub struct GroupVisibleLabel<T> {
    pub label: String,
    pub id: T,
}

impl<T> GroupVisibleLabel<T> {
    pub fn new(label: impl Into<String>, id: T) -> Self {
        Self {
            label: label.into(),
            id,
        }
    }
}

/// Phase-specific facts of the call. The variant must match the call purpose.
#[derive(Clone)]
pub enum GroupCallScope {
    FloorBid,
    /// Aliases the speaker may mention. An empty list allows no mention.
    Speak {
        mentionable: Vec<GroupVisibleLabel<GroupMemberId>>,
    },
    Proposal,
    /// Every other proposal the member must review, and the member's own one if it
    /// exists so that a self-review can be named and refused.
    Review {
        eligible: Vec<GroupVisibleLabel<GroupCallId>>,
        own: Option<GroupVisibleLabel<GroupCallId>>,
    },
    ListDecisions {
        expected_author: GroupMemberId,
    },
    /// The frozen decisions of this ballot revision, with their option identities.
    Ballot {
        decisions: Vec<DecisionDraft>,
    },
    Draft {
        expected_author: GroupMemberId,
        resolved_decisions: Vec<DecisionId>,
    },
    /// The exact plan under audit. Its version is the call purpose's `plan_version`.
    Audit {
        plan_sha256: String,
        known_decisions: Vec<DecisionId>,
    },
    /// The decisions the revealed vote left open, at their current revisions.
    Arbitrate {
        expected_author: GroupMemberId,
        open_decisions: Vec<DecisionDraft>,
    },
    /// The host's check of whether the discussion should close.
    Converge {
        expected_author: GroupMemberId,
    },
}

/// Runtime-only input for [`super::GroupCallTools::new`]. `fork_session_id` is the
/// host session of the fork that will run the call; tools refuse any other session.
#[derive(Clone)]
pub struct GroupCallToolsRequest {
    pub fork_session_id: String,
    pub room_id: GroupRoomId,
    pub call_id: GroupCallId,
    pub member_id: GroupMemberId,
    pub purpose: GroupCallPurpose,
    pub snapshot: GroupPhaseSnapshot,
    pub policy: GroupRoomPolicy,
    pub scope: GroupCallScope,
}

/// Fixed constructor faults. Messages carry no labels or text from the request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum GroupToolBindingError {
    #[error("group call identity is invalid")]
    InvalidIdentity,
    #[error("group call purpose or phase snapshot is invalid")]
    InvalidPurpose,
    #[error("group room policy is invalid")]
    InvalidPolicy,
    #[error("this group call purpose has no submission tool in this build")]
    UnsupportedPurpose,
    #[error("group call purpose does not belong to the snapshot phase")]
    PhaseMismatch,
    #[error("group call scope does not match the call purpose")]
    ScopeMismatch,
    #[error("only the expected author may receive this submission tool")]
    NotExpectedAuthor,
    #[error("group call scope is invalid: {0}")]
    InvalidScope(&'static str),
    /// Host data is larger than one submission can completely answer. The caller must
    /// surface this before model dispatch; it is not a missed response or a reason to
    /// truncate the room's decisions.
    #[error("group call scope exceeds a per-call submission limit: {0}")]
    ScopeTooLarge(&'static str),
}

/// The identity a stored result is bound to. Created only by the factory.
#[derive(Clone, PartialEq, Eq)]
pub struct GroupSubmissionBinding {
    pub(super) fork_session_id: String,
    pub(super) room_id: GroupRoomId,
    pub(super) call_id: GroupCallId,
    pub(super) member_id: GroupMemberId,
    pub(super) purpose: GroupCallPurpose,
    pub(super) snapshot: GroupPhaseSnapshot,
}

impl GroupSubmissionBinding {
    pub fn fork_session_id(&self) -> &str {
        &self.fork_session_id
    }
    pub fn room_id(&self) -> &GroupRoomId {
        &self.room_id
    }
    pub fn call_id(&self) -> &GroupCallId {
        &self.call_id
    }
    pub fn member_id(&self) -> &GroupMemberId {
        &self.member_id
    }
    pub fn purpose(&self) -> &GroupCallPurpose {
        &self.purpose
    }
    pub fn snapshot(&self) -> &GroupPhaseSnapshot {
        &self.snapshot
    }
}

impl std::fmt::Debug for GroupSubmissionBinding {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("GroupSubmissionBinding")
            .field("call_id", &self.call_id)
            .field("member_id", &self.member_id)
            .finish_non_exhaustive()
    }
}

/// Validated per-call rules the tools check model input against.
pub(super) enum CallRules {
    FloorBid,
    Speak {
        max_chars: usize,
        mentionable: Vec<GroupVisibleLabel<GroupMemberId>>,
    },
    Proposal {
        max_chars: usize,
    },
    Review {
        eligible: Vec<GroupVisibleLabel<GroupCallId>>,
        own_label: Option<String>,
    },
    ListDecisions,
    Ballot {
        ballot_revision: u32,
        decisions: Vec<DecisionDraft>,
    },
    Draft {
        resolved: Vec<DecisionId>,
    },
    Audit {
        plan_version: u32,
        plan_sha256: String,
        known: Vec<DecisionId>,
    },
    Arbitrate {
        open: Vec<DecisionDraft>,
    },
    Converge,
}

type Bound = Result<(GroupSubmissionBinding, CallRules), GroupToolBindingError>;

pub(super) fn bind(request: GroupCallToolsRequest) -> Bound {
    use GroupToolBindingError as Fault;
    let GroupCallToolsRequest {
        fork_session_id,
        room_id,
        call_id,
        member_id,
        purpose,
        snapshot,
        policy,
        scope,
    } = request;
    if !label(&fork_session_id) || !room_id.is_valid() || !call_id.is_valid() {
        return Err(Fault::InvalidIdentity);
    }
    if !member_id.is_valid() {
        return Err(Fault::InvalidIdentity);
    }
    if purpose.validate_shape().is_err() || snapshot.validate_shape().is_err() {
        return Err(Fault::InvalidPurpose);
    }
    if policy.validate_shape().is_err() {
        return Err(Fault::InvalidPolicy);
    }
    let phase = match &purpose {
        GroupCallPurpose::Summary {}
        | GroupCallPurpose::RecorderAnswer { .. }
        | GroupCallPurpose::ConsultAnswer { .. }
        | GroupCallPurpose::MessageSummary { .. }
        | GroupCallPurpose::Minutes {} => {
            return Err(Fault::UnsupportedPurpose);
        }
        GroupCallPurpose::FloorBid { .. } | GroupCallPurpose::Speak { .. } => {
            GroupPhase::Discussing
        }
        GroupCallPurpose::Converge { .. } if snapshot.phase.permits_partial_check() => {
            snapshot.phase
        }
        GroupCallPurpose::Converge { .. } => GroupPhase::Discussing,
        GroupCallPurpose::Proposal {} => GroupPhase::Proposing,
        GroupCallPurpose::Review {} => GroupPhase::Reviewing,
        GroupCallPurpose::ListDecisions {} => GroupPhase::ListingDecisions,
        GroupCallPurpose::Ballot { .. } => GroupPhase::Voting,
        GroupCallPurpose::Draft { .. } => GroupPhase::Drafting,
        GroupCallPurpose::Audit { .. } => GroupPhase::Auditing,
        GroupCallPurpose::Arbitrate {} => GroupPhase::UserResolving,
    };
    if snapshot.phase != phase {
        return Err(Fault::PhaseMismatch);
    }
    let rules = rules_for(&purpose, &member_id, &policy, scope)?;
    let binding = GroupSubmissionBinding {
        fork_session_id,
        room_id,
        call_id,
        member_id,
        purpose,
        snapshot,
    };
    Ok((binding, rules))
}

fn rules_for(
    purpose: &GroupCallPurpose,
    member: &GroupMemberId,
    policy: &GroupRoomPolicy,
    scope: GroupCallScope,
) -> Result<CallRules, GroupToolBindingError> {
    use GroupCallPurpose as Purpose;
    use GroupCallScope as Scope;
    use GroupToolBindingError as Fault;
    let chars = |limit: u32| usize::try_from(limit).map_err(|_| Fault::InvalidPolicy);
    Ok(match (purpose, scope) {
        (Purpose::FloorBid { .. }, Scope::FloorBid) => CallRules::FloorBid,
        (Purpose::Speak { .. }, Scope::Speak { mentionable }) => {
            labels(&mentionable, "mention aliases are invalid or repeated")?;
            CallRules::Speak {
                max_chars: chars(policy.max_speech_chars)?,
                mentionable,
            }
        }
        (Purpose::Proposal {}, Scope::Proposal) => CallRules::Proposal {
            max_chars: chars(policy.max_proposal_chars)?,
        },
        (Purpose::Review {}, Scope::Review { eligible, own }) => {
            if eligible.is_empty() {
                return Err(Fault::InvalidScope("a review needs another proposal"));
            }
            labels(&eligible, "proposal labels are invalid or repeated")?;
            if let Some(own) = &own {
                if !label(&own.label) || !own.id.is_valid() {
                    return Err(Fault::InvalidScope("own proposal label is invalid"));
                }
                if eligible
                    .iter()
                    .any(|item| item.label == own.label || item.id == own.id)
                {
                    return Err(Fault::InvalidScope(
                        "eligible proposals include the member's own proposal",
                    ));
                }
            }
            CallRules::Review {
                eligible,
                own_label: own.map(|own| own.label),
            }
        }
        (Purpose::ListDecisions {}, Scope::ListDecisions { expected_author }) => {
            author(member, &expected_author)?;
            CallRules::ListDecisions
        }
        (Purpose::Ballot { ballot_revision }, Scope::Ballot { decisions }) => {
            if decisions.is_empty() {
                return Err(Fault::InvalidScope("a ballot needs a frozen decision"));
            }
            // `votes` and each `ranking` must be able to hold a complete ballot.
            if decisions.len() > MAX_LIST {
                return Err(Fault::ScopeTooLarge(
                    "a ballot supports at most 64 frozen decisions",
                ));
            }
            if decisions.iter().any(|draft| draft.options.len() > MAX_LIST) {
                return Err(Fault::ScopeTooLarge(
                    "a ballot decision supports at most 64 options",
                ));
            }
            if decisions
                .iter()
                .any(|draft| draft.validate_shape().is_err())
            {
                return Err(Fault::InvalidScope("a frozen decision is invalid"));
            }
            if !unique(decisions.iter().map(|draft| &draft.decision_id)) {
                return Err(Fault::InvalidScope("frozen decisions repeat a decision"));
            }
            CallRules::Ballot {
                ballot_revision: *ballot_revision,
                decisions,
            }
        }
        (
            Purpose::Draft { .. },
            Scope::Draft {
                expected_author,
                resolved_decisions,
            },
        ) => {
            author(member, &expected_author)?;
            // `decisionCoverage` must be able to cover every resolved decision.
            if resolved_decisions.len() > MAX_LIST {
                return Err(Fault::ScopeTooLarge(
                    "a plan supports at most 64 resolved decisions",
                ));
            }
            decision_set(&resolved_decisions)?;
            CallRules::Draft {
                resolved: resolved_decisions,
            }
        }
        (
            Purpose::Audit { plan_version },
            Scope::Audit {
                plan_sha256,
                known_decisions,
            },
        ) => {
            if !sha256_hex(&plan_sha256) {
                return Err(Fault::InvalidScope("plan digest is invalid"));
            }
            decision_set(&known_decisions)?;
            CallRules::Audit {
                plan_version: *plan_version,
                plan_sha256,
                known: known_decisions,
            }
        }
        (
            Purpose::Arbitrate {},
            Scope::Arbitrate {
                expected_author,
                open_decisions,
            },
        ) => {
            author(member, &expected_author)?;
            if open_decisions.is_empty() {
                return Err(Fault::InvalidScope("an arbitration needs an open decision"));
            }
            // `resolutions` must be able to settle every open decision.
            if open_decisions.len() > MAX_LIST {
                return Err(Fault::ScopeTooLarge(
                    "an arbitration supports at most 64 open decisions",
                ));
            }
            if open_decisions
                .iter()
                .any(|draft| draft.validate_shape().is_err())
                || !unique(open_decisions.iter().map(|draft| &draft.decision_id))
            {
                return Err(Fault::InvalidScope(
                    "an open decision is invalid or repeated",
                ));
            }
            CallRules::Arbitrate {
                open: open_decisions,
            }
        }
        (Purpose::Converge { .. }, Scope::Converge { expected_author }) => {
            author(member, &expected_author)?;
            CallRules::Converge
        }
        _ => return Err(Fault::ScopeMismatch),
    })
}

fn author(member: &GroupMemberId, expected: &GroupMemberId) -> Result<(), GroupToolBindingError> {
    if !expected.is_valid() {
        return Err(GroupToolBindingError::InvalidScope(
            "expected author is invalid",
        ));
    }
    if member != expected {
        return Err(GroupToolBindingError::NotExpectedAuthor);
    }
    Ok(())
}

fn decision_set(decisions: &[DecisionId]) -> Result<(), GroupToolBindingError> {
    if !decisions.iter().all(DecisionId::is_valid) || !unique(decisions) {
        return Err(GroupToolBindingError::InvalidScope(
            "decision identities are invalid or repeated",
        ));
    }
    Ok(())
}

trait ValidId: Ord {
    fn valid(&self) -> bool;
}
impl ValidId for GroupMemberId {
    fn valid(&self) -> bool {
        self.is_valid()
    }
}
impl ValidId for GroupCallId {
    fn valid(&self) -> bool {
        self.is_valid()
    }
}

fn labels<T: ValidId>(
    items: &[GroupVisibleLabel<T>],
    fault: &'static str,
) -> Result<(), GroupToolBindingError> {
    // `reviews` and `mentions` hold at most one entry per label.
    if items.len() > MAX_LIST {
        return Err(GroupToolBindingError::ScopeTooLarge(
            "a call supports at most 64 visible labels",
        ));
    }
    if !items
        .iter()
        .all(|item| label(&item.label) && item.id.valid())
        || !unique(items.iter().map(|item| &item.label))
        || !unique(items.iter().map(|item| &item.id))
    {
        return Err(GroupToolBindingError::InvalidScope(fault));
    }
    Ok(())
}

pub(super) fn label(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_LABEL_BYTES
        && value.trim() == value
        && !value.chars().any(char::is_control)
}

fn sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(super) fn unique<T: Ord>(items: impl IntoIterator<Item = T>) -> bool {
    let mut seen = BTreeSet::new();
    items.into_iter().all(|item| seen.insert(item))
}
