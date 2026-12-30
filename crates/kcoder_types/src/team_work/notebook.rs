//! Project notes and explicit source selections. Membership and authorship
//! are derived by the host, never supplied in a mutation.
use crate::knowledge_hub::KnowledgeHubSessionScope;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum TeamNoteKind {
    Material,
    Decision,
    Interface,
    Progress,
    Risk,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamNote {
    pub id: String,
    pub kind: TeamNoteKind,
    pub title: String,
    pub body: String,
    pub author_node_id: Option<String>,
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamNotebookSources {
    pub member_read: bool,
    pub member_write: bool,
    pub published: bool,
    pub wiki_libraries: Vec<String>,
    pub server_scopes: Vec<KnowledgeHubSessionScope>,
}

impl Default for TeamNotebookSources {
    fn default() -> Self {
        Self {
            member_read: true,
            member_write: true,
            published: false,
            wiki_libraries: Vec::new(),
            server_scopes: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum TeamNotebookChange {
    Add {
        kind: TeamNoteKind,
        title: String,
        body: String,
    },
    Remove {
        id: String,
    },
    Configure {
        sources: TeamNotebookSources,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamNotebookPage {
    pub graph_id: String,
    pub graph_revision: u64,
    pub revision: u64,
    pub sources: TeamNotebookSources,
    pub notes: Vec<TeamNote>,
    pub request_id: Option<String>,
}
