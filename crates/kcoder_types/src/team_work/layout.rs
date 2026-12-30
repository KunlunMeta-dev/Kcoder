//! Execution directories are user-confirmed scheduling inputs, never paths to an arbitrary checkout.
use super::{TeamNode, valid_id};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum TeamWorkspaceMode {
    Protected,
    Worktree,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamWorkspaceAccess {
    pub node_id: String,
    pub read_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub directory: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamWorkspaceLayout {
    pub mode: TeamWorkspaceMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_commit: Option<String>,
    pub members: Vec<TeamWorkspaceAccess>,
}

impl TeamWorkspaceLayout {
    pub fn valid(&self, nodes: &[TeamNode]) -> bool {
        if self.members.len() != nodes.len()
            || nodes.is_empty()
            || !match (&self.mode, &self.base_commit) {
                (TeamWorkspaceMode::Worktree, Some(oid)) => {
                    matches!(oid.len(), 40 | 64) && oid.bytes().all(|c| c.is_ascii_hexdigit())
                }
                (TeamWorkspaceMode::Protected, None) => true,
                _ => false,
            }
        {
            return false;
        }
        let mut seen = BTreeSet::new();
        self.members.iter().all(|m| {
            valid_id(&m.node_id)
                && seen.insert(&m.node_id)
                && nodes.iter().any(|n| n.node_id == m.node_id)
                && m.directory.as_deref().is_none_or(|s| {
                    self.mode == TeamWorkspaceMode::Protected
                        && !s.is_empty()
                        && s.len() <= 1024
                        && !s.contains([':', '\\'])
                        && s.split('/').all(|p| {
                            !p.is_empty()
                                && !p.ends_with('.')
                                && !p.eq_ignore_ascii_case(".git")
                                && p.trim() == p
                                && !p.chars().any(char::is_control)
                        })
                })
        })
    }
    pub fn member(&self, node: &str) -> Option<&TeamWorkspaceAccess> {
        self.members.iter().find(|m| m.node_id == node)
    }
    pub fn conflicts(&self, left: &str, right: &str) -> bool {
        let (Some(a), Some(b)) = (self.member(left), self.member(right)) else {
            return true;
        };
        self.mode == TeamWorkspaceMode::Protected && a.overlaps(b)
    }
}

impl TeamWorkspaceAccess {
    /// Compare two approved scopes, including members of different projects.
    pub fn overlaps(&self, other: &Self) -> bool {
        if self.read_only && other.read_only {
            return false;
        }
        let (Some(a), Some(b)) = (&self.directory, &other.directory) else {
            return true;
        };
        // Favour a false conflict on case-sensitive file systems over a race.
        a.to_lowercase()
            .split('/')
            .zip(b.to_lowercase().split('/'))
            .all(|(x, y)| x == y)
    }
}

/// A cancellation locator, never authority to start a turn or inspect members.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamProjectOverviewRun {
    pub graph_id: String,
    pub graph_revision: u64,
    pub run_id: String,
    pub state: String,
    pub can_stop: bool,
}

#[test]
fn overlapping_directories_serialize_without_collapsing_sibling_names() {
    let mut layout = TeamWorkspaceLayout {
        mode: TeamWorkspaceMode::Protected,
        base_commit: None,
        members: ["代码", "代码/src", "代码2", "目录", "目录"]
            .into_iter()
            .enumerate()
            .map(|(i, path)| TeamWorkspaceAccess {
                node_id: i.to_string(),
                directory: Some(path.into()),
                read_only: i > 2,
            })
            .collect(),
    };
    assert!(layout.conflicts("0", "1"));
    assert!(!layout.conflicts("1", "2"));
    assert!(!layout.conflicts("3", "4"));
    layout.members[0].directory = None;
    assert!(layout.conflicts("0", "4"));
    let nodes: Vec<TeamNode> = layout
        .members
        .iter()
        .map(|m| TeamNode {
            node_id: m.node_id.clone(),
            work_id: m.node_id.clone(),
            source_thread_id: m.node_id.clone(),
            title: None,
            scope_ref: None,
            priority: None,
            expert: None,
            depends_on: vec![],
        })
        .collect();
    assert!(layout.valid(&nodes));
    for bad in [
        "../sibling",
        "/abs",
        "work/./file",
        "dir/.git",
        "a//b",
        "z:folder",
        "x\\y",
    ] {
        layout.members[1].directory = Some(bad.into());
        assert!(!layout.valid(&nodes));
    }
}
