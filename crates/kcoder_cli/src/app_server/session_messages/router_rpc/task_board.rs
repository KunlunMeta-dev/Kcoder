//! Destination-owned authorization and projection on the existing private route.

use super::*;
use crate::app_server::task_board::ReadScope;
use kcoder_app_protocol::task_board::{
    TASK_BOARD_MAX_ENDPOINT_BYTES, TaskBoardEndpointRequest, TaskBoardEndpointResult,
    TaskBoardEndpointStatus, TaskBoardWorkspace,
};
use kcoder_config::SessionReadAccess;
use kcoder_types::task_board::TaskBoardScope;

impl RouterRpcJob {
    pub(super) fn read_task_board(&self, route: &AuthorizedPeerRoute) -> Result<Value> {
        let request: TaskBoardEndpointRequest =
            self.request.params().map_err(anyhow::Error::msg)?;
        request.validate().map_err(anyhow::Error::msg)?;
        let own = self.router.service.identity()?;
        let workspace = TaskBoardWorkspace {
            target_id: own.target_id,
            workspace_id: own.workspace_id,
        };
        ensure!(
            workspace == request.workspace
                && route.proof().destination.target_id == workspace.target_id
                && route.proof().destination.workspace_id == workspace.workspace_id,
            "task_board_destination_changed"
        );
        let source = &route.proof().source;
        let same_workspace = source.target_id == workspace.target_id
            && source.workspace_id == workspace.workspace_id;
        let permitted = || -> Result<bool> {
            route.verify()?;
            let access = match self.router.service.admission_settings() {
                Ok(settings) => settings.read_access,
                Err(error) if error.to_string() == "peer_message_policy_denied" => {
                    return Ok(false);
                }
                Err(error) => return Err(error),
            };
            if matches!(&request.request.scope, TaskBoardScope::CurrentWorkspace {})
                && !same_workspace
            {
                return Ok(false);
            }
            Ok(match access {
                SessionReadAccess::None => false,
                SessionReadAccess::SameProject => same_workspace,
                SessionReadAccess::SameAccount => true,
            })
        };
        let empty = |status, observed_at_ms| TaskBoardEndpointResult {
            workspace: workspace.clone(),
            status,
            observed_at_ms,
            items: Vec::new(),
        };
        let result = if !permitted()? {
            empty(TaskBoardEndpointStatus::Denied, None)
        } else {
            let binding = serde_json::to_string(&(route.proof(), &request))?;
            let verify = || route.verify();
            let principal = std::env::var("KCODER_ACCOUNT_PRINCIPAL_ID").ok();
            let cancel = tokio_util::sync::CancellationToken::new();
            let scope = || ReadScope {
                workspace: Some(&workspace),
                request: &request.request,
                excluded_source: same_workspace.then_some(request.source_thread_id.as_str()),
                only_thread_id: request.only_thread_id.as_deref(),
                account_principal: principal.as_deref(),
                binding: &binding,
                directory: &self.router.directory,
                verify: &verify,
                cancel: &cancel,
            };
            if request.verify_only {
                let current = request.verify_thread_ids.is_empty()
                    || self
                        .task_board
                        .as_ref()
                        .context("task_board_observation_uncaptured")?
                        .verify_rows(scope(), &request.verify_thread_ids)
                        .is_ok();
                if !permitted()? {
                    empty(TaskBoardEndpointStatus::Denied, None)
                } else if current {
                    empty(
                        TaskBoardEndpointStatus::Observed,
                        Some(chrono::Utc::now().timestamp_millis().max(0) as u64),
                    )
                } else {
                    empty(TaskBoardEndpointStatus::Unavailable, None)
                }
            } else {
                let observed = self
                    .task_board
                    .as_ref()
                    .context("task_board_observation_uncaptured")?
                    .observe(scope());
                if !permitted()? {
                    empty(TaskBoardEndpointStatus::Denied, None)
                } else if let Ok(observed) = observed {
                    let mut remaining = TASK_BOARD_MAX_ENDPOINT_BYTES - 4096;
                    let mut items = Vec::new();
                    let mut partial = observed.partial;
                    for item in observed.items {
                        let bytes = serde_json::to_vec(&item)?.len() + 1;
                        let Some(budget) = remaining.checked_sub(bytes) else {
                            partial = true;
                            break;
                        };
                        remaining = budget;
                        items.push(item);
                    }
                    TaskBoardEndpointResult {
                        workspace: workspace.clone(),
                        status: if partial {
                            TaskBoardEndpointStatus::Partial
                        } else {
                            TaskBoardEndpointStatus::Observed
                        },
                        observed_at_ms: Some(observed.observed_at_ms),
                        items,
                    }
                } else {
                    empty(TaskBoardEndpointStatus::Unavailable, None)
                }
            }
        };
        route.verify()?;
        result.validate(&request).map_err(anyhow::Error::msg)?;
        Ok(serde_json::to_value(result)?)
    }
}
