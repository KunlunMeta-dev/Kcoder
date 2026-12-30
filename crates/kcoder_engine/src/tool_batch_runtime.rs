//! Tool batch runtime within the shared engine ownership boundary.

use super::*;

struct ToolPhaseTiming<'a> {
    tool: &'a str,
    phase: &'static str,
    started: Option<Instant>,
}

impl<'a> ToolPhaseTiming<'a> {
    fn new(tool: &'a str, phase: &'static str) -> Self {
        Self {
            tool,
            phase,
            started: tracing::enabled!(target: "kcoder::tool_timing", tracing::Level::DEBUG)
                .then(Instant::now),
        }
    }
}

impl Drop for ToolPhaseTiming<'_> {
    fn drop(&mut self) {
        if let Some(started) = self.started {
            tracing::debug!(target: "kcoder::tool_timing", tool = self.tool, phase = self.phase,
                phase_us = started.elapsed().as_micros() as u64, "tool dispatch phase");
        }
    }
}

pub(super) fn is_shortenable_wait(name: &str) -> bool {
    matches!(name, "Sleep" | "wait")
}

pub(super) fn should_retry_shell_without_sandbox(
    tool_name: &str,
    sandbox_config: &kcoder_types::SandboxConfig,
    escalated_attempts: usize,
) -> bool {
    is_shell_tool_name(tool_name)
        && sandbox_config.allow_shell_escalation
        && escalated_attempts < sandbox_config.shell_escalation_max_attempts
}

pub(super) fn sandbox_escalation_request_context(
    tool: &dyn kcoder_tools::Tool,
    input: &Value,
    reason: &str,
    output: Option<&str>,
) -> PermissionRequestContext {
    let mut context = request_context_for(tool, input);
    context.description = format!(
        "Sandbox escalation requested for `{}`. The first attempt was denied by the sandbox: {}. Retry without the sandbox only if this command is necessary and trusted.\n\n{}",
        context.tool_name, reason, context.description
    );
    context
        .detail_lines
        .push(format!("Sandbox denial: {reason}"));
    if let Some(output) = output.filter(|text| !text.trim().is_empty()) {
        context.detail_lines.push(format!(
            "Sandboxed output preview: {}",
            truncate_chars(output, 500)
        ));
    }
    context
}

pub(super) fn effective_tool_timeout_ms(
    tool_name: &str,
    input: &mut Value,
    default_timeout_ms: u64,
) -> u64 {
    if tool_name == "wait" {
        return 20_000;
    }

    // Agent tools and Strict Goal verifiers manage their own lifecycles; a generic tool timeout would kill valid blocking calls.
    if matches!(
        tool_name,
        "spawn_agent" | "explore_agent" | "PlanAgent" | "update_goal"
    ) {
        return 0;
    }

    let default_timeout = default_timeout_ms.max(1);

    if matches!(tool_name, "bash" | "PowerShell") {
        let Some(input_object) = input.as_object_mut() else {
            return default_timeout;
        };
        if let Some(timeout) = input_object.get("timeout").and_then(Value::as_u64) {
            let explicit_timeout = timeout.max(1);
            input_object.insert(
                "timeout".to_string(),
                Value::Number(serde_json::Number::from(explicit_timeout)),
            );
            return explicit_timeout;
        }
        input_object.insert(
            "timeout".to_string(),
            Value::Number(serde_json::Number::from(default_timeout)),
        );
    }

    default_timeout
}

pub(super) fn unknown_tool_output(name: &str, tools: &ToolRegistry) -> ToolOutput {
    let guidance = if tools.names().is_empty() {
        "Available tools: none."
    } else {
        // Registered tools can include hidden Goal, permission, or edit-surface
        // entries. Only the request's attached definitions grant callability.
        "Use only the tool definitions attached to the current request; do not infer availability from the backing registry or earlier turns."
    };
    ToolOutput::error(format!(
        "Unknown tool `{name}`. This tool is not available in the current execution context. {guidance}"
    ))
}

pub(super) fn permission_capability_class(tool_name: &str) -> String {
    match tool_name.to_ascii_lowercase().as_str() {
        "read" | "grep" | "glob" | "ls" | "find" | "ctx_inspect" => "filesystem_read".to_string(),
        "write" | "edit" | "apply_patch" => "filesystem_write".to_string(),
        "bash" | "powershell" => "shell_execute".to_string(),
        "agent" | "spawn_agent" | "explore_agent" | "wait_agent" | "sendmessage"
        | "send_message" => "subagent_control".to_string(),
        "skill" | "discover_skills" | "skill_guard" => "project_skill".to_string(),
        "web" | "web_search" | "web_fetch" | "web_browser" => "network_access".to_string(),
        "askuserquestion" | "ask_user_question" | "exitplanmode" => "user_elicitation".to_string(),
        "enterplanmode" => "task_state".to_string(),
        name if name.starts_with("goal")
            || name.starts_with("task")
            || name.starts_with("todo") =>
        {
            "task_state".to_string()
        }
        other => format!("tool:{other}"),
    }
}

pub(super) fn permission_capability_hint(capability: &str) -> &'static str {
    match capability {
        "filesystem_read" => "allow the required read/glob/grep operations",
        "filesystem_write" => "allow scoped write/edit operations in the target worktree",
        "shell_execute" => "allow the required scoped shell or test command",
        "subagent_control" => "allow the requested sub-agent operation",
        "project_skill" => "trust the project and allow the required Skill",
        "network_access" => "allow the required network tool",
        "user_elicitation" => "run interactively or provide the missing decision up front",
        "task_state" => "allow the required task or goal state operation",
        _ => "allow the denied tool explicitly",
    }
}

pub(super) fn is_goal_tool_name(name: &str) -> bool {
    matches!(name, "get_goal" | "create_goal" | "update_goal")
}

pub(super) fn is_user_elicitation_tool_name(name: &str) -> bool {
    matches!(
        name,
        "AskUserQuestion" | "ask_user_question" | "ExitPlanMode"
    )
}

pub(super) fn is_async_user_question_tool_name(name: &str) -> bool {
    name == "AskUserQuestionAsync"
}

/// True when `name` is an edit-surface tool that the current configuration
/// hides from the model. Hidden tools stay registered so restored sessions
/// keep replaying; execution is rejected by `execute_tool_with_registry`.
pub(crate) fn edit_surface_is_hidden(surface: kcoder_config::FileEditSurface, name: &str) -> bool {
    matches!(name, "edit" | "apply_patch") && name != surface.as_str()
}

#[cfg(unix)]
fn bounded_builtin_pwd(input: &Value, foreground_budget_ms: u64) -> bool {
    input
        .get("run_in_background")
        .is_none_or(|value| value.is_null() || value.as_bool() == Some(false))
        && input
            .get("timeout")
            .and_then(Value::as_u64)
            .is_some_and(|ms| ms <= foreground_budget_ms)
        && matches!(
            input.get("command").and_then(Value::as_str).map(str::trim),
            Some("pwd" | "pwd -L" | "pwd -P")
        )
}

#[cfg(unix)]
fn uses_system_bash() -> bool {
    let shell = std::env::var("SHELL").unwrap_or_default();
    if std::path::Path::new(&shell)
        .file_name()
        .and_then(std::ffi::OsStr::to_str)
        .is_some_and(|name| name.contains("bash"))
    {
        matches!(shell.as_str(), "/bin/bash" | "/usr/bin/bash")
    } else {
        std::path::Path::new("/bin/bash").is_file()
    }
}

impl QueryEngine {
    fn can_share_builtin_pwd(&self, tool: &dyn kcoder_tools::Tool, input: &Value) -> bool {
        // Login snapshots can redefine builtins. Restrict this lane to the exact
        // system-shell command with no ready snapshot or verifier bootstrap.
        #[cfg(unix)]
        if tool.type_id() == std::any::TypeId::of::<kcoder_tools::BashTool>() {
            let budget = recover_read_lock(&self.settings, "settings")
                .tool_limits
                .foreground_budget_ms
                .for_tool("bash");
            return bounded_builtin_pwd(input, budget)
                && uses_system_bash()
                && (self.hook_registry.disabled || self.hook_registry.settings_hooks.is_empty())
                && self.shell_environment_snapshot.ready_path().is_none()
                && self
                    .shell_environment_snapshot
                    .verifier_ready_path()
                    .is_none()
                && recover_read_lock(&self.shell_isolation_root, "shell_isolation_root").is_none();
        }
        let _ = (tool, input);
        false
    }
}

impl QueryEngine {
    pub(super) fn can_schedule_independently(
        &self,
        tool: &dyn kcoder_tools::Tool,
        input: &Value,
    ) -> bool {
        tool.is_concurrency_safe(input)
            || (self.shared_inspection(tool, input)
                && recover_read_lock(&self.permissions, "permissions")
                    .would_allow_without_prompt(tool, input))
    }

    // A tool may have both inspection and mutation forms. Require a concrete
    // implementation, no rewriting hooks and an independent read for this input.
    fn shared_inspection(&self, tool: &dyn kcoder_tools::Tool, input: &Value) -> bool {
        use std::any::TypeId;
        let kind = tool.type_id();
        let eligible = if kind == TypeId::of::<kcoder_tools::ConfigTool>() {
            input.is_object() && input.get("value").is_none()
        } else if kind == TypeId::of::<kcoder_tools::WorkflowDraftTool>() {
            input.get("action").and_then(Value::as_str) == Some("help")
        } else if kind == TypeId::of::<kcoder_tools::DiscoverSkillsTool>() {
            !self
                .workspace_persistence_mode
                .allows_implicit_project_writes()
        } else {
            kcoder_tools::is_builtin_shell_inspection(tool, input)
        };
        if !eligible || self.fork_permission_ceiling.is_some() {
            return false;
        }
        let name = tool.name();
        ![
            kcoder_hooks::HookEvent::PreToolUse,
            kcoder_hooks::HookEvent::PostToolUse,
            kcoder_hooks::HookEvent::PostToolUseFailure,
        ]
        .into_iter()
        .any(|event| self.hook_registry.has_hook_actions(event, Some(&name)))
    }
}

impl ToolUseGroup {
    fn includes_shell(&self) -> bool {
        self.items
            .first()
            .is_some_and(|item| is_shell_tool_name(&item.name))
    }

    pub(super) fn concurrency(&self, engine: &QueryEngine) -> usize {
        if self.sequential {
            1
        } else if self.launches_subagents {
            effective_max_concurrent_subagents(&recover_read_lock(&engine.settings, "settings"))
        } else if self.includes_shell() {
            // Limit child processes and output buffers, especially on Windows.
            self.items.len().min(4)
        } else {
            self.items.len()
        }
    }
}

pub(super) fn partition_tool_uses(
    engine: &QueryEngine,
    tool_uses: Vec<ToolUseItem>,
    registry: &ToolRegistry,
    deferred: Option<&crate::tool_search_runtime::DeferredToolsSnapshot>,
) -> Vec<ToolUseGroup> {
    let mut groups: Vec<ToolUseGroup> = Vec::new();
    for item in tool_uses {
        // Fail closed: a name missing from this request's registry (unsolicited,
        // misspelled or since-removed) has no concurrency evidence, so it runs
        // in an ordered group and is rejected there by normal dispatch.
        let is_safe = if item.name == "tool_execute" {
            deferred.is_some_and(|deferred| {
                crate::deferred_tool_dispatch::deferred_tool_is_concurrency_safe(
                    engine,
                    registry,
                    deferred,
                    &item.input,
                )
            })
        } else {
            registry
                .get(&item.name)
                .is_some_and(|tool| engine.can_schedule_independently(tool.as_ref(), &item.input))
        };
        let sequential = !is_safe;
        let launches_subagents = is_safe && is_subagent_launcher(&item.name);
        if let Some(last) = groups.last_mut()
            && last.sequential == sequential
            && last.launches_subagents == launches_subagents
            && (sequential || last.includes_shell() == is_shell_tool_name(&item.name))
        {
            last.items.push(item);
            continue;
        }
        groups.push(ToolUseGroup {
            sequential,
            launches_subagents,
            items: vec![item],
        });
    }
    groups
}

fn is_subagent_launcher(name: &str) -> bool {
    matches!(name, "spawn_agent" | "explore_agent" | "PlanAgent")
}

fn tool_permission_revoked(
    permissions: &PermissionEngine,
    tool: &dyn kcoder_tools::Tool,
    name: &str,
    input: &Value,
    approved: bool,
) -> bool {
    permissions.is_explicitly_denied(name, input)
        || (!approved && permissions.decide(tool, input) != PermissionDecision::Allow)
}

struct SubagentAdmissionPermission {
    permissions: Arc<RwLock<PermissionEngine>>,
    tool: Arc<dyn kcoder_tools::Tool>,
    name: String,
    input: Value,
    approved: bool,
}

#[async_trait::async_trait]
impl kcoder_tools::NativeTransportAuthorization for SubagentAdmissionPermission {
    async fn verify(&self) -> std::result::Result<(), ToolError> {
        let permissions = recover_read_lock(&self.permissions, "permissions");
        if tool_permission_revoked(
            &permissions,
            self.tool.as_ref(),
            &self.name,
            &self.input,
            self.approved,
        ) {
            return Err(ToolError::Execution(
                "Tool was not executed: permission revoked or changed before dispatch".into(),
            ));
        }
        Ok(())
    }
}

pub(super) enum ToolBatchEvent<T> {
    Started { id: String, name: String },
    Completed(T),
}

pub(super) fn tool_batch_events<T, F>(
    items: Vec<ToolUseItem>,
    concurrency: usize,
    invoke: impl Fn(ToolUseItem) -> F,
) -> impl Stream<Item = ToolBatchEvent<T>> + Unpin
where
    F: std::future::Future<Output = T>,
{
    futures::stream::iter(items).flat_map_unordered(concurrency, move |item| {
        let wait_for_admission = is_subagent_launcher(&item.name);
        let start = ToolBatchEvent::Started { id: item.id.clone(), name: item.name.clone() };
        let call = invoke(item);
        Box::pin(async_stream::stream! {
            if wait_for_admission {
                let (started, observed) = tokio::sync::oneshot::channel();
                let mut call = Box::pin(kcoder_tools::agent::observe_subagent_launch(started, call));
                tokio::select! {
                    biased;
                    admitted = observed => {
                        if let Ok(ack) = admitted {
                            yield start;
                            let _ = ack.send(());
                        }
                        yield ToolBatchEvent::Completed(call.await);
                    }
                    result = &mut call => yield ToolBatchEvent::Completed(result),
                }
            } else {
                yield start;
                yield ToolBatchEvent::Completed(call.await);
            }
        })
    })
}

#[cfg(all(test, unix))]
#[test]
fn builtin_pwd_requires_literal_foreground_input() {
    let check = |input| bounded_builtin_pwd(&input, 1_000);
    assert!(check(
        serde_json::json!({"command": "pwd -P", "timeout": 500})
    ));
    assert!(!check(
        serde_json::json!({"command": "pwd", "timeout": 1_001})
    ));
    assert!(!check(
        serde_json::json!({"command": "pwd", "timeout": 500, "run_in_background": true})
    ));
    assert!(!check(
        serde_json::json!({"command": "pwd; cat README.md", "timeout": 500})
    ));
    assert!(!check(
        serde_json::json!({"command": "pwd > wd.txt", "timeout": 500})
    ));
}

#[derive(Clone, Copy)]
pub(super) enum ToolInvocationOrigin {
    Model,
    App,
    PeerNotice,
}
fn visible_at_origin(tool: &dyn kcoder_tools::Tool, origin: ToolInvocationOrigin) -> bool {
    match origin {
        ToolInvocationOrigin::Model => tool.is_model_visible(),
        ToolInvocationOrigin::PeerNotice => {
            let value: &dyn std::any::Any = tool;
            tool.is_model_visible()
                && value.is::<kcoder_tools::session_messages::SendSessionMessageTool>()
        }
        ToolInvocationOrigin::App => {
            tool.is_app_visible()
                && matches!(
                    tool.source(),
                    kcoder_tools::ToolSource::Mcp { .. } | kcoder_tools::ToolSource::Plugin { .. }
                )
        }
    }
}

pub(super) struct ToolExecutionScope<'a> {
    pub active_tools: &'a ToolRegistry,
    pub arrangement_mode: bool,
    pub origin: ToolInvocationOrigin,
    pub wait_shortening: Option<kcoder_tools::WaitShortening>,
}

impl QueryEngine {
    /// Trusted host entrypoint. Tool policy, permissions, Hooks and the execution
    /// gate are shared with model calls; the UI never supplies this origin flag.
    pub async fn execute_app_tool<P: PermissionPrompt>(
        &self,
        id: &str,
        name: &str,
        input: Value,
        prompt: &P,
    ) -> Result<(
        ToolOutput,
        PermissionDecision,
        Option<Value>,
        Vec<EngineEvent>,
    )> {
        anyhow::ensure!(
            self.inline_widgets_enabled(),
            "Application tools require an authorized kworker presentation"
        );
        let arrangement_mode = self.is_arrangement_mode_active();
        let mut active_tools = self.active_tool_registry_for_mode(arrangement_mode);
        for tool in self.deferred_tools_snapshot().tools.all() {
            if active_tools.get(&tool.name()).is_none() {
                active_tools = active_tools.register_arc(tool);
            }
        }
        self.execute_tool_in_scope(
            id,
            name,
            input,
            prompt,
            ToolExecutionScope {
                active_tools: &active_tools,
                arrangement_mode,
                origin: ToolInvocationOrigin::App,
                wait_shortening: None,
            },
        )
        .await
    }

    pub(super) async fn execute_tool(
        &self,
        id: &str,
        name: &str,
        input: serde_json::Value,
        prompt: &dyn PermissionPrompt,
    ) -> Result<(
        ToolOutput,
        PermissionDecision,
        Option<Value>,
        Vec<EngineEvent>,
    )> {
        let arrangement_mode = self.is_arrangement_mode_active();
        let active_tools = self.active_tool_registry_for_mode(arrangement_mode);
        let deferred = self.deferred_tools_snapshot();
        self.execute_model_request_tool(
            id,
            name,
            input,
            prompt,
            crate::deferred_tool_dispatch::ModelToolRegistry {
                native: &active_tools,
                deferred: &deferred,
                arrangement_mode,
                wait_shortening: None,
            },
        )
        .await
    }

    pub(super) async fn execute_tool_with_registry(
        &self,
        id: &str,
        name: &str,
        input: serde_json::Value,
        prompt: &dyn PermissionPrompt,
        active_tools: &ToolRegistry,
        arrangement_mode: bool,
    ) -> Result<(
        ToolOutput,
        PermissionDecision,
        Option<Value>,
        Vec<EngineEvent>,
    )> {
        self.execute_tool_in_scope(
            id,
            name,
            input,
            prompt,
            ToolExecutionScope {
                active_tools,
                arrangement_mode,
                origin: ToolInvocationOrigin::Model,
                wait_shortening: None,
            },
        )
        .await
    }

    pub(super) async fn execute_tool_in_scope(
        &self,
        id: &str,
        name: &str,
        input: Value,
        prompt: &dyn PermissionPrompt,
        scope: ToolExecutionScope<'_>,
    ) -> Result<(
        ToolOutput,
        PermissionDecision,
        Option<Value>,
        Vec<EngineEvent>,
    )> {
        let denied_prompt = kcoder_permissions::AutoDenyPrompt;
        let prompt: &dyn PermissionPrompt = if self.unattended_input {
            &denied_prompt
        } else {
            prompt
        };
        let bound_prompt = prompt.bind_tool_call_in_workspace(id, &self.state.cwd());
        let prompt: &dyn PermissionPrompt = bound_prompt.as_deref().unwrap_or(prompt);
        let ToolExecutionScope {
            active_tools,
            arrangement_mode,
            origin,
            wait_shortening,
        } = scope;
        let mut events: Vec<EngineEvent> = Vec::new();
        if self.channel_tool_is_disabled(name) {
            return Ok((
                ToolOutput::error(format!(
                    "CHANNEL_TOOL_DISABLED: {name} is disabled by the channel tool restrictions; the tool was not executed"
                )),
                PermissionDecision::Deny,
                None,
                events,
            ));
        }
        let Some(tool) = active_tools.get(name) else {
            debug!("model requested unavailable tool `{}`", name);
            return Ok((
                unknown_tool_output(name, active_tools),
                PermissionDecision::Deny,
                None,
                events,
            ));
        };
        let visible = visible_at_origin(tool.as_ref(), origin);
        if !visible {
            return Ok((
                ToolOutput::error("This tool is not available to the current request origin"),
                PermissionDecision::Deny,
                None,
                events,
            ));
        }
        if !self.collaboration_allows_input(tool.as_ref(), &input) {
            return Ok((
                ToolOutput::error("The selected collaboration mode does not allow this tool input"),
                PermissionDecision::Deny,
                None,
                events,
            ));
        }
        if !self.is_subagent_question_tool(name)
            && !self.client_questions_supported
            && is_user_elicitation_tool_name(name)
        {
            return Ok((
                ToolOutput::error(
                    "This client does not support user elicitation; the tool was not executed",
                ),
                PermissionDecision::Deny,
                None,
                events,
            ));
        }
        if is_async_user_question_tool_name(name) && !self.async_user_questions_available() {
            return Ok((
                ToolOutput::error(
                    "Asynchronous user questions are unavailable for this host or task; the tool was not executed",
                ),
                PermissionDecision::Deny,
                None,
                events,
            ));
        }
        if !self.is_subagent_question_tool(name)
            && self.permission_mode_suppresses_user_elicitation()
            && is_user_elicitation_tool_name(name)
        {
            return Ok((
                ToolOutput::error(format!(
                    "Tool {name} was not executed: yolo mode does not ask the user. Make a reasonable assumption, continue autonomously, and report any important assumption in the final answer."
                )),
                PermissionDecision::Deny,
                None,
                events,
            ));
        }
        if is_goal_tool_name(name) && !recover_read_lock(&self.settings, "settings").goal_enabled {
            return Ok((
                ToolOutput::error(
                    "The `/goal` feature is disabled. Ask the user to run `/set goal_enabled true` before using goal tools.",
                ),
                PermissionDecision::Deny,
                None,
                events,
            ));
        }

        let hidden_edit = edit_surface_is_hidden(self.file_edit_surface, name);
        if hidden_edit {
            let active = self.file_edit_surface.as_str();
            return Ok((
                ToolOutput::error(format!(
                    "Tool {name} was not executed: the configured file-edit surface is \
                     `{active}`. Use that tool instead."
                )),
                PermissionDecision::Deny,
                None,
                events,
            ));
        }

        let _peer_invocation = match self.begin_peer_tool_invocation().await {
            Ok(invocation) => invocation,
            Err(reason) => {
                events.push(EngineEvent::ToolDenied {
                    id: id.into(),
                    name: name.into(),
                    reason: reason.clone(),
                });
                return Ok((
                    ToolOutput::error(reason),
                    PermissionDecision::Deny,
                    None,
                    events,
                ));
            }
        };
        if let Err(reason) = self.authorize_peer_tool_continuation().await {
            events.push(EngineEvent::ToolDenied {
                id: id.into(),
                name: name.into(),
                reason: reason.clone(),
            });
            return Ok((
                ToolOutput::error(reason),
                PermissionDecision::Deny,
                None,
                events,
            ));
        }
        if let Err(error) = self
            .authorize_native_tool(
                active_tools,
                &tool,
                name,
                &input,
                false,
                crate::integrations::core::NativeToolAuthorizationPhase::Admission,
            )
            .await
        {
            let reason = error.to_string();
            events.push(EngineEvent::ToolDenied {
                id: id.into(),
                name: name.into(),
                reason: reason.clone(),
            });
            return Ok((
                ToolOutput::error(reason),
                PermissionDecision::Deny,
                None,
                events,
            ));
        }

        // --- Built-in TDD gate ---
        let tdd_decision = if self.is_luna_mode_active() {
            tdd_guard::TddGateDecision::Allow
        } else {
            let tdd_gate = recover_read_lock(&self.settings, "settings").tdd_gate;
            tdd_guard::decision(name, &input, &self.cwd, tdd_gate)
        };
        if tdd_decision.should_activate_skill() {
            self.activate_skill_if_available(TDD_SKILL_NAME);
        }
        match tdd_decision {
            tdd_guard::TddGateDecision::Block(error) => {
                return Ok((
                    ToolOutput::error(error),
                    PermissionDecision::Deny,
                    None,
                    events,
                ));
            }
            tdd_guard::TddGateDecision::Warn(text) => {
                events.push(EngineEvent::HookMessage {
                    text,
                    is_error: false,
                });
            }
            tdd_guard::TddGateDecision::Allow => {}
        }

        // The orchestration machine transformer must run before user hooks so hooks receive the complete transformed result.
        let input = if self.state.session_mode().is_orchestrate() {
            let settings = recover_read_lock(&self.settings, "settings").clone();
            match orchestrate::input::transform_input(&self.cwd, &settings, name, input) {
                Ok(input) => input,
                Err(error) => {
                    return Ok((
                        ToolOutput::error(format!(
                            "Orchestrate input transformation failed: {error:#}"
                        )),
                        PermissionDecision::Deny,
                        None,
                        events,
                    ));
                }
            }
        } else {
            input
        };

        // --- PreToolUse hooks ---
        let pre_results = if self
            .hook_registry
            .has_hook_actions(kcoder_hooks::HookEvent::PreToolUse, Some(name))
        {
            let pre_input = self
                .hook_input(kcoder_hooks::HookEvent::PreToolUse, name, input.clone())
                .with_extra("tool_name", serde_json::json!(name))
                .with_extra("tool_input", input.clone());
            kcoder_hooks::execute_hooks(&self.hook_registry, pre_input).await
        } else {
            Vec::new()
        };
        let pre_effects = kcoder_hooks::AggregatedEffects::aggregate(
            pre_results
                .iter()
                .filter_map(|r| match &r.outcome {
                    kcoder_hooks::HookOutcome::Effects(e) => Some(e.clone()),
                    _ => None,
                })
                .collect(),
        );

        for (text, is_error) in &pre_effects.messages {
            events.push(EngineEvent::HookMessage {
                text: text.clone(),
                is_error: *is_error,
            });
        }

        if let Some(error) = kcoder_hooks::first_blocking_error(&pre_results) {
            return Ok((
                ToolOutput::error(error),
                PermissionDecision::Deny,
                None,
                events,
            ));
        }

        if pre_effects.prevent_continuation {
            return Ok((
                ToolOutput::error(
                    pre_effects
                        .stop_reason
                        .unwrap_or_else(|| "hook prevented continuation".into()),
                ),
                PermissionDecision::Deny,
                None,
                events,
            ));
        }

        let mut effective_input = input;
        if let Some(updated) = pre_effects.updated_input {
            // Hooks can reject a system notice, but cannot turn it into a new
            // delegation, change its recipient or replace its fixed payload.
            if matches!(origin, ToolInvocationOrigin::PeerNotice) && updated != effective_input {
                return Ok((
                    ToolOutput::error("peer_response_notice_input_changed"),
                    PermissionDecision::Deny,
                    None,
                    events,
                ));
            }
            if !self.collaboration_allows_input(tool.as_ref(), &updated) {
                return Ok((
                    ToolOutput::error(
                        "The selected collaboration mode does not allow this tool input",
                    ),
                    PermissionDecision::Deny,
                    None,
                    events,
                ));
            }
            effective_input = updated;
        }

        // Hook permission decision overrides the engine when explicit.
        let hook_decision = pre_effects.permission_decision;
        let explicit_approval = tool.requires_explicit_approval_for(&effective_input);
        let project_effect = tool.as_ref().type_id()
            == std::any::TypeId::of::<kcoder_tools::SpecCheckTool>()
            || tool.as_ref().type_id() == std::any::TypeId::of::<kcoder_tools::ExitWorktreeTool>();
        let approval_input = (project_effect && explicit_approval).then(|| {
            (
                effective_input.clone(),
                self.state.cwd(),
                self.state.active_worktree(),
            )
        });
        let hook_decision = if explicit_approval
            && !matches!(
                hook_decision,
                Some(kcoder_hooks::HookPermissionBehavior::Deny)
            ) {
            let denied = self.permission_decision_for(tool.as_ref(), &effective_input)
                == PermissionDecision::Deny;
            Some(if denied {
                kcoder_hooks::HookPermissionBehavior::Deny
            } else {
                kcoder_hooks::HookPermissionBehavior::Ask
            })
        } else {
            hook_decision
        };
        // A host fork ceiling evaluates the post-rewrite input; identity otherwise.
        let hook_decision =
            self.fork_ceiling_hook_decision(hook_decision, tool.as_ref(), &effective_input);

        // --- Permission engine ---
        let permission_timing = ToolPhaseTiming::new(name, "permission");
        let (decision, mut effective_input, invocation_approved) = match hook_decision {
            Some(kcoder_hooks::HookPermissionBehavior::Deny) => {
                (PermissionDecision::Deny, effective_input, false)
            }
            Some(kcoder_hooks::HookPermissionBehavior::Allow) => {
                (PermissionDecision::Allow, effective_input, true)
            }
            Some(kcoder_hooks::HookPermissionBehavior::Ask) => {
                if self.permission_mode_bypasses_prompts() && !explicit_approval {
                    (PermissionDecision::Allow, effective_input, false)
                } else {
                    let (mut request_events, _effects, _blocking_error) = self
                        .run_simple_hooks(
                            kcoder_hooks::HookEvent::PermissionRequest,
                            name,
                            serde_json::json!({
                                "tool_name": name,
                                "tool_input": effective_input.clone(),
                                "source": "pre_tool_use_hook",
                            }),
                        )
                        .await;
                    events.append(&mut request_events);
                    let mut context = request_context_for(tool.as_ref(), &effective_input);
                    if let Some((_, cwd, checkout)) = &approval_input {
                        context
                            .detail_lines
                            .push(format!("Workspace: {}", cwd.display()));
                        if name == "SpecCheck" {
                            context
                                .detail_lines
                                .push("Run project code: cargo test -- --list".into());
                        } else if let Some(checkout) = checkout {
                            context.detail_lines.push(format!(
                                "Remove worktree: {}",
                                checkout.worktree_path.display()
                            ));
                        }
                    }
                    let result = if explicit_approval {
                        prompt.ask_explicit_context_with_edit(&context).await
                    } else {
                        prompt.ask_context_with_edit(&context).await
                    };
                    let decision = permission_response_to_decision(
                        result.response,
                        name,
                        &effective_input,
                        self,
                    )
                    .await;
                    let effective_input = apply_edited_input(result, effective_input);
                    (decision, effective_input, true)
                }
            }
            None => {
                let engine_decision = self.permission_decision_for(tool.as_ref(), &effective_input);
                if engine_decision == PermissionDecision::Ask {
                    let (mut request_events, _effects, _blocking_error) = self
                        .run_simple_hooks(
                            kcoder_hooks::HookEvent::PermissionRequest,
                            name,
                            serde_json::json!({
                                "tool_name": name,
                                "tool_input": effective_input.clone(),
                                "source": "permission_engine",
                            }),
                        )
                        .await;
                    events.append(&mut request_events);
                    let context = request_context_for(tool.as_ref(), &effective_input);
                    let result = prompt.ask_context_with_edit(&context).await;
                    let decision = permission_response_to_decision(
                        result.response,
                        name,
                        &effective_input,
                        self,
                    )
                    .await;
                    let effective_input = apply_edited_input(result, effective_input);
                    (decision, effective_input, true)
                } else {
                    (engine_decision, effective_input, false)
                }
            }
        };
        // Early host-ceiling gate over every decision branch (unattended channel,
        // Hook, prompt) on the post-Hook/post-prompt input. It is not the final
        // input: normalization and coercion follow, so the dispatch loop below
        // checks the ceiling again on exactly what the tool receives.
        let decision = self.fork_ceiling_final_decision(decision, tool.as_ref(), &effective_input);
        drop(permission_timing);
        debug!("final permission decision for {}: {:?}", name, decision);

        match decision {
            PermissionDecision::Allow => {
                let input_schema = self.input_schema_for_tool(name, tool.as_ref());
                normalize_freeform_tool_input(&tool.input_format(), &mut effective_input);
                kcoder_tools::normalize_tool_input(name, &mut effective_input);
                let (
                    max_out,
                    head_out,
                    tail_out,
                    max_subagents,
                    coerce_options,
                    default_tool_timeout_ms,
                    sandbox_config,
                ) = {
                    let settings = recover_read_lock(&self.settings, "settings");
                    (
                        settings.max_tool_output_bytes,
                        settings.tool_output_head_bytes,
                        settings.tool_output_tail_bytes,
                        Some(effective_max_concurrent_subagents(&settings)),
                        kcoder_tools::CoercionOptions::from(&settings.tools.coerce),
                        settings.tool_timeout_ms,
                        if self.state.execution_directory_pinned() {
                            self.sandbox.reanchored_config()
                        } else {
                            settings.sandbox.clone()
                        },
                    )
                };
                kcoder_tools::coerce_input_with_options(
                    &mut effective_input,
                    &input_schema,
                    &coerce_options,
                );
                if !self.collaboration_allows_input(tool.as_ref(), &effective_input) {
                    return Ok((
                        ToolOutput::error(
                            "The selected collaboration mode does not allow this tool input",
                        ),
                        PermissionDecision::Deny,
                        None,
                        events,
                    ));
                }
                if self.state.session_mode().is_orchestrate() {
                    let settings = recover_read_lock(&self.settings, "settings").clone();
                    match orchestrate::input::evaluate_final_input(
                        &self.cwd,
                        &self.state,
                        &settings,
                        name,
                        &effective_input,
                    ) {
                        orchestrate::input::PolicyDecision::Allow => {}
                        orchestrate::input::PolicyDecision::AllowWithDiagnostic(text) => {
                            events.push(EngineEvent::HookMessage {
                                text,
                                is_error: false,
                            });
                        }
                        orchestrate::input::PolicyDecision::Block(error) => {
                            return Ok((
                                ToolOutput::error(error),
                                PermissionDecision::Deny,
                                None,
                                events,
                            ));
                        }
                        orchestrate::input::PolicyDecision::BlockCompletion(error) => {
                            self.state.record_goal_completion_rejected(&error);
                            return Ok((
                                ToolOutput::error(error),
                                PermissionDecision::Deny,
                                None,
                                events,
                            ));
                        }
                    }
                }
                if matches!(name, "PowerShell" | "bash")
                    && effective_input
                        .get("timeout")
                        .is_some_and(|v| v.as_u64().is_none_or(|ms| ms == 0))
                {
                    return Ok((
                        ToolOutput::error(
                            "timeout must be a positive integer in milliseconds; omit it for the default.",
                        ),
                        PermissionDecision::Allow,
                        None,
                        events,
                    ));
                }
                let mut tool_timeout_ms =
                    effective_tool_timeout_ms(name, &mut effective_input, default_tool_timeout_ms);
                if name == "Sleep"
                    && let Some(seconds) =
                        recover_read_lock(&self.settings, "settings").max_duration_secs
                {
                    tool_timeout_ms = tool_timeout_ms.min(seconds.saturating_mul(1000).max(1));
                }
                if let Err(detail) =
                    kcoder_tools::validate_input_against_schema(&effective_input, &input_schema)
                {
                    debug!("tool {} input failed schema validation: {}", name, detail);
                    let error = ToolError::InvalidInput(detail);
                    let output = self.model_visible_tool_error(
                        active_tools,
                        name,
                        &effective_input,
                        Some(&input_schema),
                        &error,
                    );
                    let (mut failure_events, _effects, _blocking_error) = self
                        .run_post_tool_failure_hooks(name, &effective_input, &output)
                        .await;
                    events.append(&mut failure_events);
                    return Ok((output, PermissionDecision::Deny, None, events));
                }
                let web_origin_approval = match self
                    .approve_private_web_origin(&tool, &effective_input, prompt)
                    .await
                {
                    Ok(approval) => approval,
                    Err(error) => {
                        return Ok((
                            ToolOutput::error(error.to_string()),
                            PermissionDecision::Deny,
                            None,
                            events,
                        ));
                    }
                };
                // An edit must not transfer a receipt to another action or change
                // the requested discard policy after the user reviewed it.
                if project_effect
                    && (explicit_approval || tool.requires_explicit_approval_for(&effective_input))
                    && (!invocation_approved
                        || approval_input
                            .as_ref()
                            .is_none_or(|(value, _, _)| value != &effective_input))
                {
                    return Ok((
                        ToolOutput::error("The operation changed. Submit it for fresh approval."),
                        PermissionDecision::Deny,
                        None,
                        events,
                    ));
                }
                if tool.as_ref().type_id() == std::any::TypeId::of::<kcoder_tools::SpecCheckTool>()
                    && explicit_approval
                {
                    let shell = if cfg!(windows) { "PowerShell" } else { "bash" };
                    let shell_input = kcoder_tools::SpecCheckTool::verification_input();
                    if self.channel_tool_is_disabled(shell)
                        || active_tools.get(shell).is_none_or(|candidate| {
                            candidate.source() != kcoder_tools::ToolSource::Builtin
                                || self.permission_decision_for(candidate.as_ref(), &shell_input)
                                    == PermissionDecision::Deny
                        })
                    {
                        return Ok((
                            ToolOutput::error(
                                "Spec verification requires an enabled, permitted shell.",
                            ),
                            PermissionDecision::Deny,
                            None,
                            events,
                        ));
                    }
                }
                let coordinates_execution = is_subagent_launcher(name)
                    || kcoder_tools::workflow::coordinates_execution(name);
                let shared_pwd = self.is_subagent()
                    && self.can_share_builtin_pwd(tool.as_ref(), &effective_input);
                let concurrency_safe = tool.is_concurrency_safe(&effective_input)
                    || shared_pwd
                    || (!invocation_approved
                        && self.shared_inspection(tool.as_ref(), &effective_input));
                // Keep sibling writes ordered through Shell snapshots and post-tool
                // effects. Model requests and lifecycle coordinators never hold this gate.
                let (_sibling_read_guard, _sibling_write_guard) =
                    if self.is_subagent() && !coordinates_execution {
                        if concurrency_safe {
                            (Some(self.subagent_tool_execution_gate.read().await), None)
                        } else {
                            (None, Some(self.subagent_tool_execution_gate.write().await))
                        }
                    } else {
                        (None, None)
                    };
                let shell_snapshot_before = if let Some(purpose) =
                    self.shell_file_snapshot_purpose(name, tool.as_ref(), &effective_input)
                {
                    let _timing = ToolPhaseTiming::new(name, "shell_snapshot_before");
                    let snapshot = snapshot_files_async(self.state.cwd(), purpose).await;
                    if snapshot.is_none() {
                        debug!(
                            "shell file observation unavailable for {} within its capture limits",
                            name
                        );
                    }
                    snapshot.map(|snapshot| (purpose, snapshot))
                } else {
                    None
                };
                let mut use_sandbox = true;
                let mut escalated_attempts = 0usize;
                let mut output = loop {
                    let mut ctx = self
                        .base_tool_context_with_arrangement_mode(
                            max_out,
                            head_out,
                            tail_out,
                            max_subagents,
                            arrangement_mode,
                            Some(name),
                        )
                        .with_tool_call_id(id)
                        .with_wait_shortening(wait_shortening.clone());
                    if use_sandbox {
                        ctx = ctx.with_sandbox(Arc::clone(&self.sandbox));
                    }
                    if shared_pwd {
                        // Keep the original clean environment and foreground lifetime
                        // if a snapshot or a new budget was published while queued.
                        ctx.shell_environment_snapshot = None;
                        ctx = ctx.with_bash_foreground_budget_ms(tool_timeout_ms);
                    }
                    let invocation_timeout_ms = if matches!(name, "bash" | "PowerShell") {
                        tool_timeout_ms.saturating_add(SHELL_TOOL_CLEANUP_GRACE_MS)
                    } else {
                        tool_timeout_ms
                    };
                    let (_read_guard, _write_guard) = {
                        let _timing = ToolPhaseTiming::new(name, "execution_gate");
                        if coordinates_execution {
                            (None, None)
                        } else if concurrency_safe {
                            (Some(self.tool_execution_gate.read().await), None)
                        } else {
                            (None, Some(self.tool_execution_gate.write().await))
                        }
                    };
                    // Invocation-local approvals (prompt/Hook) survive Ask mode, never explicit revocation.
                    // All origins recheck current permissions after waiting for the execution gate.
                    let permission_revoked = {
                        let permissions = recover_read_lock(&self.permissions, "permissions");
                        tool_permission_revoked(
                            &permissions,
                            tool.as_ref(),
                            name,
                            &effective_input,
                            invocation_approved,
                        )
                    };
                    if permission_revoked {
                        let reason =
                            "Tool was not executed: permission revoked or changed before dispatch";
                        events.push(EngineEvent::ToolDenied {
                            id: id.into(),
                            name: name.into(),
                            reason: reason.into(),
                        });
                        return Ok((
                            ToolOutput::error(reason),
                            PermissionDecision::Deny,
                            None,
                            events,
                        ));
                    }
                    // Host fork ceiling at the dispatch boundary: the input is now
                    // exactly what the tool receives (normalized, coerced, defaults
                    // injected). Re-evaluated on every attempt; no cached verdict.
                    if self.fork_ceiling_final_decision(
                        PermissionDecision::Allow,
                        tool.as_ref(),
                        &effective_input,
                    ) != PermissionDecision::Allow
                    {
                        let output = self
                            .fork_ceiling_late_denial(id, name, &effective_input, &mut events)
                            .await;
                        return Ok((output, PermissionDecision::Deny, None, events));
                    }
                    if let Err(reason) = self.authorize_peer_tool_continuation().await {
                        events.push(EngineEvent::ToolDenied {
                            id: id.into(),
                            name: name.into(),
                            reason: reason.clone(),
                        });
                        return Ok((
                            ToolOutput::error(reason),
                            PermissionDecision::Deny,
                            None,
                            events,
                        ));
                    }
                    if let Err(error) = self
                        .authorize_native_tool(
                            active_tools,
                            &tool,
                            name,
                            &effective_input,
                            !use_sandbox,
                            crate::integrations::core::NativeToolAuthorizationPhase::Dispatch,
                        )
                        .await
                    {
                        let reason = error.to_string();
                        events.push(EngineEvent::ToolDenied {
                            id: id.into(),
                            name: name.into(),
                            reason: reason.clone(),
                        });
                        return Ok((
                            ToolOutput::error(reason),
                            PermissionDecision::Deny,
                            None,
                            events,
                        ));
                    }
                    if !visible_at_origin(tool.as_ref(), origin) {
                        let reason = "NATIVE_TOOL_EXPOSURE_REVOKED".to_owned();
                        events.push(EngineEvent::ToolDenied {
                            id: id.into(),
                            name: name.into(),
                            reason: reason.clone(),
                        });
                        return Ok((
                            ToolOutput::error(reason),
                            PermissionDecision::Deny,
                            None,
                            events,
                        ));
                    }
                    if let Some((_, cwd, checkout)) = &approval_input
                        && (*cwd != self.state.cwd() || *checkout != self.state.active_worktree())
                    {
                        return Ok((
                            ToolOutput::error(
                                "The workspace changed after approval. Review the operation again.",
                            ),
                            PermissionDecision::Deny,
                            None,
                            events,
                        ));
                    }
                    if matches!(
                        tool.source(),
                        kcoder_tools::ToolSource::NativeFeature { .. }
                    ) || crate::web_local_access::native_page_reader(tool.as_ref())
                        || tool.as_ref().type_id()
                            == std::any::TypeId::of::<kcoder_tools::wiki::WikiTool>()
                        || tool.as_ref().type_id()
                            == std::any::TypeId::of::<kcoder_tools::wiki_manage::WikiManageTool>()
                        || tool.as_ref().type_id()
                            == std::any::TypeId::of::<
                                kcoder_tools::wiki_manage::WikiEvidenceImportTool,
                            >()
                        || tool.as_ref().type_id()
                            == std::any::TypeId::of::<
                                kcoder_tools::knowledge_server::KnowledgeServerTool,
                            >()
                        || tool.as_ref().type_id()
                            == std::any::TypeId::of::<kcoder_tools::team_knowledge::Search>()
                        || tool.as_ref().type_id()
                            == std::any::TypeId::of::<kcoder_tools::team_knowledge::Add>()
                        || crate::web_source_runtime::is_native_web_tool(tool.as_ref())
                        || explicit_approval
                    {
                        ctx = match ctx.with_native_tool_invocation(&tool, &effective_input) {
                            Ok(context) => context,
                            Err(error) => {
                                return Ok((
                                    ToolOutput::error(error.to_string()),
                                    PermissionDecision::Deny,
                                    None,
                                    events,
                                ));
                            }
                        };
                    }
                    if let Some(approval) = &web_origin_approval {
                        ctx = match approval.apply(ctx, &tool, &effective_input) {
                            Ok(context) => context,
                            Err(error) => {
                                return Ok((
                                    ToolOutput::error(error.to_string()),
                                    PermissionDecision::Deny,
                                    None,
                                    events,
                                ));
                            }
                        };
                    }
                    ctx = match self.with_native_transport_recheck(
                        ctx,
                        active_tools,
                        &tool,
                        name,
                        &effective_input,
                        !use_sandbox,
                    ) {
                        Ok(context) => context,
                        Err(error) => {
                            return Ok((
                                ToolOutput::error(error.to_string()),
                                PermissionDecision::Deny,
                                None,
                                events,
                            ));
                        }
                    };
                    if is_subagent_launcher(name) {
                        // Capacity can change while this invocation is queued. Recheck the
                        // same authorized input before admitting its workspace effects.
                        ctx = ctx.with_native_transport_authorization(Arc::new(
                            SubagentAdmissionPermission {
                                permissions: Arc::clone(&self.permissions),
                                tool: Arc::clone(&tool),
                                name: name.to_string(),
                                input: effective_input.clone(),
                                approved: invocation_approved,
                            },
                        ));
                    }
                    // Capture only the final, authorized input. An approval edit can
                    // replace the target path and a denied request has no checkpoint.
                    let checkpoint = if matches!(name, "write" | "edit" | "apply_patch") {
                        let prompt = self.state.latest_message_history_id_matching(
                            crate::context::compact::is_user_request_message,
                        );
                        self.checkpoints.capture_tool(
                            &self.cwd,
                            self.checkpoint_turn_index(),
                            prompt,
                            name,
                            &effective_input,
                        )
                    } else {
                        None
                    };
                    let invocation_started =
                        tracing::enabled!(target: "kcoder::tool_timing", tracing::Level::DEBUG)
                            .then(Instant::now);
                    let call_result = if invocation_timeout_ms == 0 {
                        Ok(tool.call(effective_input.clone(), &ctx).await)
                    } else {
                        timeout(
                            Duration::from_millis(invocation_timeout_ms),
                            tool.call(effective_input.clone(), &ctx),
                        )
                        .await
                    };
                    if let (Some(capture), Ok(result)) = (checkpoint, &call_result)
                        && self
                            .checkpoints
                            .record_tool_result(capture, result.as_ref().ok())
                            .is_err()
                    {
                        tracing::warn!("workspace checkpoint outcome could not be verified");
                    }
                    if let Some(started) = invocation_started {
                        let outcome = match &call_result {
                            Ok(Ok(output)) if !output.is_error => "succeeded",
                            Ok(Err(ToolError::SandboxDenied { .. })) => "sandbox_denied",
                            Ok(_) => "failed",
                            Err(_) => "timed_out",
                        };
                        let elapsed_us =
                            started.elapsed().as_micros().min(u128::from(u64::MAX)) as u64;
                        tracing::debug!(target: "kcoder::tool_timing", tool = name, elapsed_us, outcome, "tool_call_runtime");
                    }
                    match call_result {
                        Ok(Ok(output)) => {
                            if let Err(error) =
                                self.validate_agent_resource_read(name, &effective_input, &output)
                            {
                                break ToolOutput::error(error.to_string());
                            }
                            break output;
                        }
                        Ok(Err(ToolError::SandboxDenied { reason, output }))
                            if should_retry_shell_without_sandbox(
                                name,
                                &sandbox_config,
                                escalated_attempts,
                            ) =>
                        {
                            if self.unattended_input {
                                return Ok((
                                    ToolOutput::error(
                                        "CHANNEL_PERMISSION_DENIED: sandbox escalation requires additional authorization; no retry or approval was started",
                                    ),
                                    PermissionDecision::Deny,
                                    None,
                                    events,
                                ));
                            }
                            if self.fork_permission_denies_questions() {
                                // A DontAsk host ceiling never asks and never widens to
                                // an unrestricted retry.
                                return Ok((
                                    ToolOutput::error(
                                        "FORK_PERMISSION_DENIED: sandbox escalation requires approval, which this DontAsk fork never requests; no retry was started",
                                    ),
                                    PermissionDecision::Deny,
                                    None,
                                    events,
                                ));
                            }
                            let attempt = escalated_attempts + 1;
                            let bypasses_prompts = self.permission_mode_bypasses_prompts();
                            let notice = if bypasses_prompts {
                                format!(
                                    "Shell command was denied by the sandbox; retrying without the sandbox because the current permission mode bypasses prompts: {reason}"
                                )
                            } else {
                                format!(
                                    "Shell command was denied by the sandbox; requesting approval to retry without the sandbox: {reason}"
                                )
                            };
                            events.push(EngineEvent::SystemNotice(notice));
                            let (mut attempt_events, attempt_effects, attempt_blocking_error) =
                                self.run_simple_hooks(
                                    kcoder_hooks::HookEvent::SandboxEscalationAttempt,
                                    name,
                                    serde_json::json!({
                                        "tool_name": name,
                                        "tool_input": effective_input.clone(),
                                        "reason": reason.clone(),
                                        "output": output.clone(),
                                        "attempt": attempt,
                                        "from_sandbox": "configured",
                                        "to_sandbox": "unrestricted",
                                    }),
                                )
                                .await;
                            events.append(&mut attempt_events);
                            let attempt_blocking_error = attempt_blocking_error.or_else(|| {
                                if attempt_effects.prevent_continuation {
                                    Some(attempt_effects.stop_reason.unwrap_or_else(|| {
                                        "sandbox escalation attempt hook prevented continuation"
                                            .to_string()
                                    }))
                                } else {
                                    None
                                }
                            });
                            if let Some(error) = attempt_blocking_error {
                                let denied = ToolOutput::error(error);
                                let (mut failure_events, _effects, _blocking_error) = self
                                    .run_post_tool_failure_hooks(name, &effective_input, &denied)
                                    .await;
                                events.append(&mut failure_events);
                                return Ok((denied, PermissionDecision::Deny, None, events));
                            }
                            if sandbox_config.require_shell_escalation_approval && !bypasses_prompts
                            {
                                let context = sandbox_escalation_request_context(
                                    tool.as_ref(),
                                    &effective_input,
                                    &reason,
                                    output.as_deref(),
                                );
                                let response = prompt.ask_context(&context).await;
                                let re_decision = permission_response_to_decision(
                                    response,
                                    name,
                                    &effective_input,
                                    self,
                                )
                                .await;
                                if re_decision != PermissionDecision::Allow {
                                    let denied = ToolOutput::error(
                                        "permission denied: sandbox escalation was not approved",
                                    );
                                    let (mut failure_events, _effects, _blocking_error) = self
                                        .run_post_tool_failure_hooks(
                                            name,
                                            &effective_input,
                                            &denied,
                                        )
                                        .await;
                                    events.append(&mut failure_events);
                                    return Ok((denied, PermissionDecision::Deny, None, events));
                                }
                            }
                            let (mut escalated_events, escalated_effects, escalated_blocking_error) =
                                self.run_simple_hooks(
                                    kcoder_hooks::HookEvent::SandboxEscalated,
                                    name,
                                    serde_json::json!({
                                        "tool_name": name,
                                        "tool_input": effective_input.clone(),
                                        "reason": reason.clone(),
                                        "output": output.clone(),
                                        "attempt": attempt,
                                        "from_sandbox": "configured",
                                        "to_sandbox": "unrestricted",
                                    }),
                                )
                                .await;
                            events.append(&mut escalated_events);
                            let escalated_blocking_error = escalated_blocking_error.or_else(|| {
                                if escalated_effects.prevent_continuation {
                                    Some(escalated_effects.stop_reason.unwrap_or_else(|| {
                                        "sandbox escalated hook prevented continuation".to_string()
                                    }))
                                } else {
                                    None
                                }
                            });
                            if let Some(error) = escalated_blocking_error {
                                let denied = ToolOutput::error(error);
                                let (mut failure_events, _effects, _blocking_error) = self
                                    .run_post_tool_failure_hooks(name, &effective_input, &denied)
                                    .await;
                                events.append(&mut failure_events);
                                return Ok((denied, PermissionDecision::Deny, None, events));
                            }
                            escalated_attempts += 1;
                            use_sandbox = false;
                            continue;
                        }
                        Ok(Err(ToolError::SandboxDenied { reason, output }))
                            if is_shell_tool_name(name)
                                && sandbox_config.allow_shell_escalation =>
                        {
                            let error = ToolError::SandboxDenied {
                                reason: format!(
                                    "{reason}; sandbox escalation chain exhausted after {escalated_attempts} attempt(s)"
                                ),
                                output,
                            };
                            debug!("tool {} returned model-visible error: {}", name, error);
                            let output = self.model_visible_tool_error(
                                active_tools,
                                name,
                                &effective_input,
                                Some(&input_schema),
                                &error,
                            );
                            let (mut failure_events, _effects, _blocking_error) = self
                                .run_post_tool_failure_hooks(name, &effective_input, &output)
                                .await;
                            events.append(&mut failure_events);
                            return Ok((output, PermissionDecision::Deny, None, events));
                        }
                        Ok(Err(error)) => {
                            debug!("tool {} returned model-visible error: {}", name, error);
                            let output = self.model_visible_tool_error(
                                active_tools,
                                name,
                                &effective_input,
                                Some(&input_schema),
                                &error,
                            );
                            let (mut failure_events, _effects, _blocking_error) = self
                                .run_post_tool_failure_hooks(name, &effective_input, &output)
                                .await;
                            events.append(&mut failure_events);
                            return Ok((output, PermissionDecision::Deny, None, events));
                        }
                        Err(_) => {
                            debug!("tool {} timed out after {} ms", name, tool_timeout_ms);
                            let output = self.model_visible_timeout_error(
                                active_tools,
                                name,
                                &effective_input,
                                tool_timeout_ms,
                            );
                            let (mut failure_events, _effects, _blocking_error) = self
                                .run_post_tool_failure_hooks(name, &effective_input, &output)
                                .await;
                            events.append(&mut failure_events);
                            return Ok((output, PermissionDecision::Deny, None, events));
                        }
                    }
                };
                if let Some(commands) = &self.team_commands
                    && self.team_workspace_assignment
                    && !self.unattended_input
                    && self.agent_depth() == 0
                {
                    commands.observe(id, tool.as_ref(), &effective_input, &output);
                }
                let (shell_changed_paths, shell_changes_truncated) =
                    if let Some((purpose, before)) = shell_snapshot_before.as_ref() {
                        let _timing = ToolPhaseTiming::new(name, "shell_snapshot_after");
                        snapshot_files_async(self.state.cwd(), *purpose)
                            .await
                            .map(|after| changed_snapshot_paths(before, &after))
                            .unwrap_or_else(|| (Vec::new(), false))
                    } else {
                        (Vec::new(), false)
                    };
                let recovered_failure = if output.is_error {
                    self.append_repeated_failure_warning(
                        active_tools,
                        name,
                        &effective_input,
                        &mut output,
                    );
                    self.mark_verification_failure(name, &effective_input);
                    let (mut failure_events, _effects, _blocking_error) = self
                        .run_post_tool_failure_hooks(name, &effective_input, &output)
                        .await;
                    events.append(&mut failure_events);
                    None
                } else {
                    self.mark_tool_success(name, &effective_input)
                };
                let recovered_verification_failure = if output.is_error {
                    None
                } else {
                    self.mark_verification_success(name, &effective_input)
                };

                if !shell_changed_paths.is_empty() {
                    self.note_workspace_changes(shell_changed_paths.iter().map(String::as_str));
                    let query = if shell_changed_paths.len() == 1 {
                        shell_changed_paths[0].clone()
                    } else {
                        name.to_string()
                    };
                    let (mut shell_events, _effects, _blocking_error) = self
                        .run_simple_hooks(
                            kcoder_hooks::HookEvent::FileChanged,
                            query,
                            serde_json::json!({
                                "tool": name,
                                "paths": shell_changed_paths,
                                "input": effective_input.clone(),
                                "source": "shell_snapshot",
                                "is_error": output.is_error,
                                "truncated": shell_changes_truncated,
                            }),
                        )
                        .await;
                    events.append(&mut shell_events);
                }
                let file_observation_paths = if output.is_error {
                    Vec::new()
                } else if !shell_changed_paths.is_empty() {
                    shell_changed_paths.clone()
                } else if is_direct_file_mutation_tool_name(name) {
                    collect_touched_paths(name, &effective_input, &self.cwd)
                } else {
                    Vec::new()
                };
                self.record_file_change_observation(
                    id,
                    name,
                    &file_observation_paths,
                    shell_changes_truncated,
                );
                self.record_verification_observation(id, name, &effective_input, output.is_error);
                self.record_failure_recovery_observation(
                    id,
                    name,
                    &effective_input,
                    recovered_failure.as_ref(),
                );
                if recovered_failure.is_none() {
                    self.record_verification_target_recovery_observation(
                        id,
                        name,
                        &effective_input,
                        recovered_verification_failure.as_ref(),
                    );
                }

                let mut lifecycle_events = self
                    .run_success_lifecycle_hooks(name, &effective_input, &output)
                    .await;
                events.append(&mut lifecycle_events);

                // --- PostToolUse hooks ---
                if self
                    .hook_registry
                    .has_hook_actions(kcoder_hooks::HookEvent::PostToolUse, Some(name))
                {
                    let post_input = self
                        .hook_input(
                            kcoder_hooks::HookEvent::PostToolUse,
                            name,
                            effective_input.clone(),
                        )
                        .with_extra("tool_name", serde_json::json!(name))
                        .with_extra("tool_input", effective_input)
                        .with_extra("tool_output", serde_json::json!(tool_output_text(&output)))
                        .with_extra("is_error", serde_json::json!(output.is_error));
                    let post_results =
                        kcoder_hooks::execute_hooks(&self.hook_registry, post_input).await;
                    let post_effects = kcoder_hooks::AggregatedEffects::aggregate(
                        post_results
                            .iter()
                            .filter_map(|r| match &r.outcome {
                                kcoder_hooks::HookOutcome::Effects(e) => Some(e.clone()),
                                _ => None,
                            })
                            .collect(),
                    );
                    for (text, is_error) in &post_effects.messages {
                        events.push(EngineEvent::HookMessage {
                            text: text.clone(),
                            is_error: *is_error,
                        });
                    }
                }

                self.attach_imported_instruction_context(&mut output);
                Ok((output, decision, None, events))
            }
            PermissionDecision::Deny => {
                warn!("tool {} denied", name);
                let mut output = ToolOutput::error(format!(
                    "Tool {} was not executed: permission denied",
                    Self::failure_tool_name(active_tools, name)
                ));
                self.append_repeated_failure_warning(
                    active_tools,
                    name,
                    &effective_input,
                    &mut output,
                );
                events.push(EngineEvent::ToolDenied {
                    id: id.to_string(),
                    name: name.to_string(),
                    reason: "permission denied by configured policy".to_string(),
                });
                let (mut denied_events, _effects, _blocking_error) = self
                    .run_simple_hooks(
                        kcoder_hooks::HookEvent::PermissionDenied,
                        name,
                        serde_json::json!({
                            "tool_name": name,
                            "tool_input": effective_input,
                            "reason": "permission denied",
                        }),
                    )
                    .await;
                events.append(&mut denied_events);
                Ok((output, PermissionDecision::Deny, None, events))
            }
            PermissionDecision::Ask => unreachable!(),
        }
    }
}
