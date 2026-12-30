use kcoder_plugin_sdk::{CallToolResult, ContentBlock, ToolPlugin};
use schemars::JsonSchema;
use serde::Deserialize;

#[derive(Deserialize, JsonSchema)]
struct WordCountInput {
    /// Text to count. Any Unicode whitespace separates words.
    text: String,
}

async fn word_count(input: WordCountInput) -> CallToolResult {
    let count = input.text.split_whitespace().count();
    CallToolResult::success(vec![ContentBlock::text(count.to_string())])
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> anyhow::Result<()> {
    let mut plugin = ToolPlugin::new("word-count", env!("CARGO_PKG_VERSION"));
    plugin.register_tool(
        "word_count",
        "Count the whitespace-separated words in the supplied text.",
        word_count,
    )?;
    plugin.serve_stdio().await
}
