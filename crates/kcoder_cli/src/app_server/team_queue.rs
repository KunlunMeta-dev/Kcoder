//! Private workspace calls are consumed by the original connection owner.
//! The regular dispatcher remains responsible for admission, permissions,
//! turn receipts and cancellation. No serialized request can select this lane.
use super::*;
use crate::app_server::task_spawn::JoinSetExt as _;

const QUEUE_CAPACITY: usize = 16;
const EVENT_CAPACITY: usize = 64;

type Guard = Box<dyn FnOnce() -> Result<()> + Send>;
type Reply = oneshot::Sender<Result<Value>>;

struct Request {
    method: &'static str,
    params: Value,
    guard: Guard,
    reply: Reply,
    wake: Option<Arc<tokio::sync::Notify>>,
}

#[derive(Clone, Debug)]
pub(super) struct Sender(mpsc::Sender<Request>, Option<Arc<tokio::sync::Notify>>);

pub(super) struct Dispatch {
    pub method: &'static str,
    pub params: Value,
    pub id: Value,
    pub outbound: mpsc::Sender<Value>,
}

pub(super) struct Queue {
    receiver: mpsc::Receiver<Request>,
    ready: Option<Request>,
    routes: tokio::task::JoinSet<()>,
}

pub(super) fn channel() -> (Sender, Queue) {
    let (tx, receiver) = mpsc::channel(QUEUE_CAPACITY);
    (
        Sender(tx, None),
        Queue {
            receiver,
            ready: None,
            routes: tokio::task::JoinSet::new(),
        },
    )
}

impl Sender {
    pub(super) fn with_wake(mut self, trigger: Arc<tokio::sync::Notify>) -> Self {
        self.1 = Some(trigger);
        self
    }
    pub(super) async fn call(&self, method: &'static str, params: Value) -> Result<Value> {
        self.call_if(method, params, || Ok(())).await
    }

    pub(super) async fn call_if(
        &self,
        method: &'static str,
        params: Value,
        guard: impl FnOnce() -> Result<()> + Send + 'static,
    ) -> Result<Value> {
        ensure!(
            matches!(
                method,
                method::THREAD_START
                    | method::THREAD_RESUME
                    | method::THREAD_CREATION_READ
                    | "team/work/create"
                    | method::TURN_START
                    | method::TURN_INTERRUPT
                    | method::TURN_RECEIPT_READ
                    | kcoder_app_protocol::METHOD_THREAD_EXPERT
            ),
            "team_method_unavailable"
        );
        if method == method::TURN_INTERRUPT {
            ensure!(
                ["threadId", "turnId"]
                    .iter()
                    .all(|key| params[*key].as_str().is_some_and(|s| !s.is_empty())),
                "team_turn_required"
            );
        }
        let (reply, response) = oneshot::channel();
        self.0
            .send(Request {
                method,
                params,
                guard: Box::new(guard),
                wake: self.1.clone(),
                reply,
            })
            .await
            .map_err(|_| anyhow::anyhow!("team_host_closed"))?;
        response.await.context("team_call_unconfirmed")?
    }
}

impl Queue {
    pub(super) async fn receive(&mut self) {
        if self.ready.is_none() {
            self.ready = self.receiver.recv().await;
        }
    }

    pub(super) fn is_idle(&self) -> bool {
        self.ready.is_none() && self.receiver.is_empty()
    }

    pub(super) fn take(
        &mut self,
        public: &mpsc::Sender<Value>,
        authorized: bool,
    ) -> Option<Dispatch> {
        while self.routes.try_join_next().is_some() {}
        let Request {
            method,
            params,
            guard,
            reply,
            wake,
        } = self.ready.take()?;
        if reply.is_closed() || public.is_closed() || !authorized {
            return None;
        }
        // Evaluate the current run and controls after waiting in the queue.
        if let Err(error) = task_spawn::blocking(guard) {
            let _ = reply.send(Err(error));
            return None;
        }
        let id = Value::String(uuid::Uuid::new_v4().to_string());
        let (outbound, events) = mpsc::channel(EVENT_CAPACITY);
        let target = if method == method::TURN_START {
            params["threadId"].as_str().map(str::to_owned)
        } else {
            None
        };
        self.routes.spawn_shared(route(
            id.clone(),
            events,
            public.clone(),
            reply,
            wake,
            target,
        ));
        Some(Dispatch {
            method,
            params,
            id,
            outbound,
        })
    }

    pub(super) fn close(&mut self) {
        self.receiver.close();
        self.ready = None;
        while self.receiver.try_recv().is_ok() {}
    }

    pub(super) async fn finish(mut self) {
        self.close();
        // Shutdown of the owned runtimes normally drops every event source.
        // A retained observer must not keep the connection writer alive.
        if tokio::time::timeout(Duration::from_secs(1), async {
            while self.routes.join_next().await.is_some() {}
        })
        .await
        .is_err()
        {
            self.routes.shutdown().await;
        }
    }
}

// Only these two turn/start rejections precede registration, Hooks and
// durable submission. Never infer non-delivery from an arbitrary RPC error.
fn before_registration(error: &Value, thread: &str) -> bool {
    match error["code"].as_i64() {
        Some(TURN_ALREADY_RUNNING) => {
            error["message"].as_str()
                == Some(kcoder_runtime_driver::TURN_BUSY_BEFORE_REGISTRATION_MESSAGE)
        }
        Some(kcoder_app_protocol::THREAD_MAINTENANCE_BUSY) => serde_json::from_value::<
            kcoder_app_protocol::ThreadMaintenanceBusyErrorDataV1,
        >(error["data"].clone())
        .is_ok_and(|e| e.thread_id == thread),
        _ => false,
    }
}

// Engine pumps and interactive requests may outlive the initial response.
// Keep their original identities and delivery order, including after acceptance.
// Only a response on this private pipe can resolve its exact caller.
async fn route(
    id: Value,
    mut events: mpsc::Receiver<Value>,
    public: mpsc::Sender<Value>,
    reply: Reply,
    wake: Option<Arc<tokio::sync::Notify>>,
    turn_thread: Option<String>,
) {
    let mut reply = Some(reply);
    while let Some(mut frame) = events.recv().await {
        if frame.get("method").is_some_and(Value::is_string) {
            if frame["method"] == "turn/completed"
                && let Some(notify) = &wake
            {
                // No state is inferred from a notification. Its only effect
                // is to bring the next authoritative receipt read forward.
                notify.notify_one();
            }
            if public.send(frame).await.is_err() {
                break;
            }
        } else if frame.get("id") == Some(&id)
            && let Some(reply) = reply.take()
        {
            let response = match (frame.get("result"), frame.get("error")) {
                (Some(_), None) => Ok(frame["result"].take()),
                (None, Some(error))
                    if turn_thread
                        .as_deref()
                        .is_some_and(|thread| before_registration(error, thread)) =>
                {
                    Err(anyhow::anyhow!("team_turn_busy"))
                }
                (None, Some(error))
                    if error["code"] == -32087
                        && matches!(
                            error["data"]["kind"].as_str(),
                            Some(
                                "CHANNEL_ASSISTANT_VERSION_CHANGED"
                                    | "AGENT_TURN_CONFIGURATION_UNSUPPORTED"
                                    | "AGENT_DEFINITION_UNAVAILABLE"
                            )
                        ) =>
                {
                    Err(anyhow::anyhow!("team_expert_changed"))
                }
                (None, Some(error))
                    if matches!(
                        error.get("code").and_then(Value::as_i64),
                        Some(-32602..=-32600)
                    ) =>
                {
                    Err(anyhow::anyhow!("team_call_refused"))
                }
                _ => Err(anyhow::anyhow!("team_call_unconfirmed")),
            };
            let _ = reply.send(response);
        }
    }
}

#[cfg(test)]
#[path = "team_queue.test.rs"]
mod tests;
