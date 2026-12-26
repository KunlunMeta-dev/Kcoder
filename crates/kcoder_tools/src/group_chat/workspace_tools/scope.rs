//! Owned I/O scope for strict group workspace work.
//!
//! Every blocking strict worker is enrolled in exactly one [`WorkspaceIoScope`] before
//! it is queued. The enrollment guard is owned by the blocking closure itself, so the
//! scope keeps observing the work until the closure returns, panics or is dropped
//! unrun, even when the future that requested it (and its `JoinHandle`) was dropped.
//! The guard is declared before anything the worker opens, so its descriptors are
//! closed before the enrollment settles.
//!
//! Admission and close share one lock: work enrolled before a close is cancelled by
//! that close, and work requested after it is refused. Drain registers its wakeup
//! before it reads the outstanding count, so a settlement between the check and the
//! wait cannot be missed. A drain returns only when no enrolled work is alive; it
//! cannot shorten a system call the kernel keeps blocked, and callers that need a bound
//! wrap it in their own timeout and treat an elapsed wait as unresolved, not settled.
//!
//! Clones of one tool context share the scope. Contexts given their own capability get
//! their own scope; closing one cancels only its own workers, never a peer's or the
//! turn's token.
use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct State {
    closed: bool,
    next_id: u64,
    /// Cancellation tokens of enrolled, not yet settled work.
    live: HashMap<u64, CancellationToken>,
    // An enrolled closure retains Shared until its last descriptor closes.
    group_owner: Option<Arc<kcoder_state::group_chat::GroupSessionLease>>,
}

#[derive(Default)]
struct Shared {
    state: Mutex<State>,
    settled: Notify,
}

impl Shared {
    // A poisoned lock still holds consistent counts: every critical section only
    // inserts, removes or flips flags, so recovering the guard is safe.
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// Runtime-only owner of the strict blocking work of one tool context. Clones share
/// the same scope. It carries no filesystem handle or authority.
#[derive(Clone, Default)]
pub struct WorkspaceIoScope {
    shared: Arc<Shared>,
}

/// New work was refused because the scope was closed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WorkspaceIoScopeClosed;

impl fmt::Display for WorkspaceIoScopeClosed {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("group workspace I/O scope is closed")
    }
}

impl std::error::Error for WorkspaceIoScopeClosed {}

impl WorkspaceIoScope {
    pub fn new() -> Self {
        Self::default()
    }

    /// Keep the actual room lease alive while a blocking closure still owns this
    /// scope, even if the future or host that scheduled the closure is dropped.
    pub fn retain_group_owner(&self, owner: Arc<kcoder_state::group_chat::GroupSessionLease>) {
        let mut state = self.shared.lock();
        assert!(state.group_owner.is_none() && state.live.is_empty() && !state.closed);
        state.group_owner = Some(owner);
    }

    /// Enrolled work that has not yet settled.
    pub fn outstanding(&self) -> usize {
        self.shared.lock().live.len()
    }

    pub fn is_closed(&self) -> bool {
        self.shared.lock().closed
    }

    /// Close admission and cancel every enrolled worker of this scope. Idempotent.
    pub fn close(&self) {
        let mut state = self.shared.lock();
        state.closed = true;
        for token in state.live.values() {
            token.cancel();
        }
    }

    /// Wait until no enrolled work is alive. This does not close the scope.
    pub async fn drain(&self) {
        loop {
            let notified = self.shared.settled.notified();
            tokio::pin!(notified);
            // Register before checking so a settlement in between still wakes us.
            notified.as_mut().enable();
            if self.shared.lock().live.is_empty() {
                return;
            }
            notified.await;
        }
    }

    /// Close admission, cancel this scope's workers and wait until all of them settled.
    pub async fn close_and_drain(&self) {
        self.close();
        self.drain().await;
    }

    /// Enroll one unit of work with its cancellation token, atomically with close.
    pub fn track_group_effect(
        &self,
        cancel: &CancellationToken,
    ) -> Result<impl Send + use<>, WorkspaceIoScopeClosed> {
        self.enroll(cancel)
    }

    pub(crate) fn enroll(
        &self,
        cancel: &CancellationToken,
    ) -> Result<Enrollment, WorkspaceIoScopeClosed> {
        let mut state = self.shared.lock();
        if state.closed {
            return Err(WorkspaceIoScopeClosed);
        }
        let id = state.next_id;
        state.next_id = state.next_id.wrapping_add(1);
        state.live.insert(id, cancel.clone());
        Ok(Enrollment {
            shared: self.shared.clone(),
            id,
        })
    }
}

impl fmt::Debug for WorkspaceIoScope {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let state = self.shared.lock();
        formatter
            .debug_struct("WorkspaceIoScope")
            .field("closed", &state.closed)
            .field("outstanding", &state.live.len())
            .finish()
    }
}

/// Liveness of one enrolled unit of work; settling happens on drop.
pub(crate) struct Enrollment {
    shared: Arc<Shared>,
    id: u64,
}

impl fmt::Debug for Enrollment {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Enrollment").finish_non_exhaustive()
    }
}

impl Drop for Enrollment {
    fn drop(&mut self) {
        let empty = {
            let mut state = self.shared.lock();
            state.live.remove(&self.id);
            state.live.is_empty()
        };
        if empty {
            self.shared.settled.notify_waiters();
        }
    }
}

#[cfg(test)]
mod tests;
