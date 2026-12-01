//! Runtime-only group workspace read boundary carried by a tool context.
//!
//! When a host installs a [`WorkspaceReadCapability`], the actual `read`, `glob` and
//! `grep` builtins route every filesystem read through it and never fall back to
//! pathname access. The default context carries none, so ordinary behavior is
//! unchanged. Nothing here is serialized, and no tool input can create, replace or
//! widen the capability: only host code holding a constructed capability can call the
//! builder, and clones or views of the context keep exactly that capability.
//!
//! Installing a capability also creates a fresh [`WorkspaceIoScope`] that owns every
//! strict blocking worker started through this context and its clones. The host closes
//! and drains it to learn when that work has actually finished.
use super::{ToolContext, ToolContextView};
use crate::group_chat::WorkspaceIoScope;
use crate::group_chat::workspace_read::WorkspaceReadCapability;

/// The capability together with the scope that owns its blocking work.
#[derive(Clone)]
pub(super) struct GroupWorkspaceRead {
    capability: WorkspaceReadCapability,
    scope: WorkspaceIoScope,
}

impl ToolContext {
    /// Install the host-admitted workspace read boundary with a new I/O scope. Clones
    /// of the returned context share that scope; another call creates another scope.
    pub fn with_group_workspace_read(mut self, capability: WorkspaceReadCapability) -> Self {
        self.group_workspace_read = Some(GroupWorkspaceRead {
            capability,
            scope: WorkspaceIoScope::new(),
        });
        self
    }

    /// The installed workspace read boundary, if any.
    pub fn group_workspace_read(&self) -> Option<&WorkspaceReadCapability> {
        self.group_workspace_read
            .as_ref()
            .map(|installed| &installed.capability)
    }

    /// Host-facing owner of this context's strict blocking work, if a boundary is
    /// installed. Use [`WorkspaceIoScope::close_and_drain`] before treating calls as settled.
    pub fn group_workspace_io_scope(&self) -> Option<&WorkspaceIoScope> {
        self.group_workspace_read
            .as_ref()
            .map(|installed| &installed.scope)
    }

    pub(crate) fn group_workspace_parts(
        &self,
    ) -> Option<(&WorkspaceReadCapability, &WorkspaceIoScope)> {
        self.group_workspace_read
            .as_ref()
            .map(|installed| (&installed.capability, &installed.scope))
    }
}

impl<'a> ToolContextView<'a> {
    /// The workspace read boundary of the viewed context, if any. Read-only: the view
    /// can neither replace it nor start or close work.
    pub fn group_workspace_read(&self) -> Option<&'a WorkspaceReadCapability> {
        self.group_workspace_read
    }
}
