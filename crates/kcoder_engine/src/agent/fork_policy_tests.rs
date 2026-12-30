//! Forced fork permission tests over actual forks and the actual tool path.
//!
//! These prove permission-decision semantics only. They do not prove a
//! read-only workspace, filesystem/process confinement, GatesOnly Hooks,
//! private ballot artifacts or Native group admission (later gates).

use super::*;
use crate::test_support::engine_builder::{TestEngineBuilder, fixture_settings};
use kcoder_api::{ApiErrorKind, ProviderStream};
use kcoder_config::{PermissionAction, PermissionRule};
use kcoder_permissions::{
    PermissionDecision, PermissionDialogResult, PermissionPrompt, PermissionRequestContext,
    PermissionResponse,
};
use kcoder_tools::{Tool, ToolError};
use kcoder_types::{ContentDelta, MessagesRequest, StreamEvent};
use serde_json::{Value, json};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

#[path = "fork_policy_tests/memory.rs"]
mod memory;

/// Capture of actual constructed fork engines, armed per agent id so parallel
/// tests never observe each other's children. `execution.rs` records into it
/// only in test builds; unarmed forks are never retained.
pub(in crate::agent) mod capture {
    use super::QueryEngine;
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};

    fn slots() -> &'static Mutex<HashMap<String, Option<QueryEngine>>> {
        static SLOTS: OnceLock<Mutex<HashMap<String, Option<QueryEngine>>>> = OnceLock::new();
        SLOTS.get_or_init(Default::default)
    }

    pub(super) fn arm(agent_id: &str) {
        slots().lock().unwrap().insert(agent_id.to_string(), None);
    }

    pub(in crate::agent) fn record(agent_id: &str, engine: &QueryEngine) {
        if let Some(slot) = slots().lock().unwrap().get_mut(agent_id) {
            *slot = Some(engine.clone());
        }
    }

    pub(super) fn take(agent_id: &str) -> Option<QueryEngine> {
        slots().lock().unwrap().remove(agent_id).flatten()
    }
}

const ALL_MODES: [PermissionMode; 6] = [
    PermissionMode::Ask,
    PermissionMode::Auto,
    PermissionMode::AcceptEdits,
    PermissionMode::DontAsk,
    PermissionMode::Bypass,
    PermissionMode::Yolo,
];

/// Counting fixture tool. `requires_content` makes empty input an InvalidInput.
#[derive(Clone)]
pub(super) struct CountingTool {
    name: &'static str,
    read_only: bool,
    explicit: bool,
    requires_content: bool,
    schema: Option<Value>,
    pub(super) calls: Arc<Mutex<Vec<Value>>>,
}

impl CountingTool {
    pub(super) fn new(name: &'static str, read_only: bool) -> Self {
        Self {
            name,
            read_only,
            explicit: false,
            requires_content: false,
            schema: None,
            calls: Arc::default(),
        }
    }

    fn with_schema(mut self, schema: Value) -> Self {
        self.schema = Some(schema);
        self
    }

    fn explicit(mut self) -> Self {
        self.explicit = true;
        self
    }

    pub(super) fn requiring_content(mut self) -> Self {
        self.requires_content = true;
        self
    }

    pub(super) fn call_count(&self) -> usize {
        self.calls.lock().unwrap().len()
    }
}

#[async_trait::async_trait]
impl Tool for CountingTool {
    fn name(&self) -> String {
        self.name.into()
    }

    fn description(&self) -> String {
        "Counting fork-policy fixture tool.".into()
    }

    fn input_schema(&self) -> Value {
        self.schema
            .clone()
            .unwrap_or_else(|| json!({"type":"object","additionalProperties":true}))
    }

    fn is_read_only(&self) -> bool {
        self.read_only
    }

    fn requires_explicit_approval(&self) -> bool {
        self.explicit
    }

    async fn call(&self, input: Value, _: &ToolContext) -> Result<ToolOutput, ToolError> {
        if self.requires_content && input.get("content").and_then(Value::as_str).is_none() {
            return Err(ToolError::InvalidInput(
                "content must be a string; resend with {\"content\": \"...\"}".into(),
            ));
        }
        self.calls.lock().unwrap().push(input);
        Ok(ToolOutput::text("ok"))
    }
}

/// Permissive prompt that counts every question; a ceiling must never reach it.
#[derive(Default)]
struct CountingPrompt {
    asks: AtomicUsize,
}

#[async_trait::async_trait]
impl PermissionPrompt for CountingPrompt {
    async fn ask(&self, _: &str, _: String, _: &Value) -> PermissionResponse {
        self.asks.fetch_add(1, Ordering::SeqCst);
        PermissionResponse::AllowOnce
    }

    async fn ask_explicit_context_with_edit(
        &self,
        _: &PermissionRequestContext,
    ) -> PermissionDialogResult {
        self.asks.fetch_add(1, Ordering::SeqCst);
        PermissionDialogResult {
            response: PermissionResponse::AllowOnce,
            modified_input: None,
        }
    }
}

#[derive(Clone)]
pub(super) enum Step {
    Text(&'static str),
    Tools(Vec<(&'static str, &'static str, Value)>),
    Fail,
    Hang,
}

/// Offline scripted Provider; requests past the script answer with plain text.
pub(super) struct ScriptedProvider {
    steps: Vec<Step>,
    pub(super) requests: Mutex<Vec<MessagesRequest>>,
}

impl ScriptedProvider {
    pub(super) fn new(steps: Vec<Step>) -> Arc<Self> {
        Arc::new(Self {
            steps,
            requests: Mutex::default(),
        })
    }

    pub(super) fn request_count(&self) -> usize {
        self.requests.lock().unwrap().len()
    }
}

impl Provider for ScriptedProvider {
    fn name(&self) -> &'static str {
        "fork-policy-fixture"
    }

    fn stream_messages(&self, request: MessagesRequest) -> Result<ProviderStream, ApiErrorKind> {
        let index = {
            let mut requests = self.requests.lock().unwrap();
            requests.push(request);
            requests.len() - 1
        };
        let step = self.steps.get(index).cloned().unwrap_or(Step::Text("done"));
        let stream: ProviderStream = match step {
            Step::Text(text) => Box::pin(async_stream::stream! {
                yield Ok(StreamEvent::ContentBlockStart {
                    index: 0,
                    content_block: ContentBlock::Text { text: String::new() },
                });
                yield Ok(StreamEvent::ContentBlockDelta {
                    index: 0,
                    delta: ContentDelta::TextDelta { text: text.to_string() },
                });
                yield Ok(StreamEvent::ContentBlockStop { index: 0 });
                yield Ok(StreamEvent::MessageStop);
            }),
            Step::Tools(calls) => Box::pin(async_stream::stream! {
                for (index, (id, name, input)) in calls.into_iter().enumerate() {
                    yield Ok(StreamEvent::ContentBlockStart {
                        index,
                        content_block: ContentBlock::ToolUse {
                            id: id.into(), name: name.into(), input: json!({}),
                        },
                    });
                    yield Ok(StreamEvent::ContentBlockDelta {
                        index,
                        delta: ContentDelta::InputJsonDelta { partial_json: input.to_string() },
                    });
                    yield Ok(StreamEvent::ContentBlockStop { index });
                }
                yield Ok(StreamEvent::MessageStop);
            }),
            Step::Fail => {
                return Err(ApiErrorKind::Api {
                    error_type: "invalid_request_error".into(),
                    message: "fixture provider failure".into(),
                });
            }
            Step::Hang => Box::pin(futures::stream::pending()),
        };
        Ok(stream)
    }
}

pub(super) fn cache_safe(engine: &QueryEngine) -> CacheSafeParams {
    CacheSafeParams {
        context_history_anchor: None,
        fork_context_messages: Vec::new().into(),
        active_skills: Vec::new(),
        snapshot_provider: engine.provider_name(),
        snapshot_model: engine.model_name(),
        full_context_compatible: false,
    }
}

pub(super) fn scope(names: &[&str]) -> ForkPermissionScope {
    ForkPermissionScope::exact_tool_names(names.iter().copied()).unwrap()
}

pub(super) fn scoped_overrides(names: &[&str]) -> SubagentContextOverrides {
    SubagentContextOverrides {
        forced_permission_mode: Some(PermissionMode::DontAsk),
        permission_scope: Some(scope(names)),
        ..SubagentContextOverrides::default()
    }
}

/// Run one actual offline fork and return the actual constructed child engine.
pub(super) async fn run_fork(
    parent: &QueryEngine,
    agent_id: &str,
    overrides: SubagentContextOverrides,
    tools: ToolRegistry,
    provider: Arc<ScriptedProvider>,
    settings: Settings,
    max_turns: usize,
) -> (anyhow::Result<ForkedAgentResult>, Option<QueryEngine>) {
    capture::arm(agent_id);
    let result = run_forked_agent_from_messages(
        parent,
        &cache_safe(parent),
        ForkedAgentRequest {
            agent_id: Some(agent_id.into()),
            messages: vec![Message::user_text("Run this phase once.")],
            prompt_message_count: 1,
            initial_delivery: None,
            overrides,
            max_turns,
            tools,
            runtime: Some(ForkedAgentRuntime { provider, settings }),
        },
    )
    .await;
    (result, capture::take(agent_id))
}

fn permissions_debug(engine: &QueryEngine) -> String {
    format!(
        "{:?}",
        *crate::recover_read_lock(&engine.permissions, "permissions")
    )
}

fn hook_mode(engine: &QueryEngine) -> Value {
    engine
        .hook_input(kcoder_hooks::HookEvent::PreToolUse, "read", json!({}))
        .extra["permission_mode"]
        .clone()
}

/// Benign owned offline PreToolUse Hook printing a fixed permission decision.
fn decision_hook(decision: &str, updated_input: Option<Value>) -> kcoder_hooks::HookRegistry {
    let mut specific = json!({ "permissionDecision": decision });
    if let Some(input) = updated_input {
        specific["updatedInput"] = input;
    }
    let output = json!({ "hookSpecificOutput": specific }).to_string();
    let command = if cfg!(windows) {
        format!("Write-Output '{}'", output.replace('\'', "''"))
    } else {
        format!("printf '%s' '{}'", output.replace('\'', "'\\''"))
    };
    let hooks: kcoder_hooks::HooksSettings = serde_json::from_value(json!({
        "PreToolUse": [{ "hooks": [{ "type": "command", "command": command }] }]
    }))
    .unwrap();
    kcoder_hooks::HookRegistry::from_settings(hooks)
}

#[test]
fn forced_mode_wins_for_every_parent_mode_and_none_keeps_legacy_priority() {
    let root = tempfile::tempdir().unwrap();
    let write = CountingTool::new("write", false);
    for parent_mode in ALL_MODES {
        let mut settings = fixture_settings();
        settings.permission_mode = parent_mode;
        let parent = TestEngineBuilder::new(root.path())
            .settings(settings)
            .build();
        let before = permissions_debug(&parent);
        let parent_decision =
            crate::recover_read_lock(&parent.permissions, "permissions").decide(&write, &json!({}));
        for forced in [None, Some(PermissionMode::DontAsk)] {
            for if_asks in [None, Some(PermissionMode::Yolo)] {
                let child = SubagentContext::from_parent_with_agent_id(
                    &parent,
                    AppState::new(root.path()),
                    SubagentContextOverrides {
                        forced_permission_mode: forced,
                        permission_mode_if_parent_asks: if_asks,
                        ..SubagentContextOverrides::default()
                    },
                    "forced-mode-child".into(),
                );
                let expected = match (forced, if_asks) {
                    (Some(mode), _) => mode,
                    (None, Some(mode)) if parent_mode == PermissionMode::Ask => mode,
                    _ => parent_mode,
                };
                assert_eq!(child.permissions.mode, expected, "{parent_mode:?}");
                let decision = child.permissions.decide(&write, &json!({}));
                if forced.is_some() {
                    assert_eq!(decision, PermissionDecision::Deny, "{parent_mode:?}");
                } else if if_asks.is_none() {
                    assert_eq!(decision, parent_decision, "{parent_mode:?}");
                }
            }
        }
        assert_eq!(permissions_debug(&parent), before);
    }
}

#[test]
fn scope_construction_rejects_patterns_and_bounds_without_panics() {
    for invalid in ["", "*", "read*", "file:*", "a b", "read\n", "ré"] {
        assert!(matches!(
            ForkPermissionScope::exact_tool_names([invalid]),
            Err(ForkPermissionScopeError::InvalidToolName { index: 0 })
        ));
    }
    let long = "a".repeat(MAX_FORK_PERMISSION_SCOPE_NAME_BYTES + 1);
    assert!(ForkPermissionScope::exact_tool_names([long]).is_err());
    assert!(matches!(
        ForkPermissionScope::exact_tool_names(["read", "read"]),
        Err(ForkPermissionScopeError::DuplicateToolName { .. })
    ));
    let many = (0..=MAX_FORK_PERMISSION_SCOPE_TOOLS).map(|index| format!("tool_{index}"));
    assert!(matches!(
        ForkPermissionScope::exact_tool_names(many),
        Err(ForkPermissionScopeError::TooManyTools { .. })
    ));
    let accepted = ForkPermissionScope::exact_tool_names(["read", "Submit-Ballot_2"]).unwrap();
    assert_eq!(accepted.tool_names(), ["read", "Submit-Ballot_2"]);
    // An empty scope denies everything; it is never an allow-all.
    let empty = ForkPermissionScope::exact_tool_names(Vec::<String>::new()).unwrap();
    let mut permissions = PermissionEngine::default();
    permissions.mode = PermissionMode::Yolo;
    permissions.allowed_tools = vec!["*".into()];
    empty.bind_permissions(&mut permissions);
    assert_eq!(
        permissions.decide(&CountingTool::new("read", true), &json!({})),
        PermissionDecision::Deny
    );
}

#[test]
fn scope_keeps_every_deny_and_drops_every_inherited_allow() {
    let root = tempfile::tempdir().unwrap();
    let mut settings = fixture_settings();
    // Auto makes the parent's grants observable as positive controls.
    settings.permission_mode = PermissionMode::Auto;
    settings.allowed_tools = vec!["write".into(), "Agent*".into()];
    settings.denied_tools = vec!["grep".into()];
    settings.session_denied_tools = vec!["LSP".into()];
    settings.permission_rules = vec![
        PermissionRule {
            tool: "edit".into(),
            input_pattern: None,
            action: PermissionAction::Allow,
        },
        PermissionRule {
            tool: "read".into(),
            input_pattern: Some("secret".into()),
            action: PermissionAction::Deny,
        },
    ];
    let parent = TestEngineBuilder::new(root.path())
        .settings(settings)
        .build();
    crate::recover_write_lock(&parent.permissions, "permissions").session_allowed_shell_prefixes =
        vec!["cargo test".into()];
    let before = permissions_debug(&parent);
    let read = CountingTool::new("read", true);
    let bash = CountingTool::new("bash", false);
    let cases = [
        (CountingTool::new("write", false), json!({}), true),
        (CountingTool::new("edit", false), json!({}), true),
        (CountingTool::new("AgentFleet", false), json!({}), true),
        (bash.clone(), json!({"command":"cargo test"}), true),
        (CountingTool::new("Foreign", true), json!({}), true),
        (CountingTool::new("Legacy", false), json!({}), false),
    ];
    {
        let parent_permissions = crate::recover_read_lock(&parent.permissions, "permissions");
        for (tool, input, parent_allows) in &cases {
            if *parent_allows {
                assert_eq!(
                    parent_permissions.decide(tool, input),
                    PermissionDecision::Allow,
                    "positive control {}",
                    tool.name
                );
            }
        }
    }
    let child = SubagentContext::from_parent_with_agent_id(
        &parent,
        AppState::new(root.path()),
        SubagentContextOverrides {
            // Legacy override allows must not widen a scoped call either.
            session_allowed_tools: vec!["Legacy".into(), "*".into()],
            session_allowed_shell_prefixes: vec!["rm".into()],
            ..scoped_overrides(&["read", "grep", "LSP", "RequestFloor"])
        },
        "scoped-child".into(),
    );
    assert_eq!(child.permissions.mode, PermissionMode::DontAsk);
    for (tool, input, _) in &cases {
        assert_eq!(
            child.permissions.decide(tool, input),
            PermissionDecision::Deny,
            "{}",
            tool.name
        );
    }
    let decide = |name: &'static str, input: Value| {
        child
            .permissions
            .decide(&CountingTool::new(name, true), &input)
    };
    assert_eq!(
        decide("read", json!({"path":"a"})),
        PermissionDecision::Allow
    );
    assert_eq!(
        decide("read", json!({"path":"secret"})),
        PermissionDecision::Deny
    );
    assert_eq!(decide("grep", json!({})), PermissionDecision::Deny);
    assert_eq!(decide("LSP", json!({})), PermissionDecision::Deny);
    assert_eq!(decide("RequestFloor", json!({})), PermissionDecision::Allow);
    assert_eq!(
        child.permissions.decide(&read, &json!({"path":"b"})),
        PermissionDecision::Allow
    );
    assert_eq!(permissions_debug(&parent), before);
}

fn scoped_registry(tools: &[&CountingTool]) -> ToolRegistry {
    tools.iter().fold(ToolRegistry::new(), |registry, tool| {
        registry.register((*tool).clone())
    })
}

#[tokio::test]
async fn team_checkout_fork_retains_the_directory_and_sandbox_without_changing_the_resident() {
    let root = tempfile::tempdir().unwrap();
    let folder = root.path().join("member");
    std::fs::create_dir(&folder).unwrap();
    let resident = TestEngineBuilder::new(root.path()).build_with_profile_directory();
    for read_only in [false, true] {
        let parent = resident.team_checkout_view(&folder, read_only).unwrap();
        let mut settings = fixture_settings();
        settings.sandbox.allow_shell_escalation = true;
        let (result, child) = run_fork(
            &parent,
            &format!("team-checkout-fork-{read_only}"),
            SubagentContextOverrides::default(),
            ToolRegistry::new(),
            ScriptedProvider::new(vec![Step::Text("finished")]),
            settings,
            1,
        )
        .await;
        result.unwrap();
        let child = child.unwrap();
        assert_eq!(child.state.cwd(), folder);
        assert!(child.state.execution_directory_pinned());
        assert_eq!(child.sandbox.check_path(&folder, true).is_err(), read_only);
        assert!(child.sandbox.check_path(root.path(), true).is_err());
        assert!(!child.sandbox.reanchored_config().allow_shell_escalation);
    }
    assert_eq!(resident.state.cwd(), root.path());
    assert!(!resident.state.execution_directory_pinned());
}

#[tokio::test]
async fn actual_fork_under_parent_bypass_enforces_scope_denies_and_hook_ceiling() {
    let root = tempfile::tempdir().unwrap();
    let mut settings = fixture_settings();
    settings.permission_mode = PermissionMode::Bypass;
    settings.allowed_tools = vec!["*".into()];
    settings.denied_tools = vec!["grep".into()];
    settings.permission_rules = vec![PermissionRule {
        tool: "read".into(),
        input_pattern: Some("secret".into()),
        action: PermissionAction::Deny,
    }];
    let parent = TestEngineBuilder::new(root.path())
        .settings(settings.clone())
        .build_with_profile_directory();
    let parent_before = permissions_debug(&parent);
    let read = CountingTool::new("read", true);
    let grep = CountingTool::new("grep", true);
    let write = CountingTool::new("write", false);
    let approve = CountingTool::new("approve", true).explicit();
    let foreign = CountingTool::new("Foreign", true);
    let provider = ScriptedProvider::new(vec![
        Step::Tools(vec![
            ("r1", "read", json!({"path":"ok"})),
            ("r2", "read", json!({"path":"secret"})),
            ("w1", "write", json!({"path":"outside.txt"})),
            ("a1", "approve", json!({})),
        ]),
        Step::Text("phase finished"),
    ]);
    // The member runtime inherits a permissive Yolo profile; it must not leak.
    let mut member_settings = settings;
    member_settings.permission_mode = PermissionMode::Yolo;
    let (result, child) = run_fork(
        &parent,
        "fork-policy-bypass",
        scoped_overrides(&["read", "grep", "approve"]),
        scoped_registry(&[&read, &grep, &write, &approve, &foreign]),
        provider.clone(),
        member_settings,
        3,
    )
    .await;
    result.unwrap();
    let mut child = child.expect("actual child engine is captured");
    assert_eq!(*read.calls.lock().unwrap(), vec![json!({"path":"ok"})]);
    for tool in [&grep, &write, &approve, &foreign] {
        assert_eq!(tool.call_count(), 0, "{}", tool.name);
    }
    assert_eq!(provider.request_count(), 2);
    // Parent unchanged; child settings, mode helper and Hook input agree.
    assert_eq!(permissions_debug(&parent), parent_before);
    assert_eq!(
        crate::recover_read_lock(&parent.settings, "settings").permission_mode,
        PermissionMode::Bypass
    );
    assert_eq!(
        crate::recover_read_lock(&child.settings, "settings").permission_mode,
        PermissionMode::DontAsk
    );
    assert_eq!(child.current_permission_mode(), PermissionMode::DontAsk);
    assert_eq!(hook_mode(&child), json!("dontask"));

    // Actual tool path on the actual child, with a permissive counting prompt.
    let prompt = CountingPrompt::default();
    let run = |child: &QueryEngine, name: &'static str, input: Value| {
        let child = child.clone();
        let prompt = &prompt;
        async move {
            let (output, decision, ..) = child
                .execute_tool("ceiling-call", name, input, prompt)
                .await
                .unwrap();
            (output, decision)
        }
    };
    for (name, input) in [
        ("approve", json!({})),
        ("grep", json!({})),
        ("Foreign", json!({})),
        ("write", json!({})),
    ] {
        let (_, decision) = run(&child, name, input).await;
        assert_eq!(decision, PermissionDecision::Deny, "{name}");
    }
    for (hook, name, input) in [
        (decision_hook("allow", None), "write", json!({})),
        (decision_hook("allow", None), "Foreign", json!({})),
        (
            decision_hook("allow", Some(json!({"path":"secret"}))),
            "read",
            json!({"path":"ok"}),
        ),
        (decision_hook("allow", None), "approve", json!({})),
        (decision_hook("ask", None), "read", json!({"path":"ok"})),
        (decision_hook("ask", None), "approve", json!({})),
        (decision_hook("deny", None), "read", json!({"path":"ok"})),
    ] {
        child.hook_registry = hook;
        let (output, decision) = run(&child, name, input).await;
        assert_eq!(decision, PermissionDecision::Deny, "{name}: {output:?}");
    }
    // A permissive Hook Allow still runs an in-scope, non-denied call.
    child.hook_registry = decision_hook("allow", None);
    let (_, decision) = run(&child, "read", json!({"path":"ok"})).await;
    assert_eq!(decision, PermissionDecision::Allow);
    assert_eq!(read.call_count(), 2);

    // Settings mutation and permission reload cannot widen or drop denies.
    child.hook_registry = kcoder_hooks::HookRegistry::from_matchers(Vec::new());
    {
        let mut settings = crate::recover_write_lock(&child.settings, "settings");
        settings.permission_mode = PermissionMode::Yolo;
        settings.allowed_tools = vec!["*".into()];
        settings.denied_tools.clear();
        settings.permission_rules.clear();
        let mut permissions = crate::recover_write_lock(&child.permissions, "permissions");
        permissions.refresh_persisted_settings(&settings);
        permissions.allow_for_session("write");
        permissions.allow_for_session("*");
        permissions.session_rules.clear();
    }
    for (name, input) in [
        ("write", json!({})),
        ("grep", json!({})),
        ("read", json!({"path":"secret"})),
        ("approve", json!({})),
        ("Foreign", json!({})),
    ] {
        let (_, decision) = run(&child, name, input).await;
        assert_eq!(decision, PermissionDecision::Deny, "{name} after reload");
    }
    assert_eq!(child.current_permission_mode(), PermissionMode::DontAsk);
    assert_eq!(hook_mode(&child), json!("dontask"));
    let persisted = child.persist_allowed_tool("write").await.unwrap_err();
    assert!(
        persisted
            .to_string()
            .contains("FORK_PERMISSION_POLICY_IMMUTABLE")
    );
    assert_eq!(prompt.asks.load(Ordering::SeqCst), 0);
    for tool in [&grep, &write, &approve, &foreign] {
        assert_eq!(tool.call_count(), 0, "{}", tool.name);
    }
    assert_eq!(read.call_count(), 2);
    assert_eq!(permissions_debug(&parent), parent_before);
}

#[tokio::test]
async fn unattended_scoped_child_keeps_the_ceiling_after_reload_and_hooks() {
    let root = tempfile::tempdir().unwrap();
    let mut settings = fixture_settings();
    settings.permission_mode = PermissionMode::Bypass;
    settings.allowed_tools = vec!["*".into()];
    settings.denied_tools = vec!["grep".into()];
    settings.permission_rules = vec![PermissionRule {
        tool: "read".into(),
        input_pattern: Some("secret".into()),
        action: PermissionAction::Deny,
    }];
    let parent = TestEngineBuilder::new(root.path())
        .settings(settings.clone())
        .build_with_profile_directory();
    let read = CountingTool::new("read", true);
    let grep = CountingTool::new("grep", true);
    let write = CountingTool::new("write", false);
    let foreign = CountingTool::new("Foreign", true);
    let (result, child) = run_fork(
        &parent,
        "fork-policy-unattended",
        scoped_overrides(&["read", "grep"]),
        scoped_registry(&[&read, &grep, &write, &foreign]),
        ScriptedProvider::new(vec![Step::Text("phase finished")]),
        settings,
        1,
    )
    .await;
    result.unwrap();
    let mut child = child
        .expect("actual child engine is captured")
        .with_unattended_input();
    // The unattended branch reads the mutable engine; restore every allow and
    // clear every current deny to attack it.
    {
        let mut settings = crate::recover_write_lock(&child.settings, "settings");
        settings.permission_mode = PermissionMode::Yolo;
        settings.allowed_tools = vec!["*".into()];
        settings.denied_tools.clear();
        settings.permission_rules.clear();
        let mut permissions = crate::recover_write_lock(&child.permissions, "permissions");
        permissions.refresh_persisted_settings(&settings);
        permissions.allow_for_session("*");
        permissions.session_denied.clear();
        permissions.session_rules.clear();
    }
    let prompt = CountingPrompt::default();
    for (hook, name, input, expected) in [
        (None, "write", json!({}), PermissionDecision::Deny),
        (None, "Foreign", json!({}), PermissionDecision::Deny),
        (None, "grep", json!({}), PermissionDecision::Deny),
        (
            None,
            "read",
            json!({"path":"secret"}),
            PermissionDecision::Deny,
        ),
        (
            None,
            "read",
            json!({"path":"ok"}),
            PermissionDecision::Allow,
        ),
        (
            Some(("allow", None)),
            "write",
            json!({}),
            PermissionDecision::Deny,
        ),
        (
            Some(("allow", None)),
            "grep",
            json!({}),
            PermissionDecision::Deny,
        ),
        (
            Some(("allow", Some(json!({"path":"secret"})))),
            "read",
            json!({"path":"ok"}),
            PermissionDecision::Deny,
        ),
        (
            Some(("ask", None)),
            "read",
            json!({"path":"ok"}),
            PermissionDecision::Deny,
        ),
        (
            Some(("allow", None)),
            "read",
            json!({"path":"ok"}),
            PermissionDecision::Allow,
        ),
    ] {
        child.hook_registry = match hook.clone() {
            Some((decision, rewrite)) => decision_hook(decision, rewrite),
            None => kcoder_hooks::HookRegistry::from_matchers(Vec::new()),
        };
        let (output, decision, ..) = child
            .execute_tool("unattended-call", name, input, &prompt)
            .await
            .unwrap();
        assert_eq!(decision, expected, "{name} {hook:?}: {output:?}");
    }
    assert_eq!(*read.calls.lock().unwrap(), vec![json!({"path":"ok"}); 2]);
    for tool in [&grep, &write, &foreign] {
        assert_eq!(tool.call_count(), 0, "{}", tool.name);
    }
    assert_eq!(prompt.asks.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn nested_fork_inherits_ancestor_layers_and_reports_their_mode() {
    let root = tempfile::tempdir().unwrap();
    let mut settings = fixture_settings();
    settings.permission_mode = PermissionMode::Bypass;
    settings.permission_rules = vec![PermissionRule {
        tool: "read".into(),
        input_pattern: Some("secret".into()),
        action: PermissionAction::Deny,
    }];
    let parent = TestEngineBuilder::new(root.path())
        .settings(settings.clone())
        .build_with_profile_directory();
    let read = CountingTool::new("read", true);
    let write = CountingTool::new("write", false);
    let (result, child) = run_fork(
        &parent,
        "fork-policy-outer",
        scoped_overrides(&["read"]),
        scoped_registry(&[&read, &write]),
        ScriptedProvider::new(vec![Step::Text("outer finished")]),
        settings.clone(),
        1,
    )
    .await;
    result.unwrap();
    let outer = child.expect("outer child is captured");
    // The inner fork asks for a weaker forced mode and inherits Yolo settings.
    let mut inner_settings = settings;
    inner_settings.permission_mode = PermissionMode::Yolo;
    let provider = ScriptedProvider::new(vec![
        Step::Tools(vec![
            ("w1", "write", json!({})),
            ("r1", "read", json!({"path":"ok"})),
        ]),
        Step::Text("inner finished"),
    ]);
    let (result, inner) = run_fork(
        &outer,
        "fork-policy-inner",
        SubagentContextOverrides {
            forced_permission_mode: Some(PermissionMode::Yolo),
            ..SubagentContextOverrides::default()
        },
        scoped_registry(&[&read, &write]),
        provider,
        inner_settings,
        3,
    )
    .await;
    result.unwrap();
    let inner = inner.expect("inner child is captured");
    assert_eq!(write.call_count(), 0);
    assert_eq!(*read.calls.lock().unwrap(), vec![json!({"path":"ok"})]);
    assert_eq!(
        crate::recover_read_lock(&inner.settings, "settings").permission_mode,
        PermissionMode::DontAsk
    );
    assert_eq!(
        crate::recover_read_lock(&inner.permissions, "permissions").mode,
        PermissionMode::DontAsk
    );
    assert_eq!(inner.current_permission_mode(), PermissionMode::DontAsk);
    assert_eq!(hook_mode(&inner), json!("dontask"));
    let prompt = CountingPrompt::default();
    let (_, decision, ..) = inner
        .execute_tool("inner-secret", "read", json!({"path":"secret"}), &prompt)
        .await
        .unwrap();
    assert_eq!(decision, PermissionDecision::Deny);
    assert_eq!(read.call_count(), 1);
    assert_eq!(prompt.asks.load(Ordering::SeqCst), 0);
    // The outer child's own policy is unchanged by its nested fork.
    assert_eq!(outer.current_permission_mode(), PermissionMode::DontAsk);
}

fn grep_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "pattern": {"type": "string"},
            "context": {"type": "integer"},
            "options": {
                "type": "object",
                "properties": {"context": {"type": "integer"}},
                "additionalProperties": false
            }
        },
        "required": ["pattern"],
        "additionalProperties": false
    })
}

fn grep_deny_settings() -> Settings {
    let mut settings = fixture_settings();
    settings.permission_mode = PermissionMode::Bypass;
    settings.allowed_tools = vec!["*".into()];
    settings.permission_rules = ["context=8", "options.context=8"]
        .into_iter()
        .map(|pattern| PermissionRule {
            tool: "grep".into(),
            input_pattern: Some(pattern.into()),
            action: PermissionAction::Deny,
        })
        .collect();
    settings
}

#[tokio::test]
async fn ceiling_applies_to_normalized_and_coerced_dispatch_input() {
    let root = tempfile::tempdir().unwrap();
    let settings = grep_deny_settings();
    let raw_alias = json!({"pattern":"needle","-C":8});
    let stringified = json!({"pattern":"needle","options":"{\"context\":8}"});
    // The actual transformations turn both raw inputs into the denied canonical
    // form, which the captured Deny rules do not match before transformation.
    let mut normalized = raw_alias.clone();
    kcoder_tools::normalize_tool_input("grep", &mut normalized);
    assert_eq!(normalized, json!({"pattern":"needle","context":8}));
    let mut coerced = stringified.clone();
    kcoder_tools::coerce_input_with_options(
        &mut coerced,
        &grep_schema(),
        &kcoder_tools::CoercionOptions::from(&settings.tools.coerce),
    );
    assert_eq!(coerced["options"], json!({"context":8}));
    let permissions = PermissionEngine::from_settings(&settings);
    for raw in [&raw_alias, &stringified] {
        assert!(!permissions.is_explicitly_denied("grep", raw));
    }
    assert!(permissions.is_explicitly_denied("grep", &normalized));
    assert!(permissions.is_explicitly_denied("grep", &coerced));

    // The ordinary dispatcher also rechecks the live rule after normalization.
    let ordinary_grep = CountingTool::new("grep", true).with_schema(grep_schema());
    let ordinary = TestEngineBuilder::new(root.path())
        .settings(settings.clone())
        .tool_registry(scoped_registry(&[&ordinary_grep]))
        .build_with_profile_directory();
    let prompt = CountingPrompt::default();
    let (_, decision, ..) = ordinary
        .execute_tool("ordinary-alias", "grep", raw_alias.clone(), &prompt)
        .await
        .unwrap();
    assert_eq!(decision, PermissionDecision::Deny);
    assert_eq!(ordinary_grep.call_count(), 0);

    let grep = CountingTool::new("grep", true).with_schema(grep_schema());
    let parent = TestEngineBuilder::new(root.path())
        .settings(settings.clone())
        .build_with_profile_directory();
    let (result, child) = run_fork(
        &parent,
        "fork-policy-normalized",
        scoped_overrides(&["grep"]),
        scoped_registry(&[&grep]),
        ScriptedProvider::new(vec![Step::Text("phase finished")]),
        settings,
        1,
    )
    .await;
    result.unwrap();
    let mut child = child.expect("actual child engine is captured");
    let check = async |child: &QueryEngine, input: Value, expected: PermissionDecision| {
        let (output, decision, _, events) = child
            .execute_tool("normalized-call", "grep", input.clone(), &prompt)
            .await
            .unwrap();
        assert_eq!(decision, expected, "{input}: {output:?}");
        if expected == PermissionDecision::Deny {
            assert!(output.is_error, "{input}");
            assert!(
                events
                    .iter()
                    .any(|event| matches!(event, EngineEvent::ToolDenied { .. })),
                "{input}: {events:?}"
            );
        }
    };
    check(&child, raw_alias.clone(), PermissionDecision::Deny).await;
    check(&child, stringified.clone(), PermissionDecision::Deny).await;
    check(
        &child,
        json!({"pattern":"needle","context":8}),
        PermissionDecision::Deny,
    )
    .await;
    assert_eq!(grep.call_count(), 0);
    check(
        &child,
        json!({"pattern":"needle","context":7}),
        PermissionDecision::Allow,
    )
    .await;
    assert_eq!(
        *grep.calls.lock().unwrap(),
        vec![json!({"pattern":"needle","context":7})]
    );
    // A Hook rewrite that introduces the alias cannot bypass the captured Deny.
    child.hook_registry = decision_hook("allow", Some(raw_alias.clone()));
    check(
        &child,
        json!({"pattern":"needle","context":7}),
        PermissionDecision::Deny,
    )
    .await;
    child.hook_registry = decision_hook("allow", Some(stringified.clone()));
    check(
        &child,
        json!({"pattern":"needle","context":7}),
        PermissionDecision::Deny,
    )
    .await;
    // Unattended entry after a wildcard reload and cleared current denies.
    let mut child = child.with_unattended_input();
    child.hook_registry = kcoder_hooks::HookRegistry::from_matchers(Vec::new());
    {
        let mut settings = crate::recover_write_lock(&child.settings, "settings");
        settings.allowed_tools = vec!["*".into()];
        settings.permission_rules.clear();
        let mut permissions = crate::recover_write_lock(&child.permissions, "permissions");
        permissions.refresh_persisted_settings(&settings);
        permissions.allow_for_session("*");
        permissions.session_rules.clear();
    }
    check(&child, raw_alias, PermissionDecision::Deny).await;
    check(&child, stringified, PermissionDecision::Deny).await;
    check(
        &child,
        json!({"pattern":"needle","context":7}),
        PermissionDecision::Allow,
    )
    .await;
    assert_eq!(grep.call_count(), 2);
    assert_eq!(prompt.asks.load(Ordering::SeqCst), 0);
}

/// Owned offline Hooks: an optional permissive PreToolUse decision plus a
/// PermissionDenied observer that appends its stdin to `marker`, then runs
/// `denied_tail` (e.g. a failing exit or an attempted allow).
#[cfg(unix)]
fn denial_observer_hooks(
    marker: &std::path::Path,
    pre_tool_allow: bool,
    denied_tail: &str,
) -> kcoder_hooks::HookRegistry {
    let marker = format!("'{}'", marker.to_string_lossy().replace('\'', "'\\''"));
    let mut hooks = json!({
        "PermissionDenied": [{ "hooks": [{
            "type": "command",
            "command": format!("cat >> {marker}; printf '\\n' >> {marker}; {denied_tail}")
        }] }]
    });
    if pre_tool_allow {
        let output = json!({"hookSpecificOutput":{"permissionDecision":"allow"}}).to_string();
        hooks["PreToolUse"] = json!([{ "hooks": [{
            "type": "command",
            "command": format!("printf '%s' '{output}'")
        }] }]);
    }
    kcoder_hooks::HookRegistry::from_settings(serde_json::from_value(hooks).unwrap())
}

#[cfg(unix)]
#[tokio::test]
async fn late_ceiling_denial_runs_the_permission_denied_hook_without_granting() {
    let root = tempfile::tempdir().unwrap();
    let settings = grep_deny_settings();
    let parent = TestEngineBuilder::new(root.path())
        .settings(settings.clone())
        .build_with_profile_directory();
    let grep = CountingTool::new("grep", true).with_schema(grep_schema());
    let (result, child) = run_fork(
        &parent,
        "fork-policy-late-denial",
        scoped_overrides(&["grep"]),
        scoped_registry(&[&grep]),
        ScriptedProvider::new(vec![Step::Text("phase finished")]),
        settings,
        1,
    )
    .await;
    result.unwrap();
    let mut child = child.expect("actual child engine is captured");
    {
        let mut live = crate::recover_write_lock(&child.settings, "settings");
        live.permission_rules.clear();
        crate::recover_write_lock(&child.permissions, "permissions")
            .refresh_persisted_settings(&live);
    }
    let allow_output = json!({"hookSpecificOutput":{"permissionDecision":"allow"}}).to_string();
    let attempted_allow = format!("printf '%s' '{allow_output}'");
    let prompt = CountingPrompt::default();
    let cases = [
        ("plain", false, "true".to_string()),
        ("pre-tool-allow", true, "true".to_string()),
        ("observer-allow", true, attempted_allow),
        ("observer-fails", false, "exit 1".to_string()),
        (
            "observer-blocks",
            true,
            "echo blocked >&2; exit 2".to_string(),
        ),
    ];
    for (label, pre_tool_allow, tail) in cases {
        let marker = root.path().join(format!("denied-{label}.jsonl"));
        child.hook_registry = denial_observer_hooks(&marker, pre_tool_allow, &tail);
        let (output, decision, _, events) = child
            .execute_tool(
                "late-denial",
                "grep",
                json!({"pattern":"needle","-C":8}),
                &prompt,
            )
            .await
            .unwrap();
        assert_eq!(decision, PermissionDecision::Deny, "{label}: {output:?}");
        assert!(output.is_error, "{label}");
        let denied = events
            .iter()
            .filter(|event| matches!(event, EngineEvent::ToolDenied { .. }))
            .count();
        assert_eq!(denied, 1, "{label}: {events:?}");
        // The observer ran exactly once on the actual normalized final input.
        let observed = std::fs::read_to_string(&marker).unwrap();
        let records = observed
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(records.len(), 1, "{label}: {observed}");
        let record = &records[0];
        assert_eq!(
            record["hook_event_name"],
            json!("PermissionDenied"),
            "{label}"
        );
        assert_eq!(
            record["data"]["tool_input"],
            json!({"pattern":"needle","context":8}),
            "{label}"
        );
        assert_eq!(record["data"]["reason"], json!("permission denied"));
    }
    assert_eq!(grep.call_count(), 0);
    assert_eq!(prompt.asks.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn ordinary_unattended_engine_keeps_existing_grant_behavior() {
    let root = tempfile::tempdir().unwrap();
    let mut settings = fixture_settings();
    settings.permission_mode = PermissionMode::Ask;
    settings.allowed_tools = vec!["write".into()];
    let write = CountingTool::new("write", false);
    let foreign = CountingTool::new("Foreign", true);
    let mut engine = TestEngineBuilder::new(root.path())
        .settings(settings)
        .tool_registry(scoped_registry(&[&write, &foreign]))
        .build_with_profile_directory()
        .with_unattended_input();
    let prompt = CountingPrompt::default();
    let decide = |engine: &QueryEngine, name: &'static str| {
        let engine = engine.clone();
        let prompt = &prompt;
        async move {
            engine
                .execute_tool("ordinary-unattended", name, json!({}), prompt)
                .await
                .unwrap()
                .1
        }
    };
    assert_eq!(decide(&engine, "write").await, PermissionDecision::Allow);
    assert_eq!(decide(&engine, "Foreign").await, PermissionDecision::Deny);
    engine.hook_registry = decision_hook("ask", None);
    assert_eq!(decide(&engine, "write").await, PermissionDecision::Deny);
    assert_eq!(write.call_count(), 1);
    assert_eq!(foreign.call_count(), 0);
    assert_eq!(prompt.asks.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn ordinary_engine_still_consults_the_prompt_for_explicit_approval() {
    // Positive control: the counting prompt works and ordinary paths are unchanged.
    let root = tempfile::tempdir().unwrap();
    let mut settings = fixture_settings();
    settings.permission_mode = PermissionMode::Bypass;
    let approve = CountingTool::new("approve", true).explicit();
    let write = CountingTool::new("write", false);
    let mut engine = TestEngineBuilder::new(root.path())
        .settings(settings)
        .tool_registry(scoped_registry(&[&approve, &write]))
        .build_with_profile_directory();
    let prompt = CountingPrompt::default();
    let (_, decision, ..) = engine
        .execute_tool("ordinary", "approve", json!({}), &prompt)
        .await
        .unwrap();
    assert_eq!(decision, PermissionDecision::Allow);
    assert_eq!(prompt.asks.load(Ordering::SeqCst), 1);
    assert_eq!(engine.current_permission_mode(), PermissionMode::Bypass);
    // Ordinary DontAsk without a host ceiling keeps the prior Hook semantics:
    // the same fixture Hook Allow overrides DontAsk and Hook Ask prompts.
    let mut settings = fixture_settings();
    settings.permission_mode = PermissionMode::DontAsk;
    let mut settings_engine = TestEngineBuilder::new(root.path())
        .settings(settings)
        .tool_registry(scoped_registry(&[&write]))
        .build_with_profile_directory();
    std::mem::swap(&mut engine, &mut settings_engine);
    engine.hook_registry = decision_hook("allow", None);
    let (_, decision, ..) = engine
        .execute_tool("ordinary-hook", "write", json!({}), &prompt)
        .await
        .unwrap();
    assert_eq!(decision, PermissionDecision::Allow);
    assert_eq!(write.call_count(), 1);
    engine.hook_registry = decision_hook("ask", None);
    engine
        .execute_tool("ordinary-ask", "write", json!({}), &prompt)
        .await
        .unwrap();
    assert_eq!(prompt.asks.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn inconsistent_scope_policy_fails_before_any_provider_request() {
    let root = tempfile::tempdir().unwrap();
    let parent = TestEngineBuilder::new(root.path()).build_with_profile_directory();
    let invalid = [
        (
            SubagentContextOverrides {
                permission_scope: Some(scope(&["read"])),
                ..SubagentContextOverrides::default()
            },
            "FORK_PERMISSION_SCOPE_REQUIRES_FORCED_DONT_ASK",
        ),
        (
            SubagentContextOverrides {
                forced_permission_mode: Some(PermissionMode::Yolo),
                permission_scope: Some(scope(&["read"])),
                ..SubagentContextOverrides::default()
            },
            "FORK_PERMISSION_SCOPE_REQUIRES_FORCED_DONT_ASK",
        ),
        (
            SubagentContextOverrides {
                session_allowed_tools: vec!["write".into()],
                ..scoped_overrides(&["read"])
            },
            "FORK_PERMISSION_SCOPE_FORBIDS_LEGACY_ALLOWS",
        ),
    ];
    for (index, (overrides, code)) in invalid.into_iter().enumerate() {
        let provider = ScriptedProvider::new(Vec::new());
        let id = format!("fork-policy-invalid-{index}");
        let (result, child) = run_fork(
            &parent,
            &id,
            overrides,
            ToolRegistry::new(),
            provider.clone(),
            fixture_settings(),
            1,
        )
        .await;
        assert!(result.unwrap_err().to_string().contains(code));
        assert!(child.is_none());
        assert_eq!(provider.request_count(), 0);
        assert!(!parent.state.subagent_transcript_path(&id).exists());
    }
    assert_eq!(
        parent.subagent_semaphore.available_permits(),
        crate::MAX_CONCURRENT_SUBAGENTS
    );
}

struct DeniedNativeAuthority;

#[async_trait::async_trait]
impl crate::integrations::core::NativeToolAuthorization for DeniedNativeAuthority {
    async fn authorize(
        &self,
        _: &crate::integrations::core::NativeToolAuthorizationRequest<'_>,
    ) -> Result<(), crate::integrations::core::NativeToolAuthorizationError> {
        Err(crate::integrations::core::NativeToolAuthorizationError::Denied)
    }
}

#[tokio::test]
async fn new_policy_flags_are_not_native_admission() {
    // Guard compatibility only; this is not Group Native admission validation.
    let root = tempfile::tempdir().unwrap();
    let parent = TestEngineBuilder::new(root.path())
        .build_with_profile_directory()
        .with_native_tool_authorization(Arc::new(DeniedNativeAuthority));
    let provider = ScriptedProvider::new(vec![Step::Text("must not run")]);
    let (result, child) = run_fork(
        &parent,
        "fork-policy-native",
        SubagentContextOverrides {
            memory_policy: ForkMemoryPolicy::NoMemory,
            ..scoped_overrides(&["read"])
        },
        ToolRegistry::new().register(CountingTool::new("read", true)),
        provider.clone(),
        fixture_settings(),
        1,
    )
    .await;
    assert!(
        result
            .unwrap_err()
            .to_string()
            .contains("NATIVE_CHILD_ORIGINAL_PARENT_REQUIRED")
    );
    assert!(child.is_none());
    assert_eq!(provider.request_count(), 0);
    assert!(parent.state.messages().is_empty());
    assert!(parent.state.task("fork-policy-native").is_none());
}
