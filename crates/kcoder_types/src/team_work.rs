//! Bounded local work graph. All identity checks still belong to the host.
pub mod capacity;
pub mod feedback;
pub mod integration;
pub mod layout;
pub mod library;
pub mod notebook;
pub mod verification;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
/// Generation and UTF-8 storage limits for one completed team report.
pub const MAX_REPORT_TOKENS: u32 = 8_192;
pub const MAX_REPORT_BYTES: usize = 64 * 1024;
/// Include the metadata and JSON escaping of all permitted predecessors.
pub const MAX_REPORT_ASSIGNMENT_BYTES: usize = 16 * 1024 * 1024;

pub const MAX_NODES: usize = 32;
pub const MAX_EDGES: usize = 128;
pub const MAX_ATTEMPTS: usize = 96;
pub fn valid_id(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}
pub fn valid_title(s: &str) -> bool {
    !s.trim().is_empty() && s.len() <= 512 && !s.chars().any(char::is_control)
}

/// A priority only orders ready work. It never bypasses a prerequisite.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum TeamPriority {
    Low,
    #[default]
    Normal,
    High,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamNode {
    pub node_id: String,
    pub source_thread_id: String,
    pub work_id: String,
    pub depends_on: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<TeamPriority>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expert: Option<crate::agent_definition::AgentDefinitionRef>,
}

impl TeamNode {
    /// An unbound Studio task. Its reservation is not a conversation address.
    pub fn is_reserved_member(&self) -> bool {
        self.scope_ref.as_deref() == Some("prepare")
            && self.work_id.strip_prefix("slot-") == Some(self.node_id.as_str())
            && self.source_thread_id == self.work_id
            && self.title.as_deref().is_some_and(valid_title)
    }
}

/// Readiness may only be derived from an accepted acyclic graph. Never use
/// user supplied order to break ties or treat missing dependencies as ready.
pub fn validate_graph(nodes: &[TeamNode]) -> Result<Vec<String>, &'static str> {
    if nodes.is_empty()
        || nodes.len() > MAX_NODES
        || nodes.iter().map(|n| n.depends_on.len()).sum::<usize>() > MAX_EDGES
    {
        return Err("graph_size");
    }
    let mut pending = BTreeMap::new();
    let mut sources = BTreeSet::new();
    let mut sessions = BTreeSet::new();
    let mut priorities = BTreeMap::new();
    for node in nodes {
        if !valid_id(&node.node_id)
            || !valid_id(&node.work_id)
            || !valid_id(&node.source_thread_id)
            || (node.scope_ref.as_deref() == Some("prepare") && node.title.is_none())
            || node.expert.as_ref().is_some_and(|e| !e.is_valid())
            || node.title.as_deref().is_some_and(|s| !valid_title(s))
            || node.scope_ref.as_deref().is_some_and(|s| !valid_id(s))
        {
            return Err("invalid_node");
        }
        priorities.insert(&node.node_id, node.priority.unwrap_or_default());
        if !sessions.insert(&node.source_thread_id)
            || !sources.insert((node.scope_ref.as_deref(), &node.work_id))
            || pending
                .insert(
                    node.node_id.clone(),
                    node.depends_on.iter().cloned().collect::<BTreeSet<_>>(),
                )
                .is_some()
        {
            return Err("duplicate_node");
        }
    }
    for n in nodes {
        if pending[&n.node_id].len() != n.depends_on.len()
            || n.depends_on
                .iter()
                .any(|key| !pending.contains_key(key) || key == &n.node_id)
        {
            return Err("invalid_dependency");
        }
    }
    let mut order = Vec::new();
    while !pending.is_empty() {
        let next = pending
            .iter()
            .filter(|(_, deps)| deps.is_empty())
            .min_by_key(|(key, _)| (std::cmp::Reverse(priorities[key]), *key))
            .map(|(key, _)| key.clone())
            .ok_or("dependency_cycle")?;
        pending.remove(&next);
        for deps in pending.values_mut() {
            deps.remove(&next);
        }
        order.push(next);
    }
    Ok(order)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum TeamGraphState {
    Draft,
    Running,
    Paused,
    Stopped,
    WaitingReview,
    Completed,
    Failed,
    NeedsReconciliation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum TeamAttemptState {
    Reserved,
    Starting,
    Running,
    Reported,
    Verified,
    Failed,
    Cancelled,
    Uncertain,
    Superseded,
}

/// A bounded observation of a lost result, never an authorization to retry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum TeamUncertainty {
    Deadline,
    StreamInterrupted,
    ProviderError,
    InvalidOutput,
    HostInterrupted,
    Cancelled,
    CleanupUnconfirmed,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamAttempt {
    pub node_id: String,
    pub attempt_id: String,
    pub generation: u32,
    pub state: TeamAttemptState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution: Option<TeamExecution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uncertainty: Option<TeamUncertainty>,
    /// Negotiated projection only. This is never a retry authorization.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report_failure: Option<TeamReportFailure>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum TeamReportFailure {
    Truncated,
    Empty,
    ToolRequest,
    OutputTooLarge,
    AssignmentTooLarge,
    InvalidContent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum TeamArtifactIntegrity {
    Verified,
    Legacy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum TeamArtifactReview {
    Unreviewed,
    Rejected,
    Approved,
}

/// A single observation carries neither a result identifier nor a write receipt.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamArtifact {
    pub node_id: String,
    pub attempt_id: String,
    pub generation: u32,
    pub text: String,
    pub sha256: String,
    pub review: TeamArtifactReview,
    pub integrity: TeamArtifactIntegrity,
}

/// An observation of one terminal turn. A session hash is a source
/// reference only and cannot be used to adopt or resume that session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamExecution {
    pub adapter: TeamAdapter,
    pub model: String,
    pub source_digest: String,
    pub sequence: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<TeamTokenUsage>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum TeamAdapter {
    Codex,
    Claude,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamTokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
}

impl TeamExecution {
    pub fn valid_model(model: &str) -> bool {
        (1..=128).contains(&model.len())
            && model.as_bytes()[0].is_ascii_alphanumeric()
            && model
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'/' | b':'))
    }

    pub fn is_valid(&self) -> bool {
        Self::valid_model(&self.model)
            && self.source_digest.len() == 64
            && self.source_digest.bytes().all(|b| b.is_ascii_hexdigit())
            && matches!(
                (self.adapter, self.sequence),
                (TeamAdapter::Codex, 4..=4096) | (TeamAdapter::Claude, 1)
            )
            && self.usage.as_ref().is_none_or(|u| {
                u.input_tokens <= 9_007_199_254_740_991
                    && (1..=9_007_199_254_740_991).contains(&u.output_tokens)
            })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamGraph {
    pub graph_id: String,
    pub graph_revision: u64,
    pub thread_id: String,
    pub work_id: String,
    pub title: String,
    pub nodes: Vec<TeamNode>,
    pub state: TeamGraphState,
    pub attempts: Vec<TeamAttempt>,
    /// Fixed at report admission. An absent flag denotes the legacy policy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strict: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_id: Option<String>,
    /// Negotiated projection of the ledger's durable stop intent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_requested: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamOperation {
    pub method: String,
    pub request_id: String,
    pub graph_id: String,
    pub state: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    fn node(name: &str, deps: &[&str]) -> TeamNode {
        TeamNode {
            node_id: name.into(),
            source_thread_id: format!("thread-{name}"),
            work_id: format!("work-{name}"),
            title: None,
            scope_ref: None,
            priority: None,
            expert: None,
            depends_on: deps.iter().map(|s| s.to_string()).collect(),
        }
    }
    #[test]
    fn team_graph_finds_stable_order_and_rejects_unsafe_drafts() {
        let a = node("a", &[]);
        let b = node("b", &[]);
        let c = node("c", &["a", "b"]);
        assert_eq!(
            validate_graph(&[c.clone(), b.clone(), a.clone()]).unwrap(),
            ["a", "b", "c"]
        );
        for bad in [
            vec![],
            vec![a.clone(), a.clone()],
            vec![c.clone(), b],
            vec![node("a", &["b"]), node("b", &["a"])],
            vec![node("a", &["a"])],
            vec![a.clone(), node("b", &["a", "a"])],
            vec![node("a/b", &[])],
            vec![
                a.clone(),
                TeamNode {
                    node_id: "z".into(),
                    ..a
                },
            ],
        ] {
            assert!(validate_graph(&bad).is_err(), "{bad:?}");
        }
        let mut nodes = (0..32)
            .map(|i| node(&format!("n{i}"), &[]))
            .collect::<Vec<_>>();
        assert!(validate_graph(&nodes).is_ok());
        nodes.push(node("over", &[]));
        assert!(validate_graph(&nodes).is_err());
    }
}

#[cfg(test)]
mod draft_policy_tests {
    use super::*;
    use serde_json::json;
    fn spec(key: &str) -> serde_json::Value {
        json!({"nodeId":key,"sourceThreadId":key,"workId":key,"dependsOn":[]})
    }
    #[test]
    fn a_session_cannot_fill_two_roles_and_an_empty_session_requires_instructions() {
        let a = spec("a");
        let mut b = spec("b");
        b["sourceThreadId"] = json!("a");
        let both: Vec<TeamNode> = serde_json::from_value(json!([a, b])).unwrap();
        assert!(validate_graph(&both).is_err());
        let mut fresh = spec("empty");
        fresh["scopeRef"] = json!("prepare");
        let nodes: Vec<TeamNode> = serde_json::from_value(json!([fresh])).unwrap();
        assert!(validate_graph(&nodes).is_err());
    }
    #[test]
    fn only_eligible_nodes_can_be_promoted_by_a_pinned_policy() {
        let mut last = spec("a");
        last["priority"] = json!("high");
        last["dependsOn"] = json!(["c"]);
        let mut urgent = spec("z");
        urgent["priority"] = json!("high");
        urgent["expert"] = json!({"id":"auditor","version":"v2","definitionSha256":"c".repeat(64)});
        let plans = json!([spec("c"), spec("b"), last, urgent]);
        let nodes: Vec<TeamNode> = serde_json::from_value(plans.clone()).unwrap();
        assert_eq!(validate_graph(&nodes).unwrap(), ["z", "b", "c", "a"]);
        assert_eq!(serde_json::to_value(&nodes).unwrap(), plans);
        let mut no_digest = plans;
        no_digest[3]["expert"]["definitionSha256"] = json!("stale");
        assert!(
            validate_graph(&serde_json::from_value::<Vec<TeamNode>>(no_digest).unwrap()).is_err()
        );
    }
}
