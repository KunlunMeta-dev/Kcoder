//! Immutable per-member expert configuration within the group tool ceiling.
use crate::{QueryEngine, agent_definition_context::expert_tool_ceiling};
use anyhow::{Result, ensure};
use kcoder_types::{
    agent_definition::{AgentDefinition, AgentDefinitionScope, AgentModelSelection},
    group_chat::{GroupModelSelection, PinnedExpertRef},
};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, sync::Arc};

const WORKSPACE_TOOLS: [&str; 3] = ["read", "glob", "grep"];
const MAX_EXPERT_INSTRUCTIONS_BYTES: usize = 64 * 1024;

pub struct GroupExpertContext {
    pub(super) pin: PinnedExpertRef,
    pub(super) instructions: String,
    tools: HashSet<String>,
}

impl GroupExpertContext {
    /// Build data for one member after the Native host verifies the selection.
    /// This context does not authorize provider requests or any tool action.
    pub fn new(
        definition: &AgentDefinition,
        pin: PinnedExpertRef,
        model: &GroupModelSelection,
    ) -> Result<Self> {
        definition.validate()?;
        pin.validate_shape().map_err(anyhow::Error::msg)?;
        ensure!(
            definition.scope == AgentDefinitionScope::Personal
                && definition.id == pin.definition.id
                && definition.resources.is_empty()
                && definition.capabilities.is_empty()
                && definition.workflow_ref.is_none()
                && matches!(
                    &definition.model_selection,
                    AgentModelSelection::Explicit { provider, model: selected }
                        if provider == &model.provider && selected == &model.model
                )
                && format!("{:x}", Sha256::digest(serde_json::to_vec(definition)?))
                    == pin.effective_definition_sha256,
            "group expert configuration does not match the pinned member"
        );
        let instructions = definition.runtime_instructions();
        ensure!(
            instructions.len() <= MAX_EXPERT_INSTRUCTIONS_BYTES,
            "group expert instructions exceed the request limit"
        );
        let tools = expert_tool_ceiling(
            definition,
            WORKSPACE_TOOLS.into_iter().map(str::to_owned).collect(),
        )?;
        Ok(Self {
            pin,
            instructions,
            tools,
        })
    }

    pub fn filters_definition_tools(&self, definition: &AgentDefinition) -> bool {
        definition
            .allowed_tools
            .as_ref()
            .is_some_and(|tools| tools.iter().any(|name| !self.allows(name)))
    }

    pub(super) fn allows(&self, name: &str) -> bool {
        self.tools.contains(name)
    }
}

impl QueryEngine {
    pub fn with_group_expert_context(mut self, context: GroupExpertContext) -> Result<Self> {
        ensure!(self.state.session_mode() == kcoder_state::SessionMode::GroupChat);
        self.group_expert_context = Some(Arc::new(context));
        Ok(self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kcoder_types::{
        agent_definition::AgentDefinitionRef,
        integrations::core::{IntegrationNullable, IntegrationOwner},
    };
    use serde_json::json;

    #[test]
    fn expert_configuration_narrows_workspace_tools_and_rejects_changed_instructions() -> Result<()>
    {
        let mut definition: AgentDefinition = serde_json::from_value(json!({
            "schemaVersion":1,"id":"personal.reviewer","scope":"personal","title":"Reviewer",
            "description":"Reviewer","language":"en","inputSchema":{"type":"object"},
            "instructions":"Pinned base instructions","allowedTools":["read","grep","bash"],
            "modelSelection":{"kind":"explicit","provider":"fixture","model":"group-model"},
            "outputKinds":["document"],"acceptanceCriteria":["Review"],"externalSend":"deny",
            "skills":[
                {"slug":"enabled","title":"Enabled","description":"","content":"Pinned private skill",
                    "enabled":true,"allowedTools":["Read","Bash"]},
                {"slug":"disabled","title":"Disabled","description":"","content":"Disabled private skill",
                    "enabled":false,"allowedTools":[]}
            ]
        }))?;
        let pin = PinnedExpertRef {
            definition: AgentDefinitionRef {
                id: definition.id.clone(),
                version: "1.0".into(),
                definition_sha256: "a".repeat(64),
            },
            owner: IntegrationOwner {
                account_id: "local".into(),
                target_id: "local".into(),
                workspace_id: IntegrationNullable::Null,
                organization_id: None,
            },
            effective_definition_sha256: format!(
                "{:x}",
                Sha256::digest(serde_json::to_vec(&definition)?)
            ),
            personalization_revision: Some(1),
        };
        let model = GroupModelSelection {
            provider: "fixture".into(),
            model: "group-model".into(),
        };
        let expert = GroupExpertContext::new(&definition, pin.clone(), &model)?;
        assert_eq!(expert.tools, HashSet::from(["read".into()]));
        assert!(expert.filters_definition_tools(&definition));
        assert!(expert.instructions.contains("Pinned private skill"));
        assert!(!expert.instructions.contains("Disabled private skill"));
        definition.instructions.push_str(" changed");
        assert!(GroupExpertContext::new(&definition, pin, &model).is_err());
        Ok(())
    }
}
