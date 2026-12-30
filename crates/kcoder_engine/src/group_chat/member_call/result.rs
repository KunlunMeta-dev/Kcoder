use crate::group_chat::coordinator::{GroupBallotSubmission, GroupCommandError};
use kcoder_state::group_chat::{GroupAppendReceipt, GroupProjection};
use kcoder_tools::group_chat::GroupProposedContent;
use kcoder_types::{
    ProviderFailureCategory,
    group_chat::{
        AcceptedConsultAnswer, AcceptedDecisionList, AcceptedMessageSummary, AcceptedMinutes,
        AcceptedPlan, AcceptedSubmission, AcceptedSummary, CallSettled, CallStarted, DecisionDraft,
        DecisionId, DecisionOption, DecisionOptionId, GroupCallCancelReason, GroupCallOutcome,
        GroupCallPurpose, GroupCallUsage, GroupEvidenceCheck, GroupResponseEffect,
        PrivateBallotRecord, SealedBallotRef,
    },
};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use uuid::Uuid;

pub(super) enum MemberEnd {
    Completed,
    NoSubmission,
    Timeout,
    RateLimited,
    ProviderError(ProviderFailureCategory),
    Cancelled,
    AdmissionRevoked,
    Public(Box<PublicSubmission>),
    Ballots(Vec<PrivateBallotRecord>),
}

pub(super) struct PublicSubmission {
    submission: AcceptedSubmission,
    evidence_checks: Vec<GroupEvidenceCheck>,
}

impl MemberEnd {
    pub(super) fn provider_failure(category: ProviderFailureCategory) -> Self {
        match category {
            ProviderFailureCategory::RateLimit => Self::RateLimited,
            ProviderFailureCategory::TimeoutError => Self::Timeout,
            other => Self::ProviderError(other),
        }
    }

    pub(super) fn answer(markdown: String) -> Self {
        Self::text(AcceptedSubmission::ConsultAnswered(AcceptedConsultAnswer {
            markdown,
        }))
    }

    pub(super) fn message_summary(source_sequence: u64, markdown: String) -> Self {
        Self::text(AcceptedSubmission::MessageSummarized(
            AcceptedMessageSummary {
                source_sequence,
                markdown,
            },
        ))
    }

    pub(super) fn minutes(minutes: AcceptedMinutes) -> Self {
        Self::text(AcceptedSubmission::MinutesUpdated(minutes))
    }

    fn text(submission: AcceptedSubmission) -> Self {
        Self::Public(Box::new(PublicSubmission {
            submission,
            evidence_checks: Vec::new(),
        }))
    }

    pub(super) fn summary(from: u64, through: u64, markdown: String) -> Self {
        Self::Public(Box::new(PublicSubmission {
            submission: AcceptedSubmission::SummaryCreated(AcceptedSummary {
                covers_from_sequence: from,
                covers_through_sequence: through,
                markdown,
            }),
            evidence_checks: Vec::new(),
        }))
    }

    pub(super) fn submitted(
        start: &CallStarted,
        content: GroupProposedContent,
        evidence_checks: Vec<GroupEvidenceCheck>,
    ) -> Self {
        use GroupProposedContent as Proposed;
        let accepted = match content {
            Proposed::FloorRequest(value) => AcceptedSubmission::FloorRequested(value),
            Proposed::Pass(value) => AcceptedSubmission::TurnPassed(value),
            Proposed::Message(value) => AcceptedSubmission::MemberMessage(value),
            Proposed::Proposal(value) => AcceptedSubmission::Proposal(value),
            Proposed::Review(value) => AcceptedSubmission::Review(value),
            Proposed::Decisions(value) => {
                AcceptedSubmission::DecisionsProposed(AcceptedDecisionList {
                    decisions: value
                        .decisions
                        .into_iter()
                        .map(|decision| DecisionDraft {
                            decision_id: DecisionId::new(Uuid::new_v4().to_string()),
                            option_revision: 1,
                            question: decision.question,
                            options: decision
                                .options
                                .into_iter()
                                .map(|option| DecisionOption {
                                    option_id: DecisionOptionId::new(Uuid::new_v4().to_string()),
                                    label: option.label,
                                    detail: option.detail,
                                })
                                .collect(),
                        })
                        .collect(),
                    agreed: value.agreed,
                })
            }
            Proposed::Ballots(value) => {
                return Self::Ballots(
                    value
                        .ballots
                        .into_iter()
                        .map(|ballot| {
                            PrivateBallotRecord::new(
                                SealedBallotRef::new(Uuid::new_v4().to_string()),
                                start.call_id.clone(),
                                ballot,
                            )
                        })
                        .collect(),
                );
            }
            Proposed::Plan(value) => {
                let GroupCallPurpose::Draft { plan_version } = start.purpose else {
                    return Self::ProviderError(ProviderFailureCategory::ModelProtocolError);
                };
                AcceptedSubmission::PlanSubmitted(AcceptedPlan {
                    version: plan_version,
                    sha256: format!("{:x}", Sha256::digest(value.markdown.as_bytes())),
                    markdown: value.markdown,
                    decision_coverage: value.decision_coverage,
                    conclusion: value.conclusion,
                    actions: value.actions,
                })
            }
            Proposed::Audit(value) => AcceptedSubmission::PlanAudited(value),
            Proposed::Arbitration(value) => AcceptedSubmission::DecisionsArbitrated(value),
            Proposed::Convergence(value) => AcceptedSubmission::ConvergenceJudged(value),
        };
        Self::Public(Box::new(PublicSubmission {
            submission: accepted,
            evidence_checks,
        }))
    }
}

/// A terminal owned result. Its content has no public representation prior to settlement.
pub struct GroupMemberResult {
    native: Option<Arc<crate::group_chat::native::NativeGroupCall>>,
    owner: Arc<()>,
    receipt: GroupAppendReceipt,
    start: CallStarted,
    end: MemberEnd,
    usage: GroupCallUsage,
    duration_ms: u64,
}

pub(in crate::group_chat) enum MemberCompletion<'a> {
    Public(Box<CallSettled>),
    Ballots(GroupBallotSubmission<'a>),
}

impl GroupMemberResult {
    pub(super) fn new(
        owner: Arc<()>,
        receipt: GroupAppendReceipt,
        start: CallStarted,
        end: MemberEnd,
        usage: GroupCallUsage,
        duration_ms: u64,
    ) -> Self {
        Self {
            native: None,
            owner,
            receipt,
            start,
            end,
            usage,
            duration_ms,
        }
    }

    pub(in crate::group_chat) fn expert_unavailable(&self) -> bool {
        self.native
            .as_ref()
            .is_some_and(|call| call.expert_unavailable())
    }

    pub(super) fn with_native_call(
        mut self,
        call: Option<Arc<crate::group_chat::native::NativeGroupCall>>,
    ) -> Self {
        self.native = call;
        self
    }

    pub(in crate::group_chat) fn observe_native_terminal(&self) {
        if let Some(call) = &self.native
            && call.observe_terminal().is_err()
        {
            tracing::warn!(
                "Native group terminal accounting is unconfirmed; original reservations retained"
            );
        }
    }

    pub fn start(&self) -> &CallStarted {
        &self.start
    }

    pub fn outcome(&self) -> GroupCallOutcome {
        match self.end {
            MemberEnd::Public(_) | MemberEnd::Ballots(_) => GroupCallOutcome::Submitted,
            MemberEnd::Completed | MemberEnd::NoSubmission => GroupCallOutcome::NoSubmission,
            MemberEnd::Timeout => GroupCallOutcome::Timeout,
            MemberEnd::RateLimited => GroupCallOutcome::RateLimited,
            MemberEnd::ProviderError(_) => GroupCallOutcome::ProviderError,
            MemberEnd::Cancelled | MemberEnd::AdmissionRevoked => GroupCallOutcome::Cancelled,
        }
    }

    pub(in crate::group_chat) fn provider_failure(&self) -> Option<ProviderFailureCategory> {
        match self.end {
            MemberEnd::ProviderError(category) => Some(category),
            _ => None,
        }
    }

    pub(in crate::group_chat) fn belongs_to(
        &self,
        owner: &Arc<()>,
        projection: &GroupProjection,
    ) -> bool {
        Arc::ptr_eq(owner, &self.owner)
            && projection.call(&self.start.call_id).is_some_and(|call| {
                call.started_sequence == self.receipt.identity.sequence()
                    && *call.start == self.start
                    && !call.is_settled()
            })
    }

    pub(in crate::group_chat) fn completion(
        &self,
        reason: Option<GroupCallCancelReason>,
        retry: bool,
    ) -> Result<MemberCompletion<'_>, GroupCommandError> {
        let reason = reason.or_else(|| {
            matches!(self.end, MemberEnd::AdmissionRevoked)
                .then_some(GroupCallCancelReason::StepAbandoned)
        });
        if reason.is_none() {
            if let MemberEnd::Ballots(records) = &self.end {
                return Ok(MemberCompletion::Ballots(GroupBallotSubmission {
                    call_id: &self.start.call_id,
                    records,
                    usage: self.usage,
                    duration_ms: Some(self.duration_ms),
                }));
            }
            if matches!(self.end, MemberEnd::Cancelled) {
                return Err(GroupCommandError::InvalidState(
                    "an owned cancellation needs a reason",
                ));
            }
        }
        let outcome = reason.map_or_else(|| self.outcome(), |_| GroupCallOutcome::Cancelled);
        let provider_failure = match self.end {
            MemberEnd::ProviderError(category) if reason.is_none() => Some(category),
            _ => None,
        };
        let effect = match (outcome, provider_failure) {
            _ if self.start.purpose.is_side_work() => GroupResponseEffect::NotCounted,
            (GroupCallOutcome::Submitted, _) => GroupResponseEffect::Responded,
            (GroupCallOutcome::Cancelled | GroupCallOutcome::RateLimited, _)
            | (
                _,
                Some(
                    ProviderFailureCategory::AuthenticationError
                    | ProviderFailureCategory::Forbidden,
                ),
            ) => GroupResponseEffect::NotCounted,
            (GroupCallOutcome::NoSubmission | GroupCallOutcome::ProviderError, _) if retry => {
                GroupResponseEffect::NotCounted
            }
            _ => GroupResponseEffect::Missed,
        };
        let (submission, evidence_checks) = match &self.end {
            MemberEnd::Public(value) if reason.is_none() => (
                Some(value.submission.clone()),
                value.evidence_checks.clone(),
            ),
            _ => (None, Vec::new()),
        };
        Ok(MemberCompletion::Public(Box::new(CallSettled {
            call_id: self.start.call_id.clone(),
            member_id: self.start.member_id.clone(),
            purpose: self.start.purpose.clone(),
            outcome,
            submission,
            evidence_checks,
            cancel_reason: reason,
            provider_failure,
            response_effect: Some(effect),
            usage: self.usage,
            duration_ms: Some(self.duration_ms),
        })))
    }
}
