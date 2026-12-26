//! The actual registered `read`, `glob` and `grep` builtins with a host-installed group
//! workspace capability, against owned fixtures. Ordinary contexts are positive
//! controls. Only Linux has a capability implementation.
#[cfg(target_os = "linux")]
#[path = "group_workspace_tools/bounds.rs"]
mod bounds;
#[cfg(target_os = "linux")]
#[path = "group_workspace_tools/containment.rs"]
mod containment;
#[cfg(target_os = "linux")]
#[path = "group_workspace_tools/differential.rs"]
mod differential;
#[cfg(target_os = "linux")]
#[path = "group_workspace_tools/read.rs"]
mod read;
#[cfg(target_os = "linux")]
#[path = "group_workspace_tools/search.rs"]
mod search;
#[cfg(target_os = "linux")]
#[path = "group_workspace_tools/subprocess.rs"]
mod subprocess;
#[cfg(target_os = "linux")]
#[path = "group_workspace_tools/support.rs"]
#[macro_use]
mod support;
