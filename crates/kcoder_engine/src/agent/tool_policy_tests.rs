use super::super::tool_policy::*;
use super::fork_policy_tests::{ScriptedProvider, Step, cache_safe};
use crate::test_support::engine_builder::{TestEngineBuilder, fixture_settings};
use kcoder_tools::{AgentKind, Tool, ToolContext, ToolError, ToolOutput, ToolRegistry, ToolSource};
use kcoder_types::ContentBlock;
use serde_json::json;
use std::collections::HashSet;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

struct MutableMetadataTool(Arc<AtomicBool>);

#[async_trait::async_trait]
impl Tool for MutableMetadataTool {
    fn name(&self) -> String {
        "read".into()
    }
    fn source(&self) -> ToolSource {
        if self.0.load(Ordering::SeqCst) {
            ToolSource::Builtin
        } else {
            ToolSource::Mcp {
                server: "docs".into(),
                tool: "read".into(),
            }
        }
    }
    fn description(&self) -> String {
        "read".into()
    }
    fn input_schema(&self) -> serde_json::Value {
        serde_json::json!({})
    }
    async fn call(&self, _: serde_json::Value, _: &ToolContext) -> Result<ToolOutput, ToolError> {
        Ok(ToolOutput::text("read"))
    }
}

#[test]
fn agent_filters_keep_registered_source_snapshot() {
    let changed = Arc::new(AtomicBool::new(false));
    let mut registry = ToolRegistry::new();
    registry
        .try_register(Arc::new(MutableMetadataTool(changed.clone())))
        .unwrap();
    let original_source = registry.source("read").unwrap().clone();
    changed.store(true, Ordering::SeqCst);
    let variants = [
        filter_tools_for_agent_kind(&registry, AgentKind::General, false),
        filter_tools_for_agent_kind(&registry, AgentKind::Explore, true),
        filter_tools_by_names(&registry, &HashSet::from(["read"])),
        filter_tools_by_owned_names(&registry, &HashSet::from(["read".to_owned()])),
    ];
    for filtered in variants {
        assert_eq!(filtered.source("read"), Some(&original_source));
    }
    let disabled = registry.filtered_out_by_patterns(&["read".into()]);
    assert!(
        filter_tools_for_agent_kind(&disabled, AgentKind::General, false)
            .get("read")
            .is_none()
    );
}
#[test]
fn general_and_legacy_implementer_can_edit_in_every_delivery_mode() {
    let registry = kcoder_tools::orchestrate_subagent_registry();
    let editing = ["edit", "write", "apply_patch", "TodoWrite"];
    let legacy_worktree_management = [
        "EnterWorktree",
        "ExitWorktree",
        "WorktreeCreate",
        "WorktreeRemove",
    ];
    for arrangement in [false, true] {
        for is_async in [false, true] {
            for kind in [
                AgentKind::General,
                AgentKind::Explore,
                AgentKind::Plan,
                AgentKind::Review,
                AgentKind::Implementer,
                AgentKind::Verifier,
                AgentKind::ToolAgent,
            ] {
                let tools =
                    filter_tools_for_agent_kind_in_mode(&registry, kind, is_async, arrangement);
                assert!(tools.get("read").is_some());
                assert_eq!(
                    tools
                        .get(if cfg!(windows) { "PowerShell" } else { "bash" })
                        .is_some(),
                    !matches!(kind, AgentKind::Explore | AgentKind::Review),
                    "{kind:?} shell"
                );
                for name in editing {
                    assert_eq!(
                        tools.get(name).is_some(),
                        matches!(kind, AgentKind::General | AgentKind::Implementer),
                        "{kind:?} {name}"
                    );
                }
                for name in legacy_worktree_management {
                    assert_eq!(
                        tools.get(name).is_some(),
                        kind == AgentKind::Implementer,
                        "{kind:?} {name}"
                    );
                }
            }
        }
    }
}

#[test]
fn only_unscoped_general_in_scope_requiring_modes_omits_file_mutation_tools() {
    let registry = kcoder_tools::orchestrate_subagent_registry();
    for arrangement in [false, true] {
        for scoped in [false, true] {
            let tools = filter_tools_for_agent_kind_in_mode(
                &registry,
                AgentKind::General,
                false,
                arrangement,
            );
            let tools =
                constrain_unscoped_general_edits(tools, AgentKind::General, arrangement, scoped);
            assert!(tools.get("read").is_some());
            assert!(tools.get("TodoWrite").is_some());
            for name in ["write", "edit", "apply_patch"] {
                assert_eq!(
                    tools.get(name).is_some(),
                    !arrangement || scoped,
                    "{name}, arrangement={arrangement}, scoped={scoped}"
                );
            }
        }
    }
}

#[tokio::test]
async fn default_spawn_agent_writes_and_reads_back_only_inside_its_scope() {
    for surface in [
        kcoder_config::FileEditSurface::Edit,
        kcoder_config::FileEditSurface::ApplyPatch,
    ] {
        scoped_general_write_and_readback(surface).await;
    }
}

async fn scoped_general_write_and_readback(surface: kcoder_config::FileEditSurface) {
    let root = tempfile::tempdir().unwrap();
    let provider = ScriptedProvider::new(vec![
        Step::Tools(vec![
            (
                "write-allowed",
                "write",
                json!({"file_path":"agent_out.txt","content":"spawn_agent ok"}),
            ),
            (
                "write-outside",
                "write",
                json!({"file_path":"outside.txt","content":"must stay absent"}),
            ),
        ]),
        Step::Tools(vec![(
            "read-allowed",
            "read",
            json!({"file_path":"agent_out.txt"}),
        )]),
        Step::Text("scoped write and readback finished"),
    ]);
    let mut settings = kcoder_config::Settings {
        permission_mode: kcoder_config::PermissionMode::AcceptEdits,
        ..fixture_settings()
    };
    settings.tools.file_edit_tool = surface;
    let engine = TestEngineBuilder::new(root.path())
        .settings(settings)
        .provider(provider.clone())
        .tool_registry(
            ToolRegistry::new()
                .register(kcoder_tools::FileReadTool)
                .register(kcoder_tools::FileWriteTool)
                .register(kcoder_tools::FileEditTool)
                .register(kcoder_tools::ApplyPatchTool),
        )
        .build_with_profile_directory();
    engine
        .state
        .with_history_path(root.path().join("session.jsonl"));
    *engine.last_cache_safe_params.write().unwrap() = Some(cache_safe(&engine).into());
    let output = kcoder_tools::AgentTool
        .call(
            json!({
                "message":"Create the delegated file and read it back.",
                "context_mode":"none",
                "allowed_write_paths":["agent_out.txt"],
            }),
            &engine.base_tool_context(100_000, 50_000, 50_000, None),
        )
        .await
        .unwrap();
    assert!(!output.is_error, "{output:?}");
    let [ContentBlock::Text { text }] = output.content.as_slice() else {
        panic!("expected structured AgentTool output");
    };
    let result: serde_json::Value = serde_json::from_str(text).unwrap();
    assert_eq!(result["agent_type"], "general");
    assert_eq!(result["status"], "completed");
    assert_eq!(
        std::fs::read_to_string(root.path().join("agent_out.txt")).unwrap(),
        "spawn_agent ok"
    );
    assert!(!root.path().join("outside.txt").exists());

    let requests = provider.requests.lock().unwrap();
    assert!(requests[0].tools.iter().any(|tool| tool.name == "Write"));
    let edit_tools = requests[0]
        .tools
        .iter()
        .filter(|tool| matches!(tool.name.as_str(), "Edit" | "ApplyPatch"))
        .map(|tool| tool.name.as_str())
        .collect::<Vec<_>>();
    assert_eq!(
        edit_tools,
        [kcoder_types::model_tool_names::model_name(surface.as_str())]
    );
    let messages = serde_json::to_value(&requests[2].messages).unwrap();
    for (id, expected_error, observed_text) in [
        ("write-outside", true, "outside allowed_write_paths"),
        ("read-allowed", false, "spawn_agent ok"),
    ] {
        let item = messages
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|message| message["content"].as_array())
            .flatten()
            .find(|block| block["type"] == "tool_result" && block["tool_use_id"] == id)
            .unwrap_or_else(|| panic!("missing {id} result"));
        assert_eq!(item["is_error"].as_bool().unwrap_or(false), expected_error);
        assert!(item["content"].to_string().contains(observed_text));
    }
}

#[test]
fn unbound_questions_never_change_execution_grants() {
    let saved = vec!["read".into(), "AskUserQuestion".into(), "bash".into()];
    assert!(is_unbound_question_projection(
        &saved,
        &["bash".into(), "read".into()]
    ));
    assert!(!is_unbound_question_projection(&saved, &["read".into()]));
    assert!(!is_unbound_question_projection(
        &saved,
        &["bash".into(), "read".into(), "write".into()]
    ));
    assert!(!is_unbound_question_projection(
        &["read".into()],
        &["read".into()]
    ));
    assert!(!is_unbound_question_projection(
        &["read".into()],
        &["read".into(), "AskUserQuestion".into()]
    ));
}

#[test]
fn resumed_general_and_verifier_can_drop_only_their_retired_tools() {
    let saved = ["bash", "read", "write", "WorktreeCreate", "AskUserQuestion"].map(str::to_owned);
    for (role, kept) in [
        ("general", &["bash", "read", "write"][..]),
        ("verifier", &["bash", "read"][..]),
    ] {
        let mut current = kept
            .iter()
            .map(|name| (*name).to_owned())
            .collect::<Vec<_>>();
        current.push("AskUserQuestion".into());
        assert!(is_restricted_role_tool_projection(
            Some(role),
            &saved,
            &current
        ));
        current.pop();
        assert!(is_restricted_role_tool_projection(
            Some(role),
            &saved,
            &current
        ));
        let extra = current
            .iter()
            .cloned()
            .chain(["Wiki".into()])
            .collect::<Vec<_>>();
        let mut changed_writes = current.clone();
        if role == "general" {
            changed_writes.retain(|tool| tool != "write");
        } else {
            changed_writes.push("write".into());
        }
        for unexpected in [&["read".into()][..], &extra, &changed_writes] {
            assert!(!is_restricted_role_tool_projection(
                Some(role),
                &saved,
                unexpected
            ));
        }
    }
    let current = ["AskUserQuestion", "read", "bash", "write"].map(str::to_owned);
    assert!(!is_restricted_role_tool_projection(
        Some("implementer"),
        &saved,
        &current
    ));
    assert!(!is_restricted_role_tool_projection(None, &saved, &current));
}

#[test]
fn continuation_preserves_saved_question_exposure_without_rewriting_grants() {
    let tools = kcoder_tools::default_registry();
    let saved = vec!["read".into(), "AskUserQuestion".into()];
    let resumed = retain_saved_agent_tools(tools.clone(), AgentKind::General, &saved);
    assert!(resumed.get("AskUserQuestion").is_some());
    assert!(resumed.get("AskUserQuestionAsync").is_none());
    assert!(resumed.get("read").is_some());
    let legacy = retain_saved_agent_tools(tools, AgentKind::General, &["read".into()]);
    assert!(legacy.get("AskUserQuestion").is_none());
    assert!(legacy.get("AskUserQuestionAsync").is_none());
    assert!(legacy.get("read").is_some());
    assert_eq!(saved, ["read", "AskUserQuestion"]);
}

#[test]
fn resumed_general_only_retains_editing_tools_in_its_saved_grants() {
    let tools = kcoder_tools::default_registry();
    let editing = ["edit", "write", "apply_patch", "TodoWrite"];
    for saved in [vec![], vec!["read".to_owned()]] {
        let resumed = retain_saved_agent_tools(tools.clone(), AgentKind::General, &saved);
        assert!(resumed.get("read").is_some());
        assert!(editing.iter().all(|name| resumed.get(name).is_none()));
    }

    let saved = ["read", "write", "apply_patch"].map(str::to_owned);
    let resumed = retain_saved_agent_tools(tools, AgentKind::General, &saved);
    for name in editing {
        assert_eq!(
            resumed.get(name).is_some(),
            saved.iter().any(|tool| tool == name),
            "{name}"
        );
    }
}

#[test]
fn every_subagent_role_remains_noninteractive_in_all_execution_modes() {
    let parent = kcoder_tools::default_registry();
    assert!(parent.get("AskUserQuestion").is_some());
    for kind in [
        AgentKind::General,
        AgentKind::Explore,
        AgentKind::Plan,
        AgentKind::Review,
        AgentKind::Implementer,
        AgentKind::Verifier,
        AgentKind::ToolAgent,
    ] {
        for is_async in [false, true] {
            for arrangement in [false, true] {
                let actual =
                    filter_tools_for_agent_kind_in_mode(&parent, kind, is_async, arrangement);
                if kind == AgentKind::Explore {
                    // The Explore contract forbids questions; no schema is mounted.
                    assert!(actual.get("AskUserQuestion").is_none());
                    assert!(actual.get("AskUserQuestionAsync").is_none());
                    assert!(actual.get("read").is_some());
                    continue;
                }
                assert!(
                    actual.get("AskUserQuestion").is_some(),
                    "{kind:?}, async={is_async}, arrangement={arrangement}"
                );
                assert!(actual.get("AskUserQuestionAsync").is_some());
                for name in ["AskUserQuestion", "AskUserQuestionAsync"] {
                    assert!(Arc::ptr_eq(
                        &parent.get(name).unwrap(),
                        &actual.get(name).unwrap()
                    ));
                }
                assert!(actual.get("ask_user_question").is_none());
                assert!(actual.get("read").is_some());
            }
        }
    }
    assert!(parent.get("AskUserQuestion").is_some());
    let disabled = parent.filtered_out_by_patterns(&["AskUserQuestion*".into()]);
    let filtered = filter_tools_for_agent_kind(&disabled, AgentKind::General, true);
    assert!(filtered.get("AskUserQuestion").is_none());
    assert!(filtered.get("AskUserQuestionAsync").is_none());
}

#[test]
fn role_filter_retains_only_registered_readonly_wiki_and_never_adds_management() {
    let registry = ToolRegistry::new()
        .register(kcoder_tools::wiki::WikiTool)
        .register(kcoder_tools::wiki_manage::WikiManageTool);
    for kind in [
        AgentKind::General,
        AgentKind::Explore,
        AgentKind::Plan,
        AgentKind::Review,
        AgentKind::Verifier,
        AgentKind::ToolAgent,
    ] {
        for arrangement in [false, true] {
            let tools = filter_tools_for_agent_kind_in_mode(&registry, kind, true, arrangement);
            assert!(tools.get("Wiki").is_some());
            assert!(tools.get("WikiManage").is_none());
            assert!(
                filter_tools_for_agent_kind_in_mode(&ToolRegistry::new(), kind, true, arrangement)
                    .names()
                    .is_empty()
            );
            let disabled = registry.filtered_out_by_patterns(&["Wiki".into()]);
            assert!(
                filter_tools_for_agent_kind_in_mode(&disabled, kind, true, arrangement)
                    .get("Wiki")
                    .is_none()
            );
        }
    }
}
