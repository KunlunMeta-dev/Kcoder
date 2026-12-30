//! Room-local Native escrow. The event log still owns progression and member outcomes.

use super::native::{NativeGroupCall, NativeGroupModelRequest};
use crate::{native_model_requests::*, usage::UsageAccumulator};
use anyhow::{Context, Result, ensure};
use kcoder_config::PrivateDirectory;
use kcoder_state::{
    group_chat::{GroupEventIdentity, GroupProjection, GroupSessionLease},
    integrations::core::budgets::*,
};
use kcoder_types::{
    MessagesRequest, Usage,
    group_chat::{GroupBudget, GroupPhase, GroupRoomId},
    integrations::core::{IntegrationEntityKind, IntegrationEntityRef, IntegrationScope},
};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsStr,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Instant, SystemTime, UNIX_EPOCH},
};

type VerifyNative = Arc<dyn Fn() -> Result<()> + Send + Sync>;
const LEDGER_DIRECTORY: &str = "native-budget";
const POLICY_ID: &str = "group-room-tokens";

#[cfg(test)]
mod tests;

pub(super) fn open(
    lease: &GroupSessionLease,
    projection: &GroupProjection,
    scope: &IntegrationScope,
    verify_native: impl Fn() -> Result<()> + Send + Sync + 'static,
) -> Result<Arc<dyn NativeModelRequestObserver>> {
    verify_native()?;
    lease.verify()?;
    ensure!(
        scope.organization_id.is_none(),
        "personal group meter requires a personal Native account"
    );
    let workspace = scope
        .workspace_id
        .as_ref()
        .context("group Native workspace required")?
        .clone();
    let room = projection
        .room()
        .context("group room is missing")?
        .room_id
        .clone();
    let creation = lease
        .confirmed_receipt(1)?
        .context("group creation receipt missing")?
        .identity;
    let directory = PrivateDirectory::open_existing(&lease.session_directory().join("group"))?;
    let leaf = OsStr::new(LEDGER_DIRECTORY);
    let store = match NativeBudgetStore::open_in(&directory, leaf, scope)? {
        Some(store) => store,
        None => {
            ensure!(
                projection.calls().next().is_none(),
                "original Native group budget ledger is missing"
            );
            NativeBudgetStore::create_in(&directory, leaf, scope)?
        }
    };
    let principal = NativeBudgetPrincipal::from_native_facts(
        scope.account_id.clone(),
        None,
        Some(workspace.clone()),
        None,
    )?;
    verify_native()?;
    lease.verify()?;
    Ok(Arc::new(PersonalGroupMeter {
        store: Arc::new(store),
        principal,
        workspace,
        room,
        creation,
        directory: lease.session_directory().to_path_buf(),
        verify_native: Arc::new(verify_native),
        admission: Arc::new(Mutex::new(())),
    }))
}

struct PersonalGroupMeter {
    store: Arc<NativeBudgetStore>,
    principal: NativeBudgetPrincipal,
    workspace: String,
    room: GroupRoomId,
    creation: GroupEventIdentity,
    directory: PathBuf,
    verify_native: VerifyNative,
    admission: Arc<Mutex<()>>,
}

struct GroupTask {
    slot: String,
    link: BudgetTaskLink,
    binding: NativeBudgetTaskBinding,
}

impl PersonalGroupMeter {
    fn task(&self, call: &NativeGroupCall) -> Result<GroupTask> {
        ensure!(
            call.room() == &self.room
                && call.room_receipt().identity == self.creation
                && call.session_directory() == self.directory,
            "Native group budget origin changed"
        );
        let hash = digest(&(&self.creation, &call.receipt().identity))?;
        let operation = format!("personal-group-{hash}");
        let task = IntegrationEntityRef {
            kind: IntegrationEntityKind::Task,
            id: call.start().call_id.as_str().to_owned(),
            revision: Some(call.receipt().identity.sha256().to_owned()),
        };
        let attempt = format!("group-start-{}", call.receipt().identity.sequence());
        let binding = NativeBudgetTaskBinding::from_authoritative_receipt(
            operation.clone(),
            task.clone(),
            attempt.clone(),
            call.receipt().identity.sha256().to_owned(),
        )?;
        Ok(GroupTask {
            slot: format!("slot-{hash}"),
            link: BudgetTaskLink {
                root_operation_id: operation,
                root_task: Some(task),
                actor: BudgetActor::GroupMember,
                actor_attempt_id: attempt,
                parent_reservation_id: None,
            },
            binding,
        })
    }

    fn policy(&self, budget: GroupBudget) -> Result<NativeBudgetPolicy> {
        // Each room has its own ledger, and a room never gains or loses a token limit, so
        // an unlimited room keeps version 1 while a limited one grows with its limit.
        let (version, revision) = match budget.total_tokens {
            Some(limit) => (limit, format!("room-tokens-{limit}")),
            None => (1, "room-tokens-unlimited".to_owned()),
        };
        NativeBudgetPolicy::from_native_config(NativeBudgetPolicyDefinition {
            id: POLICY_ID.into(),
            version,
            revision,
            scope: BudgetScope::Workspace(self.workspace.clone()),
            window: BudgetWindow {
                id: "room-lifetime".into(),
                starts_at_ms: 0,
                ends_at_ms: u64::MAX,
            },
            limits: BudgetLimits {
                tokens: budget.total_tokens,
                ..Default::default()
            },
            currency: None,
        })
    }

    fn reserve_call(
        &self,
        context: &NativeGroupModelRequest,
        request: &MessagesRequest,
    ) -> Result<PersonalCallLease> {
        let _guard = self
            .admission
            .lock()
            .map_err(|_| anyhow::anyhow!("group budget admission unavailable"))?;
        (self.verify_native)()?;
        let call = context.call();
        let task = self.task(call)?;
        let (budget, phase) = call
            .budget_facts()
            .map_err(|_| anyhow::anyhow!("group budget facts changed"))?;
        let configuration = context.configuration();
        ensure!(
            request.suppress_debug_capture
                && request.debug_session_id.is_none()
                && request.model == call.start().model_selection.model
                && configuration.provider_id.as_deref()
                    == Some(call.start().model_selection.provider.as_str()),
            "Native group model changed"
        );
        let output = match context.unbounded_output_reservation() {
            Some(window) => window,
            None => effective_output_limit(configuration, request)?,
        };
        let tokens = reservation_input(request)?
            .checked_add(u64::from(output))
            .context("group budget overflow")?;
        let now = Instant::now();
        let run_millis = u64::try_from(
            context
                .deadline()
                .saturating_duration_since(now)
                .as_millis(),
        )?;
        ensure!(run_millis > 0, "group model deadline reached");
        let policies = [self.policy(budget)?];
        if let (Some(limit), Some(closing)) = (budget.total_tokens, budget.closing_reserve_tokens())
            && matches!(
                phase,
                GroupPhase::Proposing | GroupPhase::Reviewing | GroupPhase::Discussing
            )
        {
            let charged = self
                .store
                .observe_policy(&policies[0])?
                .map_or(0, |window| window.charged.tokens);
            ensure!(
                tokens <= limit.saturating_sub(closing).saturating_sub(charged),
                "BUDGET_EXHAUSTED"
            );
        }
        let slot = NativeBudgetRequest {
            reservation_id: task.slot.clone(),
            operation_id: task.link.root_operation_id.clone(),
            principal: self.principal.clone(),
            unit: BudgetUnit::TaskSlot,
            task: task.link.clone(),
            estimate: BudgetCharge::zero(),
        };
        let request_id = context.request_id().to_owned();
        let reservation_id = format!("model-{}", digest(&(&task.slot, &request_id))?);
        let BudgetReservationResult::Created(reserved) = self.store.reserve_original_group_model(
            &slot,
            &task.binding,
            &NativeBudgetRequest {
                reservation_id: reservation_id.clone(),
                operation_id: request_id.clone(),
                principal: self.principal.clone(),
                unit: BudgetUnit::ModelCall,
                task: BudgetTaskLink {
                    actor_attempt_id: request_id,
                    parent_reservation_id: Some(task.slot),
                    ..task.link
                },
                estimate: BudgetCharge {
                    tokens,
                    model_calls: 1,
                    run_millis,
                    cost_micros: None,
                },
            },
            &policies,
            now_ms()?,
        )?
        else {
            anyhow::bail!("group model request already reserved");
        };
        // A failure here leaves the exact original reservation. The request is
        // never dispatched by a later replay of the same identity.
        (self.verify_native)()?;
        call.check_current()
            .map_err(|_| anyhow::anyhow!("group call changed before dispatch"))?;
        let BudgetDispatchResult::Fresh(receipt) =
            self.store
                .mark_dispatched(&reservation_id, reserved.revision, &policies, now_ms()?)?
        else {
            anyhow::bail!("group model request already dispatched");
        };
        Ok(PersonalCallLease {
            store: self.store.clone(),
            admission: self.admission.clone(),
            verify_native: self.verify_native.clone(),
            receipt,
            started: now,
            deadline: context.bid_deadline(),
            usage: None,
            updates: 0,
        })
    }

    fn settle_parent(&self, call: &NativeGroupCall) -> Result<()> {
        let _guard = self
            .admission
            .lock()
            .map_err(|_| anyhow::anyhow!("group budget settlement unavailable"))?;
        let task = self.task(call)?;
        let Some(slot) = self
            .store
            .read_reservation_for_principal(&task.slot, &self.principal)?
        else {
            return Ok(());
        };
        ensure!(
            slot.task == task.link && slot.unit == BudgetUnit::TaskSlot,
            "group budget task changed"
        );
        if slot.execution_confirmed_terminal
            || !self
                .store
                .original_task_calls_closed(&task.slot, &self.principal)?
        {
            return Ok(());
        }
        let receipt = call
            .terminal_receipt()
            .map_err(|_| anyhow::anyhow!("group terminal receipt unavailable"))?
            .context("group terminal receipt missing")?;
        let terminal = NativeBudgetTerminal::from_authoritative_receipt(
            slot.operation_id,
            slot.task.root_task,
            slot.task.actor_attempt_id,
            format!("group-end-{}", receipt.identity.sequence()),
            receipt.identity.sha256().to_owned(),
            BudgetTerminalKind::Completed,
        )?;
        self.store.record_usage(
            &task.slot,
            slot.revision,
            "group-call-terminal",
            &NativeBudgetUsage {
                coverage: BudgetUsageCoverage::Complete,
                known: BudgetCharge::zero(),
            },
            Some(&terminal),
            now_ms()?,
        )?;
        Ok(())
    }
}

impl NativeModelRequestObserver for PersonalGroupMeter {
    fn supports_unbounded_group_output(&self) -> bool {
        true
    }
    fn reserve(
        &self,
        _: &NativeModelRequestContext,
        _: &MessagesRequest,
    ) -> Result<Box<dyn NativeModelRequestLease>, NativeModelRequestError> {
        Err(NativeModelRequestError::Denied)
    }

    fn reserve_group(
        &self,
        context: &NativeGroupModelRequest,
        request: &MessagesRequest,
    ) -> Result<Box<dyn NativeModelRequestLease>, NativeModelRequestError> {
        self.reserve_call(context, request)
            .map(|lease| Box::new(lease) as Box<dyn NativeModelRequestLease>)
            .map_err(|_| NativeModelRequestError::Unavailable)
    }

    fn observe_group_terminal(
        &self,
        call: &NativeGroupCall,
    ) -> Result<(), NativeModelRequestError> {
        self.settle_parent(call)
            .map_err(|_| NativeModelRequestError::Unavailable)
    }
}

struct PersonalCallLease {
    store: Arc<NativeBudgetStore>,
    admission: Arc<Mutex<()>>,
    verify_native: VerifyNative,
    receipt: BudgetReservationReceipt,
    started: Instant,
    deadline: Option<Instant>,
    usage: Option<Usage>,
    updates: u32,
}

impl PersonalCallLease {
    fn merge(&mut self, usage: &Usage) {
        if let Some(current) = &mut self.usage {
            current.merge_stream_update(usage);
        } else {
            self.usage = Some(usage.clone());
        }
    }

    fn write(
        &mut self,
        coverage: BudgetUsageCoverage,
        dispatched: bool,
        terminal: Option<NativeBudgetTerminal>,
    ) -> Result<()> {
        // Share the room's admission gate so concurrent calls cannot collide
        // with the ledger's fail-closed cross-process mutation lock.
        let _guard = self
            .admission
            .lock()
            .map_err(|_| anyhow::anyhow!("group budget usage unavailable"))?;
        let known = if dispatched {
            BudgetCharge {
                tokens: self.usage.as_ref().map_or(0, UsageAccumulator::usage_total),
                model_calls: 1,
                run_millis: u64::try_from(self.started.elapsed().as_millis())?,
                cost_micros: None,
            }
        } else {
            BudgetCharge::zero()
        };
        self.receipt = self.store.record_usage(
            &self.receipt.reservation_id,
            self.receipt.revision,
            &format!("usage-{}", self.updates),
            &NativeBudgetUsage { coverage, known },
            terminal.as_ref(),
            now_ms()?,
        )?;
        self.updates += 1;
        Ok(())
    }

    fn finish_call(&mut self, settlement: NativeModelRequestSettlement) -> Result<()> {
        if let Some(usage) = settlement.usage.as_ref() {
            self.merge(usage);
        }
        let stopped = settlement.end == NativeModelRequestEnd::MessageStop;
        let dispatched = settlement.request_dispatched;
        let complete = !dispatched
            || stopped
                && settlement.usage_from_delta
                && self.usage.as_ref().is_some_and(|usage| {
                    usage.total_tokens.is_some()
                        || usage.input_tokens > 0
                        || usage.cache_read_input_tokens.unwrap_or(0) > 0
                        || usage.cache_creation_input_tokens.unwrap_or(0) > 0
                });
        let coverage = if complete {
            BudgetUsageCoverage::Complete
        } else if self.usage.is_some() {
            BudgetUsageCoverage::Partial
        } else {
            BudgetUsageCoverage::Unreported
        };
        let terminal = if !dispatched || stopped {
            Some(NativeBudgetTerminal::from_authoritative_receipt(
                self.receipt.operation_id.clone(),
                self.receipt.task.root_task.clone(),
                self.receipt.task.actor_attempt_id.clone(),
                format!("end-{}", self.receipt.reservation_id),
                digest(&(&self.receipt.reservation_id, dispatched, stopped))?,
                if dispatched {
                    BudgetTerminalKind::Completed
                } else {
                    BudgetTerminalKind::VerifiedNotStarted
                },
            )?)
        } else {
            None
        };
        self.write(coverage, dispatched, terminal)
    }
}

impl NativeModelRequestLease for PersonalCallLease {
    fn record_usage(&mut self, usage: &Usage) -> Result<(), NativeModelRequestError> {
        if self.updates >= 62 {
            return Err(NativeModelRequestError::Unavailable);
        }
        self.merge(usage);
        self.write(BudgetUsageCoverage::Partial, true, None)
            .map_err(|_| NativeModelRequestError::Unavailable)
    }

    fn check_current(&self) -> Result<(), NativeModelRequestError> {
        (self.verify_native)().map_err(|_| NativeModelRequestError::Denied)?;
        self.store
            .storage_directory_identity()
            .map_err(|_| NativeModelRequestError::Unavailable)?;
        Ok(())
    }

    fn deadline(&self) -> Option<Instant> {
        self.deadline
    }

    fn finish(
        mut self: Box<Self>,
        settlement: NativeModelRequestSettlement,
    ) -> Result<(), NativeModelRequestError> {
        self.finish_call(settlement)
            .map_err(|_| NativeModelRequestError::Unavailable)
    }
}

fn now_ms() -> Result<u64> {
    Ok(u64::try_from(
        SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis(),
    )?)
}

fn digest(value: &impl serde::Serialize) -> Result<String> {
    Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(value)?)))
}
