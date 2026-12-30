//! Request-scoped peer-tool routing. Static descriptions state capabilities;
//! this explicit table names only peers actually attached to the same request.
use crate::ToolDescriptionContext;
use kcoder_types::ToolDefinition;
use kcoder_types::model_tool_names::ModelToolNames;

pub fn project_builtin_peer_guidance(
    definition: &mut ToolDefinition,
    ctx: &ToolDescriptionContext,
) {
    let names =
        ModelToolNames::for_registry(ctx.available_tools.iter().map(|name| (name.as_str(), true)));
    project_builtin_peer_guidance_with_names(definition, ctx, &names);
}

/// Keep capability checks on the registry name even if a peer has a model alias.
pub fn project_builtin_peer_guidance_with_names(
    definition: &mut ToolDefinition,
    ctx: &ToolDescriptionContext,
    names: &ModelToolNames,
) {
    let name = definition.name.as_str();
    let mut hints = Vec::new();
    let mut peer = |tool: &str, purpose: &str| {
        if tool != name && ctx.available_tools.contains(tool) {
            hints.push(format!("Use {} {purpose}.", names.model_name(tool)));
        }
    };
    match name {
        "spawn_agent" | "explore_agent" | "PlanAgent" => {
            peer("wait", "for blocking results");
            peer("TaskOutput", "for progress");
            peer("SendMessage", "for follow-ups");
        }
        "TaskList" | "TaskGet" | "wait" => peer("TaskOutput", "for job output"),
        "TaskUpdate" => peer("TaskGet", "if a fresh snapshot is needed"),
        "TaskStop" => peer("TaskGet", "to verify state"),
        "SendMessage" => peer("SendSessionMessage", "for independent sessions"),
        "SendSessionMessage" => {
            peer("SendMessage", "for your own child");
            peer("GetSessionMessageReceipt", "to reconcile clientMessageId");
            peer("ListSessions", "for recipient addresses");
        }
        "GetSessionMessageReceipt" => {
            peer("ListSessionMessageReceipts", "to recover an outgoing ID")
        }
        "ListSessionMessageReceipts" => peer("GetSessionMessageReceipt", "for one clientMessageId"),
        "ListSessions" | "ListTaskBoard" => {
            peer("ReadSession", "with threadId and targetAddress for history");
            peer("SendSessionMessage", "for handoffs");
        }
        "ReadSession" => peer("ListSessions", "for IDs and addresses"),
        "Sleep" => peer("wait", "for child completion"),
        "ContextHistory" | "Snip" => {
            if name == "Snip" {
                peer(
                    "ContextHistory",
                    "to search this session's compacted history",
                );
                peer(
                    "CtxInspect",
                    "to identify a message in a fresh active snapshot; add 1 to the row's zero-based index for its Snip message ID",
                );
            } else {
                peer("CtxInspect", "to inspect the current active context");
            }
            peer("memory_search", "for durable facts stored across sessions");
        }
        "CtxInspect" => peer("ContextHistory", "to read this session's compacted history"),
        "AskUserQuestionAsync" => peer(
            "AskUserQuestion",
            "when an immediate decision blocks the next action and no useful independent work can continue",
        ),
        "tool_search" => peer("DiscoverSkills", "for skills"),
        "bash" | "PowerShell" => {
            peer("TaskOutput", "for job output");
            peer("TaskStop", "to cancel jobs");
        }
        "review" => {
            peer("TaskOutput", "to inspect background output");
            peer("TaskStop", "to cancel a running background job");
        }
        "Workflow" => {
            peer("TaskOutput", "with task_id = returned run_id");
            peer("TaskStop", "to cancel");
        }
        "TaskCreate" => peer("TaskUpdate", "for status or dependencies"),
        "glob" => peer("grep", "for contents"),
        "skill_manage" | "skill_hub" | "skill_curator" => {
            peer("skill", "to activate a known skill");
            peer("skill_manage", "to author project skills");
            peer("skill_hub", "for installation or bundled synchronization");
            peer("skill_curator", "for skill lifecycle housekeeping");
        }
        "WriteReport" => {
            peer("PlanAgent", "to delegate a new plan artifact");
            peer(
                "WritePlan",
                "to author a plan artifact within the permitted role",
            );
        }
        "Wiki" => peer("WikiManage", "for explicitly requested Wiki organization"),
        "WikiManage" => peer("Wiki", "for ordinary retrieval from the knowledge library"),
        "SpecInit" => {
            peer("SpecStatus", "to inspect the current project setup");
            peer(
                "SpecUpdate",
                "to refresh bundled skills in an initialized project",
            );
        }
        "SpecNewChange" => peer(
            "SpecStatus",
            "to inspect an existing change before creating a new one",
        ),
        "SpecParallelDraft" => {
            peer(
                "TaskOutput",
                "with the returned task ID to inspect the background drafting result",
            );
            peer(
                "SpecCheck",
                "to validate the drafted change after the task finishes",
            );
        }
        "SpecStatus" => peer("SpecCheck", "for validation or apply preflight"),
        "SpecCheck" => {
            peer("SpecStatus", "for non-enforcing state inspection");
            peer(
                "SpecRecordVerification",
                "to retain evidence from checks that actually ran",
            );
        }
        "EditWorkPlan" | "ReopenTask" | "RecordTaskAcceptance" | "RecordTaskAcceptances" => {
            peer(
                "PlanProgress",
                "to obtain the current work_id, revision and available evidence IDs",
            );
            if name == "EditWorkPlan" {
                peer("ReopenTask", "before editing an accepted task's body");
            } else if name == "RecordTaskAcceptance" {
                peer(
                    "RecordTaskAcceptances",
                    "to accept multiple tasks in one revision-bound verification wave",
                );
            }
        }
        "remember" => peer(
            "memory_search",
            "with scope=observations to find the saved ID",
        ),
        "memory_search" => peer("memory_get", "for exact records"),
        "memory_get" | "LocalMemoryRecall" => peer("memory_search", "to find records"),
        "EnterWorktree" | "ExitWorktree" | "WorktreeCreate" | "WorktreeRemove" => {
            peer("EnterWorktree", "to enter a managed worktree session");
            peer("ExitWorktree", "to leave the managed worktree session");
            peer(
                "WorktreeCreate",
                "to create a worktree without changing session cwd",
            );
            peer(
                "WorktreeRemove",
                "to explicitly remove a worktree outside the current session cwd",
            );
            peer(
                "spawn_agent",
                "with isolation=worktree for independent delegated changes",
            );
        }
        "TodoWrite" => peer("TaskCreate", "for cross-turn dependencies"),
        "skill" => peer("DiscoverSkills", "for unknown names"),
        "DiscoverSkills" => peer("skill", "to load instructions"),
        "WebBrowser" | "WebSearch" => peer("WebFetch", "for source documents"),
        "write" => peer("edit", "for partial changes"),
        "edit" => peer("write", "for new files"),
        _ => {}
    }
    if !hints.is_empty() {
        definition
            .description
            .push_str("\n\nAvailable peer operations: ");
        definition.description.push_str(&hints.join(" "));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn specialized_peer_hints_follow_request_availability() {
        for (name, peer, purpose) in [
            ("ListSessions", "ReadSession", "targetAddress"),
            (
                "GetSessionMessageReceipt",
                "ListSessionMessageReceipts",
                "recover an outgoing ID",
            ),
            ("Workflow", "TaskOutput", "returned run_id"),
            ("RecordTaskAcceptance", "PlanProgress", "revision"),
            ("SpecInit", "SpecUpdate", "refresh bundled skills"),
        ] {
            let mut definition = ToolDefinition {
                name: name.into(),
                description: String::new(),
                input_schema: serde_json::json!({}),
            };
            let mut ctx = ToolDescriptionContext {
                permission_mode: crate::ToolPermissionMode::Ask,
                is_non_interactive: false,
                active_skills: vec![],
                available_tools: [name.to_string()].into_iter().collect(),
            };
            project_builtin_peer_guidance(&mut definition, &ctx);
            assert!(definition.description.is_empty(), "{name}");

            ctx.available_tools.insert(peer.into());
            project_builtin_peer_guidance(&mut definition, &ctx);
            assert!(definition.description.contains(&format!("Use {peer}")));
            assert!(definition.description.contains(purpose));
        }
    }

    #[test]
    fn peer_hints_use_only_the_attached_peer_spelling() {
        let ctx = ToolDescriptionContext {
            permission_mode: crate::ToolPermissionMode::Ask,
            is_non_interactive: false,
            active_skills: vec![],
            available_tools: ["glob".into(), "grep".into()].into_iter().collect(),
        };
        for (builtin, expected) in [(true, "Grep"), (false, "grep")] {
            let names = ModelToolNames::for_registry([("glob", true), ("grep", builtin)]);
            let mut definition = ToolDefinition {
                name: "glob".into(),
                description: "Match /src/grep/read.rs".into(),
                input_schema: serde_json::json!({"properties":{"glob":{}}}),
            };
            project_builtin_peer_guidance_with_names(&mut definition, &ctx, &names);
            assert_eq!(
                definition.description,
                format!(
                    "Match /src/grep/read.rs\n\nAvailable peer operations: Use {expected} for contents."
                )
            );
            assert!(definition.input_schema["properties"]["glob"].is_object());
        }
    }

    #[tokio::test]
    async fn builtin_singletons_never_direct_calls_to_unattached_peers() {
        let mut tools = std::collections::BTreeMap::new();
        for registry in [
            crate::default_registry(),
            crate::core_registry(),
            crate::nano_registry(),
            crate::arrangement_orchestrator_registry(),
            crate::orchestrate_orchestrator_registry(),
            crate::arrangement_subagent_registry(),
            crate::orchestrate_subagent_registry(),
            crate::ToolRegistry::new()
                .register(crate::ConfigTool)
                .register(crate::PowerShellTool)
                .register(crate::verifier_vote::VerifierVoteTool)
                .register(crate::review_vote::ReviewVoteTool),
        ] {
            for tool in registry.all() {
                tools.insert(tool.name(), tool);
            }
        }
        let known = tools
            .keys()
            .map(|name| name.to_ascii_lowercase())
            .collect::<std::collections::HashSet<_>>();
        let direct_call = regex::Regex::new(
            r#"(?i:(?:^|[.!?;,]\s+|\band\s+)(?:use|call|invoke|prefer)\s+)[`"']?([A-Za-z][A-Za-z0-9_]*)"#,
        )
        .unwrap();
        fn descriptions(value: &serde_json::Value, output: &mut Vec<String>) {
            match value {
                serde_json::Value::Object(map) => {
                    for (key, child) in map {
                        if key == "description" {
                            if let Some(text) = child.as_str() {
                                output.push(text.to_string());
                            }
                        } else {
                            descriptions(child, output);
                        }
                    }
                }
                serde_json::Value::Array(items) => {
                    for item in items {
                        descriptions(item, output);
                    }
                }
                _ => {}
            }
        }
        let mut violations = Vec::new();
        for (name, tool) in tools {
            let ctx = ToolDescriptionContext {
                permission_mode: crate::ToolPermissionMode::Ask,
                is_non_interactive: false,
                active_skills: vec![],
                available_tools: [name.clone()].into_iter().collect(),
            };
            let schema = crate::inline_local_schema_refs_for_model(
                &crate::schema_with_parameter_guidance(&name, &tool.input_schema()),
            );
            let mut definition = ToolDefinition {
                name: name.clone(),
                description: tool.description_for_model(None, &ctx).await,
                input_schema: schema,
            };
            project_builtin_peer_guidance(&mut definition, &ctx);
            let mut texts = vec![definition.description];
            descriptions(&definition.input_schema, &mut texts);
            for text in texts {
                for found in direct_call.captures_iter(&text) {
                    let target = &found[1];
                    if target.eq_ignore_ascii_case(&name)
                        || !known.contains(&target.to_ascii_lowercase())
                    {
                        continue;
                    }
                    // The parent delegates artifact creation to a child with a real WritePlan capability.
                    if name == "PlanAgent" && target == "WritePlan" {
                        continue;
                    }
                    violations.push(format!(
                        "singleton {name} directs an unavailable {target}: {text}"
                    ));
                }
            }
        }
        assert!(violations.is_empty(), "{}", violations.join("\n"));
    }
}
