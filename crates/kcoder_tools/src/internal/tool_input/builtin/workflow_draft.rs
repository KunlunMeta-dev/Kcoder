use kcoder_tool_error::ToolError;
use kcoder_types::workflow::{WorkflowDefinition, WorkflowNode};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Help,
    CollaborationPresets,
    ApplyCollaboration,
    PreviewRunArchive,
    ArchiveRuns,
    ReadArchivedRun,
    Capacity,
    MigrateStorage,
    RollbackStorage,
    Verification,
    VersionReferences,
    ArchiveVersion,
    ReadHistory,
    List,
    Update,
    Clone,
    Versions,
    Export,
    Import,
    Create,
    UpsertNode,
    PatchNodes,
    RemoveNode,
    Read,
    Save,
}
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ResponseDetail {
    Full,
    Changes,
}
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Input {
    /// Select the action at the tool-call top level. Use help to read a node schema.
    pub action: Action,
    /// Exact run IDs selected for preview_run_archive/archive_runs; never choose history automatically.
    pub run_ids: Option<Vec<String>>,
    /// Content token returned by preview_run_archive for the exact selected IDs.
    pub preview_token: Option<String>,
    /// Required true only after explicit user confirmation of the selected history archive.
    pub confirm: Option<bool>,
    /// ID for read_archived_run.
    pub run_id: Option<String>,
    /// Optional on-demand help selector; does not execute this node.
    pub node_kind: Option<kcoder_types::workflow::WorkflowNodeKind>,
    /// For tool help, inspect only the actual currently registered safe target contract.
    pub tool_name: Option<String>,
    /// For mutations, changes returns metadata and only affected nodes; full (default) returns the entire definition. Read/export always return the complete definition.
    pub response_detail: Option<ResponseDetail>,
    pub id: Option<String>,
    pub title: Option<String>,
    /// Omit on update to retain the description. Send an empty string to clear it.
    pub description: Option<String>,
    #[schemars(range(min = 1))]
    pub expected_revision: Option<u64>,
    pub collaboration_plan: Option<kcoder_types::workflow::WorkflowCollaborationPlan>,
    pub collaboration_plan_json: Option<String>,
    pub node: Option<WorkflowNode>,
    /// Lossless JSON text alternative to node, for providers that rewrite nested argument types.
    pub node_json: Option<String>,
    /// Lossless JSON text alternative to nodes; must encode an array of partial node objects.
    pub nodes_json: Option<String>,
    /// Lossless JSON text alternative to input_schema; numbers/booleans/arrays remain native JSON types.
    pub input_schema_json: Option<String>,
    /// Lossless JSON text alternative to definition for import.
    pub definition_json: Option<String>,
    /// Partial node fields for patch_nodes. Omit nodes/nodes_json for a deletion-only patch. Omitted fields and config keys are preserved.
    #[schemars(with = "Option<Vec<WorkflowNode>>")]
    pub nodes: Option<Vec<Value>>,
    /// IDs to delete in the same patch; nodes is optional for deletion-only edits. Rewire remaining dependents explicitly. Clearing all nodes leaves an unpublished empty draft.
    #[serde(default)]
    pub remove_node_ids: Vec<String>,
    pub definition: Option<WorkflowDefinition>,
    pub node_id: Option<String>,
    pub offset: Option<usize>,
    #[schemars(range(min = 1, max = 32))]
    pub limit: Option<usize>,
    /// Workflow input JSON Schema object or boolean. Omit on update to retain it. Send null to clear it.
    pub input_schema: Option<Value>,
    #[schemars(range(min = 1))]
    pub version: Option<u64>,
}
impl Input {
    pub fn decode_json_fields(&mut self) -> Result<(), ToolError> {
        fn decode<T: serde::de::DeserializeOwned>(
            value: &mut Option<T>,
            text: Option<String>,
            field: &str,
        ) -> Result<(), ToolError> {
            if let Some(text) = text {
                if value.is_some() {
                    return Err(ToolError::InvalidInput(format!(
                        "{field} and {field}_json are mutually exclusive; send only {field}_json (valid JSON text) or only {field} (help contract.encoding)"
                    )));
                }
                if text.len() > 128 * 1024 {
                    return Err(ToolError::InvalidInput(format!(
                        "{field}_json exceeds 128 KiB"
                    )));
                }
                *value =
                    Some(serde_json::from_str(&text).map_err(|error| {
                        ToolError::InvalidInput(format!("{field}_json: {error}"))
                    })?);
            }
            Ok(())
        }
        // Structured model arguments can carry provider array wrappers. The
        // JSON text alternatives are decoded afterward so they stay lossless.
        self.restore_structured_schema_arrays();
        decode(
            &mut self.collaboration_plan,
            self.collaboration_plan_json.take(),
            "collaboration_plan",
        )?;
        decode(&mut self.node, self.node_json.take(), "node")?;
        decode(&mut self.nodes, self.nodes_json.take(), "nodes")?;
        decode(
            &mut self.definition,
            self.definition_json.take(),
            "definition",
        )?;
        decode(
            &mut self.input_schema,
            self.input_schema_json.take(),
            "input_schema",
        )?;
        if self.input_schema.as_ref().is_some_and(Value::is_null) {
            self.input_schema = None;
        }
        Ok(())
    }

    fn restore_structured_schema_arrays(&mut self) {
        if let Some(schema) = &mut self.input_schema {
            restore_schema_arrays(schema);
        }
        if let Some(schema) = self
            .definition
            .as_mut()
            .and_then(|d| d.input_schema.as_mut())
        {
            restore_schema_arrays(schema);
        }
        let imported = self.definition.iter_mut().flat_map(|d| &mut d.nodes);
        for node in self.node.iter_mut().chain(imported) {
            if let Some(schema) = &mut node.config.output_schema {
                restore_schema_arrays(schema);
            }
        }
        for node in self.nodes.iter_mut().flatten() {
            if let Some(schema) = node.pointer_mut("/config/outputSchema") {
                restore_schema_arrays(schema);
            }
        }
    }
}

fn restore_schema_arrays(value: &mut Value) {
    let Some(schema) = value.as_object_mut() else {
        return;
    };
    // Visit only schema positions. Defaults, constants and enum members can
    // legitimately contain objects with an "item" property.
    for (keyword, value) in schema {
        match keyword.as_str() {
            "required" | "enum" | "type" | "examples" => unwrap_item_array(value),
            "allOf" | "anyOf" | "oneOf" | "prefixItems" => {
                unwrap_item_array(value);
                for child in value.as_array_mut().into_iter().flatten() {
                    restore_schema_arrays(child);
                }
            }
            "items" if value.is_array() => {
                for child in value.as_array_mut().into_iter().flatten() {
                    restore_schema_arrays(child);
                }
            }
            "properties" | "patternProperties" | "$defs" | "definitions" | "dependentSchemas"
            | "dependencies" => {
                for child in value
                    .as_object_mut()
                    .into_iter()
                    .flat_map(|map| map.values_mut())
                {
                    restore_schema_arrays(child);
                }
            }
            "dependentRequired" => {
                for required in value
                    .as_object_mut()
                    .into_iter()
                    .flat_map(|map| map.values_mut())
                {
                    unwrap_item_array(required);
                }
            }
            "items"
            | "additionalItems"
            | "additionalProperties"
            | "unevaluatedItems"
            | "unevaluatedProperties"
            | "propertyNames"
            | "contains"
            | "not"
            | "if"
            | "then"
            | "else"
            | "contentSchema" => restore_schema_arrays(value),
            _ => {}
        }
    }
}

fn unwrap_item_array(value: &mut Value) {
    if let Some(items) = value
        .as_object_mut()
        .filter(|object| object.len() == 1)
        .and_then(|object| object.get_mut("item"))
        .filter(|items| items.is_array())
    {
        *value = items.take();
    }
}

builtin_input!(Input);

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn structured_schema_arrays_recover_without_rewriting_literals() {
        let contract = json!({
            "type": "object",
            "required": {"item": ["len", "digits", "upper"]},
            "properties": {
                "len": {"type": "integer", "enum": {"item": [1, 2]}},
                "digits": {"const": {"item": [1, 2]}},
                "upper": {"type": "boolean", "default": false},
                "required": {"type": "object", "additionalProperties": false}
            },
            "allOf": {"item": [{"required": {"item": ["len"]}}]}
        });
        let node = json!({"id":"check","dependsOn":["source"],"config":{"outputSchema":contract}});
        let mut structured = Input::parse(&json!({"action":"upsert_node","node":node})).unwrap();
        structured.decode_json_fields().unwrap();
        let structured = structured.node.unwrap();
        let schema = structured.config.output_schema.unwrap();
        assert_eq!(structured.depends_on, ["source"]);
        assert_eq!(schema["required"], json!(["len", "digits", "upper"]));
        assert_eq!(schema["properties"]["len"]["enum"], json!([1, 2]));
        assert_eq!(
            schema["properties"]["digits"]["const"],
            json!({"item": [1, 2]})
        );
        assert_eq!(
            schema["properties"]["required"],
            contract["properties"]["required"]
        );
        assert_eq!(schema["allOf"], json!([{"required": ["len"]}]));

        let mut text =
            Input::parse(&json!({"action":"upsert_node","node_json":node.to_string()})).unwrap();
        text.decode_json_fields().unwrap();
        assert_eq!(text.node.unwrap().config.output_schema.unwrap(), contract);
    }
}
