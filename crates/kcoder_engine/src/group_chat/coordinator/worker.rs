//! Independently scheduled member work remains owned by the room's join future.
use std::future::Future;
use tokio_util::task::AbortOnDropHandle;

pub(super) fn spawn<T: Send + 'static>(
    future: impl Future<Output = T> + Send + 'static,
) -> impl Future<Output = T> + Send {
    // Admission and the CallStarted commit happen before this function is called.
    // Polling the room actor must not perform synchronous member preparation.
    let worker = AbortOnDropHandle::new(tokio::spawn(future));
    async move {
        match worker.await {
            Ok(result) => result,
            // Preserve the former in-actor failure behavior. An interrupted worker
            // is never fabricated into a successful or safely retryable result.
            Err(error) if error.is_panic() => std::panic::resume_unwind(error.into_panic()),
            Err(_) => panic!("owned group worker stopped before returning its result"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::FutureExt;
    use std::{panic::AssertUnwindSafe, time::Duration};
    use tokio::sync::oneshot;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn synchronous_preparation_cannot_block_the_room_actor() {
        let (started, ready) = oneshot::channel();
        let (release, blocked) = std::sync::mpsc::channel();
        let mut worker = Box::pin(spawn(async move {
            let _ = started.send(());
            blocked.recv_timeout(Duration::from_secs(5)).unwrap();
            42
        }));
        tokio::time::timeout(Duration::from_secs(1), ready)
            .await
            .unwrap()
            .unwrap();
        assert!(futures::poll!(worker.as_mut()).is_pending());
        release.send(()).unwrap();
        assert_eq!(worker.await, 42);
    }

    struct Dropped(Option<oneshot::Sender<()>>);

    impl Drop for Dropped {
        fn drop(&mut self) {
            if let Some(signal) = self.0.take() {
                let _ = signal.send(());
            }
        }
    }

    #[tokio::test]
    async fn dropping_the_join_future_aborts_its_owned_worker() {
        let (started, ready) = oneshot::channel();
        let (stopped, drained) = oneshot::channel();
        let worker = spawn(async move {
            let _guard = Dropped(Some(stopped));
            let _ = started.send(());
            std::future::pending::<()>().await;
        });
        tokio::time::timeout(Duration::from_secs(1), ready)
            .await
            .unwrap()
            .unwrap();
        drop(worker);
        tokio::time::timeout(Duration::from_secs(1), drained)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn a_worker_panic_remains_an_unconfirmed_owner_failure() {
        let result = AssertUnwindSafe(spawn(async { panic!("owned worker panic canary") }))
            .catch_unwind()
            .await;
        assert_eq!(
            result.unwrap_err().downcast_ref::<&str>(),
            Some(&"owned worker panic canary")
        );
    }
}
