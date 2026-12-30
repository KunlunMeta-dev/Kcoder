use super::*;
use serde_json::Value;

impl NativeRuntimeDriver {
    /// Select only an accepted scheduled workflow with no local pending
    /// commands. The app server still has to prove both execution leases idle.
    pub fn stopped_workflow_cancel_binding(
        &self,
        context: &NativeIntegrationContext,
        request: &IntegrationRequest,
        reference: &IntegrationRuntimeReadTaskParams,
        original: &str,
    ) -> Result<Option<RuntimeBinding>> {
        request.validate_method(IntegrationPort::Runtime, "cancelTask")?;
        context.validate_scope(&request.scope)?;
        ensure!(
            self.operation_for_reference(context, reference)? == original,
            "RUNTIME_CANCEL_IDENTITY_MISMATCH"
        );
        let Some((binding, accepted)) = self.storage.read_accepted_operation(context, original)?
        else {
            return Ok(None);
        };
        let same_stop =
            binding.cancel_operation.is_some() && binding.cancel_operation == request.operation_id;
        let cancelable = binding.phase == RuntimePhase::Accepted
            || (binding.phase == RuntimePhase::Unknown
                && binding
                    .error
                    .as_ref()
                    .is_some_and(|error| error.code == "RUNTIME_WORKFLOW_INTERRUPTED"))
            || (binding.phase == RuntimePhase::Terminal
                && binding.task_state == IntegrationTaskState::Cancelled);
        if !cancelable
            || (binding.cancel_operation.is_some() && !same_stop)
            || binding.spec.configuration.workflow.is_none()
            || binding
                .original_request
                .payload
                .get("source")
                .and_then(|source| source.get("kind"))
                .and_then(Value::as_str)
                != Some("automation")
            || reference.thread_id.as_ref() != Some(&accepted.thread_id)
            || reference.turn_id.is_some()
            || accepted.turn_id.is_some()
            || reference.task_id.is_none()
            || reference.task_id != accepted.task_id
            || self.queue.iter().any(|queued| queued == original)
            || self
                .pending
                .values()
                .any(|ticket| ticket.operation == original)
        {
            return Ok(None);
        }
        Ok(Some(binding))
    }

    /// Reserve this exact command before persisting a stop under both leases.
    /// A reserved command alone is not proof that cancellation happened.
    pub fn reserve_stopped_workflow_cancel(
        &self,
        context: &NativeIntegrationContext,
        request: &IntegrationRequest,
        reference: &IntegrationRuntimeReadTaskParams,
        original: &str,
    ) -> Result<bool> {
        let Some(binding) =
            self.stopped_workflow_cancel_binding(context, request, reference, original)?
        else {
            return Ok(false);
        };
        let receipt = match self
            .storage
            .ledger
            .begin(request, "P-RUNTIME", "cancelTask", now()?)?
        {
            IntegrationOperationBegin::Created(receipt)
            | IntegrationOperationBegin::Existing(receipt) => receipt,
        };
        match receipt.phase {
            IntegrationOperationPhase::Pending => {
                self.storage.transition(
                    &receipt.operation_id,
                    IntegrationOperationPhase::Executing,
                    None,
                    None,
                )?;
                Ok(true)
            }
            IntegrationOperationPhase::Executing | IntegrationOperationPhase::Unknown => Ok(true),
            IntegrationOperationPhase::Completed => Ok(binding.phase == RuntimePhase::Terminal
                && binding.task_state == IntegrationTaskState::Cancelled
                && binding.cancel_operation.as_deref() == Some(receipt.operation_id.as_str())),
            _ => Ok(false),
        }
    }

    /// Project a proved stop onto the original accepted operation and its
    /// distinct cancel receipt. Caller has persisted the exact stop marker.
    pub fn complete_stopped_workflow_cancel(
        &mut self,
        context: &NativeIntegrationContext,
        request: &IntegrationRequest,
        reference: &IntegrationRuntimeReadTaskParams,
        original: &str,
    ) -> Result<()> {
        let mut binding = self
            .stopped_workflow_cancel_binding(context, request, reference, original)?
            .context("RUNTIME_CANCELLATION_UNCONFIRMED")?;
        let receipt = self
            .original_cancel_receipt(context, request)?
            .context("RUNTIME_CANCELLATION_UNCONFIRMED")?;
        ensure!(
            matches!(
                receipt.phase,
                IntegrationOperationPhase::Executing
                    | IntegrationOperationPhase::Unknown
                    | IntegrationOperationPhase::Completed
            ),
            "RUNTIME_CANCELLATION_UNCONFIRMED"
        );
        binding.cancel_operation = Some(receipt.operation_id);
        binding
            .cancel_request
            .get_or_insert_with(|| request.clone());
        binding.task_state = IntegrationTaskState::Cancelled;
        binding.error = None;
        self.settle(binding)
    }

    /// A failed restore cannot have dispatched the later turn ticket. Preserve
    /// its unknown setup outcome while allowing separately authorized new input.
    /// This does not reconcile effects, retry setup, or authorize any operation.
    pub fn unsubmitted_input(
        &self,
        context: &NativeIntegrationContext,
        operation: &str,
    ) -> Result<Option<IntegrationRuntimeUnsubmittedInput>> {
        self.check(context)?;
        let Some(binding) = self.storage.bindings.get(operation)? else {
            return Ok(None);
        };
        let Some(receipt) = self.storage.ledger.read(operation)? else {
            return Ok(None);
        };
        if binding.phase != RuntimePhase::Unknown
            || binding.recovery_from != Some(RuntimePhase::ConfigureDispatched)
            || binding.acceptance.is_some()
            || receipt.phase != IntegrationOperationPhase::Unknown
            || receipt.runtime_acceptance.is_some()
            || binding.spec.configuration.workflow.is_some()
            || binding.thread_id.is_none()
            || binding.thread_id != binding.spec.existing_thread_id
            || !binding
                .original_request
                .payload
                .contains_key("taskBindingRef")
            || binding
                .original_request
                .payload
                .get("source")
                .and_then(|source| source.get("kind"))
                .and_then(Value::as_str)
                != Some("channel")
            || self
                .pending
                .values()
                .any(|ticket| ticket.operation == operation)
            || self.queue.iter().any(|queued| queued == operation)
        {
            return Ok(None);
        }
        Ok(Some(IntegrationRuntimeUnsubmittedInput {
            operation_id: operation.to_owned(),
            operation_revision: receipt.revision,
            thread_id: binding.thread_id.context("RUNTIME_THREAD_REQUIRED")?,
        }))
    }

    /// Cleanup is derived from the original private cancellation intent, never
    /// from a caller flag or an otherwise revoked execution permission.
    pub fn queued_cleanup(
        &self,
        context: &NativeIntegrationContext,
        operation: &str,
    ) -> Result<bool> {
        let binding = self.checked_binding(context, operation)?;
        Ok(binding.phase == RuntimePhase::CancelQueued
            && binding.cancel_request.is_some()
            && binding.acceptance.is_some())
    }
    pub(super) fn observe_thread_receipt(
        &mut self,
        binding: RuntimeBinding,
        result: &Value,
    ) -> Result<()> {
        let receipt: kcoder_app_protocol::ThreadCreationReadResult =
            serde_json::from_value(result.clone())?;
        let Some(receipt) = receipt.receipt else {
            return self
                .storage
                .unknown(binding, "RUNTIME_THREAD_RECEIPT_NOT_OBSERVED");
        };
        ensure!(
            !receipt.thread_id.is_empty()
                && receipt
                    .thread
                    .as_ref()
                    .is_none_or(|thread| thread.id == receipt.thread_id),
            "RUNTIME_NATIVE_IDENTITY_MISMATCH"
        );
        let mut binding = binding;
        ensure!(
            binding
                .thread_id
                .as_ref()
                .is_none_or(|id| id == &receipt.thread_id),
            "RUNTIME_NATIVE_IDENTITY_MISMATCH"
        );
        binding.thread_id = Some(receipt.thread_id);
        if receipt.status != kcoder_app_protocol::ThreadCreationStatus::Ready {
            return self
                .storage
                .unknown(binding, "RUNTIME_THREAD_STARTUP_UNCONFIRMED");
        }
        // Even a ready thread does not prove the original turn was submitted.
        binding.phase = RuntimePhase::RecoverTurnQueued;
        self.save_and_enqueue(binding)
    }
    pub(super) fn observe_turn_receipt(
        &mut self,
        binding: RuntimeBinding,
        result: &Value,
    ) -> Result<()> {
        use kcoder_app_protocol::TurnReceiptStatus;
        let result: kcoder_app_protocol::TurnReceiptReadResult =
            serde_json::from_value(result.clone())?;
        let Some(receipt) = result.receipt else {
            return self
                .storage
                .unknown(binding, "RUNTIME_TURN_RECEIPT_NOT_OBSERVED");
        };
        ensure!(
            receipt.thread_id == super::submission::required_thread(&binding)?
                && !receipt.turn_id.is_empty(),
            "RUNTIME_NATIVE_IDENTITY_MISMATCH"
        );
        if let Some(accepted) = &binding.acceptance {
            ensure!(
                accepted.turn_id.as_deref() == Some(receipt.turn_id.as_str())
                    && accepted.task_id.is_none(),
                "RUNTIME_NATIVE_IDENTITY_MISMATCH"
            );
        }
        let accepted = binding
            .acceptance
            .clone()
            .unwrap_or(IntegrationRuntimeAcceptance {
                thread_id: receipt.thread_id,
                turn_id: Some(receipt.turn_id),
                task_id: None,
                state: IntegrationTaskState::Running,
            });
        let mut binding = self.storage.accept(binding, accepted)?;
        self.track(&binding)?;
        binding.task_state = match receipt.status {
            TurnReceiptStatus::Running => IntegrationTaskState::Running,
            TurnReceiptStatus::Completed => IntegrationTaskState::Completed,
            TurnReceiptStatus::Failed => IntegrationTaskState::Failed,
            TurnReceiptStatus::Interrupted => IntegrationTaskState::Cancelled,
            TurnReceiptStatus::Unknown => IntegrationTaskState::OutcomeUnknown,
        };
        self.settle(binding)
    }

    /// Read a cancel receipt only for the exact original command.
    pub fn original_cancel_receipt(
        &self,
        context: &NativeIntegrationContext,
        request: &IntegrationRequest,
    ) -> Result<Option<IntegrationOperationReceipt>> {
        self.check(context)?;
        request.validate_method(IntegrationPort::Runtime, "cancelTask")?;
        context.validate_scope(&request.scope)?;
        self.storage
            .ledger
            .read_original(request, "P-RUNTIME", "cancelTask")
    }

    /// The owning pump refused this submission before queuing a stop.
    pub fn reject_unowned_cancel(
        &self,
        context: &NativeIntegrationContext,
        request: &IntegrationRequest,
    ) -> Result<IntegrationOperationReceipt> {
        if let Some(receipt) = self.original_cancel_receipt(context, request)? {
            return Ok(receipt);
        }
        let reference: IntegrationRuntimeReadTaskParams =
            serde_json::from_value(Value::Object(request.payload.clone()))?;
        let operation = self.operation_for_reference(context, &reference)?;
        ensure!(
            self.storage
                .read_accepted_operation(context, &operation)?
                .is_some(),
            "RUNTIME_ACCEPTANCE_UNCONFIRMED"
        );
        match self
            .storage
            .ledger
            .begin(request, "P-RUNTIME", "cancelTask", now()?)?
        {
            IntegrationOperationBegin::Existing(receipt) => Ok(receipt),
            IntegrationOperationBegin::Created(receipt) => self.storage.ledger.compare_and_swap(
                &receipt.operation_id,
                IntegrationOperationUpdate {
                    expected_revision: receipt.revision,
                    phase: IntegrationOperationPhase::Rejected,
                    entity_ref: None,
                    error: Some(safe_error(
                        "RUNTIME_OWNER_UNAVAILABLE",
                        IntegrationRecovery::ReconcileOriginal,
                    )),
                    runtime_acceptance: None,
                    observed_at_ms: now()?,
                },
            ),
        }
    }

    /// Root must authorize this new mutation. The exact accepted reference is
    /// checked against the original operation; a caller cannot cancel "latest".
    pub fn cancel_task(
        &mut self,
        context: &NativeIntegrationContext,
        original_operation: &str,
        request: &IntegrationRequest,
    ) -> Result<RuntimeSubmission> {
        self.check(context)?;
        request.validate_method(IntegrationPort::Runtime, "cancelTask")?;
        context.validate_scope(&request.scope)?;
        let reference: IntegrationRuntimeReadTaskParams =
            serde_json::from_value(Value::Object(request.payload.clone()))?;
        reference.validate()?;
        let mut binding = self
            .storage
            .bindings
            .get(original_operation)?
            .context("RUNTIME_BINDING_MISSING")?;
        let accepted = binding
            .acceptance
            .clone()
            .context("RUNTIME_ACCEPTANCE_UNCONFIRMED")?;
        ensure!(
            reference
                .thread_id
                .as_ref()
                .is_none_or(|id| id == &accepted.thread_id)
                && reference.turn_id == accepted.turn_id
                && reference.task_id == accepted.task_id,
            "RUNTIME_CANCEL_IDENTITY_MISMATCH"
        );
        binding = self.storage.accept(binding, accepted.clone())?;
        let operation = request
            .operation_id
            .clone()
            .context("RUNTIME_OPERATION_INVALID")?;
        if let Some(previous) = &binding.cancel_operation {
            ensure!(previous == &operation, "RUNTIME_CANCEL_CONFLICT");
            self.storage
                .ledger
                .begin(request, "P-RUNTIME", "cancelTask", now()?)?;
            return Ok(RuntimeSubmission::Unconfirmed);
        }
        ensure!(self.queue.len() < MAX_QUEUED, "RUNTIME_QUEUE_CAPACITY");
        if let IntegrationOperationBegin::Existing(_) =
            self.storage
                .ledger
                .begin(request, "P-RUNTIME", "cancelTask", now()?)?
        {
            return Ok(RuntimeSubmission::Unconfirmed);
        }
        self.storage
            .transition(&operation, IntegrationOperationPhase::Executing, None, None)?;
        binding.cancel_operation = Some(operation.clone());
        binding.cancel_request = Some(request.clone());
        if matches!(
            binding.task_state,
            IntegrationTaskState::Completed
                | IntegrationTaskState::Failed
                | IntegrationTaskState::Cancelled
        ) {
            self.storage.transition(
                &operation,
                IntegrationOperationPhase::Completed,
                None,
                None,
            )?;
            let revision = binding.revision;
            self.storage.bindings.save(binding, Some(revision))?;
            return Ok(RuntimeSubmission::Known(accepted));
        }
        self.storage.transition(
            original_operation,
            IntegrationOperationPhase::CancelRequested,
            None,
            None,
        )?;
        binding.phase = RuntimePhase::CancelQueued;
        self.save_and_enqueue(binding)?;
        Ok(RuntimeSubmission::Queued)
    }
}
