//! App Server selection of workspace stores for durable V2 receipts.

use super::*;
use kcoder_app_protocol::PrivateRetentionRequestV1;

use kcoder_workspace_rpc::receipts::WorkspaceReceiptAuthority;
pub(super) use kcoder_workspace_rpc::receipts::error_code;

pub(super) enum WorkspaceAuthority<'a> {
    Retention(&'a retention_context::VerifiedRetentionAuthority),
    #[cfg(windows)]
    Windows(&'a dyn native_component_parent::NativeComponentParentAuthority),
}

pub(super) fn workspace_authority<'a>(
    retention: Option<&'a retention_context::VerifiedRetentionAuthority>,
    native_parent: Option<&'a dyn native_component_parent::NativeComponentParentAuthority>,
) -> Option<WorkspaceAuthority<'a>> {
    if let Some(retention) = retention {
        return Some(WorkspaceAuthority::Retention(retention));
    }
    #[cfg(windows)]
    return native_parent
        .filter(|parent| parent.workspace_receipts_available())
        .map(WorkspaceAuthority::Windows);
    #[cfg(not(windows))]
    {
        let _ = native_parent;
        None
    }
}

impl WorkspaceAuthority<'_> {
    pub(super) fn validate(
        &self,
        request: &PrivateRetentionRequestV1,
    ) -> std::result::Result<(), i64> {
        match self {
            Self::Retention(authority) => authority.validate(request),
            #[cfg(windows)]
            Self::Windows(parent) => {
                use kcoder_attachment_retention::workspace_receipt_request;
                workspace_receipt_request::validate_request(request).map_err(|_| -32602i64)?;
                workspace_receipt_request::validate_workspace_context(request)
                    .map_err(|_| -32602i64)?;
                let (_, principal) = parent
                    .administrative_workspace_binding()
                    .map_err(|_| -32001i64)?;
                if principal != kcoder_app_protocol::RetentionPrincipalV1::LocalOs
                    || request.private_retention.context.principal != principal
                {
                    return Err(-32001);
                }
                Ok(())
            }
        }
    }
}

impl WorkspaceReceiptAuthority for WorkspaceAuthority<'_> {
    fn workspace_scope(
        &self,
        request: &PrivateRetentionRequestV1,
    ) -> Result<kcoder_app_protocol::WorkspaceOperationScopeV2> {
        match self {
            Self::Retention(authority) => authority.workspace_scope(request),
            #[cfg(windows)]
            Self::Windows(parent) => {
                let (workspace, _) = parent.administrative_workspace_binding()?;
                kcoder_attachment_retention::workspace_receipt_request::derive_workspace_scope(
                    workspace, request,
                )
            }
        }
    }

    fn workspace_receipts_directory(
        &self,
        create: bool,
    ) -> Result<kcoder_config::PrivateDirectory> {
        match self {
            Self::Retention(authority) => authority.workspace_receipts_directory(create),
            #[cfg(windows)]
            Self::Windows(parent) => parent.workspace_receipts_directory(create),
        }
    }
}

pub(super) async fn dispatch(
    authority: &dyn WorkspaceReceiptAuthority,
    engine: &QueryEngine,
    request: &PrivateRetentionRequestV1,
) -> Result<Value> {
    kcoder_workspace_rpc::receipts::dispatch(
        authority,
        &engine.state,
        &client_workspace_store(engine),
        &client_worktree_store(engine),
        request,
    )
    .await
}

#[cfg(all(test, target_os = "linux"))]
pub(super) async fn dispatch_with_receipt_limit(
    authority: &retention_context::VerifiedRetentionAuthority,
    engine: &QueryEngine,
    request: &PrivateRetentionRequestV1,
    limit: usize,
) -> Result<Value> {
    kcoder_workspace_rpc::receipts::dispatch_with_receipt_limit(
        authority,
        &engine.state,
        &client_workspace_store(engine),
        &client_worktree_store(engine),
        request,
        limit,
    )
    .await
}
