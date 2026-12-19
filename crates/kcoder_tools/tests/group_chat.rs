//! Public contract of the per-call group-chat submission tools. Every call goes through
//! the real `Tool::call` with an owned offline AppState and ToolContext; no Provider,
//! network or persistent write is involved.
#[path = "group_chat/binding.rs"]
mod binding;
#[path = "group_chat/schemas.rs"]
mod schemas;
#[path = "group_chat/semantics.rs"]
mod semantics;
#[path = "group_chat/slot.rs"]
mod slot;
#[path = "group_chat/support.rs"]
mod support;
