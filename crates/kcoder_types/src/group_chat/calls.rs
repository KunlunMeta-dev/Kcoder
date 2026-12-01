//! Member call lifecycle. `CallStarted` names a call before it runs, and `CallSettled`
//! is the single durable record of its end: acceptance and settlement are one write.
use super::budget::GroupCallUsage;
use super::evidence::{GroupEvidenceCheck, GroupEvidenceCheckWire};
use super::ids::{FloorToken, GroupCallId, GroupMemberId};
use super::room::{GroupModelSelection, GroupPhaseSnapshot};
use super::shape::{Shape, redacted_debug, require};
use super::submissions::AcceptedSubmission;
use crate::ProviderFailureCategory;
use serde::{Deserialize, Serialize};

/// What the call was for, with the identity its result is checked against. Variants
/// without data are empty structs so that decoding still rejects extra fields. Fields
/// are renamed one by one because schemars 0.8 ignores `rename_all_fields`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum GroupCallPurpose {
    FloorBid {
        #[serde(rename = "roundSequence")]
        round_sequence: u64,
        #[serde(rename = "bidGeneration")]
        bid_generation: u64,
    },
    Proposal {},
    Review {},
    Speak {
        #[serde(rename = "floorToken")]
        floor_token: FloorToken,
    },
    ListDecisions {},
    Ballot {
        #[serde(rename = "ballotRevision")]
        ballot_revision: u32,
    },
    Draft {
        #[serde(rename = "planVersion")]
        plan_version: u32,
    },
    Audit {
        #[serde(rename = "planVersion")]
        plan_version: u32,
    },
    Summary {},
    /// The call's member answers the user's consultation at this sequence. No meeting call
    /// ever reads the question or the answer, so consulting cannot steer the discussion.
    ConsultAnswer {
        #[serde(rename = "questionSequence")]
        question_sequence: u64,
    },
    /// A persisted side answer from the earlier recorder RPC.
    RecorderAnswer {
        #[serde(rename = "questionSequence")]
        question_sequence: u64,
    },
    /// The recorder condenses the accepted item settled at this sequence for the user.
    MessageSummary {
        #[serde(rename = "sourceSequence")]
        source_sequence: u64,
    },
    /// The recorder updates the meeting minutes for the user.
    Minutes {},
    /// The author settles the decisions a revealed vote left open, while model auto
    /// arbitration is on. One attempt per phase generation.
    Arbitrate {},
    /// The host judges whether a discussion with no message limit should close, while
    /// model auto arbitration is on. `afterMessages` counts this discussion's member
    /// messages when the check started; a failed check waits for the next interval.
    Converge {
        #[serde(rename = "afterMessages")]
        after_messages: u32,
    },
}

impl GroupCallPurpose {
    /// A read-only question has its own worker slot beside the member's meeting work.
    pub const fn is_consultation(&self) -> bool {
        matches!(self, Self::ConsultAnswer { .. })
    }

    pub const fn supports_live_direction(&self) -> bool {
        matches!(
            self,
            Self::Proposal {}
                | Self::Review {}
                | Self::Speak { .. }
                | Self::ListDecisions {}
                | Self::Draft { .. }
                | Self::Audit { .. }
                | Self::Arbitrate {}
                | Self::Converge { .. }
        )
    }

    /// Ballots, floor bids and internal housekeeping have their own visibility rules.
    pub const fn has_visible_process(&self) -> bool {
        (self.supports_live_direction() && !matches!(self, Self::Converge { .. }))
            || self.is_consultation()
    }

    /// A call outside the phase pipeline: no phase waits for it, and a phase change does not
    /// supersede it.
    pub const fn is_side_work(&self) -> bool {
        matches!(self, Self::Summary {}) || self.is_record_work()
    }

    /// Work for the user beside the meeting: consultation answers, item summaries and
    /// minutes. No phase counts, drains or supersedes it, and no meeting call reads it.
    pub const fn is_record_work(&self) -> bool {
        matches!(
            self,
            Self::ConsultAnswer { .. }
                | Self::RecorderAnswer { .. }
                | Self::MessageSummary { .. }
                | Self::Minutes {}
        )
    }

    pub const fn is_author_work(&self) -> bool {
        matches!(
            self,
            Self::ListDecisions {}
                | Self::Draft { .. }
                | Self::Arbitrate {}
                | Self::Converge { .. }
        )
    }

    pub fn validate_shape(&self) -> Shape {
        match self {
            Self::FloorBid {
                round_sequence,
                bid_generation,
            } => require(
                *round_sequence > 0 && *bid_generation > 0,
                "floor bid call needs a round and generation",
            ),
            Self::Speak { floor_token } => {
                require(floor_token.is_valid(), "speak call needs a floor token")
            }
            Self::Ballot { ballot_revision } => {
                require(*ballot_revision > 0, "ballot revision must be positive")
            }
            Self::Draft { plan_version } | Self::Audit { plan_version } => {
                require(*plan_version > 0, "plan version must be positive")
            }
            Self::ConsultAnswer { question_sequence }
            | Self::RecorderAnswer { question_sequence } => require(
                *question_sequence > 0,
                "consultation answer needs a question sequence",
            ),
            Self::MessageSummary { source_sequence } => require(
                *source_sequence > 0,
                "message summary needs a source sequence",
            ),
            Self::Proposal {}
            | Self::Review {}
            | Self::ListDecisions {}
            | Self::Summary {}
            | Self::Minutes {}
            | Self::Arbitrate {}
            | Self::Converge { .. } => Ok(()),
        }
    }

    /// Whether a submission is the kind this call may produce, and is for the same
    /// ballot revision or plan version.
    fn accepts(&self, submission: &AcceptedSubmission) -> bool {
        use AcceptedSubmission as Accepted;
        match (self, submission) {
            (Self::FloorBid { .. }, Accepted::FloorRequested(_) | Accepted::TurnPassed(_))
            | (Self::Speak { .. }, Accepted::MemberMessage(_) | Accepted::TurnPassed(_))
            | (Self::Proposal {}, Accepted::Proposal(_))
            | (Self::Review {}, Accepted::Review(_))
            | (Self::ListDecisions {}, Accepted::DecisionsProposed(_))
            | (Self::Summary {}, Accepted::SummaryCreated(_))
            | (Self::ConsultAnswer { .. }, Accepted::ConsultAnswered(_))
            | (Self::RecorderAnswer { .. }, Accepted::RecorderAnswered(_))
            | (Self::Minutes {}, Accepted::MinutesUpdated(_))
            | (Self::Arbitrate {}, Accepted::DecisionsArbitrated(_))
            | (Self::Converge { .. }, Accepted::ConvergenceJudged(_)) => true,
            (Self::Ballot { ballot_revision }, Accepted::BallotsSealed(sealed)) => sealed
                .receipts
                .iter()
                .all(|receipt| receipt.ballot_revision == *ballot_revision),
            (Self::MessageSummary { source_sequence }, Accepted::MessageSummarized(summary)) => {
                summary.source_sequence == *source_sequence
            }
            (Self::Draft { plan_version }, Accepted::PlanSubmitted(plan)) => {
                plan.version == *plan_version
            }
            (Self::Audit { plan_version }, Accepted::PlanAudited(report)) => {
                report.plan_version == *plan_version
            }
            _ => false,
        }
    }
}

/// Six distinct results; none of them may be merged into a generic failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum GroupCallOutcome {
    Submitted,
    NoSubmission,
    Timeout,
    RateLimited,
    ProviderError,
    Cancelled,
}

/// What a settlement does to the member's consecutive-miss count. The coordinator decides
/// this when it writes the row, because whether a failure counts depends on whether it will
/// retry, which later rows cannot be guessed from. It is not model output and grants nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum GroupResponseEffect {
    /// The member answered: the count starts again from zero.
    Responded,
    /// One more consecutive miss.
    Missed,
    /// The count stays as it was, such as while a retry is still to come.
    NotCounted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum GroupCallCancelReason {
    UserInterrupted,
    RoomPaused,
    StepAdvanced,
    StepAbandoned,
    MemberRemoved,
    AuthorChanged,
    RoomClosed,
    /// Written during recovery for a call that had no settlement.
    HostRestarted,
}

/// Recorded before the model request. A later retry uses a new `call_id`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CallStarted {
    pub call_id: GroupCallId,
    pub member_id: GroupMemberId,
    pub purpose: GroupCallPurpose,
    pub snapshot: GroupPhaseSnapshot,
    pub model_selection: GroupModelSelection,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_of: Option<GroupCallId>,
}

impl CallStarted {
    pub fn validate_shape(&self) -> Shape {
        require(
            self.call_id.is_valid() && self.member_id.is_valid(),
            "call identity is invalid",
        )?;
        self.purpose.validate_shape()?;
        self.snapshot.validate_shape()?;
        self.model_selection.validate_shape()?;
        require(
            self.retry_of
                .as_ref()
                .is_none_or(|previous| previous.is_valid() && previous != &self.call_id),
            "retry must name an earlier call",
        )
    }
}

/// The durable end of a call, and the only record that accepts its content.
///
/// `submission` is present exactly when `outcome` is `Submitted`. Only a complete
/// envelope decodes this type: it can hold verified evidence, so it has no public
/// `Deserialize`, and model output must never be parsed as an event.
///
/// ```
/// use kcoder_types::group_chat::GroupEventEnvelope;
/// assert!(serde_json::from_str::<GroupEventEnvelope>("{}").is_err());
/// ```
///
/// ```compile_fail
/// use kcoder_types::group_chat::CallSettled;
/// let _ = serde_json::from_str::<CallSettled>("{}");
/// ```
///
/// ```compile_fail
/// use kcoder_types::group_chat::GroupEvidenceCheck;
/// let _ = serde_json::from_str::<GroupEvidenceCheck>("{}");
/// ```
#[derive(Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CallSettled {
    pub call_id: GroupCallId,
    pub member_id: GroupMemberId,
    pub purpose: GroupCallPurpose,
    pub outcome: GroupCallOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submission: Option<AcceptedSubmission>,
    /// One result per message evidence reference, in order. Written by the coordinator.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub evidence_checks: Vec<GroupEvidenceCheck>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancel_reason: Option<GroupCallCancelReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_failure: Option<ProviderFailureCategory>,
    /// In this row so that the count and the settlement cannot split across a crash. `None`
    /// is a row written before accounting existed. It means not recorded, never "not counted".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_effect: Option<GroupResponseEffect>,
    pub usage: GroupCallUsage,
    /// Absent when recovery settles a call whose duration was never observed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

redacted_debug!(CallSettled);

impl CallSettled {
    /// Whether a failure with a retry still to come counts is the coordinator's to say, so
    /// those outcomes allow both answers. A rejected credential leads to an explicit offline
    /// row instead of a miss.
    fn allows_response_effect(&self, effect: GroupResponseEffect) -> bool {
        use GroupResponseEffect as Effect;
        if self.purpose.is_side_work() && effect == Effect::NotCounted {
            return true;
        }
        match self.outcome {
            GroupCallOutcome::Submitted => effect == Effect::Responded,
            GroupCallOutcome::Timeout => effect == Effect::Missed,
            GroupCallOutcome::Cancelled | GroupCallOutcome::RateLimited => {
                effect == Effect::NotCounted
            }
            GroupCallOutcome::ProviderError
                if matches!(
                    self.provider_failure,
                    Some(ProviderFailureCategory::AuthenticationError)
                        | Some(ProviderFailureCategory::Forbidden)
                ) =>
            {
                effect == Effect::NotCounted
            }
            GroupCallOutcome::NoSubmission | GroupCallOutcome::ProviderError => {
                effect != Effect::Responded
            }
        }
    }

    pub fn validate_shape(&self) -> Shape {
        require(
            self.call_id.is_valid() && self.member_id.is_valid(),
            "call identity is invalid",
        )?;
        self.purpose.validate_shape()?;
        self.usage.validate_shape()?;
        let submitted = self.outcome == GroupCallOutcome::Submitted;
        require(
            submitted == self.submission.is_some(),
            "settlement outcome and submission disagree",
        )?;
        require(
            (self.outcome == GroupCallOutcome::Cancelled) == self.cancel_reason.is_some(),
            "only a cancelled call has a cancel reason, and it must have one",
        )?;
        require(
            self.outcome == GroupCallOutcome::ProviderError || self.provider_failure.is_none(),
            "only a provider error has a provider failure",
        )?;
        require(
            self.response_effect
                .is_none_or(|effect| self.allows_response_effect(effect)),
            "response effect does not fit the call outcome",
        )?;
        let Some(submission) = &self.submission else {
            return require(
                self.evidence_checks.is_empty(),
                "a call without a submission has no evidence",
            );
        };
        submission.validate_shape()?;
        require(
            self.purpose.accepts(submission),
            "submission does not match the call purpose",
        )?;
        if let AcceptedSubmission::BallotsSealed(sealed) = submission {
            require(
                sealed
                    .receipts
                    .iter()
                    .all(|receipt| receipt.member_id == self.member_id),
                "ballot receipt belongs to another member",
            )?;
        }
        let references = match submission {
            AcceptedSubmission::MemberMessage(message) => message.evidence.as_slice(),
            _ => &[],
        };
        require(
            self.evidence_checks.len() == references.len()
                && self
                    .evidence_checks
                    .iter()
                    .zip(references)
                    .all(|(check, reference)| check.reference() == reference),
            "evidence checks do not match the submitted references",
        )?;
        self.evidence_checks
            .iter()
            .try_for_each(GroupEvidenceCheck::validate_shape)
    }
}

/// Field-for-field wire form; see the note on [`CallSettled`].
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct CallSettledWire {
    call_id: GroupCallId,
    member_id: GroupMemberId,
    purpose: GroupCallPurpose,
    outcome: GroupCallOutcome,
    #[serde(default)]
    submission: Option<AcceptedSubmission>,
    #[serde(default)]
    evidence_checks: Vec<GroupEvidenceCheckWire>,
    #[serde(default)]
    cancel_reason: Option<GroupCallCancelReason>,
    #[serde(default)]
    provider_failure: Option<ProviderFailureCategory>,
    #[serde(default)]
    response_effect: Option<GroupResponseEffect>,
    usage: GroupCallUsage,
    #[serde(default)]
    duration_ms: Option<u64>,
}

impl From<CallSettledWire> for CallSettled {
    fn from(wire: CallSettledWire) -> Self {
        Self {
            call_id: wire.call_id,
            member_id: wire.member_id,
            purpose: wire.purpose,
            outcome: wire.outcome,
            submission: wire.submission,
            evidence_checks: wire.evidence_checks.into_iter().map(Into::into).collect(),
            cancel_reason: wire.cancel_reason,
            provider_failure: wire.provider_failure,
            response_effect: wire.response_effect,
            usage: wire.usage,
            duration_ms: wire.duration_ms,
        }
    }
}
