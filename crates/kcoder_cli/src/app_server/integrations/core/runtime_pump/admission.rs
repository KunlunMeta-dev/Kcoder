use super::*;
use kcoder_types::diagnostic_cause::coded_error;
use std::sync::atomic::{AtomicU8, Ordering};

pub(crate) struct Admission {
    pub context: Arc<NativeIntegrationContext>,
    pub request: IntegrationRequest,
    pub prepared: PreparedRuntimeTask,
    pub authority: Arc<dyn NativeRuntimeAuthority>,
    pub reply: oneshot::Sender<IntegrationReply>,
}
pub(crate) enum Control {
    RpcConnection(Box<crate::app_server::rpc_connection::RpcRequest>),
    Accept(Box<Admission>),
    Request(Box<RuntimeControlRequest>),
}
pub(crate) struct RuntimeControlRequest {
    pub context: Arc<NativeIntegrationContext>,
    pub request: IntegrationRequest,
    pub method: RuntimeControlMethod,
    pub reply: oneshot::Sender<IntegrationReply>,
}
pub(crate) enum RuntimeControlMethod {
    ReadOperation,
    ReadTask,
    ObserveScheduledWorkflow {
        original_operation: String,
        engine: Arc<kcoder_engine::QueryEngine>,
    },
    CancelTask {
        recovery_engine: Option<Arc<kcoder_engine::QueryEngine>>,
    },
}
impl RuntimeControlMethod {
    fn wire(&self) -> &'static str {
        match self {
            Self::ReadOperation => "readOperation",
            Self::ReadTask | Self::ObserveScheduledWorkflow { .. } => "readTask",
            Self::CancelTask { .. } => "cancelTask",
        }
    }
}
pub(super) struct PendingReply {
    pub operation: String,
    pub request: IntegrationRequest,
    pub context: Arc<NativeIntegrationContext>,
    pub deadline: Instant,
    pub reply: oneshot::Sender<IntegrationReply>,
}

#[derive(Clone)]
pub(crate) struct NativeRuntimeClient {
    sender: kcoder_host_transport::control_sender::ControlSender<Control>,
    activity: Arc<AtomicU8>,
}

// Once this host has admitted any private control or multiplexed RPC, retain it.
// A successful idle commit and the very first submission must have one winner.
const UNUSED: u8 = 0;
const USED: u8 = 1;
const RETIRING: u8 = 2;

pub(in crate::app_server) struct IdleGate(Option<Arc<AtomicU8>>);
impl IdleGate {
    pub(in crate::app_server) fn commit(mut self) {
        self.0 = None;
    }
}
impl Drop for IdleGate {
    fn drop(&mut self) {
        if let Some(activity) = &self.0 {
            activity.store(UNUSED, Ordering::Release);
        }
    }
}
impl std::fmt::Debug for NativeRuntimeClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("NativeRuntimeClient { owner: connection }")
    }
}
impl NativeRuntimeClient {
    pub(super) fn new(sender: mpsc::Sender<Control>) -> Self {
        Self {
            sender: kcoder_host_transport::control_sender::ControlSender::new(sender),
            activity: Arc::default(),
        }
    }
    pub(in crate::app_server) fn reserve_unused(&self) -> Option<IdleGate> {
        self.activity
            .compare_exchange(UNUSED, RETIRING, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| IdleGate(Some(self.activity.clone())))
    }
    pub(super) fn submit(
        &self,
        control: Control,
    ) -> Result<(), mpsc::error::TrySendError<Control>> {
        if self
            .activity
            .compare_exchange(UNUSED, USED, Ordering::AcqRel, Ordering::Acquire)
            == Err(RETIRING)
        {
            return Err(mpsc::error::TrySendError::Closed(control));
        }
        self.sender.try_send(control)
    }
    /// Waiting here happens in the owned domain task, never in the main dispatch
    /// branch which must continue to drive commands, questions and approvals.
    pub(crate) async fn accept(
        &self,
        context: Arc<NativeIntegrationContext>,
        request: IntegrationRequest,
        prepared: PreparedRuntimeTask,
        authority: Arc<dyn NativeRuntimeAuthority>,
    ) -> Result<IntegrationReply> {
        request.validate_method(IntegrationPort::Runtime, "acceptTask")?;
        context.validate_scope(&request.scope)?;
        prepared.validate()?;
        eprintln!(
            "{}",
            serde_json::json!({"event":"native_runtime_ticket_stage","stage":"admission_verify"})
        );
        authority.verify_admission(&context, &request, &prepared)?;
        let (reply, response) = oneshot::channel();
        self.submit(Control::Accept(Box::new(Admission {
            context,
            request,
            prepared,
            authority,
            reply,
        })))
        .map_err(coded_error("RUNTIME_QUEUE_UNAVAILABLE"))?;
        eprintln!(
            "{}",
            serde_json::json!({"event":"native_runtime_ticket_stage","stage":"admission_queued"})
        );
        Self::wait_for_acceptance(response).await
    }

    pub(super) async fn wait_for_acceptance(
        response: oneshot::Receiver<IntegrationReply>,
    ) -> Result<IntegrationReply> {
        let result: Result<IntegrationReply> = response
            .await
            .map_err(|error| coded_error("RUNTIME_ACCEPTANCE_UNCONFIRMED")(error).into());
        eprintln!(
            "{}",
            serde_json::json!({"event":"native_runtime_ticket_stage","stage":"admission_reply","isError":result.is_err(),
                "replyStatus":result.as_ref().ok().map(|reply|&reply.status)})
        );
        #[cfg(test)]
        if let Ok(reply) = &result
            && let Some(error) = reply.error.as_ref()
        {
            eprintln!("CONTROLLED_RUNTIME_ADMISSION_CODE {}", error.code);
        }
        result
    }

    pub(crate) async fn read_operation(
        &self,
        context: Arc<NativeIntegrationContext>,
        request: IntegrationRequest,
    ) -> Result<IntegrationReply> {
        self.request(context, request, RuntimeControlMethod::ReadOperation)
            .await
    }
    pub(crate) async fn read_task(
        &self,
        context: Arc<NativeIntegrationContext>,
        request: IntegrationRequest,
    ) -> Result<IntegrationReply> {
        self.request(context, request, RuntimeControlMethod::ReadTask)
            .await
    }
    pub(crate) async fn observe_scheduled_workflow(
        &self,
        context: Arc<NativeIntegrationContext>,
        request: IntegrationRequest,
        original_operation: &str,
        engine: Arc<kcoder_engine::QueryEngine>,
    ) -> Result<IntegrationReply> {
        self.request(
            context,
            request,
            RuntimeControlMethod::ObserveScheduledWorkflow {
                original_operation: original_operation.to_owned(),
                engine,
            },
        )
        .await
    }
    #[cfg(test)]
    pub(crate) async fn cancel_task(
        &self,
        context: Arc<NativeIntegrationContext>,
        request: IntegrationRequest,
    ) -> Result<IntegrationReply> {
        self.request(
            context,
            request,
            RuntimeControlMethod::CancelTask {
                recovery_engine: None,
            },
        )
        .await
    }
    pub(crate) async fn cancel_scheduled_task(
        &self,
        context: Arc<NativeIntegrationContext>,
        request: IntegrationRequest,
        engine: Arc<kcoder_engine::QueryEngine>,
    ) -> Result<IntegrationReply> {
        self.request(
            context,
            request,
            RuntimeControlMethod::CancelTask {
                recovery_engine: Some(engine),
            },
        )
        .await
    }
    async fn request(
        &self,
        context: Arc<NativeIntegrationContext>,
        request: IntegrationRequest,
        method: RuntimeControlMethod,
    ) -> Result<IntegrationReply> {
        request.validate_method(IntegrationPort::Runtime, method.wire())?;
        context.validate_scope(&request.scope)?;
        let timeout = Duration::from_millis(request.timeout_ms);
        let (reply, response) = oneshot::channel();
        self.submit(Control::Request(Box::new(RuntimeControlRequest {
            context,
            request,
            method,
            reply,
        })))
        .map_err(coded_error("RUNTIME_QUEUE_UNAVAILABLE"))?;
        // A lost cancellation acknowledgment is reconciled through its original
        // operation; elapsed client wait is never proof the stop did not execute.
        tokio::time::timeout(timeout, response)
            .await
            .map_err(coded_error("RUNTIME_CONTROL_UNCONFIRMED"))?
            .map_err(|error| coded_error("RUNTIME_CONTROL_UNCONFIRMED")(error).into())
    }
}
