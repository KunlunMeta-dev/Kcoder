//! A single prepared value per connection. No queue, cross-owner sharing or
//! implicit retry. The process owner drops with the value on every unused path.
use std::{future::Future, sync::Mutex, time::Duration};
use tokio::sync::oneshot;

struct Pending<T> {
    claim: oneshot::Sender<oneshot::Sender<T>>,
    task: tokio::task::JoinHandle<()>,
}

pub struct DesktopPrewarmSlot<T>(Mutex<Option<Pending<T>>>);

impl<T> Default for DesktopPrewarmSlot<T> {
    fn default() -> Self {
        Self(Mutex::new(None))
    }
}

struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl<T: Send + 'static> DesktopPrewarmSlot<T> {
    /// With no idle limit the prepared value still belongs to this slot.
    /// Dropping the slot closes the claim sender and releases the value.
    pub fn schedule(
        &self,
        prepare: impl Future<Output = Option<T>> + Send + 'static,
        startup_limit: Duration,
        idle_limit: Option<Duration>,
    ) {
        let Ok(mut slot) = self.0.lock() else { return };
        if slot
            .as_ref()
            .is_some_and(|pending| !pending.task.is_finished())
        {
            return;
        }
        let (claim, mut requested) = oneshot::channel::<oneshot::Sender<T>>();
        let task = tokio::spawn(async move {
            let setup = tokio::time::timeout(startup_limit, prepare);
            tokio::pin!(setup);
            // Never detach a warming child when its connection disappears.
            let (candidate, consumer) = tokio::select! {
                request = &mut requested => {
                    let Ok(consumer) = request else { return };
                    (setup.await, Some(consumer))
                }
                result = &mut setup => (result, None),
            };
            let Ok(Some(candidate)) = candidate else {
                return;
            };
            let consumer = match (consumer, idle_limit) {
                (Some(consumer), _) => Some(consumer),
                (None, Some(limit)) => tokio::time::timeout(limit, requested)
                    .await
                    .ok()
                    .and_then(Result::ok),
                (None, None) => requested.await.ok(),
            };
            if let Some(consumer) = consumer {
                let _ = consumer.send(candidate);
            }
        });
        *slot = Some(Pending { claim, task });
    }

    pub async fn claim(&self) -> Option<T> {
        let pending = self.0.lock().ok()?.take()?;
        let (send, receive) = oneshot::channel();
        pending.claim.send(send).ok()?;
        let _owner = AbortOnDrop(pending.task);
        receive.await.ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tokio::task::yield_now;

    const LIMIT: Duration = Duration::from_secs(3);

    #[tokio::test]
    async fn waits_for_one_setup_and_never_reuses_a_claimed_worker() {
        let slot = Arc::new(DesktopPrewarmSlot::default());
        let (release, ready) = oneshot::channel();
        slot.schedule(async { ready.await.ok() }, LIMIT, Some(LIMIT));
        slot.schedule(async { panic!("duplicate setup") }, LIMIT, Some(LIMIT));
        let first = {
            let slot = slot.clone();
            tokio::spawn(async move { slot.claim().await })
        };
        yield_now().await;
        assert_eq!(slot.claim().await, None);
        release.send(8).unwrap();
        assert_eq!(first.await.unwrap(), Some(8));
        slot.schedule(async { Some(9) }, LIMIT, Some(LIMIT));
        assert_eq!(slot.claim().await, Some(9));
    }

    #[tokio::test(start_paused = true)]
    async fn idle_expiry_and_connection_close_release_owned_resources() {
        for expire in [false, true] {
            let slot = DesktopPrewarmSlot::default();
            let (held, released) = oneshot::channel::<()>();
            slot.schedule(async { Some(held) }, LIMIT, Some(LIMIT));
            yield_now().await;
            if expire {
                tokio::time::advance(LIMIT * 2).await;
                yield_now().await;
                assert!(slot.claim().await.is_none());
            }
            drop(slot);
            assert!(released.await.is_err());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn default_slot_survives_idle_without_relaunch_and_is_owned_until_close() {
        let slot = DesktopPrewarmSlot::default();
        let (held, released) = oneshot::channel::<()>();
        slot.schedule(async { Some(held) }, LIMIT, None);
        yield_now().await;
        tokio::time::advance(Duration::from_secs(3600)).await;
        yield_now().await;
        slot.schedule(async { panic!("must not relaunch") }, LIMIT, None);
        let worker = slot.claim().await.unwrap();
        assert!(slot.claim().await.is_none());
        worker.send(()).unwrap();
        released.await.unwrap();

        let (held, released) = oneshot::channel::<()>();
        slot.schedule(async { Some(held) }, LIMIT, None);
        yield_now().await;
        drop(slot);
        assert!(released.await.is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn stalled_setup_and_cancelled_claim_drop_the_inert_child() {
        for abort in [false, true] {
            let slot = DesktopPrewarmSlot::default();
            let (held, released) = oneshot::channel::<()>();
            slot.schedule(
                async move {
                    let _held = held;
                    std::future::pending::<Option<()>>().await
                },
                LIMIT,
                Some(LIMIT),
            );
            let claim = tokio::spawn(async move { slot.claim().await });
            yield_now().await;
            if abort {
                claim.abort();
                assert!(claim.await.unwrap_err().is_cancelled());
            } else {
                assert!(claim.await.unwrap().is_none());
            }
            assert!(released.await.is_err());
        }
    }
}
