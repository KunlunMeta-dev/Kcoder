//! Native execution of a confirmed kworker document read.

use super::RoomAuthority;
use crate::app_server::integrations::office::{
    OfficeReadHeader, OfficeReadWorker, authorize_office_action,
};
use anyhow::{Result, ensure};
use kcoder_config::Settings;
use kcoder_engine::group_chat::{
    native::NativeGroupCall,
    office::{
        GROUP_OFFICE_MATERIAL_LIMIT, GROUP_OFFICE_READ_SOURCE, GroupOfficeMaterial,
        GroupOfficeReadRequest,
    },
};
use kcoder_permissions::PermissionEngine;
use kcoder_tools::{
    Tool, ToolError, ToolSource,
    group_chat::{
        group_document_output_allowed, read_group_document_snapshot,
        workspace_read::WorkspaceRelativePath,
    },
    integrations::office::OfficeReadTool,
};
use kcoder_types::integrations::office::OfficeArtifactRef;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{any::TypeId, path::Path, sync::Arc, time::Duration};

const MATERIAL_BUDGET: Duration = Duration::from_secs(8);

impl RoomAuthority {
    pub(super) fn check_office_read_tool(
        &self,
        call: &NativeGroupCall,
        tool: &Arc<dyn Tool>,
        input: &Value,
        settings: &Settings,
    ) -> Result<()> {
        ensure!(
            tool.as_ref().type_id() == TypeId::of::<OfficeReadTool>()
                && tool.is_read_only()
                && matches!(tool.source(), ToolSource::NativeFeature { feature, tool, revision }
                    if feature == "office" && tool == "OfficeRead" && revision == GROUP_OFFICE_READ_SOURCE),
            "GROUP_OFFICE_MATERIAL_UNAVAILABLE"
        );
        let reference: OfficeArtifactRef = serde_json::from_value(
            input
                .get("reference")
                .cloned()
                .ok_or_else(|| anyhow::anyhow!("GROUP_OFFICE_MATERIAL_UNAVAILABLE"))?,
        )?;
        self.admit_office_material(call, &reference, settings)?;
        Ok(())
    }

    fn admit_office_material(
        &self,
        call: &NativeGroupCall,
        reference: &OfficeArtifactRef,
        settings: &Settings,
    ) -> Result<GroupOfficeMaterial> {
        ensure!(
            settings.integrations.office.enabled
                && self
                    .models
                    .get(&call.start().member_id)
                    .is_some_and(|pin| pin.denied_paths == settings.sandbox.denied_paths),
            "GROUP_OFFICE_MATERIAL_UNAVAILABLE"
        );
        let material = call
            .office_material(reference)
            .map_err(|_| anyhow::anyhow!("GROUP_OFFICE_MATERIAL_UNAVAILABLE"))?;
        let permissions = PermissionEngine::from_settings(settings);
        let path = WorkspaceRelativePath::parse(&material.attachment.path)?;
        let absolute = self.native.workspace_path()?.join(path.to_path_buf());
        ensure!(
            !permissions.is_explicitly_denied("OfficeRead", &json!({"reference": reference}))
                && !permissions
                    .is_explicitly_denied("read", &json!({"file_path": material.attachment.path}))
                && !permissions.is_explicitly_denied("read", &json!({"file_path": absolute})),
            "GROUP_OFFICE_MATERIAL_UNAVAILABLE"
        );
        authorize_office_action(
            &self.native,
            "office.input.read",
            call.start().call_id.as_str(),
        )?;
        Ok(material)
    }

    pub(super) async fn read_office_document(
        &self,
        call: &NativeGroupCall,
        request: GroupOfficeReadRequest<'_>,
    ) -> Result<Value, ToolError> {
        let unavailable = |_| ToolError::Execution("GROUP_OFFICE_MATERIAL_UNAVAILABLE".into());
        let settings = self.checked_group_settings(call).map_err(unavailable)?;
        let workspace = self.native.workspace_path().map_err(unavailable)?;
        if request.context.state.cwd() != workspace
            || request
                .context
                .group_workspace_read()
                .is_none_or(|capability| capability.root_path() != workspace)
        {
            return Err(ToolError::Execution(
                "GROUP_OFFICE_MATERIAL_UNAVAILABLE".into(),
            ));
        }
        let deadline = tokio::time::Instant::now() + MATERIAL_BUDGET;
        let remaining = || {
            deadline
                .checked_duration_since(tokio::time::Instant::now())
                .filter(|budget| budget.as_millis() > 0)
                .ok_or_else(|| ToolError::Execution("GROUP_OFFICE_READ_FAILED".into()))
        };
        let material = self
            .admit_office_material(call, request.reference, &settings)
            .map_err(unavailable)?;
        let path = WorkspaceRelativePath::parse(&material.attachment.path)
            .map_err(|_| ToolError::Execution("GROUP_OFFICE_MATERIAL_UNAVAILABLE".into()))?;
        let cancel = request
            .context
            .abort_token
            .as_ref()
            .ok_or(ToolError::Aborted)?;
        let bytes = read_group_document_snapshot(
            request.context,
            path.clone(),
            material.attachment.content_sha256.clone(),
            GROUP_OFFICE_MATERIAL_LIMIT,
            remaining()?,
        )
        .await?;
        let refreshed = self.checked_group_settings(call).map_err(unavailable)?;
        self.admit_office_material(call, request.reference, &refreshed)
            .map_err(unavailable)?;
        let filename = Path::new(&material.attachment.path)
            .file_name()
            .and_then(|value| value.to_str())
            .ok_or_else(|| ToolError::Execution("GROUP_OFFICE_MATERIAL_UNAVAILABLE".into()))?;
        let scope = serde_json::to_vec(&(
            self.native.scope(),
            call.room(),
            call.start().snapshot.charter_revision,
        ))
        .map_err(|_| ToolError::Execution("GROUP_OFFICE_MATERIAL_UNAVAILABLE".into()))?;
        let worker = OfficeReadWorker::from_trusted_program(
            &std::env::current_exe()
                .map_err(|_| ToolError::Execution("GROUP_OFFICE_MATERIAL_UNAVAILABLE".into()))?,
        )
        .map_err(unavailable)?;
        let output = worker
            .read(
                OfficeReadHeader {
                    schema_version: 1,
                    operation: Some("group_document".into()),
                    reference: material.reference,
                    filename: filename.to_owned(),
                    byte_length: bytes.len() as u64,
                    sha256: material.attachment.content_sha256.clone(),
                    scope_sha256: format!("{:x}", Sha256::digest(scope)),
                    cursor: request.cursor.map(str::to_owned),
                    limit: request.limit,
                },
                bytes,
                remaining()?.as_millis() as u64,
                cancel,
            )
            .await
            .map_err(|_| {
                if cancel.is_cancelled() {
                    ToolError::Aborted
                } else {
                    ToolError::Execution("GROUP_OFFICE_READ_FAILED".into())
                }
            })?;
        read_group_document_snapshot(
            request.context,
            path,
            material.attachment.content_sha256,
            GROUP_OFFICE_MATERIAL_LIMIT,
            remaining()?,
        )
        .await?;
        let refreshed = self.checked_group_settings(call).map_err(unavailable)?;
        self.admit_office_material(call, request.reference, &refreshed)
            .map_err(unavailable)?;
        if !group_document_output_allowed(&output) {
            return Err(ToolError::Execution("GROUP_OFFICE_OUTPUT_WITHHELD".into()));
        }
        Ok(output)
    }
}
