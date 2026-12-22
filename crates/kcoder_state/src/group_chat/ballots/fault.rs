//! Deterministic points at the ballot publication boundaries. Outside `cfg(test)` every point
//! is a constant `false`, so no environment, feature or runtime switch reaches them in a shipped
//! build. They model a failure reported to this code, or a process dying at that step. They say
//! nothing about physical storage, and none of them is EIO or power-loss coverage.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum BallotFaultPoint {
    /// The private side has bound its public source, and the reader has not opened.
    BeforeReaderOpen,
    /// The reader has opened, and the two sides have not been compared.
    AfterReaderOpen,
    /// The store is fully staged and no handle into it is held.
    BeforeStorePublish,
    /// The staged record is flushed and no destination name exists yet.
    AfterStaged,
    /// The record is published and confirmed, and its receipt has not been returned.
    BeforeReceipt,
    /// Inside a re-publication: the entry moved to its retained name, and the reference has
    /// no named entry until the fresh copy lands.
    AfterPreviousRetained,
    /// One record of a batch is durable and the next has not started.
    BetweenRecords,
    /// All private locks are released and the final source check has not run.
    BeforeSourceRecheck,
}

#[cfg(not(test))]
#[inline(always)]
pub(super) const fn hit(_point: BallotFaultPoint) -> bool {
    false
}

#[cfg(all(test, unix))]
pub(super) use armed::ABORT_MARKER;
#[cfg(test)]
pub(super) use armed::{FaultAction, arm, hit};

#[cfg(test)]
mod armed {
    use super::BallotFaultPoint;
    use std::cell::RefCell;
    #[cfg(unix)]
    use std::io::Write;

    #[cfg(unix)]
    pub(in super::super) const ABORT_MARKER: &str = "group-ballot-injected-abort:";

    pub(in super::super) enum FaultAction {
        /// The operation sees a failure.
        Fail,
        /// The process dies at this point, as in a real crash.
        #[cfg(unix)]
        Abort,
        /// Runs a callback and continues normally.
        Run(Box<dyn FnOnce()>),
    }

    std::thread_local! {
        static ARMED: RefCell<Vec<(BallotFaultPoint, FaultAction)>> =
            const { RefCell::new(Vec::new()) };
    }

    /// Arms one action on the calling thread; it fires once.
    pub(in super::super) fn arm(point: BallotFaultPoint, action: FaultAction) {
        ARMED.with(|armed| armed.borrow_mut().push((point, action)));
    }

    pub(in super::super) fn hit(point: BallotFaultPoint) -> bool {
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
            Some(FaultAction::Run(callback)) => {
                callback();
                false
            }
        }
    }
}
