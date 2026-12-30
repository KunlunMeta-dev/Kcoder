//! Private, successful node checkpoints and explicit source-run admission.
use super::*;
use anyhow::Result;
pub(super) use kcoder_workflow_observations::checkpoints::{ensure_effects_known, load, save};
use sha2::{Digest, Sha256};

pub(super) fn independent_native_graph(
    definition: &kcoder_types::workflow::WorkflowDefinition,
) -> bool {
    use kcoder_types::workflow::WorkflowNodeKind::*;
    definition.nodes.iter().all(|node| {
        !node
            .config
            .failure_policy
            .as_ref()
            .is_some_and(|policy| policy.continue_on_error)
            && matches!(
                node.kind,
                Code | Wait
                    | Human
                    | Event
                    | Transform
                    | Input
                    | Template
                    | Condition
                    | Switch
                    | Merge
                    | Output
            )
    })
}

pub(super) struct NativeResumeEvidence {
    pub configuration: Value,
    pub completed: BTreeSet<String>,
    pub requests: BTreeMap<String, String>,
}

pub(super) fn native_resume(
    store: &WorkflowRunStore,
    definition: &kcoder_types::workflow::WorkflowDefinition,
    ctx: &ToolContext,
    changed_input: bool,
    input: &WorkflowInput,
    concurrency: usize,
) -> Result<NativeResumeEvidence, ToolError> {
    let state = store.state.lock().unwrap().clone();
    if !independent_native_graph(definition) {
        return Err(ToolError::Execution(
            "WORKFLOW_NATIVE_RECOVERY_EFFECTS_UNVERIFIED: this original run can execute agents, tools or nested workflows; use the original runtime to verify its effects before attempting recovery".into(),
        ));
    }
    let frozen = state.native_checkpoint_context.clone().ok_or_else(|| ToolError::Execution(
        "WORKFLOW_NATIVE_RECOVERY_CONFIGURATION_UNAVAILABLE: this original run does not record its checkpoint configuration; completed work cannot safely be replayed".into(),
    ))?;
    if !state.native_launch_accepted {
        return Err(ToolError::Execution("WORKFLOW_NATIVE_RECOVERY_ACCEPTANCE_UNAVAILABLE: the original Native dispatch was not durably confirmed".into()));
    }
    if !matches!(
        super::native_cancellation_pending(&store.run_dir),
        Ok(false)
    ) {
        return Err(ToolError::Execution("WORKFLOW_NATIVE_RECOVERY_CANCEL_RECONCILIATION_REQUIRED: inspect the original cancellation receipt before continuing".into()));
    }
    // An explicit re-verification of a successfully completed pure graph reuses
    // its original checkpoints. It must not turn a cancelled run into a retry.
    let completed_attempt = state.status == "completed";
    if state.status != "running" && !completed_attempt {
        return Err(ToolError::Execution("WORKFLOW_NATIVE_RECOVERY_ALREADY_STOPPED: inspect the original terminal outcome before continuing".into()));
    }
    let output_matches = match secure_read_file(&state.output_path, MAX_SCRIPT_BYTES) {
        Err(error) => !completed_attempt && error.kind() == std::io::ErrorKind::NotFound,
        Ok(bytes) => {
            completed_attempt
                && serde_json::from_slice::<Value>(&bytes).is_ok_and(|output| {
                    output["run_id"] == state.run_id
                        && output["status"] == "completed"
                        && output.get("result").is_some()
                })
        }
    };
    if !output_matches {
        return Err(ToolError::Execution("WORKFLOW_NATIVE_RECOVERY_TERMINAL_UNCONFIRMED: inspect the original output before continuing".into()));
    }
    if changed_input
        || input.max_concurrency.is_some()
        || input.timeout_seconds.is_some()
        || input.max_agent_turns.is_some()
        || concurrency != state.max_concurrency
        || frozen.get("workspace") != Some(&json!(ctx.state.cwd()))
    {
        return Err(ToolError::InvalidInput(
            "WORKFLOW_NATIVE_RECOVERY_CONFIGURATION_CHANGED: use the original workspace, inputs and execution limits".into(),
        ));
    }
    let observations = ctx
        .settings_persistence_path
        .as_deref()
        .and_then(Path::parent)
        .ok_or_else(|| ToolError::Execution("WORKFLOW_NATIVE_RECOVERY_SOURCE_UNAVAILABLE".into()))?
        .join("workflow-runs");
    let original =
        crate::workflow_runs::read(observations.clone(), &state.run_id).map_err(|error| {
            ToolError::Execution(format!(
                "WORKFLOW_NATIVE_RECOVERY_SOURCE_UNAVAILABLE: {error:#}"
            ))
        })?;
    if original.thread_id != ctx.state.session_id()
        || Path::new(&original.workspace) != ctx.state.cwd()
        || original.definition_id.as_deref() != Some(definition.id.as_str())
        || original.version != definition.saved_version
        || original.status
            != if completed_attempt {
                "completed"
            } else {
                "interrupted"
            }
        || (completed_attempt
            && (original.resume_count as usize != state.resume_count
                || state.native_resume_preparing.is_some()
                || definition.nodes.iter().any(|node| {
                    !original.node_states.iter().any(|entry| {
                        entry.node_id == node.id
                            && matches!(entry.status.as_str(), "completed" | "skipped")
                    })
                })))
        || crate::workflow_runs::known_lifecycle(&original).is_err()
    {
        return Err(ToolError::Execution("WORKFLOW_NATIVE_RECOVERY_SOURCE_UNAVAILABLE: the original interrupted run and its actual owner could not be confirmed".into()));
    }
    let observed_attempt = original.resume_count as usize;
    if !recoverable_native_attempt(&state, &original) || original.resume_count == u32::MAX {
        return Err(ToolError::Execution("WORKFLOW_NATIVE_RECOVERY_ATTEMPT_UNVERIFIED: the original execution and observation disagree about the last dispatched attempt".into()));
    }
    let mut completed = state.native_required_checkpoints;
    completed.extend(
        original
            .node_states
            .into_iter()
            .filter_map(|node| (node.status == "completed").then_some(node.node_id)),
    );
    let requests =
        crate::workflow_interactions::fixed_graph_request_ids(&observations, &state.run_id)
            .map_err(|error| {
                ToolError::Execution(format!(
                    "WORKFLOW_NATIVE_RECOVERY_INTERACTION_UNAVAILABLE: {error:#}"
                ))
            })?;
    {
        let mut current = store.state.lock().unwrap();
        current.resume_count = observed_attempt;
        current.native_required_checkpoints = completed.clone();
        current.native_resume_preparing = Some(observed_attempt);
    }
    store.persist_state()?;
    Ok(NativeResumeEvidence {
        configuration: frozen,
        completed,
        requests,
    })
}

fn recoverable_native_attempt(
    state: &WorkflowRunState,
    observation: &kcoder_types::workflow_runs::WorkflowRunSnapshot,
) -> bool {
    let attempt = observation.resume_count as usize;
    if attempt == state.resume_count {
        return state.native_resume_preparing.is_none_or(|previous| {
            previous == attempt || previous.checked_add(1) == Some(attempt)
        });
    }
    // The marker is set before either new-attempt write and cleared before
    // graph dispatch. An all-pending observation may be adopted in this window.
    state.native_resume_preparing == Some(state.resume_count)
        && state.resume_count.checked_add(1) == Some(attempt)
        && observation
            .node_states
            .iter()
            .all(|node| node.status == "pending")
}

pub(super) fn configuration(ctx: &ToolContext) -> Result<Value, ToolError> {
    let mut value = json!({"workspace":ctx.state.cwd(),"arrangementMode":ctx.arrangement_mode,
        "model":ctx.runtime_model,"provider":ctx.runtime_provider});
    let policy = json!({"allowedWritePaths":ctx.allowed_write_paths,
        "allowedShellPrefixes":ctx.allowed_shell_prefixes,
        "blockShellFileMutation":ctx.block_shell_file_mutation,
        "blockDependencyMutation":ctx.block_dependency_mutation,
        "fileEditSurface":ctx.file_edit_surface,"toolLimits":ctx.tool_limits,
        "shellIsolationRoot":ctx.shell_isolation_root,
        "verifierMinimumTestScope":ctx.verifier_minimum_test_scope,
        "verifierRequireRawExitCode":ctx.verifier_require_raw_exit_code,
        "verifierRequireBehaviorDelta":ctx.verifier_require_behavior_delta,
        "verifierBaselineRoot":ctx.verifier_baseline_root,
        "sandbox":ctx.sandbox.as_ref().map(|sandbox| sandbox.reanchored_config()),
        "sandboxWritableRoots":ctx.sandbox.as_ref().map(|sandbox| sandbox.writable_roots()),
        "blockedSkillNames":ctx.blocked_skill_names,
        "trustExternalSkills":ctx.trust_external_skills,
        "skillRegistryGeneration":ctx.skill_registry_generation.as_ref().map(|generation|generation.load(Ordering::Acquire))});
    value["runtimePolicySha256"] = json!(format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&policy).map_err(|e| ToolError::Execution(e.to_string()))?
        )
    ));
    if let Some(settings) = &ctx.runtime_settings {
        let settings = settings
            .read()
            .map_err(|_| ToolError::Execution("Workflow settings lock poisoned".into()))?;
        value["settingsSha256"] = json!(format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&json!({"settings":*settings,
                    "sessionAllowedTools":settings.session_allowed_tools,
                    "sessionDeniedTools":settings.session_denied_tools,
                    "sessionPermissionRules":settings.session_permission_rules,
                    "trainingMode":settings.training_mode}))
                .map_err(|e| ToolError::Execution(e.to_string()))?
            )
        ));
    }
    if let Some(runner) = &ctx.agent_runner {
        value["configuration"] = serde_json::to_value(
            runner
                .workflow_model_configuration()
                .map_err(|e| ToolError::Execution(e.to_string()))?,
        )
        .map_err(|e| ToolError::Execution(e.to_string()))?;
    }
    Ok(value)
}

pub(super) fn validate_source(
    run_dir: &Path,
    definition_id: &str,
) -> Result<WorkflowRunState, ToolError> {
    validated_source(run_dir, definition_id)?.ok_or_else(|| ToolError::InvalidInput("workflow_checkpoint_unavailable: this historical run predates dependency-closed node checkpoints; inspect its effects before explicitly starting a fresh run".into()))
}

pub(super) fn validated_source(
    run_dir: &Path,
    definition_id: &str,
) -> Result<Option<WorkflowRunState>, ToolError> {
    let source = WorkflowRunStore::open_for_resume(run_dir.into())?;
    let state = source.state.lock().unwrap().clone();
    let bytes = secure_read_file(&run_dir.join("definition.json"), 128 * 1024).map_err(|e| {
        ToolError::Execution(format!("reuse_from_run requires a pinned graph: {e}"))
    })?;
    if state.definition_sha256.as_deref() != Some(format!("{:x}", Sha256::digest(&bytes)).as_str())
    {
        return Err(ToolError::Execution(
            "workflow_corrupt: source graph checksum changed".into(),
        ));
    }
    let definition: kcoder_types::workflow::WorkflowDefinition =
        serde_json::from_slice(&bytes).map_err(|e| ToolError::Execution(e.to_string()))?;
    if definition.id != definition_id
        || state.source
            != format!(
                "definition:{}@{}",
                definition.id,
                definition.saved_version.unwrap_or(0)
            )
    {
        return Err(ToolError::InvalidInput(
            "reuse_from_run must belong to the same workflow definition".into(),
        ));
    }
    ensure_effects_known(run_dir).map_err(|e| ToolError::Execution(format!("{e:#}")))?;
    match state.checkpoint_format {
        Some(1) => Ok(Some(state)),
        None => Ok(None),
        Some(_) => Err(ToolError::InvalidInput(
            "workflow_checkpoint_unavailable: unsupported source checkpoint format".into(),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn checkpoint_configuration_includes_session_permissions_and_host_scope() {
        let temp = tempfile::tempdir().unwrap();
        let settings = Arc::new(std::sync::RwLock::new(kcoder_config::Settings::default()));
        let mut context = ToolContext::new(kcoder_state::AppState::new(temp.path()))
            .with_runtime_settings(settings.clone());
        let original = configuration(&context).unwrap();
        let public_settings = serde_json::to_value(&*settings.read().unwrap()).unwrap();
        settings
            .write()
            .unwrap()
            .session_denied_tools
            .push("Bash".into());
        assert_eq!(
            serde_json::to_value(&*settings.read().unwrap()).unwrap(),
            public_settings
        );
        assert_ne!(
            configuration(&context).unwrap(),
            original,
            "nonpersisted permission changes must invalidate checkpoints"
        );
        let restricted = configuration(&context).unwrap();
        context.allowed_write_paths = vec!["allowed-only".into()];
        assert_ne!(
            configuration(&context).unwrap(),
            restricted,
            "host-injected write scope must invalidate checkpoints"
        );
    }

    #[test]
    fn native_attempt_adoption_requires_a_prepared_and_never_started_observation() {
        let root = tempfile::tempdir().unwrap();
        let store = WorkflowRunStore::create(
            root.path().join("workflow-attempt"),
            "workflow-attempt".into(),
            "Owned checkpoint".into(),
            "definition:workflow-definition@1".into(),
            "return {};",
            &json!({}),
            WorkflowRunLimits::default(),
        )
        .unwrap();
        let mut state = store.state.lock().unwrap().clone();
        let mut observed: kcoder_types::workflow_runs::WorkflowRunSnapshot =
            serde_json::from_value(json!({
                "runId":"workflow-attempt", "definitionId":"workflow-definition", "version":1,
                "threadId":"owned-thread", "workspace":"workspace", "status":"interrupted",
                "startedAtMs":1, "updatedAtMs":2, "resumeCount":1, "nodeStates":[
                    {"nodeId":"decision", "status":"pending", "attempt":0, "reused":false}
                ],
            }))
            .unwrap();
        assert!(!recoverable_native_attempt(&state, &observed));
        state.native_resume_preparing = Some(0);
        assert!(recoverable_native_attempt(&state, &observed));
        observed.node_states[0].status = "interrupted".into();
        assert!(!recoverable_native_attempt(&state, &observed));
        state.resume_count = 1;
        assert!(recoverable_native_attempt(&state, &observed));
        observed.resume_count = 3;
        assert!(!recoverable_native_attempt(&state, &observed));
    }

    #[test]
    fn native_resume_rejects_legacy_unaccepted_and_persisted_terminal_facts() {
        let root = tempfile::tempdir().unwrap();
        let store = WorkflowRunStore::create(
            root.path().join("workflow-proof"),
            "workflow-proof".into(),
            "Native recovery proof".into(),
            "definition:workflow-definition@1".into(),
            "return {};",
            &json!({}),
            WorkflowRunLimits::default(),
        )
        .unwrap();
        let definition: kcoder_types::workflow::WorkflowDefinition = serde_json::from_value(json!({
            "id":"workflow-definition", "title":"Owned", "status":"saved", "revision":1,
            "createdAtMs":1, "updatedAtMs":1, "savedVersion":1,
            "nodes":[{"id":"derive", "title":"Derive", "kind":"code", "config":{"code":{"source":"return 1;"}}}],
        })).unwrap();
        let context = ToolContext::new(kcoder_state::AppState::new(root.path()));
        let input = WorkflowInput::parse(&json!({"resume":"workflow-proof"})).unwrap();
        let assert_refusal = |expected: &str| {
            let Err(error) = native_resume(
                &store,
                &definition,
                &context,
                false,
                &input,
                DEFAULT_MAX_CONCURRENCY,
            ) else {
                panic!("the original recovery evidence was not present");
            };
            assert!(error.to_string().contains(expected), "{error}");
            let current = store.state.lock().unwrap();
            assert_eq!(current.resume_count, 0);
            assert!(current.native_resume_preparing.is_none());
        };
        assert_refusal("WORKFLOW_NATIVE_RECOVERY_CONFIGURATION_UNAVAILABLE");
        store.state.lock().unwrap().native_checkpoint_context =
            Some(json!({"workspace":root.path()}));
        assert_refusal("WORKFLOW_NATIVE_RECOVERY_ACCEPTANCE_UNAVAILABLE");
        store.state.lock().unwrap().native_launch_accepted = true;
        let output = br#"{"run_id":"workflow-proof","status":"cancelled"}"#;
        atomic_write_file(&store.output_path(), output).unwrap();
        assert_refusal("WORKFLOW_NATIVE_RECOVERY_TERMINAL_UNCONFIRMED");
        assert_eq!(
            secure_read_file(&store.output_path(), 4096).unwrap(),
            output
        );
    }
}
