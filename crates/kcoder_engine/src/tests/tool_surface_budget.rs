mod tool_surface_budget {
//! Deterministic tool-definition surface measurements and size budgets.
//!
//! Each surface renders the exact `ToolDefinition`s after request projection,
//! then measures them the same way the prompt
//! research scripts do: compact JSON (`name`, `description`, `input_schema`)
//! counted in Unicode scalar values. Budgets may only be tightened; a growing
//! tool surface must justify itself by raising a budget in review.
use super::*;
use kcoder_tools::session_discovery::{SessionDiscoveryCall, SessionDiscoveryHost};
use kcoder_tools::session_messages::{SessionMessageCall, SessionMessageSendError};
use std::collections::{BTreeMap, BTreeSet};

struct DiscoveryHost {
    studio: bool,
}
#[async_trait::async_trait]
impl SessionDiscoveryHost for DiscoveryHost {
    async fn list(
        &self,
        _: SessionDiscoveryCall,
        _: Option<String>,
    ) -> std::result::Result<Value, ToolError> {
        Ok(serde_json::json!({"targets": []}))
    }
    fn supports_read(&self) -> bool {
        self.studio
    }
    fn supports_task_board(&self) -> bool {
        self.studio
    }
}

struct MessagesHost;
#[async_trait::async_trait]
impl kcoder_tools::session_messages::SessionMessagesHost for MessagesHost {
    async fn send(
        &self,
        _: SessionMessageCall,
        _: kcoder_types::cross_session_messages::AgentMessageIntent,
    ) -> std::result::Result<Value, SessionMessageSendError> {
        Ok(serde_json::json!({"status": "queued"}))
    }
    async fn receipt(
        &self,
        _: SessionMessageCall,
        _: Value,
    ) -> std::result::Result<Value, ToolError> {
        Ok(serde_json::json!({"status": "unknown"}))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Surface {
    CliFull,
    CliFullDirect,
    TuiFull,
    StudioKcoder,
    StudioKworker,
    ExploreSubagent,
}

impl Surface {
    const ALL: [Surface; 6] = [
        Surface::CliFull,
        Surface::CliFullDirect,
        Surface::TuiFull,
        Surface::StudioKcoder,
        Surface::StudioKworker,
        Surface::ExploreSubagent,
    ];

    fn label(self) -> &'static str {
        match self {
            Surface::CliFull => "cli_full",
            Surface::CliFullDirect => "cli_full_direct",
            Surface::TuiFull => "tui_full",
            Surface::StudioKcoder => "studio_kcoder",
            Surface::StudioKworker => "studio_kworker",
            Surface::ExploreSubagent => "explore_subagent",
        }
    }
}

/// Register only business tools and actual host capabilities. The engine owns
/// profile filtering and injection of the discovery pair.
fn surface_engine(surface: Surface, builder: TestEngineBuilder<'_>) -> QueryEngine {
    let mut registry = kcoder_tools::default_registry().register(kcoder_tools::ConfigTool);
    if surface == Surface::ExploreSubagent {
        registry = crate::agent::filter_tools_for_agent_kind(
            &registry,
            kcoder_tools::AgentKind::Explore,
            false,
        );
    }
    let builder = if surface == Surface::CliFullDirect {
        builder.direct_extensions()
    } else {
        builder
    };
    let mut engine = builder
        .tool_registry(registry)
        .build_with_profile_directory();
    let mode = match surface {
        Surface::StudioKcoder => Some(kcoder_types::StudioWorkMode::Kcoder),
        Surface::StudioKworker => Some(kcoder_types::StudioWorkMode::Kworker),
        Surface::CliFull | Surface::CliFullDirect | Surface::TuiFull | Surface::ExploreSubagent => {
            None
        }
    };
    if mode.is_some() || surface == Surface::TuiFull {
        engine = engine
            .with_session_discovery_host(Arc::new(DiscoveryHost {
                studio: mode.is_some(),
            }))
            .unwrap()
            .with_session_messages_host(Arc::new(MessagesHost))
            .unwrap();
    }
    if let Some(mode) = mode {
        engine = engine
            .with_studio_work_mode(Some(mode))
            .with_client_presentation(Some(kcoder_types::ClientPresentationV1 {
                version: 1,
                studio_work_mode: Some(mode),
                inline_widgets: true,
                isolated_widgets: false,
            }))
            .with_widget_tool(kcoder_tools::ShowWidgetTool::preview());
    }
    if surface == Surface::ExploreSubagent {
        engine = engine
            .with_agent_depth(1)
            .with_subagent_system_prompt(Some("Explore role".into()));
    }
    engine
}

async fn render_surface(surface: Surface) -> Vec<kcoder_types::ToolDefinition> {
    let root = tempfile::tempdir().unwrap();
    let settings = Settings {
        permission_mode: PermissionMode::Yolo,
        ..Settings::default()
    };
    let mut engine = surface_engine(
        surface,
        TestEngineBuilder::new(root.path()).settings(settings),
    );
    // Client runtimes never probe the terminal, which keeps rendering
    // independent of how the test binary's stdin is attached.
    engine.workspace_persistence_mode = crate::WorkspacePersistenceMode::Client;
    let (definitions, registry) = engine.request_tools(false).await;
    let available = definitions.iter().map(|tool| tool.name.clone()).collect();
    let names = QueryEngine::model_names_for(&registry, &available);
    let snapshot = engine.deferred_tools_snapshot_for(&registry);
    let mut request = MessagesRequest::new("surface-fixture-model", vec![]).with_tools(definitions);
    crate::model_tool_surface::project_request(names, &mut request, &snapshot);
    request.tools
}

fn full_engine(
    surface: Surface,
    workspace: &Path,
    config: &Path,
    window: usize,
    provider: Arc<dyn Provider>,
) -> QueryEngine {
    let skills =
        SkillRegistry::load_for_profile(workspace, std::iter::empty::<PathBuf>(), config, false)
            .unwrap();
    let engine = surface_engine(
        surface,
        TestEngineBuilder::new(workspace)
            .provider(provider)
            .skill_registry(skills)
            .settings(Settings {
                model: "surface-fixture-model".into(),
                context_window_tokens: Some(window),
                context_output_headroom: Some(2_048),
                max_tokens: Some(4_096),
                ..Settings::default()
            }),
    );
    crate::test_support::engine_builder::initialize_owned_native_profile(&engine).unwrap();
    engine
}

/// Exercise the normal preflight path with the installed skill set and real
/// definitions. Only the session hosts and the provider transport are fixtures.
async fn record_full_request(
    surface: Surface,
    config: &Path,
    window: usize,
    guide: Option<&str>,
) -> MessagesRequest {
    use kcoder_api::token_counter::TokenCounter;
    let workspace = tempfile::tempdir().unwrap();
    if let Some(guide) = guide {
        std::fs::write(workspace.path().join("AGENTS.md"), guide).unwrap();
    }
    let requests = Arc::new(Mutex::new(Vec::new()));
    let engine = full_engine(
        surface,
        workspace.path(),
        config,
        window,
        Arc::new(RequestRecordingProvider {
            requests: requests.clone(),
        }),
    );
    engine.state.add_message(Message::user_text(
        "Inspect the project structure and give a short summary.",
    ));
    let events = engine
        .run_turn_stream(&kcoder_permissions::AutoAllowPrompt)
        .collect::<Vec<_>>()
        .await;
    let requests = requests.lock().unwrap();
    let request = requests
        .iter()
        .find(|request| request.system.is_some())
        .cloned()
        .unwrap_or_else(|| {
            panic!(
                "{surface:?} window={window} guide={} blocked: {events:?}",
                guide.is_some()
            )
        });
    let fixed = TokenCounter::estimate_static_prefix(&request);
    let total = TokenCounter::count_request(&request, true).tokens;
    assert_eq!(
        request
            .system
            .as_deref()
            .unwrap()
            .contains(crate::prompt_runtime::EXTENDED_TASK_GUIDANCE),
        window >= 65_536,
        "{surface:?}: window={window}"
    );
    eprintln!(
        "surface={} window={window} guide_bytes={} tools={} fixed_estimate={fixed} request_estimate={total}",
        surface.label(),
        guide.map_or(0, str::len),
        request.tools.len()
    );
    assert!(fixed <= 26_500, "{surface:?}: {fixed} exceeds 26500");
    assert!(
        total <= window - 2_048,
        "{surface:?}: {total} exceeds the input limit"
    );
    assert!(
        request
            .system
            .as_deref()
            .unwrap()
            .contains("Registered skill candidates")
    );
    if let Some(guide) = guide {
        assert!(
            fixed <= 23_000,
            "{surface:?}: {fixed} exceeds the long-project target"
        );
        assert!(!request.system.as_deref().unwrap().contains(guide));
        assert!(
            request
                .messages
                .iter()
                .any(|message| message.preview(usize::MAX).contains(guide)),
            "{surface:?}: project guide must reach the provider in full"
        );
    }
    request
}

#[tokio::test]
async fn context_preflight_default_full_surfaces_send_first_request_in_32k() {
    let config = tempfile::tempdir().unwrap();
    kcoder_skills::ensure_builtin_skills(config.path()).unwrap();
    let guide = format!(
        "# 项目约束\n{}END",
        "x".repeat(12_349 - "# 项目约束\nEND".len())
    );
    for (surface, linux_count) in [
        (Surface::CliFull, 25),
        (Surface::TuiFull, 29),
        (Surface::StudioKcoder, 32),
        (Surface::StudioKworker, 29),
    ] {
        let request = record_full_request(surface, config.path(), 32_768, None).await;
        let long = record_full_request(surface, config.path(), 32_768, Some(&guide)).await;
        assert_eq!(compact(&request.tools), compact(&long.tools), "{surface:?}");
        let prefix = |request: &MessagesRequest| {
            let len = request
                .system_cache_prefix_bytes()
                .expect("system cache boundary");
            request.system.as_deref().unwrap()[..len].to_owned()
        };
        let stable = prefix(&request);
        assert_eq!(stable, prefix(&long), "{surface:?}");
        if cfg!(target_os = "linux") {
            assert_eq!(request.tools.len(), linux_count, "{surface:?}");
        }
        let names = request
            .tools
            .iter()
            .map(|tool| tool.name.as_str())
            .collect::<BTreeSet<_>>();
        assert_eq!(
            names.len(),
            request.tools.len(),
            "{surface:?}: duplicate tool"
        );
        for name in [
            "ToolSearch",
            "ToolExecute",
            "TodoWrite",
            "TaskOutput",
            "TaskStop",
            "WebSearch",
            "WebFetch",
            "Read",
            "Skill",
            "Agent",
            kcoder_types::model_tool_names::model_name(SHELL_TOOL),
        ] {
            assert!(names.contains(name), "{surface:?}: {name}");
        }
        for &name in DEFAULT_FULL_DEFERRED_BUILTINS {
            let name = kcoder_types::model_tool_names::model_name(name);
            assert!(!names.contains(name), "{surface:?}: {name} was attached");
            assert!(stable.contains(name), "{surface:?}: missing hint for {name}");
        }
        for name in [
            "ListSessions",
            "SendSessionMessage",
            "GetSessionMessageReceipt",
            "ListSessionMessageReceipts",
        ] {
            assert_eq!(
                names.contains(name),
                surface != Surface::CliFull,
                "{surface:?}: {name}"
            );
        }
        for name in ["ListTaskBoard", "ReadSession", "ShowWidget"] {
            assert_eq!(
                names.contains(name),
                matches!(surface, Surface::StudioKcoder | Surface::StudioKworker),
                "{surface:?}: {name}"
            );
        }
    }
}

#[tokio::test]
async fn context_preflight_larger_windows_keep_the_same_full_tools() {
    let config = tempfile::tempdir().unwrap();
    kcoder_skills::ensure_builtin_skills(config.path()).unwrap();
    let mut baseline = None;
    for window in [65_536, 131_072, 262_144, 524_288, 1_048_576] {
        let request = record_full_request(Surface::TuiFull, config.path(), window, None).await;
        let tools = compact(&request.tools);
        assert_eq!(
            &tools,
            baseline.get_or_insert_with(|| tools.clone()),
            "window={window}"
        );
    }
}

/// Omit usage anchors so every round goes through the ordinary local estimate.
#[derive(Debug)]
struct WorkflowHelpProvider {
    arguments: Value,
    requests: Arc<Mutex<Vec<MessagesRequest>>>,
}

impl Provider for WorkflowHelpProvider {
    fn name(&self) -> &'static str {
        "workflow-help-fixture"
    }

    fn stream_messages(
        &self,
        request: MessagesRequest,
    ) -> Result<kcoder_api::ProviderStream, kcoder_api::ApiErrorKind> {
        let mut requests = self.requests.lock().unwrap();
        let call = |id: &str, name: &str, input: Value| {
            vec![
                StreamEvent::ContentBlockStart {
                    index: 0,
                    content_block: ContentBlock::ToolUse {
                        id: id.into(),
                        name: name.into(),
                        input,
                    },
                },
                StreamEvent::ContentBlockStop { index: 0 },
                StreamEvent::MessageStop,
            ]
        };
        let events = if request.tools.is_empty() {
            simple_text_events("Auxiliary request.")
        } else {
            let round = requests.len();
            requests.push(request);
            match round {
                0 => call(
                    "find-draft",
                    "ToolSearch",
                    serde_json::json!({"query":"WorkflowDraft","limit":1}),
                ),
                1 if self.arguments.get("node_kind").is_none() => {
                    call("draft-help", "WorkflowDraft", self.arguments.clone())
                }
                1 => call(
                    "draft-help",
                    "ToolExecute",
                    serde_json::json!({"tool_name":"WorkflowDraft","arguments":self.arguments}),
                ),
                _ => simple_text_events("Draft help received."),
            }
        };
        Ok(Box::pin(futures::stream::iter(events.into_iter().map(Ok))))
    }
}

fn workflow_help_in_history<'a>(messages: impl Iterator<Item = &'a Message>) -> &'a str {
    let mut results = messages.filter_map(|message| {
        let Message::User { content, .. } = message else {
            return None;
        };
        content.iter().find_map(|block| match block {
            ContentBlock::ToolResult {
                tool_use_id,
                content,
                is_error: Some(false),
            } if tool_use_id == "draft-help" => {
                let [ContentBlock::Text { text }] = content.as_slice() else {
                    panic!("expected one workflow help payload");
                };
                Some(text.as_str())
            }
            _ => None,
        })
    });
    let help = results.next().expect("the help result must be present");
    assert!(results.next().is_none(), "only one help result is expected");
    help
}

async fn check_workflow_help(surface: Surface, config: &Path, window: usize, focused: bool) {
    use kcoder_api::token_counter::TokenCounter;
    let workspace = tempfile::tempdir().unwrap();
    let requests = Arc::new(Mutex::new(Vec::new()));
    let arguments = if focused {
        serde_json::json!({"action":"help","node_kind":"input"})
    } else {
        serde_json::json!({"action":"help"})
    };
    let engine = full_engine(
        surface,
        workspace.path(),
        config,
        window,
        Arc::new(WorkflowHelpProvider {
            arguments,
            requests: requests.clone(),
        }),
    );
    engine.state.add_message(Message::user_text(if focused {
        "查询工作流草稿中输入节点的编辑帮助。"
    } else {
        "查询工作流草稿的编辑帮助。"
    }));
    let mut results = Vec::new();
    let mut final_text = String::new();
    let mut raw = String::new();
    let mut stream = engine.run_turn_stream_with_max_turns(&kcoder_permissions::AutoAllowPrompt, 3);
    while let Some(event) = stream.next().await {
        match event {
            EngineEvent::ToolResult { id, output, .. } => {
                assert!(
                    !output.is_error,
                    "{surface:?}: {id}: {}",
                    tool_output_text(&output)
                );
                if id == "draft-help" {
                    raw = tool_output_text(&output);
                }
                results.push(id);
            }
            EngineEvent::AssistantTextDelta(text) => final_text.push_str(&text),
            EngineEvent::ProviderFailed { details, message } => {
                panic!(
                    "{surface:?} window={window} focused={focused}: {message} {:?}",
                    details.context_preflight
                );
            }
            EngineEvent::Error(error) => panic!("{surface:?}: {error}"),
            _ => {}
        }
    }
    let requests = requests.lock().unwrap();
    assert_eq!(results, ["find-draft", "draft-help"]);
    assert_eq!(requests.len(), 3);
    assert_eq!(
        requests[0]
            .system
            .as_deref()
            .unwrap()
            .contains(crate::prompt_runtime::EXTENDED_TASK_GUIDANCE),
        window >= 65_536
    );
    assert_eq!(final_text, "Draft help received.");
    let counts = requests
        .iter()
        .map(|request| TokenCounter::count_request(request, true).tokens)
        .collect::<Vec<_>>();
    let received = workflow_help_in_history(requests[2].messages.iter());
    eprintln!(
        "surface={} window={window} focused={focused} help_bytes={} model_bytes={} workflow_help_request_estimates={counts:?}",
        surface.label(),
        raw.len(),
        received.len()
    );
    assert!(counts.iter().all(|&count| count <= window - 2_048));
    let base = &requests[0].tools;
    assert!(!base.iter().any(|tool| tool.name == "WorkflowDraft"));
    for request in &requests[1..] {
        assert_eq!(request.tools.len(), base.len() + 1);
        assert_eq!(compact(&request.tools[..base.len()]), compact(base));
        assert_eq!(request.tools.last().unwrap().name, "WorkflowDraft");
        assert_eq!(request.system, requests[0].system);
        assert!(
            !crate::tool_search_context::visible_definitions(&request.messages)
                .contains_key("WorkflowDraft")
        );
    }
    assert_eq!(compact(&requests[1].tools), compact(&requests[2].tools));
    let (durable, _) = engine.state.shared_messages_with_revision();
    assert!(
        crate::tool_search_context::visible_definitions(&durable)
            .contains_key("WorkflowDraft")
    );
    assert_eq!(
        workflow_help_in_history(engine.state.messages().iter()),
        raw
    );
    let full: Value = serde_json::from_str(&raw).unwrap();
    assert!(full["nodeSchema"].is_object());
    assert!(full["guide"].is_string());
    if focused {
        assert_eq!(full["kind"], "input");
        assert_eq!(full["example"]["kind"], "input");
        assert!(full.get("contract").is_none());
    } else {
        assert_eq!(full["contract"].as_object().unwrap().len(), 10);
        assert!(
            full["contract"]["editing"]
                .as_str()
                .unwrap()
                .contains("expected_revision")
        );
        assert!(full["targetTools"].is_string());
    }
    if window == 32_768 && !focused {
        let projected: Value = serde_json::from_str(received).unwrap();
        assert!(received.len() < raw.len());
        assert_eq!(projected["compact"], true);
        let guide = projected["guide"].as_str().unwrap();
        assert!(guide.contains("node_kind") && guide.contains("tool_name"));
        assert_eq!(
            Some(received),
            kcoder_tools::WorkflowDraftTool::compact_help_projection(&raw),
            "the model must receive the complete compact guide"
        );
        assert_eq!(projected["contract"].as_object().unwrap().len(), 10);
    } else {
        assert_eq!(received, raw);
    }
}

#[tokio::test]
async fn context_preflight_workflow_draft_discovery_and_help_fit_32k() {
    let config = tempfile::tempdir().unwrap();
    kcoder_skills::ensure_builtin_skills(config.path()).unwrap();
    for surface in [
        Surface::CliFull,
        Surface::TuiFull,
        Surface::StudioKcoder,
        Surface::StudioKworker,
    ] {
        check_workflow_help(surface, config.path(), 65_536, false).await;
        check_workflow_help(surface, config.path(), 32_768, true).await;
        check_workflow_help(surface, config.path(), 32_768, false).await;
    }
}

fn compact<T: serde::Serialize + ?Sized>(value: &T) -> String {
    serde_json::to_string(value).unwrap()
}

fn chars(text: &str) -> usize {
    text.chars().count()
}

struct ToolSize {
    description: usize,
    schema: usize,
}

fn tool_sizes(definitions: &[kcoder_types::ToolDefinition]) -> BTreeMap<String, ToolSize> {
    definitions
        .iter()
        .map(|definition| {
            (
                definition.name.clone(),
                ToolSize {
                    description: chars(&definition.description),
                    schema: chars(&compact(&definition.input_schema)),
                },
            )
        })
        .collect()
}

/// Print a measurement table; `KCODER_TOOL_SURFACE_REPORT=<dir>` also writes each
/// rendered surface as JSON for offline analysis.
#[tokio::test]
async fn tool_surface_measurement_report() {
    let report_dir = std::env::var_os("KCODER_TOOL_SURFACE_REPORT").map(std::path::PathBuf::from);
    for surface in Surface::ALL {
        let definitions = render_surface(surface).await;
        let json = compact(&definitions);
        let sizes = tool_sizes(&definitions);
        let descriptions: usize = sizes.values().map(|size| size.description).sum();
        let schemas: usize = sizes.values().map(|size| size.schema).sum();
        eprintln!(
            "surface={} tools={} json_chars={} desc_chars={} schema_chars={}",
            surface.label(),
            definitions.len(),
            chars(&json),
            descriptions,
            schemas
        );
        let mut ranked = sizes.iter().collect::<Vec<_>>();
        ranked.sort_by_key(|(_, size)| std::cmp::Reverse(size.description + size.schema));
        for (name, size) in ranked {
            eprintln!(
                "  {name:<28} desc={:>6} schema={:>6} total={:>6}",
                size.description,
                size.schema,
                size.description + size.schema
            );
        }
        if let Some(dir) = &report_dir {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join(format!("{}.json", surface.label())), &json).unwrap();
        }
    }
}

/// Upper bounds in characters of the compact tool JSON per surface.
const SURFACE_JSON_BUDGETS: &[(Surface, usize)] = &[
    (Surface::CliFull, 33_000),
    (Surface::CliFullDirect, 63_000),
    (Surface::TuiFull, 40_000),
    (Surface::StudioKcoder, 47_000),
    (Surface::StudioKworker, 46_000),
    (Surface::ExploreSubagent, 11_500),
];

/// Per-tool caps (description chars, compact schema chars) include peer hints.
const TOOL_SIZE_CAPS: &[(&str, usize, usize)] = &[
    ("WorkflowDraft", 1_350, 18_000),
    ("ShowWidget", 1_100, 1_650),
    ("Agent", 750, 4_900),
    ("Workflow", 850, 4_150),
    ("Read", 600, 1_500),
    ("Glob", 500, 1_400),
    ("TodoWrite", 720, 1_100),
    ("SendMessage", 700, 500),
    ("SendSessionMessage", 980, 1_650),
    ("ListSessions", 650, 1_800),
    ("ToolSearch", 650, 420),
    ("ToolExecute", 420, 380),
];

/// Distinct 8-word shingles shared by descriptions of two or more tools
/// (peer-hint suffixes excluded).
const SHARED_DESCRIPTION_8GRAM_BUDGET: usize = 2;

fn description_without_peer_hints(description: &str) -> &str {
    description
        .split("\n\nAvailable peer operations: ")
        .next()
        .unwrap_or(description)
}

fn shared_description_8grams(
    definitions: &BTreeMap<String, kcoder_types::ToolDefinition>,
) -> BTreeMap<String, BTreeSet<String>> {
    let mut owners: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for (name, definition) in definitions {
        let words = description_without_peer_hints(&definition.description)
            .split(|ch: char| !ch.is_alphanumeric() && ch != '_' && ch != '-')
            .filter(|word| !word.is_empty())
            .map(str::to_ascii_lowercase)
            .collect::<Vec<_>>();
        for window in words.windows(8) {
            owners
                .entry(window.join(" "))
                .or_default()
                .insert(name.clone());
        }
    }
    owners.retain(|_, tools| tools.len() > 1);
    owners
}

async fn union_of_surfaces() -> BTreeMap<String, kcoder_types::ToolDefinition> {
    let mut union = BTreeMap::new();
    for surface in Surface::ALL {
        for definition in render_surface(surface).await {
            union.entry(definition.name.clone()).or_insert(definition);
        }
    }
    union
}

#[tokio::test]
async fn tool_surfaces_stay_within_character_budgets() {
    assert_eq!(
        SURFACE_JSON_BUDGETS
            .iter()
            .map(|&(surface, _)| surface)
            .collect::<Vec<_>>(),
        Surface::ALL,
        "every measured surface needs exactly one budget"
    );
    let mut failures = Vec::new();
    let mut seen = BTreeSet::new();
    for (surface, budget) in SURFACE_JSON_BUDGETS {
        let definitions = render_surface(*surface).await;
        let size = chars(&compact(&definitions));
        if size > *budget {
            failures.push(format!("{}: {size} > {budget}", surface.label()));
        }
        let sizes = tool_sizes(&definitions);
        for &(name, description_cap, schema_cap) in TOOL_SIZE_CAPS {
            let Some(ToolSize {
                description,
                schema,
            }) = sizes.get(name)
            else {
                continue;
            };
            seen.insert(name);
            if *description > description_cap || *schema > schema_cap {
                failures.push(format!(
                    "{surface:?} {name}: description {description}/{description_cap}, schema {schema}/{schema_cap}"
                ));
            }
        }
    }
    for &(name, _, _) in TOOL_SIZE_CAPS {
        assert!(
            seen.contains(name),
            "capped tool {name} is not rendered on any surface"
        );
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[tokio::test]
async fn tool_descriptions_do_not_repeat_long_passages_across_tools() {
    let shared = shared_description_8grams(&union_of_surfaces().await);
    assert!(
        shared.len() <= SHARED_DESCRIPTION_8GRAM_BUDGET,
        "{} shared 8-grams exceed {}; move the rule to one owner tool:\n{}",
        shared.len(),
        SHARED_DESCRIPTION_8GRAM_BUDGET,
        shared
            .iter()
            .map(|(gram, tools)| format!("{gram} <- {tools:?}"))
            .collect::<Vec<_>>()
            .join("\n")
    );
}
}
