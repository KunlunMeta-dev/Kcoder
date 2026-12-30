//! User-visible member activity. These records are independent of room decisions.

use serde::{Deserialize, Serialize};

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum GroupCallProcessEntry {
    ModelRequest {
        number: u32,
    },
    Text {
        request: u32,
        block: u32,
        thinking: bool,
        text: String,
    },
    TextFinished {
        request: u32,
        block: u32,
        interrupted: bool,
    },
    #[serde(rename_all = "camelCase")]
    ToolStarted {
        tool_use_id: String,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        input: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ToolFinished {
        tool_use_id: String,
        is_error: bool,
    },
    #[serde(rename_all = "camelCase")]
    ToolOutput {
        tool_use_id: String,
        text: String,
    },
    CaptureFinished {
        truncated: bool,
    },
}

impl std::fmt::Debug for GroupCallProcessEntry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GroupCallProcessEntry")
            .finish_non_exhaustive()
    }
}
