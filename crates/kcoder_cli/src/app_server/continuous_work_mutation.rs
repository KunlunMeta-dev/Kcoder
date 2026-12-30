//! Negotiated durable input acceptance and control submission against the
//! selected host's existing store. A recorded receipt is neither proof that a
//! later turn consumed the input nor that an owned resource actually settled.
use anyhow::{Context, Result, ensure};
use kcoder_app_protocol::continuous_work::{
    ContinuousWorkControlParams, ContinuousWorkControlResult, ContinuousWorkInputReadParams,
    ContinuousWorkInputReceiptView, ContinuousWorkInputResult, ContinuousWorkInputSubmitParams,
    method,
};
use kcoder_cli_storage::session_lease::NativeSessionLeaseWitness;
use kcoder_engine::QueryEngine;
use kcoder_host_transport::protocol_io::{error_response, send, success_response};
use kcoder_state::continuous_work::{
    ContinuousWorkStore, HostWorkScope, InputAdmission, WorkInputSource,
};
use kcoder_turn_lifecycle::{thread_history::thread_history_path, turn_attempts};
use kcoder_types::continuous_work::{
    WorkControlAction, WorkControlState, WorkInputKind, WorkInputReceipt, WorkRecord,
};
use kcoder_types::continuous_work::{WorkInputState, WorkOriginKind, WorkPhase};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use tokio::sync::{Semaphore, mpsc};
use tokio::task::JoinSet;

#[cfg(test)]
#[path = "continuous_work_mutation.test.rs"]
mod tests;

const CONNECTION_LIMIT: usize = 4;
static MUTATION_PERMITS: LazyLock<Arc<Semaphore>> = LazyLock::new(|| Arc::new(Semaphore::new(8)));

enum MutationRequest {
    Submit(ContinuousWorkInputSubmitParams),
    ReadInput(ContinuousWorkInputReadParams),
    Control(ContinuousWorkControlParams),
}

impl MutationRequest {
    /// The original thread is the only identity a host resolves a scope for; a
    /// caller never selects its own account, target or workspace.
    fn thread_id(&self) -> &str {
        match self {
            Self::Submit(params) => &params.thread_id,
            Self::ReadInput(params) => &params.thread_id,
            Self::Control(params) => &params.thread_id,
        }
    }
}

fn parse(method: &str, params: &Value) -> Result<MutationRequest> {
    match method {
        method::INPUT_SUBMIT => {
            let params: ContinuousWorkInputSubmitParams = serde_json::from_value(params.clone())?;
            params.validate().map_err(anyhow::Error::msg)?;
            ensure!(
                params.interaction.is_none() && params.retention.is_none(),
                "CONTINUOUS_WORK_INPUT_REFERENCE_UNSUPPORTED"
            );
            Ok(MutationRequest::Submit(params))
        }
        method::INPUT_READ => {
            let params: ContinuousWorkInputReadParams = serde_json::from_value(params.clone())?;
            params.validate().map_err(anyhow::Error::msg)?;
            Ok(MutationRequest::ReadInput(params))
        }
        method::CONTROL => {
            let params: ContinuousWorkControlParams = serde_json::from_value(params.clone())?;
            // Rejects an action/target mismatch and a zero expected revision.
            params.validate().map_err(anyhow::Error::msg)?;
            ensure!(
                matches!(
                    params.target,
                    kcoder_types::continuous_work::WorkControlTarget::Work {}
                ),
                "CONTINUOUS_WORK_CONTROL_TARGET_UNSUPPORTED"
            );
            Ok(MutationRequest::Control(params))
        }
        _ => anyhow::bail!("unsupported continuous work mutation"),
    }
}

/// Both draft mutation capabilities rest on the same preconditions as the
/// read-only capability: a persistent profile and a negotiated read. A client
/// that never negotiated reads must keep its own page-local queue.
pub fn negotiate(read_enabled: bool, requested: Option<&bool>) -> bool {
    continuous_work_mutation_dispatch_ready() && read_enabled && requested == Some(&true)
}

/// Legacy opt-ins promise the full attachment, answer and run-control surface.
/// Only the separately negotiated text and Work lifecycle subset is supported.
fn continuous_work_mutation_dispatch_ready() -> bool {
    false
}

pub fn pilot_enabled() -> bool {
    kcoder_host_transport::process::team_pilot_parent_matches()
}

type CancelResidentWork =
    dyn Fn(&WorkRecord, Option<&kcoder_state::continuous_work::ClaimReceipt>) + Send + Sync;

/// The app-server supplies the real, current resident owner. The RPC body
/// may identify it but cannot manufacture a lease, execution gate or token.
pub struct ResidentTarget {
    pub engine: QueryEngine,
    pub lease: NativeSessionLeaseWitness,
    pub connection_ended: tokio_util::sync::CancellationToken,
    pub activity_gate: Arc<tokio::sync::Mutex<()>>,
    pub accepting: Arc<AtomicBool>,
    pub running: Arc<AtomicBool>,
    pub capacity: kcoder_state::continuous_work::NativeInitialWorkCapacity,
    pub retain: Box<
        dyn Fn(kcoder_state::continuous_work::NativeInitialWorkOwner) -> Result<()> + Send + Sync,
    >,
    pub interactions_clear: Box<dyn Fn() -> bool + Send + Sync>,
    pub authorized: Box<dyn Fn() -> bool + Send + Sync>,
    pub wake: Box<dyn Fn() + Send + Sync>,
    pub cancel: Box<CancelResidentWork>,
}
impl ResidentTarget {
    pub fn verify(&self, thread_id: &str) -> Result<()> {
        ensure!(
            self.engine.session_id() == thread_id
                && !self.connection_ended.is_cancelled()
                && self.engine.is_independent_discovery_session()
                && self.accepting.load(Ordering::Acquire)
                && (self.authorized)(),
            "CONTINUOUS_WORK_OWNER_UNAVAILABLE"
        );
        self.lease
            .verify_target(&self.engine.session_lease_target())
    }
}

/// The negotiated gate for one method. Nothing is available before `initialize`
/// resolved the capability.
fn allowed(input: bool, control: bool, method: &str) -> bool {
    match method {
        method::INPUT_SUBMIT | method::INPUT_READ => input,
        method::CONTROL => control,
        _ => false,
    }
}

/// The original conversation binding, never a transient connection identity.
fn input_source(host: &HostWorkScope, thread_id: &str) -> WorkInputSource {
    WorkInputSource {
        kind: "work_text".into(),
        instance_id: host.scope().target_id.clone(),
        conversation_id: thread_id.to_owned(),
    }
}

/// A saved binding is an observation, so the original attempt must still be
/// verifiable on this host before any mutation is attributed to it. A record
/// outside this host's actual scope is simply not found.
pub(crate) fn observed_work(
    engine: &QueryEngine,
    host: &HostWorkScope,
    store: &ContinuousWorkStore,
    thread_id: &str,
    work_id: &str,
) -> Result<Option<WorkRecord>> {
    let Some(work) = store.read_work(host.scope(), work_id)? else {
        return Ok(None);
    };
    ensure!(
        work.origin.initial_attempt.thread_id == thread_id,
        "CONTINUOUS_WORK_THREAD_SCOPE_MISMATCH"
    );
    thread_history_path(engine, thread_id)?;
    ensure!(
        turn_attempts::records(engine, thread_id)?
            .iter()
            .any(|record| record.identity == work.origin.initial_attempt),
        "CONTINUOUS_WORK_ORIGINAL_ATTEMPT_UNAVAILABLE"
    );
    Ok(Some(work))
}

/// A busy target keeps the input durable but unconsumed. The store's own claim
/// is authoritative for the coordinated lane; a live turn is only observable
/// on the connection that owns it.
fn busy(
    store: &ContinuousWorkStore,
    host: &HostWorkScope,
    work_id: &str,
    live_turn: bool,
) -> Result<bool> {
    Ok(live_turn || store.active_claim(host.scope(), work_id)?.is_some())
}

fn input_view(
    host: &HostWorkScope,
    thread_id: String,
    receipt: WorkInputReceipt,
) -> Result<ContinuousWorkInputReceiptView> {
    receipt
        .validate_for_mutation(host.scope())
        .map_err(anyhow::Error::msg)?;
    Ok(ContinuousWorkInputReceiptView {
        thread_id,
        work_id: receipt.work.work_id,
        input_id: receipt.input_id,
        request_id: receipt.request_id,
        sequence: receipt.sequence,
        state: receipt.state,
        requirements_revision: receipt.requirements_revision,
        // Only an answer this host verified against its original question may
        // name an interaction; that adapter does not exist yet.
        interaction: None,
        // The store's own receipt never proves that a turn consumed the input.
        applied_turn_id: None,
    })
}

/// Persist one submitted requirement. The store owns idempotency: the same
/// `input_id` with the same payload reports its original receipt, and the same
/// `input_id` with different content is a stable conflict.
fn persist_submit(
    host: &HostWorkScope,
    store: &ContinuousWorkStore,
    _live_turn: bool,
    params: ContinuousWorkInputSubmitParams,
) -> Result<ContinuousWorkInputResult> {
    let text = params
        .text
        .clone()
        .context("CONTINUOUS_WORK_INPUT_INVALID")?;
    // A detached RPC does not own a turn, even on an idle target. It always
    // enters the ordered queue and the resident scheduler receives a wake-up.
    let source = input_source(host, &params.thread_id);
    let deliveries = store
        .accepted_deliveries(host.scope(), &params.work_id)?
        .context("CONTINUOUS_WORK_NOT_FOUND")?;
    let payload = json!({"text": text});
    let admitted = store.queue_input(
        host.scope(),
        &params.work_id,
        &source,
        params.expected_revision,
        &params.input_id,
        &params.request_id,
        WorkInputKind::Requirement,
        payload,
        Some(deliveries),
    )?;
    let receipt = match admitted {
        InputAdmission::Accepted(receipt) | InputAdmission::Existing(receipt) => receipt,
    };
    Ok(ContinuousWorkInputResult {
        receipt: Some(input_view(host, params.thread_id, receipt)?),
    })
}

fn submit_input(
    engine: &QueryEngine,
    host: &HostWorkScope,
    store: &ContinuousWorkStore,
    live_turn: bool,
    params: ContinuousWorkInputSubmitParams,
) -> Result<ContinuousWorkInputResult> {
    let work = observed_work(engine, host, store, &params.thread_id, &params.work_id)?
        .context("CONTINUOUS_WORK_NOT_FOUND")?;
    ensure!(
        work.origin.kind == WorkOriginKind::Foreground
            && work.linked_thread_ids.len() == 1
            && store
                .list_for_thread(host.scope(), &params.thread_id)?
                .len()
                == 1,
        "CONTINUOUS_WORK_SOURCE_UNAVAILABLE"
    );
    if !matches!(
        work.phase,
        WorkPhase::Pending | WorkPhase::Running | WorkPhase::Paused
    ) {
        ensure!(
            store
                .read_input(
                    host.scope(),
                    &params.work_id,
                    &input_source(host, &params.thread_id),
                    &params.input_id
                )?
                .is_some(),
            "CONTINUOUS_WORK_NEW_ACCEPTANCE_REQUIRED"
        );
    }
    // Retained attachments and answers to an original question need native
    // verification adapters this host does not have; fail closed instead of
    // persisting a reference whose original cannot be proven.
    ensure!(
        params.interaction.is_none() && params.retention.is_none(),
        "CONTINUOUS_WORK_INPUT_REFERENCE_UNSUPPORTED"
    );
    persist_submit(host, store, live_turn, params)
}

fn read_input(
    engine: &QueryEngine,
    host: &HostWorkScope,
    store: &ContinuousWorkStore,
    params: ContinuousWorkInputReadParams,
) -> Result<ContinuousWorkInputResult> {
    // Absence is an observation, not an error, and it never permits a replay
    // under a new input identity.
    if observed_work(engine, host, store, &params.thread_id, &params.work_id)?.is_none() {
        return Ok(ContinuousWorkInputResult { receipt: None });
    }
    let source = input_source(host, &params.thread_id);
    let Some(entry) =
        store.observe_input_receipt(host.scope(), &params.work_id, &source, &params.input_id)?
    else {
        return Ok(ContinuousWorkInputResult { receipt: None });
    };
    let mut view = input_view(host, params.thread_id, entry.receipt)?;
    if view.state == WorkInputState::Applied
        && let Some(applied) = entry.applied
        && applied.attempt.thread_id == view.thread_id
        && turn_attempts::records(engine, &view.thread_id)?
            .iter()
            .any(|attempt| attempt.identity == applied.attempt)
    {
        view.applied_turn_id = Some(applied.attempt.turn_id);
    }
    Ok(ContinuousWorkInputResult {
        receipt: Some(view),
    })
}

/// A recorded control intent is not a settled resource. This host settles only
/// the actions whose idle target is provable from the store's own facts, never
/// retries a native control, and reports anything it cannot prove as open.
fn persist_control(
    host: &HostWorkScope,
    store: &ContinuousWorkStore,
    live_turn: bool,
    params: ContinuousWorkControlParams,
) -> Result<ContinuousWorkControlResult> {
    let busy = busy(store, host, &params.work_id, live_turn)?;
    let mut receipt = store.control(
        host.scope(),
        &params.work_id,
        params.expected_revision,
        &params.request_id,
        params.action.into(),
        params.target.clone(),
    )?;
    // Pause/stop cannot settle while the work still has an owner. The store
    // rechecks that fence itself; a refusal leaves the intent accepted.
    if !busy
        && matches!(
            receipt.state,
            WorkControlState::Accepted | WorkControlState::Settling
        )
        && matches!(
            receipt.action,
            WorkControlAction::Pause | WorkControlAction::Stop | WorkControlAction::Resume
        )
    {
        match store.settle_control(
            host.scope(),
            &params.work_id,
            &receipt.request_id,
            receipt.control_epoch,
            WorkControlState::Settled,
        ) {
            Ok(settled) => receipt = settled,
            Err(error) => tracing::warn!(
                code = "CONTINUOUS_WORK_CONTROL_UNSETTLED",
                %error,
                "Continuous work control settlement is unconfirmed"
            ),
        }
    }
    // The store's original operation receipt is the only proof of the recorded
    // intent; when it disagrees the client must re-read before acting.
    let observed_state =
        match store.read_control(host.scope(), &params.work_id, &params.request_id)? {
            Some(observed)
                if observed.request_id == receipt.request_id
                    && observed.control_epoch == receipt.control_epoch
                    && observed.action == receipt.action
                    && observed.state == receipt.state =>
            {
                receipt.state
            }
            _ => WorkControlState::NeedsReconciliation,
        };
    let revision = store
        .read_work(host.scope(), &params.work_id)?
        .context("CONTINUOUS_WORK_NOT_FOUND")?
        .revision
        .revision;
    Ok(ContinuousWorkControlResult {
        work_id: params.work_id,
        request_id: receipt.request_id,
        action: receipt.action,
        target: receipt.target,
        revision,
        control_epoch: receipt.control_epoch,
        state: observed_state,
    })
}

fn submit_control(
    engine: &QueryEngine,
    host: &HostWorkScope,
    store: &ContinuousWorkStore,
    live_turn: bool,
    params: ContinuousWorkControlParams,
    target: &ResidentTarget,
) -> Result<ContinuousWorkControlResult> {
    let work = observed_work(engine, host, store, &params.thread_id, &params.work_id)?
        .context("CONTINUOUS_WORK_NOT_FOUND")?;
    ensure!(
        work.origin.kind == WorkOriginKind::Foreground && work.linked_thread_ids.len() == 1,
        "CONTINUOUS_WORK_SOURCE_UNAVAILABLE"
    );
    let _idle = (!live_turn)
        .then(|| engine.try_reserve_managed_work_idle())
        .flatten();
    let receipt = persist_control(host, store, _idle.is_none(), params)?;
    if receipt.action == WorkControlAction::Stop
        && receipt.state == WorkControlState::Accepted
        && let Some(current) = store.current_control(host.scope(), &receipt.work_id)?
        && current.request_id == receipt.request_id
        && current.control_epoch == receipt.control_epoch
        && current.state == WorkControlState::Accepted
    {
        let claim = store.active_claim(host.scope(), &receipt.work_id)?;
        (target.cancel)(&work, claim.as_ref());
    }
    Ok(receipt)
}

fn apply(
    engine: &QueryEngine,
    request: MutationRequest,
    principal: Option<String>,
    target: Option<&ResidentTarget>,
) -> Result<Value> {
    let writing = !matches!(request, MutationRequest::ReadInput(_));
    let thread_id = request.thread_id().to_owned();
    let guard = if writing {
        let resident = target.context("CONTINUOUS_WORK_RESIDENT_REQUIRED")?;
        let guard = resident.activity_gate.blocking_lock();
        resident.verify(&thread_id)?;
        Some(guard)
    } else {
        None
    };
    let live_turn = target.is_some_and(|owner| owner.running.load(Ordering::Acquire));
    let settings = engine
        .settings_persistence_path()
        .context("CONTINUOUS_WORK_PROFILE_UNAVAILABLE")?;
    let profile = settings
        .parent()
        .context("CONTINUOUS_WORK_PROFILE_UNAVAILABLE")?;
    let workspace = engine.state.cwd();
    let host = HostWorkScope::capture(profile, &workspace, principal.as_deref())?;
    let store = ContinuousWorkStore::open_existing(host.profile_path())?;
    let output = match request {
        MutationRequest::Submit(params) => {
            let store = store.context("CONTINUOUS_WORK_NOT_FOUND")?;
            serde_json::to_value(submit_input(engine, &host, &store, live_turn, params)?)?
        }
        MutationRequest::ReadInput(params) => {
            let result = match store.as_ref() {
                Some(store) => read_input(engine, &host, store, params)?,
                None => ContinuousWorkInputResult { receipt: None },
            };
            serde_json::to_value(result)?
        }
        MutationRequest::Control(params) => {
            let store = store.context("CONTINUOUS_WORK_NOT_FOUND")?;
            serde_json::to_value(submit_control(
                engine,
                &host,
                &store,
                live_turn,
                params,
                target.context("CONTINUOUS_WORK_RESIDENT_REQUIRED")?,
            )?)?
        }
    };
    host.verify()?;
    ensure!(
        engine.settings_persistence_path().as_ref() == Some(&settings)
            && engine.state.cwd() == workspace,
        "CONTINUOUS_WORK_SCOPE_CHANGED"
    );
    if let Some(owner) = target
        && writing
    {
        owner.verify(&thread_id)?;
        drop(guard);
        (owner.wake)();
    }
    Ok(output)
}

/// Only a bounded `CONTINUOUS_WORK_*` code may reach the client; anything else
/// becomes a generic message so no private host detail leaks.
fn error_message(error: &anyhow::Error) -> String {
    error
        .chain()
        .map(ToString::to_string)
        .find(|code| {
            code.len() <= 96
                && code.starts_with("CONTINUOUS_WORK_")
                && code
                    .bytes()
                    .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
        })
        .unwrap_or_else(|| "continuous work mutation unavailable".into())
}

pub struct MutationAccess<'a> {
    pub input: bool,
    pub control: bool,
    pub tasks: &'a mut JoinSet<()>,
}

pub async fn dispatch(
    method: &str,
    id: &Value,
    params: &Value,
    engine: &QueryEngine,
    resident: &(dyn Fn(&str) -> Option<ResidentTarget> + Sync),
    outbound: &mpsc::Sender<Value>,
    access: MutationAccess<'_>,
) -> Result<bool> {
    if !matches!(
        method,
        method::INPUT_SUBMIT | method::INPUT_READ | method::CONTROL
    ) {
        return Ok(false);
    }
    if !allowed(access.input, access.control, method) {
        send(
            outbound,
            error_response(
                id.clone(),
                -32601,
                "continuous work mutation was not negotiated",
            ),
        )
        .await?;
        return Ok(true);
    }
    let request = match parse(method, params) {
        Ok(request) => request,
        Err(_) => {
            send(
                outbound,
                error_response(id.clone(), -32602, "invalid continuous work mutation"),
            )
            .await?;
            return Ok(true);
        }
    };
    let principal = match std::env::var("KCODER_ACCOUNT_PRINCIPAL_ID") {
        Ok(value) => Some(value),
        Err(std::env::VarError::NotPresent) => None,
        Err(_) => {
            send(
                outbound,
                error_response(id.clone(), -32043, "continuous work mutation unavailable"),
            )
            .await?;
            return Ok(true);
        }
    };
    let target = if matches!(request, MutationRequest::ReadInput(_)) {
        None
    } else {
        resident(request.thread_id())
    };
    let permit = if access.tasks.len() < CONNECTION_LIMIT {
        MUTATION_PERMITS.clone().try_acquire_owned().ok()
    } else {
        None
    };
    let Some(permit) = permit else {
        send(
            outbound,
            error_response(id.clone(), -32043, "continuous work mutation busy"),
        )
        .await?;
        return Ok(true);
    };
    let engine = target
        .as_ref()
        .map(|owner| owner.engine.clone())
        .unwrap_or_else(|| engine.clone());
    let id = id.clone();
    let outbound = outbound.clone();
    access.tasks.spawn_blocking(move || {
        let _permit = permit;
        let response = match apply(&engine, request, principal, target.as_ref()) {
            Ok(value) => success_response(id, value),
            Err(error) => error_response(id, -32043, &error_message(&error)),
        };
        let _ = outbound.blocking_send(response);
    });
    Ok(true)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum IdleObservation {
    Idle,
    Queued,
    Busy,
}

/// A temporary resource holder may release without notifying this scheduler.
/// Retry only the observation, never a submission or a provider request.
#[derive(Default)]
pub struct IdleRecheck(u8);

impl IdleRecheck {
    pub fn next_delay(&mut self, observation: IdleObservation) -> Option<std::time::Duration> {
        if observation != IdleObservation::Busy {
            self.0 = 0;
            return None;
        }
        if self.0 >= 5 {
            return None;
        }
        let delay = std::time::Duration::from_millis(250 << self.0);
        self.0 += 1;
        Some(delay)
    }
}

/// Called only when a resident's own activity gate is held and no turn owns it.
/// A client reconnect merely observes the original receipt. A native claim or
/// a still-running child keeps a stop in progress until its real owner settles.
pub fn reconcile_idle(engine: &QueryEngine) -> Result<IdleObservation> {
    if !pilot_enabled() || !engine.is_independent_discovery_session() {
        return Ok(IdleObservation::Idle);
    }
    let settings = engine
        .settings_persistence_path()
        .context("CONTINUOUS_WORK_PROFILE_UNAVAILABLE")?;
    let profile = settings
        .parent()
        .context("CONTINUOUS_WORK_PROFILE_UNAVAILABLE")?;
    let principal = std::env::var_os("KCODER_ACCOUNT_PRINCIPAL_ID")
        .map(|p| {
            p.into_string()
                .map_err(|_| anyhow::anyhow!("CONTINUOUS_WORK_PRINCIPAL_INVALID"))
        })
        .transpose()?;
    let host = HostWorkScope::capture(profile, &engine.state.cwd(), principal.as_deref())?;
    let Some(store) = ContinuousWorkStore::open_existing(host.profile_path())? else {
        return Ok(IdleObservation::Idle);
    };
    let thread = engine.session_id();
    let bindings = store.list_for_thread(host.scope(), &thread)?;
    let [id] = bindings.as_slice() else {
        return Ok(IdleObservation::Idle);
    };
    let Some(work) = observed_work(engine, &host, &store, &thread, &id.work_id)? else {
        return Ok(IdleObservation::Idle);
    };
    if work.origin.kind != WorkOriginKind::Foreground || work.linked_thread_ids.len() != 1 {
        return Ok(IdleObservation::Idle);
    }
    host.verify()?;
    if let Some(owner) = store.active_claim(host.scope(), &id.work_id)? {
        let Some(_idle) = engine.try_reserve_managed_work_idle() else {
            return Ok(IdleObservation::Busy);
        };
        use crate::text_lease::{Recovery, release_abandoned};
        match release_abandoned(&host, &store, &id.work_id, &thread, &owner)? {
            Recovery::Unchanged => return Ok(IdleObservation::Idle),
            Recovery::Busy => return Ok(IdleObservation::Busy),
            Recovery::Released => {}
        }
    }
    if let Some(control) = store.current_control(host.scope(), &id.work_id)?
        && matches!(
            control.state,
            WorkControlState::Accepted | WorkControlState::Settling
        )
        && control.control_epoch == work.revision.control_epoch
        && matches!(
            control.target.known(),
            Some(kcoder_types::continuous_work::WorkControlTarget::Work {})
        )
        && matches!(
            control.action,
            WorkControlAction::Pause | WorkControlAction::Stop | WorkControlAction::Resume
        )
    {
        let Some(_idle) = engine.try_reserve_managed_work_idle() else {
            return Ok(IdleObservation::Busy);
        };
        store.settle_control(
            host.scope(),
            &id.work_id,
            &control.request_id,
            control.control_epoch,
            WorkControlState::Settled,
        )?;
    }
    let first = store
        .list_pending_inputs(host.scope(), &id.work_id, None)?
        .inputs
        .into_iter()
        .next();
    let Some(first) = first else {
        return Ok(IdleObservation::Idle);
    };
    if first.source != input_source(&host, &thread) {
        return Ok(IdleObservation::Idle);
    }
    if first.receipt.state == WorkInputState::Dispatched {
        // No surviving witness or current claim proves this request unstarted.
        store.mark_input_unconfirmed(
            host.scope(),
            &id.work_id,
            &first.source,
            &first.receipt.input_id,
            None,
        )?;
        return Ok(IdleObservation::Idle);
    }
    Ok(if first.receipt.state == WorkInputState::Queued {
        IdleObservation::Queued
    } else {
        IdleObservation::Idle
    })
}
