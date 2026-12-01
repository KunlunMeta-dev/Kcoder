//! Host-only document snapshots using the same workspace boundary as group reads.

use super::{
    evidence::{credential_path, credential_patterns},
    workspace_read::{ReadLimits, WorkspaceReadError, WorkspaceRelativePath},
    workspace_tools::run_blocking,
};
use crate::{ToolContext, ToolError};
use serde_json::Value;
use std::time::Duration;

pub fn group_document_path_allowed(path: &WorkspaceRelativePath) -> bool {
    !path.is_root()
        && !path
            .components()
            .any(|part| credential_path(&part.to_string_lossy()))
}

/// Read the exact pinned document while retaining the call's workspace I/O owner.
pub async fn read_group_document_snapshot(
    context: &ToolContext,
    path: WorkspaceRelativePath,
    expected_sha256: String,
    limit: u64,
    budget: Duration,
) -> Result<Vec<u8>, ToolError> {
    if !group_document_path_allowed(&path) {
        return Err(ToolError::Execution(
            "GROUP_OFFICE_MATERIAL_UNAVAILABLE".into(),
        ));
    }
    let limits = ReadLimits::new(limit)
        .map_err(|_| ToolError::Execution("GROUP_OFFICE_MATERIAL_UNAVAILABLE".into()))?;
    run_blocking(context, budget, move |worker| {
        let snapshot = worker
            .control()
            .and_then(|mut control| worker.capability.read_file(&path, limits, &mut control))
            .map_err(|error| match error {
                WorkspaceReadError::Cancelled => ToolError::Aborted,
                _ => ToolError::Execution("GROUP_OFFICE_MATERIAL_UNAVAILABLE".into()),
            })?;
        if snapshot.sha256() != expected_sha256 {
            return Err(ToolError::Execution("GROUP_OFFICE_MATERIAL_CHANGED".into()));
        }
        Ok(snapshot.into_bytes())
    })
    .await?
}

/// OfficeRead returns bounded JSON. Inspect the decoded strings before they enter group context.
pub fn group_document_output_allowed(output: &Value) -> bool {
    match output {
        Value::String(text) => !credential_patterns().is_match(text),
        Value::Array(items) => items.iter().all(group_document_output_allowed),
        Value::Object(items) => items.iter().all(|(key, item)| {
            !credential_patterns().is_match(key) && group_document_output_allowed(item)
        }),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extracted_document_credential_is_not_released() {
        assert!(group_document_output_allowed(
            &json!({"chunks": [{"text": "Project notes"}]})
        ));
        assert!(!group_document_output_allowed(
            &json!({"chunks": [{"text": "authorization = Bearer synthetic_fixture_value"}]})
        ));
    }

    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    #[tokio::test]
    async fn document_snapshot_rejects_replacement_at_the_same_path() {
        use crate::group_chat::workspace_read::WorkspaceReadCapability;
        use sha2::{Digest, Sha256};

        let root = tempfile::tempdir().unwrap();
        let filename = root.path().join("notes.md");
        let original = b"pinned document";
        std::fs::write(&filename, original).unwrap();
        let context = ToolContext::new(kcoder_state::AppState::new(root.path()))
            .with_group_workspace_read(WorkspaceReadCapability::open(root.path(), &[]).unwrap());
        let path = WorkspaceRelativePath::parse("notes.md").unwrap();
        let digest = format!("{:x}", Sha256::digest(original));
        let budget = Duration::from_secs(2);
        assert_eq!(
            read_group_document_snapshot(&context, path.clone(), digest.clone(), 4096, budget)
                .await
                .unwrap(),
            original
        );
        std::fs::write(filename, b"other document").unwrap();
        assert!(matches!(
            read_group_document_snapshot(&context, path, digest, 4096, budget).await,
            Err(ToolError::Execution(code)) if code == "GROUP_OFFICE_MATERIAL_CHANGED"
        ));
    }
}
