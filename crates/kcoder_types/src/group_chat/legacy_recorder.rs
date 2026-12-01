//! Historical Windows side work. These rows retain their wire names and never become
//! meeting messages or authorize new member calls by themselves.
use super::shape::{Shape, all_unique, filled, redacted_debug, require};
use super::{ClientMessageId, DecisionOptionId, DecisionRevisionRef, GroupMemberId};
use serde::{Deserialize, Serialize};

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecorderAsked {
    pub client_request_id: ClientMessageId,
    pub question: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recipients: Vec<GroupMemberId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<RecorderTask>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum RecorderTask {
    DisplaySummary {
        #[serde(rename = "sourceSequence")]
        source_sequence: u64,
    },
    Adjudication {
        decision: DecisionRevisionRef,
    },
}

impl RecorderAsked {
    pub fn validate_shape(&self) -> Shape {
        require(
            self.client_request_id.is_valid(),
            "client request id is invalid",
        )?;
        require(
            filled(&self.question) && self.question.chars().count() <= 4_000,
            "recorder question is empty or too long",
        )?;
        require(
            self.recipients.iter().all(GroupMemberId::is_valid),
            "consultation recipient is invalid",
        )?;
        require(
            all_unique(self.recipients.iter()),
            "consultation recipient is repeated",
        )?;
        match &self.task {
            Some(RecorderTask::DisplaySummary { source_sequence }) => {
                require(*source_sequence > 0, "summary source is invalid")
            }
            Some(RecorderTask::Adjudication { decision }) => require(
                decision.decision_id.is_valid() && decision.option_revision > 0,
                "adjudication decision is invalid",
            ),
            None => Ok(()),
        }
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptedRecorderAnswer {
    pub markdown: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_summary: Option<DisplaySummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adjudication: Option<ModelAdjudication>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DisplaySummary {
    pub source_sequence: u64,
    pub direction: String,
    pub consensus: Vec<String>,
    pub unresolved: Vec<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelAdjudication {
    pub decision: DecisionRevisionRef,
    pub chosen: DecisionOptionId,
    pub rationale: String,
    pub assumptions: Vec<String>,
    pub reservations: Vec<String>,
}

impl AcceptedRecorderAnswer {
    pub fn validate_shape(&self) -> Shape {
        require(filled(&self.markdown), "recorder answer is empty")?;
        require(
            !(self.display_summary.is_some() && self.adjudication.is_some()),
            "side response has conflicting purposes",
        )?;
        if let Some(summary) = &self.display_summary {
            require(
                summary.source_sequence > 0 && filled(&summary.direction),
                "display summary source or direction is invalid",
            )?;
            require(
                summary
                    .consensus
                    .iter()
                    .chain(&summary.unresolved)
                    .all(|text| filled(text)),
                "display summary contains empty items",
            )?;
        }
        if let Some(verdict) = &self.adjudication {
            require(
                verdict.decision.decision_id.is_valid()
                    && verdict.decision.option_revision > 0
                    && verdict.chosen.is_valid()
                    && filled(&verdict.rationale),
                "model adjudication is invalid",
            )?;
            require(
                verdict
                    .assumptions
                    .iter()
                    .chain(&verdict.reservations)
                    .all(|text| filled(text)),
                "model adjudication contains empty items",
            )?;
        }
        Ok(())
    }
}

redacted_debug!(
    RecorderAsked,
    AcceptedRecorderAnswer,
    DisplaySummary,
    ModelAdjudication
);
