//! Caller limits, cancellation, deadlines, checkpoints and I/O counters.
use super::error::{LimitRejection, WorkspaceReadError};
use super::path::validate_component;
use super::{
    DEFAULT_WORKSPACE_OPERATION_DURATION, MAX_WORKSPACE_OPERATION_DURATION,
    MAX_WORKSPACE_READ_BYTES, MAX_WORKSPACE_SCAN_DEPTH, MAX_WORKSPACE_SCAN_ENTRIES,
    MAX_WORKSPACE_SCAN_PRUNED_NAMES,
};
use std::ffi::{OsStr, OsString};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

/// Byte limit for one file snapshot.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ReadLimits {
    max_bytes: u64,
}

impl ReadLimits {
    /// `max_bytes` must be within `1..=MAX_WORKSPACE_READ_BYTES`.
    pub fn new(max_bytes: u64) -> Result<Self, WorkspaceReadError> {
        if !(1..=MAX_WORKSPACE_READ_BYTES).contains(&max_bytes) {
            return Err(WorkspaceReadError::InvalidLimits(LimitRejection::ReadBytes));
        }
        Ok(Self { max_bytes })
    }

    pub fn max_bytes(&self) -> u64 {
        self.max_bytes
    }
}

/// Entry and depth limits for one inventory scan. Depth 1 lists only the start directory.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScanLimits {
    max_entries: usize,
    max_depth: usize,
}

impl ScanLimits {
    pub fn new(max_entries: usize, max_depth: usize) -> Result<Self, WorkspaceReadError> {
        if !(1..=MAX_WORKSPACE_SCAN_ENTRIES).contains(&max_entries) {
            return Err(WorkspaceReadError::InvalidLimits(
                LimitRejection::ScanEntries,
            ));
        }
        if !(1..=MAX_WORKSPACE_SCAN_DEPTH).contains(&max_depth) {
            return Err(WorkspaceReadError::InvalidLimits(LimitRejection::ScanDepth));
        }
        Ok(Self {
            max_entries,
            max_depth,
        })
    }

    pub fn max_entries(&self) -> usize {
        self.max_entries
    }

    pub fn max_depth(&self) -> usize {
        self.max_depth
    }
}

/// Optional narrowing of one scan. The default prunes nothing, which is exactly
/// [`super::WorkspaceReadCapability::scan`].
///
/// A directory below the start whose name equals a pruned name byte-exactly is still
/// published as a `Directory` entry (after the usual deny checks and final
/// re-verification), but it is never listed or descended, so none of its names or bytes
/// is visited. Pruning only removes entries from the inventory: it cannot add entries,
/// select another start, skip deny rules or skip final verification, and the start
/// directory itself is never pruned. A pruned subtree is a requested exclusion, not an
/// incomplete scan; [`super::WorkspaceScan::pruned`] counts them.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ScanOptions {
    pruned: Vec<OsString>,
}

impl ScanOptions {
    pub fn new() -> Self {
        Self::default()
    }

    /// Add directory names to prune. Each must be exactly one native normal path
    /// component spelled as that component: no root, prefix, separator (including a
    /// trailing or repeated one), `.` or `..`; nothing is normalized and the filesystem
    /// is not consulted. Duplicates count once; at most
    /// [`MAX_WORKSPACE_SCAN_PRUNED_NAMES`] distinct names are accepted in total.
    pub fn prune_directory_names<I, S>(mut self, names: I) -> Result<Self, WorkspaceReadError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let invalid = WorkspaceReadError::InvalidLimits(LimitRejection::PrunedNames);
        for name in names {
            let name = name.as_ref();
            if !is_single_normal_component(name) {
                return Err(invalid);
            }
            validate_component(name).map_err(|_| invalid)?;
            if !self.pruned.iter().any(|known| known == name) {
                self.pruned.push(name.to_os_string());
            }
            if self.pruned.len() > MAX_WORKSPACE_SCAN_PRUNED_NAMES {
                return Err(invalid);
            }
        }
        Ok(self)
    }

    pub(super) fn prunes(&self, name: &OsStr) -> bool {
        self.pruned.iter().any(|pruned| pruned == name)
    }
}

/// Exactly one `Component::Normal` whose bytes equal the whole input, and no native
/// separator anywhere. `Path::components` silently drops trailing and repeated
/// separators and `.` parts, so the spelling comparison rejects those forms too.
fn is_single_normal_component(name: &OsStr) -> bool {
    if name
        .as_encoded_bytes()
        .iter()
        .any(|byte| std::path::is_separator(char::from(*byte)))
    {
        return false;
    }
    let mut components = std::path::Path::new(name).components();
    matches!(
        (components.next(), components.next()),
        (Some(std::path::Component::Normal(component)), None)
            if component.as_encoded_bytes() == name.as_encoded_bytes()
    )
}

/// Progress points reported to a [`ReadControl`] observer.
///
/// `BeforeFinalVerification` is always the last notification. Everything a result
/// depends on is verified after it: the same-descriptor byte recheck of a file, the
/// re-enumeration and re-probe of every scanned directory and published entry, the
/// ancestor identities, the root binding and the deny rules. No observer runs after
/// that point.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum ReadCheckpoint {
    /// The root binding and denied rules were verified at the start.
    Started,
    /// One directory component at `depth` (1-based) was opened through its parent.
    AncestorOpened { depth: usize },
    /// The leaf was opened and classified, before any byte is read.
    LeafOpened,
    /// After each read block of the first pass.
    Reading { bytes: u64 },
    /// One directory was listed; `entries` counts all names seen so far.
    DirectoryListed { entries: usize },
    /// Immediately before final verification; the last notification.
    BeforeFinalVerification,
}

/// Cancellation, deadline and an optional progress observer for one operation.
///
/// Without an explicit timeout an operation is bounded by
/// [`DEFAULT_WORKSPACE_OPERATION_DURATION`]. Deadlines and cancellation are cooperative:
/// they are polled between bounded filesystem calls, through final verification and
/// immediately before returning, so an elapsed or cancelled operation never succeeds.
/// They cannot interrupt one system call that the kernel blocks (for example on a hung
/// FUSE or network filesystem). Cancellation drops only handles this operation opened.
///
/// The observer is a progress callback, not an authority: it receives only a
/// [`ReadCheckpoint`] value (no handle, path or byte), returns nothing, and cannot skip,
/// reorder or weaken any check. It runs synchronously on the calling thread, so its time
/// counts against the deadline. Its only way to stop an operation is the separate
/// cancellation token.
#[derive(Default)]
pub struct ReadControl<'a> {
    cancel: Option<&'a CancellationToken>,
    timeout: Option<Duration>,
    observer: Option<&'a mut dyn FnMut(ReadCheckpoint)>,
}

impl<'a> ReadControl<'a> {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_cancellation(mut self, cancel: &'a CancellationToken) -> Self {
        self.cancel = Some(cancel);
        self
    }

    /// `timeout` must be positive and at most [`MAX_WORKSPACE_OPERATION_DURATION`].
    pub fn with_timeout(mut self, timeout: Duration) -> Result<Self, WorkspaceReadError> {
        if timeout.is_zero() || timeout > MAX_WORKSPACE_OPERATION_DURATION {
            return Err(WorkspaceReadError::InvalidLimits(LimitRejection::Duration));
        }
        self.timeout = Some(timeout);
        Ok(self)
    }

    /// Observe progress checkpoints; see the type documentation for its contract.
    pub fn with_observer(mut self, observer: &'a mut dyn FnMut(ReadCheckpoint)) -> Self {
        self.observer = Some(observer);
        self
    }

    pub(super) fn start(&mut self) -> Result<Running<'_, 'a>, WorkspaceReadError> {
        let timeout = self.timeout.unwrap_or(DEFAULT_WORKSPACE_OPERATION_DURATION);
        let deadline = Instant::now()
            .checked_add(timeout)
            .ok_or(WorkspaceReadError::InvalidLimits(LimitRejection::Duration))?;
        let running = Running {
            control: self,
            deadline,
        };
        running.poll()?;
        Ok(running)
    }
}

pub(super) struct Running<'c, 'a> {
    control: &'c mut ReadControl<'a>,
    deadline: Instant,
}

impl Running<'_, '_> {
    /// Check cancellation and deadline without notifying the observer.
    pub(super) fn poll(&self) -> Result<(), WorkspaceReadError> {
        if self
            .control
            .cancel
            .is_some_and(CancellationToken::is_cancelled)
        {
            return Err(WorkspaceReadError::Cancelled);
        }
        if Instant::now() >= self.deadline {
            return Err(WorkspaceReadError::TimedOut);
        }
        Ok(())
    }

    pub(super) fn checkpoint(&mut self, point: ReadCheckpoint) -> Result<(), WorkspaceReadError> {
        if let Some(observer) = self.control.observer.as_mut() {
            observer(point);
        }
        self.poll()
    }

    /// Notify `BeforeFinalVerification` and give up the observer. Final verification only
    /// receives the returned [`Final`], which can poll but cannot notify anyone.
    pub(super) fn into_final(mut self) -> Result<Final, WorkspaceReadError> {
        self.checkpoint(ReadCheckpoint::BeforeFinalVerification)?;
        Ok(Final {
            cancel: self.control.cancel.cloned(),
            deadline: self.deadline,
        })
    }
}

/// Poll-only control for final verification.
pub(super) struct Final {
    cancel: Option<CancellationToken>,
    deadline: Instant,
}

impl Final {
    pub(super) fn poll(&self) -> Result<(), WorkspaceReadError> {
        if self
            .cancel
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
        {
            return Err(WorkspaceReadError::Cancelled);
        }
        if Instant::now() >= self.deadline {
            return Err(WorkspaceReadError::TimedOut);
        }
        Ok(())
    }
}

/// Anything that can poll cancellation and deadline.
pub(super) trait Poll {
    fn poll(&self) -> Result<(), WorkspaceReadError>;
}

impl Poll for Running<'_, '_> {
    fn poll(&self) -> Result<(), WorkspaceReadError> {
        Running::poll(self)
    }
}

impl Poll for Final {
    fn poll(&self) -> Result<(), WorkspaceReadError> {
        Final::poll(self)
    }
}

/// Cumulative I/O counters shared by clones of one capability, for cost evidence.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct WorkspaceReadCounters {
    /// Directory handles opened below the root (traversal, rechecks, deny resolution).
    pub directory_opens: u64,
    /// No-follow entry probes used to classify an entry without opening its contents.
    pub entry_probes: u64,
    /// Regular leaves opened for reading.
    pub file_opens: u64,
    /// Bytes read from leaves, including the same-descriptor recheck.
    pub bytes_read: u64,
    /// Directory names enumerated.
    pub names_listed: u64,
    /// Root pathname re-walks that rebind the held root identity.
    pub root_rebinds: u64,
}

#[derive(Default)]
pub(super) struct Counters {
    directory_opens: AtomicU64,
    entry_probes: AtomicU64,
    file_opens: AtomicU64,
    bytes_read: AtomicU64,
    names_listed: AtomicU64,
    root_rebinds: AtomicU64,
}

#[derive(Clone, Copy)]
pub(super) enum Counter {
    DirectoryOpen,
    EntryProbe,
    FileOpen,
    BytesRead,
    NameListed,
    RootRebind,
}

impl Counters {
    pub(super) fn add(&self, counter: Counter, amount: u64) {
        let slot = match counter {
            Counter::DirectoryOpen => &self.directory_opens,
            Counter::EntryProbe => &self.entry_probes,
            Counter::FileOpen => &self.file_opens,
            Counter::BytesRead => &self.bytes_read,
            Counter::NameListed => &self.names_listed,
            Counter::RootRebind => &self.root_rebinds,
        };
        // Saturating so a counter can never wrap; counters are evidence, not limits.
        let _ = slot.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |value| {
            Some(value.saturating_add(amount))
        });
    }

    pub(super) fn snapshot(&self) -> WorkspaceReadCounters {
        WorkspaceReadCounters {
            directory_opens: self.directory_opens.load(Ordering::Relaxed),
            entry_probes: self.entry_probes.load(Ordering::Relaxed),
            file_opens: self.file_opens.load(Ordering::Relaxed),
            bytes_read: self.bytes_read.load(Ordering::Relaxed),
            names_listed: self.names_listed.load(Ordering::Relaxed),
            root_rebinds: self.root_rebinds.load(Ordering::Relaxed),
        }
    }
}
