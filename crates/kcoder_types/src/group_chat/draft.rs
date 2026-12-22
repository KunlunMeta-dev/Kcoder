//! User draft intent and structured validation diagnostics.

use super::GroupRole;
use crate::{StudioWorkMode, agent_definition::AgentDefinitionRef};
use serde::{Deserialize, Serialize};

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatCharterDraft {
    pub topic: String,
    pub goal: String,
    #[serde(default)]
    pub background: String,
    /// Workspace-relative selections. The host reads and pins the permitted files.
    #[serde(default)]
    pub attachments: Vec<String>,
    /// Empty when a room is created. An update repeats the room's corrections and may
    /// append new ones; it can never drop or rewrite one already given.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub corrections: Vec<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatMemberDraft {
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_prompt: Option<String>,
    pub work_mode: StudioWorkMode,
    pub provider: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expert: Option<AgentDefinitionRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<GroupRole>,
}

/// Optional product limits. An absent value falls back to the settings default, which
/// is itself absent (no limit) unless the user configured one.
#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatBudgetDraft {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub discussion_messages: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatDraft {
    pub charter: GroupChatCharterDraft,
    pub members: Vec<GroupChatMemberDraft>,
    /// Zero-based index into the ordered draft members.
    pub author: usize,
    #[serde(default)]
    pub web_enabled: bool,
    #[serde(default)]
    pub allow_multiple_providers: bool,
    pub language: String,
    #[serde(default)]
    pub budget: GroupChatBudgetDraft,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum GroupChatIssueCode {
    GroupChatDisabled,
    GroupChatInvalidDraft,
    GroupChatBusyWorkspace,
    GroupChatModelUnavailable,
    GroupChatModelLimitsMissing,
    GroupChatModelNoTools,
    GroupChatExpertUnavailable,
    GroupChatExpertMode,
    GroupChatExpertExplicitModelRequired,
    GroupChatCharterTooLarge,
    GroupChatAttachmentUnavailable,
    GroupChatExpertToolsFiltered,
    GroupChatSingleModel,
    GroupChatSingleProvider,
    GroupChatConfirmMultipleProviders,
    GroupChatImageUnsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatIssue {
    pub code: GroupChatIssueCode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_index: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatBudgetEstimate {
    pub charter_tokens: u64,
    pub smallest_context_window: u64,
    /// Present only with a token limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub discussion_tokens: Option<u64>,
    /// Present only with a token limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closing_tokens: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatValidateResult {
    pub errors: Vec<GroupChatIssue>,
    pub warnings: Vec<GroupChatIssue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimate: Option<GroupChatBudgetEstimate>,
}
