//! The only platform-specific mapping of the held-handle reader: OS error codes.
use super::super::error::{RootRejection, WorkspaceReadError};

#[cfg(unix)]
pub(in super::super) fn map_io(error: &std::io::Error) -> WorkspaceReadError {
    match error.raw_os_error() {
        Some(libc::ENOENT) => WorkspaceReadError::NotFound,
        Some(libc::EACCES | libc::EPERM) => WorkspaceReadError::PermissionDenied,
        Some(libc::ELOOP) => WorkspaceReadError::Link,
        Some(libc::ENOTDIR) => WorkspaceReadError::NotADirectory,
        Some(libc::ENXIO | libc::ENODEV) => WorkspaceReadError::SpecialFile,
        _ => WorkspaceReadError::Io(error.kind()),
    }
}

#[cfg(unix)]
pub(super) fn root_rejection(error: Option<&std::io::Error>) -> RootRejection {
    match error.and_then(std::io::Error::raw_os_error) {
        Some(libc::ENOENT) => RootRejection::Missing,
        Some(libc::EACCES | libc::EPERM) => RootRejection::PermissionDenied,
        Some(libc::ELOOP | libc::ENOTDIR) | None => RootRejection::NotOrdinaryDirectory,
        Some(_) => RootRejection::Io(error.map_or(std::io::ErrorKind::Other, |e| e.kind())),
    }
}

/// Win32 error codes, written out so this crate needs no extra `windows-sys` features.
#[cfg(windows)]
mod code {
    pub(super) const FILE_NOT_FOUND: i32 = 2;
    pub(super) const PATH_NOT_FOUND: i32 = 3;
    pub(super) const ACCESS_DENIED: i32 = 5;
    pub(super) const SHARING_VIOLATION: i32 = 32;
    pub(super) const DIRECTORY: i32 = 267;
    pub(super) const STOPPED_ON_SYMLINK: i32 = 681;
    pub(super) const CANT_ACCESS_FILE: i32 = 1920;
    pub(super) const CANT_RESOLVE_FILENAME: i32 = 1921;
    pub(super) const NOT_A_REPARSE_POINT: i32 = 4390;
}

#[cfg(windows)]
pub(in super::super) fn map_io(error: &std::io::Error) -> WorkspaceReadError {
    match error.raw_os_error() {
        Some(code::FILE_NOT_FOUND | code::PATH_NOT_FOUND) => WorkspaceReadError::NotFound,
        Some(code::ACCESS_DENIED | code::SHARING_VIOLATION) => WorkspaceReadError::PermissionDenied,
        Some(
            code::STOPPED_ON_SYMLINK
            | code::CANT_ACCESS_FILE
            | code::CANT_RESOLVE_FILENAME
            | code::NOT_A_REPARSE_POINT,
        ) => WorkspaceReadError::Link,
        Some(code::DIRECTORY) => WorkspaceReadError::NotADirectory,
        _ => WorkspaceReadError::Io(error.kind()),
    }
}

#[cfg(windows)]
pub(super) fn root_rejection(error: Option<&std::io::Error>) -> RootRejection {
    match error.and_then(std::io::Error::raw_os_error) {
        Some(code::FILE_NOT_FOUND | code::PATH_NOT_FOUND) => RootRejection::Missing,
        Some(code::ACCESS_DENIED | code::SHARING_VIOLATION) => RootRejection::PermissionDenied,
        Some(code::DIRECTORY | code::STOPPED_ON_SYMLINK | code::CANT_ACCESS_FILE) | None => {
            RootRejection::NotOrdinaryDirectory
        }
        Some(_) => RootRejection::Io(error.map_or(std::io::ErrorKind::Other, |e| e.kind())),
    }
}
