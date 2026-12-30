//! Incremental, non-executing workflow-library authoring.
use crate::{ToolContext, ToolError};
#[path = "workflow/authoring_help.rs"]
mod authoring_help;
use std::path::PathBuf;

/// Validate roles with the same parser used by the actual agent executor.
pub fn validate_workflow_agent_types(
    definition: &kcoder_types::workflow::WorkflowDefinition,
) -> Result<(), ToolError> {
    for node in &definition.nodes {
        if node.kind == kcoder_types::workflow::WorkflowNodeKind::Loop
            && node
                .config
                .r#loop
                .as_ref()
                .is_some_and(|value| value.body.is_some())
        {
            continue;
        }
        if !matches!(
            node.kind,
            kcoder_types::workflow::WorkflowNodeKind::Agent
                | kcoder_types::workflow::WorkflowNodeKind::Loop
        ) {
            continue;
        }
        if crate::AgentKind::from_alias(&node.agent_type).is_none() {
            return Err(ToolError::InvalidInput(format!(
                "workflow_invalid: node {} has unsupported agentType {}",
                node.id, node.agent_type
            )));
        }
    }
    Ok(())
}

/// Static inspection is restricted to the host's currently available direct-call contracts.
/// Bound values remain runtime checks; unknown tools are reported, never guessed or executed.
pub fn validate_workflow_tool_contracts(
    definition: &kcoder_types::workflow::WorkflowDefinition,
    mut contract: impl FnMut(&str) -> Option<kcoder_types::ToolDefinition>,
) -> Result<kcoder_workflow::store::ToolContractVerification, ToolError> {
    let mut checks = kcoder_workflow::store::ToolContractVerification::default();
    for node in &definition.nodes {
        let Some(tool) = &node.config.tool else {
            continue;
        };
        let Some(contract) = contract(&tool.name) else {
            checks.unknown_nodes.push(node.id.clone());
            continue;
        };
        if tool.bindings.is_empty() {
            kcoder_workflow::graph::validate_data(&contract.input_schema, &tool.arguments)
                .map_err(|e| {
                    ToolError::InvalidInput(format!(
                        "node {}/config/tool/arguments: {e:#}",
                        node.id
                    ))
                })?;
        } else {
            checks.runtime_bound_nodes.push(node.id.clone());
            let properties = contract
                .input_schema
                .get("properties")
                .and_then(Value::as_object);
            if contract.input_schema.get("additionalProperties") == Some(&Value::Bool(false)) {
                for name in tool.bindings.keys() {
                    let declared = properties
                        .is_some_and(|properties| properties.contains_key(name))
                        || contract
                            .input_schema
                            .get("patternProperties")
                            .and_then(Value::as_object)
                            .is_some_and(|patterns| {
                                patterns.keys().any(|pattern| {
                                    regex::Regex::new(pattern)
                                        .is_ok_and(|pattern| pattern.is_match(name))
                                })
                            });
                    if !declared {
                        return Err(ToolError::InvalidInput(format!(
                            "node {}/config/tool/bindings/{}: field is not declared by the target tool contract",
                            node.id, name
                        )));
                    }
                }
            }
            // Validate concrete literals where their schema is independent; references and
            // dependent/composite requirements are deliberately deferred to actual binding.
            for (name, value) in tool.arguments.as_object().into_iter().flatten() {
                if tool.bindings.contains_key(name) {
                    continue;
                }
                if let Some(schema) = properties.and_then(|properties| properties.get(name)) {
                    let encoded = serde_json::to_string(schema)
                        .map_err(|e| ToolError::Execution(e.to_string()))?;
                    if !encoded.contains("\"$ref\"") && !encoded.contains("\"$dynamicRef\"") {
                        kcoder_workflow::graph::validate_data(schema, value).map_err(|e| {
                            ToolError::InvalidInput(format!(
                                "node {}/config/tool/arguments/{}: {e:#}",
                                node.id, name
                            ))
                        })?;
                    }
                } else if contract.input_schema.get("additionalProperties")
                    == Some(&Value::Bool(false))
                    && !contract
                        .input_schema
                        .get("patternProperties")
                        .is_some_and(Value::is_object)
                {
                    return Err(ToolError::InvalidInput(format!(
                        "node {}/config/tool/arguments/{}: field is not declared by the target tool contract",
                        node.id, name
                    )));
                }
            }
        }
        checks.known_nodes.push(node.id.clone());
    }
    Ok(checks)
}

pub(crate) fn library_root(ctx: &ToolContext) -> Result<PathBuf, ToolError> {
    ctx.settings_persistence_path
        .as_deref()
        .and_then(std::path::Path::parent)
        .map(|root| root.join("workflow-library"))
        .ok_or_else(|| {
            ToolError::Execution(
                "Workflow library is unavailable: this session has no authorized profile storage"
                    .into(),
            )
        })
}

use crate::{Tool, ToolOutput};
use async_trait::async_trait;
use kcoder_tool_input::builtin::workflow_draft::{Action, Input, ResponseDetail};
use kcoder_types::workflow::WorkflowDefinition;
use kcoder_workflow::store::WorkflowStore;
use serde_json::{Value, json};
/// Point an archive precondition failure at the exact recovery step.
fn archive_runs_error(message: &str) -> String {
    if message.starts_with("workflow_confirmation_required") {
        format!(
            "{message}. Present the preview_run_archive result to the user and, only after their explicit confirmation, retry archive_runs with the same run_ids, its preview_token and confirm=true (help contract.runHistory)"
        )
    } else if message.contains("archive preview is stale") {
        format!("{message} and obtain explicit confirmation again (help contract.runHistory)")
    } else {
        message.to_owned()
    }
}

/// Graph validation failures name node-level help; other store errors already
/// carry their own recovery (for example reload after `workflow_conflict`).
fn graph_error(message: String) -> String {
    if message.starts_with("workflow_invalid") {
        format!(
            "{message}. Nothing was changed; inspect action=help with that node's node_kind for its schema and example"
        )
    } else {
        message
    }
}

fn validate_authoring_input_schema(schema: Option<&Value>) -> Result<(), ToolError> {
    if schema == Some(&Value::Bool(false)) {
        return Err(ToolError::InvalidInput(
            "workflow_input_schema_rejects_all: a top-level false rejects every value. For a workflow with no inputs, use {\"type\":\"object\",\"properties\":{},\"additionalProperties\":false}, or clear the input schema. Update the draft before publishing."
                .into(),
        ));
    }
    Ok(())
}

/// Model-facing field descriptions. The long node semantics behind these
/// summaries stay in the shared type docs, which `action=help` returns in
/// `nodeSchema` together with the authoring contract.
const MODEL_FIELD_DESCRIPTIONS: &[(&str, &str)] = &[
    (
        "/properties/title",
        "Required on create, optional on update.",
    ),
    (
        "/properties/id",
        "Draft or definition ID. Respect the bound draft.",
    ),
    (
        "/properties/version",
        "Omit for editable draft. Positive savedVersion for read. Archives need read_history.",
    ),
    (
        "/properties/expected_revision",
        "Copy current draft revision for edits and save.",
    ),
    (
        "/properties/input_schema",
        "Create/update JSON Schema. Omit to preserve, null to clear. Top-level false rejects all inputs.",
    ),
    (
        "/properties/node_kind",
        "Help for one node kind and example.",
    ),
    (
        "/properties/tool_name",
        "Registered tool for node_kind=tool help.",
    ),
    (
        "/properties/response_detail",
        "full by default. changes returns metadata and affected nodes.",
    ),
    (
        "/properties/node_json",
        "One serialized node. Keep inputBindings and outputSchema inside config. Preserve required arrays. Keep action, id and expected_revision outside.",
    ),
    (
        "/properties/nodes_json",
        "JSON text array of partial nodes.",
    ),
    (
        "/properties/input_schema_json",
        "Serialized input_schema for create/update.",
    ),
    (
        "/properties/definition_json",
        "Serialized definition for import.",
    ),
    (
        "/properties/nodes",
        "patch_nodes preserves omitted fields and config keys. Omit for deletion only.",
    ),
    (
        "/properties/remove_node_ids",
        "Delete via patch_nodes. Rewire dependents explicitly.",
    ),
    (
        "/definitions/WorkflowBranchGuard/properties/nodeId",
        "Condition/Switch ID in dependsOn.",
    ),
    (
        "/definitions/WorkflowCodeConfig/properties/source",
        "JS body using input, nodes and bindings. Return at top level.",
    ),
    (
        "/definitions/WorkflowEventConfig/properties/name",
        "Await authenticated event or timeout.",
    ),
    (
        "/definitions/WorkflowFailurePolicy/properties/continueOnError",
        "Ordinary errors become explicit workflowError data for a recovery branch; this is never verification, and check, cancellation and quota failures still stop.",
    ),
    (
        "/definitions/WorkflowHumanConfig/properties/prompt",
        "Wait for response or timeout. Never fabricate approval.",
    ),
    (
        "/definitions/WorkflowLoopConfig/properties/body",
        "Immutable child workflow per iteration. /iteration/output includes outputs[].",
    ),
    (
        "/definitions/WorkflowLoopConfig/properties/until",
        "After each step check /iteration/output (needs outputSchema), /iteration/index or /iteration/item.",
    ),
    (
        "/definitions/WorkflowNode/properties/runIf",
        "Guard via direct condition/switch dependency. Copying output cannot gate execution.",
    ),
    (
        "/definitions/WorkflowNodeConfig/properties/inputBindings",
        authoring_help::INPUT_BINDINGS_GUIDANCE,
    ),
    (
        "/definitions/WorkflowNodeConfig/properties/mergePolicy",
        "Output keyed by completed dependency IDs.",
    ),
    (
        "/definitions/WorkflowNodeConfig/properties/modelSelection",
        "Explicit Agent model intent.",
    ),
    (
        "/definitions/WorkflowNodeConfig/properties/outputSchema",
        "JSON Schema. On Loop validates each iteration. Loop emits {iterations, count, exitReason}.",
    ),
    (
        "/definitions/WorkflowNodeConfig/properties/resultCheck",
        "Pure JS over input, nodes, bindings, result. Only true passes.",
    ),
    (
        "/definitions/WorkflowNodeConfig/properties/template",
        "Only {{/absolute/json/pointer}} interpolates, e.g. {{/input/name}}.",
    ),
    (
        "/definitions/WorkflowNodeConfig/properties/validationRetries",
        "Beside outputSchema. Repair malformed JSON only (0–2).",
    ),
    (
        "/definitions/WorkflowPredicate/oneOf/3/properties/value",
        "Strict threshold in target units. Equality fails.",
    ),
    (
        "/definitions/WorkflowPredicate/oneOf/4/properties/value",
        "Strict threshold in target units. Equality fails.",
    ),
    (
        "/definitions/WorkflowSubworkflowConfig/properties/arguments",
        "Named inputs object. Bindings override keys.",
    ),
    (
        "/definitions/WorkflowToolConfig/properties/arguments",
        "Named literals object. Bind /input or dependency values.",
    ),
    (
        "/definitions/WorkflowTransformConfig/properties/sourcePointer",
        "Absolute /input/items or /nodes/parse/rows, for example.",
    ),
    (
        "/definitions/WorkflowTransformStep/oneOf/0/properties/fields",
        "Output names to per-item pointers like /value. Steps chain.",
    ),
    (
        "/definitions/WorkflowTransformStep/oneOf/1/properties/condition",
        "Item predicate (/input/value). nodes holds direct dependencies.",
    ),
    (
        "/definitions/WorkflowTransformStep/oneOf/2/properties/pointer",
        "Item pointer like /value. Missing sorts last.",
    ),
    (
        "/definitions/WorkflowTransformStep/oneOf/3/properties/pointer",
        "Item pointer like /id. Omit for whole items.",
    ),
];

#[derive(Debug, Default)]
pub struct WorkflowDraftTool;

#[async_trait]
impl Tool for WorkflowDraftTool {
    fn name(&self) -> String {
        "WorkflowDraft".into()
    }
    fn description(&self) -> String {
        "Design, create, edit, validate or save persistent workflow drafts. Before the first edit call action=help (editing, \
         encoding, dataModel, resultChecks, verification, reuse, runRecovery, storage, runHistory, \
         library). Read the existing draft before editing (action=read with id, omit version). Pass expected_revision. For published versions \
         include its explicit savedVersion as version. Reload after conflicts or unconfirmed writes. \
         upsert_node inserts or replaces a whole node. patch_nodes merges fields or deletes via remove_node_ids. Prefer \
         response_detail=changes. node_json preserves nested JSON arrays. Never combine native and _json \
         forms. save publishes an immutable version with static checks (Agent defaults to general, \
         maxTurns=60). Execution requires separate authorization. Storage/history operations need explicit \
         requests. archive_runs requires preview_run_archive, user confirmation, original run_ids, \
         preview_token and confirm=true. Repeat preview and confirmation if expired or changed."
            .into()
    }
    async fn description_for_model(
        &self,
        _input: Option<&Value>,
        ctx: &crate::ToolDescriptionContext,
    ) -> String {
        self.model_description(ctx.available_tools.contains("Workflow"))
    }
    fn input_schema_is_stable(&self) -> bool {
        true
    }
    fn input_schema(&self) -> Value {
        let mut schema = Input::schema();
        authoring_help::restrict_agent_roles(&mut schema);
        schema["properties"]["input_schema"] = json!({"type":["object","boolean","null"]});
        for (pointer, description) in MODEL_FIELD_DESCRIPTIONS {
            if let Some(field) = schema.pointer_mut(pointer).and_then(Value::as_object_mut) {
                field.insert("description".into(), Value::String((*description).into()));
            }
        }
        schema
    }
    fn is_concurrency_safe(&self, _: &Value) -> bool {
        false
    }
    async fn call(&self, input: Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        static WORKERS: std::sync::OnceLock<std::sync::Arc<tokio::sync::Semaphore>> =
            std::sync::OnceLock::new();
        let workers = WORKERS
            .get_or_init(|| std::sync::Arc::new(tokio::sync::Semaphore::new(4)))
            .clone();
        let permit = tokio::select! {
            biased;
            _ = ctx.cancelled() => return Err(ToolError::Aborted),
            result = workers.acquire_owned() => result.map_err(|_| ToolError::Execution("workflow service is unavailable".into()))?,
        };
        let context = ctx.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            WorkflowDraftTool.execute(input, &context)
        })
        .await
        .map_err(|_| ToolError::Execution("workflow operation failed".into()))?
    }
}

impl WorkflowDraftTool {
    /// Return a smaller model-only guide for this build's complete generic help output.
    /// The caller retains the original tool result and decides whether the projection is needed.
    pub fn compact_help_projection(full: &str) -> Option<&'static str> {
        authoring_help::compact_help_projection(full)
    }

    /// Keep direct and deferred definitions aligned with the current execution capability.
    pub fn model_description(&self, workflow_available: bool) -> String {
        let mut description = self.description();
        if workflow_available {
            description.push_str(" For an authorized Workflow run, map saved id to definition_id and savedVersion to version. Ask for missing inputs.");
        }
        description
    }

    fn execute(&self, input: Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        if ctx.is_aborted() {
            return Err(ToolError::Aborted);
        }
        if let Some(fields) = input.as_object() {
            for field in ["node", "nodes", "definition", "input_schema"] {
                if fields.contains_key(field) && fields.contains_key(&format!("{field}_json")) {
                    return Err(ToolError::InvalidInput(format!(
                        "{field} and {field}_json are mutually exclusive; send only {field}_json (valid JSON text) or only {field} (help contract.encoding)"
                    )));
                }
            }
        }
        let schema_supplied = input.get("input_schema").is_some()
            || input.get("input_schema_json").is_some_and(Value::is_string);
        let mut input = Input::parse(&input)?;
        if matches!(input.action, Action::Save) && schema_supplied {
            return Err(ToolError::InvalidInput(
                "save publishes the current draft. Set input_schema or input_schema_json with action=update first, then save with the returned revision as expected_revision (help contract.editing)".into(),
            ));
        }
        input.decode_json_fields()?;
        if matches!(input.action, Action::Create | Action::Update) {
            validate_authoring_input_schema(input.input_schema.as_ref())?;
        }
        if matches!(input.action, Action::Help) {
            let contract = input.tool_name.as_deref().and_then(|name| {
                ctx.agent_runner
                    .as_ref()
                    .and_then(|runner| runner.workflow_tool_contract(name))
            });
            let kind = input.node_kind.or(input
                .tool_name
                .as_ref()
                .map(|_| kcoder_types::workflow::WorkflowNodeKind::Tool));
            return Ok(match kind {
                None => ToolOutput::text(authoring_help::full_help_text()),
                Some(kind) => {
                    ToolOutput::text(authoring_help::payload(Some(kind), contract).to_string())
                }
            });
        }
        if matches!(
            input.action,
            Action::PreviewRunArchive | Action::ArchiveRuns | Action::ReadArchivedRun
        ) {
            let root = library_root(ctx)?
                .parent()
                .ok_or_else(|| ToolError::Execution("invalid profile root".into()))?
                .join("workflow-runs");
            let store = WorkflowStore::new(library_root(ctx)?);
            let value = match input.action {
                Action::PreviewRunArchive => serde_json::to_value(
                    crate::workflow_runs::archive_preview(
                        &root,
                        &store,
                        input.run_ids.as_deref().unwrap_or(&[]),
                    )
                    .map_err(|e| ToolError::Execution(e.to_string()))?,
                ),
                Action::ArchiveRuns => serde_json::to_value(
                    crate::workflow_runs::archive_runs(
                        &root,
                        &store,
                        input.run_ids.as_deref().unwrap_or(&[]),
                        input.preview_token.as_deref().unwrap_or(""),
                        input.confirm == Some(true),
                    )
                    .map_err(|e| ToolError::Execution(archive_runs_error(&e.to_string())))?,
                ),
                Action::ReadArchivedRun => serde_json::to_value(
                    crate::workflow_runs::read_archived(
                        &root,
                        input
                            .run_id
                            .as_deref()
                            .ok_or_else(|| ToolError::InvalidInput("run_id is required".into()))?,
                    )
                    .map_err(|e| ToolError::Execution(e.to_string()))?,
                ),
                _ => unreachable!(),
            }
            .map_err(|e| ToolError::Execution(e.to_string()))?;
            return Ok(ToolOutput::text(value.to_string()));
        }
        if let Some(bound) = ctx.state.workflow_definition_id() {
            if matches!(
                input.action,
                Action::Create | Action::Clone | Action::Import
            ) {
                return Err(ToolError::InvalidInput(format!(
                    "This conversation is bound to draft {bound}; read and update it instead of creating another"
                )));
            }
            // A missing ID refers to the current design; it must never be
            // mistaken for an attempt to access another conversation's draft.
            if input.id.is_none()
                && !matches!(
                    input.action,
                    Action::List
                        | Action::Capacity
                        | Action::MigrateStorage
                        | Action::RollbackStorage
                )
            {
                input.id = Some(bound.clone());
            }
            let library_action = matches!(
                input.action,
                Action::List | Action::Capacity | Action::MigrateStorage | Action::RollbackStorage
            );
            let saved_version_read = matches!(
                input.action,
                Action::Read
                    | Action::Verification
                    | Action::VersionReferences
                    | Action::ReadHistory
            ) && input.version.is_some();
            if !(library_action || saved_version_read)
                && input.id.as_deref() != Some(bound.as_str())
            {
                return Err(ToolError::InvalidInput(format!(
                    "This design conversation is bound to draft {bound}; supplied id {} does not match. Omit id or use the bound draft ID. To inspect another workflow, use read with an explicit id and saved version",
                    input.id.as_deref().unwrap_or("<missing>")
                )));
            }
        }
        let store = WorkflowStore::new(library_root(ctx)?);
        let missing = |name| ToolError::InvalidInput(format!("{name} is required for this action"));
        let id = || input.id.as_deref().ok_or_else(|| missing("top-level id"));
        let revision = || {
            input
                .expected_revision
                .ok_or_else(|| missing("expected_revision"))
        };
        let changed_ids = input
            .node
            .as_ref()
            .map(|node| vec![node.id.clone()])
            .unwrap_or_else(|| {
                input
                    .nodes
                    .as_ref()
                    .into_iter()
                    .flatten()
                    .filter_map(|node| node.get("id").and_then(Value::as_str).map(str::to_owned))
                    .collect()
            });
        let removed_ids = if matches!(input.action, Action::RemoveNode) {
            input.node_id.iter().cloned().collect()
        } else {
            input.remove_node_ids.clone()
        };
        let validation_details =
            std::cell::RefCell::new(None::<kcoder_workflow::store::ToolContractVerification>);
        let validate_changes = |definition: &WorkflowDefinition| -> anyhow::Result<()> {
            let mut changed = definition.clone();
            changed.nodes.retain(|node| changed_ids.contains(&node.id));
            let checks = validate_workflow_tool_contracts(&changed, |name| {
                ctx.agent_runner
                    .as_ref()
                    .and_then(|runner| runner.workflow_tool_contract(name))
            })
            .map_err(anyhow::Error::new)?;
            *validation_details.borrow_mut() = Some(checks);
            Ok(())
        };
        let result = match input.action {
            Action::PreviewRunArchive | Action::ArchiveRuns | Action::ReadArchivedRun => unreachable!(),
            Action::VersionReferences | Action::ArchiveVersion => {
                let version=input.version.ok_or_else(||missing("version"))?;
                let profile=ctx.settings_persistence_path.as_deref().and_then(std::path::Path::parent).ok_or_else(||missing("authorized profile"))?;
                let runs=crate::workflow_runs::version_references(profile.join("workflow-runs"),&store,id()?,version).map_err(|e|ToolError::Execution(e.to_string()))?;
                let value=if matches!(input.action,Action::ArchiveVersion) {
                    serde_json::to_value(store.archive_version(id()?,revision()?,version,&runs).map_err(|e|ToolError::Execution(e.to_string()))?)
                } else {serde_json::to_value(store.version_references(id()?,version,&runs).map_err(|e|ToolError::Execution(e.to_string()))?)}.map_err(|e|ToolError::Execution(e.to_string()))?;
                return Ok(ToolOutput::text(value.to_string()));
            },
            Action::ReadHistory => {
                let id = id()?;
                let version = input.version.ok_or_else(|| missing("top-level version"))?;
                let historical = store.historical_version(id, version).map_err(|error| {
                    let mut message = error.to_string();
                    if message.starts_with("workflow_invalid: version is still published in the active library") {
                        message.push_str(". Use action=read with the same top-level id and version");
                    }
                    ToolError::Execution(message)
                })?;
                let content = serde_json::to_string(&historical)
                    .map_err(|error| ToolError::Execution(error.to_string()))?;
                return Ok(ToolOutput::text(content));
            },
            Action::MigrateStorage => return Ok(ToolOutput::text(serde_json::to_string(&store.migrate_storage().map_err(|e| ToolError::Execution(e.to_string()))?).map_err(|e| ToolError::Execution(e.to_string()))?)),
            Action::RollbackStorage => { store.rollback_storage().map_err(|e| ToolError::Execution(e.to_string()))?; return Ok(ToolOutput::text(json!({"backend":"legacy_json", "rolledBack":true}).to_string())); },
            Action::Capacity => return Ok(ToolOutput::text(serde_json::to_string(&store.capacity().map_err(|e| ToolError::Execution(e.to_string()))?).map_err(|e| ToolError::Execution(e.to_string()))?)),
            Action::Verification => return Ok(ToolOutput::text(serde_json::to_string(&store.verification_page(id()?, input.version.ok_or_else(|| missing("version"))?, input.offset.unwrap_or(0), input.limit.unwrap_or(32)).map_err(|e| ToolError::Execution(e.to_string()))?).map_err(|e| ToolError::Execution(e.to_string()))?)),
            Action::Help => unreachable!("help returns before opening profile storage"),
            Action::List => {
                let limit = input.limit.unwrap_or(32);
                if !(1..=32).contains(&limit) { return Err(ToolError::InvalidInput("limit must be between 1 and 32".into())); }
                let all = store.list().map_err(|error| ToolError::Execution(error.to_string()))?;
                let total = all.len();
                let offset = input.offset.unwrap_or(0);
                let items = all.into_iter().skip(offset).take(limit).collect::<Vec<_>>();
                let end = offset.saturating_add(items.len());
                return Ok(ToolOutput::text(json!({"items":items,"total":total,"truncated":end<total,"nextOffset":(end<total).then_some(end)}).to_string()));
            }
            Action::Versions => {
                let versions=store.versions(id()?).map_err(|error|ToolError::Execution(error.to_string()))?;
                return Ok(ToolOutput::text(serde_json::to_string(&versions).map_err(|error|ToolError::Execution(error.to_string()))?));
            },
            Action::Update => store.patch_metadata(
                id()?,
                revision()?,
                input.title.as_deref(),
                input.description.as_deref(),
                schema_supplied.then(|| input.input_schema.clone()),
            ),
            Action::Clone => store.clone_workflow(id()?,input.version,input.title.as_deref()),
            Action::Create => store.create_with_schema(
                input.title.as_deref().ok_or_else(|| missing("title"))?,
                input.description.as_deref().unwrap_or_default(),
                input.input_schema.clone(),
            ),
            Action::Read => match input.version {
                Some(version) => store.read_saved(id()?, Some(version)),
                None => store.read(id()?),
            },
            Action::Export => store.export(id()?, input.version),
            Action::Import => store.import_for_authoring(input.definition.clone().ok_or_else(|| missing("definition"))?),
            Action::Save => {
                let draft = store.read(id()?).map_err(|error|ToolError::Execution(error.to_string()))?;
                validate_authoring_input_schema(draft.input_schema.as_ref())?;
                validate_workflow_agent_types(&draft)?;
                let checks = validate_workflow_tool_contracts(&draft, |name|ctx.agent_runner.as_ref().and_then(|runner|runner.workflow_tool_contract(name)))?;
                store.save_with_tool_contracts(id()?, revision()?,Some(checks))
            }
            Action::RemoveNode => store.remove_node(
                id()?,
                revision()?,
                input.node_id.as_deref().ok_or_else(|| missing("node_id"))?,
            ),
            Action::PatchNodes => {
                let nodes = match input.nodes {
                    Some(nodes) => nodes,
                    None if !input.remove_node_ids.is_empty() => Vec::new(),
                    None => return Err(ToolError::InvalidInput("patch_nodes requires nodes/nodes_json or nonempty remove_node_ids; a deletion-only patch sends just remove_node_ids (help contract.editing)".into())),
                };
                store.patch_fields_validated(id()?, revision()?, nodes, input.remove_node_ids,validate_changes)
            },
            Action::UpsertNode => store.upsert_node_validated(
                id()?,
                revision()?,
                input.node.clone().ok_or_else(|| missing("node"))?,
                validate_changes,
            ),
        }
        .map_err(|error|match error.downcast::<ToolError>() {Ok(error)=>error,Err(error)=>ToolError::Execution(graph_error(error.to_string()))})?;
        if matches!(input.response_detail, Some(ResponseDetail::Changes))
            && !matches!(input.action, Action::Read | Action::Export)
        {
            let nodes = result
                .nodes
                .iter()
                .filter(|node| changed_ids.contains(&node.id))
                .collect::<Vec<_>>();
            let unchanged = input.expected_revision == Some(result.revision);
            let changed_node_ids = if unchanged {
                Vec::new()
            } else {
                changed_ids.clone()
            };
            return Ok(ToolOutput::text(json!({"id":result.id,"title":result.title,"revision":result.revision,
                "status":result.status,"savedVersion":result.saved_version,"nodeCount":result.nodes.len(),
                "inputSchema":result.input_schema,"nodes":nodes,"removedNodeIds":removed_ids,
                "changedNodeIds":changed_node_ids,
                "validation":{"status":if unchanged {"unchanged"}else{"passed"},"scope":if matches!(input.action,Action::Save){"complete_graph"}else{"draft_fields"},"executionVerified":false,"toolContracts":validation_details.borrow().as_ref()},
                "readback":{"action":"read","id":result.id}}).to_string()));
        }
        Ok(ToolOutput::text(serde_json::to_string(&result).map_err(
            |error| ToolError::Execution(error.to_string()),
        )?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "current_thread")]
    async fn library_lock_wait_keeps_the_tool_runtime_responsive() {
        use fs2::FileExt;
        let root = tempfile::tempdir().unwrap();
        let store = WorkflowStore::new(root.path().join("workflow-library"));
        store.create("Owned fixture", "").unwrap();
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(root.path().join("workflow-library/library.lock"))
            .unwrap();
        lock.lock_exclusive().unwrap();
        let release = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(250));
            fs2::FileExt::unlock(&lock).unwrap();
        });
        let mut context = ToolContext::new(kcoder_state::AppState::new(root.path()));
        context.settings_persistence_path = Some(root.path().join("settings.json"));
        let operation = tokio::spawn(async move {
            WorkflowDraftTool
                .call(json!({"action":"list"}), &context)
                .await
        });
        let started = std::time::Instant::now();
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        let elapsed = started.elapsed();
        operation.await.unwrap().unwrap();
        release.join().unwrap();
        assert!(
            elapsed < std::time::Duration::from_millis(150),
            "runtime timer waited for the file lock: {elapsed:?}"
        );
    }

    struct StaticContracts;
    #[async_trait]
    impl crate::AgentRunner for StaticContracts {
        fn workflow_tool_contract(&self, name: &str) -> Option<kcoder_types::ToolDefinition> {
            (name == "known").then(||kcoder_types::ToolDefinition{name:name.into(),description:String::new(),input_schema:json!({"type":"object","properties":{"count":{"type":"number"}},"required":["count"],"additionalProperties":false})})
        }
        async fn run_agent(&self, _: String, _: usize) -> Result<String, crate::AgentError> {
            panic!("static authoring must not start agents")
        }
    }
    #[tokio::test]
    async fn known_tool_validation_is_automatic_before_atomic_mutations_and_save() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()))
            .with_settings_persistence_path(Some(temp.path().join("owner/settings.json")))
            .with_agent_runner(std::sync::Arc::new(StaticContracts));
        let tool = WorkflowDraftTool;
        let created = payload(
            &tool
                .call(json!({"action":"create","title":"Known contracts"}), &ctx)
                .await
                .unwrap(),
        );
        let id = created["id"].as_str().unwrap();
        let bad = json!({"action":"upsert_node","id":id,"expected_revision":created["revision"],"node":{"id":"tool","title":"Tool","kind":"tool","config":{"tool":{"name":"known","arguments":{"count":"two"}}}}});
        assert!(matches!(
            tool.call(bad, &ctx).await.unwrap_err(),
            ToolError::InvalidInput(_)
        ));
        let store = WorkflowStore::new(library_root(&ctx).unwrap());
        assert_eq!(
            store.read(id).unwrap().revision,
            created["revision"].as_u64().unwrap()
        );
        assert!(store.read(id).unwrap().nodes.is_empty());
        let added = payload(&tool.call(json!({"action":"upsert_node","id":id,"expected_revision":created["revision"],"node":{"id":"tool","title":"Tool","kind":"tool","config":{"tool":{"name":"known","arguments":{"count":2}}}}}),&ctx).await.unwrap());
        let patch = json!({"action":"patch_nodes","id":id,"expected_revision":added["revision"],"nodes":[{"id":"tool","config":{"tool":{"name":"known","arguments":{"count":false}}}}]});
        assert!(
            tool.call(patch, &ctx)
                .await
                .unwrap_err()
                .to_string()
                .contains("expected number")
        );
        let unchanged = store.read(id).unwrap();
        assert_eq!(unchanged.revision, added["revision"].as_u64().unwrap());
        assert_eq!(
            unchanged.nodes[0].config.tool.as_ref().unwrap().arguments["count"],
            json!(2)
        );
        tool.call(
            json!({"action":"save","id":id,"expected_revision":unchanged.revision}),
            &ctx,
        )
        .await
        .unwrap();
        let checks = store.verification(id, 1).unwrap().static_check.unwrap();
        assert_eq!(checks.tool_contracts, "known_arguments_checked");
        assert_eq!(checks.tool_contract_details.unwrap().known_nodes, ["tool"]);
    }

    #[test]
    fn known_tool_static_checks_preserve_literals_and_report_runtime_bindings_and_unknown_tools() {
        let temp = tempfile::tempdir().unwrap();
        let store = WorkflowStore::new(temp.path().join("library"));
        let mut definition = store.create("Contracts", "").unwrap();
        definition.nodes = serde_json::from_value(json!([
            {"id":"literal","title":"Literal","kind":"tool","config":{"tool":{"name":"known","arguments":{"count":2,"flag":false}}}},
            {"id":"bound","title":"Bound","kind":"tool","config":{"tool":{"name":"known","arguments":{"flag":true},"bindings":{"count":"/input/count"}}}},
            {"id":"unknown","title":"Unknown","kind":"tool","config":{"tool":{"name":"missing","arguments":{}}}}
        ])).unwrap();
        let contract = |name: &str| {
            (name == "known").then(|| kcoder_types::ToolDefinition {
            name: name.into(), description: String::new(),
            input_schema: json!({"type":"object","properties":{"count":{"type":"number"},"flag":{"type":"boolean"}},"required":["count","flag"],"additionalProperties":false}),
        })
        };
        let original = definition.clone();
        let checks = validate_workflow_tool_contracts(&definition, contract).unwrap();
        assert_eq!(checks.known_nodes, ["literal", "bound"]);
        assert_eq!(checks.runtime_bound_nodes, ["bound"]);
        assert_eq!(checks.unknown_nodes, ["unknown"]);
        assert_eq!(definition, original);
        definition.nodes[0].config.tool.as_mut().unwrap().arguments["count"] = json!("2");
        let error = validate_workflow_tool_contracts(&definition, contract)
            .unwrap_err()
            .to_string();
        assert!(error.contains("literal/config/tool/arguments") && error.contains("/count"));
        definition.nodes[0] = original.nodes[0].clone();
        definition.nodes[1]
            .config
            .tool
            .as_mut()
            .unwrap()
            .bindings
            .insert("path".into(), "/input/path".into());
        assert!(
            validate_workflow_tool_contracts(&definition, contract)
                .unwrap_err()
                .to_string()
                .contains("bound/config/tool/bindings/path")
        );
    }

    #[tokio::test]
    async fn node_help_is_small_uses_the_real_contract_and_does_not_guess_unavailable_tools() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()))
            .with_agent_runner(std::sync::Arc::new(StaticContracts));
        let code = payload(
            &WorkflowDraftTool
                .call(json!({"action":"help","node_kind":"code"}), &ctx)
                .await
                .unwrap(),
        );
        assert_eq!(code["kind"], "code");
        assert_eq!(code["executionAuthorized"], false);
        assert!(
            code["nodeSchema"]["properties"]["config"]["properties"]
                .get("loop")
                .is_none()
        );
        assert!(
            code["nodeSchema"]["properties"]["config"]["properties"]
                .get("tool")
                .is_none()
        );
        assert!(
            code["example"]["config"]["code"]["source"]
                .as_str()
                .unwrap()
                .contains("\"Quoted text\"")
        );
        assert!(code["guide"].as_str().unwrap().len() < 1000);
        let known = payload(
            &WorkflowDraftTool
                .call(
                    json!({"action":"help","node_kind":"tool","tool_name":"known"}),
                    &ctx,
                )
                .await
                .unwrap(),
        );
        assert_eq!(known["targetToolAvailable"], true);
        assert_eq!(known["targetToolContract"]["name"], "known");
        assert!(known["example"].is_null());
        let missing = payload(
            &WorkflowDraftTool
                .call(
                    json!({"action":"help","node_kind":"tool","tool_name":"Config"}),
                    &ctx,
                )
                .await
                .unwrap(),
        );
        assert_eq!(missing["targetToolAvailable"], false);
        assert!(missing["targetToolContract"].is_null());
        assert!(!temp.path().join("workflow-library").exists());
    }

    #[tokio::test]
    async fn compact_help_only_projects_exact_full_help_without_replacing_the_output() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()))
            .with_agent_runner(std::sync::Arc::new(StaticContracts));
        let output = WorkflowDraftTool
            .call(json!({"action":"help"}), &ctx)
            .await
            .unwrap();
        let kcoder_types::ContentBlock::Text { text } = &output.content[0] else {
            panic!("expected full help text")
        };
        let original = authoring_help::payload(None, None);
        assert_eq!(text, &original.to_string());
        let compact = WorkflowDraftTool::compact_help_projection(text).unwrap();
        assert!(compact.len() <= 4200, "{} UTF-8 bytes", compact.len());
        let view: Value = serde_json::from_str(compact).unwrap();
        assert_eq!(view["compact"], true);
        assert!(view.get("nodeSchema").is_none());
        assert_eq!(
            view["contract"].as_object().unwrap().len(),
            authoring_help::CONTRACT.len()
        );
        for (key, _) in authoring_help::CONTRACT {
            assert!(
                view["contract"][key]
                    .as_str()
                    .is_some_and(|s| !s.is_empty()),
                "{key}"
            );
        }
        for (key, phrase) in [
            ("editing", "expected_revision"),
            ("encoding", "never both"),
            ("dataModel", "/nodes/<direct dependency>"),
            ("resultChecks", "must return true"),
            ("verification", "execution unverified"),
            ("reuse", "explicit version"),
            ("runRecovery", "Never replay unknown effects"),
            ("storage", "explicit requests"),
            ("runHistory", "preview_token and confirm=true"),
            ("library", "Unknown tools remain unverified"),
        ] {
            assert!(
                view["contract"][key].as_str().unwrap().contains(phrase),
                "{key}"
            );
        }
        for phrase in ["node_kind", "tool_name", "history"] {
            assert!(view["guide"].as_str().unwrap().contains(phrase));
        }
        let mut changed = original.clone();
        changed["guide"] = json!("x".repeat(original["guide"].as_str().unwrap().len()));
        let changed = changed.to_string();
        for other in [
            "{}",
            compact,
            text.trim_end_matches('}'),
            &changed,
            &format!("{text} "),
        ] {
            assert!(WorkflowDraftTool::compact_help_projection(other).is_none());
        }
        for query in [
            json!({"action":"help","node_kind":"code"}),
            json!({"action":"help","node_kind":"tool","tool_name":"known"}),
            json!({"action":"help","tool_name":"missing"}),
        ] {
            let targeted = WorkflowDraftTool.call(query, &ctx).await.unwrap();
            let kcoder_types::ContentBlock::Text { text } = &targeted.content[0] else {
                panic!("expected targeted help text")
            };
            assert!(WorkflowDraftTool::compact_help_projection(text).is_none());
        }
        assert_eq!(payload(&output), original);
        assert!(!temp.path().join("workflow-library").exists());
    }

    #[tokio::test]
    async fn help_needs_no_profile_and_core_contract_stays_compact() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()));
        let help = payload(
            &WorkflowDraftTool
                .call(json!({"action":"help"}), &ctx)
                .await
                .unwrap(),
        );
        assert!(help["nodeSchema"].is_object());
        assert!(help["guide"].as_str().unwrap().contains("config.transform"));
        assert!(
            help["targetTools"]
                .as_str()
                .unwrap()
                .contains("Not enumerated")
        );
        let core = WorkflowDraftTool.description();
        assert!(core.len() < 2200, "core description grew to {}", core.len());
        for rule in [
            "expected_revision",
            "upsert_node inserts or replaces a whole node",
            "include its explicit savedVersion as version",
            "node_json preserves nested JSON arrays",
            "immutable",
            "response_detail=changes",
            "maxTurns=60",
            "action=help",
            "confirm=true",
            "Execution requires separate authorization",
        ] {
            assert!(core.contains(rule), "missing core contract: {rule}");
        }
        // Every section the description names is delivered by help.
        let contract = help["contract"].as_object().unwrap();
        for (key, _) in authoring_help::CONTRACT {
            assert!(core.contains(key), "description omits help section {key}");
            assert!(contract[*key].as_str().is_some_and(|text| !text.is_empty()));
        }
        assert!(!temp.path().join("workflow-library").exists());
    }

    /// Rules relocated from the per-request description must survive in the
    /// just-in-time help payload, so trimming never silently drops guidance.
    #[tokio::test]
    async fn relocated_description_rules_survive_in_help_contract() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()));
        let help = payload(
            &WorkflowDraftTool
                .call(json!({"action":"help"}), &ctx)
                .await
                .unwrap(),
        )
        .to_string();
        for phrase in [
            "reload after conflicts or an unconfirmed commit",
            "runIf:null clears the guard, dependsOn:[] clears dependencies",
            "Canvas layout uses separate CAS",
            "Whitespace/minifying cannot fix wrong types",
            "acceptanceCriteria is a flat string array",
            "unknown contracts remain unverified",
            "Agent defaults retain maxTurns=60",
            "/iteration/output",
            "greater_than excludes equality",
            "Missing data or workflowError must never automatically pass",
            "An existing request to generate and test authorizes testing",
            "loop early-exit/equality/limit",
            "never blindly replay",
            "Never publish credentials or sensitive verification inputs",
            "interactionModified evidence",
            "version_references shows fixed/live/unknown blockers",
            "never recycles version IDs",
            "legacy downgrade preflight",
            "Never select or archive history to work around quota",
            "recoveryPending means archival committed",
            "list by title, resolve ambiguous matches",
            "Do not invent values or execute merely to discover missing inputs",
            "config.artifactRequirements is enforced against actual native reports",
            "unsupported/unobserved models refuse before requests",
            "Legacy JavaScript resumes still reuse matching Agent outputs",
            "Each resumed input/verification case owns a distinct artifact attempt",
            "no scenario means unrecorded",
            "Evaluated after each response",
            "Assert required data presence",
        ] {
            assert!(help.contains(phrase), "help lost relocated rule: {phrase}");
        }
    }

    #[test]
    fn model_field_descriptions_target_existing_schema_fields() {
        let schema = Input::schema();
        for (pointer, _) in MODEL_FIELD_DESCRIPTIONS {
            assert!(
                schema.pointer(pointer).is_some_and(Value::is_object),
                "stale WorkflowDraft field pointer {pointer}"
            );
        }
        let model = WorkflowDraftTool.input_schema();
        assert_eq!(
            model["definitions"]["WorkflowLoopConfig"]["properties"]["until"]["description"],
            json!(
                MODEL_FIELD_DESCRIPTIONS
                    .iter()
                    .find(|(p, _)| p.ends_with("WorkflowLoopConfig/properties/until"))
                    .unwrap()
                    .1
            )
        );
        // The model receives the typed input with documented overrides.
        fn strip(value: &mut Value) {
            match value {
                Value::Object(map) => {
                    map.remove("description");
                    map.values_mut().for_each(strip);
                }
                Value::Array(items) => items.iter_mut().for_each(strip),
                _ => {}
            }
        }
        let (mut source, mut trimmed) = (schema, model);
        // These restrictions apply to the model schema without changing stored definitions.
        authoring_help::restrict_agent_roles(&mut source);
        source["properties"]["input_schema"] = json!({"type":["object","boolean","null"]});
        strip(&mut source);
        strip(&mut trimmed);
        assert_eq!(source, trimmed);
    }

    #[tokio::test]
    async fn archive_and_patch_errors_name_the_recovery_step() {
        assert!(
            archive_runs_error(
                "workflow_confirmation_required: run archival needs explicit confirmation"
            )
            .contains("confirm=true")
        );
        assert!(graph_error("workflow_invalid: dangling dependency".into()).contains("node_kind"));
        assert_eq!(
            graph_error("workflow_conflict: x".into()),
            "workflow_conflict: x"
        );
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()))
            .with_settings_persistence_path(Some(temp.path().join("owner/settings.json")));
        let error = WorkflowDraftTool
            .call(
                json!({"action":"patch_nodes","id":"w","expected_revision":1}),
                &ctx,
            )
            .await
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("deletion-only patch sends just remove_node_ids"),
            "{error}"
        );
        let error = WorkflowDraftTool
            .call(
                json!({"action":"upsert_node","node":{},"node_json":"{}"}),
                &ctx,
            )
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("contract.encoding"), "{error}");
    }

    #[tokio::test]
    async fn structured_nested_schema_types_survive_coercion_and_storage() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()))
            .with_settings_persistence_path(Some(temp.path().join("owner/settings.json")));
        let tool = WorkflowDraftTool;
        let created = payload(
            &tool
                .call(json!({"action":"create","title":"Typed"}), &ctx)
                .await
                .unwrap(),
        );
        let contract = json!({"type":"object","required":["events"],"properties":{"events":{"type":"array","minItems":1,"items":{"type":"object","required":["region","actors"],"properties":{"region":{"type":"string","enum":["北美","欧洲"]},"actors":{"type":"array","minItems":1,"items":{"type":"string"}}}}}}});
        let original = json!({"action":"upsert_node","id":created["id"],"expected_revision":created["revision"],"node":{"id":"collect","title":"Collect","prompt":"Collect","config":{"outputSchema":contract},"acceptanceCriteria":["At least one event"]}});
        let mut input = original.clone();
        crate::coerce_input(&mut input, &tool.input_schema());
        assert_eq!(input, original);
        let stored = payload(&tool.call(input, &ctx).await.unwrap());
        assert_eq!(stored["nodes"][0]["config"]["outputSchema"], contract);

        let mut wrapped = original.clone();
        wrapped["expected_revision"] = stored["revision"].clone();
        wrapped["node"]["config"]["outputSchema"]["required"] = json!({"item":["events"]});
        wrapped["node"]["config"]["outputSchema"]["properties"]["events"]["items"]["required"] =
            json!({"item":["region","actors"]});
        crate::coerce_input(&mut wrapped, &tool.input_schema());
        let stored = payload(&tool.call(wrapped, &ctx).await.unwrap());
        assert_eq!(stored["nodes"][0]["config"]["outputSchema"], contract);

        let mut malformed = original;
        malformed["expected_revision"] = stored["revision"].clone();
        malformed["node"]["config"]["outputSchema"]["properties"]["events"]["minItems"] =
            json!("1");
        crate::coerce_input(&mut malformed, &tool.input_schema());
        assert!(
            tool.call(malformed, &ctx)
                .await
                .unwrap_err()
                .to_string()
                .contains("invalid JSON Schema")
        );
        let read = payload(
            &tool
                .call(json!({"action":"read","id":stored["id"]}), &ctx)
                .await
                .unwrap(),
        );
        assert_eq!(read["revision"], stored["revision"]);
        assert_eq!(read["nodes"][0]["config"]["outputSchema"], contract);
    }
    #[tokio::test]
    async fn bound_draft_defaults_id_and_reports_only_changed_nodes_losslessly() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()))
            .with_settings_persistence_path(Some(temp.path().join("owner/settings.json")));
        let tool = WorkflowDraftTool;
        let created = payload(
            &tool
                .call(json!({"action":"create","title":"Bound"}), &ctx)
                .await
                .unwrap(),
        );
        ctx.state
            .enter_session_mode_before_first_message(kcoder_state::SessionMode::WorkflowDraft)
            .unwrap();
        ctx.state
            .bind_workflow_definition_before_first_message(created["id"].as_str().unwrap())
            .unwrap();
        let source = "const pattern = /\\d+/; const html = '<div title=\"中文\">';\nreturn {html, count: 1};";
        let node = json!({"id":"one","kind":"code","title":"Quoted code","config":{"code":{"source":source}},"acceptanceCriteria":["Typed output"]});
        let added = payload(&tool.call(json!({"action":"upsert_node","expected_revision":created["revision"],"node_json":serde_json::to_string(&node).unwrap(),"response_detail":"changes"}), &ctx).await.unwrap());
        assert_eq!(added["id"], created["id"]);
        assert_eq!(added["nodes"][0]["config"]["code"]["source"], source);
        assert_eq!(added["nodes"][0]["maxTurns"], 60);
        assert_eq!(added["changedNodeIds"], json!(["one"]));
        assert_eq!(added["validation"]["executionVerified"], false);
        assert_eq!(added["readback"]["id"], created["id"]);
        let patched = payload(&tool.call(json!({"action":"patch_nodes","expected_revision":added["revision"],"nodes":[{"id":"two","kind":"input","title":"Input","config":{"pointer":"/input"}}],"response_detail":"changes"}), &ctx).await.unwrap());
        assert_eq!(patched["nodeCount"], 2);
        assert_eq!(patched["nodes"].as_array().unwrap().len(), 1);
        assert_eq!(patched["nodes"][0]["id"], "two");
        let read = payload(
            &tool
                .call(json!({"action":"read","response_detail":"changes"}), &ctx)
                .await
                .unwrap(),
        );
        assert_eq!(read["nodes"].as_array().unwrap().len(), 2);
        let wrong = tool
            .call(json!({"action":"read","id":"another"}), &ctx)
            .await
            .unwrap_err()
            .to_string();
        assert!(wrong.contains("supplied id another"));
        let removed = payload(&tool.call(json!({"action":"patch_nodes","expected_revision":patched["revision"],"remove_node_ids":["two"],"response_detail":"changes"}), &ctx).await.unwrap());
        assert_eq!(removed["removedNodeIds"], json!(["two"]));
        assert_eq!(removed["nodeCount"], 1);
    }
    fn payload(output: &ToolOutput) -> Value {
        let kcoder_types::ContentBlock::Text { text } = &output.content[0] else {
            panic!("expected text")
        };
        serde_json::from_str(text).unwrap()
    }
    #[tokio::test]
    async fn workflow_contract_delete_only_patch_clears_draft_but_preserves_release() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()))
            .with_settings_persistence_path(Some(temp.path().join("owner/settings.json")));
        let tool = WorkflowDraftTool;
        let created = payload(
            &tool
                .call(json!({"action":"create","title":"Delete only"}), &ctx)
                .await
                .unwrap(),
        );
        let added = payload(&tool.call(json!({"action":"upsert_node","id":created["id"],"expected_revision":created["revision"],"node":{"id":"one","title":"One","prompt":"Example"}}), &ctx).await.unwrap());
        let saved = payload(
            &tool
                .call(
                    json!({"action":"save","id":added["id"],"expected_revision":added["revision"]}),
                    &ctx,
                )
                .await
                .unwrap(),
        );
        let cleared = payload(&tool.call(json!({"action":"patch_nodes","id":saved["id"],"expected_revision":saved["revision"],"remove_node_ids":["one"]}), &ctx).await.unwrap());
        assert_eq!(cleared["nodes"], json!([]));
        assert_eq!(cleared["status"], "draft");
        assert!(
            tool.call(
                json!({"action":"save","id":cleared["id"],"expected_revision":cleared["revision"]}),
                &ctx
            )
            .await
            .is_err()
        );
        let old = payload(
            &tool
                .call(json!({"action":"read","id":saved["id"],"version":1}), &ctx)
                .await
                .unwrap(),
        );
        assert_eq!(old["nodes"], saved["nodes"]);
        assert!(tool.call(json!({"action":"patch_nodes","id":cleared["id"],"expected_revision":cleared["revision"]}), &ctx).await.is_err());
    }

    #[tokio::test]
    async fn sparse_model_patch_does_not_deserialize_omitted_guards_to_defaults() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()))
            .with_settings_persistence_path(Some(temp.path().join("owner/settings.json")));
        let tool = WorkflowDraftTool;
        let created = payload(
            &tool
                .call(json!({"action":"create","title":"Guard"}), &ctx)
                .await
                .unwrap(),
        );
        let route=payload(&tool.call(json!({"action":"upsert_node","id":created["id"],"expected_revision":created["revision"],"node":{"id":"route","title":"Route","kind":"condition","config":{"condition":{"op":"exists","pointer":"/input"}}}}),&ctx).await.unwrap());
        let branch=payload(&tool.call(json!({"action":"upsert_node","id":route["id"],"expected_revision":route["revision"],"node":{"id":"branch","title":"Branch","prompt":"Original","dependsOn":["route"],"runIf":{"nodeId":"route","equals":true}}}),&ctx).await.unwrap());
        let patched=payload(&tool.call(json!({"action":"patch_nodes","id":branch["id"],"expected_revision":branch["revision"],"nodes":[{"id":"branch","prompt":"Revised"}]}),&ctx).await.unwrap());
        let branch = patched["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|n| n["id"] == "branch")
            .unwrap();
        assert_eq!(branch["dependsOn"], json!(["route"]));
        assert_eq!(branch["runIf"], json!({"nodeId":"route","equals":true}));
        assert_eq!(branch["title"], "Branch");
    }

    #[tokio::test]
    async fn another_conversation_can_patch_and_publish_without_replacing_identity() {
        let temp = tempfile::tempdir().unwrap();
        let context = || {
            ToolContext::new(kcoder_state::AppState::new(temp.path()))
                .with_settings_persistence_path(Some(temp.path().join("owner/settings.json")))
        };
        let first = context();
        let second = context();
        let tool = WorkflowDraftTool;
        let created = payload(
            &tool
                .call(json!({"action":"create","title":"Existing"}), &first)
                .await
                .unwrap(),
        );
        let initial = payload(&tool.call(json!({"action":"upsert_node","id":created["id"],"expected_revision":created["revision"],"node":{"id":"work","title":"Work","prompt":"Review"}}), &first).await.unwrap());
        let saved = payload(&tool.call(json!({"action":"save","id":initial["id"],"expected_revision":initial["revision"]}), &first).await.unwrap());
        let listed = payload(&tool.call(json!({"action":"list"}), &second).await.unwrap());
        assert_eq!(listed["items"][0]["id"], saved["id"]);
        let read = payload(
            &tool
                .call(json!({"action":"read","id":saved["id"]}), &second)
                .await
                .unwrap(),
        );
        let edited = payload(&tool.call(json!({"action":"patch_nodes","id":read["id"],"expected_revision":read["revision"],"nodes":[
            {"id":"work","title":"Work","prompt":"Review thoroughly"},
            {"id":"audit","title":"Audit","prompt":"Audit independently"},
            {"id":"join","title":"Join","kind":"merge","dependsOn":["work","audit"],"config":{"mergePolicy":"all"}}
        ]}), &second).await.unwrap());
        assert_eq!(edited["id"], saved["id"]);
        assert_eq!(edited["nodes"].as_array().unwrap().len(), 3);
        let published = payload(&tool.call(json!({"action":"save","id":edited["id"],"expected_revision":edited["revision"]}), &second).await.unwrap());
        assert_eq!(published["savedVersion"], 2);
        assert_eq!(
            payload(
                &tool
                    .call(
                        json!({"action":"read","id":saved["id"],"version":1}),
                        &second
                    )
                    .await
                    .unwrap()
            ),
            saved
        );
    }

    #[tokio::test]
    async fn draft_authoring_is_revisioned_profile_scoped_and_never_runs_agents() {
        let temp = tempfile::tempdir().unwrap();
        let state = kcoder_state::AppState::new(temp.path());
        let ctx = ToolContext::new(state)
            .with_settings_persistence_path(Some(temp.path().join("owner/settings.json")));
        let tool = WorkflowDraftTool;
        let output = tool
            .call(json!({"action":"create","title":"Review"}), &ctx)
            .await
            .unwrap();
        let created: Value = payload(&output);
        let edited = tool.call(json!({"action":"upsert_node","id":created["id"],"expected_revision":created["revision"],"node":{"id":"review","title":"Review","prompt":"Inspect only"}}), &ctx).await.unwrap();
        let edited: Value = payload(&edited);
        assert!(edited["revision"].as_u64().unwrap() > created["revision"].as_u64().unwrap());
        assert!(
            tool.call(
                json!({"action":"save","id":created["id"],"expected_revision":created["revision"]}),
                &ctx
            )
            .await
            .is_err()
        );
        let saved = tool
            .call(
                json!({"action":"save","id":created["id"],"expected_revision":edited["revision"]}),
                &ctx,
            )
            .await
            .unwrap();
        let saved: Value = payload(&saved);
        assert_eq!(saved["savedVersion"], 1);
        let listed = payload(
            &tool
                .call(json!({"action":"list","limit":1}), &ctx)
                .await
                .unwrap(),
        );
        assert_eq!(listed["items"][0]["id"], created["id"]);
        assert_eq!(listed["items"][0]["savedVersion"], 1);
        assert!(
            tool.call(json!({"action":"list","limit":0}), &ctx)
                .await
                .is_err()
        );
        let invalid = json!({"id":"invalid-role","title":"Invalid","prompt":"No execution","agentType":"explore"});
        for node_field in [
            json!({"node":invalid}),
            json!({"node_json":invalid.to_string()}),
        ] {
            let mut request = json!({"action":"upsert_node","id":created["id"],"expected_revision":saved["revision"]});
            request
                .as_object_mut()
                .unwrap()
                .extend(node_field.as_object().unwrap().clone());
            let error = tool.call(request, &ctx).await.unwrap_err();
            assert!(
                error
                    .to_string()
                    .contains("WORKFLOW_AGENT_ROLE_REQUIRES_GENERAL")
            );
        }
        assert_eq!(
            WorkflowStore::new(library_root(&ctx).unwrap())
                .read_saved(created["id"].as_str().unwrap(), Some(1))
                .unwrap()
                .nodes
                .len(),
            1
        );

        let other = ToolContext::new(kcoder_state::AppState::new(temp.path()))
            .with_settings_persistence_path(Some(temp.path().join("other/settings.json")));
        assert!(
            tool.call(json!({"action":"read","id":created["id"]}), &other)
                .await
                .is_err()
        );
        assert!(!tool.is_concurrency_safe(&json!({"action":"read"})));
        assert!(
            !crate::core_registry()
                .names()
                .contains(&"WorkflowDraft".into())
        );
        assert!(
            crate::default_registry()
                .names()
                .contains(&"WorkflowDraft".into())
        );
    }
    #[tokio::test]
    async fn execution_guidance_requires_the_execution_tool() {
        let mut ctx = crate::ToolDescriptionContext {
            permission_mode: crate::ToolPermissionMode::Ask,
            is_non_interactive: false,
            active_skills: vec![],
            available_tools: Default::default(),
        };
        assert!(
            !WorkflowDraftTool
                .description_for_model(None, &ctx)
                .await
                .contains("definition_id")
        );
        ctx.available_tools.insert("Workflow".into());
        assert!(
            WorkflowDraftTool
                .description_for_model(None, &ctx)
                .await
                .contains("definition_id")
        );
    }

    #[tokio::test]
    async fn bound_design_cannot_create_clone_or_access_other_drafts() {
        let temp = tempfile::tempdir().unwrap();
        let state = kcoder_state::AppState::new(temp.path());
        let ctx = ToolContext::new(state)
            .with_settings_persistence_path(Some(temp.path().join("owner/settings.json")));
        let created = payload(
            &WorkflowDraftTool
                .call(json!({"action":"create","title":"Bound"}), &ctx)
                .await
                .unwrap(),
        );
        ctx.state
            .enter_session_mode_before_first_message(kcoder_state::SessionMode::WorkflowDraft)
            .unwrap();
        ctx.state
            .bind_workflow_definition_before_first_message(created["id"].as_str().unwrap())
            .unwrap();
        for input in [
            json!({"action":"create","title":"Other"}),
            json!({"action":"clone","id":created["id"]}),
            json!({"action":"read","id":"other"}),
        ] {
            assert!(WorkflowDraftTool.call(input, &ctx).await.is_err());
        }
        assert!(
            WorkflowDraftTool
                .call(json!({"action":"read","id":created["id"]}), &ctx)
                .await
                .is_ok()
        );
    }

    #[tokio::test]
    async fn create_persists_input_contract_and_rejects_malformed_contract_atomically() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()))
            .with_settings_persistence_path(Some(temp.path().join("owner/settings.json")));
        let tool = WorkflowDraftTool;
        let contract = json!({"type":"object","required":["values"],"properties":{
            "values":{"type":"array","items":{"type":"integer"}},
            "mode":{"type":"string","enum":["sum","product"],"default":"sum"}}});
        for field in ["input_schema", "input_schema_json"] {
            let mut request = json!({"action":"create","title":"Typed creation"});
            request[field] = if field.ends_with("_json") {
                Value::String(contract.to_string())
            } else {
                contract.clone()
            };
            let created = payload(&tool.call(request, &ctx).await.unwrap());
            assert_eq!(created["inputSchema"], contract);
            let store = WorkflowStore::new(library_root(&ctx).unwrap());
            let definition = store.read(created["id"].as_str().unwrap()).unwrap();
            assert_eq!(definition.input_schema.as_ref(), Some(&contract));
            for args in [
                json!({}),
                json!({"values":"not-array"}),
                json!({"values":["not-an-int"]}),
                json!({"values":[1],"mode":"bogus"}),
            ] {
                assert!(kcoder_workflow::graph::prepare_arguments(&definition, &args).is_err());
            }
            assert_eq!(
                kcoder_workflow::graph::prepare_arguments(&definition, &json!({"values":[2,3,4]}))
                    .unwrap()["mode"],
                "sum"
            );
        }
        let store = WorkflowStore::new(library_root(&ctx).unwrap());
        let count = store.list().unwrap().len();
        assert!(tool.call(json!({"action":"create","title":"Invalid","input_schema":{"type":"object","required":{"item":"values"}}}),&ctx).await.is_err());
        let unsupported = tool
            .call(
                json!({"action":"create","title":"Invalid","request_key":"guessed-key"}),
                &ctx,
            )
            .await
            .unwrap_err();
        assert!(unsupported.to_string().contains("request_key"));
        assert_eq!(store.list().unwrap().len(), count);
    }

    #[tokio::test]
    async fn metadata_updates_preserve_omitted_fields_and_clear_explicit_values() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()))
            .with_settings_persistence_path(Some(temp.path().join("owner/settings.json")));
        let tool = WorkflowDraftTool;
        let schema = json!({"type":"object"});
        let created = payload(&tool.call(json!({
            "action":"create", "title":"Initial", "description":"Keep these details", "input_schema":schema
        }), &ctx).await.unwrap());
        let mut rename = json!({
            "action":"update", "id":created["id"], "expected_revision":created["revision"], "title":"Renamed"
        });
        crate::coerce_input(&mut rename, &tool.input_schema());
        let renamed = payload(&tool.call(rename, &ctx).await.unwrap());
        assert_eq!(renamed["description"], created["description"]);
        assert_eq!(renamed["inputSchema"], schema);

        let clear = json!({
            "action":"update", "id":renamed["id"], "expected_revision":renamed["revision"],
            "description":"", "input_schema_json":"null"
        });
        let cleared = payload(&tool.call(clear.clone(), &ctx).await.unwrap());
        assert_eq!(cleared["title"], "Renamed");
        assert_eq!(cleared["description"], "");
        assert!(cleared["inputSchema"].is_null());
        assert!(tool.call(clear, &ctx).await.is_err());
    }

    #[tokio::test]
    async fn workflow_authoring_rejects_false_and_repairs_legacy_no_input_drafts() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()))
            .with_settings_persistence_path(Some(temp.path().join("owner/settings.json")));
        let tool = WorkflowDraftTool;
        let store = WorkflowStore::new(library_root(&ctx).unwrap());
        for request in [
            json!({"action":"create","title":"No inputs","input_schema":false}),
            json!({"action":"create","title":"No inputs","input_schema_json":"false"}),
        ] {
            let error = tool.call(request, &ctx).await.unwrap_err().to_string();
            assert!(
                error.contains("workflow_input_schema_rejects_all"),
                "{error}"
            );
        }
        assert!(store.list().unwrap().is_empty());
        let legacy = store
            .create_with_schema("Old input contract", "", Some(Value::Bool(false)))
            .unwrap();
        let legacy = store
            .upsert_node(
                &legacy.id,
                legacy.revision,
                serde_json::from_value(json!({
                    "id":"run","title":"Run","kind":"code","config":{"code":{"source":"return 42;"}}
                }))
                .unwrap(),
            )
            .unwrap();
        let legacy = store.save(&legacy.id, legacy.revision).unwrap();
        assert!(kcoder_workflow::graph::prepare_arguments(&legacy, &json!({})).is_err());
        for request in [
            json!({"action":"update","id":legacy.id,"expected_revision":legacy.revision,"input_schema":false}),
            json!({"action":"save","id":legacy.id,"expected_revision":legacy.revision}),
        ] {
            let error = tool.call(request, &ctx).await.unwrap_err().to_string();
            assert!(
                error.contains("workflow_input_schema_rejects_all"),
                "{error}"
            );
            assert_eq!(store.read(&legacy.id).unwrap().revision, legacy.revision);
        }
        let expected = json!({"type":"object","properties":{},"additionalProperties":false});
        let fixed = payload(&tool.call(json!({
            "action":"update","id":legacy.id,"expected_revision":legacy.revision,"input_schema":expected
        }), &ctx).await.unwrap());
        let fixed = payload(
            &tool
                .call(
                    json!({
                        "action":"save","id":legacy.id,"expected_revision":fixed["revision"]
                    }),
                    &ctx,
                )
                .await
                .unwrap(),
        );
        assert_eq!(fixed["savedVersion"], 2);
        assert_eq!(
            store.read_saved(&legacy.id, Some(1)).unwrap().input_schema,
            Some(Value::Bool(false))
        );
        let fixed = store.read_saved(&legacy.id, Some(2)).unwrap();
        for args in [Value::Null, json!({})] {
            assert_eq!(
                kcoder_workflow::graph::prepare_arguments(&fixed, &args).unwrap(),
                json!({})
            );
        }
        assert!(
            kcoder_workflow::graph::prepare_arguments(&fixed, &json!({"unexpected":true})).is_err()
        );
    }

    #[tokio::test]
    async fn lossless_json_fields_preserve_contract_and_node_types_after_coercion() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()))
            .with_settings_persistence_path(Some(temp.path().join("owner/settings.json")));
        let tool = WorkflowDraftTool;
        let created = payload(
            &tool
                .call(json!({"action":"create","title":"Lossless"}), &ctx)
                .await
                .unwrap(),
        );
        let id = &created["id"];
        let contract = json!({"type":"object","properties":{"days":{"type":"integer","default":3},"flag":{"type":"boolean","default":true},"items":{"type":"array","default":[1,2]}}});
        let mut request = json!({"action":"update","id":id,"expected_revision":created["revision"],"title":"Lossless","input_schema_json":serde_json::to_string_pretty(&contract).unwrap()});
        crate::coerce_input(&mut request, &tool.input_schema());
        let updated = payload(&tool.call(request, &ctx).await.unwrap());
        assert_eq!(updated["inputSchema"], contract);
        let node = json!({"id":"transform","title":"Typed","kind":"transform","config":{"transform":{"sourcePointer":"/input/items","steps":[{"op":"sort","pointer":"/price","descending":true},{"op":"limit","count":20}]}}});
        let mut request = json!({"action":"upsert_node","id":id,"expected_revision":updated["revision"],"node_json":serde_json::to_string_pretty(&node).unwrap()});
        crate::coerce_input(&mut request, &tool.input_schema());
        let updated = payload(&tool.call(request, &ctx).await.unwrap());
        assert_eq!(updated["nodes"][0]["config"], node["config"]);
        let patched=payload(&tool.call(json!({"action":"patch_nodes","id":id,"expected_revision":updated["revision"],"nodes_json":"[{\"id\":\"transform\",\"title\":\"Renamed\"}]"}),&ctx).await.unwrap());
        assert_eq!(patched["nodes"][0]["title"], "Renamed");
        assert_eq!(patched["nodes"][0]["config"], node["config"]);
        for fields in [
            json!({"input_schema":null,"input_schema_json":"{}"}),
            json!({"input_schema_json":"{broken"}),
        ] {
            let mut request = json!({"action":"update","id":id,"expected_revision":patched["revision"],"title":"Must not save"});
            request
                .as_object_mut()
                .unwrap()
                .extend(fields.as_object().unwrap().clone());
            assert!(tool.call(request, &ctx).await.is_err());
        }
        let read = payload(
            &tool
                .call(json!({"action":"read","id":id}), &ctx)
                .await
                .unwrap(),
        );
        assert_eq!(read, patched);
        let imported=payload(&tool.call(json!({"action":"import","definition_json":serde_json::to_string(&read).unwrap()}),&ctx).await.unwrap());
        assert_ne!(imported["id"], read["id"]);
        assert_eq!(imported["inputSchema"], contract);
    }

    #[tokio::test]
    async fn bound_design_can_read_saved_child_contract_but_not_its_draft_or_mutations() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()))
            .with_settings_persistence_path(Some(temp.path().join("owner/settings.json")));
        let store = WorkflowStore::new(library_root(&ctx).unwrap());
        let parent = store.create("Parent", "").unwrap();
        let child = store.create("Child", "").unwrap();
        let child = store.update_metadata(&child.id,child.revision,"Child","",Some(json!({"type":"object","properties":{"city":{"type":"string"},"days":{"type":"integer","default":3}}}))).unwrap();
        let child = store.upsert_node(&child.id, child.revision, serde_json::from_value(json!({"id":"input","title":"Input","kind":"input","config":{"pointer":"/input"}})).unwrap()).unwrap();
        let child = store.save(&child.id, child.revision).unwrap();
        ctx.state
            .enter_session_mode_before_first_message(kcoder_state::SessionMode::WorkflowDraft)
            .unwrap();
        ctx.state
            .bind_workflow_definition_before_first_message(&parent.id)
            .unwrap();
        let read = payload(
            &WorkflowDraftTool
                .call(json!({"action":"read","id":child.id,"version":1}), &ctx)
                .await
                .unwrap(),
        );
        assert_eq!(read["inputSchema"]["properties"]["days"]["default"], 3);
        for input in [
            json!({"action":"read","id":child.id}),
            json!({"action":"update","id":child.id,"version":1,"title":"Wrong","expected_revision":child.revision}),
            json!({"action":"read","id":child.id,"version":999}),
        ] {
            assert!(WorkflowDraftTool.call(input, &ctx).await.is_err());
        }
        assert_eq!(store.read(&child.id).unwrap().title, "Child");
    }

    #[tokio::test]
    async fn schema_errors_identify_the_field_and_failed_updates_do_not_mutate() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()))
            .with_settings_persistence_path(Some(temp.path().join("owner/settings.json")));
        let tool = WorkflowDraftTool;
        let created = payload(
            &tool
                .call(json!({"action":"create","title":"schema"}), &ctx)
                .await
                .unwrap(),
        );
        let id = &created["id"];
        let revision = &created["revision"];
        for (schema, expected) in [
            (json!("{\"type\":\"object\"}"), "JSON-encoded string"),
            (json!({"type":"invalid"}), "/type"),
        ] {
            let error = tool.call(json!({"action":"update","id":id,"expected_revision":revision,"title":"changed","input_schema":schema}), &ctx).await.unwrap_err().to_string();
            assert!(error.contains("input_schema"), "{error}");
            assert!(error.contains(expected), "{error}");
            let current = payload(
                &tool
                    .call(json!({"action":"read","id":id}), &ctx)
                    .await
                    .unwrap(),
            );
            assert_eq!(current["revision"], *revision);
            assert_eq!(current["title"], "schema");
        }
        for schema in [json!({}), json!({"type":"object"})] {
            let current = payload(
                &tool
                    .call(json!({"action":"read","id":id}), &ctx)
                    .await
                    .unwrap(),
            );
            tool.call(json!({"action":"update","id":id,"expected_revision":current["revision"],"title":"schema","input_schema":schema}), &ctx).await.unwrap();
        }
    }

    #[tokio::test]
    async fn conversation_reads_exact_saved_schema_and_imports_as_new_draft() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()))
            .with_settings_persistence_path(Some(temp.path().join("owner/settings.json")));
        let tool = WorkflowDraftTool;
        let created = payload(
            &tool
                .call(json!({"action":"create","title":"Slides"}), &ctx)
                .await
                .unwrap(),
        );
        let id = created["id"].as_str().unwrap();
        let node = payload(&tool.call(json!({"action":"upsert_node","id":id,"expected_revision":created["revision"],"node":{"id":"A","title":"Slides","prompt":"Create slides"}}), &ctx).await.unwrap());
        let schema =
            json!({"type":"object","required":["topic"],"properties":{"topic":{"type":"string"}}});
        for (field, supplied_schema) in [
            ("input_schema", schema.clone()),
            ("input_schema_json", Value::String(schema.to_string())),
        ] {
            let mut request = json!({"action":"save","id":id,"expected_revision":node["revision"]});
            request[field] = supplied_schema;
            let error = tool.call(request, &ctx).await.unwrap_err();
            assert!(matches!(error, ToolError::InvalidInput(_)));
            assert!(error.to_string().contains("action=update"));
        }
        let draft = payload(
            &tool
                .call(json!({"action":"read","id":id}), &ctx)
                .await
                .unwrap(),
        );
        assert_eq!(draft["revision"], node["revision"]);
        assert!(draft["inputSchema"].is_null());
        let updated = payload(&tool.call(json!({"action":"update","id":id,"expected_revision":node["revision"],"title":"Slides v1","input_schema":schema}), &ctx).await.unwrap());
        let saved = payload(
            &tool
                .call(
                    json!({"action":"save","id":id,"expected_revision":updated["revision"]}),
                    &ctx,
                )
                .await
                .unwrap(),
        );
        tool.call(json!({"action":"update","id":id,"expected_revision":saved["revision"],"title":"New draft","input_schema":{"type":"object"}}), &ctx).await.unwrap();
        let historical = payload(
            &tool
                .call(json!({"action":"read","id":id,"version":1}), &ctx)
                .await
                .unwrap(),
        );
        assert_eq!(historical["title"], "Slides v1");
        assert_eq!(historical["inputSchema"], schema);
        for (args, guidance) in [
            (json!({"action":"read_history","version":1}), "top-level id"),
            (
                json!({"action":"read_history","id":id}),
                "top-level version",
            ),
            (
                json!({"action":"read_history","id":id,"version":1}),
                "Use action=read",
            ),
        ] {
            let error = tool.call(args, &ctx).await.unwrap_err().to_string();
            assert!(error.contains(guidance), "{error}");
        }
        assert!(
            tool.call(json!({"action":"read","id":id,"version":999}), &ctx)
                .await
                .is_err()
        );
        let exported = payload(
            &tool
                .call(json!({"action":"export","id":id,"version":1}), &ctx)
                .await
                .unwrap(),
        );
        let imported = payload(
            &tool
                .call(json!({"action":"import","definition":exported}), &ctx)
                .await
                .unwrap(),
        );
        assert_ne!(imported["id"], id);
        assert_eq!(imported["status"], "draft");
        assert_eq!(imported["inputSchema"], schema);
        ctx.state
            .enter_session_mode_before_first_message(kcoder_state::SessionMode::WorkflowDraft)
            .unwrap();
        ctx.state
            .bind_workflow_definition_before_first_message(id)
            .unwrap();
        assert!(
            tool.call(json!({"action":"import","definition":exported}), &ctx)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn missing_authorized_profile_is_not_replaced_by_home() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()));
        assert!(
            WorkflowDraftTool
                .call(json!({"action":"create","title":"No"}), &ctx)
                .await
                .is_err()
        );
    }
}
