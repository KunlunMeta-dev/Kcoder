use super::*;
use kcoder_engine::QueryEngine;
use kcoder_tools::workflow::{WorkflowNativeCancellation, cancel_stopped_native_workflow};

impl NativeRuntimeDriver {
    pub(crate) fn cancel_stopped_scheduled_workflow(
        &mut self,
        context: &NativeIntegrationContext,
        request: &IntegrationRequest,
        reference: &IntegrationRuntimeReadTaskParams,
        original: &str,
        engine: &QueryEngine,
    ) -> Result<bool> {
        let Some(binding) =
            self.stopped_workflow_cancel_binding(context, request, reference, original)?
        else {
            return Ok(false);
        };
        let accepted = binding
            .acceptance
            .as_ref()
            .context("RUNTIME_ACCEPTANCE_UNCONFIRMED")?;
        let run_id = accepted
            .task_id
            .as_deref()
            .context("RUNTIME_WORKFLOW_ACCEPTANCE_UNCONFIRMED")?;
        let workflow = binding
            .spec
            .configuration
            .workflow
            .as_ref()
            .context("RUNTIME_WORKFLOW_PIN_REQUIRED")?;
        let Some(execution) =
            super::workflow::original_workflow_directory(engine, &accepted.thread_id, run_id)?
        else {
            return Ok(false);
        };
        let observations = context.captured_profile_path().join("workflow-runs");
        let input = WorkflowNativeCancellation {
            execution: &execution,
            observations: &observations,
            run_id,
            thread_id: &accepted.thread_id,
            workspace: &engine.state.cwd(),
            definition_id: &workflow.definition_id,
            version: workflow.version,
            definition_sha256: workflow
                .definition_sha256
                .as_deref()
                .context("RUNTIME_WORKFLOW_PIN_REQUIRED")?,
            args: &workflow.args,
            operation_id: request
                .operation_id
                .as_deref()
                .context("RUNTIME_OPERATION_INVALID")?,
        };
        if !cancel_stopped_native_workflow(input, || {
            self.reserve_stopped_workflow_cancel(context, request, reference, original)
        })? {
            return Ok(false);
        }
        self.complete_stopped_workflow_cancel(context, request, reference, original)?;
        Ok(true)
    }
}
