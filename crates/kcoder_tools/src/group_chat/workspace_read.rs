//! Held-handle read capability for one group-chat workspace.
//!
//! [`WorkspaceReadCapability`] is a runtime-only, non-serializable foundation for later
//! group-chat read/glob/grep adapters. The host constructs it from an existing canonical
//! absolute workspace root and the explicit denied paths taken from its actual
//! admission. The capability enforces a filesystem boundary; it does not create
//! permission and is not a Native authorization claim.
//!
//! # Boundary
//!
//! - The root is opened by a no-follow walk from the filesystem root through
//!   [`kcoder_config::PrivateDirectory::open_existing`], which creates nothing and changes
//!   no mode or ACL. A link or non-directory component is refused before any
//!   canonicalization could hide it. A filesystem root is refused.
//! - Every operation walks workspace-relative components from the held root handle,
//!   one no-follow component at a time. Links, reparse points, FIFOs, sockets, devices
//!   and hard-linked leaves (`nlink > 1`) are refused or, in an inventory, reported as
//!   typed entries without being opened or followed.
//! - Mounts: an entry whose device number differs from the root's is refused as
//!   [`WorkspaceReadError::MountBoundary`] and listed as
//!   [`WorkspaceEntryKind::MountPoint`]. A bind mount of the same filesystem keeps the
//!   same device number and is **not** detected; nothing here inspects the mount table.
//!   Confining same-device bind mounts belongs to the later dedicated process sandbox.
//! - Denied rules take precedence. In-scope rules are matched by name and by the
//!   identity of their current target, re-resolved from the held root at the start and
//!   end of every operation, so renamed denied targets, targets created after
//!   construction and filesystem-level aliases are all refused. An in-scope rule that is
//!   or becomes unsafe (a link component) or unopenable fails closed. Out-of-scope
//!   rules are already outside the allow boundary; existing out-of-scope targets are
//!   additionally bound by identity (with and without following links) so an alias
//!   inside the workspace is still refused. Unresolvable out-of-scope rules grant
//!   nothing and are only counted in [`DeniedPathSummary`].
//! - Final verification runs after the last [`ReadCheckpoint`]: file bytes are re-read
//!   through the same descriptor and compared, every scanned directory is re-resolved
//!   from the held root, re-enumerated and compared by name, every published entry is
//!   re-probed for identical identity and stamps, the root pathname is re-walked and must
//!   still name the held root, and the deny rules are re-resolved. A difference these
//!   checks observe is an error; no partial data accompanies an error. A result is what
//!   was observed consistently during the operation, not an atomic filesystem snapshot;
//!   timestamps are not treated as proof of immutable bytes, and nothing excludes
//!   changes that both observations see identically or that follow the final one.
//!
//! Content reads also observe the held parent namespace before opening the leaf,
//! before each byte pass and before publication. A link can disappear between
//! opening the leaf and sampling its link count. The Linux watch closes that
//! gap for local ext filesystems and tmpfs. A change anywhere in the watched
//! parent directory invalidates the operation.
//!
//! # Cost
//!
//! Construction opens the root path and resolves each denied rule; it never enumerates
//! or hashes the workspace. Identity lookups open only the path's ancestors. Reads and
//! scans are explicit I/O boundaries bounded by [`ReadLimits`], [`ScanLimits`] and the
//! [`ReadControl`] deadline; final verification at most doubles that bounded work.
//! Deadlines and cancellation are polled cooperatively between bounded filesystem calls
//! and before returning, never as an OS guarantee against one blocked system call.
//! [`WorkspaceReadCapability::counters`] exposes the I/O counts as evidence.
//!
//! # Platforms
//!
//! Linux and Windows share one held-handle implementation (`held`). Every other platform
//! returns [`WorkspaceReadError::UnsupportedPlatform`] from the constructor; there is no
//! fallback to pathname checks. On Linux names compare byte-exactly. On Windows names
//! compare without case, only drive-letter roots are accepted, every reparse point is a
//! link, and a held object is identified by volume serial number and file index. Rules are
//! also resolved by the filesystem itself and matched by identity on both platforms. The
//! Linux namespace watch has no Windows counterpart; the single-link check on the opened
//! handle and identity matching cover the transient hard-link case there.
mod control;
mod error;
#[cfg(any(unix, windows))]
mod held;
mod path;
#[cfg(not(any(unix, windows)))]
mod unsupported;

#[cfg(any(unix, windows))]
use held::Inner;
#[cfg(not(any(unix, windows)))]
use unsupported::Inner;

pub use control::{
    ReadCheckpoint, ReadControl, ReadLimits, ScanLimits, ScanOptions, WorkspaceReadCounters,
};
pub use error::{DenyRejection, LimitRejection, PathRejection, RootRejection, WorkspaceReadError};
pub use path::WorkspaceRelativePath;

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// Largest file snapshot in bytes.
pub const MAX_WORKSPACE_READ_BYTES: u64 = 16 * 1024 * 1024;
/// Largest number of names one scan may enumerate.
pub const MAX_WORKSPACE_SCAN_ENTRIES: usize = 50_000;
/// Largest scan depth; depth 1 lists only the start directory.
pub const MAX_WORKSPACE_SCAN_DEPTH: usize = 64;
/// Largest number of directory names one [`ScanOptions`] may prune.
pub const MAX_WORKSPACE_SCAN_PRUNED_NAMES: usize = 32;
/// Largest number of components of a workspace-relative path or denied rule.
pub const MAX_WORKSPACE_PATH_COMPONENTS: usize = 64;
/// Largest workspace-relative path text in bytes.
pub const MAX_WORKSPACE_PATH_BYTES: usize = 4096;
/// Largest number of explicit denied paths.
pub const MAX_WORKSPACE_DENIED_PATHS: usize = 64;
/// Distinct deny-rule targets first observed after construction that one capability
/// (shared by its clones) remembers. A new target beyond this capacity permanently
/// exhausts the capability: that and every later operation fails with
/// [`WorkspaceReadError::DenyRuleUnverifiable`] instead of forgetting a denial.
pub const MAX_WORKSPACE_OBSERVED_DENY_TARGETS: usize = 4096;
/// Deadline applied when [`ReadControl`] has no explicit timeout.
pub const DEFAULT_WORKSPACE_OPERATION_DURATION: Duration = Duration::from_secs(30);
/// Longest timeout a [`ReadControl`] accepts.
pub const MAX_WORKSPACE_OPERATION_DURATION: Duration = Duration::from_secs(120);

/// Read-only access to one workspace through held handles. Clones share the same held
/// root and stay read-only: no method writes, creates, locks, renames or deletes, and no
/// raw directory handle is exposed.
#[derive(Clone)]
pub struct WorkspaceReadCapability {
    inner: Arc<Inner>,
}

impl WorkspaceReadCapability {
    /// Bind an existing canonical absolute root and the host's explicit denied paths.
    ///
    /// Denied paths are absolute or relative to the root; `~` is never expanded and `..`
    /// is refused. At most [`MAX_WORKSPACE_DENIED_PATHS`] rules are accepted.
    pub fn open(root: &Path, denied_paths: &[PathBuf]) -> Result<Self, WorkspaceReadError> {
        Ok(Self {
            inner: Arc::new(Inner::open(root, denied_paths)?),
        })
    }

    /// The host-supplied root pathname this capability is bound to.
    pub fn root_path(&self) -> &Path {
        self.inner.root_path()
    }

    /// Strictly convert an absolute path below the bound root, without filesystem access.
    pub fn relative_from_absolute(
        &self,
        path: &Path,
    ) -> Result<WorkspaceRelativePath, WorkspaceReadError> {
        let outside = WorkspaceReadError::InvalidPath(PathRejection::OutsideWorkspace);
        let components = path::canonical_absolute_components(path).ok_or(outside)?;
        let root = self.inner.root_components();
        if !path::components_start_with(&components, root) {
            return Err(outside);
        }
        WorkspaceRelativePath::from_parts(components[root.len()..].to_vec())
    }

    /// Read one regular file into a verified snapshot of the bytes observed.
    pub fn read_file(
        &self,
        path: &WorkspaceRelativePath,
        limits: ReadLimits,
        control: &mut ReadControl<'_>,
    ) -> Result<WorkspaceFileSnapshot, WorkspaceReadError> {
        self.inner.read_file(path, limits, control)
    }

    /// No-follow metadata identity of one entry; no file bytes are read.
    pub fn entry_identity(
        &self,
        path: &WorkspaceRelativePath,
        control: &mut ReadControl<'_>,
    ) -> Result<WorkspaceEntryIdentity, WorkspaceReadError> {
        self.inner.entry_identity(path, control)
    }

    /// Bounded breadth-first inventory below `start`. Denied entries are omitted and
    /// never descended; links are reported, not followed.
    pub fn scan(
        &self,
        start: &WorkspaceRelativePath,
        limits: ScanLimits,
        control: &mut ReadControl<'_>,
    ) -> Result<WorkspaceScan, WorkspaceReadError> {
        self.inner
            .scan(start, limits, &ScanOptions::default(), control)
    }

    /// [`Self::scan`] narrowed by `options`: pruned directories are published but never
    /// listed or descended. All other checks and the final verification are identical.
    pub fn scan_with_options(
        &self,
        start: &WorkspaceRelativePath,
        limits: ScanLimits,
        options: &ScanOptions,
        control: &mut ReadControl<'_>,
    ) -> Result<WorkspaceScan, WorkspaceReadError> {
        self.inner.scan(start, limits, options, control)
    }

    pub fn denied_summary(&self) -> DeniedPathSummary {
        self.inner.denied_summary()
    }

    pub fn counters(&self) -> WorkspaceReadCounters {
        self.inner.counters()
    }
}

impl fmt::Debug for WorkspaceReadCapability {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("WorkspaceReadCapability")
            .field("denied", &self.denied_summary())
            .finish_non_exhaustive()
    }
}

/// How the explicit denied paths were bound at construction.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DeniedPathSummary {
    /// In-scope rules whose target existed and was bound by identity.
    pub in_scope_bound: usize,
    /// In-scope rules with no current target; they still deny the name and are
    /// re-resolved by every operation.
    pub in_scope_missing: usize,
    /// Out-of-scope rules whose existing target was bound by identity.
    pub out_of_scope_bound: usize,
    /// Out-of-scope rules that could not be resolved; already outside the boundary.
    pub out_of_scope_unresolved: usize,
}

/// Entry classification from no-follow metadata. Only `File` is readable and only
/// `Directory` is descended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorkspaceEntryKind {
    File,
    Directory,
    /// Symbolic link or reparse point; the target is never read or reported.
    Link,
    /// FIFO, socket, device or another special entry.
    Special,
    /// Regular file with more than one hard link.
    MultiplyLinkedFile,
    /// Entry on another filesystem than the root.
    MountPoint,
    /// Exists but cannot be inspected by this account.
    Unavailable,
}

/// Metadata identity as data. Equality means the same object and unchanged stamps when
/// observed; it is not authority and not proof that bytes are unchanged.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WorkspaceEntryIdentity {
    pub kind: WorkspaceEntryKind,
    pub device: u64,
    pub inode: u64,
    pub len: u64,
    pub link_count: u64,
    /// Modification time as seconds and nanoseconds.
    pub modified: (i64, i64),
    /// Status-change time as seconds and nanoseconds.
    pub changed: (i64, i64),
}

/// Bytes observed consistently from one held descriptor: the identity and stamps did not
/// change and a same-descriptor byte recheck matched before publication. The digest
/// describes only these bytes; it is not authority and not a claim about later content.
///
/// When the bytes differ between the two observations, or a checked identity, stamp or
/// binding changes, the read returns [`WorkspaceReadError::Changed`] or the relevant
/// typed error. A successful result records bounded bytes that were observed
/// consistently during the operation. It is not a filesystem lock, not an atomic
/// point-in-time snapshot and not a guarantee about other writers: opening the
/// descriptor does not freeze contents, so a write that both passes observe identically
/// (for example a same-length rewrite before the first byte is read, or of a suffix not
/// yet read, within one timestamp tick) yields those new bytes, and writes after the
/// final observation are not excluded.
pub struct WorkspaceFileSnapshot {
    path: WorkspaceRelativePath,
    bytes: Vec<u8>,
    sha256: String,
    identity: WorkspaceEntryIdentity,
}

impl WorkspaceFileSnapshot {
    pub fn path(&self) -> &WorkspaceRelativePath {
        &self.path
    }

    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }

    pub fn into_bytes(self) -> Vec<u8> {
        self.bytes
    }

    /// Lowercase hexadecimal SHA-256 of [`Self::bytes`].
    pub fn sha256(&self) -> &str {
        &self.sha256
    }

    pub fn identity(&self) -> WorkspaceEntryIdentity {
        self.identity
    }
}

impl fmt::Debug for WorkspaceFileSnapshot {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("WorkspaceFileSnapshot")
            .field("len", &self.bytes.len())
            .field("sha256", &self.sha256)
            .finish_non_exhaustive()
    }
}

/// One inventory entry. `len` and `modified` are present for regular files; both were
/// observed identically by the first pass and the final re-probe. The modification
/// time is ordering metadata, not proof that bytes are unchanged.
#[derive(Clone, PartialEq, Eq)]
pub struct WorkspaceEntry {
    pub path: WorkspaceRelativePath,
    pub kind: WorkspaceEntryKind,
    pub len: Option<u64>,
    /// Modification time as seconds and nanoseconds.
    pub modified: Option<(i64, i64)>,
}

impl fmt::Debug for WorkspaceEntry {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("WorkspaceEntry")
            .field("kind", &self.kind)
            .finish_non_exhaustive()
    }
}

/// Why a scan stopped before covering everything below its start.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScanStop {
    /// More names existed than the entry budget.
    EntryBudget,
    /// A directory at the depth limit was not descended.
    DepthLimit,
    /// A name whose path would exceed [`MAX_WORKSPACE_PATH_COMPONENTS`] or
    /// [`MAX_WORKSPACE_PATH_BYTES`] was enumerated but not published or descended.
    PathLimit,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScanCompletion {
    Complete,
    /// The entries are a verified prefix of the inventory, never the whole of it.
    Incomplete(ScanStop),
}

/// A verified inventory. Entries are sorted by path.
pub struct WorkspaceScan {
    entries: Vec<WorkspaceEntry>,
    completion: ScanCompletion,
    denied_omitted: usize,
    pruned: usize,
}

impl WorkspaceScan {
    /// Directories published but not descended because [`ScanOptions`] pruned them.
    pub fn pruned(&self) -> usize {
        self.pruned
    }

    pub fn entries(&self) -> &[WorkspaceEntry] {
        &self.entries
    }

    pub fn completion(&self) -> ScanCompletion {
        self.completion
    }

    pub fn is_complete(&self) -> bool {
        self.completion == ScanCompletion::Complete
    }

    /// Denied names seen and omitted; their contents were never enumerated.
    pub fn denied_omitted(&self) -> usize {
        self.denied_omitted
    }
}

impl fmt::Debug for WorkspaceScan {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("WorkspaceScan")
            .field("entries", &self.entries.len())
            .field("completion", &self.completion)
            .field("denied_omitted", &self.denied_omitted)
            .field("pruned", &self.pruned)
            .finish()
    }
}
