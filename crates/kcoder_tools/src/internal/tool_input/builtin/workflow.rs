use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::Value;
use std::path::PathBuf;

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct WorkflowInput {
    /// QuickJS body. With args_json set to '{"n":7}', use return args.n * 2. Do not use input.n.
    #[serde(default)]
    pub script: Option<String>,
    /// .kcoder/workflows/<name>.js
    #[serde(default)]
    pub name: Option<String>,
    /// JS path relative to session cwd.
    #[serde(default)]
    pub script_path: Option<PathBuf>,
    /// Retry run_id with compatible checkpoints. Omit args and limits to inherit. Resupply unrecorded limits.
    #[serde(default)]
    pub resume: Option<String>,
    /// Prior run_id for compatible nodes. Requires definition_id and version. Inherits omitted args/limits.
    #[serde(default)]
    pub reuse_from_run: Option<String>,
    /// Saved graph id.
    #[serde(default)]
    pub definition_id: Option<String>,
    /// Explicit savedVersion.
    #[serde(default)]
    pub version: Option<u64>,
    /// Native JSON. Omit with args_json.
    #[serde(default)]
    pub args: Value,
    /// JSON text parsed once, up to 128 KiB. Prefer for objects/arrays. Root array becomes args itself. For args.items pass {"items":[...]}.
    #[serde(default)]
    pub args_json: Option<String>,
    /// Finite configured-check case for a pinned graph: id, requiredCheckNodes, optional expectedSkippedNodes. Verdicts come only from actual checks.
    #[serde(default)]
    pub verification_scenario: Option<Value>,
    /// JSON text instead of verification_scenario.
    #[serde(default)]
    pub verification_scenario_json: Option<String>,
    /// Concurrent agents, 1–4.
    #[serde(default)]
    pub max_concurrency: Option<usize>,
    /// Turns per agent, 1–100. New runs default to 60.
    #[serde(default)]
    pub max_agent_turns: Option<usize>,
    /// Total seconds, 1–86400.
    #[serde(default)]
    pub timeout_seconds: Option<u64>,
    /// Background task label.
    #[serde(default)]
    pub description: Option<String>,
}

builtin_input!(WorkflowInput);
