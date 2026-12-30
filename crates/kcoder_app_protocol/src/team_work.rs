//! Local coordination RPC. Scope and execution authority are never client fields.
pub use kcoder_types::team_work::capacity::TeamCapacityView;
pub use kcoder_types::team_work::feedback::{
    TeamFeedbackAssignment, TeamFeedbackDecision, TeamFeedbackRecord, TeamFeedbackSpec,
};
pub use kcoder_types::team_work::integration::*;
pub use kcoder_types::team_work::layout::{
    TeamProjectOverviewRun, TeamWorkspaceAccess, TeamWorkspaceLayout, TeamWorkspaceMode,
};
pub use kcoder_types::team_work::library::{
    TeamAudience, TeamCitation, TeamKnowledgeHit, TeamShareSpec,
};
pub use kcoder_types::team_work::notebook::{TeamNotebookChange, TeamNotebookPage};
pub use kcoder_types::team_work::verification::{TeamCheckStatus, TeamWorkspaceRule};
pub use kcoder_types::team_work::{TeamArtifact, TeamAttempt, TeamGraph, TeamNode, TeamOperation};
use serde::{Deserialize, Serialize};

/// Change hints are scoped to the original host connection and are never
/// execution receipts. Re-read the authorized graph to resolve any revision.
pub const EVENTS: &str = "teamWorkEventsV1";
pub const EXECUTION: &str = "teamWorkExecutionV1";
pub const CHANGED: &str = "team/changed";
pub const EXECUTOR: &str = "teamWorkExecutorV1";
pub const CAPACITY: &str = "teamWorkCapacityV1";
pub const INTEGRATION: &str = "teamWorkIntegrationV1";
pub const RETENTION: &str = "teamWorkRetentionV1";
pub const SITE: &str = "teamWorkSiteV1";
pub const POLICY: &str = "teamWorkPolicyV1";
pub const READ: &str = "teamWorkReadV1";
pub const SUGGEST: &str = "teamWorkSuggestV1";
pub const PLAN: &str = "teamWorkPlanV1";
/// Bind a new persistent thread to a project task without a model turn.
pub const CREATE_WORK: &str = "teamWorkCreateV1";
/// Studio drafts can reserve a member without allocating a conversation.
pub const DEFERRED_MEMBERS: &str = "teamWorkDeferredMembersV1";
pub const RUN: &str = "teamWorkRunV1";
pub const PREPARE: &str = "teamWorkPrepareV1";
pub const KNOWLEDGE: &str = "teamWorkKnowledgeV1";
pub const LIBRARY: &str = "teamWorkLibraryV1";
pub const NOTEBOOK: &str = "teamWorkNotebookV1";
pub const FEEDBACK: &str = "teamWorkFeedbackV1";
pub const REVIEW: &str = "teamWorkReviewV1";
pub const ARTIFACT_READ: &str = "teamArtifactReadV1";
pub const REPORT_POLICY: &str = "teamWorkReportPolicyV1";
pub const REPORT_RECOVERY: &str = "teamWorkReportRecoveryV1";
pub const PROJECT_OVERVIEW: &str = "teamProjectOverviewV1";
pub const RUN_REVISION: &str = "teamRunRevisionV1";
pub const PROJECT_LIFECYCLE: &str = "teamProjectLifecycleV1";
pub const VERIFY_RUN: &str = "teamRunVerificationV1";
pub const LAYOUT: &str = "teamWorkspaceLayoutV1";
pub const RUN_V2: &str = "teamRunV2";
/// Explicitly authorized completion of the original Work. Ordinary approval
/// remains project-local for all clients, including clients requesting this.
pub const COMPLETE: &str = "teamWorkCompletionV1";
pub const APPROVE_AND_COMPLETE: &str = "approve_and_complete";
pub fn capability(method: &str) -> Option<&'static str> {
    Some(match method {
        "team/project/overview" => PROJECT_OVERVIEW,
        "team/project/archive" | "team/project/listArchived" => PROJECT_LIFECYCLE,
        "team/run/preview" | "team/run/diff" | "team/run/apply" | "team/run/reconcile" => LAYOUT,
        "team/run/read" | "team/run/start" | "team/run/control" => RUN_V2,
        "team/capacity/read" => CAPACITY,
        "team/integration/retain" => RETENTION,
        "team/list" | "team/read" | "team/attempts" | "team/operation/read" => READ,
        "team/integration/read"
        | "team/integration/preview"
        | "team/integration/check"
        | "team/integration/feedback"
        | "team/integration/accept" => INTEGRATION,
        "team/executor/read" => EXECUTOR,
        "team/site/read" | "team/site/take" | "team/site/return" => SITE,
        "team/plan/suggest" => SUGGEST,
        "team/work/create" => CREATE_WORK,
        "team/plan/save" | "team/plan/validate" => PLAN,
        "team/start" | "team/control" | "team/retry" => RUN,
        "team/review/record" | "team/result/read" => REVIEW,
        "team/artifact/read" => ARTIFACT_READ,
        "team/knowledge/read" | "team/knowledge/set" => KNOWLEDGE,
        "team/library/read" | "team/library/save" => LIBRARY,
        "team/notebook/read" | "team/notebook/update" => NOTEBOOK,
        "team/feedback/assign" | "team/feedback/read" | "team/feedback/review" => FEEDBACK,
        _ => return None,
    })
}
macro_rules! wire {
    ($name:ident, $($(#[$attr:meta])* $k:ident:$v:ty),+)=> {
        #[derive(Debug,Clone,Serialize,Deserialize)]
        #[serde(rename_all="camelCase",deny_unknown_fields)]
        #[cfg_attr(feature="json-schema", derive(schemars::JsonSchema))]
        pub struct $name {$($(#[$attr])* pub $k:$v),+}
    };
}
wire!(TeamRoot,thread_id:String,work_id:String);
wire!(TeamCreateWork,thread_id:String,work_id:String,request_id:String,title:String);
wire!(TeamChanged,thread_id:String,work_id:String,graph_id:String,graph_revision:u64);
wire!(TeamProjectArchiveList,thread_id:String,work_id:String);
wire!(TeamProjectArchive,thread_id:String,work_id:String,request_id:String,archived:bool,confirmed:bool);
wire!(TeamProjectArchiveResult,thread_id:String,work_id:String,archived:bool);
wire!(TeamProjectArchivePage,archived_work_ids:Vec<String>,restricted_work_ids:Vec<String>);
wire!(TeamProjectOverviewRequest,thread_id:String,work_id:String,projects:Vec<TeamRoot>);
wire!(TeamProjectOverview,thread_id:String,work_id:String,mode:String,completed:u32,total:u32,
    running:u32,attention:u32,active:bool,updated_at_ms:Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")] run:Option<TeamProjectOverviewRun>);
wire!(TeamProjectOverviewPage,items:Vec<TeamProjectOverview>);
wire!(TeamWorkspaceStart,thread_id:String,work_id:String,graph_id:String,graph_revision:u64,
    request_id:String,confirmed:bool,english:bool,strict:bool,revision_guard:Option<bool>,verification:Option<Vec<TeamWorkspaceRule>>,layout:Option<TeamWorkspaceLayout>);
wire!(TeamWorkspaceControl,thread_id:String,work_id:String,graph_id:String,graph_revision:u64,
    request_id:String,action:String,confirmed:bool,run_id:String,expected_run_revision:Option<String>,layout:Option<TeamWorkspaceLayout>);
wire!(TeamWorkspaceEvidence,file:Option<String>,command:Option<String>,status:TeamCheckStatus,digest:Option<String>,exit_code:Option<i32>);
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct TeamWorkspaceMember {
    pub node_id: String,
    pub thread_id: Option<String>,
    pub state: String,
    pub turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification: Option<TeamWorkspaceEvidence>,
    /// Gateway-only hint. The original member retains the actual prompt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interaction: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct TeamWorkspaceStatus {
    pub graph_id: String,
    pub graph_revision: u64,
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_required: Option<bool>,
    pub state: String,
    pub scheduled: bool,
    pub can_start: bool,
    pub can_stop: bool,
    pub strict: bool,
    pub members: Vec<TeamWorkspaceMember>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<TeamWorkspaceLayout>,
}
wire!(TeamWorkspacePreview,graph_id:String,graph_revision:u64,git:bool,dirty:bool,base_commit:Option<String>,path_too_long:Option<bool>);
wire!(TeamWorkspaceInspect,thread_id:String,work_id:String,graph_id:String,graph_revision:u64,run_id:String,node_id:String);
wire!(TeamWorkspaceApply,thread_id:String,work_id:String,graph_id:String,graph_revision:u64,run_id:String,node_id:String,request_id:String,digest:String,confirmed:bool);
wire!(TeamWorkspaceChanges,graph_id:String,graph_revision:u64,run_id:String,node_id:String,
    path:String,branch:String,base_commit:String,head:String,files:Vec<String>,patch:String,digest:String,
    state:String,applied_by:Option<String>);
wire!(TeamRead,thread_id:String,work_id:String,graph_id:String);
wire!(TeamNotebookRead,thread_id:String,work_id:String,graph_id:String,graph_revision:u64);
wire!(TeamNotebookUpdate,thread_id:String,work_id:String,graph_id:String,graph_revision:u64,
    revision:u64,request_id:String,change:TeamNotebookChange);
wire!(TeamFeedbackAssign,thread_id:String,work_id:String,graph_id:String,graph_revision:u64,request_id:String,spec:TeamFeedbackSpec);
wire!(TeamFeedbackReview,thread_id:String,work_id:String,graph_id:String,graph_revision:u64,request_id:String,result_id:String,head:String,decision:String,signature:String);
wire!(TeamFeedbackView,graph_id:String,graph_revision:u64,record:TeamFeedbackRecord,head:Option<String>,challenge:Option<String>,current:bool);
// A Gateway-only Linux SSH check. The server resolves all physical addresses
// and derives assignment identity from the authenticated target and graph.
wire!(TeamPeerRequest,thread_id:String,work_id:String,graph_id:String,graph_revision:u64,
    action:String,request_id:String,ticket:Option<String>);
wire!(TeamPeerView,graph_id:String,graph_revision:u64,request_id:String,target_id:String,worker_id:String,
    platform:String,epoch:u64,artifact:String,connection:String,available_slots:Option<u32>,expires_at:Option<u64>,
    registration:Option<u64>,assignment_id:String,generation:u32,control_epoch:u64,paused:bool,
    state:String,target_state:Option<String>,recovery:String,starts:Option<u32>,units:u32,
    available:u32,actual:Option<u32>,order:Vec<u32>,receipt:Option<String>,
    actions:Vec<String>,ticket:Option<String>);
// Gateway-only assignment. A ticket confirms a single server-selected
// placement. No host, file name, command, cost or identity is a client input.
wire!(TeamAssignmentRequest,thread_id:String,work_id:String,graph_id:String,graph_revision:u64,
    node_id:String,task:String,action:String,request_id:String,ticket:Option<String>);
wire!(TeamAssignmentSummary,files:u32,bytes:u32,lines:u32,words:u32,valid:u32,invalid:u32);
wire!(TeamAssignmentView,graph_id:String,graph_revision:u64,request_id:String,node_id:String,task:String,
    assignment_id:String,target_id:String,worker_id:String,workspace:String,account:String,artifact:String,
    connection:String,state:String,reason:String,lease_until:Option<u64>,available:u32,queued:u32,
    slots:u32,idle:u32,failed:u32,held:u32,starts:Option<u32>,actual:Option<u32>,cost_micros:Option<u64>,
    receipt:Option<String>,summary:Option<TeamAssignmentSummary>,actions:Vec<String>,ticket:Option<String>);
wire!(TeamValidate,thread_id:String,work_id:String,nodes:Vec<TeamNode>);
wire!(TeamReadOperation,thread_id:String,work_id:String,method:String,request_id:String);
wire!(TeamSave,thread_id:String,work_id:String,request_id:String,graph_id:Option<String>,graph_revision:Option<u64>,title:String,nodes:Vec<TeamNode>);
wire!(TeamStart,thread_id:String,work_id:String,request_id:String,graph_id:String,graph_revision:u64,executor_token:Option<String>,report_recovery:Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")] strict:Option<bool>);
wire!(TeamControl,thread_id:String,work_id:String,request_id:String,graph_id:String,graph_revision:u64,action:String,executor_token:Option<String>,report_recovery:Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")] strict:Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")] report_basis:Option<String>);
wire!(TeamRetry,thread_id:String,work_id:String,request_id:String,graph_id:String,graph_revision:u64,node_id:String,attempt_id:String,executor_token:Option<String>,report_recovery:Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")] strict:Option<bool>);
wire!(TeamReview,thread_id:String,work_id:String,request_id:String,graph_id:String,graph_revision:u64,result_id:String,action:String);
wire!(TeamOutput,node_id:String,attempt_id:String,text:String);
wire!(TeamArtifactRead,thread_id:String,work_id:String,graph_id:String,graph_revision:u64,
    node_id:String,attempt_id:String,generation:u32,expected_sha256:Option<String>);

wire!(TeamKnowledge,thread_id:String,work_id:String,request_id:String,graph_id:String,graph_revision:u64,result_id:String,node_id:String,action:String);
wire!(TeamLibraryRead,thread_id:String,work_id:String,graph_id:String,graph_revision:u64,
    audience:TeamAudience,query:String,evidence_id:Option<String>);
wire!(TeamLibrarySave,thread_id:String,work_id:String,graph_id:String,graph_revision:u64,request_id:String,result_id:String,
    node_id:String,attempt_id:String,spec:TeamShareSpec);
wire!(TeamLibraryPage,graph_id:String,graph_revision:u64,audience:TeamAudience,evidence_id:Option<String>,
    partial:bool,hits:Vec<TeamKnowledgeHit>);

wire!(TeamSuggest,thread_id:String,work_id:String,request_id:String,title:String,nodes:Vec<TeamNode>);

// An address can name the current checkout or a host-owned managed worktree.
// Paths, command text, cache directories and test ports are not caller fields.
wire!(TeamSiteRead,thread_id:String,work_id:String,graph_id:String,graph_revision:u64,node_id:String,attempt_id:String,worktree_id:String);
wire!(TeamSiteChange,thread_id:String,work_id:String,graph_id:String,graph_revision:u64,node_id:String,attempt_id:String,worktree_id:String,request_id:String,expected_token:String);
wire!(TeamSiteOption,worktree_id:String,label:String);
wire!(TeamSiteVisit,node_id:String,attempt_id:String,worktree_id:String,request_id:String,changed:Option<bool>);
wire!(TeamSiteView,graph_id:String,graph_revision:u64,node_id:String,attempt_id:String,worktree_id:String,
    options:Vec<TeamSiteOption>,history:Vec<TeamSiteVisit>,branch:String,head:String,base_commit:Option<String>,
    token:String,dirty:bool,files:Vec<String>,diff:String,truncated:bool);

// Only public model labels and an opaque, revision-bound confirmation are
// projected. Never include the endpoint, process arguments or token file.
wire!(TeamExecutorModel,node_id:String,provider:String,model:String);
wire!(TeamExecutorView,graph_id:String,graph_revision:u64,program:String,platform:String,status:String,
    session_resume:bool,tools:bool,models:Vec<TeamExecutorModel>,token:Option<String>);

wire!(TeamIntegrationPreview,thread_id:String,work_id:String,graph_id:String,graph_revision:u64,sources:Vec<TeamIntegrationSource>);
wire!(TeamIntegrationRun,thread_id:String,work_id:String,graph_id:String,graph_revision:u64,sources:Vec<TeamIntegrationSource>,request_id:String,candidate_id:String);
wire!(TeamIntegrationApprove,thread_id:String,work_id:String,graph_id:String,graph_revision:u64,request_id:String,candidate_id:String,check_request_id:String);
wire!(TeamIntegrationRetain,thread_id:String,work_id:String,graph_id:String,graph_revision:u64,request_id:String,
    candidate_id:String,check_request_id:String,approval_id:String,token:String);
wire!(TeamIntegrationFeedback,thread_id:String,work_id:String,graph_id:String,graph_revision:u64,request_id:String,candidate_id:String,check_request_id:String,attempt_id:String,path:String,line:u32,text:String);
