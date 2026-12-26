//! Multi-file patch tool.
//!
//! `edit` stays the default surface; `tools.file_edit_tool = "apply_patch"`
//! swaps the model-visible edit tool (see the engine surface filter). This is
//! a JSON function tool carrying one `patch` string; lark-grammar freeform
//! exposure is a separate follow-up.

mod apply;
use kcoder_tool_input::syntax::patch as parser;
mod seek;
mod tool;

pub use parser::{Hunk as PatchHunk, parse_patch, patch_affected_paths};
pub use tool::ApplyPatchTool;
