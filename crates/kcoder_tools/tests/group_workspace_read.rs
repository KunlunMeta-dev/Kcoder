//! Public contract of the held-handle group workspace read capability, against real
//! files in owned temporary directories. Race cases mutate the filesystem from the
//! public progress observer or from a concurrent thread; nothing bypasses verification.
//! Linux and Windows have an implementation; elsewhere construction must fail closed.
//! The Linux modules use Unix modes and symlinks; `windows` covers the Windows contract.
#[cfg(target_os = "linux")]
#[path = "group_workspace_read/basic.rs"]
mod basic;
#[cfg(target_os = "linux")]
#[path = "group_workspace_read/deny.rs"]
mod deny;
#[cfg(target_os = "linux")]
#[path = "group_workspace_read/exhaustion.rs"]
mod exhaustion;
#[cfg(target_os = "linux")]
#[path = "group_workspace_read/final_verification.rs"]
mod final_verification;
#[cfg(target_os = "linux")]
#[path = "group_workspace_read/limits.rs"]
mod limits;
#[cfg(target_os = "linux")]
#[path = "group_workspace_read/links.rs"]
mod links;
#[cfg(target_os = "linux")]
#[path = "group_workspace_read/options.rs"]
mod options;
#[cfg(target_os = "linux")]
#[path = "group_workspace_read/races.rs"]
mod races;
#[cfg(target_os = "linux")]
#[path = "group_workspace_read/support.rs"]
mod support;

#[cfg(windows)]
#[path = "group_workspace_read/windows.rs"]
mod windows;

#[cfg(not(any(target_os = "linux", windows)))]
#[test]
fn unsupported_platforms_fail_closed_at_construction() {
    use kcoder_tools::group_chat::workspace_read::{WorkspaceReadCapability, WorkspaceReadError};
    let root = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(root.path()).unwrap();
    assert_eq!(
        WorkspaceReadCapability::open(&root, &[]).unwrap_err(),
        WorkspaceReadError::UnsupportedPlatform
    );
}
