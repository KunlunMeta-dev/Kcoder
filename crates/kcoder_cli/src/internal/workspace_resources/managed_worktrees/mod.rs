//! Managed worktree storage, authorization against workspace roots, and Git lifecycle.

#[path = "comparison.rs"]
mod comparison;
#[path = "operations.rs"]
mod operations;
#[cfg(target_os = "linux")]
pub(crate) mod pilot;
#[path = "registry.rs"]
mod registry;
pub mod relocation;
#[cfg(target_os = "linux")]
pub(crate) mod terminal_site;
#[path = "validation.rs"]
mod validation;
mod write_lease;
pub use write_lease::GitWriteLease;

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::Digest as _;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    time::Duration,
};

pub use comparison::{valid_comparison_text, validate_address, validate_comparison_registry};
pub use operations::{
    app_server_now_ms, authorized_worktree_source, managed_worktree_target_path,
    windows_add_argument, worktree_request,
};
pub use registry::{
    ClientManagedWorktree, ClientWorkspaceRecord, ClientWorkspaceState, ClientWorkspaceStore,
    ClientWorktreeConversation, ClientWorktreeState, ClientWorktreeStore, WorkspaceRuntimeLease,
    acquire_app_server_workspace_runtime_lease, safe_absolute_path, valid_git_object_id,
};
use registry::{ClientWorktreeArchivePreview, ClientWorktreeSnapshot};
pub use validation::{
    is_windows_reserved_basename, valid_artifact_id, validate_thread_id, validate_worktree_id,
};

fn hex_sha256(bytes: &[u8]) -> String {
    format!("{:x}", sha2::Sha256::digest(bytes))
}

fn snapshot_reference(registered_path: &str) -> String {
    format!(
        "refs/kcoder/worktree-snapshots/{}",
        hex_sha256(registered_path.as_bytes())
    )
}

fn matches_snapshot_reference(registered_path: &str, reference: &str) -> bool {
    if reference == snapshot_reference(registered_path) {
        return true;
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};

        // Old releases hashed the verbatim path returned by Windows canonicalize.
        // Reconstruct its spelling from the registered path even after Git removed the directory.
        let legacy_path = match Path::new(registered_path).components().next() {
            Some(Component::Prefix(prefix)) => match prefix.kind() {
                Prefix::Disk(_) => format!(r"\\?\{registered_path}"),
                Prefix::UNC(_, _) => {
                    let Some(rest) = registered_path.strip_prefix(r"\\") else {
                        return false;
                    };
                    format!(r"\\?\UNC\{rest}")
                }
                _ => return false,
            },
            _ => return false,
        };
        reference == snapshot_reference(&legacy_path)
    }
    #[cfg(not(windows))]
    false
}

#[cfg(test)]
#[path = "registry_tests.rs"]
mod registry_tests;
