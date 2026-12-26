//! Content-free typed errors. No variant carries a path, name, link target or byte.
use std::fmt;

/// Why a host-supplied workspace root was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RootRejection {
    /// The root was relative.
    NotAbsolute,
    /// The root contained `.`, `..`, repeated separators or another non-canonical form.
    NotCanonical,
    /// The root was a filesystem root, which would grant the whole volume.
    FilesystemRoot,
    /// The root does not exist. It is never created.
    Missing,
    /// A component (including the leaf) is a link, reparse point or non-directory.
    NotOrdinaryDirectory,
    /// The account cannot open a component of the root.
    PermissionDenied,
    /// Another operating-system failure while opening the root.
    Io(std::io::ErrorKind),
}

/// Why one explicit denied path was refused at construction.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DenyRejection {
    /// Empty path text.
    Empty,
    /// `~` home expansion is never performed.
    HomeExpansion,
    /// `..` or another non-canonical component.
    NotCanonical,
    /// A platform prefix (drive, UNC, device or verbatim namespace).
    PlatformPrefix,
    /// The rule equals or contains the workspace root; nothing would remain readable.
    CoversWorkspaceRoot,
    /// An in-scope component is a link, reparse point or special file.
    UnsafeComponent,
    /// An in-scope component cannot be opened by this account, so its target identity
    /// cannot be bound. The rule is never silently dropped.
    Unopenable,
    /// Too many components or bytes.
    TooLong,
}

/// Why a workspace-relative path was refused before any filesystem access.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PathRejection {
    /// Absolute paths need [`super::WorkspaceReadCapability::relative_from_absolute`].
    Absolute,
    /// A drive, UNC, device or verbatim prefix.
    PlatformPrefix,
    /// A `..` component.
    ParentTraversal,
    /// A leading `~` component; home expansion is never performed.
    HomeExpansion,
    /// A component with a NUL byte or a platform-reserved form.
    InvalidComponent,
    /// More than the documented component or byte maximum.
    TooLong,
    /// An absolute path outside the bound root, or non-canonical absolute text.
    OutsideWorkspace,
    /// The operation needs a leaf and received the workspace root.
    RootHasNoLeaf,
}

/// Which limit a caller supplied out of range.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LimitRejection {
    ReadBytes,
    ScanEntries,
    ScanDepth,
    Duration,
    /// More pruned directory names than [`super::MAX_WORKSPACE_SCAN_PRUNED_NAMES`], or a
    /// name that is not one valid path component.
    PrunedNames,
}

/// Every failure of the capability. Errors never contain paths or contents; a partial
/// result is never returned together with an error.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorkspaceReadError {
    /// This platform has no verified held-handle implementation. There is no fallback to
    /// pathname checks.
    UnsupportedPlatform,
    InvalidRoot(RootRejection),
    /// `index` is the position in the host's denied-path list.
    InvalidDeniedPath {
        index: usize,
        reason: DenyRejection,
    },
    TooManyDeniedPaths,
    InvalidPath(PathRejection),
    InvalidLimits(LimitRejection),
    /// The path or an ancestor matches a denied rule by name or bound identity.
    Denied,
    NotFound,
    PermissionDenied,
    /// A link or reparse point was met; it is never followed.
    Link,
    /// A component expected to be a directory is not one.
    NotADirectory,
    /// A file read targeted a directory.
    NotAFile,
    /// FIFO, socket, device or another non-regular entry; it is never opened for reading.
    SpecialFile,
    /// A regular leaf with more than one hard link.
    MultiplyLinked,
    /// A component lives on another filesystem than the root; mounts are not crossed.
    MountBoundary,
    /// The file exceeded the caller's byte limit; no bytes are returned.
    TooLarge,
    /// The leaf or a traversed directory changed during the operation.
    Changed,
    /// The kernel could not provide or complete a namespace observation.
    NamespaceUnverifiable,
    /// The root pathname no longer names the held root directory.
    RootChanged,
    /// A denied rule now resolves through a link or unopenable component, so the rule
    /// cannot be enforced for this operation.
    DenyRuleUnverifiable,
    Cancelled,
    TimedOut,
    /// Another operating-system failure.
    Io(std::io::ErrorKind),
}

impl fmt::Display for WorkspaceReadError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let text = match self {
            Self::UnsupportedPlatform => "group workspace reads are unsupported on this platform",
            Self::InvalidRoot(_) => "group workspace root is not a safe existing directory",
            Self::InvalidDeniedPath { .. } => "a group workspace denied path cannot be enforced",
            Self::TooManyDeniedPaths => "too many group workspace denied paths",
            Self::InvalidPath(_) => "path is not a valid workspace-relative path",
            Self::InvalidLimits(_) => "group workspace read limit is out of range",
            Self::Denied => "path is denied in this group workspace",
            Self::NotFound => "path does not exist in the group workspace",
            Self::PermissionDenied => "permission denied in the group workspace",
            Self::Link => "path contains a link, which is not followed",
            Self::NotADirectory => "a path component is not a directory",
            Self::NotAFile => "path is a directory, not a file",
            Self::SpecialFile => "path is not a regular file",
            Self::MultiplyLinked => "file has multiple hard links",
            Self::MountBoundary => "path crosses a filesystem boundary",
            Self::TooLarge => "file exceeds the read limit",
            Self::Changed => "workspace content changed during the read",
            Self::NamespaceUnverifiable => {
                "workspace file name could not be verified during the read"
            }
            Self::RootChanged => "group workspace root changed",
            Self::DenyRuleUnverifiable => "a denied path can no longer be verified",
            Self::Cancelled => "group workspace read cancelled",
            Self::TimedOut => "group workspace read timed out",
            Self::Io(_) => "group workspace read failed",
        };
        formatter.write_str(text)
    }
}

impl std::error::Error for WorkspaceReadError {}
