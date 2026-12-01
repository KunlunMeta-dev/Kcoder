//! Observed task metadata for coordination between independent sessions.

use crate::{
    continuous_work::{WorkDeliveryState, WorkObservationFreshness, WorkPhase},
    cross_session_messages::valid_agent_message_id,
    session_address::SessionAddressV1,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

pub const TASK_BOARD_PAGE_SIZE: usize = 10;
pub const TASK_BOARD_MAX_OUTPUT_BYTES: usize = 32 * 1024;
pub const TASK_BOARD_MAX_TITLE_BYTES: usize = 512;
pub const TASK_BOARD_MAX_WORKSPACES: usize = 32;
pub const TASK_BOARD_MAX_ROWS_PER_WORKSPACE: usize = 100;
const MAX_SAFE_TIMESTAMP: u64 = 9_007_199_254_740_991;

fn bounded_text(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && value.len() <= max && !value.chars().any(char::is_control)
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskBoardWorkspace {
    pub target_id: String,
    pub workspace_id: String,
}

impl TaskBoardWorkspace {
    pub fn is_valid(&self) -> bool {
        bounded_text(&self.target_id, 256) && bounded_text(&self.workspace_id, 256)
    }

    pub fn contains(&self, address: &SessionAddressV1) -> bool {
        self.target_id == address.target_id && self.workspace_id == address.workspace_id
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum TaskBoardScope {
    CurrentWorkspace {},
    Workspace {
        #[serde(rename = "targetId")]
        target_id: String,
        #[serde(rename = "workspaceId")]
        workspace_id: String,
    },
    Target {
        #[serde(rename = "targetId")]
        target_id: String,
    },
    Visible {},
}

impl Default for TaskBoardScope {
    fn default() -> Self {
        Self::CurrentWorkspace {}
    }
}

impl TaskBoardScope {
    pub fn selects(&self, workspace: &TaskBoardWorkspace) -> bool {
        match self {
            Self::Workspace {
                target_id,
                workspace_id,
            } => target_id == &workspace.target_id && workspace_id == &workspace.workspace_id,
            Self::Target { target_id } => target_id == &workspace.target_id,
            Self::CurrentWorkspace {} | Self::Visible {} => true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum TaskBoardState {
    Active,
    Waiting,
    Background,
    Paused,
    Completed,
    ReplyCompleted,
    Stopped,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum TaskBoardStateReason {
    Running,
    Aggregating,
    WorkPending,
    Approval,
    Answer,
    Idle,
    GoalBlocked,
    GoalLimited,
    WorkReview,
    Background,
    WorkWaiting,
    GoalPaused,
    WorkPaused,
    Completed,
    ReplyCompletedGoalUnknown,
    Failed,
    Interrupted,
    GoalCancelled,
    WorkStopped,
    GoalActive,
    WorkUnconfirmed,
    SyncNeeded,
}

impl TaskBoardStateReason {
    pub fn state(self) -> TaskBoardState {
        use TaskBoardState as State;
        match self {
            Self::Running | Self::Aggregating | Self::WorkPending => State::Active,
            Self::Approval
            | Self::Answer
            | Self::Idle
            | Self::GoalBlocked
            | Self::GoalLimited
            | Self::WorkReview => State::Waiting,
            Self::Background | Self::WorkWaiting => State::Background,
            Self::GoalPaused | Self::WorkPaused => State::Paused,
            Self::Completed => State::Completed,
            Self::ReplyCompletedGoalUnknown => State::ReplyCompleted,
            Self::Failed | Self::Interrupted | Self::GoalCancelled | Self::WorkStopped => {
                State::Stopped
            }
            Self::GoalActive | Self::WorkUnconfirmed | Self::SyncNeeded => State::Unknown,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskBoardRequest {
    #[serde(default)]
    pub scope: TaskBoardScope,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "json-schema", schemars(length(max = 8)))]
    pub states: Vec<TaskBoardState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "json-schema", schemars(length(min = 1, max = 256)))]
    pub query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_from_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_before_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "json-schema", schemars(range(min = 1, max = 10)))]
    pub limit: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "json-schema", schemars(length(min = 1, max = 2048)))]
    pub cursor: Option<String>,
}

impl TaskBoardRequest {
    pub fn validate(&self) -> Result<(), &'static str> {
        let scope_valid = match &self.scope {
            TaskBoardScope::Workspace {
                target_id,
                workspace_id,
            } => bounded_text(target_id, 256) && bounded_text(workspace_id, 256),
            TaskBoardScope::Target { target_id } => bounded_text(target_id, 256),
            TaskBoardScope::CurrentWorkspace {} | TaskBoardScope::Visible {} => true,
        };
        if !scope_valid {
            return Err("invalid task board scope");
        }
        if self.states.len() != self.states.iter().collect::<BTreeSet<_>>().len()
            || self
                .query
                .as_deref()
                .is_some_and(|text| !bounded_text(text, 256))
            || self
                .cursor
                .as_deref()
                .is_some_and(|text| !bounded_text(text, 2048))
            || !matches!(self.limit(), 1..=TASK_BOARD_PAGE_SIZE)
            || [self.updated_from_ms, self.updated_before_ms]
                .into_iter()
                .flatten()
                .any(|time| time > MAX_SAFE_TIMESTAMP)
            || self
                .updated_from_ms
                .zip(self.updated_before_ms)
                .is_some_and(|(start, end)| start >= end)
        {
            return Err("invalid task board filters or page");
        }
        Ok(())
    }

    pub fn limit(&self) -> usize {
        self.limit.unwrap_or(TASK_BOARD_PAGE_SIZE)
    }

    pub fn matches(&self, item: &TaskBoardItem) -> bool {
        (self.states.is_empty() || self.states.contains(&item.state))
            && self.query.as_ref().is_none_or(|query| {
                item.title
                    .as_ref()
                    .is_some_and(|title| title.to_lowercase().contains(&query.to_lowercase()))
            })
            && self
                .updated_from_ms
                .is_none_or(|from| item.updated_at_ms.is_some_and(|time| time >= from))
            && self
                .updated_before_ms
                .is_none_or(|until| item.updated_at_ms.is_some_and(|time| time < until))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum TaskBoardTurnStatus {
    Running,
    Completed,
    Failed,
    Interrupted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(tag = "availability", rename_all = "camelCase", deny_unknown_fields)]
pub enum TaskBoardGoalObservation {
    Available {
        #[serde(deserialize_with = "Option::deserialize")]
        #[cfg_attr(
            feature = "json-schema",
            schemars(required, schema_with = "nullable_goal_status")
        )]
        status: Option<String>,
    },
    Unavailable {},
}

#[cfg(feature = "json-schema")]
fn nullable_goal_status(
    generator: &mut schemars::r#gen::SchemaGenerator,
) -> schemars::schema::Schema {
    <Option<String> as schemars::JsonSchema>::json_schema(generator)
}

impl Default for TaskBoardGoalObservation {
    fn default() -> Self {
        Self::Unavailable {}
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskBoardWorkObservation {
    pub work_id: String,
    pub phase: WorkPhase,
    pub freshness: WorkObservationFreshness,
    pub result_ready: Option<bool>,
    pub required_delivery_state: Option<WorkDeliveryState>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskBoardItem {
    pub thread_id: String,
    pub address: Option<SessionAddressV1>,
    pub title: Option<String>,
    pub updated_at_ms: Option<u64>,
    pub state: TaskBoardState,
    pub state_reason: TaskBoardStateReason,
    pub latest_turn_status: Option<TaskBoardTurnStatus>,
    pub goal: TaskBoardGoalObservation,
    pub pending_approvals: Option<u32>,
    pub pending_questions: Option<u32>,
    pub work: Option<TaskBoardWorkObservation>,
}

impl TaskBoardItem {
    pub fn validate(&self) -> Result<(), &'static str> {
        if !valid_agent_message_id(&self.thread_id)
            || self.address.as_ref().is_some_and(|address| {
                address.validate().is_err() || address.thread_id != self.thread_id
            })
            || self
                .title
                .as_deref()
                .is_some_and(|title| !bounded_text(title, TASK_BOARD_MAX_TITLE_BYTES))
            || self
                .updated_at_ms
                .is_some_and(|time| time == 0 || time > MAX_SAFE_TIMESTAMP)
            || self.state != self.state_reason.state()
            || matches!(&self.goal, TaskBoardGoalObservation::Available { status: Some(status) }
                if !bounded_text(status, 80))
            || self.work.as_ref().is_some_and(|work| {
                !valid_agent_message_id(&work.work_id) || work.work_id.len() > 128
            })
        {
            return Err("invalid task board item");
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum TaskBoardCoverage {
    Complete,
    Partial,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum TaskBoardScopeStatus {
    Observed,
    Partial,
    Unavailable,
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskBoardScopeObservation {
    pub workspace: Option<TaskBoardWorkspace>,
    pub status: TaskBoardScopeStatus,
    pub observed_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskBoardResult {
    pub coverage: TaskBoardCoverage,
    #[cfg_attr(feature = "json-schema", schemars(length(max = 32)))]
    pub scopes: Vec<TaskBoardScopeObservation>,
    #[cfg_attr(feature = "json-schema", schemars(length(max = 10)))]
    pub items: Vec<TaskBoardItem>,
    pub next_cursor: Option<String>,
}

impl TaskBoardResult {
    pub fn validate(&self, request: &TaskBoardRequest) -> Result<(), &'static str> {
        if self.items.len() > request.limit()
            || self.scopes.len() > TASK_BOARD_MAX_WORKSPACES
            || self
                .next_cursor
                .as_deref()
                .is_some_and(|cursor| !bounded_text(cursor, 2048))
            || self.scopes.iter().any(|scope| {
                scope.workspace.as_ref().is_some_and(|workspace| {
                    !workspace.is_valid() || !request.scope.selects(workspace)
                }) || scope
                    .observed_at_ms
                    .is_some_and(|time| time > MAX_SAFE_TIMESTAMP)
                    || (self.coverage == TaskBoardCoverage::Complete
                        && scope.status != TaskBoardScopeStatus::Observed)
            })
        {
            return Err("invalid task board page");
        }
        for item in &self.items {
            item.validate()?;
            if !request.matches(item)
                || item.address.as_ref().is_some_and(|address| {
                    !self.scopes.iter().any(|scope| {
                        scope
                            .workspace
                            .as_ref()
                            .is_some_and(|workspace| workspace.contains(address))
                            && matches!(
                                scope.status,
                                TaskBoardScopeStatus::Observed | TaskBoardScopeStatus::Partial
                            )
                    })
                })
                || (item.address.is_none()
                    && !matches!(&request.scope, TaskBoardScope::CurrentWorkspace {}))
            {
                return Err("task board item is outside the observed scope or filters");
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn task_board_request_rejects_forged_identity_and_invalid_windows() {
        let request: TaskBoardRequest = serde_json::from_value(json!({})).unwrap();
        assert_eq!(request.scope, TaskBoardScope::CurrentWorkspace {});
        assert_eq!(request.limit(), TASK_BOARD_PAGE_SIZE);
        let targeted: TaskBoardRequest = serde_json::from_value(json!({
            "scope": {"kind":"workspace","targetId":"server","workspaceId":"project"},
            "states":["replyCompleted","unknown"], "updatedFromMs":100,"updatedBeforeMs":101
        }))
        .unwrap();
        assert!(targeted.validate().is_ok());
        for raw in [
            json!({"sourceThreadId":"another"}),
            json!({"scope":{"kind":"visible","targetId":"server"}}),
            json!({"scope":{"kind":"workspace","targetId":"server","path":"/private"}}),
            json!({"updatedFromMs":101,"updatedBeforeMs":100}),
            json!({"states":["waiting","waiting"]}),
            json!({"limit":11}),
            json!({"limit":0}),
        ] {
            assert!(
                serde_json::from_value::<TaskBoardRequest>(raw)
                    .map_or(true, |request| request.validate().is_err())
            );
        }
    }

    #[test]
    fn task_board_goal_requires_an_explicit_absence_observation() {
        assert!(
            serde_json::from_value::<TaskBoardGoalObservation>(json!({"availability":"available"}))
                .is_err()
        );
        assert_eq!(
            serde_json::from_value::<TaskBoardGoalObservation>(
                json!({"availability":"available","status":null})
            )
            .unwrap(),
            TaskBoardGoalObservation::Available { status: None }
        );
    }
}
