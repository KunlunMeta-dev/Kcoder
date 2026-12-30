mod command_template;
pub mod config;
pub mod effects;
pub mod execution;
pub mod matching;
mod redaction;
pub mod types;

pub use config::{
    HookConfigIssue, HookConfigIssueSeverity, HooksSettings, discover_hooks,
    discover_hooks_from_settings_path, discover_hooks_with_trust, validate_hook_settings,
};
pub use effects::{AggregatedEffects, process_hook_output};
pub use execution::{
    HookRegistry, HookRuntimeStatus, PluginHookObservation, execute_hooks, first_blocking_error,
};
pub use matching::{matches_if_rule, matches_pattern};
pub use redaction::{hook_bytes_preview, hook_text_preview};
pub use types::{
    HookCommand, HookEffect, HookEvent, HookInput, HookJSONOutput, HookMatcher, HookOutcome,
    HookPermissionBehavior, HookResult, HookSource, HookSourceKind,
};

mod gates;
pub use gates::{GateDecision, GatePolicyError, GatesOnly};

mod prepared;
pub use prepared::{PreparedHook, execute_prepared_hook, prepare_hooks};
