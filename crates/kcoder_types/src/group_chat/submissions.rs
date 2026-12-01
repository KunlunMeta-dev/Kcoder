//! Content the coordinator accepted from a member call, carried inside `CallSettled`.
//! Coordinator-assigned identifiers are already resolved here. Transcript proposals,
//! reviews and messages are derived from these values; they have no separate row.
use super::ballots::SealedBallotReceipt;
use super::decisions::DecisionDraft;
use super::evidence::{GROUP_MAX_EVIDENCE_PER_MESSAGE, UnverifiedEvidenceRef};
use super::floor::{BidTag, valid_importance};
use super::ids::{DecisionId, DecisionOptionId};
use super::ids::{GroupCallId, GroupMemberId};
use super::plan::{
    PlanAction, PlanAuditReport, PlanDecisionCoverage, validate_conclusion, validate_coverage,
};
use super::shape::{Shape, all_unique, filled, redacted_debug, require, sha256_hex};
use serde::{Deserialize, Serialize};

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptedFloorRequest {
    pub tag: BidTag,
    pub importance: u8,
    pub reason: String,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptedPass {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StanceChange {
    pub from: String,
    pub to: String,
    pub evidence: String,
}

/// `evidence` holds what the model named. What the coordinator confirmed is reported
/// beside the submission in `CallSettled.evidenceChecks`, in the same order.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptedMemberMessage {
    pub content: String,
    pub mentions: Vec<GroupMemberId>,
    pub question_for_user: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stance_change: Option<StanceChange>,
    pub evidence: Vec<UnverifiedEvidenceRef>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptedProposal {
    pub title: String,
    pub summary: String,
    pub markdown: String,
    pub assumptions: Vec<String>,
    pub risks: Vec<String>,
}

/// `proposal_call_id` is the resolved target of a model label such as "Proposal 2".
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProposalReview {
    pub proposal_call_id: GroupCallId,
    pub strengths: Vec<String>,
    pub problems: Vec<String>,
    pub questions: Vec<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptedReview {
    pub reviews: Vec<ProposalReview>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptedDecisionList {
    pub decisions: Vec<DecisionDraft>,
    pub agreed: Vec<String>,
}

/// Receipts only: the ballots themselves are in the private ballot store.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptedSealedBallots {
    pub receipts: Vec<SealedBallotReceipt>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptedPlan {
    pub version: u32,
    /// Digest of `markdown`, which audits are bound to.
    pub sha256: String,
    pub markdown: String,
    pub decision_coverage: Vec<PlanDecisionCoverage>,
    /// The host's final conclusion. Empty only in plans recorded before it existed.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub conclusion: String,
    /// Actionable steps, each with its verification. Empty only in older plans.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub actions: Vec<PlanAction>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptedSummary {
    pub covers_from_sequence: u64,
    pub covers_through_sequence: u64,
    pub markdown: String,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum AcceptedSubmission {
    FloorRequested(AcceptedFloorRequest),
    TurnPassed(AcceptedPass),
    MemberMessage(AcceptedMemberMessage),
    Proposal(AcceptedProposal),
    Review(AcceptedReview),
    DecisionsProposed(AcceptedDecisionList),
    BallotsSealed(AcceptedSealedBallots),
    PlanSubmitted(AcceptedPlan),
    PlanAudited(PlanAuditReport),
    SummaryCreated(AcceptedSummary),
    ConsultAnswered(AcceptedConsultAnswer),
    RecorderAnswered(super::legacy_recorder::AcceptedRecorderAnswer),
    MessageSummarized(AcceptedMessageSummary),
    MinutesUpdated(AcceptedMinutes),
    DecisionsArbitrated(AcceptedArbitration),
    ConvergenceJudged(AcceptedConvergence),
}

/// The host's judgment of whether the discussion has given enough to list and settle the
/// decisions. `close` ends the discussion; `reason` is shown to the user either way.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptedConvergence {
    pub close: bool,
    pub reason: String,
}

/// The author's choice for one decision the tally left open, at the revision it saw.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArbitratedDecision {
    pub decision_id: DecisionId,
    pub option_revision: u32,
    pub chosen: DecisionOptionId,
    pub rationale: String,
}

/// Every open decision of one arbitration call, settled at once.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptedArbitration {
    pub resolutions: Vec<ArbitratedDecision>,
}

/// One answerer's reply to a consultation. It is shown to the user only.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptedConsultAnswer {
    pub markdown: String,
}

/// The recorder's two or three sentences about the accepted item settled at
/// `source_sequence`: its conclusion, key reason and important reservation.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptedMessageSummary {
    pub source_sequence: u64,
    pub markdown: String,
}

/// The recorder's minutes of the meeting so far, for the user only.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptedMinutes {
    pub direction: String,
    pub consensus: Vec<String>,
    pub open_questions: Vec<String>,
    pub markdown: String,
    pub covers_through_sequence: u64,
}

redacted_debug!(
    AcceptedFloorRequest,
    AcceptedPass,
    StanceChange,
    AcceptedMemberMessage,
    AcceptedProposal,
    ProposalReview,
    AcceptedReview,
    AcceptedDecisionList,
    AcceptedPlan,
    AcceptedSummary,
    AcceptedConsultAnswer,
    AcceptedMessageSummary,
    AcceptedMinutes,
    ArbitratedDecision,
    AcceptedArbitration,
    AcceptedConvergence,
    AcceptedSubmission,
);

impl AcceptedSubmission {
    pub fn validate_shape(&self) -> Shape {
        match self {
            Self::FloorRequested(request) => {
                require(
                    valid_importance(request.importance),
                    "bid importance is out of range",
                )?;
                require(filled(&request.reason), "floor request needs a reason")
            }
            Self::TurnPassed(_) => Ok(()),
            Self::MemberMessage(message) => validate_message(message),
            Self::Proposal(proposal) => require(
                filled(&proposal.title) && filled(&proposal.markdown),
                "proposal is empty",
            ),
            Self::Review(review) => {
                require(!review.reviews.is_empty(), "review is empty")?;
                require(
                    review
                        .reviews
                        .iter()
                        .all(|item| item.proposal_call_id.is_valid()),
                    "review target is invalid",
                )?;
                require(
                    all_unique(review.reviews.iter().map(|item| &item.proposal_call_id)),
                    "review repeats a proposal",
                )
            }
            Self::DecisionsProposed(list) => {
                for draft in &list.decisions {
                    draft.validate_shape()?;
                }
                require(
                    all_unique(list.decisions.iter().map(|draft| &draft.decision_id)),
                    "decision is duplicated",
                )
            }
            Self::BallotsSealed(sealed) => {
                require(!sealed.receipts.is_empty(), "sealed ballots need a receipt")?;
                for receipt in &sealed.receipts {
                    receipt.validate_shape()?;
                }
                require(
                    all_unique(sealed.receipts.iter().map(|item| &item.decision_id)),
                    "a member can seal one ballot per decision",
                )
            }
            Self::PlanSubmitted(plan) => {
                require(plan.version > 0, "plan version must be positive")?;
                require(sha256_hex(&plan.sha256), "plan digest is invalid")?;
                require(filled(&plan.markdown), "plan text is empty")?;
                validate_conclusion(&plan.conclusion, &plan.actions)?;
                validate_coverage(&plan.decision_coverage)
            }
            Self::PlanAudited(report) => report.validate_shape(),
            Self::SummaryCreated(summary) => {
                require(
                    summary.covers_from_sequence > 0
                        && summary.covers_through_sequence >= summary.covers_from_sequence,
                    "summary range is invalid",
                )?;
                require(filled(&summary.markdown), "summary is empty")
            }
            Self::RecorderAnswered(answer) => answer.validate_shape(),
            Self::ConsultAnswered(answer) => {
                require(filled(&answer.markdown), "consultation answer is empty")
            }
            Self::MessageSummarized(summary) => {
                require(summary.source_sequence > 0, "summary source is invalid")?;
                require(filled(&summary.markdown), "message summary is empty")
            }
            Self::MinutesUpdated(minutes) => {
                require(
                    filled(&minutes.direction) && filled(&minutes.markdown),
                    "minutes are empty",
                )?;
                require(
                    minutes.covers_through_sequence > 0,
                    "minutes range is invalid",
                )?;
                require(
                    minutes.consensus.len() <= 64 && minutes.open_questions.len() <= 64,
                    "minutes list too many items",
                )
            }
            Self::DecisionsArbitrated(arbitration) => {
                require(
                    !arbitration.resolutions.is_empty(),
                    "an arbitration settles at least one decision",
                )?;
                require(
                    arbitration.resolutions.iter().all(|item| {
                        item.decision_id.is_valid()
                            && item.chosen.is_valid()
                            && item.option_revision > 0
                            && filled(&item.rationale)
                    }),
                    "arbitrated decision is invalid",
                )?;
                require(
                    all_unique(arbitration.resolutions.iter().map(|item| &item.decision_id)),
                    "arbitrated decision is duplicated",
                )
            }
            Self::ConvergenceJudged(convergence) => require(
                filled(&convergence.reason)
                    && convergence.reason.chars().count() <= GROUP_MAX_CONVERGENCE_REASON_CHARS,
                "convergence reason is empty or too long",
            ),
        }
    }
}

/// Longest reason of one convergence judgment, in characters.
pub const GROUP_MAX_CONVERGENCE_REASON_CHARS: usize = 8_000;

fn validate_message(message: &AcceptedMemberMessage) -> Shape {
    require(filled(&message.content), "member message is empty")?;
    require(
        message.mentions.iter().all(GroupMemberId::is_valid),
        "member mention is invalid",
    )?;
    require(
        message.evidence.len() <= GROUP_MAX_EVIDENCE_PER_MESSAGE,
        "member message has too many evidence references",
    )?;
    for reference in &message.evidence {
        reference.validate_shape()?;
    }
    let Some(change) = &message.stance_change else {
        return Ok(());
    };
    require(
        filled(&change.from) && filled(&change.to) && filled(&change.evidence),
        "stance change needs both positions and its basis",
    )
}
