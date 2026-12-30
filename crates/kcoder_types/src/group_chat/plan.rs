//! Plan versions, audits and the user's final actions.
use super::ids::{DecisionId, GroupCallId, GroupMemberId};
use super::shape::{Shape, all_unique, atom, filled, redacted_debug, require, sha256_hex};
use serde::{Deserialize, Serialize};

fn plan_identity(version: u32, sha256: &str) -> Shape {
    require(version > 0, "plan version must be positive")?;
    require(sha256_hex(sha256), "plan digest is invalid")
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanDecisionCoverage {
    pub decision_id: DecisionId,
    pub section: String,
}

/// One actionable step of a plan and how to verify that it worked.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanAction {
    pub step: String,
    pub verification: String,
}

/// Most actionable steps in one plan.
pub const GROUP_MAX_PLAN_ACTIONS: usize = 64;

/// A factual answer may have a conclusion and no actions. Older records can omit both.
pub(super) fn validate_conclusion(conclusion: &str, actions: &[PlanAction]) -> Shape {
    require(
        actions.is_empty() || !conclusion.is_empty(),
        "an actionable plan needs a conclusion",
    )?;
    require(
        conclusion.is_empty() || filled(conclusion),
        "plan conclusion is blank",
    )?;
    require(
        actions.len() <= GROUP_MAX_PLAN_ACTIONS
            && actions
                .iter()
                .all(|action| filled(&action.step) && filled(&action.verification)),
        "a plan action needs a step and a verification",
    )
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanAuditIssue {
    /// Absent when the problem is not tied to one decision.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision_id: Option<DecisionId>,
    pub problem: String,
}

/// An audit of one exact plan version. `faithful` and `issues` must agree.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanAuditReport {
    pub plan_version: u32,
    pub plan_sha256: String,
    pub faithful: bool,
    pub issues: Vec<PlanAuditIssue>,
}

impl PlanAuditReport {
    pub fn validate_shape(&self) -> Shape {
        plan_identity(self.plan_version, &self.plan_sha256)?;
        require(
            self.faithful == self.issues.is_empty(),
            "plan audit verdict does not match its issues",
        )?;
        require(
            self.issues.iter().all(|issue| {
                filled(&issue.problem)
                    && issue.decision_id.as_ref().is_none_or(DecisionId::is_valid)
            }),
            "plan audit issue is invalid",
        )
    }
}

/// An audit in the folded plan, attributed to the call that produced it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanAudit {
    pub call_id: GroupCallId,
    pub member_id: GroupMemberId,
    pub report: PlanAuditReport,
}

/// A plan version in the folded projection.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanVersion {
    pub version: u32,
    pub sha256: String,
    pub markdown: String,
    /// The host's conclusion, kept through user edits of the text. Empty in older plans.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub conclusion: String,
    /// The host's actionable steps, kept through user edits. Empty in older plans.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub actions: Vec<PlanAction>,
    pub audits: Vec<PlanAudit>,
    pub edited_by_user_after_audit: bool,
}

impl PlanVersion {
    pub fn validate_shape(&self) -> Shape {
        plan_identity(self.version, &self.sha256)?;
        require(filled(&self.markdown), "plan text is empty")?;
        validate_conclusion(&self.conclusion, &self.actions)?;
        for audit in &self.audits {
            require(
                audit.call_id.is_valid() && audit.member_id.is_valid(),
                "plan audit identity is invalid",
            )?;
            audit.report.validate_shape()?;
        }
        Ok(())
    }
}

/// A new version written by the user, such as an edit at finalization.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanEditedByUser {
    pub previous_version: u32,
    pub version: u32,
    pub sha256: String,
    pub markdown: String,
}

redacted_debug!(
    PlanDecisionCoverage,
    PlanAction,
    PlanAuditIssue,
    PlanAuditReport,
    PlanAudit,
    PlanVersion,
    PlanEditedByUser,
);

impl PlanEditedByUser {
    pub fn validate_shape(&self) -> Shape {
        require(self.previous_version > 0, "plan version must be positive")?;
        plan_identity(self.version, &self.sha256)?;
        require(
            self.version != self.previous_version,
            "plan edit needs a new version",
        )?;
        require(filled(&self.markdown), "plan text is empty")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum PlanVoidReason {
    UserAbandoned,
    CharterRevised,
    AuditReturned,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanVoided {
    pub version: u32,
    pub reason: PlanVoidReason,
}

impl PlanVoided {
    pub fn validate_shape(&self) -> Shape {
        require(self.version > 0, "plan version must be positive")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanFinalized {
    pub version: u32,
    pub sha256: String,
    pub edited_by_user_after_audit: bool,
    /// The workspace no longer matches the room baseline.
    pub baseline_changed: bool,
}

impl PlanFinalized {
    pub fn validate_shape(&self) -> Shape {
        plan_identity(self.version, &self.sha256)
    }
}

/// Conversion to an ordinary task. No group authorization carries over.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanConverted {
    pub plan_version: u32,
    pub plan_sha256: String,
    pub client_request_id: String,
    pub task_thread_id: String,
}

impl PlanConverted {
    pub fn validate_shape(&self) -> Shape {
        plan_identity(self.plan_version, &self.plan_sha256)?;
        require(
            atom(&self.client_request_id) && atom(&self.task_thread_id),
            "plan conversion identity is invalid",
        )
    }
}

pub(super) fn validate_coverage(coverage: &[PlanDecisionCoverage]) -> Shape {
    require(
        coverage
            .iter()
            .all(|item| item.decision_id.is_valid() && filled(&item.section)),
        "plan decision coverage is invalid",
    )?;
    require(
        all_unique(coverage.iter().map(|item| &item.decision_id)),
        "plan decision coverage repeats a decision",
    )
}
