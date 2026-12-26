//! Private peer observations of one authenticated task board workspace.

pub use kcoder_types::task_board::{
    TaskBoardCoverage, TaskBoardItem, TaskBoardRequest, TaskBoardResult, TaskBoardWorkspace,
};
use kcoder_types::{
    cross_session_messages::valid_agent_message_id, task_board::TASK_BOARD_MAX_ROWS_PER_WORKSPACE,
};
use serde::{Deserialize, Serialize};

pub const CAPABILITY_TASK_BOARD_READ_V1: &str = "taskBoardReadV1";
pub const TASK_BOARD_MAX_ENDPOINT_BYTES: usize = 112 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskBoardEndpointRequest {
    pub source_thread_id: String,
    pub workspace: TaskBoardWorkspace,
    pub request: TaskBoardRequest,
    /// Reauthorize a held observation without collecting task metadata again.
    #[serde(default)]
    pub verify_only: bool,
    /// On a continuation, recheck these original rows under the current workspace.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "json-schema", schemars(length(max = 10)))]
    pub verify_thread_ids: Vec<String>,
    /// An original wake route may expose only its authenticated sending peer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub only_thread_id: Option<String>,
}

impl TaskBoardEndpointRequest {
    pub fn validate(&self) -> Result<(), &'static str> {
        self.request.validate()?;
        if !valid_agent_message_id(&self.source_thread_id)
            || !self.workspace.is_valid()
            || !self.request.scope.selects(&self.workspace)
            || self.request.cursor.is_some()
            || (!self.verify_only && !self.verify_thread_ids.is_empty())
            || self.verify_thread_ids.len() > kcoder_types::task_board::TASK_BOARD_PAGE_SIZE
            || self
                .verify_thread_ids
                .iter()
                .any(|id| !valid_agent_message_id(id))
            || self
                .verify_thread_ids
                .iter()
                .collect::<std::collections::BTreeSet<_>>()
                .len()
                != self.verify_thread_ids.len()
            || self.only_thread_id.as_deref().is_some_and(|id| {
                !valid_agent_message_id(id) || self.verify_thread_ids.iter().any(|row| row != id)
            })
        {
            return Err("invalid task board endpoint selector");
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum TaskBoardEndpointStatus {
    Observed,
    Partial,
    Denied,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskBoardEndpointResult {
    pub workspace: TaskBoardWorkspace,
    pub status: TaskBoardEndpointStatus,
    pub observed_at_ms: Option<u64>,
    #[cfg_attr(feature = "json-schema", schemars(length(max = 100)))]
    pub items: Vec<TaskBoardItem>,
}

impl TaskBoardEndpointResult {
    pub fn validate(&self, request: &TaskBoardEndpointRequest) -> Result<(), &'static str> {
        let observed = matches!(
            self.status,
            TaskBoardEndpointStatus::Observed | TaskBoardEndpointStatus::Partial
        );
        if self.workspace != request.workspace
            || self.items.len() > TASK_BOARD_MAX_ROWS_PER_WORKSPACE
            || ((!observed || request.verify_only) && !self.items.is_empty())
            || observed != self.observed_at_ms.is_some()
        {
            return Err("invalid task board endpoint response");
        }
        for item in &self.items {
            item.validate()?;
            if !request.request.matches(item)
                || request
                    .only_thread_id
                    .as_deref()
                    .is_some_and(|id| id != item.thread_id)
                || !item
                    .address
                    .as_ref()
                    .is_some_and(|address| self.workspace.contains(address))
            {
                return Err("task board endpoint returned a row outside its request");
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
    fn task_board_endpoint_does_not_accept_mismatched_scope_or_source_fields() {
        let request = json!({
            "sourceThreadId":"origin",
            "workspace":{"targetId":"target-1","workspaceId":"workspace-1"},
            "request":{"scope":{"kind":"target","targetId":"target-1"}}
        });
        let parsed: TaskBoardEndpointRequest = serde_json::from_value(request.clone()).unwrap();
        assert!(parsed.validate().is_ok());
        let mut wrong_scope = request;
        wrong_scope["workspace"]["targetId"] = json!("another");
        let wrong: TaskBoardEndpointRequest = serde_json::from_value(wrong_scope).unwrap();
        assert!(wrong.validate().is_err());
    }
}
