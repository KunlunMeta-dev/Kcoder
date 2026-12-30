use super::*;
use kcoder_engine::QueryEngine;
use kcoder_tools::{
    ToolError,
    workflow::{WorkflowNativeDefinition, WorkflowNativeLaunch, WorkflowNativeLaunchObserver},
};
use kcoder_types::diagnostic_cause::{DiagnosticCause, coded_chain, coded_error};
use serde_json::{Value, json};
use std::io::Read;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

const REJECTED_BEFORE_START: &str = "RUNTIME_WORKFLOW_NATIVE_REJECTED";

/// Owned job; Root spawns this without blocking the loop which services native
/// questions, approvals and events. Completion goes back to the same ticket.
pub(crate) struct NativeWorkflowLaunch {
    engine: QueryEngine,
    workflow: RuntimeWorkflowSpec,
    native_definition: Arc<WorkflowNativeDefinition>,
    observer: Arc<LaunchObserver>,
}
impl NativeWorkflowLaunch {
    pub(crate) async fn run(self) -> Result<()> {
        self.observer
            .current_binding()
            .map_err(coded_chain(REJECTED_BEFORE_START))?;
        let mut input = json!({
            "definition_id": self.workflow.definition_id, "version": self.workflow.version,
            "args_json": serde_json::to_string(&self.workflow.args)?,
        });
        if let Some(seconds) = self.observer.authority.workflow_timeout_seconds() {
            ensure!(
                (1..=86_400).contains(&seconds),
                "RUNTIME_WORKFLOW_LIMIT_INVALID"
            );
            input["timeout_seconds"] = json!(seconds);
        }
        let output = self
            .engine
            .start_workflow_with_native_definition(
                input,
                self.native_definition,
                self.observer.clone(),
            )
            .await
            .inspect_err(|_| {
                // A native callback can fail after Core Accepted but before a
                // background owner exists. Tools has already persisted the
                // original failed Workflow; wake the same meter to reread it.
                if self.engine.observe_native_execution_terminal().is_err() {
                    tracing::warn!("Native failed Workflow budget reconciliation remains pending");
                }
            })
            .map_err(|error| {
                let code = if self.observer.admission_rejected.load(Ordering::Acquire) {
                    REJECTED_BEFORE_START
                } else {
                    "RUNTIME_WORKFLOW_NATIVE_START_FAILED"
                };
                coded_error(code)(error)
            })?;
        let run = output
            .content
            .iter()
            .find_map(|block| match block {
                kcoder_types::ContentBlock::Text { text } => {
                    serde_json::from_str::<Value>(text).ok().and_then(|value| {
                        value
                            .get("run_id")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                    })
                }
                _ => None,
            })
            .context("RUNTIME_WORKFLOW_START_RECEIPT_INVALID")?;
        let binding = self
            .observer
            .storage
            .bindings()
            .get(&self.observer.operation)?
            .context("RUNTIME_BINDING_MISSING")?;
        ensure!(
            binding
                .acceptance
                .as_ref()
                .and_then(|value| value.task_id.as_deref())
                == Some(run.as_str()),
            "RUNTIME_WORKFLOW_START_RECEIPT_MISMATCH"
        );
        Ok(())
    }
}
struct LaunchObserver {
    engine: QueryEngine,
    storage: Arc<RuntimeStorage>,
    native_context: NativeIntegrationContext,
    operation: String,
    workflow: RuntimeWorkflowSpec,
    authority: Arc<dyn NativeRuntimeAuthority>,
    admission_rejected: AtomicBool,
}
impl WorkflowNativeLaunchObserver for LaunchObserver {
    fn before_dispatch(&self, launch: &WorkflowNativeLaunch) -> std::result::Result<(), ToolError> {
        self.register(launch).map_err(|error| {
            // The tool error reaches the model, so it carries the code alone.
            let cause = DiagnosticCause::of_chain(&*error);
            tracing::warn!(%cause, "RUNTIME_WORKFLOW_BINDING_NOT_COMMITTED");
            ToolError::Execution("RUNTIME_WORKFLOW_BINDING_NOT_COMMITTED".into())
        })
    }
}
impl LaunchObserver {
    fn current_binding(&self) -> Result<RuntimeBinding> {
        self.storage.verify()?;
        let binding = self
            .storage
            .bindings()
            .get(&self.operation)?
            .context("RUNTIME_BINDING_MISSING")?;
        self.native_context.validate_scope(&binding.source_scope)?;
        ensure!(
            binding.phase == RuntimePhase::WorkflowDispatched
                && binding.acceptance.is_none()
                && binding.spec.configuration.workflow.as_ref() == Some(&self.workflow),
            "RUNTIME_WORKFLOW_PHASE_MISMATCH"
        );
        self.workflow.resolve_pinned(&self.native_context)?;
        self.authority.verify_admission(
            &self.native_context,
            &binding.original_request,
            &binding.spec,
        )?;
        Ok(binding)
    }

    fn register(&self, launch: &WorkflowNativeLaunch) -> Result<()> {
        let binding = self.current_binding().inspect_err(|_| {
            self.admission_rejected.store(true, Ordering::Release);
        })?;
        if launch.definition_id != self.workflow.definition_id
            || launch.version != self.workflow.version
            || self.workflow.definition_sha256.as_deref() != Some(launch.definition_sha256.as_str())
            || launch.inputs_sha256 != hash(&serde_json::to_vec(&self.workflow.args)?)
        {
            self.admission_rejected.store(true, Ordering::Release);
            anyhow::bail!("RUNTIME_WORKFLOW_FIXED_INPUT_MISMATCH");
        }
        let accepted = IntegrationRuntimeAcceptance {
            thread_id: super::submission::required_thread(&binding)?,
            turn_id: None,
            task_id: Some(launch.run_id.clone()),
            state: IntegrationTaskState::Queued,
        };
        self.storage.accept(binding, accepted)?;
        if self.native_context.scope().organization_id.is_some() {
            self.engine
                .observe_native_workflow_acceptance(&launch.run_id)?;
        }
        Ok(())
    }
}

pub(crate) struct NativeWorkflowStop {
    engine: QueryEngine,
    run_id: String,
}
impl NativeWorkflowStop {
    pub(crate) async fn run(self) -> bool {
        self.engine.stop_background_task(&self.run_id).await
    }
}

pub(super) fn original_workflow_directory(
    engine: &QueryEngine,
    thread_id: &str,
    task_id: &str,
) -> Result<Option<PathBuf>> {
    let mut roots = kcoder_cli_support::session_history::history_dirs_for_read(
        &engine.settings.read().unwrap(),
        &engine.state.cwd(),
    )?;
    roots.extend(engine.durable_client_storage_root());
    roots.sort_unstable();
    roots.dedup();

    let not_found = |error: &anyhow::Error| {
        error
            .downcast_ref::<std::io::Error>()
            .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound)
    };
    let mut found = None;
    for root in roots {
        let candidate = kcoder_state::session_dir_path(root, thread_id)
            .join("workflows")
            .join(kcoder_state::artifact_id_path_component(task_id));
        let directory = match kcoder_config::PrivateDirectory::open_existing(&candidate) {
            Ok(directory) => directory,
            Err(error) if not_found(&error) => continue,
            Err(error) => return Err(error),
        };
        let identity = directory.directory_identity()?;
        if let Some((_, original)) = &found {
            ensure!(
                original == &identity,
                "RUNTIME_WORKFLOW_EXECUTION_PATH_AMBIGUOUS"
            );
        } else {
            found = Some((candidate, identity));
        }
    }
    Ok(found.map(|(path, _)| path))
}

fn read_workflow_file(
    directory: &kcoder_config::PrivateDirectory,
    name: &str,
    limit: u64,
) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    directory
        .open_single_link_regular_file(OsStr::new(name))?
        .take(limit + 1)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= limit, "RUNTIME_OUTPUT_TOO_LARGE");
    Ok(bytes)
}

fn read_workflow_output(
    directory: &kcoder_config::PrivateDirectory,
    run: &str,
) -> Result<Option<String>> {
    let value: Value =
        serde_json::from_slice(&read_workflow_file(directory, "output.json", 256 * 1024)?)?;
    ensure!(
        value.get("run_id").and_then(Value::as_str) == Some(run),
        "RUNTIME_WORKFLOW_OUTPUT_MISMATCH"
    );
    ensure!(
        value.get("status").and_then(Value::as_str) == Some("completed"),
        "RUNTIME_WORKFLOW_OUTPUT_STATUS_MISMATCH"
    );
    let result = value
        .get("result")
        .context("RUNTIME_WORKFLOW_OUTPUT_UNAVAILABLE")?;
    let output = match result {
        Value::String(text) => text.clone(),
        _ => serde_json::to_string(result)?,
    };
    ensure!(output.len() <= 128 * 1024, "RUNTIME_OUTPUT_TOO_LARGE");
    Ok((!output.is_empty()).then_some(output))
}

impl NativeRuntimeDriver {
    pub(crate) fn reconcile_stopped_workflow(
        &mut self,
        context: &NativeIntegrationContext,
        operation: &str,
        reference: &IntegrationRuntimeReadTaskParams,
        engine: &QueryEngine,
    ) -> Result<()> {
        ensure!(
            self.operation_for_reference(context, reference)? == operation,
            "RUNTIME_WORKFLOW_OBSERVATION_MISMATCH"
        );
        let storage = self.storage().clone();
        let mut binding = storage
            .bindings()
            .get(operation)?
            .context("RUNTIME_BINDING_MISSING")?;
        context.validate_scope(&binding.source_scope)?;
        let receipt = storage
            .read_receipt(operation)?
            .context("RUNTIME_OPERATION_MISSING")?;
        let still_active = binding.phase == RuntimePhase::Accepted
            && matches!(
                binding.task_state,
                IntegrationTaskState::Running | IntegrationTaskState::WaitingForUser
            );
        let interrupted_write = binding.phase == RuntimePhase::Unknown
            && binding
                .error
                .as_ref()
                .is_some_and(|error| error.code == "RUNTIME_WORKFLOW_INTERRUPTED")
            && receipt.phase == IntegrationOperationPhase::Accepted;
        let previously_interrupted = binding.phase == RuntimePhase::Unknown
            && binding
                .error
                .as_ref()
                .is_some_and(|error| error.code == "RUNTIME_WORKFLOW_INTERRUPTED");
        if (!still_active && !previously_interrupted && binding.phase != RuntimePhase::Accepted)
            || binding.cancel_operation.is_some()
            || !matches!(
                receipt.phase,
                IntegrationOperationPhase::Accepted | IntegrationOperationPhase::Unknown
            )
        {
            return Ok(());
        }
        let Some(workflow) = binding.spec.configuration.workflow.clone() else {
            return Ok(());
        };
        let original = binding
            .acceptance
            .clone()
            .context("RUNTIME_ACCEPTANCE_UNCONFIRMED")?;
        let task_id = original
            .task_id
            .as_deref()
            .context("RUNTIME_WORKFLOW_ACCEPTANCE_UNCONFIRMED")?;
        ensure!(
            receipt.runtime_acceptance.as_ref() == Some(&original)
                && reference.thread_id.as_deref() == Some(original.thread_id.as_str())
                && reference.task_id.as_deref() == Some(task_id),
            "RUNTIME_WORKFLOW_OBSERVATION_MISMATCH"
        );
        let Some(execution) = original_workflow_directory(engine, &original.thread_id, task_id)?
        else {
            return Ok(());
        };
        // Execution takes the resume fence before the observation fence.
        let Some(_execution_lease) =
            kcoder_tools::workflow::try_acquire_existing_resume_lease(&execution)?
        else {
            return Ok(());
        };
        let observations = context.captured_profile_path().join("workflow-runs");
        if let Some((state, output)) =
            kcoder_tools::workflow_runs::with_inactive_terminal_observation(
                &observations,
                task_id,
                |snapshot| {
                    ensure!(
                        snapshot.thread_id == original.thread_id
                            && snapshot.definition_id.as_deref()
                                == Some(workflow.definition_id.as_str())
                            && snapshot.version == Some(workflow.version)
                            && std::path::Path::new(&snapshot.workspace) == engine.state.cwd(),
                        "RUNTIME_WORKFLOW_OBSERVATION_MISMATCH"
                    );
                    let directory = kcoder_config::PrivateDirectory::open_existing(&execution)?;
                    let definition = read_workflow_file(&directory, "definition.json", 128 * 1024)?;
                    ensure!(
                        workflow.definition_sha256.as_deref() == Some(hash(&definition).as_str()),
                        "RUNTIME_WORKFLOW_DEFINITION_CHANGED"
                    );
                    let args: Value = serde_json::from_slice(&read_workflow_file(
                        &directory,
                        "args.json",
                        256 * 1024,
                    )?)?;
                    ensure!(args == workflow.args, "RUNTIME_WORKFLOW_INPUT_CHANGED");
                    let (state, output) = match snapshot.status.as_str() {
                        "completed" => (
                            IntegrationTaskState::Completed,
                            read_workflow_output(&directory, task_id)?,
                        ),
                        "failed" => (IntegrationTaskState::Failed, None),
                        "cancelled" => (IntegrationTaskState::Cancelled, None),
                        _ => anyhow::bail!("RUNTIME_WORKFLOW_OBSERVATION_MISMATCH"),
                    };
                    context.verify()?;
                    Ok((state, output))
                },
            )?
        {
            binding.task_state = state;
            binding.error = (state == IntegrationTaskState::Failed).then(|| {
                safe_error(
                    "RUNTIME_WORKFLOW_FAILED",
                    IntegrationRecovery::ReconcileOriginal,
                )
            });
            binding.output = output;
            return self.settle(binding);
        }
        if !still_active && !interrupted_write {
            return Ok(());
        }
        kcoder_tools::workflow_runs::with_inactive_running_observation(
            &observations,
            task_id,
            |snapshot| {
                ensure!(
                    snapshot.thread_id == original.thread_id
                        && snapshot.definition_id.as_deref()
                            == Some(workflow.definition_id.as_str())
                        && snapshot.version == Some(workflow.version),
                    "RUNTIME_WORKFLOW_OBSERVATION_MISMATCH"
                );
                // This binding accepted the first execution of the workflow.
                if snapshot.resume_count == 0 {
                    context.verify()?;
                    storage.record_stopped_workflow(binding, receipt)?;
                }
                Ok(())
            },
        )?;
        Ok(())
    }

    pub(crate) fn prepare_workflow_launch(
        &self,
        context: &NativeIntegrationContext,
        ticket: &NativeRuntimeTicket,
        engine: QueryEngine,
        authority: Option<Arc<dyn NativeRuntimeAuthority>>,
    ) -> Result<NativeWorkflowLaunch> {
        self.check(context)?;
        ensure!(
            self.is_pending(ticket) && ticket.phase() == RuntimePhase::WorkflowDispatched,
            "RUNTIME_TICKET_MISMATCH"
        );
        let binding = self
            .storage()
            .bindings()
            .get(ticket.operation_id())?
            .context("RUNTIME_BINDING_MISSING")?;
        context.validate_scope(&binding.source_scope)?;
        ensure!(
            binding.phase == RuntimePhase::WorkflowDispatched
                && binding.thread_id.as_deref() == Some(engine.session_id().as_str()),
            "RUNTIME_NATIVE_IDENTITY_MISMATCH"
        );
        let authority = authority.context("RUNTIME_NATIVE_POLICY_UNAVAILABLE")?;
        authority.verify_admission(context, &binding.original_request, &binding.spec)?;
        let engine = super::configuration::prepare_candidate(
            context,
            &binding,
            engine,
            Some(authority.installer()),
            None,
        )?;
        let settings_path = engine
            .settings_persistence_path()
            .context("RUNTIME_WORKFLOW_PROFILE_UNAVAILABLE")?;
        let engine_profile = kcoder_config::PrivateDirectory::open_existing(
            settings_path
                .parent()
                .context("RUNTIME_WORKFLOW_PROFILE_UNAVAILABLE")?,
        )?;
        ensure!(
            engine_profile.directory_identity()? == context.profile()?.directory_identity()?,
            "RUNTIME_WORKFLOW_PROFILE_MISMATCH"
        );
        let native_context = NativeIntegrationContext::capture(
            context.profile_path()?,
            &engine.state.cwd(),
            &context.scope().identity_generation,
            &context.scope().target_revision,
        )?;
        native_context.validate_scope(&binding.source_scope)?;
        let workflow = binding
            .spec
            .configuration
            .workflow
            .context("RUNTIME_WORKFLOW_MISSING")?;
        let pin = workflow.resolve_pinned(&native_context)?;
        let native_definition = Arc::new(WorkflowNativeDefinition::from_pinned_definition(
            pin.definition().clone(),
            pin.definition_sha256(),
            pin.args().clone(),
            pin.inputs_sha256(),
        )?);
        let observer = Arc::new(LaunchObserver {
            engine: engine.clone(),
            storage: self.storage().clone(),
            native_context,
            operation: ticket.operation_id().to_owned(),
            workflow: workflow.clone(),
            authority: authority.clone(),
            admission_rejected: AtomicBool::new(false),
        });
        let engine = if context.scope().organization_id.is_some() {
            super::workflow_guard::install(
                context,
                self.storage().clone(),
                ticket.operation_id(),
                engine,
                authority,
            )?
        } else {
            engine
        };
        Ok(NativeWorkflowLaunch {
            engine,
            workflow,
            native_definition,
            observer,
        })
    }
    pub(crate) fn observe_workflow_launch(
        &mut self,
        context: &NativeIntegrationContext,
        ticket: &NativeRuntimeTicket,
        result: Result<()>,
    ) -> Result<()> {
        self.check(context)?;
        ensure!(
            self.is_pending(ticket) && ticket.phase() == RuntimePhase::WorkflowDispatched,
            "RUNTIME_TICKET_MISMATCH"
        );
        self.clear_pending(ticket);
        let binding = self
            .storage()
            .bindings()
            .get(ticket.operation_id())?
            .context("RUNTIME_BINDING_MISSING")?;
        if binding.acceptance.is_none() {
            if result
                .as_ref()
                .is_err_and(|error| error.to_string() == REJECTED_BEFORE_START)
            {
                return self.reject_before_dispatch(binding, REJECTED_BEFORE_START);
            }
            return self
                .storage()
                .unknown(binding, "RUNTIME_WORKFLOW_ACCEPTANCE_UNCONFIRMED");
        }
        self.track(&binding)?;
        if result.is_err() {
            // Registration may precede a failed start or a lost response. The
            // actual persisted run, never a second start, decides its outcome.
            return self.refresh_workflow(context, ticket.operation_id());
        }
        self.refresh_workflow(context, ticket.operation_id())
    }
    pub(crate) fn refresh_workflow(
        &mut self,
        context: &NativeIntegrationContext,
        operation: &str,
    ) -> Result<()> {
        let tick = self.verify_tick(context)?;
        self.refresh_workflow_in_tick(&tick, operation)
    }
    /// Refresh against one tick's full verification. The run snapshot is read
    /// from the captured profile path, which that verification just proved
    /// still names the held profile; no further full check is repeated here.
    pub(crate) fn refresh_workflow_in_tick(
        &mut self,
        tick: &RuntimeTickVerification<'_>,
        operation: &str,
    ) -> Result<()> {
        self.check_tick(tick)?;
        let context = tick.context();
        let mut binding = self
            .storage()
            .bindings()
            .get(operation)?
            .context("RUNTIME_BINDING_MISSING")?;
        let accepted = binding
            .acceptance
            .as_ref()
            .context("RUNTIME_ACCEPTANCE_UNCONFIRMED")?;
        let run = accepted
            .task_id
            .as_ref()
            .context("RUNTIME_WORKFLOW_ACCEPTANCE_UNCONFIRMED")?;
        let workflow = binding
            .spec
            .configuration
            .workflow
            .as_ref()
            .context("RUNTIME_WORKFLOW_MISSING")?;
        let snapshot = match kcoder_tools::workflow_runs::read(
            context.captured_profile_path().join("workflow-runs"),
            run,
        ) {
            Ok(value) => value,
            Err(_) => {
                return self
                    .storage()
                    .unknown(binding, "RUNTIME_WORKFLOW_OBSERVATION_UNAVAILABLE");
            }
        };
        ensure!(
            snapshot.run_id == *run
                && snapshot.thread_id == accepted.thread_id
                && snapshot.definition_id.as_deref() == Some(workflow.definition_id.as_str())
                && snapshot.version == Some(workflow.version),
            "RUNTIME_WORKFLOW_OBSERVATION_MISMATCH"
        );
        binding.task_state = match snapshot.status.as_str() {
            "running" => {
                // Only this accepted run's durable Human request and current
                // active node establish a user decision. Timers are not consent.
                let requests = kcoder_tools::workflow_interactions::list(
                    &context.captured_profile_path().join("workflow-runs"),
                    run,
                )?;
                if requests.iter().any(|request| {
                    matches!(
                        request.request,
                        kcoder_types::workflow::WorkflowAwaitRequest::Human { .. }
                    ) && snapshot.node_states.iter().any(|node| {
                        node.node_id == request.node_id
                            && matches!(node.status.as_str(), "running" | "waiting")
                    })
                }) {
                    IntegrationTaskState::WaitingForUser
                } else {
                    IntegrationTaskState::Running
                }
            }
            "completed" => IntegrationTaskState::Completed,
            "failed" => IntegrationTaskState::Failed,
            "cancelled" => IntegrationTaskState::Cancelled,
            // A dead runtime is not proof that all its effects were cancelled.
            _ => IntegrationTaskState::OutcomeUnknown,
        };
        if binding.task_state == IntegrationTaskState::Failed {
            binding.error = Some(safe_error(
                "RUNTIME_WORKFLOW_FAILED",
                IntegrationRecovery::ReconcileOriginal,
            ));
        }
        self.settle(binding)
    }
    /// Read the original run's actual committed output through the native
    /// resident session. No path from a tool result or caller is opened.
    pub(crate) fn observe_workflow_output(
        &mut self,
        context: &NativeIntegrationContext,
        operation: &str,
        engine: &QueryEngine,
    ) -> Result<()> {
        self.check(context)?;
        let mut binding = self
            .storage()
            .bindings()
            .get(operation)?
            .context("RUNTIME_BINDING_MISSING")?;
        let accepted = binding
            .acceptance
            .as_ref()
            .context("RUNTIME_ACCEPTANCE_UNCONFIRMED")?;
        ensure!(
            accepted.thread_id == engine.session_id(),
            "RUNTIME_NATIVE_IDENTITY_MISMATCH"
        );
        let run = accepted
            .task_id
            .as_ref()
            .context("RUNTIME_WORKFLOW_ACCEPTANCE_UNCONFIRMED")?;
        let session = engine
            .state
            .session_state_path()
            .context("RUNTIME_WORKFLOW_SESSION_UNAVAILABLE")?;
        let directory = kcoder_config::PrivateDirectory::open_existing(
            session
                .parent()
                .context("RUNTIME_WORKFLOW_SESSION_UNAVAILABLE")?,
        )?;
        let workflows = directory
            .open_entry_handle(OsStr::new("workflows"))?
            .open_child_directory()?;
        let owned = workflows
            .open_entry_handle(OsStr::new(&kcoder_state::artifact_id_path_component(run)))?
            .open_child_directory()?;
        let Some(output) = read_workflow_output(&owned, run)? else {
            return Ok(());
        };
        binding.output = Some(output);
        let revision = binding.revision;
        self.storage().bindings().save(binding, Some(revision))?;
        Ok(())
    }
    pub(crate) fn prepare_workflow_stop(
        &self,
        context: &NativeIntegrationContext,
        ticket: &NativeRuntimeTicket,
        engine: QueryEngine,
    ) -> Result<NativeWorkflowStop> {
        self.check(context)?;
        ensure!(
            self.is_pending(ticket) && ticket.phase() == RuntimePhase::CancelDispatched,
            "RUNTIME_TICKET_MISMATCH"
        );
        let binding = self
            .storage()
            .bindings()
            .get(ticket.operation_id())?
            .context("RUNTIME_BINDING_MISSING")?;
        let cancel = binding
            .cancel_request
            .as_ref()
            .context("RUNTIME_CANCEL_UNCONFIRMED")?;
        context.validate_scope(&cancel.scope)?;
        let accepted = binding
            .acceptance
            .as_ref()
            .context("RUNTIME_ACCEPTANCE_UNCONFIRMED")?;
        ensure!(
            binding.phase == RuntimePhase::CancelDispatched
                && accepted.thread_id == engine.session_id(),
            "RUNTIME_NATIVE_IDENTITY_MISMATCH"
        );
        Ok(NativeWorkflowStop {
            engine,
            run_id: accepted
                .task_id
                .clone()
                .context("RUNTIME_WORKFLOW_ACCEPTANCE_UNCONFIRMED")?,
        })
    }
    pub(crate) fn observe_workflow_stop(
        &mut self,
        context: &NativeIntegrationContext,
        ticket: &NativeRuntimeTicket,
        _handle_found: bool,
    ) -> Result<()> {
        self.check(context)?;
        ensure!(
            self.is_pending(ticket) && ticket.phase() == RuntimePhase::CancelDispatched,
            "RUNTIME_TICKET_MISMATCH"
        );
        self.clear_pending(ticket);
        self.refresh_workflow(context, ticket.operation_id())
    }
}
