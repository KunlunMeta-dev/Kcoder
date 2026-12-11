use kcoder_config::PermissionMode;
use kcoder_tools::{AgentKind, ToolRegistry};
use std::collections::HashSet;

const FILE_EDIT_TOOLS: &[&str] = &["edit", "write", "apply_patch"];
const IMPLEMENTER_WORKTREE_TOOLS: &[&str] = &[
    "EnterWorktree",
    "ExitWorktree",
    "WorktreeCreate",
    "WorktreeRemove",
];

fn is_general_task_tool(name: &str) -> bool {
    FILE_EDIT_TOOLS.contains(&name) || name == "TodoWrite"
}

fn matches_tool_removal_projection(
    saved: &[String],
    actual: &[String],
    remove: impl Fn(&str) -> bool,
) -> bool {
    let mut expected: Vec<_> = saved
        .iter()
        .map(String::as_str)
        .filter(|name| !remove(name))
        .collect();
    if expected.len() == saved.len() {
        return false;
    }
    expected.sort_unstable();
    expected.dedup();
    let mut actual: Vec<_> = actual.iter().map(String::as_str).collect();
    actual.sort_unstable();
    actual.dedup();
    expected == actual
}

fn is_unbound_question_tool(name: &str) -> bool {
    matches!(name, "AskUserQuestion" | "ask_user_question")
}

/// Resume legacy agents without restoring their former question permission.
pub(super) fn is_unbound_question_projection(saved: &[String], actual: &[String]) -> bool {
    matches_tool_removal_projection(saved, actual, is_unbound_question_tool)
}

/// Resume a saved role after its old editing or worktree tools were retired.
/// Require the same remaining tools, including when the host omits questions.
pub(super) fn is_restricted_role_tool_projection(
    role: Option<&str>,
    saved: &[String],
    actual: &[String],
) -> bool {
    if !matches!(role, Some("general" | "verifier")) {
        return false;
    }
    let is_retired_for_role = |name: &str| {
        IMPLEMENTER_WORKTREE_TOOLS.contains(&name)
            || (role == Some("verifier") && is_general_task_tool(name))
    };
    saved.iter().any(|name| is_retired_for_role(name))
        && (matches_tool_removal_projection(saved, actual, is_retired_for_role)
            || matches_tool_removal_projection(saved, actual, |name| {
                is_retired_for_role(name) || is_unbound_question_tool(name)
            }))
}

/// Continuation never grants restored tools to a General task that did not record them.
pub(super) fn retain_saved_agent_tools(
    tools: ToolRegistry,
    role: AgentKind,
    saved: &[String],
) -> ToolRegistry {
    let names = tools
        .names()
        .into_iter()
        .filter(|name| {
            let name = name.as_str();
            let requires_saved_grant = (role == AgentKind::General && is_general_task_tool(name))
                || (!saved.is_empty()
                    && matches!(name, "AskUserQuestion" | "AskUserQuestionAsync"));
            !requires_saved_grant || saved.iter().any(|saved| saved == name)
        })
        .collect::<Vec<_>>();
    tools.filtered_to_names(&names)
}

pub(super) fn constrain_unscoped_general_edits(
    tools: ToolRegistry,
    role: AgentKind,
    require_explicit_scope: bool,
    has_write_scope: bool,
) -> ToolRegistry {
    if role != AgentKind::General || !require_explicit_scope || has_write_scope {
        return tools;
    }
    // Scoped workflows can still track tasks while gathering evidence.
    let names = tools
        .names()
        .into_iter()
        .filter(|name| !FILE_EDIT_TOOLS.contains(&name.as_str()))
        .collect::<Vec<_>>();
    tools.filtered_to_names(&names)
}

/// Tools disallowed for all agents.
pub fn all_agent_disallowed_tools() -> HashSet<&'static str> {
    let mut set = HashSet::new();
    // Canonical tool names.
    set.insert("EnterPlanMode");
    set.insert("ExitPlanMode");
    set.insert("TaskOutput");
    set.insert("TaskStop");
    set.insert("LocalMemoryRecall");
    // A workflow already owns sub-agent concurrency. Allowing a workflow agent
    // to start another top-level workflow would bypass the script's local fan-out
    // limit and make cancellation/resume semantics ambiguous.
    set.insert("Workflow");
    // Legacy aliases kept here so dynamic tool providers using older names
    // are still filtered out.
    set.insert("task_output");
    set.insert("enter_plan_mode");
    set.insert("exit_plan_mode_v2");
    set.insert("ask_user_question");
    set.insert("task_stop");
    set.insert("local_memory_recall");
    set.insert("vault_http_fetch");
    set
}

pub(super) fn subagent_permission_mode(agent_kind: AgentKind) -> PermissionMode {
    match agent_kind {
        AgentKind::General | AgentKind::Implementer | AgentKind::Verifier => {
            PermissionMode::AcceptEdits
        }
        AgentKind::Explore | AgentKind::Plan | AgentKind::Review | AgentKind::ToolAgent => {
            PermissionMode::Auto
        }
    }
}

pub(super) fn subagent_session_allowed_tools(agent_kind: AgentKind) -> Vec<String> {
    let mut allowed = vec![
        "skill".to_string(),
        "DiscoverSkills".to_string(),
        // These tools return guidance in a child, never a user interaction.
        "AskUserQuestion".to_string(),
        "AskUserQuestionAsync".to_string(),
    ];
    // PlanAgent owns this single Arrangement artifact mutation. The registry
    // remains role-filtered and parent deny rules still win.
    if agent_kind == AgentKind::Plan {
        allowed.push("WritePlan".to_string());
        allowed.push("CreateWorkPlan".to_string());
    }
    // The structured Goal Pro verifier verdict channel must be allowed without interaction.
    // Verifier sessions are unattended, so an Ask-mode prompt for VerifierVote would be rejected automatically or stall validation.
    if agent_kind == AgentKind::Verifier {
        allowed.push(kcoder_tools::VERIFIER_VOTE_TOOL_NAME.to_string());
    }
    allowed
}

pub(super) fn subagent_session_allowed_shell_prefixes(agent_kind: AgentKind) -> Vec<String> {
    match agent_kind {
        // This role is explicitly delegated execution/validation work.
        // Plan, Explore, Review, ToolAgent, and General receive no implicit
        // executable-code grant.
        AgentKind::Verifier => [
            "cargo test",
            "cargo check",
            "cargo clippy",
            "cargo fmt -- --check",
            "rustfmt --check",
            "pytest",
            "python -m pytest",
            "python3 -m pytest",
            "go test",
            "npm test",
            "npm run test",
            "pnpm test",
            "yarn test",
            "dotnet test",
            "mvn test",
            "mvn verify",
            "gradle test",
            "./gradlew test",
        ]
        .into_iter()
        .map(str::to_string)
        .collect(),
        _ => Vec::new(),
    }
}

fn insert_tools(set: &mut HashSet<&'static str>, names: &[&'static str]) {
    for name in names {
        set.insert(*name);
    }
}

/// Delegated workers keep the question schemas (execution returns parent
/// guidance) to limit tool-prefix drift. Explore's contract forbids asking
/// anyone and its surface already differs from the parent's, so it gets none.
fn question_tools_for_agent_kind(agent_kind: AgentKind) -> HashSet<&'static str> {
    if agent_kind == AgentKind::Explore {
        HashSet::new()
    } else {
        HashSet::from(["AskUserQuestion", "AskUserQuestionAsync"])
    }
}

/// Default tools for a general sub-agent.
pub fn async_agent_allowed_tools() -> HashSet<&'static str> {
    agent_kind_allowed_tools(AgentKind::General)
}

/// Tools allowed for a sub-agent role, independent of how its result is delivered.
pub fn agent_kind_allowed_tools(agent_kind: AgentKind) -> HashSet<&'static str> {
    let mut set = question_tools_for_agent_kind(agent_kind);
    let read_search = [
        "read",
        "glob",
        "grep",
        "WebSearch",
        "WebFetch",
        "CtxInspect",
        "ContextHistory",
        "Snip",
        // Registered readers retain host capability, current resource policy
        // and the task's literal native ceiling; this list adds no registry entry.
        "Wiki",
        "AutomationSourceRead",
    ];
    let shell = ["bash", "PowerShell"];
    let plan_artifacts = ["WritePlan", "CreateWorkPlan"];
    let skills = ["skill", "DiscoverSkills"];

    match agent_kind {
        AgentKind::General | AgentKind::Implementer | AgentKind::Verifier => {
            insert_tools(&mut set, &read_search);
            insert_tools(&mut set, &shell);
            insert_tools(&mut set, &skills);
            set.insert("Sleep");
            if matches!(agent_kind, AgentKind::General | AgentKind::Implementer) {
                insert_tools(&mut set, FILE_EDIT_TOOLS);
                set.insert("TodoWrite");
            }
            if agent_kind == AgentKind::Implementer {
                insert_tools(&mut set, IMPLEMENTER_WORKTREE_TOOLS);
            }
        }
        AgentKind::Explore | AgentKind::Review => {
            insert_tools(&mut set, &read_search);
            insert_tools(&mut set, &skills);
        }
        AgentKind::Plan => {
            insert_tools(&mut set, &read_search);
            insert_tools(&mut set, &shell);
            insert_tools(&mut set, &plan_artifacts);
            insert_tools(&mut set, &skills);
        }
        AgentKind::ToolAgent => {
            insert_tools(&mut set, &read_search);
            insert_tools(&mut set, &shell);
            set.insert("Sleep");
        }
    }
    set
}

fn arrangement_agent_kind_allowed_tools(agent_kind: AgentKind) -> HashSet<&'static str> {
    let mut set = agent_kind_allowed_tools(agent_kind);
    match agent_kind {
        AgentKind::Explore | AgentKind::Review => {
            set.insert("PlanProgress");
        }
        AgentKind::Plan | AgentKind::Implementer | AgentKind::Verifier => {
            set.extend(["PlanProgress", "AppendWorkNotepad"]);
        }
        AgentKind::General | AgentKind::ToolAgent => {}
    }
    set
}

pub fn filter_tools_for_agent_kind_in_mode(
    tools: &ToolRegistry,
    agent_kind: AgentKind,
    is_async: bool,
    arrangement_mode: bool,
) -> ToolRegistry {
    if arrangement_mode {
        filter_tools_for_allowed_names(
            tools,
            &all_agent_disallowed_tools(),
            &arrangement_agent_kind_allowed_tools(agent_kind),
        )
    } else {
        filter_tools_for_agent_kind(tools, agent_kind, is_async)
    }
}

/// Tools allowed for background self-improvement reviews.
pub fn background_review_allowed_tools() -> HashSet<&'static str> {
    let mut set = HashSet::new();
    set.insert("remember");
    set.insert("skill");
    set.insert("skill_manage");
    set.insert("DiscoverSkills");
    set
}

/// Filter a tool registry for use by an agent.
pub fn filter_tools_for_agent(
    tools: &ToolRegistry,
    agent_type: Option<&str>,
    is_async: bool,
) -> ToolRegistry {
    let agent_kind = AgentKind::from_agent_type(agent_type);
    filter_tools_for_agent_kind(tools, agent_kind, is_async)
}

pub fn filter_tools_for_agent_kind(
    tools: &ToolRegistry,
    agent_kind: AgentKind,
    _is_async: bool,
) -> ToolRegistry {
    filter_tools_for_allowed_names(
        tools,
        &all_agent_disallowed_tools(),
        &agent_kind_allowed_tools(agent_kind),
    )
}

pub fn filter_tools_by_names(
    tools: &ToolRegistry,
    allowed: &HashSet<&'static str>,
) -> ToolRegistry {
    filter_tools_for_allowed_names(tools, &HashSet::new(), allowed)
}

pub fn filter_tools_by_owned_names(
    tools: &ToolRegistry,
    allowed: &HashSet<String>,
) -> ToolRegistry {
    let names = tools
        .names()
        .into_iter()
        .filter(|name| allowed.contains(name))
        .collect::<Vec<_>>();
    tools.filtered_to_names(&names)
}

fn filter_tools_for_allowed_names(
    tools: &ToolRegistry,
    disallowed: &HashSet<&'static str>,
    allowed: &HashSet<&'static str>,
) -> ToolRegistry {
    let names = tools
        .names()
        .into_iter()
        .filter(|name| !disallowed.contains(name.as_str()) && allowed.contains(name.as_str()))
        .collect::<Vec<_>>();
    tools.filtered_to_names(&names)
}
