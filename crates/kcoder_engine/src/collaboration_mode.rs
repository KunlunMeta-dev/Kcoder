//! Turn-owned collaboration selection for Studio and other negotiated clients.
use std::any::TypeId;

use kcoder_tools::{
    AskUserQuestionAsyncTool, AskUserQuestionTool, BashTool, PowerShellTool, Tool, ToolRegistry,
    ToolSource, is_builtin_shell_inspection,
};
use kcoder_types::CollaborationMode;
use serde_json::Value;

use crate::QueryEngine;

impl QueryEngine {
    pub fn with_turn_collaboration_mode(mut self, mode: Option<CollaborationMode>) -> Self {
        self.turn_collaboration_mode = mode;
        self
    }

    pub fn turn_collaboration_mode(&self) -> Option<CollaborationMode> {
        self.turn_collaboration_mode
    }

    pub(crate) fn plan_mode_active(&self) -> bool {
        self.turn_collaboration_mode.map_or_else(
            || self.state.plan_mode().is_some(),
            |mode| mode == CollaborationMode::Plan,
        )
    }

    pub(crate) fn persistent_plan_instructions(&self) -> Option<String> {
        // New provider requests already get the effective mode. Never persist
        // a turn-owned instruction in a compaction record for later turns.
        self.turn_collaboration_mode
            .is_none()
            .then(|| self.state.plan_mode())
            .flatten()
    }

    pub(crate) fn filter_collaboration_tools(&self, tools: ToolRegistry) -> ToolRegistry {
        if self.turn_collaboration_mode.is_none() {
            return tools;
        }
        let allowed = tools
            .all()
            .into_iter()
            .filter(|tool| self.collaboration_exposes(tool.as_ref()))
            .map(|tool| tool.name())
            .collect::<Vec<_>>();
        tools.filtered_to_names(&allowed)
    }

    pub(crate) fn collaboration_exposes(&self, tool: &dyn Tool) -> bool {
        match self.turn_collaboration_mode {
            None => true,
            // Host-selected turns cannot change the resident TUI/model mode.
            Some(_) if matches!(tool.name().as_str(), "EnterPlanMode" | "ExitPlanMode") => false,
            Some(CollaborationMode::Default) => true,
            Some(CollaborationMode::Plan) => {
                tool.is_read_only()
                    || builtin_question(tool)
                    || builtin_shell(tool)
                    || tool.type_id() == TypeId::of::<kcoder_tools::SpecCheckTool>()
            }
        }
    }

    pub(crate) fn collaboration_allows_input(&self, tool: &dyn Tool, input: &Value) -> bool {
        if self.turn_collaboration_mode == Some(CollaborationMode::Plan)
            && tool.type_id() == TypeId::of::<kcoder_tools::SpecCheckTool>()
        {
            return matches!(
                input.get("action").and_then(Value::as_str),
                Some("validate" | "preflight")
            );
        }
        self.collaboration_exposes(tool)
            && (self.turn_collaboration_mode != Some(CollaborationMode::Plan)
                || !builtin_shell(tool)
                || is_builtin_shell_inspection(tool, input))
    }
}

fn builtin_question(tool: &dyn Tool) -> bool {
    tool.source() == ToolSource::Builtin
        && [
            TypeId::of::<AskUserQuestionTool>(),
            TypeId::of::<AskUserQuestionAsyncTool>(),
        ]
        .contains(&tool.type_id())
}

fn builtin_shell(tool: &dyn Tool) -> bool {
    tool.source() == ToolSource::Builtin
        && [TypeId::of::<BashTool>(), TypeId::of::<PowerShellTool>()].contains(&tool.type_id())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{
        engine_builder::TestEngineBuilder, providers::RequestRecordingProvider,
    };
    use futures::StreamExt;
    use kcoder_config::PermissionMode;
    use kcoder_permissions::{AutoAllowPrompt, PermissionDecision};
    use std::sync::{Arc, Mutex};

    #[tokio::test]
    async fn collaboration_mode_scopes_provider_instructions_and_tools_under_yolo() {
        let workspace = tempfile::tempdir().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let mut settings = crate::test_support::engine_builder::fixture_settings();
        settings.permission_mode = PermissionMode::Yolo;
        let resident = TestEngineBuilder::new(workspace.path())
            .settings(settings)
            .tool_registry(
                ToolRegistry::new()
                    .register(kcoder_tools::FileReadTool)
                    .register(kcoder_tools::FileWriteTool)
                    .register(kcoder_tools::EnterPlanModeTool)
                    .register(kcoder_tools::ExitPlanModeTool)
                    .register(AskUserQuestionTool)
                    .register(BashTool),
            )
            .provider(Arc::new(RequestRecordingProvider {
                requests: requests.clone(),
            }))
            .build_with_profile_directory();
        let planning = resident
            .clone()
            .with_turn_collaboration_mode(Some(CollaborationMode::Plan));
        let normal = resident
            .clone()
            .with_turn_collaboration_mode(Some(CollaborationMode::Default));
        for (engine, prompt) in [
            (&planning, "Review existing code"),
            (&normal, "Implement it"),
        ] {
            assert!(
                engine
                    .submit_message_stream(prompt, &AutoAllowPrompt)
                    .all(|event| async move { !matches!(event, crate::EngineEvent::Error(_)) })
                    .await
            );
        }
        let requests = requests.lock().unwrap();
        let foreground: Vec<_> = requests
            .iter()
            .filter(|request| request.system.is_some())
            .collect();
        assert_eq!(foreground.len(), 2);
        for (request, planning) in foreground.into_iter().zip([true, false]) {
            let system = request.system.as_deref().unwrap();
            assert_eq!(system.contains("Plan mode is active."), planning);
            assert!(system.contains("yolo mode"));
            assert!(request.tools.iter().any(|tool| tool.name == "read"));
            assert_eq!(
                request.tools.iter().any(|tool| tool.name == "write"),
                !planning
            );
            assert!(
                !request
                    .tools
                    .iter()
                    .any(|tool| tool.name == "AskUserQuestion" || tool.name == "ExitPlanMode")
            );
        }
        assert!(!resident.plan_mode_active());
        resident.state.enter_plan_mode("Legacy planning fixture");
        assert!(resident.plan_mode_active());
        assert!(!normal.plan_mode_active());
        assert!(planning.persistent_plan_instructions().is_none());
    }

    #[tokio::test]
    async fn project_effects_require_an_interactive_per_call_response() {
        let workspace = tempfile::tempdir().unwrap();
        let engine = TestEngineBuilder::new(workspace.path())
            .tool_registry(
                ToolRegistry::new()
                    .register(kcoder_tools::SpecCheckTool)
                    .register(kcoder_tools::ExitWorktreeTool),
            )
            .build_with_profile_directory();
        for (name, action) in [("SpecCheck", "verify"), ("ExitWorktree", "remove")] {
            let (out, decision, ..) = engine
                .execute_tool(
                    "review-required",
                    name,
                    serde_json::json!({"action":action}),
                    &AutoAllowPrompt,
                )
                .await
                .unwrap();
            assert_eq!(decision, PermissionDecision::Deny);
            assert!(out.is_error);
        }
    }

    #[tokio::test]
    async fn plan_only_admits_the_inspection_actions_of_spec_check() {
        let workspace = tempfile::tempdir().unwrap();
        let engine = TestEngineBuilder::new(workspace.path())
            .tool_registry(
                ToolRegistry::new()
                    .register(kcoder_tools::SpecCheckTool)
                    .register(kcoder_tools::ExitWorktreeTool),
            )
            .build_with_profile_directory()
            .with_turn_collaboration_mode(Some(CollaborationMode::Plan));
        let spec = kcoder_tools::SpecCheckTool;
        assert!(
            engine.collaboration_allows_input(&spec, &serde_json::json!({"action":"preflight"}))
        );
        assert!(
            engine.collaboration_allows_input(&spec, &serde_json::json!({"action":"validate"}))
        );
        assert!(!engine.collaboration_allows_input(&spec, &serde_json::json!({"action":"verify"})));
        assert!(!engine.collaboration_exposes(&kcoder_tools::ExitWorktreeTool));
    }

    #[tokio::test]
    async fn collaboration_mode_rejects_writes_and_noninspection_shell_inputs() {
        let workspace = tempfile::tempdir().unwrap();
        let file = workspace.path().join("changed.txt");
        let engine = TestEngineBuilder::new(workspace.path())
            .tool_registry(
                ToolRegistry::new()
                    .register(kcoder_tools::FileWriteTool)
                    .register(kcoder_tools::FileReadTool)
                    .register(BashTool),
            )
            .build_with_profile_directory()
            .with_turn_collaboration_mode(Some(CollaborationMode::Plan));
        let (output, decision, ..) = engine
            .execute_tool(
                "write",
                "write",
                serde_json::json!({"file_path": file, "content": "changed"}),
                &AutoAllowPrompt,
            )
            .await
            .unwrap();
        assert!(output.is_error);
        assert_eq!(decision, PermissionDecision::Deny);
        assert!(!file.exists());
        #[cfg(unix)]
        assert!(
            engine.collaboration_allows_input(&BashTool, &serde_json::json!({"command": "pwd"}))
        );
        assert!(!engine.collaboration_allows_input(
            &BashTool,
            &serde_json::json!({"command": "echo changed > changed.txt"})
        ));
    }
}
