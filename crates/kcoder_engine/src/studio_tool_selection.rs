//! Ordinary task selections apply only when no independent expert selection is installed.
use super::*;
use kcoder_types::StudioWorkMode;
impl QueryEngine {
    pub(super) fn studio_selected_tools(&self) -> Option<Vec<String>> {
        if self.agent_uses_own_tool_selection
            || self.is_arrangement_mode_active()
            || self.studio_work_mode.is_none()
            || self.state.session_mode() != kcoder_state::SessionMode::Default
            || self.subagent_system_prompt.is_some()
        {
            return None;
        }
        match self.effective_studio_work_mode() {
            StudioWorkMode::Kcoder => self.studio_tool_selection.kcoder.clone(),
            StudioWorkMode::Kworker => self.studio_tool_selection.kworker.clone(),
        }
    }
    pub(super) fn filter_task_tool_selection(&self, registry: ToolRegistry) -> ToolRegistry {
        let registry = match self.studio_selected_tools() {
            Some(mut allowed) => {
                let knowledge = kcoder_config::LOCAL_KNOWLEDGE_SEARCH_TOOL_NAME;
                // Ordinary Studio snapshots can predate this tool. The active
                // turn's knowledge selection is its separate opt-in.
                if !allowed.is_empty() && registry.get(knowledge).is_some() {
                    allowed.push(knowledge.into());
                }
                registry.filtered_to_names(&allowed)
            }
            None => registry,
        };
        let settings = recover_read_lock(&self.settings, "settings");
        registry.filtered_out_by_patterns(&settings.tools.disabled)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::engine_builder::TestEngineBuilder;
    use kcoder_tools::{Tool, ToolContext, ToolError, ToolOutput, ToolSource};
    use kcoder_types::{ClientPresentationV1, StudioToolSelections};

    struct Probe(&'static str, bool);
    #[async_trait::async_trait]
    impl Tool for Probe {
        fn name(&self) -> String {
            self.0.into()
        }
        fn description(&self) -> String {
            "Deterministic selection boundary probe".into()
        }
        fn input_schema(&self) -> Value {
            serde_json::json!({"type":"object"})
        }
        fn source(&self) -> ToolSource {
            if self.1 {
                ToolSource::Mcp {
                    server: "fixture".into(),
                    tool: self.0.into(),
                }
            } else {
                ToolSource::Builtin
            }
        }
        async fn call(
            &self,
            _: Value,
            _: &ToolContext,
        ) -> std::result::Result<ToolOutput, ToolError> {
            Ok(ToolOutput::text("ok"))
        }
    }
    fn registry() -> ToolRegistry {
        ToolRegistry::new()
            .register(Probe("read", false))
            .register(Probe("write", false))
            .register(Probe("mcp_fixture_hidden", true))
    }
    fn selections() -> StudioToolSelections {
        StudioToolSelections {
            kcoder: Some(vec!["write".into()]),
            kworker: Some(vec![
                "read".into(),
                "tool_search".into(),
                "tool_execute".into(),
            ]),
            ..Default::default()
        }
    }
    fn presentation(mode: StudioWorkMode) -> Option<ClientPresentationV1> {
        Some(ClientPresentationV1 {
            version: 1,
            studio_work_mode: Some(mode),
            inline_widgets: false,
            isolated_widgets: false,
        })
    }
    fn engine(root: &std::path::Path) -> QueryEngine {
        let mut settings = Settings::default();
        settings.tools.studio = selections();
        TestEngineBuilder::new(root)
            .settings(settings)
            .tool_registry(registry())
            .build_with_profile_directory()
    }
    #[tokio::test]
    async fn studio_execution_mode_and_selection_do_not_depend_on_the_renderer() {
        let root = tempfile::tempdir().unwrap();
        for mode in [StudioWorkMode::Kcoder, StudioWorkMode::Kworker] {
            let task = engine(root.path()).with_studio_work_mode(Some(mode));
            let expected = task.active_tool_registry().names();
            for inline_widgets in [false, true] {
                let current = task
                    .clone()
                    .with_client_presentation(Some(ClientPresentationV1 {
                        version: 1,
                        studio_work_mode: Some(mode),
                        inline_widgets,
                        isolated_widgets: false,
                    }));
                assert_eq!(current.effective_studio_work_mode(), mode);
                assert_eq!(current.active_tool_registry().names(), expected);
                assert_eq!(current.effective_tool_catalog().await.len(), expected.len());
            }
            assert_eq!(task.effective_studio_work_mode(), mode);
            assert_eq!(task.active_tool_registry().names(), expected);
            // The CLI attaches built-ins and defers the extension behind the route.
            let cli = task.with_studio_work_mode(None);
            let mut names = cli.active_tool_registry().names();
            names.sort();
            assert_eq!(names, ["read", "tool_execute", "tool_search", "write"]);
        }
    }

    #[tokio::test]
    async fn studio_tool_selection_modes_shrink_model_catalog_without_affecting_cli() {
        let root = tempfile::tempdir().unwrap();
        let cli = engine(root.path());
        for name in ["read", "write", "tool_search", "tool_execute"] {
            assert!(cli.active_tool_registry().get(name).is_some());
        }
        assert!(
            cli.active_tool_registry()
                .get("mcp_fixture_hidden")
                .is_none()
        );
        assert!(cli.searchable_tools().get("mcp_fixture_hidden").is_some());
        let coding = cli
            .clone()
            .with_studio_work_mode(Some(StudioWorkMode::Kcoder))
            .with_client_presentation(presentation(StudioWorkMode::Kcoder));
        let worker = cli
            .clone()
            .with_studio_work_mode(Some(StudioWorkMode::Kworker))
            .with_client_presentation(presentation(StudioWorkMode::Kworker));
        assert_eq!(coding.active_tool_registry().names(), vec!["write"]);
        assert!(worker.active_tool_registry().get("read").is_some());
        assert!(worker.active_tool_registry().get("write").is_none());
        assert!(
            worker
                .active_tool_registry()
                .get("mcp_fixture_hidden")
                .is_none()
        );
        assert_eq!(
            coding
                .effective_tool_catalog()
                .await
                .into_iter()
                .map(|tool| tool.name)
                .collect::<Vec<_>>(),
            vec!["write"]
        );
        assert!(cli.active_tool_registry().get("read").is_some());
    }
    #[tokio::test]
    async fn studio_tool_selection_loading_is_independent_per_mode_and_frozen_at_creation() {
        let root = tempfile::tempdir().unwrap();
        let allowed = ["Config", "TaskList", "read", "tool_search", "tool_execute"]
            .map(String::from)
            .to_vec();
        let mut settings = Settings::default();
        settings.tools.studio = StudioToolSelections {
            kcoder: Some(allowed.clone()),
            kworker: Some(allowed),
            kcoder_defer_builtins: true,
            kworker_defer_builtins: false,
        };
        let base = TestEngineBuilder::new(root.path())
            .settings(settings)
            .tool_registry(kcoder_tools::default_registry().register(kcoder_tools::ConfigTool))
            .build_with_profile_directory();
        base.settings.write().unwrap().tools.studio = Default::default();
        for mode in [StudioWorkMode::Kcoder, StudioWorkMode::Kworker] {
            let engine = base.clone().with_studio_work_mode(Some(mode));
            let catalog = engine.effective_tool_catalog().await;
            let direct = |name: &str| catalog.iter().any(|tool| tool.name == name);
            assert!(direct("read"));
            assert!(!direct("WorkflowDraft"));
            assert!(engine.searchable_tools().get("WorkflowDraft").is_none());
            for name in ["Config", "TaskList"] {
                assert_eq!(direct(name), mode == StudioWorkMode::Kworker);
                assert_eq!(
                    engine.searchable_tools().get(name).is_some(),
                    mode == StudioWorkMode::Kcoder
                );
            }
        }
        let mut partial = base.with_studio_work_mode(Some(StudioWorkMode::Kcoder));
        partial.studio_tool_selection.kcoder = Some(vec!["TaskList".into(), "tool_search".into()]);
        let catalog = partial.effective_tool_catalog().await;
        assert!(catalog.iter().any(|tool| tool.name == "TaskList"));
        assert!(!catalog.iter().any(|tool| tool.name == "tool_execute"));
        assert!(partial.searchable_tools().names().is_empty());
    }

    #[test]
    fn studio_tool_selection_empty_is_deny_all_but_specialized_sessions_keep_their_policy() {
        let root = tempfile::tempdir().unwrap();
        let mut coding = engine(root.path())
            .with_studio_work_mode(Some(StudioWorkMode::Kcoder))
            .with_client_presentation(presentation(StudioWorkMode::Kcoder));
        coding.studio_tool_selection.kcoder = Some(vec![]);
        assert!(coding.active_tool_registry().names().is_empty());
        let child = coding
            .clone()
            .with_subagent_system_prompt(Some("Isolated child".into()));
        assert!(child.studio_selected_tools().is_none());
        assert!(child.active_tool_registry().get("read").is_some());
        let specialized = coding.clone().with_arrangement_mode(true);
        assert!(specialized.studio_selected_tools().is_none());
        assert!(!specialized.active_tool_registry().names().is_empty());
        coding
            .state
            .enter_orchestrate_before_first_message()
            .unwrap();
        assert!(coding.studio_selected_tools().is_none());
    }
    #[tokio::test]
    async fn studio_tool_selection_global_denials_and_deferred_discovery_cannot_restore_omitted_tools()
     {
        let root = tempfile::tempdir().unwrap();
        let mut coding = engine(root.path())
            .with_studio_work_mode(Some(StudioWorkMode::Kcoder))
            .with_client_presentation(presentation(StudioWorkMode::Kcoder));
        coding.settings.write().unwrap().tools.disabled = vec!["write".into()];
        assert!(coding.active_tool_registry().get("write").is_none());
        assert!(coding.effective_tool_catalog().await.is_empty());
        coding.studio_tool_selection.kcoder = Some(vec!["absent".into()]);
        assert!(coding.active_tool_registry().names().is_empty());
        let worker = engine(root.path())
            .with_studio_work_mode(Some(StudioWorkMode::Kworker))
            .with_client_presentation(presentation(StudioWorkMode::Kworker));
        assert!(worker.active_tool_registry().get("tool_search").is_some());
        assert!(
            worker
                .deferred_tools_snapshot()
                .tools
                .get("mcp_fixture_hidden")
                .is_none()
        );
        assert!(
            worker
                .searchable_tools()
                .get("mcp_fixture_hidden")
                .is_none()
        );
        let no_discovery = worker.with_turn_tools(registry());
        let mut no_discovery = no_discovery;
        no_discovery.studio_tool_selection.kworker = Some(vec!["read".into()]);
        assert!(
            no_discovery
                .active_tool_registry()
                .get("tool_search")
                .is_none()
        );
        assert!(
            no_discovery
                .deferred_tools_snapshot()
                .tools
                .names()
                .is_empty()
        );
    }
    #[test]
    fn studio_tool_selection_constructor_snapshot_survives_host_settings_refresh() {
        let root = tempfile::tempdir().unwrap();
        let old = engine(root.path())
            .with_studio_work_mode(Some(StudioWorkMode::Kcoder))
            .with_client_presentation(presentation(StudioWorkMode::Kcoder));
        let mut refreshed = Settings::default();
        refreshed.tools.studio.kcoder = Some(vec!["read".into()]);
        let old = old
            .with_host_plugin_runtime(
                refreshed.clone(),
                registry(),
                kcoder_plugins::EffectivePluginSnapshot::default(),
            )
            .unwrap();
        assert_eq!(old.active_tool_registry().names(), vec!["write"]);
        let new = TestEngineBuilder::new(root.path())
            .settings(refreshed)
            .tool_registry(registry())
            .build_with_profile_directory()
            .with_studio_work_mode(Some(StudioWorkMode::Kcoder))
            .with_client_presentation(presentation(StudioWorkMode::Kcoder));
        assert_eq!(new.active_tool_registry().names(), vec!["read"]);
    }
}
