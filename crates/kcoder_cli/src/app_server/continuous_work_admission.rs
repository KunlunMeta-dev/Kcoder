//! Supply the existing resident owner to continuous-work admission.
use super::*;
use kcoder_cli_storage::session_lease::DeferredSessionLeaseWitness;
use kcoder_foreground_work::{ForegroundSession, InitialWorkOwners};
pub(super) use kcoder_foreground_work::{PendingFollowupWork, PendingInitialWork, automatic::*};

impl ForegroundSession for ThreadManager {
    fn is_ephemeral(&self, thread_id: &str) -> bool {
        ThreadManager::is_ephemeral(self, thread_id)
    }

    fn deferred_lease(
        &self,
        thread_id: &str,
        target: &Path,
    ) -> Option<DeferredSessionLeaseWitness> {
        self.lease(thread_id)?.deferred_witness(target)
    }

    fn initial_work_capacity(&self) -> kcoder_state::continuous_work::NativeInitialWorkCapacity {
        ThreadManager::initial_work_capacity(self)
    }

    fn initial_work_owners(&self, thread_id: &str) -> Option<InitialWorkOwners> {
        ThreadManager::initial_work_owners(self, thread_id)
    }
}

/// A wake-up carries no authority. The scheduler must re-read the exact source
/// and current control under the original thread's activity gate.
#[derive(Default)]
pub(super) struct ResidentWorkSignal {
    pub(super) dirty: AtomicBool,
    /// Only the registered task can be cancelled. A late acknowledgement
    /// never targets a new turn even if it belongs to the same thread.
    pub(super) active: StdMutex<Option<(String, u64, tokio::task::Id)>>,
}

pub(super) fn resident_target(
    threads: &ThreadManager,
    thread: &str,
    operator: &Arc<()>,
    connection_ended: &CancellationToken,
) -> Option<continuous_work_mutation::ResidentTarget> {
    if threads.is_ephemeral(thread) {
        return None;
    }
    let engine = threads.engine(thread)?;
    // Existing-only Unix leases deliberately have no deferred directory
    // witness. At an explicit mutation boundary, reopen and verify the
    // original handle with its current directory identity instead.
    let lease = threads.lease(thread)?.native_witness().ok()?;
    lease.verify_target(&engine.session_lease_target()).ok()?;
    let turns = threads.turn_state(thread)?;
    let followups = threads.followups(thread)?;
    let owners = threads.initial_work_owners(thread)?;
    let turns_counter = followups.clone();
    let notify = followups.clone();
    let activity = followups.clone();
    let current = engine.clone();
    let lifecycle = current.state.inspection_lifecycle_identity();
    let operator = Arc::downgrade(operator);
    let active = turns.active_turn.clone();
    Some(continuous_work_mutation::ResidentTarget {
        engine,
        lease,
        connection_ended: connection_ended.clone(),
        activity_gate: turns.activity_gate,
        accepting: turns.accepting_turns,
        running: turns.running,
        capacity: threads.initial_work_capacity(),
        retain: Box::new(move |owner| {
            turns_counter.client_turn_count.increment()?;
            let work_id = owner.initial_work().identity.work_id.clone();
            let mut known = owners
                .lock()
                .map_err(|_| anyhow::anyhow!("team_owner_unavailable"))?;
            anyhow::ensure!(!known.contains_key(&work_id), "team_owner_conflict");
            known.insert(work_id, owner);
            Ok(())
        }),
        interactions_clear: Box::new(move || {
            turns.pending_user_admissions.load(Ordering::Acquire) == 0
                && turns
                    .pending_questions
                    .try_lock()
                    .is_ok_and(|items| items.is_empty())
                && turns
                    .pending_approvals
                    .try_lock()
                    .is_ok_and(|items| items.is_empty())
                && turns
                    .async_question_routes_in_flight
                    .try_lock()
                    .is_ok_and(|items| items.is_empty())
        }),
        authorized: Box::new(move || {
            operator.upgrade().is_some()
                && lifecycle.matches(&current.state)
                && activity.session_activity.admits(&current)
                && !kcoder_app_events::resident_turn::maintenance_active(&turns.maintenance)
                && active
                    .try_lock()
                    .is_ok_and(|slot| slot.as_ref().is_none_or(|turn| !turn.is_unattended()))
        }),
        wake: Box::new(move || {
            notify.work_signal.dirty.store(true, Ordering::Release);
            notify.notify.notify_one();
        }),
        cancel: Box::new(move |work, claim| {
            let Ok(slot) = turns.active_turn.try_lock() else {
                return;
            };
            let Some(turn) = slot.as_ref() else { return };
            if turn.is_unattended() || turn.handle.is_finished() {
                return;
            }
            let matches = match claim {
                None => {
                    matches!(
                        turn.origin,
                        request_origin::RequestOrigin::ClientFrame
                            | request_origin::RequestOrigin::TeamWorkspace
                    ) && turn.matches_attempt(&work.origin.initial_attempt)
                }
                Some(owner) => {
                    turn.origin == request_origin::RequestOrigin::Automation
                        && owner.thread_id == turn.thread_id
                        && !owner.released
                        && followups.work_signal.active.lock().is_ok_and(|record| {
                            record.as_ref().is_some_and(|(id, epoch, task)| {
                                id == &owner.claim_id
                                    && *epoch == owner.owner_epoch
                                    && *task == turn.handle.id()
                            })
                        })
                }
            };
            if matches {
                turn.cancel.cancel();
            }
        }),
    })
}
