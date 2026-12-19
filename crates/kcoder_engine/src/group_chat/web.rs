//! Call-local public web authority. Only confirmed human text or typed search hits admit URLs.

use super::native::NativeGroupCall;
use crate::QueryEngine;
use async_trait::async_trait;
use kcoder_state::group_chat::{GroupMessage, GroupProjection};
use kcoder_tools::{
    Tool, ToolContext, ToolError, ToolOutput, ToolRegistry,
    group_chat::group_document_output_allowed,
    web_fetch::read_group_page,
    web_network::validate_url,
    web_search::{WebSearchInput, WebSearchRuntime, constraints::SearchConstraints},
};
use kcoder_types::{
    group_chat::{CallStarted, GroupCallPurpose},
    web_search::{WebSearchResponseV1, WebSearchStatus},
};
use pulldown_cmark::{Event, Parser, Tag};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
};
use url::Url;

const MAX_HUMAN_URLS: usize = 256;
const MAX_URL_BYTES: usize = 2048;
const MAX_QUERY_BYTES: usize = 512;
const SEARCH_LIMIT: usize = 8;

pub fn group_web_purpose(purpose: &GroupCallPurpose) -> bool {
    super::office::group_office_purpose(purpose)
        || matches!(
            purpose,
            GroupCallPurpose::Audit { .. }
                | GroupCallPurpose::Arbitrate {}
                | GroupCallPurpose::ConsultAnswer { .. }
        )
}

pub fn group_web_tool_available(settings: &kcoder_config::Settings, name: &str) -> bool {
    !ToolRegistry::name_is_disabled(name, &settings.tools.disabled)
        && settings.web.validate().is_ok()
        && match name {
            "WebFetch" => true,
            "WebSearch" => WebSearchRuntime::group_search_available(&settings.web),
            _ => false,
        }
        && !kcoder_permissions::PermissionEngine::from_settings(settings)
            .is_explicitly_denied(name, &json!({}))
}

pub fn group_web_available(settings: &kcoder_config::Settings) -> bool {
    ["WebFetch", "WebSearch"]
        .into_iter()
        .any(|name| group_web_tool_available(settings, name))
}

pub fn is_group_web_tool(tool: &Arc<dyn Tool>) -> bool {
    tool.as_ref().type_id() == std::any::TypeId::of::<GroupWebTool>()
}

pub(super) fn canonical_web_input(name: &str, input: &Value) -> Option<Value> {
    match name {
        "WebSearch" => {
            let mut canonical = json!({"query": input.get("query")?.as_str()?.trim()});
            for field in ["freshness", "time_range"] {
                if let Some(value) = input.get(field) {
                    canonical[field] = value.clone();
                }
            }
            Some(canonical)
        }
        "WebFetch" => Some(json!({"url": safe_url(input.get("url")?.as_str()?)?.as_str()})),
        _ => None,
    }
}

fn group_search_input(canonical: &Value) -> Result<WebSearchInput, ToolError> {
    Ok(WebSearchInput {
        query: canonical["query"].as_str().ok_or_else(denied)?.to_owned(),
        num_results: Some(SEARCH_LIMIT),
        context_max_characters: Some(5000),
        constraints: SearchConstraints::parse(canonical)?,
        ..WebSearchInput::default()
    })
}

#[derive(Clone, Copy)]
enum WebAction {
    Search,
    Fetch,
}

impl WebAction {
    fn name(self) -> &'static str {
        match self {
            Self::Search => "WebSearch",
            Self::Fetch => "WebFetch",
        }
    }

    fn field(self) -> &'static str {
        match self {
            Self::Search => "query",
            Self::Fetch => "url",
        }
    }

    fn max_bytes(self) -> usize {
        match self {
            Self::Search => MAX_QUERY_BYTES,
            Self::Fetch => MAX_URL_BYTES,
        }
    }
}

#[derive(Default)]
struct SearchUrls {
    admitted: HashSet<Url>,
    pending: HashSet<Url>,
}

pub(super) struct GroupWebEvidence {
    session_id: String,
    call: OnceLock<Arc<NativeGroupCall>>,
    human_urls: HashSet<Url>,
    search_urls: Mutex<SearchUrls>,
    runtime: Arc<WebSearchRuntime>,
    settings_path: Option<PathBuf>,
    actions: Vec<WebAction>,
}

impl GroupWebEvidence {
    pub(super) fn prepare(
        parent: &QueryEngine,
        input: &GroupProjection,
        start: &CallStarted,
        context: &ToolContext,
    ) -> Self {
        let charter = input.charter(start.snapshot.charter_revision);
        let charter_text = charter.into_iter().flat_map(|entry| {
            [
                &entry.charter.topic,
                &entry.charter.goal,
                &entry.charter.background,
            ]
        });
        let messages = input.messages().filter_map(|message| match message {
            GroupMessage::User(entry) => Some(&entry.message.content),
            GroupMessage::Member(_) => None,
        });
        let question = match start.purpose {
            GroupCallPurpose::ConsultAnswer { question_sequence } => input
                .consult_questions()
                .find(|(seq, _)| *seq == question_sequence)
                .map(|(_, asked)| &asked.question),
            _ => None,
        };
        Self {
            session_id: context.state.session_id(),
            call: OnceLock::new(),
            human_urls: consult_source(input, start)
                .into_iter()
                .chain(
                    question
                        .into_iter()
                        .chain(charter_text)
                        .chain(messages)
                        .flat_map(|text| explicit_urls(text)),
                )
                .take(MAX_HUMAN_URLS)
                .collect(),
            search_urls: Mutex::default(),
            runtime: parent.web_search_runtime(),
            settings_path: parent.settings_persistence_path(),
            actions: [WebAction::Search, WebAction::Fetch]
                .into_iter()
                .filter(|action| {
                    let settings = crate::recover_read_lock(&parent.settings, "settings");
                    group_web_tool_available(&settings, action.name())
                        && parent
                            .group_expert_context
                            .as_ref()
                            .is_none_or(|expert| expert.allows(action.name()))
                })
                .collect(),
        }
    }

    pub(super) fn offers(&self, name: &str) -> bool {
        self.actions.iter().any(|action| action.name() == name)
    }

    pub(super) fn bind_native(&self, call: Arc<NativeGroupCall>) {
        let _ = self.call.set(call);
    }

    pub(super) fn tools(self: &Arc<Self>) -> impl Iterator<Item = Arc<dyn Tool>> + '_ {
        self.actions.iter().copied().map(|action| {
            Arc::new(GroupWebTool {
                action,
                evidence: self.clone(),
            }) as Arc<dyn Tool>
        })
    }

    /// Peers may cite each other's public source links without granting permission to fetch them.
    pub(super) fn supports_citations(&self, markdown: &str, peer_sources: &HashSet<Url>) -> bool {
        cited_urls(markdown).all(|url| {
            self.human_urls
                .iter()
                .chain(peer_sources)
                .any(|source| same_cited_page(source, &url))
                || self.search_urls.lock().is_ok_and(|hits| {
                    hits.admitted
                        .iter()
                        .any(|source| same_cited_page(source, &url))
                })
        })
    }

    fn allows_url(&self, url: &Url) -> bool {
        self.human_urls.contains(url)
            || self
                .search_urls
                .lock()
                .is_ok_and(|urls| urls.admitted.contains(url))
    }

    // The dispatch wrapper calls this only after its result authorization check.
    pub(super) fn finish_search(&self, accepted: bool) {
        if let Ok(mut urls) = self.search_urls.lock() {
            let pending = std::mem::take(&mut urls.pending);
            if accepted {
                urls.admitted.extend(pending);
            }
        }
    }

    fn search_result(&self, response: WebSearchResponseV1) -> Result<ToolOutput, ToolError> {
        if !matches!(
            response.status,
            WebSearchStatus::Success | WebSearchStatus::Partial | WebSearchStatus::Empty
        ) {
            return Err(ToolError::Execution("GROUP_WEB_SEARCH_FAILED".into()));
        }
        let mut urls = self.search_urls.lock().map_err(|_| denied())?;
        urls.pending.clear();
        let hits = response
            .page
            .results
            .into_iter()
            .take(SEARCH_LIMIT)
            .filter_map(|hit| {
                let url = safe_url(&hit.url)?;
                let result = json!({
                    "url": url.as_str(),
                    "title": hit.title.chars().take(180).collect::<String>(),
                    "snippet": hit.snippet.chars().take(1000).collect::<String>(),
                    "publishedAt": hit.published_at.filter(|date| date.len() <= 64),
                });
                if !group_document_output_allowed(&json!([hit.title, hit.snippet]))
                    || !group_document_output_allowed(&result)
                {
                    return None;
                }
                if urls.admitted.len() + urls.pending.len() >= MAX_HUMAN_URLS
                    && !urls.admitted.contains(&url)
                    && !urls.pending.contains(&url)
                {
                    return None;
                }
                if !urls.admitted.contains(&url) {
                    urls.pending.insert(url);
                }
                Some(result)
            })
            .collect::<Vec<_>>();
        Ok(ToolOutput::text(
            json!({
                "status": response.status, "results": hits,
                "retrievedAt": response.retrieved_at,
                "cacheAgeMs": response.cache_hit.then_some(response.cache_age_ms),
            })
            .to_string(),
        ))
    }
}

struct GroupWebTool {
    action: WebAction,
    evidence: Arc<GroupWebEvidence>,
}

#[async_trait]
impl Tool for GroupWebTool {
    fn name(&self) -> String {
        self.action.name().into()
    }

    fn description(&self) -> String {
        match self.action {
            WebAction::Search => "Search public sources. Send only a short public search query with no workspace secrets or private discussion. Use freshness=live for changing facts. Check the applicable date in the original source. Neither retrievedAt nor publishedAt proves when a rule takes effect.",
            WebAction::Fetch => "Read bounded public text from an exact URL supplied by the human or returned by WebSearch in this call. Redirects and files are denied.",
        }.into()
    }

    fn input_schema_is_stable(&self) -> bool {
        true
    }

    fn input_schema(&self) -> Value {
        let field = self.action.field();
        let mut schema = json!({
            "type": "object", "additionalProperties": false, "required": [field],
            "properties": { (field): { "type": "string", "minLength": 1, "maxLength": self.action.max_bytes() } },
        });
        if matches!(self.action, WebAction::Search) {
            schema["properties"]["freshness"] = json!({
                "type": "string", "enum": ["default", "live"],
                "description": "Use live to bypass cached results."
            });
            schema["properties"]["time_range"] = json!({
                "type": "string", "enum": ["day", "week", "month", "year"],
                "description": "Filter by publication window only when requested. Older rules can still apply."
            });
        }
        schema
    }

    fn is_read_only(&self) -> bool {
        true
    }

    async fn call(&self, input: Value, context: &ToolContext) -> Result<ToolOutput, ToolError> {
        if context.state.session_id() != self.evidence.session_id {
            return Err(denied());
        }
        let Some(value) = input
            .get(self.action.field())
            .and_then(Value::as_str)
            .filter(|value| {
                !value.trim().is_empty()
                    && value.len() <= self.action.max_bytes()
                    && !value.chars().any(char::is_control)
            })
        else {
            return Err(ToolError::Execution("GROUP_WEB_INPUT_DENIED".into()));
        };
        if !group_document_output_allowed(&input) {
            return Err(ToolError::Execution("GROUP_WEB_INPUT_DENIED".into()));
        }
        let url = match self.action {
            WebAction::Fetch => Some(
                safe_url(value)
                    .filter(|url| self.evidence.allows_url(url))
                    .ok_or_else(|| ToolError::Execution("GROUP_WEB_URL_NOT_ADMITTED".into()))?,
            ),
            WebAction::Search => None,
        };
        let call = self.evidence.call.get().cloned().ok_or_else(denied)?;
        let action = self.action;
        let canonical_input = canonical_web_input(action.name(), &input).ok_or_else(denied)?;
        let search = matches!(action, WebAction::Search)
            .then(|| group_search_input(&canonical_input))
            .transpose()?;
        let current = Arc::new(move || {
            let settings = call.web_settings(action.name(), &input)?;
            if canonical_input != input
                && call.web_settings(action.name(), &canonical_input)? != settings
            {
                return Err(denied());
            }
            Ok(settings)
        });
        current()?;
        let stop = context
            .abort_token
            .as_ref()
            .ok_or_else(denied)?
            .child_token();
        let _stop_on_drop = stop.clone().drop_guard();
        let enrollment = context
            .group_workspace_io_scope()
            .ok_or_else(denied)?
            .track_group_effect(&stop)
            .map_err(|_| ToolError::Aborted)?;
        let context = context
            .clone()
            .with_abort_token(stop)
            .with_settings_persistence_path(self.evidence.settings_path.clone())
            .with_web_settings_reader(Some(current.clone()))
            .with_web_dispatch_check({
                let current = current.clone();
                Arc::new(move || current().map(|_| ()))
            });
        let evidence = self.evidence.clone();
        tokio::spawn(async move {
            let _enrollment = enrollment;
            if let Some(url) = url {
                let text = read_group_page(url.as_str(), &context).await?;
                if !group_document_output_allowed(&json!(text)) {
                    return Err(ToolError::Execution("GROUP_WEB_OUTPUT_WITHHELD".into()));
                }
                Ok(ToolOutput::text(context.truncate(&text)))
            } else {
                let response = evidence
                    .runtime
                    .execute(search.ok_or_else(denied)?, &context)
                    .await?;
                current()?;
                evidence.search_result(response)
            }
        })
        .await
        .map_err(|_| denied())?
    }
}

fn denied() -> ToolError {
    ToolError::Execution("GROUP_WEB_AUTHORITY_DENIED".into())
}

fn safe_url(text: &str) -> Option<Url> {
    let explicit_http = text
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("http://"))
        || text
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"));
    if !explicit_http
        || text.len() > MAX_URL_BYTES
        || text
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return None;
    }
    let url = validate_url(text).ok()?;
    if !group_document_output_allowed(&json!(url.as_str()))
        || url
            .query_pairs()
            .any(|(key, value)| !group_document_output_allowed(&json!(format!("{key}={value}"))))
    {
        return None;
    }
    Some(url)
}

/// Only tool results that passed the post-dispatch authority check reach this index.
#[derive(Default)]
pub(super) struct ConsultSources(Vec<(Url, String)>);

impl ConsultSources {
    pub(super) fn label(&mut self, text: &mut String) {
        let Ok(mut page) = serde_json::from_str::<Value>(text) else {
            return;
        };
        let Some(rows) = page["results"].as_array_mut() else {
            return;
        };
        for row in rows {
            let Some(url) = row["url"].as_str().and_then(safe_url) else {
                continue;
            };
            let index = match self.0.iter().position(|source| source.0 == url) {
                Some(index) => index,
                None if self.0.len() < MAX_HUMAN_URLS => {
                    self.0
                        .push((url, row["title"].as_str().unwrap_or_default().to_owned()));
                    self.0.len() - 1
                }
                None => continue,
            };
            row["citation"] = format!("[S{}]", index + 1).into();
        }
        *text = page.to_string();
    }

    pub(super) fn render(&self, mut answer: String) -> String {
        for (index, (url, _)) in self.0.iter().enumerate() {
            let marker = format!("[S{}]", index + 1);
            if answer.contains(&marker) {
                // Some providers wrap the marker in a Markdown link despite the
                // tool instructions. Only normalize links to this exact result.
                let linked_marker = format!("{}({})", marker, url.as_str());
                let citation = format!(
                    "[{}](<{}>)",
                    url.host_str().unwrap_or(url.as_str()),
                    url.as_str()
                );
                answer = answer
                    .replace(&linked_marker, &citation)
                    .replace(&marker, &citation);
            }
        }
        answer
    }

    pub(super) fn retrieved_list(&self, chinese: bool) -> Option<String> {
        if self.0.is_empty() {
            return None;
        }
        let mut text = if chinese { "搜索返回了以下页面。现有材料还不足以核实结论。" }
            else { "The search returned these pages. I could not verify the conclusion from the available evidence." }.to_owned();
        for (url, title) in self.0.iter().rev().take(3).rev() {
            let title: String = title
                .chars()
                .map(|c| if c == '`' || c.is_control() { ' ' } else { c })
                .collect();
            text.push_str(&format!("\n\n`{}`\n<{}>", title.trim(), url));
        }
        Some(text)
    }
}

/// Keep readable paragraphs when the model cannot summarize a fetched article.
pub(super) fn article_excerpt(text: &str) -> String {
    let mut paragraphs = Vec::new();
    if let Some(title) = text.lines().find_map(|line| line.trim().strip_prefix("# ")) {
        paragraphs.push(title);
    }
    for line in text.lines().map(str::trim) {
        if line.starts_with(['#', '-', '!', '[', '|'])
            || line.chars().count() < 40
            || !line.contains(['。', '！', '？', '.', '!', '?'])
        {
            continue;
        }
        paragraphs.push(line);
        if paragraphs.len() >= 3 {
            break;
        }
    }
    let selected = if paragraphs.is_empty() {
        text.to_owned()
    } else {
        paragraphs.join("\n\n")
    };
    let mut chars = selected.chars();
    let mut bounded: String = chars.by_ref().take(480).collect();
    if chars.next().is_some() {
        bounded.push('…');
    }
    bounded
}

/// Auto-read only a standalone link. Text alongside it can restrict or prohibit browsing.
pub(super) fn link_request(
    room: &kcoder_types::group_chat::GroupRoomState,
    asked: &kcoder_types::group_chat::ConsultAsked,
) -> Option<Url> {
    if asked.source_sequence.is_some() || !asked.attachments.is_empty() || asked.targets.len() > 1 {
        return None;
    }
    let mut text = asked.question.trim();
    if text.starts_with('@') {
        let tasks = kcoder_types::group_chat::chat_assignments(room, text);
        let [(id, task)] = tasks.as_slice() else {
            return None;
        };
        if !asked.targets.contains(id) {
            return None;
        }
        text = task;
    }
    bare_link(text)
}

fn bare_link(text: &str) -> Option<Url> {
    if let Some(url) = safe_url(text) {
        return Some(url);
    }
    let (label, dest) = text
        .strip_prefix('[')?
        .strip_suffix(')')?
        .split_once("](")?;
    let label = label
        .strip_prefix("**")
        .and_then(|s| s.strip_suffix("**"))
        .unwrap_or(label);
    if !label.is_empty() && label != dest {
        return None;
    }
    safe_url(dest)
}

// A section anchor does not identify a different fetched document. Keep fetch admission exact.
fn same_cited_page(source: &Url, citation: &Url) -> bool {
    source[..url::Position::AfterQuery] == citation[..url::Position::AfterQuery]
}

fn single_source(text: &str) -> Option<Url> {
    let mut urls = explicit_urls(text);
    let first = urls.next()?;
    urls.all(|url| url == first).then_some(first)
}

/// Resolve a reference within the same audience and consultation thread. Never
/// carry a source across a different recipient, an intervening user message or a new URL.
pub(super) fn consult_source(input: &GroupProjection, start: &CallStarted) -> Option<Url> {
    let GroupCallPurpose::ConsultAnswer { question_sequence } = start.purpose else {
        return None;
    };
    let (_, asked) = input
        .consult_questions()
        .find(|(seq, _)| *seq == question_sequence)?;
    if asked.source_sequence.is_some() || !asked.attachments.is_empty() || asked.targets.len() > 1 {
        return None;
    }
    if let Some(url) = link_request(input.room()?, asked) {
        return Some(url);
    }
    if explicit_urls(&asked.question).next().is_some() {
        return single_source(&asked.question);
    }
    let text = asked.question.to_lowercase();
    if ![
        "该仓库",
        "这个仓库",
        "原课程",
        "原始作业",
        "该网页",
        "这篇文章",
        "readme",
        "that repository",
        "that page",
        "original homework",
    ]
    .iter()
    .any(|reference| text.contains(reference))
    {
        return None;
    }
    let (previous_seq, previous) = input
        .consult_questions()
        .filter(|(seq, _)| *seq < question_sequence)
        .last()?;
    if previous.targets != asked.targets
        || previous.meeting_follow_up != asked.meeting_follow_up
        || previous.source_sequence.is_some()
        || !previous.attachments.is_empty()
        || input
            .messages_after(previous_seq)
            .any(|m| matches!(m, GroupMessage::User(u) if u.sequence < question_sequence))
    {
        return None;
    }
    single_source(&previous.question)
}

pub(super) fn explicit_urls(text: &str) -> impl Iterator<Item = Url> + '_ {
    markdown_urls(text).chain(text.split_whitespace().filter_map(safe_url))
}

fn markdown_urls(text: &str) -> impl Iterator<Item = Url> + '_ {
    Parser::new(text).filter_map(|event| match event {
        Event::Start(Tag::Link { dest_url, .. }) => safe_url(&dest_url),
        _ => None,
    })
}

fn cited_urls(text: &str) -> impl Iterator<Item = Url> + '_ {
    markdown_urls(text).chain(text.split_whitespace().filter_map(|word| {
        // A bare URL at the end of a sentence often touches Chinese punctuation.
        // Keep the original destination of an actual Markdown link unchanged.
        let token = word
            .split(['。', '，', '；', '！', '：', '）', '】'])
            .next()?;
        safe_url(token.trim_end_matches(['.', ',', ';']))
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_standalone_url_is_read_before_the_member_sees_the_instructions() {
        let url = "https://example.org/guide";
        assert_eq!(bare_link(url).unwrap().as_str(), url);
        assert_eq!(
            bare_link(&format!("[**{url}**]({url})")).unwrap().as_str(),
            url
        );
        for message in [
            format!("不要联网，只按材料回答。示例链接 [示例]({url})"),
            format!("Use only the supplied material. {url}"),
            format!("[Do not fetch]({url})"),
        ] {
            assert!(bare_link(&message).is_none());
            assert_eq!(single_source(&message).unwrap().as_str(), url);
        }
    }

    #[test]
    fn group_search_keeps_live_and_publication_constraints_separate() {
        let input =
            json!({"query":"  library support policy  ","freshness":"live","time_range":"year"});
        let canonical = canonical_web_input("WebSearch", &input).unwrap();
        assert_eq!(
            canonical,
            json!({"query":"library support policy","freshness":"live","time_range":"year"})
        );
        let request = group_search_input(&canonical).unwrap();
        assert_eq!(request.query, "library support policy");
        assert_eq!(request.num_results, Some(SEARCH_LIMIT));
        assert!(request.constraints.bypass_cache());
        assert_eq!(request.constraints.time_range.unwrap().as_str(), "year");
        let stable = group_search_input(&json!({"query":"historical reference"})).unwrap();
        assert!(!stable.constraints.bypass_cache());
        assert!(stable.constraints.time_range.is_none());
        assert!(group_search_input(&json!({"query":"test","freshness":"invalid"})).is_err());
    }

    #[test]
    fn group_web_respects_tool_disables_and_wildcards() {
        let mut settings = kcoder_config::Settings::default();
        settings.tools.disabled = vec!["WebSearch".into()];
        assert!(!group_web_tool_available(&settings, "WebSearch"));
        assert!(group_web_tool_available(&settings, "WebFetch"));
        settings.tools.disabled = vec!["Web*".into()];
        assert!(!group_web_available(&settings));
    }

    #[test]
    fn search_markers_reuse_exact_results_and_do_not_publish_snippet_links() {
        let mut sources = ConsultSources::default();
        let page = json!({"results":[{"url":"https://example.org/a","title":"A","snippet":"<https://elsewhere.org>"},{"url":"https://example.org/b","title":"B"}]});
        for _ in 0..2 {
            let mut text = page.to_string();
            sources.label(&mut text);
            let labeled: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(labeled["results"][1]["citation"], "[S2]");
        }
        assert_eq!(
            sources.render("[S1] [S2](https://example.org/b)".into()),
            "[example.org](<https://example.org/a>) [example.org](<https://example.org/b>)"
        );
        let fallback = sources.retrieved_list(true).unwrap();
        assert!(fallback.contains("https://example.org/b"));
        assert!(!fallback.contains("elsewhere.org"));
    }

    #[test]
    fn cited_link_with_a_nonbreaking_mention_space_keeps_the_exact_destination() {
        let message =
            "@群员1\u{a0}[**https://example.org/news/item**](https://example.org/news/item)";
        let links: Vec<_> = explicit_urls(message).map(|url| url.to_string()).collect();
        assert_eq!(links, ["https://example.org/news/item"]);
    }

    #[test]
    fn bare_citations_in_chinese_prose_stop_at_sentence_punctuation() {
        let text = "出处 https://example.org/post/。另有后续更新。";
        let urls: Vec<_> = cited_urls(text).collect();
        assert_eq!(urls, [Url::parse("https://example.org/post/").unwrap()]);
    }

    #[test]
    fn source_citations_accept_sections_but_reject_another_repository_or_query() {
        let url = Url::parse("https://github.com/Sumxiaa/LHY_MLDL?tab=readme-ov-file").unwrap();
        assert!(same_cited_page(&url, &url.join("#homeworks").unwrap()));
        assert!(!same_cited_page(
            &url,
            &url.join("/Sumxiaa/LHY_MTML?tab=readme-ov-file").unwrap()
        ));
        assert!(!same_cited_page(&url, &url.join("?tab=other").unwrap()));
    }

    #[test]
    fn a_source_question_reads_one_exact_url_and_does_not_pick_between_two() {
        let url = "https://github.com/example/course?tab=readme-ov-file";
        assert_eq!(
            single_source(&format!("课程怎么设计？ {url}"))
                .unwrap()
                .as_str(),
            url
        );
        assert!(single_source(&format!("{url} https://example.org/other")).is_none());
        assert!(single_source("这份材料呢？").is_none());
    }

    #[test]
    fn fallback_excerpt_keeps_prose_and_skips_article_metadata() {
        let paragraph = "This is the opening paragraph of an article, with a concrete finding.";
        let text = format!(
            "# An article\n\n![photo](https://example.org/photo.jpg)\n- Author, Reporter\nPublished today\n{paragraph}"
        );
        assert_eq!(article_excerpt(&text), format!("An article\n\n{paragraph}"));
    }

    #[test]
    fn research_calls_include_reviews_and_private_answers_but_not_record_writing() {
        assert!(group_web_purpose(&GroupCallPurpose::Review {}));
        assert!(group_web_purpose(&GroupCallPurpose::Audit {
            plan_version: 1
        }));
        assert!(group_web_purpose(&GroupCallPurpose::Arbitrate {}));
        assert!(group_web_purpose(&GroupCallPurpose::ConsultAnswer {
            question_sequence: 7
        }));
        assert!(!group_web_purpose(&GroupCallPurpose::Minutes {}));
        assert!(!group_web_purpose(&GroupCallPurpose::MessageSummary {
            source_sequence: 5
        }));
    }

    #[test]
    fn group_web_admits_exact_human_urls_and_excludes_credential_urls() {
        let urls: Vec<_> = explicit_urls(
            "Read [source](https://example.org/a_(b)?topic=docs) and <https://example.org/other>.\n\n\
             https://example.net/bare https://example.net/private?access_token=fixture-secret-token",
        ).map(|url| url.to_string()).collect();
        assert_eq!(
            urls,
            [
                "https://example.org/a_(b)?topic=docs",
                "https://example.org/other",
                "https://example.net/bare",
            ]
        );
        assert!(safe_url("https://user:fixture@example.org/").is_none());
        assert!(safe_url("https://example.org/?access%5ftoken=fixture-secret-token").is_none());
    }

    #[test]
    fn group_web_publishes_only_accepted_typed_hits_to_the_original_call() {
        use kcoder_types::web_search::{WebSearchHitV1, WebSearchPageV1};
        let new_call = || GroupWebEvidence {
            session_id: "test-session".into(),
            call: OnceLock::new(),
            human_urls: HashSet::new(),
            search_urls: Mutex::default(),
            runtime: Arc::new(WebSearchRuntime::new()),
            settings_path: None,
            actions: Vec::new(),
        };
        let call = new_call();
        let peer = new_call();
        let response = WebSearchResponseV1 {
            schema_version: 1,
            request_id: "test".into(),
            status: WebSearchStatus::Success,
            failure: None,
            provider: None,
            retrieved_at: "2026-12-12T00:00:00Z".into(),
            elapsed_ms: 0,
            page: WebSearchPageV1 {
                results: vec![WebSearchHitV1 {
                    url: "https://example.org/exact?a=1".into(),
                    published_at: Some("2024-01-02".into()),
                    snippet: "See also https://example.org/from-snippet".into(),
                    ..WebSearchHitV1::default()
                }],
                ..WebSearchPageV1::default()
            },
            attempts: Vec::new(),
            cache_hit: false,
            cache_age_ms: 0,
        };
        let result = |url| Url::parse(url).unwrap();
        let hit = result("https://example.org/exact?a=1");
        let output = call.search_result(response.clone()).unwrap();
        assert!(!output.is_error);
        let kcoder_types::ContentBlock::Text { text } = &output.content[0] else {
            panic!("search results must be text");
        };
        let page: Value = serde_json::from_str(text).unwrap();
        assert_eq!(page["retrievedAt"], response.retrieved_at);
        assert_eq!(page["results"][0]["publishedAt"], "2024-01-02");
        assert!(page["cacheAgeMs"].is_null());
        assert!(!call.allows_url(&hit));
        call.finish_search(false);
        assert!(!call.allows_url(&hit));
        call.search_result(response).unwrap();
        call.finish_search(true);
        assert!(call.allows_url(&hit));
        assert!(!peer.allows_url(&hit));
        assert!(!call.allows_url(&result("https://example.org/exact?a=2")));
        assert!(!call.allows_url(&result("https://example.org/from-snippet")));
    }
}
