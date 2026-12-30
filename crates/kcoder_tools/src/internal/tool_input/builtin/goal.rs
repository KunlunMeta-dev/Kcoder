use schemars::JsonSchema;
use serde::Deserialize;

#[derive(Debug, Deserialize, JsonSchema)]
pub struct GetGoalInput {}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct CreateGoalInput {
    /// Explicit user objective.
    pub objective: String,
    /// Positive budget. Omit unless user-specified.
    pub token_budget: Option<u64>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct UpdateGoalInput {
    /// Final verdict.
    pub status: GoalToolStatus,
    /// Concrete reason required for blocked.
    #[serde(default)]
    pub reason: Option<String>,
    /// Stable 1–128 ASCII letters/digits or . _ : - across turns. Defaults to trimmed reason.
    #[serde(default)]
    pub blocker_id: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum GoalToolStatus {
    Complete,
    Blocked,
}

builtin_input!(GetGoalInput, CreateGoalInput, UpdateGoalInput);
