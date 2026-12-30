//! A request-local spelling table. Stored events, permissions and registrations keep their IDs.
use crate::{ContentBlock, Message, SharedMessages, ToolDefinition};
use serde_json::Value;

/// Project only built-in role IDs. Orchestrate persona names are case-sensitive.
pub fn project_agent_role(value: &mut Value) {
    let Some(role) = value.as_str() else {
        return;
    };
    let spelling = match role {
        "general" | "General" | "General-purpose" | "general_purpose" => "general-purpose",
        "Plan" => "plan",
        "Review" => "review",
        "Verifier" => "verifier",
        "Explore" => "explore",
        _ => return,
    };
    *value = spelling.into();
}

const NAMES: &[(&str, &str)] = &[
    ("read", "Read"),
    ("write", "Write"),
    ("edit", "Edit"),
    ("bash", "Bash"),
    ("grep", "Grep"),
    ("glob", "Glob"),
    ("skill", "Skill"),
    ("tool_search", "ToolSearch"),
    ("cron_create", "CronCreate"),
    ("cron_delete", "CronDelete"),
    ("cron_list", "CronList"),
    ("apply_patch", "ApplyPatch"),
    ("close_agent", "CloseAgent"),
    ("create_goal", "CreateGoal"),
    ("evolution_note", "EvolutionNote"),
    ("evolution_propose_skill", "EvolutionProposeSkill"),
    ("evolution_review_finding", "EvolutionReviewFinding"),
    ("evolution_write_proposal", "EvolutionWriteProposal"),
    ("get_goal", "GetGoal"),
    ("local_knowledge_search", "LocalKnowledgeSearch"),
    ("memory_get", "MemoryGet"),
    ("memory_search", "MemorySearch"),
    ("remember", "Remember"),
    ("review", "Review"),
    ("show_widget", "ShowWidget"),
    ("skill_curator", "SkillCurator"),
    ("skill_guard", "SkillGuard"),
    ("skill_hub", "SkillHub"),
    ("skill_manage", "SkillManage"),
    ("tool_execute", "ToolExecute"),
    ("update_goal", "UpdateGoal"),
    ("wait", "Wait"),
    ("spawn_agent", "Agent"),
    ("explore_agent", "Agent"),
];

/// For fixed, built-in-only prompt fragments. Use the scoped table for dispatch.
pub fn model_name(internal: &str) -> &str {
    NAMES
        .iter()
        .find(|(n, _)| *n == internal)
        .map_or(internal, |pair| pair.1)
}

#[derive(Clone, Copy, Debug, Default)]
pub struct ModelToolNames {
    active: u64,
}

impl ModelToolNames {
    /// Exact registrations have priority over aliases. External names are never normalized.
    pub fn for_registry<'a>(names: impl IntoIterator<Item = (&'a str, bool)>) -> Self {
        const { assert!(NAMES.len() <= u64::BITS as usize) }
        let (mut builtin, mut occupied) = (0, 0);
        for (name, is_builtin) in names {
            for (i, &(id, wire)) in NAMES.iter().enumerate() {
                if is_builtin && name == id {
                    builtin |= 1u64 << i;
                }
                if name == wire {
                    occupied |= 1u64 << i;
                }
            }
        }
        Self {
            active: builtin & !occupied,
        }
    }

    pub fn for_builtins(definitions: &[ToolDefinition]) -> Self {
        Self::for_registry(definitions.iter().map(|t| (t.name.as_str(), true)))
    }

    fn entries(&self) -> impl Iterator<Item = (&'static str, &'static str)> {
        NAMES
            .iter()
            .copied()
            .enumerate()
            .filter_map(|(i, pair)| (self.active & (1u64 << i) != 0).then_some(pair))
    }

    pub fn model_name<'a>(&self, name: &'a str) -> &'a str {
        self.entries()
            .find(|(n, _)| *n == name)
            .map_or(name, |pair| pair.1)
    }

    /// Agent is provisionally classified until its full streamed input is available.
    pub fn internal_name<'a>(&self, name: &'a str) -> &'a str {
        self.entries()
            .find(|(_, n)| *n == name)
            .map_or(name, |pair| pair.0)
    }

    pub fn project_definitions(&self, tools: &mut [ToolDefinition]) {
        for tool in tools {
            let name = self.model_name(&tool.name);
            if name != tool.name {
                tool.name = name.to_owned();
            }
        }
    }

    /// Detach only assistant messages with matching calls. Never rewrite ordinary text,
    /// a user's JSON, extension arguments, tool results, call IDs or reasoning blocks.
    pub fn project_history(&self, messages: &mut SharedMessages) {
        if self.active == 0 {
            return;
        }
        for i in 0..messages.len() {
            let Some(Message::Assistant { content, .. }) = messages.get(i) else {
                continue;
            };
            if !content.iter().any(|block| {
                matches!(block,
                ContentBlock::ToolUse { name, .. } if self.model_name(name) != name)
            }) {
                continue;
            }
            let Some(Message::Assistant { content, .. }) = messages.get_mut(i) else {
                continue;
            };
            for block in content {
                if let ContentBlock::ToolUse { name, input, .. } = block {
                    let wire = self.model_name(name);
                    if wire == name {
                        continue;
                    }
                    if wire == "Agent"
                        && let Some(args) = input.as_object_mut()
                    {
                        if !args.contains_key("prompt")
                            && let Some(value) = args.remove("message")
                        {
                            args.insert("prompt".into(), value);
                        }
                        if name == "explore_agent" {
                            args.insert("subagent_type".into(), "explore".into());
                        } else {
                            if !args.contains_key("subagent_type")
                                && let Some(value) = args.remove("agent_type")
                            {
                                args.insert("subagent_type".into(), value);
                            }
                            if let Some(role) = args.get_mut("subagent_type") {
                                project_agent_role(role);
                            }
                        }
                    }
                    *name = wire.to_owned();
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn exact_names_and_extensions_are_not_reinterpreted() {
        let names = ModelToolNames::for_registry([
            ("Read", false),
            ("read", true),
            ("write", false),
            ("glob", true),
            ("spawn_agent", true),
            ("Agent", false),
            ("explore_agent", true),
        ]);
        for name in [
            "Read",
            "read",
            "write",
            "Write",
            "Agent",
            "spawn_agent",
            "explore_agent",
            "GLOB",
        ] {
            assert_eq!(names.model_name(name), name);
            assert_eq!(names.internal_name(name), name);
        }
        assert_eq!(names.internal_name("Glob"), "glob");
        assert_eq!(names.model_name("glob"), "Glob");
    }

    #[test]
    fn replay_uses_agent_type_spellings_without_rewriting_personas_or_stored_inputs() {
        let names = ModelToolNames::for_registry([("spawn_agent", true)]);
        for (role, expected) in [
            ("general", "general-purpose"),
            ("General-purpose", "general-purpose"),
            ("Plan", "plan"),
            ("Review", "review"),
            ("Verifier", "verifier"),
            ("Build-Linux", "Build-Linux"),
        ] {
            let stored: SharedMessages = vec![Message::Assistant {
                content: vec![ContentBlock::ToolUse {
                    id: "one".into(),
                    name: "spawn_agent".into(),
                    input: json!({"message":"review", "agent_type":role}),
                }],
                usage: None,
            }]
            .into();
            let mut wire = stored.clone();
            names.project_history(&mut wire);
            assert_eq!(
                serde_json::to_value(&wire).unwrap()[0]["content"][0]["input"],
                json!({"prompt":"review","subagent_type":expected})
            );
            assert_eq!(
                serde_json::to_value(&stored).unwrap()[0]["content"][0]["input"]["agent_type"],
                role
            );
        }
    }

    #[test]
    fn replay_projects_only_bound_assistant_calls_and_keeps_the_original() {
        let names = ModelToolNames::for_registry([("read", true), ("explore_agent", true)]);
        let stored: SharedMessages = vec![
            Message::user_text("read"),
            Message::Assistant {
                content: vec![
                    ContentBlock::ToolUse {
                        id: "read".into(),
                        name: "read".into(),
                        input: json!({"file_path":"read"}),
                    },
                    ContentBlock::ToolUse {
                        id: "2".into(),
                        name: "explore_agent".into(),
                        input: json!({"message":"read"}),
                    },
                ],
                usage: None,
            },
        ]
        .into();
        let mut wire = stored.clone();
        names.project_history(&mut wire);
        let first = serde_json::to_value(&wire).unwrap();
        names.project_history(&mut wire);
        assert_eq!(first, serde_json::to_value(&wire).unwrap());
        assert_eq!(first[0]["content"][0]["text"], "read");
        assert_eq!(first[1]["content"][0]["name"], "Read");
        assert_eq!(first[1]["content"][0]["input"]["file_path"], "read");
        assert_eq!(first[1]["content"][0]["id"], "read");
        assert_eq!(
            first[1]["content"][1]["input"],
            json!({"prompt":"read","subagent_type":"explore"})
        );
        assert_eq!(
            serde_json::to_value(&stored).unwrap()[1]["content"][1]["name"],
            "explore_agent"
        );
    }
}
