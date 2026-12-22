//! Read-only group diagnostics for one authorized workspace source snapshot.

use super::{
    group_document_output_allowed, group_document_path_allowed,
    workspace_read::{
        ReadLimits, WorkspaceFileSnapshot, WorkspaceReadError, WorkspaceRelativePath,
    },
    workspace_tools::run_blocking,
};
use crate::{Tool, ToolContext, ToolError, ToolOutput};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::{path::Path, time::Duration};

const MAX_SOURCE_BYTES: u64 = 256 * 1024;
const SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(2);

pub struct GroupLspTool;

impl GroupLspTool {
    pub fn available() -> bool {
        crate::lsp::group_python_available()
    }

    pub fn source_path(input: &Value) -> Option<WorkspaceRelativePath> {
        let raw = input.get("file_path")?.as_str()?;
        let path = WorkspaceRelativePath::parse(Path::new(raw)).ok()?;
        let relative = path.to_path_buf();
        (relative
            .extension()
            .is_some_and(|extension| extension == "py")
            && group_document_path_allowed(&path)
            && !path
                .components()
                .any(|part| part == ".git" || part == ".kcoder"))
        .then_some(path)
    }
}

#[async_trait]
impl Tool for GroupLspTool {
    fn name(&self) -> String {
        "LSP".into()
    }

    fn description(&self) -> String {
        "Get bounded Pyright diagnostics for one workspace-relative Python source file. Uses the current file snapshot without opening the workspace in the language server.".into()
    }

    fn input_schema_is_stable(&self) -> bool {
        true
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object", "required": ["file_path"], "additionalProperties": false,
            "properties": {"file_path": {"type": "string", "minLength": 1, "maxLength": 4096}},
        })
    }

    fn is_read_only(&self) -> bool {
        true
    }

    async fn call(&self, input: Value, context: &ToolContext) -> Result<ToolOutput, ToolError> {
        let path =
            Self::source_path(&input).ok_or_else(|| failed("GROUP_LSP_SOURCE_UNAVAILABLE"))?;
        let source = snapshot(context, path.clone()).await?;
        let digest = source.sha256().to_owned();
        let text = String::from_utf8(source.into_bytes())
            .map_err(|_| failed("GROUP_LSP_SOURCE_UNAVAILABLE"))?;
        let scope = context
            .group_workspace_io_scope()
            .ok_or_else(|| failed("GROUP_LSP_SOURCE_UNAVAILABLE"))?;
        let stop = context
            .abort_token
            .as_ref()
            .ok_or(ToolError::Aborted)?
            .child_token();
        let enrollment = scope
            .track_group_effect(&stop)
            .map_err(|_| ToolError::Aborted)?;
        let _stop_on_drop = stop.clone().drop_guard();
        let diagnostics = tokio::spawn(async move {
            let _enrollment = enrollment;
            let result = crate::lsp::group_python_diagnostics(&text, &stop).await;
            if stop.is_cancelled() {
                return Err(ToolError::Aborted);
            }
            result.map_err(|_| failed("GROUP_LSP_DIAGNOSTICS_UNAVAILABLE"))
        })
        .await
        .map_err(|_| failed("GROUP_LSP_DIAGNOSTICS_UNAVAILABLE"))??;
        if snapshot(context, path.clone()).await?.sha256() != digest {
            return Err(failed("GROUP_LSP_SOURCE_CHANGED"));
        }
        let output =
            json!({"filePath": path.to_path_buf(), "sha256": digest, "diagnostics": diagnostics});
        if !group_document_output_allowed(&output) {
            return Err(failed("GROUP_LSP_OUTPUT_WITHHELD"));
        }
        Ok(ToolOutput::text(output.to_string()))
    }
}

async fn snapshot(
    context: &ToolContext,
    path: WorkspaceRelativePath,
) -> Result<WorkspaceFileSnapshot, ToolError> {
    let limits =
        ReadLimits::new(MAX_SOURCE_BYTES).map_err(|_| failed("GROUP_LSP_SOURCE_UNAVAILABLE"))?;
    run_blocking(context, SNAPSHOT_TIMEOUT, move |worker| {
        worker
            .control()
            .and_then(|mut control| worker.capability.read_file(&path, limits, &mut control))
            .map_err(|error| match error {
                WorkspaceReadError::Cancelled => ToolError::Aborted,
                _ => failed("GROUP_LSP_SOURCE_UNAVAILABLE"),
            })
    })
    .await?
}

fn failed(code: &str) -> ToolError {
    ToolError::Execution(code.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn group_lsp_accepts_only_workspace_relative_python_sources() {
        for path in [
            "/tmp/code.py",
            "../code.py",
            ".git/code.py",
            "src/.kcoder/data.py",
            "src/data.txt",
        ] {
            assert!(
                GroupLspTool::source_path(&json!({"file_path": path})).is_none(),
                "{path}"
            );
        }
        assert_eq!(
            GroupLspTool::source_path(&json!({"file_path": "src/code.py"}))
                .unwrap()
                .to_path_buf(),
            Path::new("src/code.py"),
        );
    }

    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    #[tokio::test]
    #[ignore = "requires a trusted system Node/Pyright, Linux confinement and an ordinary account"]
    async fn actual_group_lsp_reports_pyright_diagnostics_from_the_pinned_file() {
        use super::super::workspace_read::WorkspaceReadCapability;
        use tokio_util::sync::CancellationToken;

        assert_ne!(unsafe { libc::geteuid() }, 0);
        assert!(GroupLspTool::available());
        let root = tempfile::tempdir().unwrap();
        std::fs::write(
            root.path().join("owned.py"),
            "def typed(value: int) -> int:\n    return value\n\ntyped('bad')\n",
        )
        .unwrap();
        let context = ToolContext::new(kcoder_state::AppState::new(root.path()))
            .with_abort_token(CancellationToken::new())
            .with_group_workspace_read(WorkspaceReadCapability::open(root.path(), &[]).unwrap());
        let output = GroupLspTool
            .call(json!({"file_path":"owned.py"}), &context)
            .await
            .unwrap();
        let [kcoder_types::ContentBlock::Text { text }] = output.content.as_slice() else {
            panic!("expected one typed diagnostic result");
        };
        let value: Value = serde_json::from_str(text).unwrap();
        assert_eq!(value["filePath"], "owned.py");
        assert_eq!(value["sha256"].as_str().unwrap().len(), 64);
        assert!(
            value["diagnostics"]
                .as_array()
                .unwrap()
                .iter()
                .any(|finding| finding["code"] == "reportArgumentType")
        );
    }
}
