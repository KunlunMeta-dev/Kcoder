//! Assemble request routing and the next fork snapshot after the final tool filter.
//!
//! This synchronous phase contains no awaits or events. The stream driver calls it
//! at the original boundary, retaining ownership of retries and cancellation.
use super::*;

#[allow(clippy::too_many_arguments)]
pub(super) fn prepare_request_context(
    engine: &QueryEngine,
    model: &str,
    tool_defs: &[kcoder_types::ToolDefinition],
    request_tools: &ToolRegistry,
    cache_context_messages: kcoder_types::SharedMessages,
    active_skills: &[String],
    snapshot_provider: &str,
    snapshot_model: &str,
    full_context_compatible: bool,
    cache_lifecycle: &kcoder_state::AppStateLifecycleIdentity,
    reviewed_memory: Option<&str>,
) -> (String, usize, HashSet<String>, usize, u64) {
    let available_tool_names = tool_defs
        .iter()
        .map(|definition| definition.name.clone())
        .collect::<HashSet<_>>();
    let prompt_tool_names = engine.prompt_capability_tool_names(&available_tool_names);
    let model_names = QueryEngine::model_names_for(request_tools, &available_tool_names);
    let prompt_tools = crate::prompt_runtime::PromptTools::new(&prompt_tool_names, model_names);
    let suppress_user_elicitation = engine.permission_mode_suppresses_user_elicitation();
    let work_mode = engine.effective_studio_work_mode();
    let sections = crate::prompt_runtime::build_system_prompt_sections_for_work_mode(
        &engine.cwd,
        model,
        engine.plan_mode_active(),
        engine.is_luna_mode_active(),
        suppress_user_elicitation,
        prompt_tools,
        work_mode,
    );
    // Share the mode and tool instructions across requests with the same effective
    // capabilities. Selected experts use a shared host-only prefix, followed by their identity.
    let (mut system_prompt, session_prompt) =
        sections.into_parts(engine.agent_definition_context().is_none());
    // An aggregator can have a smaller window than the foreground model.
    if full_context_compatible {
        crate::prompt_runtime::append_full_task_guidance(
            engine,
            &prompt_tool_names,
            &mut system_prompt,
        );
    }
    system_prompt.push_str(crate::project_knowledge_prompt::project_knowledge_prompt(
        &prompt_tool_names,
    ));
    if work_mode == kcoder_types::StudioWorkMode::Kworker {
        system_prompt.push_str("\n\n");
        system_prompt.push_str(&crate::studio_presentation::kworker_capability_prompt(
            prompt_tools,
        ));
    }
    let mut deferred = engine.deferred_builtins(request_tools);
    deferred.retain(|name| !engine.channel_tool_is_disabled(name));
    if let Some(prompt) = crate::tool_search_runtime::tool_discovery_prompt(prompt_tools, &deferred)
    {
        system_prompt.push_str("\n\n");
        system_prompt.push_str(&prompt);
    }
    let system_cache_prefix_bytes = system_prompt.len();

    // Session-specific roles and catalogs precede the more volatile runtime facts.
    engine.append_agent_definition_instructions(&mut system_prompt);
    // A skill may require an authorized workflow even when its definition is
    // deferred. Keep availability separate from the provider's direct call set.
    let mut skill_tools = prompt_tool_names.clone();
    if skill_tools.contains("tool_search") && skill_tools.contains("tool_execute") {
        skill_tools.extend(deferred.into_iter().map(str::to_owned));
    }
    system_prompt.push_str(
        &engine.skill_catalog_prompt(crate::prompt_runtime::PromptTools::new(
            &skill_tools,
            model_names,
        )),
    );
    let workflow_draft_session =
        engine.state.session_mode() == kcoder_state::SessionMode::WorkflowDraft;
    if workflow_draft_session && prompt_tool_names.contains("WorkflowDraft") {
        system_prompt.push_str("\n\nThis is a workflow design session. Only WorkflowDraft is available; this session cannot run nodes, so do not claim code or agents were executed. Preserve the requested draft ID. When the user asks to save or publish, call WorkflowDraft save directly in this conversation; a UI Save click is optional. Execution requires a normal conversation with Workflow available.");
    }
    if let Some(role_prompt) = engine.subagent_system_prompt.as_deref() {
        system_prompt.push_str("\n\n## Sub-agent role\n");
        system_prompt.push_str(role_prompt);
    }
    if let Some(provenance) = engine.orchestrate_provenance() {
        system_prompt.push_str("\n\n");
        system_prompt.push_str(&arrangement_system_prompt(
            prompt_tools,
            suppress_user_elicitation,
            provenance,
        ));
    }
    // Per-session tail in a fixed order, from the least to the most volatile.
    system_prompt.push_str("\n\n");
    system_prompt.push_str(&session_prompt);
    if workflow_draft_session && let Some(id) = engine.state.workflow_definition_id() {
        system_prompt.push_str(&format!(
            "\n\nWorkflow draft binding: {}\n",
            serde_json::json!({"id": id})
        ));
        system_prompt.push_str(if prompt_tool_names.contains("WorkflowDraft") {
            "Read and update this existing draft only. The user's conversation message is the design requirement; do not create another draft."
        } else {
            "Draft editing is unavailable in this request. Give advice without claiming a change."
        });
    }
    if let Some(prompt) = engine.channel_turn_prompt() {
        system_prompt.push_str(&prompt);
    }
    if !workflow_draft_session {
        engine.append_team_workspace_instructions(&mut system_prompt, &prompt_tool_names);
    }
    if cache_context_messages
        .iter()
        .any(kcoder_types::Message::has_peer_agent_metadata)
    {
        system_prompt.push_str(kcoder_api::peer_messages::PEER_AGENT_MESSAGE_POLICY);
    }
    if let Some(memory) = reviewed_memory {
        system_prompt.push_str("\n\n");
        system_prompt.push_str(memory);
    }
    if engine.has_native_reviewed_memory_turn_context() {
        // The native memory path skips the legacy memory user message. Keep
        // global preferences in the dynamic system tail, outside the transcript.
        let preferences = engine.evolution_global_preferences();
        if !preferences.is_empty() {
            system_prompt.push_str("\n\n## Self-evolution preferences");
            for preference in preferences {
                system_prompt.push('\n');
                system_prompt.push_str(&preference);
            }
        }
    }

    // Capture the completed parent transcript and active skills for
    // future forks. Runtime configuration is rebuilt from the live
    // parent when each child starts.
    {
        let context_history_anchor = engine.state.context_history_anchor(&cache_context_messages);
        let params = crate::agent::CacheSafeParams {
            fork_context_messages: cache_context_messages,
            active_skills: active_skills.to_vec(),
            snapshot_provider: snapshot_provider.to_owned(),
            snapshot_model: snapshot_model.to_owned(),
            context_history_anchor,
            full_context_compatible,
        };
        let params = Arc::new(params);
        *recover_write_lock(&engine.last_cache_safe_params, "last_cache_safe_params") =
            Some(Arc::clone(&params));
        if let Ok(mut binding) = engine.side_question_cache_binding.try_write() {
            *binding = Some(crate::forking::SideQuestionCacheBinding {
                owner: cache_lifecycle.clone(),
                snapshot: Arc::downgrade(&params),
            });
        }
    }

    let (max_retries, base_delay_ms) = {
        let settings = recover_read_lock(&engine.settings, "settings");
        (
            if engine.native_input_only() {
                0
            } else {
                settings.max_retries
            },
            settings.retry_base_delay_ms,
        )
    };

    (
        system_prompt,
        system_cache_prefix_bytes,
        available_tool_names,
        max_retries,
        base_delay_ms,
    )
}
