use kcoder_state::{AppState, AppStateLifecycleIdentity, CommittedUserInput, SessionMode};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::sync::{OwnedRwLockReadGuard, RwLock};
use tokio_util::sync::CancellationToken;

pub(super) enum OwnerObservation {
    Current,
    GroupRoom,
    Changed,
    Unavailable,
    Cancelled,
}

type Receipt = futures::future::BoxFuture<'static, anyhow::Result<CommittedUserInput>>;

/// Writer errors stay sticky. An interrupted observation can instead be
/// resumed by the next explicit submission, without resubmitting the input.
#[derive(Default)]
pub(crate) struct InputPersistence {
    failed: AtomicBool,
    pending: tokio::sync::Mutex<Option<futures::future::BoxFuture<'static, bool>>>,
}

impl InputPersistence {
    pub(crate) fn fail(&self) {
        self.failed.store(true, Ordering::Release);
    }

    pub(crate) fn is_blocked(&self) -> bool {
        self.failed.load(Ordering::Acquire)
            || self
                .pending
                .try_lock()
                .map_or(true, |pending| pending.is_some())
    }

    pub(super) async fn reconcile(&self, cancel: &CancellationToken) -> bool {
        if self.failed.load(Ordering::Acquire) {
            return false;
        }
        let Ok(mut slot) = self.pending.try_lock() else {
            return false;
        };
        let Some(wait) = slot.as_mut() else {
            return !self.failed.load(Ordering::Acquire);
        };
        let current = tokio::select! {
            biased;
            _ = cancel.cancelled() => return false,
            result = tokio::time::timeout(Duration::from_secs(5), wait) => match result {
                Ok(current) => current,
                Err(_) => return false,
            },
        };
        if !current {
            self.fail();
        }
        *slot = None;
        !self.failed.load(Ordering::Acquire)
    }

    fn retain(&self, receipt: Receipt) {
        if let Ok(mut slot) = self.pending.try_lock()
            && slot.is_none()
        {
            *slot = Some(Box::pin(async move {
                let Ok(input) = receipt.await else {
                    return false;
                };
                matches!(
                    wait_for_input(&input, &CancellationToken::new()).await,
                    OwnerObservation::Current
                )
            }));
        } else {
            // Concurrent ownership is ambiguous. Never replace another receipt.
            self.fail();
        }
    }
}

pub(super) struct InputAdmissionGuard {
    // The sticky result is set in Drop before this read guard is released.
    _gate: OwnedRwLockReadGuard<()>,
    failed: Arc<InputPersistence>,
    receipt: Option<Receipt>,
    armed: bool,
}

impl InputAdmissionGuard {
    pub(super) fn try_start(
        gate: &Arc<RwLock<()>>,
        failed: &Arc<InputPersistence>,
    ) -> Option<Self> {
        let guard = Arc::clone(gate).try_read_owned().ok()?;
        if failed.is_blocked() {
            return None;
        }
        Some(Self {
            _gate: guard,
            failed: Arc::clone(failed),
            armed: false,
            receipt: None,
        })
    }
    pub(super) fn observe(&mut self, pending: kcoder_state::PendingUserInput) -> &mut Receipt {
        self.receipt.insert(Box::pin(pending.wait_with_witness()))
    }

    pub(super) fn arm(&mut self) {
        self.armed = true;
    }
    pub(super) fn disarm(&mut self) {
        self.armed = false;
        self.receipt = None;
    }
}

impl Drop for InputAdmissionGuard {
    fn drop(&mut self) {
        if let Some(receipt) = self.receipt.take() {
            self.failed.retain(receipt);
        } else if self.armed {
            self.failed.fail();
        }
    }
}

pub(super) async fn wait_for_input(
    input: &CommittedUserInput,
    cancel: &CancellationToken,
) -> OwnerObservation {
    let mut delay = Duration::from_millis(5);
    loop {
        if cancel.is_cancelled() {
            return OwnerObservation::Cancelled;
        }
        match input.try_is_current() {
            Ok(true) => return OwnerObservation::Current,
            Ok(false) => {}
            Err(_) => return OwnerObservation::Changed,
        }
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return OwnerObservation::Cancelled,
            _ = futures_timer::Delay::new(delay) => {}
        }
        delay = delay.saturating_mul(2).min(Duration::from_millis(250));
    }
}

/// Observe the already accepted owner without waiting on the runtime thread.
pub(super) async fn wait_for_owner(
    state: &AppState,
    owner: &AppStateLifecycleIdentity,
    cancel: &CancellationToken,
) -> OwnerObservation {
    let mut delay = Duration::from_millis(5);
    loop {
        if cancel.is_cancelled() {
            return OwnerObservation::Cancelled;
        }
        match state.try_check_lifecycle_identity_with_mode(owner) {
            Ok(Some((true, SessionMode::GroupChat))) => return OwnerObservation::GroupRoom,
            Ok(Some((true, _))) => return OwnerObservation::Current,
            Ok(Some((false, _))) => return OwnerObservation::Changed,
            Err(_) => return OwnerObservation::Unavailable,
            Ok(None) => {}
        }
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return OwnerObservation::Cancelled,
            _ = futures_timer::Delay::new(delay) => {}
        }
        delay = delay.saturating_mul(2).min(Duration::from_millis(250));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn interrupted_reconciliation_keeps_receipt_and_writer_failure_stays_blocked() {
        let state = InputPersistence::default();
        state.retain(Box::pin(async { Err(anyhow::anyhow!("write failed")) }));
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert!(!state.reconcile(&cancel).await);
        assert!(state.pending.try_lock().unwrap().is_some());
        assert!(!state.reconcile(&CancellationToken::new()).await);
        assert!(state.pending.try_lock().unwrap().is_none());
        assert!(state.is_blocked());
        assert!(!state.reconcile(&CancellationToken::new()).await);
    }

    #[test]
    fn abandoned_armed_admission_marks_unknown_before_releasing_gate() {
        let gate = Arc::new(RwLock::new(()));
        let failed = Arc::new(InputPersistence::default());
        let mut guard = InputAdmissionGuard::try_start(&gate, &failed).unwrap();
        guard.arm();
        assert!(Arc::clone(&gate).try_write_owned().is_err());
        drop(guard);
        let _ending = Arc::clone(&gate).try_write_owned().unwrap();
        assert!(failed.is_blocked());
    }

    #[test]
    fn busy_before_admission_is_safe_and_shutdown_gate_rejects_new_input() {
        let gate = Arc::new(RwLock::new(()));
        let failed = Arc::new(InputPersistence::default());
        let mut guard = InputAdmissionGuard::try_start(&gate, &failed).unwrap();
        guard.arm();
        guard.disarm();
        drop(guard);
        assert!(!failed.is_blocked());
        let ending = Arc::clone(&gate).try_write_owned().unwrap();
        assert!(InputAdmissionGuard::try_start(&gate, &failed).is_none());
        drop(ending);
        assert!(InputAdmissionGuard::try_start(&gate, &failed).is_some());
    }
}
