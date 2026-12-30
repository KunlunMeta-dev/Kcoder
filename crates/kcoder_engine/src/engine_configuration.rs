//! Engine configuration within the shared engine ownership boundary.

use super::*;

impl QueryEngine {
    pub fn web_search_runtime(&self) -> Arc<kcoder_tools::web_search::WebSearchRuntime> {
        self.web_search_runtime.clone()
    }
    pub fn web_search_context(&self, cancel: CancellationToken) -> kcoder_tools::ToolContext {
        let (max, head, tail, agents) = {
            let settings = recover_read_lock(&self.settings, "settings");
            (
                settings.max_tool_output_bytes,
                settings.tool_output_head_bytes,
                settings.tool_output_tail_bytes,
                settings.max_concurrent_subagents,
            )
        };
        self.base_tool_context(max, head, tail, Some(agents))
            .with_abort_token(cancel)
    }
    /// Host-owned search transport. It does not register tools or change their permissions.
    pub fn with_bundled_search_backend(
        mut self,
        backend: Arc<dyn kcoder_tools::web_search::BundledSearchBackend>,
    ) -> Self {
        self.bundled_search_backend = Some(backend);
        self
    }

    /// Bind reviewed-memory maintenance to this native task's current authority.
    /// Revocation stays in the sink; removing it must not downgrade a live task to legacy storage.
    pub fn with_curated_memory_observer_sink(
        mut self,
        sink: Arc<dyn crate::integrations::knowledge::CuratedMemoryObserverSink>,
    ) -> Self {
        self.curated_memory_observer_sink = Some(sink);
        self
    }
    /// Install an owner executable for ephemeral commands, without changing durable workers.
    pub fn with_owned_command_program(mut self, program: Option<PathBuf>) -> Self {
        self.owned_command_program = program;
        self
    }
    /// A client may shrink user interactions without changing tool permissions.
    pub fn with_client_questions_supported(mut self, supported: bool) -> Self {
        self.client_questions_supported = supported;
        self
    }

    /// Set the negotiated non-blocking question capability independently from
    /// synchronous client prompts. Unsupported and delegated runtimes stay closed.
    pub fn with_async_user_questions_supported(mut self, supported: bool) -> Self {
        self.async_user_questions_supported = supported;
        self
    }

    pub(crate) fn async_user_questions_main_task_supported(&self) -> bool {
        self.async_user_questions_supported
            && self.agent_depth() == 0
            && self.subagent_system_prompt.is_none()
    }

    pub(crate) fn is_subagent(&self) -> bool {
        self.agent_depth() > 0 || self.subagent_system_prompt.is_some()
    }

    pub(crate) fn is_subagent_question_tool(&self, name: &str) -> bool {
        self.is_subagent() && matches!(name, "AskUserQuestion" | "AskUserQuestionAsync")
    }

    /// Tool names whose capabilities the system prompt may describe.
    ///
    /// Delegated workers keep the question tool schemas only to limit tool
    /// prefix drift; executing them returns parent-agent guidance and never
    /// reaches the user. The prompt therefore must not present them as a user
    /// channel. Unattended inputs also keep their schemas for compatibility,
    /// but the turn cannot ask questions or use channel-disabled capabilities.
    pub(crate) fn prompt_capability_tool_names(
        &self,
        available: &HashSet<String>,
    ) -> HashSet<String> {
        available
            .iter()
            .filter(|name| {
                !self.channel_tool_is_disabled(name)
                    && !self.is_subagent_question_tool(name)
                    && !(self.unattended_input
                        && (is_user_elicitation_tool_name(name)
                            || is_async_user_question_tool_name(name)))
            })
            .cloned()
            .collect()
    }

    pub(crate) fn async_user_questions_available(&self) -> bool {
        // Workers expose the same schema but only return non-interactive guidance.
        self.is_subagent()
            || (self.async_user_questions_main_task_supported()
                && self.user_questioner.supports_async_user_questions())
    }
    /// Replace the default cancel token with an externally-controlled one.
    pub fn with_cancel_token(mut self, token: CancellationToken) -> Self {
        self.cancel_token = token;
        self
    }

    /// Explicitly enable user-settings persistence. Unless called, the engine never infers or writes to a default home directory.
    pub fn with_settings_persistence_path(mut self, path: PathBuf) -> Self {
        self.imported_context_notice = Arc::new(std::sync::atomic::AtomicBool::new(false));
        self.state
            .set_usage_history_root(path.parent().map(|parent| parent.join("usage")).as_deref());
        *recover_write_lock(
            &self.settings_persistence_target,
            "settings_persistence_target",
        ) = SettingsPersistenceTarget::UserFile(path);
        self
    }

    /// The host replaces only a candidate turn snapshot; running clones keep their registry/settings.
    pub fn with_host_plugin_runtime(
        mut self,
        mut settings: Settings,
        tools: ToolRegistry,
        plugins: kcoder_plugins::EffectivePluginSnapshot,
    ) -> Result<Self> {
        strip_private_plugin_settings(&mut settings)?;
        let tools = match &self.session_tool_contributions {
            Some(contributions) => contributions.merge(tools, &settings)?,
            None => tools,
        };
        self.settings = Arc::new(RwLock::new(settings));
        self = self.with_turn_tools(tools);
        self.plugin_snapshot = Arc::new(plugins);
        Ok(self)
    }

    /// Return the user-settings file explicitly configured by the host; None means persistence is disabled for this engine.
    pub fn settings_persistence_path(&self) -> Option<PathBuf> {
        match &*recover_read_lock(
            &self.settings_persistence_target,
            "settings_persistence_target",
        ) {
            SettingsPersistenceTarget::Disabled
            | SettingsPersistenceTarget::ReadOnlyUserFile(_) => None,
            SettingsPersistenceTarget::UserFile(path) => Some(path.clone()),
        }
    }

    /// Native identity checks may read the actual parent's configuration source.
    /// This detached target never grants settings or permission persistence.
    pub fn with_native_readonly_settings_source_from(
        mut self,
        parent: &QueryEngine,
    ) -> Result<Self> {
        let path = parent
            .native_settings_source_path()
            .context("NATIVE_SETTINGS_SOURCE_UNAVAILABLE")?;
        anyhow::ensure!(path.is_absolute(), "NATIVE_SETTINGS_SOURCE_UNAVAILABLE");
        self.settings_persistence_target = Arc::new(RwLock::new(
            SettingsPersistenceTarget::ReadOnlyUserFile(path),
        ));
        Ok(self)
    }
    pub fn native_settings_source_path(&self) -> Option<PathBuf> {
        match &*recover_read_lock(
            &self.settings_persistence_target,
            "settings_persistence_target",
        ) {
            SettingsPersistenceTarget::UserFile(path)
            | SettingsPersistenceTarget::ReadOnlyUserFile(path) => Some(path.clone()),
            SettingsPersistenceTarget::Disabled => None,
        }
    }

    /// Write only fields explicitly listed by the caller to the explicit user file.
    ///
    /// The on-disk document is reread while holding the file lock. Project layers,
    /// overlays, and product defaults are never materialized into the user file from
    /// a `Settings` snapshot. In the default Disabled mode this is a no-op success.
    pub async fn persist_settings_fields(&self, settings: Settings, keys: &[&str]) -> Result<()> {
        let _order = self.settings_persistence_order.lock().await;
        self.persist_settings_fields_ordered(settings, keys).await
    }

    pub(super) async fn persist_settings_fields_ordered(
        &self,
        settings: Settings,
        keys: &[&str],
    ) -> Result<()> {
        if keys.is_empty() {
            return Ok(());
        }
        let target = recover_read_lock(
            &self.settings_persistence_target,
            "settings_persistence_target",
        )
        .clone();
        anyhow::ensure!(
            !matches!(target, SettingsPersistenceTarget::ReadOnlyUserFile(_)),
            "SETTINGS_PERSISTENCE_READ_ONLY"
        );
        let SettingsPersistenceTarget::UserFile(path) = target else {
            return Ok(());
        };

        let serialized = serde_json::to_value(settings).context("failed to serialize settings")?;
        let mut seen = HashSet::new();
        let mut patches = Vec::with_capacity(keys.len());
        for key in keys {
            if !seen.insert(*key) {
                continue;
            }
            let root = key.split('.').next().unwrap_or_default();
            if matches!(
                root,
                "api_key"
                    | "anthropic_api_key"
                    | "kunlunmeta_api_key"
                    | "openai_api_key"
                    | "local_api_key"
                    | "gemini_api_key"
                    | "grok_api_key"
                    | "stored_provider_credentials"
                    | "credential_overrides"
                    | "provider_proxy_url"
            ) {
                anyhow::bail!("refusing to persist secret or runtime-only setting field '{key}'");
            }
            patches.push(((*key).to_string(), dotted_value(&serialized, key)?.cloned()));
        }

        tokio::task::spawn_blocking(move || {
            update_settings_file(&path, move |document| {
                for (key, value) in patches {
                    if let Some(value) = value {
                        set_dotted_value(document, &key, value)?;
                    } else {
                        remove_dotted_value(document, &key)?;
                    }
                }
                Ok(())
            })
            .map(|_| ())
        })
        .await
        .context("settings persistence task failed")?
    }

    /// Commit a candidate client runtime created by the factory.
    ///
    /// Before this call, the candidate engine creates neither an empty session sidecar nor a structured-memory session.
    pub fn activate_client_session(&self) {
        // Isolated engines skip the registration in advance, never write-then-delete.
        if !self.memory_writes_isolated() {
            record_structured_memory_session(&self.memory_manager, &self.state, &self.cwd);
        }
        self.state.publish_activated_session_state();
        if self.state.history_path().is_none() {
            let root = kcoder_state::session_dir_path(
                &self.session_storage_root,
                &self.state.artifact_session_id(),
            );
            if let Err(error) = kcoder_config::PrivateDirectory::open_or_create(&root) {
                warn!("failed to prepare activated client diagnostic root: {error}");
            }
        }
    }

    /// Enable/disable Arrangement orchestrator semantics for this engine.
    pub fn with_arrangement_mode(self, enabled: bool) -> Self {
        self.arrangement_mode.store(enabled, Ordering::SeqCst);
        self
    }

    /// Enable or disable the reduced, configuration-driven Luna tool surface.
    pub fn set_luna_mode(&self, enabled: bool) {
        self.luna_mode.store(enabled, Ordering::SeqCst);
        if enabled {
            recover_write_lock(&self.active_skills, "active_skills")
                .retain(|name| !is_spec_workflow_skill_name(name));
        }
    }

    pub fn is_luna_mode_active(&self) -> bool {
        self.luna_mode.load(Ordering::SeqCst)
    }

    /// Restrict this engine's mutating file tools to the provided paths.
    pub fn with_allowed_write_paths(self, paths: Vec<String>) -> Self {
        *recover_write_lock(&self.allowed_write_paths, "allowed_write_paths") = paths;
        self
    }

    /// Restrict scoped shell execution to prefixes explicitly delegated by
    /// the parent orchestrator.
    pub fn with_allowed_shell_prefixes(self, prefixes: Vec<String>) -> Self {
        *recover_write_lock(&self.allowed_shell_prefixes, "allowed_shell_prefixes") = prefixes;
        self
    }

    pub fn with_block_shell_file_mutation(self, enabled: bool) -> Self {
        self.block_shell_file_mutation
            .store(enabled, Ordering::SeqCst);
        self
    }

    pub fn with_block_dependency_mutation(self, enabled: bool) -> Self {
        self.block_dependency_mutation
            .store(enabled, Ordering::SeqCst);
        self
    }

    pub fn with_shell_isolation_root(self, root: Option<PathBuf>) -> Self {
        *recover_write_lock(&self.shell_isolation_root, "shell_isolation_root") = root;
        self
    }

    pub fn with_verifier_test_policy(
        self,
        minimum_scope: Option<GoalProTestScope>,
        require_raw_exit_code: bool,
    ) -> Self {
        *recover_write_lock(
            &self.verifier_minimum_test_scope,
            "verifier_minimum_test_scope",
        ) = minimum_scope;
        self.verifier_require_raw_exit_code
            .store(require_raw_exit_code, Ordering::SeqCst);
        self
    }

    pub fn with_verifier_baseline_root(self, root: Option<PathBuf>) -> Self {
        *recover_write_lock(&self.verifier_baseline_root, "verifier_baseline_root") = root;
        self
    }

    /// Inject the Goal Pro verifier vote channel; used only by verifier sessions and always None for regular sessions.
    pub(crate) fn with_verifier_vote_channel(
        self,
        channel: Option<kcoder_tools::VerifierVoteChannel>,
    ) -> Self {
        *recover_write_lock(&self.verifier_vote_channel, "verifier_vote_channel") = channel;
        self
    }

    pub(crate) fn with_review_vote_channel(
        self,
        channel: Option<kcoder_tools::ReviewVoteChannel>,
    ) -> Self {
        *recover_write_lock(&self.review_vote_channel, "review_vote_channel") = channel;
        self
    }

    pub fn with_verifier_behavior_delta(self, required: bool) -> Self {
        self.verifier_require_behavior_delta
            .store(required, Ordering::SeqCst);
        self
    }

    /// Enable temporary path hints for hosts that implement their lifecycle cleanup.
    pub fn with_tool_path_previews(mut self, enabled: bool) -> Self {
        self.tool_path_previews = enabled;
        self
    }

    pub(crate) fn with_terminal_verdict_turn(self, enabled: bool) -> Self {
        self.terminal_verdict_turn.store(enabled, Ordering::SeqCst);
        self
    }

    pub(crate) fn with_sandbox(mut self, sandbox: Sandbox) -> Self {
        self.sandbox = Arc::new(sandbox);
        self
    }

    pub(crate) fn with_agent_depth(self, depth: u32) -> Self {
        self.agent_depth.store(depth, Ordering::SeqCst);
        self
    }

    pub(crate) fn with_skill_mutation_actor(
        mut self,
        actor: Option<kcoder_skills::SkillMutationActor>,
    ) -> Self {
        self.skill_mutation_actor = Arc::new(actor);
        self
    }

    pub(crate) fn agent_depth(&self) -> u32 {
        self.agent_depth.load(Ordering::SeqCst)
    }

    /// Override the base tool registry used by sub-agents before role filtering.
    pub fn with_subagent_tools(mut self, tools: ToolRegistry) -> Self {
        self.subagent_tools_explicit = true;
        *recover_write_lock(&self.subagent_tools, "subagent_tools") = tools;
        self
    }

    pub(crate) fn with_subagent_system_prompt(mut self, prompt: Option<String>) -> Self {
        self.subagent_system_prompt = Arc::new(prompt.filter(|value| !value.trim().is_empty()));
        self
    }

    pub(crate) fn with_subagent_runtime_control(
        mut self,
        parent_state: AppState,
        agent_id: String,
        transcript_path: PathBuf,
    ) -> Self {
        let expected_background_run = parent_state
            .task(&agent_id)
            .and_then(|task| task.background_run);
        self.subagent_runtime_control = Arc::new(Some(SubagentRuntimeControl {
            response_interrupt: None,
            expected_background_run,
            parent_state,
            agent_id,
            transcript_path,
            checkpoint_writer: Arc::new(FilesystemSubagentCheckpointWriter),
            published_checkpoint: Default::default(),
        }));
        self
    }

    pub(crate) fn subagent_tools(&self) -> ToolRegistry {
        recover_read_lock(&self.subagent_tools, "subagent_tools").clone()
    }

    pub(crate) fn active_subagent_tools_for_mode(&self, arrangement_mode: bool) -> ToolRegistry {
        let registry = if self.subagent_tools_explicit {
            self.subagent_tools()
        } else if arrangement_mode {
            if self.state.session_mode().is_orchestrate() {
                kcoder_tools::orchestrate_subagent_registry()
            } else {
                kcoder_tools::arrangement_subagent_registry()
            }
        } else {
            self.subagent_tools()
        };
        let registry = self.inherit_registered_native_wiki_reader(registry);
        self.restrict_to_native_tool_ceiling(self.filter_task_tool_selection(registry))
    }

    pub(crate) fn active_subagent_tools(&self) -> ToolRegistry {
        self.active_subagent_tools_for_mode(self.is_arrangement_mode_active())
    }

    pub(crate) fn is_arrangement_mode_active(&self) -> bool {
        self.state.session_mode().is_orchestrate()
            || self.arrangement_mode.load(Ordering::SeqCst)
            || self
                .state
                .goal()
                .map(|goal| goal.status.is_active() && goal.mode.is_arrangement())
                .unwrap_or(false)
    }
}

/// Consume only the host-marked appended suffix, preserving the user's exact prefix.
pub(super) fn strip_private_plugin_settings(settings: &mut Settings) -> Result<()> {
    anyhow::ensure!(
        settings.runtime_plugin_mcp_count <= settings.mcp_servers.len(),
        "Invalid host plugin MCP suffix length"
    );
    let public_len = settings.mcp_servers.len() - settings.runtime_plugin_mcp_count;
    settings.mcp_servers.truncate(public_len);
    settings.runtime_plugin_mcp_count = 0;
    Ok(())
}

#[cfg(test)]
mod private_plugin_settings_tests {
    use super::*;
    #[test]
    fn host_suffix_is_private_and_same_named_user_prefix_is_preserved() {
        let server: kcoder_config::McpServerConfig = serde_json::from_value(serde_json::json!({
            "name":"same", "transport":"stdio", "command":"node", "env":{"FOO":"private-test-value"},
            "headers":{"X-Custom":"private-test-value"}
        })).unwrap();
        let mut settings = Settings {
            mcp_servers: vec![server.clone(), server.clone()],
            runtime_plugin_mcp_count: 1,
            ..Default::default()
        };
        strip_private_plugin_settings(&mut settings).unwrap();
        assert_eq!(settings.mcp_servers.len(), 1);
        assert_eq!(
            serde_json::to_value(&settings.mcp_servers[0]).unwrap(),
            serde_json::to_value(&server).unwrap()
        );
        strip_private_plugin_settings(&mut settings).unwrap();
        assert_eq!(settings.mcp_servers.len(), 1);
        assert!(
            serde_json::to_value(&settings)
                .unwrap()
                .get("runtime_plugin_mcp_count")
                .is_none()
        );
        let mut invalid = Settings {
            runtime_plugin_mcp_count: 1,
            ..Default::default()
        };
        assert!(strip_private_plugin_settings(&mut invalid).is_err());
        let externally_supplied: Settings =
            serde_json::from_value(serde_json::json!({"runtime_plugin_mcp_count": 1})).unwrap();
        assert_eq!(externally_supplied.runtime_plugin_mcp_count, 0);
    }
}

#[cfg(test)]
mod client_question_tests {
    use super::*;
    use kcoder_tools::{
        AskUserQuestionTool, FileReadTool, UserQuestionRequest, UserQuestionResponse,
        UserQuestioner,
    };
    use std::sync::atomic::AtomicUsize;
    struct InteractiveHost(Arc<AtomicUsize>);

    #[tokio::test]
    async fn entering_read_only_planning_does_not_require_a_question_host() {
        for mode in [
            kcoder_config::PermissionMode::Ask,
            kcoder_config::PermissionMode::Yolo,
        ] {
            let root = tempfile::tempdir().unwrap();
            let mut settings = Settings {
                permission_mode: mode,
                ..Default::default()
            };
            settings.tools.disabled.clear();
            let engine = crate::test_support::engine_builder::TestEngineBuilder::new(root.path())
                .settings(settings)
                .tool_registry(
                    ToolRegistry::new()
                        .register(kcoder_tools::EnterPlanModeTool)
                        .register(kcoder_tools::ExitPlanModeTool)
                        .register(AskUserQuestionTool),
                )
                .build_with_profile_directory()
                .with_client_questions_supported(false);
            let names = engine
                .effective_tool_catalog()
                .await
                .into_iter()
                .map(|tool| tool.name)
                .collect::<Vec<_>>();
            assert!(names.iter().any(|name| name == "EnterPlanMode"));
            assert!(
                !names
                    .iter()
                    .any(|name| name == "ExitPlanMode" || name == "AskUserQuestion")
            );
            let (output, ..) = engine
                .execute_tool(
                    "enter",
                    "EnterPlanMode",
                    serde_json::json!({}),
                    &kcoder_permissions::AutoAllowPrompt,
                )
                .await
                .unwrap();
            assert!(!output.is_error);
            assert!(engine.state.plan_mode().is_some());
            let (output, ..) = engine
                .execute_tool(
                    "exit",
                    "ExitPlanMode",
                    serde_json::json!({}),
                    &kcoder_permissions::AutoAllowPrompt,
                )
                .await
                .unwrap();
            assert!(output.is_error);
            assert!(engine.state.plan_mode().is_some());
        }
    }

    #[async_trait::async_trait]
    impl UserQuestioner for InteractiveHost {
        async fn ask(
            &self,
            request: UserQuestionRequest,
        ) -> std::result::Result<UserQuestionResponse, String> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Ok(UserQuestionResponse {
                questions: request.questions,
                answers: request.answers,
                annotations: None,
            })
        }
    }
    #[tokio::test]
    async fn unsupported_client_questions_are_hidden_and_forced_calls_do_not_reach_an_injected_host()
     {
        let root = tempfile::tempdir().unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let mut engine = crate::test_support::engine_builder::TestEngineBuilder::new(root.path())
            .settings(Settings {
                permission_mode: kcoder_config::PermissionMode::Ask,
                ..Default::default()
            })
            .tool_registry(
                ToolRegistry::new()
                    .register(AskUserQuestionTool)
                    .register(FileReadTool),
            )
            .build_with_profile_directory();
        assert!(
            engine
                .active_tool_registry()
                .get("AskUserQuestion")
                .is_some()
        );
        engine = engine.with_client_questions_supported(false);
        engine.set_user_questioner(Arc::new(InteractiveHost(calls.clone())));
        assert!(
            engine
                .active_tool_registry()
                .get("AskUserQuestion")
                .is_none()
        );
        assert!(engine.active_tool_registry().get("read").is_some());
        assert!(engine.tools.get("AskUserQuestion").is_some());
        assert_eq!(engine.tools.revision(), engine.tool_schema_revision);
        engine
            .permissions
            .write()
            .unwrap()
            .allow_for_session("AskUserQuestion");
        let (output, ..) = engine
            .execute_tool(
                "forced",
                "AskUserQuestion",
                serde_json::json!({"questions":[]}),
                &kcoder_permissions::AutoAllowPrompt,
            )
            .await
            .unwrap();
        assert!(output.is_error);
        assert!(
            engine
                .effective_user_questioner()
                .ask(UserQuestionRequest {
                    questions: vec![],
                    answers: Default::default(),
                    annotations: None
                })
                .await
                .is_err()
        );
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }
}

#[cfg(test)]
#[path = "native_settings_source_tests.rs"]
mod native_settings_source_tests;
