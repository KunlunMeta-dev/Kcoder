//! One expert tool-selection policy for task execution and Native admission.
use anyhow::Result;
use kcoder_types::agent_definition::*;

use std::collections::{BTreeMap, BTreeSet};

/// In-memory explanation of the same restrictions used by execution.
pub struct AgentToolPolicy {
    pub allowed_tools: Vec<String>,
    pub excluded_by_expert: BTreeSet<String>,
    pub excluded_by_skills: BTreeMap<String, Vec<String>>,
}

/// A task expert has one user selection. Without one it inherits the default list of its
/// task mode: Luna for KCoder, the KWorker default list (built on Luna) for KWorker.
pub fn task_expert_tool_selection(
    definition: &AgentDefinition,
    mode: kcoder_types::StudioWorkMode,
    luna: &[String],
) -> Vec<String> {
    let mut names = match (&definition.allowed_tools, mode) {
        (Some(selected), _) => selected.clone(),
        (None, kcoder_types::StudioWorkMode::Kworker) => {
            kcoder_config::kworker_default_tool_names(luna)
        }
        (None, kcoder_types::StudioWorkMode::Kcoder) => luna.to_vec(),
    };
    kcoder_config::normalize_builtin_tool_selection(&mut names);
    names
}

/// Intersect expert and enabled-skill restrictions with an already permitted baseline.
/// The caller owns the baseline's authority; this pure resolver never registers tools.
pub fn resolve_agent_tool_names(
    definition: &AgentDefinition,
    baseline: &[String],
) -> Result<Vec<String>> {
    Ok(resolve(definition, baseline, false)?.allowed_tools)
}

pub fn resolve_agent_tool_policy(
    definition: &AgentDefinition,
    baseline: &[String],
) -> Result<AgentToolPolicy> {
    resolve(definition, baseline, true)
}

fn resolve(
    definition: &AgentDefinition,
    baseline: &[String],
    explain: bool,
) -> Result<AgentToolPolicy> {
    definition.validate()?;
    let mut baseline = baseline.to_vec();
    kcoder_config::normalize_builtin_tool_selection(&mut baseline);
    let available = baseline.iter().cloned().collect::<BTreeSet<_>>();
    let mut ceiling = match &definition.allowed_tools {
        Some(names) => {
            let mut names = names.clone();
            kcoder_config::normalize_builtin_tool_selection(&mut names);
            names
                .into_iter()
                .filter(|name| available.contains(name))
                .collect()
        }
        None => available.clone(),
    };
    let excluded_by_expert = if explain {
        available.difference(&ceiling).cloned().collect()
    } else {
        BTreeSet::new()
    };
    let mut excluded_by_skills = BTreeMap::<String, Vec<String>>::new();
    for skill in definition.skills.iter().filter(|skill| skill.enabled) {
        let selected = skill
            .allowed_tools
            .clone()
            .or(kcoder_skills::skill_tool_selection(&skill.content)?);
        if let Some(allowed) = selected {
            let mut selected = allowed
                .iter()
                .map(|name| {
                    match name.as_str() {
                        "Read" => "read",
                        "Grep" => "grep",
                        "Glob" => "glob",
                        "Bash" => "bash",
                        "Edit" => "edit",
                        "Write" => "write",
                        kcoder_config::LEGACY_KNOWLEDGE_SERVER_TOOL_NAME => {
                            kcoder_config::LOCAL_KNOWLEDGE_SEARCH_TOOL_NAME
                        }
                        other => other,
                    }
                    .to_owned()
                })
                .collect::<BTreeSet<_>>();
            if !allowed.is_empty() {
                // A nonempty skill restriction retains only loaders already permitted above.
                for control in ["skill", "DiscoverSkills"] {
                    if ceiling.contains(control) {
                        selected.insert(control.into());
                    }
                }
            }
            if explain {
                for name in ceiling.difference(&selected) {
                    excluded_by_skills
                        .entry(name.clone())
                        .or_default()
                        .push(skill.slug.clone());
                }
            }
            ceiling.retain(|name| selected.contains(name));
        }
    }
    // Keep the caller's existing order so admission fingerprints do not drift.
    let mut seen = BTreeSet::new();
    let allowed_tools = baseline
        .iter()
        .filter(|name| ceiling.contains(*name) && seen.insert((*name).clone()))
        .cloned()
        .collect();
    Ok(AgentToolPolicy {
        allowed_tools,
        excluded_by_expert,
        excluded_by_skills,
    })
}
