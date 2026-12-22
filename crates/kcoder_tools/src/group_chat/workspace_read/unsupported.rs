//! Platforms without a verified held-handle implementation fail closed at construction.
use super::{
    DeniedPathSummary, ReadControl, ReadLimits, ScanLimits, ScanOptions, WorkspaceEntryIdentity,
    WorkspaceFileSnapshot, WorkspaceReadCounters, WorkspaceReadError, WorkspaceRelativePath,
    WorkspaceScan,
};
use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// Uninhabited: no value exists, so no method below can run.
pub(super) enum Inner {}

impl Inner {
    pub(super) fn open(_root: &Path, _denied: &[PathBuf]) -> Result<Self, WorkspaceReadError> {
        Err(WorkspaceReadError::UnsupportedPlatform)
    }

    pub(super) fn root_path(&self) -> &Path {
        match *self {}
    }

    pub(super) fn root_components(&self) -> &[OsString] {
        match *self {}
    }

    pub(super) fn read_file(
        &self,
        _path: &WorkspaceRelativePath,
        _limits: ReadLimits,
        _control: &mut ReadControl<'_>,
    ) -> Result<WorkspaceFileSnapshot, WorkspaceReadError> {
        match *self {}
    }

    pub(super) fn entry_identity(
        &self,
        _path: &WorkspaceRelativePath,
        _control: &mut ReadControl<'_>,
    ) -> Result<WorkspaceEntryIdentity, WorkspaceReadError> {
        match *self {}
    }

    pub(super) fn scan(
        &self,
        _start: &WorkspaceRelativePath,
        _limits: ScanLimits,
        _options: &ScanOptions,
        _control: &mut ReadControl<'_>,
    ) -> Result<WorkspaceScan, WorkspaceReadError> {
        match *self {}
    }

    pub(super) fn denied_summary(&self) -> DeniedPathSummary {
        match *self {}
    }

    pub(super) fn counters(&self) -> WorkspaceReadCounters {
        match *self {}
    }
}
