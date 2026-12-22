//! Read-only workspace hints and standalone threads in the current Native profile.
use serde::{Deserialize, Serialize};

pub const CAPABILITY: &str = "threadWorkspaceLookupV1";
pub const METHOD: &str = "thread/workspace/lookup";
pub const STANDALONE_CAPABILITY: &str = "threadStandaloneIndexV1";
pub const STANDALONE_SEARCH_CAPABILITY: &str = "threadStandaloneSearchV1";
pub const STANDALONE_METHOD: &str = "thread/standalone/list";
pub const STANDALONE_CHECK_CAPABILITY: &str = "threadStandaloneCheckV1";
pub const STANDALONE_CHECK_METHOD: &str = "thread/standalone/check";

/// A Gateway may ask about previously observed thread IDs, never caller-selected paths.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StandaloneThreadCheckParams {
    #[serde(deserialize_with = "thread_id")]
    #[cfg_attr(
        feature = "json-schema",
        schemars(length(min = 1, max = 128), regex(pattern = r"^[A-Za-z0-9_-]+$"))
    )]
    pub thread_id: String,
    #[serde(deserialize_with = "check_anchors")]
    #[cfg_attr(feature = "json-schema", schemars(schema_with = "anchors_schema"))]
    pub anchors: Vec<String>,
}

impl StandaloneThreadCheckParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        if !valid_thread(&self.thread_id) || !valid_anchors(&self.anchors) {
            return Err("THREAD_WORKSPACE_LOOKUP_PARAMS_INVALID");
        }
        Ok(())
    }
}

/// A checked anchor describes one observed directory, without an authorization grant.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StandaloneThreadCheckEntry {
    #[serde(deserialize_with = "thread_id")]
    #[cfg_attr(
        feature = "json-schema",
        schemars(length(min = 1, max = 128), regex(pattern = r"^[A-Za-z0-9_-]+$"))
    )]
    pub thread_id: String,
    #[serde(deserialize_with = "workspace_path")]
    #[cfg_attr(
        feature = "json-schema",
        schemars(
            length(min = 1, max = 4096),
            regex(pattern = r"^[^\u0000-\u001F\u007F-\u009F]+$")
        )
    )]
    pub workspace_path: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StandaloneThreadCheckResult {
    #[serde(deserialize_with = "thread_id")]
    #[cfg_attr(
        feature = "json-schema",
        schemars(length(min = 1, max = 128), regex(pattern = r"^[A-Za-z0-9_-]+$"))
    )]
    pub thread_id: String,
    #[serde(deserialize_with = "checked_entries")]
    #[cfg_attr(feature = "json-schema", schemars(length(max = 64)))]
    pub checked: Vec<StandaloneThreadCheckEntry>,
}

fn valid_anchors(anchors: &[String]) -> bool {
    let mut seen = std::collections::HashSet::new();
    (1..=64).contains(&anchors.len())
        && anchors.iter().all(|id| valid_thread(id) && seen.insert(id))
}

fn check_anchors<'de, D: serde::Deserializer<'de>>(decoder: D) -> Result<Vec<String>, D::Error> {
    let anchors = Vec::<String>::deserialize(decoder)?;
    if !valid_anchors(&anchors) {
        return Err(serde::de::Error::custom(
            "invalid standalone thread anchors",
        ));
    }
    Ok(anchors)
}

fn checked_entries<'de, D: serde::Deserializer<'de>>(
    decoder: D,
) -> Result<Vec<StandaloneThreadCheckEntry>, D::Error> {
    let checked = Vec::<StandaloneThreadCheckEntry>::deserialize(decoder)?;
    if checked.len() > 64 {
        return Err(serde::de::Error::custom(
            "standalone thread check limit exceeded",
        ));
    }
    Ok(checked)
}

#[cfg(feature = "json-schema")]
fn anchors_schema(generator: &mut schemars::r#gen::SchemaGenerator) -> schemars::schema::Schema {
    let mut schema = <Vec<String> as schemars::JsonSchema>::json_schema(generator);
    let mut item = <String as schemars::JsonSchema>::json_schema(generator).into_object();
    item.string().min_length = Some(1);
    item.string().max_length = Some(128);
    item.string().pattern = Some("^[A-Za-z0-9_-]+$".into());
    if let schemars::schema::Schema::Object(object) = &mut schema {
        let array = object.array();
        array.min_items = Some(1);
        array.max_items = Some(64);
        array.unique_items = Some(true);
        array.items = Some(schemars::schema::SingleOrVec::Single(Box::new(item.into())));
    }
    schema
}

/// Page the selected profile's Studio-generated chat directories. Callers
/// cannot supply a directory or choose a different account.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StandaloneThreadListParams {
    /// Optional candidate filter for an explicit search. Responses remain
    /// metadata only; a candidate still requires a workspace-bound read.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "standalone_query"
    )]
    #[cfg_attr(feature = "json-schema", schemars(length(min = 1, max = 256)))]
    pub search_query: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "cursor"
    )]
    #[cfg_attr(
        feature = "json-schema",
        schemars(length(min = 1, max = 128), regex(pattern = r"^[A-Za-z0-9_-]+$"))
    )]
    pub cursor: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "limit"
    )]
    #[cfg_attr(feature = "json-schema", schemars(range(min = 1, max = 64)))]
    pub limit: Option<u32>,
}

/// Display metadata only. Opening a chat still requires an independent,
/// current workspace-bound thread read.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StandaloneThreadSummary {
    #[serde(deserialize_with = "thread_id")]
    #[cfg_attr(
        feature = "json-schema",
        schemars(length(min = 1, max = 128), regex(pattern = r"^[A-Za-z0-9_-]+$"))
    )]
    pub thread_id: String,
    #[serde(deserialize_with = "workspace_path")]
    #[cfg_attr(
        feature = "json-schema",
        schemars(
            length(min = 1, max = 4096),
            regex(pattern = r"^[^\u0000-\u001F\u007F-\u009F]+$")
        )
    )]
    pub workspace_path: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "standalone_title"
    )]
    #[cfg_attr(feature = "json-schema", schemars(length(min = 1, max = 1024)))]
    pub title: Option<String>,
    pub updated_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StandaloneThreadListResult {
    #[serde(deserialize_with = "standalone_items")]
    #[cfg_attr(feature = "json-schema", schemars(length(max = 64)))]
    pub items: Vec<StandaloneThreadSummary>,
    pub completeness: ThreadWorkspaceLookupCompleteness,
    pub issue_count: u64,
    pub scanned_projects: u32,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "cursor"
    )]
    #[cfg_attr(
        feature = "json-schema",
        schemars(length(min = 1, max = 128), regex(pattern = r"^[A-Za-z0-9_-]+$"))
    )]
    pub next_cursor: Option<String>,
}

fn standalone_query<'de, D: serde::Deserializer<'de>>(
    decoder: D,
) -> Result<Option<String>, D::Error> {
    let value = Option::<String>::deserialize(decoder)?;
    if value
        .as_ref()
        .is_some_and(|query| query.is_empty() || query.chars().count() > 256)
    {
        return Err(serde::de::Error::custom("invalid standalone search query"));
    }
    Ok(value)
}

fn standalone_title<'de, D: serde::Deserializer<'de>>(
    decoder: D,
) -> Result<Option<String>, D::Error> {
    let title = Option::<String>::deserialize(decoder)?;
    if title
        .as_ref()
        .is_some_and(|value| value.is_empty() || value.chars().count() > 1024)
    {
        return Err(serde::de::Error::custom("invalid standalone thread title"));
    }
    Ok(title)
}

fn standalone_items<'de, D: serde::Deserializer<'de>>(
    decoder: D,
) -> Result<Vec<StandaloneThreadSummary>, D::Error> {
    let items = Vec::<StandaloneThreadSummary>::deserialize(decoder)?;
    if items.len() > 64 {
        return Err(serde::de::Error::custom(
            "standalone thread page limit exceeded",
        ));
    }
    Ok(items)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThreadWorkspaceLookupParams {
    #[serde(deserialize_with = "thread_id")]
    #[cfg_attr(
        feature = "json-schema",
        schemars(length(min = 1, max = 128), regex(pattern = r"^[A-Za-z0-9_-]+$"))
    )]
    pub thread_id: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "cursor"
    )]
    #[cfg_attr(
        feature = "json-schema",
        schemars(length(min = 1, max = 128), regex(pattern = r"^[A-Za-z0-9_-]+$"))
    )]
    pub cursor: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "limit"
    )]
    #[cfg_attr(feature = "json-schema", schemars(range(min = 1, max = 64)))]
    pub limit: Option<u32>,
}
impl ThreadWorkspaceLookupParams {
    pub fn validate(&self) -> Result<(), &'static str> {
        if !valid_thread(&self.thread_id)
            || self.limit.is_some_and(|limit| !(1..=64).contains(&limit))
            || self
                .cursor
                .as_ref()
                .is_some_and(|value| !valid_thread(value))
        {
            return Err("THREAD_WORKSPACE_LOOKUP_PARAMS_INVALID");
        }
        Ok(())
    }
}

fn valid_thread(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}
fn thread_id<'de, D: serde::Deserializer<'de>>(decoder: D) -> Result<String, D::Error> {
    let value = String::deserialize(decoder)?;
    if !valid_thread(&value) {
        return Err(serde::de::Error::custom(
            "invalid thread workspace selector",
        ));
    }
    Ok(value)
}
pub(super) fn optional_thread_id<'de, D: serde::Deserializer<'de>>(
    decoder: D,
) -> Result<Option<String>, D::Error> {
    // A malformed selector must never become an unfiltered listing.
    thread_id(decoder).map(Some)
}
fn cursor<'de, D: serde::Deserializer<'de>>(decoder: D) -> Result<Option<String>, D::Error> {
    let value = Option::<String>::deserialize(decoder)?;
    if value.as_ref().is_some_and(|value| !valid_thread(value)) {
        return Err(serde::de::Error::custom("invalid thread workspace cursor"));
    }
    Ok(value)
}
fn limit<'de, D: serde::Deserializer<'de>>(decoder: D) -> Result<Option<u32>, D::Error> {
    let value = Option::<u32>::deserialize(decoder)?;
    if value.is_some_and(|value| !(1..=64).contains(&value)) {
        return Err(serde::de::Error::custom("invalid thread workspace limit"));
    }
    Ok(value)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThreadWorkspaceHintV1 {
    #[serde(deserialize_with = "workspace_path")]
    #[cfg_attr(
        feature = "json-schema",
        schemars(
            length(min = 1, max = 4096),
            regex(pattern = r"^[^\u0000-\u001F\u007F-\u009F]+$")
        )
    )]
    pub workspace_path: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum ThreadWorkspaceLookupCompleteness {
    Complete,
    Partial,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThreadWorkspaceLookupResult {
    #[serde(deserialize_with = "thread_id")]
    #[cfg_attr(
        feature = "json-schema",
        schemars(length(min = 1, max = 128), regex(pattern = r"^[A-Za-z0-9_-]+$"))
    )]
    pub thread_id: String,
    #[serde(deserialize_with = "candidates")]
    #[cfg_attr(feature = "json-schema", schemars(length(max = 64)))]
    pub candidates: Vec<ThreadWorkspaceHintV1>,
    pub completeness: ThreadWorkspaceLookupCompleteness,
    pub issue_count: u64,
    pub scanned_projects: u32,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "cursor"
    )]
    #[cfg_attr(
        feature = "json-schema",
        schemars(length(min = 1, max = 128), regex(pattern = r"^[A-Za-z0-9_-]+$"))
    )]
    pub next_cursor: Option<String>,
}

fn workspace_path<'de, D: serde::Deserializer<'de>>(decoder: D) -> Result<String, D::Error> {
    let value = String::deserialize(decoder)?;
    if value.is_empty() || value.chars().count() > 4096 || value.chars().any(char::is_control) {
        return Err(serde::de::Error::custom("invalid thread workspace hint"));
    }
    Ok(value)
}
fn candidates<'de, D: serde::Deserializer<'de>>(
    decoder: D,
) -> Result<Vec<ThreadWorkspaceHintV1>, D::Error> {
    let value = Vec::<ThreadWorkspaceHintV1>::deserialize(decoder)?;
    if value.len() > 64 {
        return Err(serde::de::Error::custom(
            "thread workspace hint limit exceeded",
        ));
    }
    Ok(value)
}
