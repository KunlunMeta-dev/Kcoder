//! Public RPC contracts for group creation.

use kcoder_types::group_chat::{
    ClientMessageId, DecisionOptionEdit, DecisionOptionId, DecisionRevisionRef, GroupMemberId,
    GroupRoomId, GroupRoomState, PublicGroupEvent,
};
pub use kcoder_types::group_chat::{
    GroupChatBudgetDraft, GroupChatBudgetEstimate, GroupChatCharterDraft, GroupChatDraft,
    GroupChatIssue, GroupChatIssueCode, GroupChatMemberDraft, GroupChatValidateResult,
};
use serde::{Deserialize, Serialize};

/// The explicitly negotiated room setup surface. A running room requires
/// additional execution and event capabilities.
pub const CAPABILITY_GROUP_CHAT_SETUP_V1: &str = "groupChatSetupV1";
pub const CAPABILITY_GROUP_CHAT_PERSONAL_EXPERT_V1: &str = "groupChatPersonalExpertV1";
pub const CAPABILITY_GROUP_CHAT_OFFICE_READ_V1: &str = "groupChatOfficeReadV1";
pub const CAPABILITY_GROUP_CHAT_WEB_V1: &str = "groupChatWebV1";
pub const CAPABILITY_GROUP_CHAT_LIST_V1: &str = "groupChatListV1";
pub const CAPABILITY_GROUP_CHAT_CALL_PROCESS_V1: &str = "groupChatCallProcessV1";
pub const CAPABILITY_GROUP_CHAT_VOTE_REVISION_V1: &str = "groupChatVoteRevisionV1";
pub const CAPABILITY_GROUP_CHAT_MEMBER_CONTROL_V1: &str = "groupChatMemberControlV1";
pub const CAPABILITY_GROUP_CHAT_MEMBER_JOIN_V1: &str = "groupChatMemberJoinV1";
pub const CAPABILITY_GROUP_CHAT_BUDGET_EXTENSION_V1: &str = "groupChatBudgetExtensionV1";
pub const CAPABILITY_GROUP_CHAT_ABANDON_STEP_V1: &str = "groupChatAbandonStepV1";
/// `group/consult/ask`: a consultation the recorder, or the named members, answer for the
/// user only.
pub const CAPABILITY_GROUP_CHAT_FOLLOW_UP_V1: &str = "groupChatFollowUpV1";
pub const CAPABILITY_GROUP_CHAT_CONSULT_V1: &str = "groupChatConsultV1";
/// `group/arbitration/set`: switch model auto arbitration during a room.
pub const CAPABILITY_GROUP_CHAT_ARBITRATION_V1: &str = "groupChatArbitrationV1";
/// New rooms capture decision policy version 2; older rooms retain their original gates.
pub const CAPABILITY_GROUP_CHAT_DECISION_POLICY_V2: &str = "groupChatDecisionPolicyV2";
pub const CAPABILITY_GROUP_CHAT_CLOSE_V1: &str = "groupChatCloseV1";
/// `group/plan/toTask`: link the finalized plan to the ordinary task thread that carries
/// it out.
pub const CAPABILITY_GROUP_CHAT_PLAN_TASK_V1: &str = "groupChatPlanTaskV1";
/// `group/create` with `sourceThreadId`: start a room from an existing conversation.
pub const CAPABILITY_GROUP_CHAT_SOURCE_V1: &str = "groupChatSourceConversationV1";
/// The room list also names the workspace Native runs the rooms in, so a client without a
/// selected project can place attachments where the rooms read them.
pub const CAPABILITY_GROUP_CHAT_WORKSPACE_V1: &str = "groupChatWorkspaceV1";
pub const CAPABILITY_GROUP_CHAT_DELETE_V1: &str = "groupChatDeleteV1";
pub const CAPABILITY_GROUP_CHAT_AUTHOR_CONTROL_V1: &str = "groupChatAuthorControlV1";
pub const CAPABILITY_GROUP_CHAT_CHARTER_UPDATE_V1: &str = "groupChatCharterUpdateV1";
pub const CAPABILITY_GROUP_CHAT_RUNTIME_V1: &str = "groupChatRuntimeV1";
pub const CAPABILITY_GROUP_CHAT_EVENTS_V1: &str = "groupChatEventsV1";
/// Private transport negotiation for an authenticated Gateway parent.
pub const CAPABILITY_GROUP_CHAT_GATEWAY_PEERS_V1: &str = "groupChatGatewayPeersV1";

#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatGatewayRequestParams {
    pub peer_id: u64,
    pub method: String,
    pub params: serde_json::Value,
    pub events: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatGatewayCloseParams {
    pub peer_id: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatGatewayEventParams {
    pub peer_id: u64,
    pub notification: GroupChatEventParams,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatCreateParams {
    pub client_request_id: String,
    pub draft: GroupChatDraft,
    /// Opt into version 2 decision rules. Requires `groupChatDecisionPolicyV2`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub decision_policy_v2: bool,
    /// Starts the room from this conversation of the same workspace. Native captures a
    /// bounded snapshot of its visible messages as the room's source conversation.
    /// Requires `groupChatSourceConversationV1`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_thread_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatCreateResult {
    pub room: GroupRoomState,
}

pub const GROUP_CHAT_LIST_MAX_ROOMS: usize = 16;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_phase: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatRoomSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<kcoder_types::group_chat::GroupPhase>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs_user_reply: Option<bool>,
    pub room_id: GroupRoomId,
    pub topic: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatListResult {
    pub rooms: Vec<GroupChatRoomSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    /// Entries in this page whose authoritative receipt could not be read.
    pub unavailable: usize,
    /// The workspace the rooms run in. Requires `groupChatWorkspaceV1`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
}

pub const GROUP_CHAT_READ_MAX_EVENTS: usize = 16;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatReadParams {
    pub room_id: GroupRoomId,
    #[serde(default)]
    pub after_sequence: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatReadResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_question: Option<String>,
    pub room: GroupRoomState,
    pub events: Vec<PublicGroupEvent>,
    pub observed_through: u64,
    pub next_after_sequence: u64,
    pub read_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatCallProcessParams {
    pub room_id: GroupRoomId,
    pub call_id: kcoder_types::group_chat::GroupCallId,
    #[serde(default)]
    pub after_offset: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatCallProcessResult {
    pub room_id: GroupRoomId,
    pub call_id: kcoder_types::group_chat::GroupCallId,
    pub available: bool,
    pub entries: Vec<kcoder_types::group_chat::GroupCallProcessEntry>,
    pub next_offset: u64,
    pub has_more: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatEventParams {
    pub room_id: GroupRoomId,
    pub event: PublicGroupEvent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatControlParams {
    pub room_id: GroupRoomId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_sequence: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatBudgetExtendParams {
    pub room_id: GroupRoomId,
    pub expected_sequence: u64,
    /// Additional allowance, never a replacement for the persisted totals.
    pub discussion_messages: u32,
    pub total_tokens: u64,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatCharterUpdateParams {
    pub room_id: GroupRoomId,
    pub expected_sequence: u64,
    pub charter: GroupChatCharterDraft,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatMemberJoinParams {
    pub room_id: GroupRoomId,
    pub expected_sequence: u64,
    pub member: GroupChatMemberDraft,
    #[serde(default)]
    pub allow_multiple_providers: bool,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatDeleteParams {
    pub room_id: GroupRoomId,
    pub expected_sequence: u64,
    pub confirmed: bool,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatDeleteResult {
    pub room_id: GroupRoomId,
    pub deletion_receipt_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatMemberControlParams {
    pub room_id: GroupRoomId,
    pub expected_sequence: u64,
    pub member_id: GroupMemberId,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatSendParams {
    pub room_id: GroupRoomId,
    pub expected_sequence: u64,
    pub client_message_id: ClientMessageId,
    pub content: String,
    #[serde(default)]
    pub mentions: Vec<GroupMemberId>,
    #[serde(default)]
    pub interrupt: bool,
}

/// A consultation. Empty `targets` asks the recorder, or the author in a room without one;
/// otherwise each named online member answers in parallel. Every answer arrives later as a
/// public `CallSettled` row of a `consult_answer` call; no meeting call reads the question
/// or an answer. A retry with the same `clientRequestId` returns the original row and
/// starts no further answers.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatConsultAskParams {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub meeting_follow_up: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_sequence: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<String>,
    pub room_id: GroupRoomId,
    pub expected_sequence: u64,
    pub client_request_id: ClientMessageId,
    pub question: String,
    #[serde(default)]
    pub targets: Vec<GroupMemberId>,
}

/// Switches model auto arbitration. On, the host adopts single-leader tallies and the
/// author arbitrates what the vote left open; off, every decision waits for the user. The
/// change is a public `AutoArbitrationChanged` row and is refused when nothing changes.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatArbitrationSetParams {
    pub room_id: GroupRoomId,
    pub expected_sequence: u64,
    pub enabled: bool,
}

/// Records that the finalized plan was handed to one ordinary task thread. The client
/// creates the thread with `thread/start` under that thread's own permissions, using the
/// same `clientRequestId`, before this call; the room only links it as `PlanConverted`.
/// Each request and each thread is recorded once.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatPlanToTaskParams {
    pub room_id: GroupRoomId,
    pub expected_sequence: u64,
    pub client_request_id: String,
    pub plan_version: u32,
    pub plan_sha256: String,
    pub task_thread_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatControlResult {
    pub room: GroupRoomState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_sequence: Option<u64>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatDecisionEditParams {
    pub room_id: GroupRoomId,
    pub expected_sequence: u64,
    pub decision: DecisionRevisionRef,
    pub question: String,
    pub options: Vec<DecisionOptionEdit>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatDecisionConfirmParams {
    pub room_id: GroupRoomId,
    pub expected_sequence: u64,
    pub decisions: Vec<DecisionRevisionRef>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatDecisionResolveParams {
    pub room_id: GroupRoomId,
    pub expected_sequence: u64,
    pub decision: DecisionRevisionRef,
    pub chosen: DecisionOptionId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rationale: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatPlanFinalizeParams {
    pub room_id: GroupRoomId,
    pub expected_sequence: u64,
    pub plan_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub markdown: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupChatQuestionSkipParams {
    pub room_id: GroupRoomId,
    pub expected_sequence: u64,
    pub message_sequence: u64,
}
