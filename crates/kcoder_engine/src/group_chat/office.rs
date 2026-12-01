//! Group OfficeRead is bound to a confirmed room attachment and one admitted member call.

use super::native::NativeGroupCall;
use async_trait::async_trait;
use kcoder_tools::{
    ToolContext, ToolError,
    group_chat::{group_document_path_allowed, workspace_read::WorkspaceRelativePath},
    integrations::office::{OfficeDataAction, OfficeToolBackend},
    wiki_document::file_capability,
};
use kcoder_types::{
    agent_definition::AgentResourceRef,
    group_chat::{Charter, CharterAttachmentRef, GroupCallPurpose, GroupRoomId},
    integrations::office::{OfficeArtifactRef, OfficeDatasetQuery, OfficeGenerationSpec},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    path::Path,
    sync::{Arc, OnceLock},
};

pub const GROUP_OFFICE_MATERIAL_LIMIT: u64 = super::draft::MAX_ATTACHMENT_BYTES;
pub const GROUP_OFFICE_READ_SOURCE: &str = "group-office-read-v1";

#[derive(Clone)]
pub struct GroupOfficeMaterial {
    pub reference: OfficeArtifactRef,
    pub attachment: CharterAttachmentRef,
}

pub struct GroupOfficeReadRequest<'a> {
    pub reference: &'a OfficeArtifactRef,
    pub cursor: Option<&'a str>,
    pub limit: usize,
    pub context: &'a ToolContext,
}

pub fn group_office_purpose(purpose: &GroupCallPurpose) -> bool {
    matches!(
        purpose,
        GroupCallPurpose::Proposal {}
            | GroupCallPurpose::Review {}
            | GroupCallPurpose::Speak { .. }
            | GroupCallPurpose::ListDecisions {}
            | GroupCallPurpose::Draft { .. }
    )
}

pub(super) fn group_office_materials(
    room: &GroupRoomId,
    revision: u32,
    charter: &Charter,
) -> Vec<GroupOfficeMaterial> {
    charter
        .attachments
        .iter()
        .filter_map(|attachment| {
            let path = WorkspaceRelativePath::parse(&attachment.path).ok()?;
            let filename = Path::new(&attachment.path).file_name()?.to_str()?;
            if !group_document_path_allowed(&path)
                || filename.chars().count() > 200
                || filename.chars().any(char::is_control)
                || file_capability(filename)?.requires_vision
            {
                return None;
            }
            let identity = serde_json::to_vec(&(
                "group-office-material-v1",
                room,
                revision,
                &attachment.path,
                &attachment.content_sha256,
            ))
            .ok()?;
            Some(GroupOfficeMaterial {
                reference: OfficeArtifactRef {
                    id: format!("group-office-{:x}", Sha256::digest(identity)),
                    revision: 1,
                },
                attachment: attachment.clone(),
            })
        })
        .collect()
}

pub(super) struct GroupOfficeReader {
    materials: Vec<GroupOfficeMaterial>,
    session_id: String,
    call: OnceLock<Arc<NativeGroupCall>>,
}

impl GroupOfficeReader {
    pub(super) fn new(materials: Vec<GroupOfficeMaterial>, session_id: String) -> Self {
        Self {
            materials,
            session_id,
            call: OnceLock::new(),
        }
    }

    pub(super) fn bind_native(&self, call: Arc<NativeGroupCall>) {
        let bound = self.call.set(call);
        debug_assert!(
            bound.is_ok(),
            "the group document reader is bound only once"
        );
    }

    pub(super) fn material(&self, reference: &OfficeArtifactRef) -> Option<&GroupOfficeMaterial> {
        self.materials
            .iter()
            .find(|material| &material.reference == reference)
    }

    pub(super) fn context_data(&self) -> Value {
        let materials: Vec<_> = self.materials.iter().map(|material| {
            json!({"reference": material.reference, "path": material.attachment.path})
        }).collect();
        json!({"kind": "office_materials", "materials": materials})
    }
}

#[async_trait]
impl OfficeToolBackend for GroupOfficeReader {
    fn source_revision(&self) -> &str {
        GROUP_OFFICE_READ_SOURCE
    }

    async fn read_input(
        &self,
        reference: OfficeArtifactRef,
        cursor: Option<String>,
        limit: usize,
        context: &ToolContext,
    ) -> Result<Value, ToolError> {
        if context.state.session_id() != self.session_id || self.material(&reference).is_none() {
            return Err(office_denied());
        }
        let call = self.call.get().cloned().ok_or_else(office_denied)?;
        let token = context
            .abort_token
            .as_ref()
            .ok_or_else(office_denied)?
            .child_token();
        let scope = context
            .group_workspace_io_scope()
            .ok_or_else(office_denied)?;
        let enrollment = scope
            .track_group_effect(&token)
            .map_err(|_| ToolError::Aborted)?;
        let _cancel_on_drop = token.clone().drop_guard();
        let context = context.clone().with_abort_token(token);
        // The enrolled task must finish host process cleanup even if the member future is dropped.
        tokio::spawn(async move {
            let _enrollment = enrollment;
            call.read_office_document(GroupOfficeReadRequest {
                reference: &reference,
                cursor: cursor.as_deref(),
                limit,
                context: &context,
            })
            .await
        })
        .await
        .map_err(|_| office_denied())?
    }

    async fn create_document(
        &self,
        _: OfficeGenerationSpec,
        _: Vec<AgentResourceRef>,
        _: Value,
        _: &ToolContext,
    ) -> Result<Value, ToolError> {
        Err(office_denied())
    }

    async fn read_data(
        &self,
        _: OfficeDataAction,
        _: OfficeArtifactRef,
        _: Option<OfficeDatasetQuery>,
        _: &ToolContext,
    ) -> Result<Value, ToolError> {
        Err(office_denied())
    }
}

fn office_denied() -> ToolError {
    ToolError::Execution("GROUP_OFFICE_MATERIAL_UNAVAILABLE".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn office_material_ids_are_stable_and_bound_to_room_revision_and_digest() {
        let mut charter = Charter {
            corrections: Vec::new(),
            source: None,
            topic: "Document scope".into(),
            goal: "Read only pinned material".into(),
            background: String::new(),
            attachments: ["README.md", "../escape.md", "image.png"]
                .into_iter()
                .map(|path| CharterAttachmentRef {
                    path: path.into(),
                    content_sha256: "a".repeat(64),
                })
                .collect(),
        };
        let room = GroupRoomId::new("room-a");
        let original = group_office_materials(&room, 1, &charter);
        assert_eq!(original.len(), 1);
        assert_eq!(original[0].attachment.path, "README.md");
        assert_eq!(original[0].reference.revision, 1);
        assert_eq!(
            original[0].reference,
            group_office_materials(&room, 1, &charter)[0].reference
        );
        assert_ne!(
            original[0].reference,
            group_office_materials(&GroupRoomId::new("room-b"), 1, &charter)[0].reference
        );
        assert_ne!(
            original[0].reference,
            group_office_materials(&room, 2, &charter)[0].reference
        );
        charter.attachments[0].content_sha256 = "b".repeat(64);
        assert_ne!(
            original[0].reference,
            group_office_materials(&room, 1, &charter)[0].reference
        );
    }
}
