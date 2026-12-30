//! Author-controlled, time-limited references to original accepted reports.
use super::valid_title;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "snake_case")]
pub enum TeamAudience {
    Personal,
    Project,
    Team,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TeamShareSpec {
    pub audience: TeamAudience,
    pub topic: String,
    pub version: String,
    pub days: u32,
}
impl TeamShareSpec {
    pub fn valid(&self) -> bool {
        (1..=30).contains(&self.days)
            && self.topic.len() <= 192
            && self.topic.trim() == self.topic
            && valid_title(&self.topic)
            && self.version.len() <= 64
            && self.version.trim() == self.version
            && valid_title(&self.version)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TeamCitation {
    pub id: String,
    pub graph_id: String,
    pub source_revision: u64,
    pub work_id: String,
    pub thread_id: String,
    pub node_id: String,
    pub attempt_id: String,
    pub result_id: String,
    pub author: String,
    pub granted_at: u64,
    pub expires_at: u64,
    pub spec: TeamShareSpec,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TeamKnowledgeHit {
    pub citation: TeamCitation,
    pub text: String,
    pub conflicting: bool,
}
