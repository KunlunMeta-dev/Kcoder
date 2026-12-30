use serde::{Deserialize, Serialize};

pub const CAPABILITY_SERVER_STANDALONE_IDLE_V1: &str = "serverStandaloneIdleV1";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServerResourcesParams {}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ServerIdleShutdownParams {
    pub instance_id: String,
    /// Explicitly authorized same-workspace Desktop target handover.
    #[serde(default)]
    pub workspace_handover: bool,
    /// Request an independent proof of recoverable local Studio chat ownership.
    #[serde(default)]
    pub standalone_chat: bool,
}

/// Returned only for a successful negotiated standalone chat shutdown.
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct StandaloneIdleShutdownReceipt {
    pub accepted: bool,
    pub standalone_thread_id: String,
    pub instance_id: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerResourceActivity {
    pub resident_threads: Option<usize>,
    pub running_turns: Option<usize>,
    pub terminal_sessions: Option<usize>,
    pub browser_sessions: Option<usize>,
    pub pending_service_requests: Option<usize>,
    pub history_refresh_active: Option<bool>,
    pub pending_tasks: Option<usize>,
    pub running_tasks: Option<usize>,
    pub pending_approvals: Option<usize>,
    pub pending_questions: Option<usize>,
    pub queued_followups: Option<usize>,
    pub pending_goal_continuations: Option<usize>,
    pub cached_scheduled_jobs: Option<usize>,
    pub pending_automation_requests: Option<usize>,
    pub automation_subscribed: Option<bool>,
    pub registered_background_jobs: Option<usize>,
    pub background_cancellation_markers: Option<usize>,
    pub registered_prefires: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerResourcesResult {
    pub process_id: u32,
    pub instance_id: String,
    pub sampled_at_ms: u64,
    pub resident_bytes: Option<u64>,
    pub memory_source: String,
    pub includes_children: bool,
    /// False means the observation cannot authorize process reclamation.
    pub activity_complete: bool,
    pub reclaimable: Option<bool>,
    #[serde(default)]
    pub activity: ServerResourceActivity,
}
