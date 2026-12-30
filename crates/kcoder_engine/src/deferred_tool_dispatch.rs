//! Resolve the stable envelope before entering the real tool's execution gate.
use super::*;
use crate::tool_search_runtime::DeferredToolsSnapshot;
use kcoder_tools::{
    ToolSource,
    tool_execute::{TOOL_EXECUTE_SHAPE, ToolExecuteInput},
};

fn empty_deferred_arguments(value: &Value, schema: &Value) -> bool {
    value.as_str() == Some("")
        && schema.get("type").and_then(Value::as_str) == Some("object")
        && schema
            .get("properties")
            .and_then(Value::as_object)
            .is_some_and(|properties| properties.is_empty())
        && schema
            .get("required")
            .is_none_or(|required| required.as_array().is_some_and(Vec::is_empty))
}

fn canonical_deferred_arguments(arguments: Value, schema: &Value) -> (Value, bool) {
    if empty_deferred_arguments(&arguments, schema) {
        (Value::Object(Default::default()), true)
    } else {
        (arguments, false)
    }
}

/// Classify a deferred call for scheduling only. Invocation must still resolve
/// the live tool and recheck its schema, visibility and permissions.
pub(super) fn deferred_tool_is_concurrency_safe(
    engine: &QueryEngine,
    native: &ToolRegistry,
    deferred: &DeferredToolsSnapshot,
    input: &Value,
) -> bool {
    if !native
        .get("tool_execute")
        .is_some_and(|tool| tool.source() == ToolSource::Builtin)
    {
        return false;
    }
    let Ok(envelope) = kcoder_tools::parse_input::<ToolExecuteInput>(input) else {
        return false;
    };
    let (Some(tool), Some(schema)) = (
        deferred.tools.get(&envelope.tool_name),
        deferred.schemas.get(&envelope.tool_name),
    ) else {
        return false;
    };
    let (arguments, _) = canonical_deferred_arguments(envelope.arguments, schema);
    if kcoder_tools::validate_input_against_schema(&arguments, schema).is_err() {
        return false;
    }
    if matches!(tool.source(), ToolSource::Builtin) {
        return crate::tool_search_runtime::is_deferrable_builtin(tool.as_ref())
            && engine.can_schedule_independently(tool.as_ref(), &arguments);
    }
    tool.is_read_only() && tool.is_concurrency_safe(&arguments)
}

pub(super) struct ModelToolRegistry<'a> {
    pub native: &'a ToolRegistry,
    pub deferred: &'a DeferredToolsSnapshot,
    pub arrangement_mode: bool,
    pub wait_shortening: Option<kcoder_tools::WaitShortening>,
}

impl QueryEngine {
    pub(super) async fn execute_model_request_tool(
        &self,
        id: &str,
        name: &str,
        input: Value,
        prompt: &dyn PermissionPrompt,
        registry: ModelToolRegistry<'_>,
    ) -> Result<(
        ToolOutput,
        PermissionDecision,
        Option<Value>,
        Vec<EngineEvent>,
    )> {
        // A built-in advertised after discovery uses the same frozen binding, live
        // checks and deny rules as the legacy envelope. No same-batch promotion.
        let promoted = registry.deferred.direct.iter().any(|target| target == name)
            && registry.native.get(name).is_some()
            && registry.native.get("tool_search").is_some()
            && registry.native.get("tool_execute").is_some();
        if !promoted && name != "tool_execute" {
            if let Some(reason) = self.deferred_direct_call_error(name, registry.native) {
                return Ok((
                    ToolOutput::error(reason),
                    PermissionDecision::Deny,
                    None,
                    Vec::new(),
                ));
            }
            return self
                .execute_tool_in_scope(
                    id,
                    name,
                    input,
                    prompt,
                    crate::tool_batch_runtime::ToolExecutionScope {
                        active_tools: registry.native,
                        arrangement_mode: registry.arrangement_mode,
                        origin: crate::tool_batch_runtime::ToolInvocationOrigin::Model,
                        wait_shortening: registry.wait_shortening,
                    },
                )
                .await;
        }
        let rejected = |reason: String| {
            Ok((
                ToolOutput::error(reason),
                PermissionDecision::Deny,
                None,
                Vec::new(),
            ))
        };
        if !self.tool_search_enabled()
            || !registry
                .native
                .get("tool_execute")
                .is_some_and(|tool| tool.source() == ToolSource::Builtin)
            || registry.deferred.owner != self.state.session_id()
            || self.active_tool_registry().get("tool_execute").is_none()
        {
            return rejected("ToolExecute is unavailable in this request".into());
        }
        let denied = || {
            let reason = "ToolExecute was denied by an explicit permission rule".to_string();
            Ok((
                ToolOutput::error(&reason),
                PermissionDecision::Deny,
                None,
                vec![EngineEvent::ToolDenied {
                    id: id.into(),
                    name: name.into(),
                    reason,
                }],
            ))
        };
        let input = if promoted {
            serde_json::json!({"tool_name":name, "arguments":input})
        } else {
            input
        };
        if recover_read_lock(&self.permissions, "permissions")
            .is_explicitly_denied("tool_execute", &input)
        {
            return denied();
        }
        let envelope: ToolExecuteInput = match kcoder_tools::parse_input(&input) {
            Ok(value) => value,
            Err(error) => {
                return rejected(format!(
                    "{error}. Nothing ran. Use ToolExecute {TOOL_EXECUTE_SHAPE}. \
                     Replace NAME with the exact discovered name and put target fields inside arguments."
                ));
            }
        };
        let Some(tool) = registry.deferred.tools.get(&envelope.tool_name) else {
            return rejected("ToolExecute requires a tool discovered before this model request. Use its definition on a subsequent request.".into());
        };
        let current = self.searchable_tools();
        let Some(live) = current.get(&envelope.tool_name) else {
            return rejected("The discovered tool is no longer permitted or registered".into());
        };
        let live_schema = self.deferred_schema(&live);
        if (matches!(tool.source(), ToolSource::Builtin)
            && !crate::tool_search_runtime::is_deferrable_builtin(tool.as_ref()))
            || !Arc::ptr_eq(&tool, &live)
            || registry.deferred.schemas.get(&envelope.tool_name) != Some(&live_schema)
        {
            return rejected(
                "The discovered tool source/schema changed. Refresh its definition before execution"
                    .into(),
            );
        }
        // Some providers encode an empty argument object as an empty string.
        // Check the canonical envelope too before routing to the real tool.
        let (arguments, canonicalized) =
            canonical_deferred_arguments(envelope.arguments, &live_schema);
        if canonicalized {
            let canonical = serde_json::json!({"tool_name": &envelope.tool_name, "arguments": {}});
            if recover_read_lock(&self.permissions, "permissions")
                .is_explicitly_denied("tool_execute", &canonical)
            {
                return denied();
            }
        }
        // This is routing, not recursive execution under the envelope's gate.
        // Real schema validation, permission prompts, Hooks and cancellation run once.
        let target_registry = ToolRegistry::new().register_arc(tool);
        self.execute_tool_with_registry(
            id,
            &envelope.tool_name,
            arguments,
            prompt,
            &target_registry,
            registry.arrangement_mode,
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn empty_string_recovery_is_specific_to_a_deferred_tool_without_parameters() {
        let no_args = json!({"type":"object","properties":{},"additionalProperties":false});
        assert!(empty_deferred_arguments(&json!(""), &no_args));
        assert!(!empty_deferred_arguments(&json!(" "), &no_args));
        assert!(!empty_deferred_arguments(&json!(null), &no_args));
        assert!(!empty_deferred_arguments(
            &json!(""),
            &json!({"type":"string"})
        ));
        assert!(!empty_deferred_arguments(
            &json!(""),
            &json!({"type":"object","properties":{"query":{"type":"string"}},"required":["query"]})
        ));
    }
}
