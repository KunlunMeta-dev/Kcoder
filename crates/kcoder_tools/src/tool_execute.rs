//! Stable execution envelope; Engine resolves it before actual permission/Hooks.
use crate::{Tool, ToolContext, ToolError, ToolOutput};
use async_trait::async_trait;
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::Value;

pub const TOOL_EXECUTE_SHAPE: &str = r#"{"tool_name":"NAME","arguments":{"field":"value"}}"#;

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ToolExecuteInput {
    /// Exact discovered name in this thread.
    pub tool_name: String,
    /// Put target fields here as native JSON matching the discovered schema. Use {} for no fields.
    pub arguments: Value,
}

#[derive(Debug)]
pub struct ToolExecuteTool;

#[async_trait]
impl Tool for ToolExecuteTool {
    fn name(&self) -> String {
        "tool_execute".into()
    }
    fn description(&self) -> String {
        format!(
            "Run one previously discovered tool. Shape: {TOOL_EXECUTE_SHAPE}. Replace NAME and fields \
             on every call. Prefer direct calls for attached tools. No nesting or same-batch discovery. Permissions, Hooks and cancellation \
             apply. Recheck uncertain effects before retrying."
        )
    }
    fn input_schema(&self) -> Value {
        crate::clean_schema(schemars::schema_for!(ToolExecuteInput))
    }
    fn input_schema_is_stable(&self) -> bool {
        true
    }
    async fn call(&self, _: Value, _: &ToolContext) -> Result<ToolOutput, ToolError> {
        Err(ToolError::Execution(
            "ToolExecute requires the owning Engine's request-bound dispatcher".into(),
        ))
    }
}
