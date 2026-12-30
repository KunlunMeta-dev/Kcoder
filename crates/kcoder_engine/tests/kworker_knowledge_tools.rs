//! KWorker exposes the personal Wiki only when the user enabled it.
//!
//! The Wiki tools are registered from the persisted `knowledge` switches, then the
//! KWorker allowlist is applied. Retrieval alone keeps the evidence import action
//! under the WikiManage name without granting any organization actions.

mod support;

use std::path::Path;

use kcoder_config::Settings;
use kcoder_tools::wiki::WikiTool;
use kcoder_tools::wiki_manage::WikiManageTool;
use kcoder_tools::{ConfigTool, FileReadTool, FileWriteTool, ToolContext, ToolError, ToolRegistry};
use serde_json::json;

fn office_settings() -> Settings {
    let mut settings = Settings::default();
    settings.tools.luna.allowed = vec!["read".into()];
    settings
}

/// `write` is registered but outside the office allowlist; its absence proves the turn
/// applied the office policy rather than the ordinary host tool set.
fn host_registry() -> ToolRegistry {
    ToolRegistry::new()
        .register(FileReadTool)
        .register(FileWriteTool)
        .register(ConfigTool)
        .register(WikiTool)
        .register(WikiManageTool)
}

fn kworker_turn_tools(root: &Path, knowledge: serde_json::Value) -> ToolRegistry {
    let settings_path = root.join("settings.json");
    std::fs::write(
        &settings_path,
        serde_json::to_vec(&json!({ "knowledge": knowledge })).unwrap(),
    )
    .unwrap();
    let engine = support::engine(root, office_settings(), host_registry())
        .with_settings_persistence_path(settings_path);
    let tools = support::kworker_turn(&engine).active_tool_registry();
    assert!(
        tools.get("write").is_none(),
        "the office allowlist must apply, got {:?}",
        tools.names()
    );
    tools
}

#[tokio::test]
async fn kworker_keeps_the_wiki_retrieval_tool_the_user_enabled() {
    let root = tempfile::tempdir().unwrap();
    for knowledge in [
        json!({"retrieval_enabled": true, "organization_enabled": false}),
        json!({"enabled": true, "organization_enabled": false}),
    ] {
        let tools = kworker_turn_tools(root.path(), knowledge);
        assert!(tools.get("Wiki").is_some());
        let import = tools.get("WikiManage").expect("evidence import");
        assert_eq!(
            import.input_schema()["properties"]["action"]["enum"],
            json!(["import_text"])
        );
        let ctx = ToolContext::new(kcoder_state::AppState::new(root.path()));
        for action in ["find_pages", "propose_pages", "create"] {
            let result = import.call(json!({"action":action}), &ctx).await;
            assert!(
                matches!(result, Err(ToolError::InvalidInput(message)) if message.contains("only accepts import_text"))
            );
        }
    }
}

#[tokio::test]
async fn kworker_keeps_both_wiki_tools_when_both_switches_are_on() {
    let root = tempfile::tempdir().unwrap();
    for knowledge in [
        json!({"retrieval_enabled": true, "organization_enabled": true}),
        json!({"enabled": true}),
    ] {
        let tools = kworker_turn_tools(root.path(), knowledge);
        assert!(tools.get("Wiki").is_some());
        assert!(tools.get("WikiManage").is_some());
    }
}

#[tokio::test]
async fn kworker_organization_does_not_enable_retrieval() {
    let root = tempfile::tempdir().unwrap();
    let tools = kworker_turn_tools(
        root.path(),
        json!({"enabled": true, "retrieval_enabled": false, "organization_enabled": true}),
    );
    assert!(tools.get("Wiki").is_none());
    let schema = tools.get("WikiManage").unwrap().input_schema();
    assert!(
        schema["properties"]["action"]["enum"]
            .as_array()
            .unwrap()
            .contains(&json!("propose_pages"))
    );
}

#[tokio::test]
async fn kworker_never_adds_wiki_tools_the_user_left_disabled() {
    let root = tempfile::tempdir().unwrap();
    for knowledge in [
        json!({}),
        json!({"enabled":true, "retrieval_enabled":false, "organization_enabled":false}),
    ] {
        let tools = kworker_turn_tools(root.path(), knowledge);
        assert!(tools.get("Wiki").is_none());
        assert!(tools.get("WikiManage").is_none());
        assert!(tools.get("read").is_some());
    }
}
