//! Short exclusive boundary for initial binding of already registered MCP connections.
use anyhow::{Result, bail, ensure};
use std::{sync::Arc, time::Duration};
use tokio::sync::{Mutex, OwnedMutexGuard};
use tokio_util::sync::CancellationToken;

/// Queue only on the contended connection, without pinning unrelated MCPs.
/// A wake-up conveys no authority. The caller rechecks owner and attempt under
/// the real guards before the one and only binding transaction.
pub(super) async fn acquire<T>(
    mut connections: Vec<Arc<Mutex<T>>>,
    cancel: &CancellationToken,
    budget: Duration,
) -> Result<Vec<OwnedMutexGuard<T>>> {
    connections.sort_unstable_by_key(Arc::as_ptr);
    connections.dedup_by(|a, b| Arc::ptr_eq(a, b));
    let deadline = tokio::time::Instant::now() + budget;
    let mut held = Vec::with_capacity(connections.len());
    let mut queued = None;
    loop {
        ensure!(
            !cancel.is_cancelled(),
            "TASK_CAPABILITY_SCOPE_TURN_CANCELLED"
        );
        let mut blocked = None;
        for (i, connection) in connections.iter().enumerate() {
            if queued == Some(i) {
                continue;
            }
            match connection.clone().try_lock_owned() {
                Ok(guard) => held.push(guard),
                Err(_) => {
                    blocked = Some(i);
                    break;
                }
            }
        }
        let Some(index) = blocked else {
            return Ok(held);
        };
        held.clear();
        let guard = tokio::select! {
            biased;
            _=cancel.cancelled()=>bail!("TASK_CAPABILITY_SCOPE_TURN_CANCELLED"),
            _=tokio::time::sleep_until(deadline)=>bail!("TASK_CAPABILITY_SCOPE_NATIVE_RESOURCE_BOUNDARY_BUSY"),
            guard=connections[index].clone().lock_owned()=>guard,
        };
        held.push(guard);
        queued = Some(index);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn four_initial_bindings_share_the_same_connection_without_reissuing_work() {
        let shared = Arc::new(Mutex::new(()));
        let held = shared.lock().await;
        let mut jobs = tokio::task::JoinSet::new();
        for i in 0..4 {
            let shared = shared.clone();
            jobs.spawn(async move {
                let cancel = CancellationToken::new();
                let leases = acquire(
                    vec![shared.clone(), shared],
                    &cancel,
                    Duration::from_secs(2),
                )
                .await
                .unwrap();
                assert_eq!(leases.len(), 1);
                tokio::task::yield_now().await;
                i
            });
        }
        tokio::task::yield_now().await;
        assert!(jobs.try_join_next().is_none());
        drop(held);
        let mut done = Vec::new();
        while let Some(result) = jobs.join_next().await {
            done.push(result.unwrap())
        }
        done.sort_unstable();
        assert_eq!(done, [0, 1, 2, 3]);
    }
    #[tokio::test]
    async fn cancellation_and_timeout_release_partial_sets_without_granting_access() {
        let mut handles = vec![Arc::new(Mutex::new(())), Arc::new(Mutex::new(()))];
        handles.sort_by_key(Arc::as_ptr);
        let held = handles[1].clone().lock_owned().await;
        let cancel = CancellationToken::new();
        let pending = acquire(handles.clone(), &cancel, Duration::from_secs(2));
        tokio::pin!(pending);
        assert!(futures::poll!(&mut pending).is_pending());
        assert!(handles[0].try_lock().is_ok());
        cancel.cancel();
        assert_eq!(
            pending.await.unwrap_err().to_string(),
            "TASK_CAPABILITY_SCOPE_TURN_CANCELLED"
        );
        let err = acquire(
            handles.clone(),
            &CancellationToken::new(),
            Duration::from_millis(5),
        )
        .await
        .unwrap_err();
        assert_eq!(
            err.to_string(),
            "TASK_CAPABILITY_SCOPE_NATIVE_RESOURCE_BOUNDARY_BUSY"
        );
        drop(held);
        assert!(handles.iter().all(|m| m.try_lock().is_ok()));
        assert!(
            acquire(handles, &cancel, Duration::from_secs(2))
                .await
                .is_err()
        );
    }
}
