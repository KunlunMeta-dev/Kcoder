use kcoder_plugin_sdk::{CallToolResult, ContentBlock, ToolPlugin};
use schemars::JsonSchema;
use serde::Deserialize;

#[derive(Deserialize, JsonSchema)]
struct EchoInput {
    /// Text to return to the caller.
    text: String,
}

async fn echo(input: EchoInput) -> CallToolResult {
    CallToolResult::success(vec![ContentBlock::text(input.text)])
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> anyhow::Result<()> {
    let mut plugin = ToolPlugin::new(env!("CARGO_PKG_NAME"), env!("CARGO_PKG_VERSION"));
    plugin.register_tool("echo", "Return the supplied text.", echo)?;
    plugin.serve_stdio().await
}
