//! Project the frozen executable registry to provider-facing tools without changing permissions.
use crate::{QueryEngine, tool_search_runtime::DeferredToolsSnapshot};
use kcoder_tools::AgentKind;
use kcoder_types::{
    ContentBlock, MessagesRequest, StreamEvent, ToolDefinition,
    model_tool_names::{ModelToolNames, project_agent_role},
};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(super) fn start_block(
    event: &mut StreamEvent,
    engine: &QueryEngine,
    names: ModelToolNames,
    available: &HashSet<String>,
) {
    let StreamEvent::ContentBlockStart {
        content_block: ContentBlock::ToolUse { name, .. },
        ..
    } = event
    else {
        return;
    };
    let internal = names.internal_name(name);
    if internal != name {
        *name = internal.to_owned();
    } else if name == kcoder_config::LEGACY_REVIEW_TOOL_NAME
        && available.contains(kcoder_config::REVIEW_TOOL_NAME)
        && !available.contains(kcoder_config::LEGACY_REVIEW_TOOL_NAME)
        && engine
            .tools
            .get(name)
            .is_some_and(|tool| tool.name() == kcoder_config::REVIEW_TOOL_NAME)
    {
        *name = kcoder_config::REVIEW_TOOL_NAME.into();
    }
}

/// Route only after the full JSON has arrived. Never infer additional authority from a role.
pub(super) fn finish_input(
    names: ModelToolNames,
    name: String,
    mut input: Value,
) -> Result<(String, Value), &'static str> {
    if name == "tool_execute"
        && names.model_name(&name) == "ToolExecute"
        && let Some(Value::String(target)) = input.get_mut("tool_name")
    {
        let id = names.internal_name(target);
        if id != target && matches!(id, "remember" | "memory_search" | "memory_get") {
            *target = id.to_owned();
        }
    }
    if names.model_name(&name) != "Agent"
        || !matches!(name.as_str(), "spawn_agent" | "explore_agent")
    {
        return Ok((name, input));
    }
    let args = input
        .as_object_mut()
        .ok_or("Agent requires a JSON object")?;
    if let Some(prompt) = args.remove("prompt") {
        if args.contains_key("message") {
            return Err("Agent accepts prompt or legacy message, not both");
        }
        args.insert("message".into(), prompt);
    }
    if args.contains_key("message") {
        // A short label must never replace or augment the instructions delegated to a worker.
        args.remove("description");
    }
    let kind = match (args.remove("subagent_type"), args.remove("agent_type")) {
        (Some(_), Some(_)) => return Err("Agent accepts one role field: subagent_type"),
        (Some(value), _) | (_, Some(value)) if !value.is_null() => {
            let role = value
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or("Invalid Agent subagent_type")?;
            match AgentKind::from_alias(role) {
                Some(kind) => Some(kind),
                None if name == "spawn_agent" => {
                    // The current Orchestrate roster and native schema resolve named personas.
                    // Never silently dispatch an unknown persona as the default general worker.
                    args.insert("agent_type".into(), value);
                    return Ok((name, input));
                }
                None => return Err("Unsupported Agent subagent_type"),
            }
        }
        _ => None,
    };
    if name == "explore_agent" || kind == Some(AgentKind::Explore) {
        if names.model_name("explore_agent") != "Agent"
            || kind.is_some_and(|k| k != AgentKind::Explore)
        {
            return Err("This Agent role is unavailable in this request");
        }
        if args.keys().any(|k| {
            !matches!(
                k.as_str(),
                "message"
                    | "description"
                    | "max_turns"
                    | "run_in_background"
                    | "foreground_timeout_ms"
                    | "context_mode"
                    | "context_turns"
            )
        }) {
            return Err(
                "The explore role accepts only a read-only prompt, context and execution controls",
            );
        }
        return Ok(("explore_agent".into(), input));
    }
    if let Some(kind) = kind {
        if !AgentKind::spawn_agent_schema_values().contains(&kind.as_str()) {
            return Err("Unsupported Agent subagent_type");
        }
        args.insert("agent_type".into(), kind.as_str().into());
    }
    Ok((name, input))
}

fn merge_agent_definition(names: ModelToolNames, tools: &mut Vec<ToolDefinition>) {
    let general = names.model_name("spawn_agent") == "Agent";
    let explore = names.model_name("explore_agent") == "Agent";
    if !general && !explore {
        return;
    }
    if general && explore {
        tools.retain(|tool| tool.name != "explore_agent");
    }
    let Some(tool) = tools.iter_mut().find(|t| {
        t.name
            == if general {
                "spawn_agent"
            } else {
                "explore_agent"
            }
    }) else {
        return;
    };
    let schema = &mut tool.input_schema;
    let Some(fields) = schema.get_mut("properties").and_then(Value::as_object_mut) else {
        return;
    };
    if let Some(message) = fields.remove("message") {
        fields.insert("prompt".into(), message);
    }
    fields.insert(
        "description".into(),
        json!({"type":"string","description":"Optional short label for this task."}),
    );
    let mut roles = fields
        .remove("agent_type")
        .unwrap_or_else(|| json!({"type":"string","enum":[]}));
    if let Some(choices) = roles.get_mut("enum").and_then(Value::as_array_mut) {
        for choice in choices.iter_mut() {
            project_agent_role(choice);
        }
        if explore {
            choices.push("explore".into());
        }
    }
    if let Some(default) = roles.get_mut("default") {
        project_agent_role(default);
    }
    if explore {
        if general {
            tool.description.push_str(" Use subagent_type=explore for read-only code search with path:line evidence. The explore role accepts prompt, description, context_mode, context_turns, max_turns and timing controls only. No writes or shell grants.");
        } else {
            roles["description"] = "Only read-only exploration is available.".into();
            roles["default"] = "explore".into();
        }
    }
    fields.insert("subagent_type".into(), roles);
    if let Some(required) = schema.get_mut("required").and_then(Value::as_array_mut) {
        for key in required {
            if key == "message" {
                *key = "prompt".into();
            }
        }
    }
}

impl QueryEngine {
    /// Preserve the order and content of the base tools. Only the previously
    /// selected built-ins are appended, in first-lookup order.
    pub(super) fn append_discovered_builtins(
        &self,
        snapshot: &DeferredToolsSnapshot,
        available: &mut HashSet<String>,
        definitions: &mut Vec<ToolDefinition>,
    ) {
        if snapshot.direct.is_empty()
            || !available.contains("tool_search")
            || !available.contains("tool_execute")
        {
            return;
        }
        let mut ctx = self.tool_description_context();
        ctx.available_tools = self.prompt_capability_tool_names(available);
        let names = Self::model_names_for(&self.tools, available);
        for name in &snapshot.direct {
            let (Some(tool), Some(schema)) = (snapshot.tools.get(name), snapshot.schemas.get(name))
            else {
                continue;
            };
            if !available.insert(name.clone()) {
                continue;
            }
            let text = if name == "WorkflowDraft" {
                kcoder_tools::WorkflowDraftTool.model_description(
                    available.contains("Workflow") || snapshot.schemas.contains_key("Workflow"),
                )
            } else {
                tool.description()
            };
            let mut definition = ToolDefinition {
                name: name.clone(),
                description: crate::tool_schema_runtime::description_for_model_with_input_format(
                    &text,
                    schema,
                    &tool.input_format(),
                ),
                input_schema: schema.clone(),
            };
            kcoder_tools::project_builtin_peer_guidance_with_names(&mut definition, &ctx, &names);
            definitions.push(definition);
        }
    }
}

pub(super) fn project_request(
    names: ModelToolNames,
    request: &mut MessagesRequest,
    snapshot: &DeferredToolsSnapshot,
) {
    merge_agent_definition(names, &mut request.tools);
    names.project_definitions(&mut request.tools);
    names.project_history(&mut request.messages);
    if !snapshot.direct.is_empty()
        && request
            .tools
            .iter()
            .any(|t| t.name == names.model_name("tool_execute"))
    {
        crate::tool_search_context::omit_attached_definitions(
            &mut request.messages,
            &snapshot.direct,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kcoder_tools::{AgentTool, ExploreAgentTool, Tool};

    fn definition(tool: &dyn Tool) -> ToolDefinition {
        ToolDefinition {
            name: tool.name(),
            description: tool.description(),
            input_schema: tool.input_schema(),
        }
    }

    #[test]
    fn one_agent_entry_round_trips_legacy_and_read_only_roles() {
        let mut tools = vec![definition(&ExploreAgentTool), definition(&AgentTool)];
        let names = ModelToolNames::for_builtins(&tools);
        merge_agent_definition(names, &mut tools);
        names.project_definitions(&mut tools);
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name, "Agent");
        let schema = &tools[0].input_schema;
        assert_eq!(schema["required"], json!(["prompt"]));
        assert!(schema["properties"].get("agent_type").is_none());
        let roles = &schema["properties"]["subagent_type"];
        assert_eq!(roles["default"], "general-purpose");
        assert_eq!(
            roles["enum"],
            json!(["general-purpose", "plan", "review", "verifier", "explore"])
        );
        let route = |args| finish_input(names, names.internal_name("Agent").into(), args);
        for (role, id) in [
            ("General-purpose", "general"),
            ("general-purpose", "general"),
            ("General", "general"),
            ("Plan", "plan"),
            ("Review", "review"),
            ("Verifier", "verifier"),
        ] {
            for spelling in [role, id] {
                assert_eq!(
                    route(json!({"prompt":"check","subagent_type":spelling})).unwrap(),
                    (
                        "spawn_agent".into(),
                        json!({"message":"check","agent_type":id})
                    )
                );
            }
        }
        for role in ["explore", "Explore"] {
            assert_eq!(
                route(json!({"prompt":"find this","description":"short","subagent_type":role}))
                    .unwrap(),
                ("explore_agent".into(), json!({"message":"find this"}))
            );
            assert!(
                route(json!({"prompt":"x","subagent_type":role,"allowed_write_paths":["."]}))
                    .is_err()
            );
        }
        assert_eq!(
            route(json!({"message":"review","agent_type":"review"})).unwrap(),
            (
                "spawn_agent".into(),
                json!({"message":"review","agent_type":"review"})
            )
        );
        assert!(
            route(json!({"prompt":"x","subagent_type":"Explore","agent_type":"general"})).is_err()
        );
        assert!(route(json!({"prompt":"x","subagent_type":""})).is_err());
        assert_eq!(
            route(json!({"prompt":"x","subagent_type":"team-critic"}))
                .unwrap()
                .1["agent_type"],
            "team-critic"
        );
    }

    #[test]
    fn agent_schema_preserves_named_personas_and_explore_only_default() {
        let mut tools = vec![definition(&AgentTool)];
        let field = &mut tools[0].input_schema["properties"]["agent_type"];
        field["enum"].as_array_mut().unwrap().push(json!("Team-QA"));
        field["description"] = json!("Allowed persona: Team-QA");
        merge_agent_definition(ModelToolNames::for_builtins(&tools), &mut tools);
        let roles = &tools[0].input_schema["properties"]["subagent_type"];
        assert_eq!(roles["description"], "Allowed persona: Team-QA");
        assert_eq!(
            roles["enum"],
            json!(["general-purpose", "plan", "review", "verifier", "Team-QA"])
        );

        let mut tools = vec![definition(&ExploreAgentTool)];
        let names = ModelToolNames::for_builtins(&tools);
        merge_agent_definition(names, &mut tools);
        let roles = &tools[0].input_schema["properties"]["subagent_type"];
        assert_eq!(roles["default"], "explore");
        assert_eq!(roles["enum"], json!(["explore"]));
        assert!(
            finish_input(
                names,
                "explore_agent".into(),
                json!({"prompt":"x","subagent_type":"General-purpose"})
            )
            .is_err()
        );
    }

    #[test]
    fn merging_cannot_grant_a_filtered_role_or_modify_an_extension() {
        for (id, disabled) in [
            ("spawn_agent", "explore"),
            ("spawn_agent", "Explore"),
            ("explore_agent", "general-purpose"),
            ("explore_agent", "general"),
        ] {
            let names = ModelToolNames::for_registry([(id, true)]);
            assert_eq!(names.internal_name("Agent"), id);
            assert!(
                finish_input(
                    names,
                    id.into(),
                    json!({"prompt":"check","subagent_type":disabled})
                )
                .is_err()
            );
        }
        let names = ModelToolNames::for_registry([("explore_agent", false), ("spawn_agent", true)]);
        let mut tools = vec![definition(&ExploreAgentTool), definition(&AgentTool)];
        let first = serde_json::to_value(&tools[0]).unwrap();
        merge_agent_definition(names, &mut tools);
        names.project_definitions(&mut tools);
        assert_eq!(serde_json::to_value(&tools[0]).unwrap(), first);
        assert_eq!(tools[1].name, "Agent");
        assert!(!tools[1].input_schema.to_string().contains("explore"));
    }
}
