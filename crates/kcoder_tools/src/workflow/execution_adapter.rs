//! Translate model arguments and workflow agent calls at the host execution boundary.

use super::*;

/// The saved definition supplies the argument schema unavailable in the generic tool schema.
/// Preserve already-valid values, including intentionally JSON-looking string inputs.
pub(super) fn prepare_model_arguments(
    definition: &kcoder_types::workflow::WorkflowDefinition,
    args: &mut Value,
    options: &crate::CoercionOptions,
) -> anyhow::Result<Value> {
    match kcoder_workflow::graph::prepare_arguments(definition, args) {
        Ok(value) => Ok(value),
        Err(original) => {
            let Some(schema) = &definition.input_schema else {
                return Err(original);
            };
            let mut candidate = args.clone();
            crate::coerce_input_with_options(&mut candidate, schema, options);
            if candidate == *args {
                return Err(original);
            }
            *args = candidate;
            kcoder_workflow::graph::prepare_arguments(definition, args)
        }
    }
}

/// JSON-text inputs are already explicit: validate rather than silently repairing
/// their types. Native model arguments retain schema-guided compatibility coercion.
pub(super) fn prepare_supplied_arguments(
    definition: &kcoder_types::workflow::WorkflowDefinition,
    args: &mut Value,
    options: &crate::CoercionOptions,
    lossless: bool,
) -> anyhow::Result<Value> {
    if lossless {
        kcoder_workflow::graph::prepare_arguments(definition, args)
    } else {
        prepare_model_arguments(definition, args, options)
    }
}

#[async_trait]
impl AgentExecutor for ToolAgentExecutor {
    async fn load_node_checkpoint(
        &self,
        node_id: &str,
        fingerprint: &str,
    ) -> Result<Option<Value>, String> {
        if let Some(artifacts) = &self.collaboration_artifacts {
            artifacts
                .ensure_initialized(self.runner.as_ref())
                .await
                .map_err(|error| format!("{error:#}"))?;
        }
        if let Some(root) = &self.tool_run_dir {
            let output = super::checkpoints::load(root, node_id, fingerprint)
                .map_err(|e| format!("{e:#}"))?;
            if output.is_some() {
                return Ok(output);
            }
        }
        if let Some(root) = &self.checkpoint_run_dir {
            let output = super::checkpoints::load(root, node_id, fingerprint)
                .map_err(|e| format!("{e:#}"))?;
            if output.is_some() {
                return Ok(output);
            }
        }
        if self.required_completed_checkpoints.contains(node_id) {
            return Err("WORKFLOW_NATIVE_COMPLETED_CHECKPOINT_UNVERIFIED: the original completed node cannot be resumed without a matching checkpoint".into());
        }
        if self.require_checkpoint_match {
            return Err("workflow_recovery_settings_required: this historical run did not record its execution limits and no exact checkpoint proves reuse; supply the original timeout_seconds and max_agent_turns before continuing. No unmatched node was executed.".into());
        }
        Ok(None)
    }
    async fn recheck_node_checkpoint(
        &self,
        node: &kcoder_types::workflow::WorkflowNode,
        _fingerprint: &str,
        output: Value,
    ) -> Result<Value, String> {
        if let Some(artifacts) = &self.collaboration_artifacts {
            return artifacts
                .recheck(self.runner.as_ref(), node, output)
                .await
                .map_err(|error| format!("{error:#}"));
        }
        Ok(output)
    }
    async fn save_node_checkpoint(
        &self,
        node_id: &str,
        fingerprint: &str,
        output: &Value,
    ) -> Result<(), String> {
        let root = self
            .tool_run_dir
            .as_ref()
            .ok_or("workflow_checkpoint: run directory unavailable")?;
        let _io = self
            .verification_store
            .as_ref()
            .map(|store| store.io.lock().unwrap());
        super::checkpoints::save(root, node_id, fingerprint, output).map_err(|e| format!("{e:#}"))
    }
    fn tool_is_read_only(&self, name: &str) -> bool {
        self.runner.workflow_tool_is_read_only(name)
    }
    async fn await_request(
        &self,
        id: &str,
        node_id: &str,
        request: kcoder_types::workflow::WorkflowAwaitRequest,
    ) -> Result<Value, String> {
        if self
            .original_wait_requests
            .get(node_id)
            .is_some_and(|original| original != id)
        {
            return Err("WORKFLOW_NATIVE_RECOVERY_INTERACTION_CHANGED: the original interaction cannot be replaced".into());
        }
        let root = self
            .wait_root
            .as_ref()
            .ok_or("workflow_wait: durable request storage unavailable")?;
        crate::workflow_interactions::wait(
            root,
            &self.run_id,
            id,
            node_id,
            request,
            self.cancellation.clone(),
        )
        .await
        .map_err(|error| format!("{error:#}"))
    }

    async fn resolve_workflow(
        &self,
        id: &str,
        version: u64,
    ) -> Result<kcoder_types::workflow::WorkflowDefinition, String> {
        let root = self
            .library_root
            .as_ref()
            .ok_or("workflow_subworkflow: account library unavailable")?;
        kcoder_workflow::store::WorkflowStore::new(root)
            .read_saved(id, Some(version))
            .map_err(|error| error.to_string())
    }

    async fn execute_tool(
        &self,
        operation_id: &str,
        name: &str,
        arguments: Value,
    ) -> Result<Value, String> {
        self.execute_direct_tool(operation_id, name, arguments)
            .await
            .map_err(|error| format!("{error:#}"))
    }

    async fn execute(&self, agent_id: &str, request: AgentRequest) -> Result<String, String> {
        self.execute_named(agent_id, "", request).await
    }

    async fn execute_named(
        &self,
        agent_id: &str,
        display_name: &str,
        request: AgentRequest,
    ) -> Result<String, String> {
        if !valid_agent_artifact_id(agent_id) {
            return Err("workflow_invalid: unsafe agent identity".into());
        }
        if let Some(run_dir) = &self.resume_run_dir {
            let agent_dir = run_dir
                .join("agents")
                .join(kcoder_state::artifact_id_path_component(agent_id));
            let cached = agent_dir.join("output.md");
            if cached_agent_request_matches(&agent_dir, &request) {
                return secure_read_file(&cached, 16 * 1024 * 1024)
                    .and_then(|bytes| {
                        String::from_utf8(bytes).map_err(|error| {
                            std::io::Error::new(std::io::ErrorKind::InvalidData, error)
                        })
                    })
                    .map_err(|error| {
                        format!(
                            "failed to read cached workflow agent output `{}`: {error}",
                            cached.display()
                        )
                    });
            }
            if self.require_legacy_agent_request
                && !legacy_agent_request_proven(run_dir, agent_id, &request)
            {
                return Err("workflow_recovery_settings_required: this historical run did not record its execution limits and no saved Agent receipt proves this request; supply the original timeout_seconds and max_agent_turns before continuing. This Agent was not executed.".into());
            }
        }
        let recovery_request = self
            .checkpoint_run_dir
            .as_ref()
            .filter(|path| self.tool_run_dir.as_ref() == Some(*path))
            .map(|_| request.clone());
        let kind = crate::AgentKind::from_alias(&request.agent_type)
            .ok_or_else(|| format!("unknown workflow agent_type `{}`", request.agent_type))?;
        if self.arrangement_mode
            && matches!(kind, crate::AgentKind::Implementer)
            && request.allowed_write_paths.is_empty()
        {
            return Err(
                "Arrangement workflow implementer agents require allowed_write_paths".to_string(),
            );
        }
        if self.arrangement_mode
            && !kind.allows_write_scope()
            && !request.allowed_write_paths.is_empty()
        {
            return Err(
                "only Arrangement general, implementer, and verifier workflow agents may receive allowed_write_paths"
                    .to_string(),
            );
        }

        let contract = crate::agent::AgentTaskContract {
            allowed_write_paths: request.allowed_write_paths.clone(),
            allowed_shell_prefixes: Vec::new(),
            acceptance_criteria: request.acceptance_criteria,
            expected_artifacts: request.expected_artifacts,
            context_paths: request.context_paths,
            out_of_scope: request.out_of_scope,
            verification: request.verification,
        };
        let prompt = kind.build_prompt_with_contract(&request.prompt, Some(&contract));
        let artifact_requirements =
            super::collaboration::artifact_requirements(&request.artifact_requirements)?;
        if !artifact_requirements.is_empty() && self.native_parent_state.is_none() {
            return Err("workflow_artifact: actual native parent state is unavailable".into());
        }
        let mut options = AgentRunOptions::with_allowed_write_paths(request.allowed_write_paths)
            .with_artifact_requirements(artifact_requirements.clone())
            .with_block_shell_file_mutation(crate::agent::agent_kind_blocks_shell_file_mutation(
                kind,
                self.arrangement_mode,
            ))
            .with_arrangement_mode(self.arrangement_mode)
            .with_abort_token(self.cancellation.clone());
        options.display_name = display_name
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .map(str::to_owned);
        // A workflow node without a write declaration does not gain editing
        // privileges from an expanded default role.
        options.require_explicit_file_write_scope = true;
        if self.isolate_context {
            // Declarative nodes already carry their complete input/dependency context.
            // Do not inherit the parent's instruction to launch the entire workflow.
            options.context_mode = crate::SubagentContextMode::None;
            options.context_turns = 0;
        }
        if request.output_repair_only {
            options.tool_allowlist = Some(Vec::new());
        }
        if let Some(store) = &self.verification_store {
            options.configuration_observer =
                super::verification::WorkflowAgentConfigurationObserver::for_agent(
                    store.clone(),
                    agent_id,
                )?;
        }
        if let Some(selection) = request.model_selection {
            options.runtime_selection = super::collaboration::model_runtime(&selection);
            options.configuration_observer =
                Some(super::collaboration::RoleModelObserver::for_role(
                    *selection,
                    self.pinned_model.clone(),
                    kind,
                    options.configuration_observer.take(),
                )?);
        }
        if let Some(recovery_request) = recovery_request {
            options.workflow_recovery = super::agent_recovery::capture(
                self,
                agent_id,
                &recovery_request,
                &prompt,
                kind,
                &options,
            )?;
        }
        let result = self
            .runner
            .run_agent_session_with_options(
                agent_id.to_string(),
                prompt,
                request.max_turns,
                kind,
                options,
            )
            .await
            .map_err(|error| error.to_string())?;
        if let Some(state) = &self.native_parent_state {
            super::collaboration::require_artifact_report(state, agent_id, &artifact_requirements)?;
            if !artifact_requirements.is_empty()
                && let Some(artifacts) = &self.collaboration_artifacts
            {
                let report = state
                    .task(agent_id)
                    .and_then(|task| task.artifact_validation_report)
                    .ok_or("workflow_artifact: original report unavailable")?;
                artifacts
                    .record(agent_id, &artifact_requirements, &report)
                    .map_err(|error| format!("{error:#}"))?;
            }
        }
        Ok(result)
    }
}

pub(super) fn preview(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let value = chars.by_ref().take(max_chars).collect::<String>();
    if chars.next().is_some() {
        format!("{value}...")
    } else {
        value
    }
}

pub(super) fn valid_agent_artifact_id(agent_id: &str) -> bool {
    !agent_id.is_empty()
        && agent_id.len() <= 160
        && agent_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

#[cfg(test)]
mod argument_contract_tests {
    use super::*;
    #[test]
    fn workflow_contract_lossless_json_never_coerces_types_or_guesses_wrappers() {
        let temp = tempfile::tempdir().unwrap();
        let store = kcoder_workflow::store::WorkflowStore::new(temp.path().join("library"));
        let mut definition = store.create("Typed inputs", "").unwrap();
        definition.input_schema = Some(
            json!({"type":"object","required":["items"],"properties":{"items":{"type":"array","items":{"type":"string"}}}}),
        );
        let bad = json!({"items":{"item":["1","2","3"]}});
        let mut args = bad.clone();
        assert!(
            prepare_supplied_arguments(
                &definition,
                &mut args,
                &crate::CoercionOptions::default(),
                true
            )
            .is_err()
        );
        assert_eq!(args, bad);
        let good = json!({"items":["1","2","3"]});
        assert_eq!(
            prepare_supplied_arguments(
                &definition,
                &mut good.clone(),
                &crate::CoercionOptions::default(),
                true
            )
            .unwrap(),
            good
        );
        definition.input_schema = None;
        assert_eq!(
            prepare_supplied_arguments(
                &definition,
                &mut bad.clone(),
                &crate::CoercionOptions::default(),
                true
            )
            .unwrap(),
            bad
        );
    }
}
