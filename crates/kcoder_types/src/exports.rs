//! Compatibility exports for KCoder's shared contracts.
pub mod group_chat;
pub mod knowledge_hub;
pub mod model_tool_names;
pub mod task_board;
pub use kcoder_integration_types::{
    agent_definition, continuous_work, integrations, mcp_authorization,
};
pub use kcoder_session_types::*;
pub mod team_work;
