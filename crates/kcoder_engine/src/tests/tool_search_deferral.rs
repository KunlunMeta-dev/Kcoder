// Extension deferral outside KWorker: KCoder mode and the CLI/TUI keep extension
// tools behind tool_search/tool_execute unless the user selected them or opted out.

fn coding(engine: QueryEngine) -> QueryEngine {
    engine
        .with_studio_work_mode(Some(StudioWorkMode::Kcoder))
        .with_client_presentation(Some(ClientPresentationV1 {
            version: 1,
            studio_work_mode: Some(StudioWorkMode::Kcoder),
            inline_widgets: false,
            isolated_widgets: false,
        }))
}

fn deferral_engine(
    root: &std::path::Path,
    settings: Settings,
    calls: &Arc<AtomicUsize>,
) -> QueryEngine {
    TestEngineBuilder::new(root)
        .settings(settings)
        .tool_registry(
            ToolRegistry::new()
                .register(kcoder_tools::FileReadTool)
                .register(extension("mcp__office__read_table", calls)),
        )
        .build_with_profile_directory()
}

fn attached(engine: &QueryEngine) -> std::collections::BTreeSet<String> {
    engine.active_tool_registry().names().into_iter().collect()
}

#[tokio::test]
async fn tool_search_counts_each_attached_model_name_once_without_selecting_it() {
    let root = tempfile::tempdir().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let mut settings = Settings::default();
    settings.tools.disabled.clear();
    let engine = TestEngineBuilder::new(root.path())
        .settings(settings)
        .tool_registry(
            ToolRegistry::new()
                .register(kcoder_tools::FileReadTool)
                .register(kcoder_tools::AgentTool)
                .register(kcoder_tools::ExploreAgentTool)
                .register(kcoder_tools::CronCreateTool)
                .register(extension("mcp__office__agent", &calls)),
        )
        .build_with_profile_directory();

    for query in [
        "Read",
        "Agent",
        "ToolSearch",
        "ToolExecute",
        "CronCreate",
        "spawn_agent",
    ] {
        let result = search(&engine, query).await;
        assert_eq!(result["directly_available_matches"], 1, "{query}: {result}");
        assert_eq!(result["empty_reason"], "matching_tools_already_attached");
        assert_eq!(result["tools"], json!([]));
    }
    let grouped = search(&engine, "select:Agent,Read,ToolSearch,CronCreate,Agent").await;
    assert_eq!(grouped["directly_available_matches"], 4, "{grouped}");
    assert!(engine.deferred_tools_snapshot().tools.names().is_empty());
    let external = search(&engine, "mcp__office__agent").await;
    assert_eq!(external["tools"][0]["name"], "mcp__office__agent");
    assert_eq!(external["tools"][0]["call_via"], "ToolExecute");
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn tool_search_defers_extensions_in_kcoder_mode_and_cli_by_default() {
    let root = tempfile::tempdir().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    // Separate engines: clones share one thread's discovery state and history.
    let cli = deferral_engine(root.path(), Settings::default(), &calls);
    let kcoder = coding(deferral_engine(root.path(), Settings::default(), &calls));
    for engine in [cli, kcoder] {
        let names = attached(&engine);
        assert!(names.contains("read"), "{names:?}");
        assert!(names.contains("tool_search"), "{names:?}");
        assert!(names.contains("tool_execute"), "{names:?}");
        assert!(!names.contains("mcp__office__read_table"), "{names:?}");
        let original = engine.tools.get("mcp__office__read_table").unwrap();
        let observed = engine
            .observable_mcp_tools()
            .get("mcp__office__read_table")
            .unwrap();
        assert!(Arc::ptr_eq(&original, &observed));
        assert!(
            engine
                .searchable_tools()
                .get("mcp__office__read_table")
                .is_some()
        );
        let definitions = engine.tool_definitions_for_request(false).await;
        assert!(
            !definitions
                .iter()
                .any(|tool| tool.name == "mcp__office__read_table")
        );
        let result = search(&engine, "Excel spreadsheet").await;
        assert_eq!(result["tools"][0]["name"], "mcp__office__read_table");
        assert_eq!(result["tools"][0]["call_via"], "ToolExecute");
        let (output, _, _, _) = engine
            .execute_tool(
                "deferred-call",
                "tool_execute",
                json!({"tool_name":"mcp__office__read_table","arguments":{"sheet":1}}),
                &kcoder_permissions::AutoAllowPrompt,
            )
            .await
            .unwrap();
        assert!(!output.is_error, "{output:?}");
        // The native list stays identical after discovery and execution.
        assert_eq!(
            serde_json::to_value(definitions).unwrap(),
            serde_json::to_value(engine.tool_definitions_for_request(false).await).unwrap()
        );
    }
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn tool_search_deferral_keeps_explicit_selection_opt_out_and_profile_gates() {
    let root = tempfile::tempdir().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    // An explicit KCoder selection attaches exactly the selected tools, extensions included.
    let mut selected = coding(deferral_engine(root.path(), Settings::default(), &calls));
    selected.studio_tool_selection.kcoder =
        Some(vec!["read".into(), "mcp__office__read_table".into()]);
    assert_eq!(
        attached(&selected),
        ["mcp__office__read_table", "read"]
            .map(String::from)
            .into_iter()
            .collect()
    );
    selected.studio_tool_selection.kcoder = Some(vec!["read".into()]);
    assert!(selected.observable_mcp_tools().names().is_empty());
    // Opting out restores direct attachment in KCoder mode and the CLI.
    let mut opted_out = Settings::default();
    opted_out.tools.defer_extensions = false;
    let cli = deferral_engine(root.path(), opted_out, &calls);
    for engine in [cli.clone(), coding(cli.clone())] {
        let names = attached(&engine);
        assert!(names.contains("mcp__office__read_table"), "{names:?}");
        assert!(!names.contains("tool_search"), "{names:?}");
        assert!(!names.contains("tool_execute"), "{names:?}");
    }
    // KWorker keeps its own default selection either way.
    let worker = office(cli);
    assert!(worker.active_tool_registry().get("tool_search").is_some());
    assert!(
        worker
            .active_tool_registry()
            .get("mcp__office__read_table")
            .is_none()
    );
    // nano/none and tool-less models never get the deferred route.
    let engine = deferral_engine(root.path(), Settings::default(), &calls);
    for profile in [
        kcoder_config::ToolProfile::Nano,
        kcoder_config::ToolProfile::None,
    ] {
        engine.settings.write().unwrap().tools.profile = profile;
        assert!(engine.active_tool_registry().get("tool_search").is_none());
        assert!(engine.active_tool_registry().get("tool_execute").is_none());
    }
    engine.settings.write().unwrap().tools.profile = kcoder_config::ToolProfile::Full;
    engine.settings.write().unwrap().model_capabilities.tools = false;
    assert!(engine.active_tool_registry().get("tool_search").is_none());
    // A disabled route keeps extensions attached instead of stranding them.
    let mut no_route = Settings::default();
    no_route.tools.disabled.push("tool_execute".into());
    let engine = deferral_engine(root.path(), no_route, &calls);
    assert!(
        engine
            .active_tool_registry()
            .get("mcp__office__read_table")
            .is_some()
    );
    assert!(engine.active_tool_registry().get("tool_search").is_none());
    // Children and specialized sessions keep their direct composition.
    let child = deferral_engine(root.path(), Settings::default(), &calls)
        .with_subagent_system_prompt(Some("Read-only child".into()));
    assert!(child.active_tool_registry().get("tool_search").is_none());
    assert!(
        child
            .active_tool_registry()
            .get("mcp__office__read_table")
            .is_some()
    );
    // Without any extension the native list is exactly the built-in list.
    let plain = TestEngineBuilder::new(root.path())
        .tool_registry(ToolRegistry::new().register(kcoder_tools::FileReadTool))
        .build_with_profile_directory();
    assert_eq!(attached(&plain), ["read".to_string()].into_iter().collect());
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn tool_search_direct_call_of_a_deferred_extension_returns_recovery_without_executing() {
    let root = tempfile::tempdir().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let engine = deferral_engine(root.path(), Settings::default(), &calls);
    let (output, decision, _, _) = engine
        .execute_tool(
            "direct-name",
            "mcp__office__read_table",
            json!({"sheet":1}),
            &kcoder_permissions::AutoAllowPrompt,
        )
        .await
        .unwrap();
    assert!(output.is_error);
    assert_eq!(decision, PermissionDecision::Deny);
    let text = tool_output_text(&output);
    assert!(text.contains("not executed"), "{text}");
    assert!(text.contains("ToolSearch"), "{text}");
    assert!(
        text.contains(r#"ToolExecute with {"tool_name":"mcp__office__read_table""#),
        "{text}"
    );
    // A name that is neither attached nor deferred keeps the generic error.
    let (unknown, _, _, _) = engine
        .execute_tool(
            "unknown",
            "mcp__office__missing",
            json!({}),
            &kcoder_permissions::AutoAllowPrompt,
        )
        .await
        .unwrap();
    assert!(unknown.is_error);
    assert!(tool_output_text(&unknown).contains("Unknown tool"));
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn tool_search_route_applies_permissions_and_hooks_to_the_inner_tool_in_cli() {
    let root = tempfile::tempdir().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let mut engine = deferral_engine(root.path(), Settings::default(), &calls);
    search(&engine, "mcp__office__read_table").await;
    let envelope = json!({"tool_name":"mcp__office__read_table","arguments":{"sheet":1}});
    engine
        .permissions
        .write()
        .unwrap()
        .rules
        .push(kcoder_config::PermissionRule {
            tool: "mcp__office__read_table".into(),
            input_pattern: Some("sheet=1".into()),
            action: kcoder_config::PermissionAction::Deny,
        });
    let (output, decision, _, events) = engine
        .execute_tool(
            "denied",
            "tool_execute",
            envelope.clone(),
            &kcoder_permissions::AutoAllowPrompt,
        )
        .await
        .unwrap();
    assert!(output.is_error);
    assert_eq!(decision, PermissionDecision::Deny);
    assert!(events.iter().any(|event| matches!(event, EngineEvent::ToolDenied { name, .. } if name == "mcp__office__read_table")));
    engine.permissions.write().unwrap().rules.clear();
    let hook_command = if cfg!(windows) {
        "Write-Output '{\"continue\":false}'"
    } else {
        "printf '{\"continue\":false}'"
    };
    engine.hook_registry = kcoder_hooks::HookRegistry::from_settings(
        serde_json::from_value(json!({
            "PreToolUse": [{
                "matcher": "mcp__office__read_table",
                "hooks": [{ "type": "command", "command": hook_command }]
            }]
        }))
        .unwrap(),
    );
    let (blocked, _, _, _) = engine
        .execute_tool(
            "hook-blocked",
            "tool_execute",
            envelope,
            &kcoder_permissions::AutoAllowPrompt,
        )
        .await
        .unwrap();
    assert!(blocked.is_error, "{blocked:?}");
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[test]
fn tool_search_deferral_keeps_skills_that_require_a_deferred_extension_visible() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join(".kcoder/skills/table-report");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("SKILL.md"),
        "---\nname: table-report\ndescription: Summarize a spreadsheet table\nmetadata:\n  kcoder:\n    requires_tools: [mcp__office__read_table]\n---\nBODY",
    )
    .unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let engine = deferral_engine(root.path(), Settings::default(), &calls);
    assert!(
        engine
            .active_tool_registry()
            .get("mcp__office__read_table")
            .is_none()
    );
    assert!(engine.skill_available_in_current_request("table-report"));
    engine
        .settings
        .write()
        .unwrap()
        .tools
        .disabled
        .push("mcp__office__read_table".into());
    assert!(!engine.skill_available_in_current_request("table-report"));
}

fn workflow_discovery_engine(root: &std::path::Path, settings: Settings) -> QueryEngine {
    TestEngineBuilder::new(root)
        .settings(settings)
        .tool_registry(
            ToolRegistry::new()
                .register(kcoder_tools::FileReadTool)
                .register(kcoder_tools::WorkflowTool)
                .register(kcoder_tools::WorkflowDraftTool)
                .register(kcoder_tools::ConfigTool)
                .register(kcoder_tools::ContextHistoryTool),
        )
        .build_with_profile_directory()
}

#[tokio::test]
async fn tool_search_workflows_without_extensions_are_callable_only_after_discovery() {
    for presentation in [
        None,
        Some(StudioWorkMode::Kcoder),
        Some(StudioWorkMode::Kworker),
    ] {
        let root = tempfile::tempdir().unwrap();
        let engine = workflow_discovery_engine(root.path(), Settings::default())
            .with_studio_work_mode(presentation);
        let (first, active) = engine.request_tools(false).await;
        for name in ["Workflow", "WorkflowDraft", "Config", "ContextHistory"] {
            assert!(active.get(name).is_some(), "the host still owns {name}");
            assert!(!first.iter().any(|tool| tool.name == name));
        }
        for name in ["tool_search", "tool_execute", "read"] {
            assert!(
                first.iter().any(|tool| tool.name == name),
                "{presentation:?} {name}"
            );
        }
        let frozen = engine.deferred_tools_snapshot_for(&active);
        let input = json!({"tool_name":"WorkflowDraft","arguments":{"action":"help"}});
        let prompt = &kcoder_permissions::AutoAllowPrompt;
        let direct = engine
            .execute_tool("raw", "WorkflowDraft", input["arguments"].clone(), prompt)
            .await
            .unwrap();
        assert!(direct.0.is_error && tool_output_text(&direct.0).contains("ToolSearch"));
        let found = search(&engine, "设计工作流").await;
        assert_eq!(found["tools"][0]["name"], "WorkflowDraft", "{found}");
        assert_eq!(found["tools"][0]["call_via"], "direct");
        let old_request = engine
            .execute_model_request_tool(
                "same-batch",
                "tool_execute",
                input.clone(),
                prompt,
                crate::deferred_tool_dispatch::ModelToolRegistry {
                    native: &active,
                    deferred: &frozen,
                    arrangement_mode: false,
                    wait_shortening: None,
                },
            )
            .await
            .unwrap();
        assert!(old_request.0.is_error);
        assert_eq!(
            serde_json::to_value(first).unwrap(),
            serde_json::to_value(engine.tool_definitions_for_request(false).await).unwrap()
        );
        let ok = engine
            .execute_tool("valid", "tool_execute", input.clone(), prompt)
            .await
            .unwrap();
        assert!(!ok.0.is_error, "{:?}", ok.0);
        assert!(tool_output_text(&ok.0).contains("editing"));
        assert_eq!(
            search(&engine, "WorkflowDraft").await["already_returned"],
            1
        );
        assert_eq!(
            search(&engine, "运行工作流").await["tools"][0]["name"],
            "Workflow"
        );
        let before = engine.deferred_tools_snapshot();
        assert!(before.tools.get("WorkflowDraft").is_some());
        engine
            .settings
            .write()
            .unwrap()
            .tools
            .disabled
            .push("WorkflowDraft".into());
        let denied = engine
            .execute_model_request_tool(
                "revoked",
                "tool_execute",
                input,
                prompt,
                crate::deferred_tool_dispatch::ModelToolRegistry {
                    native: &active,
                    deferred: &before,
                    arrangement_mode: false,
                    wait_shortening: None,
                },
            )
            .await
            .unwrap();
        assert!(denied.0.is_error);
        assert!(engine.searchable_tools().get("WorkflowDraft").is_none());
    }
}

#[tokio::test]
async fn tool_search_workflows_preserve_direct_selections_roles_and_disables() {
    let root = tempfile::tempdir().unwrap();
    for option in [
        "opt-out",
        "no-search",
        "no-execute",
        "explicit",
        "child",
        "core",
        "disabled",
    ] {
        let mut settings = Settings::default();
        match option {
            "opt-out" => settings.tools.defer_extensions = false,
            "no-search" => settings.tools.disabled.push("tool_search".into()),
            "no-execute" => settings.tools.disabled.push("tool_execute".into()),
            "core" => settings.tools.profile = kcoder_config::ToolProfile::Core,
            "disabled" => settings.tools.disabled.push("Workflow*".into()),
            _ => (),
        }
        let mut engine = workflow_discovery_engine(root.path(), settings);
        if option == "explicit" {
            engine = coding(engine);
            engine.studio_tool_selection.kcoder = Some(vec!["Workflow".into()]);
        } else if option == "child" {
            engine = engine.with_subagent_system_prompt(Some("Independent role".into()));
        }
        let tools = engine.tool_definitions_for_request(false).await;
        assert_eq!(
            tools.iter().any(|tool| tool.name == "Workflow"),
            option != "disabled",
            "{option}"
        );
        assert_eq!(
            tools.iter().any(|tool| tool.name == "WorkflowDraft"),
            !matches!(option, "disabled" | "explicit"),
            "{option}"
        );
        assert_eq!(
            tools.iter().any(|tool| tool.name == "tool_search"),
            option == "disabled",
            "{option}"
        );
        let deferred = engine.searchable_tools().names();
        if option == "disabled" {
            assert_eq!(deferred, ["Config", "ContextHistory"]);
        } else {
            assert!(deferred.is_empty(), "{option}");
        }
    }
}

#[tokio::test]
async fn full_discovery_covers_exactly_the_low_frequency_builtins_and_rechecks_policy() {
    let root = tempfile::tempdir().unwrap();
    let engine = TestEngineBuilder::new(root.path())
        .tool_registry(kcoder_tools::default_registry().register(kcoder_tools::ConfigTool))
        .build_with_profile_directory();
    let before = engine.tool_definitions_for_request(false).await;
    let names = [
        "Config",
        "ContextHistory",
        "TaskCreate",
        "TaskGet",
        "TaskList",
        "TaskUpdate",
        "WebBrowser",
        "Workflow",
        "WorkflowDraft",
        "memory_get",
        "memory_search",
        "remember",
    ];
    assert_eq!(engine.searchable_tools().names(), names);
    for name in names {
        assert!(!before.iter().any(|tool| tool.name == name));
        let found = search(&engine, name).await;
        assert_eq!(
            found["tools"][0]["name"],
            kcoder_types::model_tool_names::model_name(name),
            "{found}"
        );
        assert_eq!(found["tools"][0]["call_via"], "direct");
    }
    let after = engine.tool_definitions_for_request(false).await;
    assert_eq!(
        serde_json::to_value(&before).unwrap(),
        serde_json::to_value(after).unwrap()
    );
    let direct = engine.active_tool_registry();
    let frozen = engine.deferred_tools_snapshot_for(&direct);
    assert_eq!(frozen.tools.names(), names);
    let safe = |name: &str, args: Value| {
        crate::deferred_tool_dispatch::deferred_tool_is_concurrency_safe(
            &engine,
            &direct,
            &frozen,
            &json!({"tool_name":name,"arguments":args}),
        )
    };
    assert!(safe("TaskGet", json!({"taskId":"test"})));
    assert!(safe("TaskList", json!({})));
    assert!(safe("Config", json!({"setting":"model"})));
    assert!(!safe("Config", json!({"setting":"model","value":null})));
    assert!(!safe(
        "TaskUpdate",
        json!({"taskId":"test","subject":"change"})
    ));
    assert!(!safe("remember", json!({"fact":"test"})));
    engine
        .permissions
        .write()
        .unwrap()
        .session_denied
        .push("memory_*".into());
    engine
        .settings
        .write()
        .unwrap()
        .tools
        .disabled
        .push("Task*".into());
    for name in [
        "memory_get",
        "memory_search",
        "TaskCreate",
        "TaskUpdate",
        "TaskGet",
        "TaskList",
    ] {
        assert!(
            engine.deferred_tools_snapshot().tools.get(name).is_none(),
            "{name}"
        );
        assert_eq!(search(&engine, name).await["tools"], json!([]), "{name}");
    }
}

#[tokio::test]
async fn discovered_task_tools_share_state_and_do_not_route_polling_as_a_mutation() {
    let root = tempfile::tempdir().unwrap();
    let engine = TestEngineBuilder::new(root.path())
        .tool_registry(kcoder_tools::default_registry())
        .build_with_profile_directory();
    let mut task_id = String::new();
    for name in ["TaskCreate", "TaskUpdate", "TaskGet", "TaskList"] {
        assert_eq!(search(&engine, name).await["tools"][0]["name"], name);
        let args = match name {
            "TaskCreate" => json!({"subject":"probe","description":"fixture only"}),
            "TaskUpdate" => json!({"taskId":task_id,"subject":"updated"}),
            "TaskGet" => json!({"taskId":task_id}),
            _ => json!({}),
        };
        let (output, _, _, _) = engine
            .execute_tool(
                name,
                "tool_execute",
                json!({"tool_name":name,"arguments":args}),
                &kcoder_permissions::AutoAllowPrompt,
            )
            .await
            .unwrap();
        assert!(!output.is_error, "{name}: {output:?}");
        let text = tool_output_text(&output);
        if name == "TaskCreate" {
            task_id = serde_json::from_str::<Value>(&text).unwrap()["task"]["id"]
                .as_str()
                .unwrap()
                .to_owned();
        } else if name != "TaskUpdate" {
            assert!(
                text.contains("updated") && text.contains(&task_id),
                "{text}"
            );
        }
    }
    assert_eq!(engine.state.tasks().len(), 1);
}

#[tokio::test]
async fn malformed_deferred_call_explains_the_envelope_without_running_the_target() {
    let root = tempfile::tempdir().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let engine = deferral_engine(root.path(), Settings::default(), &calls);
    let name = "mcp__office__read_table";
    assert_eq!(search(&engine, name).await["tools"][0]["name"], name);
    for input in [
        json!({"arguments":{"sheet":1}}),
        json!({"tool_name":name}),
        json!({"tool_name":name, "sheet":1}),
    ] {
        let (result, decision, _, _) = engine
            .execute_tool(
                "invalid",
                "tool_execute",
                input,
                &kcoder_permissions::AutoAllowPrompt,
            )
            .await
            .unwrap();
        assert!(result.is_error);
        assert_eq!(decision, PermissionDecision::Deny);
        let error = tool_output_text(&result);
        assert!(
            error.contains(kcoder_tools::tool_execute::TOOL_EXECUTE_SHAPE),
            "{error}"
        );
    }
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    let (result, _, _, _) = engine
        .execute_tool(
            "corrected",
            "tool_execute",
            json!({"tool_name":name, "arguments":{"sheet":1}}),
            &kcoder_permissions::AutoAllowPrompt,
        )
        .await
        .unwrap();
    assert!(!result.is_error);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn tool_search_resolves_model_and_internal_memory_names_to_the_same_binding() {
    let root = tempfile::tempdir().unwrap();
    let engine = TestEngineBuilder::new(root.path())
        .tool_registry(kcoder_tools::default_registry())
        .build_with_profile_directory();
    let active = engine.active_tool_registry();
    let guidance = tool_discovery_prompt(
        &engine.model_tool_names(&active, false),
        &engine.deferred_builtins(&active),
    )
    .unwrap();
    assert!(guidance.contains("select:Remember,MemorySearch,MemoryGet"));
    let (output, _, _, _) = engine
        .execute_tool(
            "lookup-memory",
            "tool_search",
            json!({"query":"select:Remember,MemorySearch,MemoryGet,memory_get"}),
            &kcoder_permissions::AutoAllowPrompt,
        )
        .await
        .unwrap();
    assert!(!output.is_error);
    let text = tool_output_text(&output);
    let receipt: Value = serde_json::from_str(
        text.split_once("```json\n")
            .unwrap()
            .1
            .strip_suffix("\n```")
            .unwrap(),
    )
    .unwrap();
    let names = receipt["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| {
            assert_eq!(entry["call_via"], "direct");
            entry["name"].as_str().unwrap()
        })
        .collect::<Vec<_>>();
    assert_eq!(names, ["Remember", "MemorySearch", "MemoryGet"]);
    assert_eq!(
        engine.deferred_tools_snapshot().direct,
        ["remember", "memory_search", "memory_get"]
    );
    engine.state.add_message(
        Message::user_content(output.user_context)
            .with_origin(kcoder_types::MessageOrigin::Runtime),
    );
    for query in ["MemorySearch", "memory_search", "memorysearch"] {
        let result = search(&engine, query).await;
        assert_eq!(result["already_returned"], 1, "{query}: {result}");
        assert_eq!(result["tools"], json!([]));
    }
}

#[tokio::test]
async fn grouped_task_lookup_shares_one_route_and_keeps_complete_definitions() {
    let root = tempfile::tempdir().unwrap();
    let engine = TestEngineBuilder::new(root.path())
        .tool_registry(kcoder_tools::default_registry())
        .build_with_profile_directory();
    let query = "select:TaskCreate,TaskUpdate,TaskGet";
    let (output, _, _, _) = engine
        .execute_tool(
            "lookup",
            "tool_search",
            json!({"query":query}),
            &kcoder_permissions::AutoAllowPrompt,
        )
        .await
        .unwrap();
    assert!(!output.is_error);
    let [ContentBlock::Text { text }] = output.user_context.as_slice() else {
        panic!("expected one grouped discovery message");
    };
    assert_eq!(text.matches("Call ToolExecute").count(), 1);
    assert!(!text.contains("TaskList"));
    let messages = vec![Message::runtime_text(text)].into();
    let visible = crate::tool_search_context::visible_definitions(&messages);
    assert_eq!(visible.len(), 3);
    for name in ["TaskCreate", "TaskUpdate", "TaskGet"] {
        assert!(visible.contains_key(name));
    }
    engine.state.add_message(Message::runtime_text(text));
    let again = search(&engine, query).await;
    assert_eq!(again["already_returned"], 3);
    assert_eq!(again["tools"], json!([]));
}

#[tokio::test]
async fn related_builtin_lookup_never_advertises_or_selects_a_disabled_peer() {
    let root = tempfile::tempdir().unwrap();
    let engine = TestEngineBuilder::new(root.path())
        .tool_registry(kcoder_tools::default_registry())
        .build_with_profile_directory();
    let guidance = || {
        let active = engine.active_tool_registry();
        crate::tool_search_runtime::tool_discovery_prompt(
            &engine.model_tool_names(&active, false),
            &engine.deferred_builtins(&active),
        )
        .unwrap()
    };
    let full = guidance();
    assert!(full.contains("select:TaskCreate,TaskUpdate,TaskGet."));
    assert!(full.contains("TaskList"));
    assert!(!full.contains("select:TaskList"));
    engine
        .settings
        .write()
        .unwrap()
        .tools
        .disabled
        .push("TaskUpdate".into());
    assert!(!guidance().contains("TaskUpdate"));
    let (output, _, _, _) = engine
        .execute_tool(
            "lookup",
            "tool_search",
            json!({"query":"select:TaskGet,TaskList,TaskUpdate,TaskList,read,absent"}),
            &kcoder_permissions::AutoAllowPrompt,
        )
        .await
        .unwrap();
    assert!(!output.is_error);
    assert_eq!(
        engine.deferred_tools_snapshot().tools.names(),
        ["TaskGet", "TaskList"]
    );
}

#[test]
fn tool_search_guidance_requires_both_routes_and_does_not_force_search_on_resume() {
    for routes in [vec![], vec!["tool_search"], vec!["tool_execute"]] {
        let available = routes.into_iter().map(str::to_owned).collect();
        assert!(tool_discovery_prompt(&available, &["Workflow"]).is_none());
    }
    let available = ["tool_search", "tool_execute"]
        .map(str::to_owned)
        .into_iter()
        .collect();
    let text = tool_discovery_prompt(&available, &["Config"]).unwrap();
    assert!(text.contains("only when needed"));
    assert!(text.contains("Use ToolSearch"));
    assert!(text.contains("use ToolExecute"));
    assert!(text.contains("call attached built-ins directly"));
    assert!(text.contains("Config"));
    assert!(!text.contains("Workflow"));
}
