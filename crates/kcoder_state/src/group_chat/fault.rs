//! Deterministic failure points. Outside `cfg(test)` every point is a constant `false`, so
//! no environment, feature or runtime switch can reach them in a shipped build. They model
//! a failure reported to this code; they say nothing about what physical storage does.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum FaultPoint {
    /// After staging, with no handle into the stage held, before the no-replace rename.
    BeforeStorePublish,
    BeforeIntent,
    IntentNotPublished,
    /// The intent became visible but its publication reports failure.
    IntentPublishedUnconfirmed,
    AfterIntent,
    /// Writes a prefix of the row, then fails.
    PartialWrite,
    /// Inside `PartialWrite`, once the prefix has been written.
    AfterPartialWrite,
    AfterWriteBeforeSync,
    LogSync,
    AfterSyncBeforeCheckpoint,
    CheckpointNotPublished,
    /// The checkpoint became visible but its publication reports failure.
    CheckpointPublishedUnconfirmed,
    AfterCheckpoint,
    IntentRemoval,
    AfterIntentRemovalBeforeReceipt,
    RewriteWrite,
    RewriteSync,
    AfterArtifactBeforeTruncate,
    AfterTruncateBeforeSync,
    AfterRepairSyncBeforeReceipt,
}

#[cfg(not(test))]
#[inline(always)]
pub(super) const fn hit(_point: FaultPoint) -> bool {
    false
}

#[cfg(all(test, unix))]
pub(super) use armed::ABORT_MARKER;
#[cfg(test)]
pub(super) use armed::{FaultAction, arm, hit};

#[cfg(test)]
mod armed {
    use super::FaultPoint;
    use std::cell::RefCell;
    #[cfg(unix)]
    use std::io::Write;

    #[cfg(unix)]
    pub(in super::super) const ABORT_MARKER: &str = "group-log-injected-abort:";

    pub(in super::super) enum FaultAction {
        /// The operation sees an I/O failure.
        Fail,
        /// The process dies at this point, as in a real crash.
        #[cfg(unix)]
        Abort,
        /// Runs a callback and continues normally, to hold a writer at this boundary.
        #[cfg(unix)]
        Run(Box<dyn FnOnce()>),
    }

    std::thread_local! {
        static ARMED: RefCell<Vec<(FaultPoint, FaultAction)>> = const { RefCell::new(Vec::new()) };
    }

    /// Arms one action on the calling thread; it fires once.
    pub(in super::super) fn arm(point: FaultPoint, action: FaultAction) {
        ARMED.with(|armed| armed.borrow_mut().push((point, action)));
    }

    pub(in super::super) fn hit(point: FaultPoint) -> bool {
        let action = ARMED.with(|armed| {
            let mut armed = armed.borrow_mut();
            let found = armed.iter().position(|(at, _)| *at == point)?;
            Some(armed.remove(found).1)
        });
        match action {
            None => false,
            Some(FaultAction::Fail) => true,
            #[cfg(unix)]
            Some(FaultAction::Abort) => {
                // Written past the test harness's capture, so the parent can tell this
                // death from any other way the child could have ended.
                let _ = writeln!(std::io::stderr(), "{ABORT_MARKER}{point:?}");
                std::process::abort()
            }
            #[cfg(unix)]
            Some(FaultAction::Run(callback)) => {
                callback();
                false
            }
        }
    }
}
