//! Versioned personal Wiki records shared by the domain service and protocol.
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeLibrary {
    pub revision: u64,
    pub id: String,
    pub name: String,
    pub purpose: String,
    pub archived: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purge_after_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub purge_pending: bool,
}

fn is_false(value: &bool) -> bool {
    !value
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KnowledgePageKind {
    Overview,
    Source,
    Concept,
    Entity,
    Synthesis,
    Query,
    /// A transferable procedure: when to use it, prerequisites, ordered steps,
    /// verification and failure handling.
    Method,
    /// Subjects compared on the same evidence-supported dimensions.
    Comparison,
}

impl KnowledgePageKind {
    /// Pages that organize source knowledge. Source and overview pages are
    /// host-authored extracts and navigation, never topic organization.
    pub fn is_topic(&self) -> bool {
        !matches!(self, Self::Overview | Self::Source)
    }
}

/// Retrieval metadata of a page revision. Empty metadata is never serialized,
/// so revisions and archives without it keep their prior byte form.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgePageMeta {
    /// One sentence naming the subject and one concrete detail of the page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Short topic tags used for navigation and lexical retrieval.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    /// Other names of the subject (abbreviations, translations, former names).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<String>,
}

impl KnowledgePageMeta {
    pub const MAX_DESCRIPTION_CHARACTERS: usize = 300;
    pub const MAX_TAGS: usize = 8;
    pub const MAX_TAG_CHARACTERS: usize = 40;
    pub const MAX_ALIASES: usize = 8;
    pub const MAX_ALIAS_CHARACTERS: usize = 120;

    pub fn is_empty(&self) -> bool {
        self.description.is_none() && self.tags.is_empty() && self.aliases.is_empty()
    }

    /// The first violated bound, as a stable diagnostic code.
    pub fn bounds_error(&self) -> Option<&'static str> {
        if let Some(description) = &self.description
            && (description.trim().is_empty()
                || description.contains('\n')
                || description.chars().count() > Self::MAX_DESCRIPTION_CHARACTERS)
        {
            return Some("wiki_page_description_bounds");
        }
        let item_ok = |item: &String, max: usize| {
            !item.trim().is_empty() && !item.contains('\n') && item.chars().count() <= max
        };
        if self.tags.len() > Self::MAX_TAGS
            || !self
                .tags
                .iter()
                .all(|tag| item_ok(tag, Self::MAX_TAG_CHARACTERS))
        {
            return Some("wiki_page_tags_bounds");
        }
        if self.aliases.len() > Self::MAX_ALIASES
            || !self
                .aliases
                .iter()
                .all(|alias| item_ok(alias, Self::MAX_ALIAS_CHARACTERS))
        {
            return Some("wiki_page_aliases_bounds");
        }
        None
    }
}

/// References resolve against an immutable source revision, never a filename.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeCitation {
    pub source_id: String,
    pub revision_id: String,
    pub chunk_id: String,
    pub quote: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgePageDraft {
    pub page_id: String,
    /// None means create-only; updates must name the exact base revision.
    pub expected_revision: Option<String>,
    pub kind: KnowledgePageKind,
    pub title: String,
    pub markdown: String,
    #[serde(default)]
    pub citations: Vec<KnowledgeCitation>,
    #[serde(default)]
    pub related_page_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "KnowledgePageMeta::is_empty")]
    pub meta: KnowledgePageMeta,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgePageSummary {
    pub page_id: String,
    pub revision_id: String,
    pub title: String,
    pub kind: KnowledgePageKind,
    pub human_edited: bool,
    /// Open (undecided) verification findings on the current revision.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unverified_count: Option<u32>,
    /// Open (unresolved) source conflicts recorded on the current revision.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_conflict_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Public durable image extraction progress. Private response/original bytes never cross RPC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WikiImageImport {
    pub id: String,
    pub idempotency_key: String,
    pub title: String,
    pub status: String,
    pub phase: String,
    pub model: Option<String>,
    pub source_id: Option<String>,
    pub revision_id: Option<String>,
    pub error_code: Option<String>,
    pub reserved_calls: u32,
    pub call_limit: u32,
    pub usage_reported_calls: u32,
    pub unknown_usage_calls: u32,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub text_bytes: usize,
    pub reasoning_bytes: usize,
    pub updated_at_ms: u64,
}
