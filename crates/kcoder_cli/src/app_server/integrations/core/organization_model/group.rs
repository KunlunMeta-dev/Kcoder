//! Organization task slots for confirmed room calls, independent of ordinary turns.
use super::*;
use kcoder_engine::group_chat::native::{NativeGroupCall, NativeGroupModelRequest};
use kcoder_state::integrations::core::budgets::{BudgetActor, BudgetPhase, BudgetUnit};
use kcoder_types::integrations::core::{IntegrationEntityKind, IntegrationEntityRef};

const ACTOR: &str = "group_member";

impl OrganizationModelObserver {
    pub(super) fn reserve_group_model(
        &self,
        context: &NativeGroupModelRequest,
        request: &MessagesRequest,
    ) -> Result<Box<dyn NativeModelRequestLease>> {
        self.native.verify()?;
        let call = context.call();
        call.check_current()
            .map_err(|_| anyhow::anyhow!("ORGANIZATION_GROUP_CALL_CHANGED"))?;
        self.verify_group_workspace(call)?;
        let model = context.configuration();
        ensure!(
            request.suppress_debug_capture
                && request.debug_session_id.is_none()
                && request.model == call.start().model_selection.model
                && model.model_id == request.model
                && model.provider_id.as_deref()
                    == Some(call.start().model_selection.provider.as_str()),
            "ORGANIZATION_GROUP_MODEL_CHANGED"
        );
        validate_model_input(model)?;
        let endpoint = context
            .provider()
            .endpoint()
            .context("ORGANIZATION_MODEL_ENDPOINT_REQUIRED")?;
        self.native
            .authorize_organization_model(model, endpoint, context.request_id())?;
        let task = group_task(call)?;
        self.reserve_authorized(
            request,
            task,
            ModelAdmission {
                model: model.clone(),
                endpoint: endpoint.to_owned(),
                request_id: context.request_id(),
                actor: ACTOR,
                timeout_secs: context.provider().request_timeout_secs(),
                deadline: context.bid_deadline(),
            },
            |task| {
                self.activate_group_slot(task)?;
                call.check_current()
                    .map_err(|_| anyhow::anyhow!("ORGANIZATION_GROUP_CALL_CHANGED"))
            },
        )
    }

    pub(super) fn observe_group_end(&self, call: &NativeGroupCall) -> Result<()> {
        self.verify_group_workspace(call)?;
        let terminal = call
            .terminal_receipt()
            .map_err(|_| anyhow::anyhow!("ORGANIZATION_GROUP_TERMINAL_UNAVAILABLE"))?
            .context("ORGANIZATION_GROUP_TERMINAL_REQUIRED")?;
        let task = group_task(call)?;
        let current = self.native.organization_budget_request(
            &task.operation,
            json!({
                "kind":"read", "reservation_id":task.slot,
            }),
        )?;
        if current.is_null() {
            return Ok(());
        }
        let current = receipt(current)?;
        verify_group_slot(&task, &current)?;
        if current.execution_confirmed_terminal {
            return Ok(());
        }
        let closed = self.native.organization_budget_request(
            &task.operation,
            json!({
                "kind":"calls_closed", "reservation_id":task.slot,
            }),
        )?;
        if closed["closed"] != true {
            // Actual dispatch or usage remains unresolved. Retain the original
            // slot and child reservations for budget reconciliation.
            return Ok(());
        }
        self.native.organization_budget_request(&task.operation, json!({
            "kind":"observe","reservation_id":task.slot,"expected_revision":current.revision,
            "update_id":"group-call-terminal","coverage":"complete","usage":BudgetCharge::zero(),
            "terminal":{"receiptId":format!("group-end-{}", terminal.identity.sequence()),
                "receiptSha256":terminal.identity.sha256(),"kind":"completed"},
        }))?;
        Ok(())
    }

    fn verify_group_workspace(&self, call: &NativeGroupCall) -> Result<()> {
        ensure!(
            self.native.workspace_path()? == call.parent_state().cwd(),
            "ORGANIZATION_GROUP_WORKSPACE_CHANGED"
        );
        Ok(())
    }

    fn activate_group_slot(&self, task: &TaskFacts) -> Result<()> {
        let reserved = receipt(self.native.organization_budget_request(&task.operation, json!({
            "kind":"reserve","reservation_id":task.slot,"operation_id":task.operation,"unit":"task_slot",
            "task":{"rootOperationId":task.operation,"rootTask":task.task,"actor":ACTOR,
                "actorAttemptId":task.receipt_id,"parentReservationId":null},
            "estimate":BudgetCharge::zero(),
        }))?)?;
        verify_group_slot(task, &reserved)?;
        ensure!(
            !reserved.execution_confirmed_terminal,
            "ORGANIZATION_GROUP_SLOT_TERMINAL"
        );
        if reserved.phase == BudgetPhase::Reserved {
            let active = receipt(self.native.organization_budget_request(&task.operation, json!({
                "kind":"dispatch","reservation_id":task.slot,"expected_revision":reserved.revision,
            }))?)?;
            verify_group_slot(task, &active)?;
            ensure!(
                active.phase == BudgetPhase::Dispatched && !active.execution_confirmed_terminal,
                "ORGANIZATION_GROUP_SLOT_TERMINAL"
            );
        }
        Ok(())
    }
}

fn group_task(call: &NativeGroupCall) -> Result<TaskFacts> {
    let operation = format!(
        "org-group-{}",
        digest(&(
            call.room(),
            &call.room_receipt().identity,
            &call.receipt().identity,
            &call.start().call_id,
        ))?
    );
    let accepted_sha256 = call.receipt().identity.sha256().to_owned();
    Ok(TaskFacts {
        slot: format!("slot-{operation}"),
        task: IntegrationEntityRef {
            kind: IntegrationEntityKind::Task,
            id: call.start().call_id.as_str().to_owned(),
            revision: Some(accepted_sha256.clone()),
        },
        receipt_id: format!("group-start-{}", call.receipt().identity.sequence()),
        accepted_sha256,
        operation,
    })
}

fn verify_group_slot(task: &TaskFacts, receipt: &BudgetReservationReceipt) -> Result<()> {
    ensure!(
        receipt.unit == BudgetUnit::TaskSlot
            && receipt.operation_id == task.operation
            && receipt.task.root_operation_id == task.operation
            && receipt.task.root_task.as_ref() == Some(&task.task)
            && receipt.task.actor == BudgetActor::GroupMember
            && receipt.task.actor_attempt_id == task.receipt_id,
        "ORGANIZATION_GROUP_SLOT_CHANGED"
    );
    Ok(())
}
