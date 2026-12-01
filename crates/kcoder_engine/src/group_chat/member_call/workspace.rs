//! Dispatch only original builtins through one owned, strict read capability.
use super::{GroupMemberError, gate_allows, observe_gate_denied};
use crate::{
    QueryEngine,
    group_chat::{
        native::{NativeGroupAction, NativeGroupCall},
        office::GroupOfficeReader,
        web::{GroupWebEvidence, canonical_web_input, is_group_web_tool},
    },
    recover_read_lock,
};
use kcoder_config::Settings;
use kcoder_hooks::GatesOnly;
use kcoder_permissions::PermissionEngine;
use kcoder_tools::{
    CoercionOptions, FileReadTool, GlobTool, GrepTool, Tool, ToolContext, ToolError, ToolOutput,
    ToolSource, coerce_input_with_options,
    group_chat::{
        GroupLspTool, WorkspaceIoScope, group_evidence_relative_path, verify_workspace_evidence,
        workspace_read::WorkspaceReadCapability,
    },
    integrations::office::OfficeReadTool,
    normalize_tool_input, validate_input_against_schema,
};
use kcoder_types::group_chat::{
    EvidenceFailureReason as Failure, GroupCallPurpose, GroupEvidenceCheck, UnverifiableEvidence,
    UnverifiedEvidenceRef, VerifiedEvidenceExcerpt,
};
use kcoder_types::integrations::office::OfficeArtifactRef;
use serde_json::{Value, json};
use std::{
    any::TypeId,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{Arc, RwLock},
};
use tokio::time::Instant;

const TOOL_TEXT_BYTES: usize = 64 * 1024;
const TOOL_RESULT_BYTES: usize = 96 * 1024;

pub(super) struct WorkspaceTools {
    tools: Vec<Arc<dyn Tool>>,
    office: Option<Arc<GroupOfficeReader>>,
    web: Option<Arc<GroupWebEvidence>>,
    scope: WorkspaceIoScope,
    inherited_denials: PermissionEngine,
    settings: Arc<RwLock<Settings>>,
    configured_denied_paths: Vec<String>,
}

pub(in crate::group_chat) fn open_group_workspace(
    parent: &QueryEngine,
    protected_directory: &Path,
    additional_denied_paths: &[String],
) -> Result<WorkspaceReadCapability, GroupMemberError> {
    let root = parent.sandbox.workspace_root();
    if root != parent.cwd {
        return Err(GroupMemberError::WorkspacePath);
    }
    let settings = recover_read_lock(&parent.settings, "settings");
    let settings_denied_paths = settings.sandbox.denied_paths.clone();
    let memory_dir = settings
        .memory_dir()
        .map_err(|_| GroupMemberError::WorkspacePath)?;
    let history_dir = settings
        .history_dir()
        .map_err(|_| GroupMemberError::WorkspacePath)?;
    drop(settings);
    let config_dir = Settings::config_dir().map_err(|_| GroupMemberError::WorkspacePath)?;
    let sandbox = parent.sandbox.reanchored_config();
    let mut denied: Vec<_> = sandbox
        .denied_paths
        .into_iter()
        .map(|path| drive_letter_spelling(PathBuf::from(path)))
        .collect();
    // The live settings and the anchored sandbox can contain different snapshots.
    // Preserve both sets of explicit denials at admission.
    denied.extend(
        settings_denied_paths
            .iter()
            .map(|path| drive_letter_spelling(path.into())),
    );
    denied.extend(
        additional_denied_paths
            .iter()
            .map(|path| drive_letter_spelling(path.into())),
    );
    denied.extend([PathBuf::from(".git"), PathBuf::from(".kcoder")]);
    for protected in [
        protected_directory,
        &parent.session_storage_root,
        &config_dir,
        &memory_dir,
        &history_dir,
    ]
    .into_iter()
    .chain(parent.native_settings_source_path().as_deref())
    {
        let absolute =
            std::path::absolute(protected).map_err(|_| GroupMemberError::WorkspacePath)?;
        denied.push(drive_letter_spelling(absolute));
    }
    denied.sort_unstable();
    denied.dedup();
    WorkspaceReadCapability::open(root, &denied).map_err(GroupMemberError::Workspace)
}

/// The read capability binds only drive-letter absolute rules on Windows, while host
/// storage paths often come from `canonicalize` in the verbatim `\\?\C:\` form. Spell an
/// equivalent drive-letter path the way the workspace root is spelled; `dunce` leaves any
/// path it cannot shorten safely unchanged, so such a rule still fails closed. Relative
/// rules and every Unix path are returned unchanged.
fn drive_letter_spelling(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        dunce::simplified(&path).to_path_buf()
    }
    #[cfg(not(windows))]
    {
        path
    }
}

impl WorkspaceTools {
    pub(super) fn prepare(
        parent: &QueryEngine,
        session_directory: &Path,
        purpose: &GroupCallPurpose,
        context: ToolContext,
        office: Option<Arc<GroupOfficeReader>>,
        web: Option<Arc<GroupWebEvidence>>,
        lsp: bool,
    ) -> Result<(ToolContext, Option<Self>), GroupMemberError> {
        // A bid and the host's convergence check judge the record they were given; neither
        // reads the workspace.
        if matches!(
            purpose,
            GroupCallPurpose::FloorBid { .. } | GroupCallPurpose::Converge { .. }
        ) {
            return Ok((context, None));
        }
        let mut tools: Vec<Arc<dyn Tool>> = [
            ("read", TypeId::of::<FileReadTool>()),
            ("glob", TypeId::of::<GlobTool>()),
            ("grep", TypeId::of::<GrepTool>()),
        ]
        .into_iter()
        .filter(|(name, _)| {
            parent
                .group_expert_context
                .as_ref()
                .is_none_or(|expert| expert.allows(name))
        })
        .filter_map(|(name, expected)| {
            let tool = parent.tools.get(name)?;
            (parent.tools.source(name) == Some(&ToolSource::Builtin)
                && tool.as_ref().type_id() == expected)
                .then_some(tool)
        })
        .collect();
        if let Some(reader) = &office {
            tools.push(Arc::new(
                OfficeReadTool::new(reader.clone()).map_err(|_| GroupMemberError::HostPolicy)?,
            ));
        }
        if lsp
            && parent
                .group_expert_context
                .as_ref()
                .is_none_or(|expert| expert.allows("LSP"))
        {
            tools.push(Arc::new(GroupLspTool));
        }
        if let Some(web) = &web {
            tools.extend(web.tools().filter(|tool| {
                parent
                    .group_expert_context
                    .as_ref()
                    .is_none_or(|expert| expert.allows(&tool.name()))
            }));
        }
        if tools.is_empty() {
            return Ok((context, None));
        }

        let configured_denied_paths = recover_read_lock(&parent.settings, "settings")
            .sandbox
            .denied_paths
            .clone();
        let capability = open_group_workspace(parent, session_directory, &configured_denied_paths)?;
        let context = context
            .with_output_limits(TOOL_TEXT_BYTES, TOOL_TEXT_BYTES / 2, TOOL_TEXT_BYTES / 4)
            .with_group_workspace_read(capability);
        let scope = context
            .group_workspace_io_scope()
            .expect("installed scope")
            .clone();
        let workspace = Self {
            tools,
            office,
            web,
            scope,
            inherited_denials: recover_read_lock(&parent.permissions, "permissions").clone(),
            settings: Arc::clone(&parent.settings),
            configured_denied_paths,
        };
        Ok((context, Some(workspace)))
    }

    pub(super) fn bind_native(&self, call: Arc<NativeGroupCall>) {
        if let Some(reader) = &self.office {
            reader.bind_native(call.clone());
        }
        if let Some(web) = &self.web {
            web.bind_native(call);
        }
    }

    pub(super) fn tools(&self) -> impl Iterator<Item = &Arc<dyn Tool>> {
        self.tools.iter()
    }

    pub(super) fn supports_citations(
        &self,
        markdown: &str,
        peers: &std::collections::HashSet<url::Url>,
    ) -> bool {
        self.web
            .as_ref()
            .is_none_or(|web| web.supports_citations(markdown, peers))
    }

    pub(super) fn scope(&self) -> &WorkspaceIoScope {
        &self.scope
    }

    pub(super) async fn call(
        &self,
        name: &str,
        raw: &Value,
        context: &ToolContext,
        permissions: &RwLock<PermissionEngine>,
        native: Option<&NativeGroupCall>,
        gates: Option<&GatesOnly>,
    ) -> ToolOutput {
        let Some(tool) = self.tools.iter().find(|tool| tool.name() == name) else {
            return unavailable_tool();
        };
        let options = {
            let settings = recover_read_lock(&self.settings, "settings");
            if settings.sandbox.denied_paths != self.configured_denied_paths {
                return ToolOutput::error(
                    "Workspace read policy changed. Retry in a new member call.",
                );
            }
            CoercionOptions::from(&settings.tools.coerce)
        };
        let schema = tool.input_schema();
        let mut input = raw.clone();
        normalize_tool_input(name, &mut input);
        let normalized = input.clone();
        coerce_input_with_options(&mut input, &schema, &options);
        let file_inputs = if name == "OfficeRead" {
            let Some(material) = input.get("reference").and_then(|value| {
                let reference: OfficeArtifactRef = serde_json::from_value(value.clone()).ok()?;
                self.office.as_ref()?.material(&reference)
            }) else {
                return ToolOutput::error("GROUP_OFFICE_MATERIAL_UNAVAILABLE");
            };
            let relative = &material.attachment.path;
            let absolute = context.state.cwd().join(relative);
            vec![
                json!({"file_path": relative}),
                json!({"file_path": absolute}),
            ]
        } else if name == "LSP" {
            let Some(path) = GroupLspTool::source_path(&input) else {
                return ToolOutput::error("GROUP_LSP_SOURCE_UNAVAILABLE");
            };
            let relative = path.to_path_buf();
            vec![
                raw.clone(),
                normalized.clone(),
                input.clone(),
                json!({"file_path": context.state.cwd().join(&relative)}),
                json!({"file_path": relative}),
            ]
        } else {
            Vec::new()
        };
        let canonical = is_group_web_tool(tool)
            .then(|| canonical_web_input(name, &input))
            .flatten();
        let denied = || {
            self.is_denied(
                name,
                [raw, &normalized, &input]
                    .into_iter()
                    .chain(canonical.as_ref()),
                permissions,
            ) || self.is_denied("read", &file_inputs, permissions)
        };
        if denied() {
            observe_gate_denied(gates, name, Some(&input), context).await;
            return ToolOutput::error("Workspace tool input denied by the host.");
        }
        if let Err(detail) = validate_input_against_schema(&input, &schema) {
            return bounded(ToolOutput::error(detail));
        }
        let authorized = async || {
            if let Some(call) = native
                && call
                    .authorize(NativeGroupAction::Read {
                        tool,
                        input: &input,
                    })
                    .await
                    .is_err()
            {
                return false;
            }
            !denied()
                && recover_read_lock(&self.settings, "settings")
                    .sandbox
                    .denied_paths
                    == self.configured_denied_paths
        };
        if !authorized().await {
            observe_gate_denied(gates, name, Some(&input), context).await;
            return ToolOutput::error("The member's Native tool authority denied this read.");
        }
        if !gate_allows(gates, name, Some(&input), context).await {
            return ToolOutput::error("A group gate hook denied this read.");
        }
        if gates.is_some() && !authorized().await {
            observe_gate_denied(gates, name, Some(&input), context).await;
            return ToolOutput::error("Workspace tool input denied by the host.");
        }
        let output = match tool.call(input.clone(), context).await {
            Ok(output) => output,
            Err(ToolError::InvalidInput(detail)) => ToolOutput::error(detail),
            Err(ToolError::Execution(code))
                if name == "OfficeRead"
                    && matches!(
                        code.as_str(),
                        "GROUP_OFFICE_MATERIAL_UNAVAILABLE"
                            | "GROUP_OFFICE_MATERIAL_CHANGED"
                            | "GROUP_OFFICE_READ_FAILED"
                            | "GROUP_OFFICE_OUTPUT_WITHHELD"
                    ) =>
            {
                ToolOutput::error(code)
            }
            Err(ToolError::Execution(code))
                if is_group_web_tool(tool)
                    && matches!(
                        code.as_str(),
                        "GROUP_WEB_AUTHORITY_DENIED"
                            | "GROUP_WEB_INPUT_DENIED"
                            | "GROUP_WEB_URL_NOT_ADMITTED"
                            | "GROUP_WEB_OUTPUT_WITHHELD"
                            | "GROUP_WEB_REDIRECT_DENIED"
                            | "GROUP_WEB_TEXT_REQUIRED"
                            | "GROUP_WEB_SEARCH_FAILED"
                            | "GROUP_WEB_HTTP_ERROR"
                    ) =>
            {
                ToolOutput::error(code)
            }
            Err(_) if is_group_web_tool(tool) => ToolOutput::error("GROUP_WEB_REQUEST_FAILED"),
            Err(ToolError::Execution(code))
                if name == "LSP"
                    && matches!(
                        code.as_str(),
                        "GROUP_LSP_SOURCE_UNAVAILABLE"
                            | "GROUP_LSP_DIAGNOSTICS_UNAVAILABLE"
                            | "GROUP_LSP_SOURCE_CHANGED"
                            | "GROUP_LSP_OUTPUT_WITHHELD"
                    ) =>
            {
                ToolOutput::error(code)
            }
            Err(_) => {
                ToolOutput::error("Workspace read failed. Check the path and try a narrower read.")
            }
        };
        let authorized = authorized().await;
        let output = bounded(output);
        if name == "WebSearch"
            && let Some(web) = &self.web
        {
            web.finish_search(authorized && !output.is_error);
        }
        if !authorized {
            observe_gate_denied(gates, name, Some(&input), context).await;
            return ToolOutput::error("The member's Native tool authority denied this result.");
        }
        output
    }

    fn is_denied<'a>(
        &self,
        name: &str,
        inputs: impl IntoIterator<Item = &'a Value>,
        permissions: &RwLock<PermissionEngine>,
    ) -> bool {
        let live = recover_read_lock(permissions, "permissions");
        inputs.into_iter().any(|value| {
            live.is_explicitly_denied(name, value)
                || self.inherited_denials.is_explicitly_denied(name, value)
        })
    }

    pub(super) async fn verify_evidence(
        &self,
        context: &ToolContext,
        permissions: &RwLock<PermissionEngine>,
        reference: &UnverifiedEvidenceRef,
        deadline: Instant,
        native: Option<&NativeGroupCall>,
        gates: Option<&GatesOnly>,
    ) -> GroupEvidenceCheck {
        match self
            .read_evidence(context, permissions, reference, deadline, native, gates)
            .await
        {
            Ok(verified) => GroupEvidenceCheck::Verified(verified),
            Err(reason) => unverified(reference, reason),
        }
    }

    async fn read_evidence(
        &self,
        context: &ToolContext,
        permissions: &RwLock<PermissionEngine>,
        reference: &UnverifiedEvidenceRef,
        deadline: Instant,
        native: Option<&NativeGroupCall>,
        gates: Option<&GatesOnly>,
    ) -> Result<VerifiedEvidenceExcerpt, Failure> {
        let Some(tool) = self.tools.iter().find(|tool| tool.name() == "read") else {
            return Err(Failure::ReadDenied);
        };
        let capability = context.group_workspace_read().ok_or(Failure::ReadDenied)?;
        let relative = group_evidence_relative_path(context, reference)?;
        let canonical = relative.to_path_buf();
        let absolute = capability.root_path().join(&canonical);
        let limit = reference
            .end_line
            .saturating_sub(reference.start_line)
            .saturating_add(1);
        let paths = [
            reference.path.as_str(),
            canonical.to_str().ok_or(Failure::ReadDenied)?,
            absolute.to_str().ok_or(Failure::ReadDenied)?,
        ];
        let inputs = paths.map(|path| {
            json!({
                "file_path": path, "offset": reference.start_line, "limit": limit,
                "format": "numbered", "fresh": true,
            })
        });
        let admitted = || {
            recover_read_lock(&self.settings, "settings")
                .sandbox
                .denied_paths
                == self.configured_denied_paths
                && !self.is_denied("read", &inputs, permissions)
        };
        if !admitted() {
            observe_gate_denied(gates, "read", Some(&inputs[2]), context).await;
            return Err(Failure::ReadDenied);
        }
        let authorized = async || {
            if let Some(call) = native
                && call
                    .authorize(NativeGroupAction::Read {
                        tool,
                        input: &inputs[2],
                    })
                    .await
                    .is_err()
            {
                return false;
            }
            admitted()
        };
        if !authorized().await {
            observe_gate_denied(gates, "read", Some(&inputs[2]), context).await;
            return Err(Failure::ReadDenied);
        }
        if !gate_allows(gates, "read", Some(&inputs[2]), context).await {
            return Err(Failure::ReadDenied);
        }
        if gates.is_some() && !authorized().await {
            observe_gate_denied(gates, "read", Some(&inputs[2]), context).await;
            return Err(Failure::ReadDenied);
        }
        let verified = verify_workspace_evidence(
            context,
            reference.clone(),
            deadline.saturating_duration_since(Instant::now()),
        )
        .await?;
        if !authorized().await {
            observe_gate_denied(gates, "read", Some(&inputs[2]), context).await;
            return Err(Failure::ReadDenied);
        }
        Ok(verified)
    }
}

impl Drop for WorkspaceTools {
    fn drop(&mut self) {
        // The owner may drop the entire run future. The scope survives as long
        // as the host or a running blocking closure still holds it.
        self.scope.close();
    }
}

pub(super) fn unavailable_tool() -> ToolOutput {
    ToolOutput::error("This tool is unavailable in the current phase.")
}

pub(super) fn evidence_denied(reference: &UnverifiedEvidenceRef) -> GroupEvidenceCheck {
    unverified(reference, Failure::ReadDenied)
}

fn unverified(reference: &UnverifiedEvidenceRef, reason: Failure) -> GroupEvidenceCheck {
    GroupEvidenceCheck::Unverifiable(UnverifiableEvidence {
        reference: reference.clone(),
        reason,
    })
}

fn bounded(output: ToolOutput) -> ToolOutput {
    if serde_json::to_writer(ByteLimit(TOOL_RESULT_BYTES), &output.content).is_ok() {
        output
    } else {
        ToolOutput::error("Workspace tool result exceeds the member limit. Use a narrower read.")
    }
}

struct ByteLimit(usize);

impl Write for ByteLimit {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(bytes.len())
            .ok_or_else(|| io::Error::from(io::ErrorKind::WriteZero))?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod drive_letter_tests {
    use super::drive_letter_spelling;
    use std::path::PathBuf;

    #[test]
    fn group_chat_relative_and_unix_rules_keep_their_spelling() {
        for rule in ["secrets", "nested/dir", ".kcoder"] {
            assert_eq!(
                drive_letter_spelling(PathBuf::from(rule)),
                PathBuf::from(rule)
            );
        }
        #[cfg(not(windows))]
        assert_eq!(
            drive_letter_spelling(PathBuf::from("/home/user/.kcoder")),
            PathBuf::from("/home/user/.kcoder")
        );
    }

    #[cfg(windows)]
    #[test]
    fn group_chat_verbatim_storage_paths_bind_as_drive_letter_rules() {
        assert_eq!(
            drive_letter_spelling(PathBuf::from(r"\\?\C:\Users\member\.kcoder")),
            PathBuf::from(r"C:\Users\member\.kcoder")
        );
        assert_eq!(
            drive_letter_spelling(PathBuf::from(r"C:\Users\member\.kcoder")),
            PathBuf::from(r"C:\Users\member\.kcoder")
        );
        // A device or UNC namespace is not rewritten and therefore still rejected.
        for other in [r"\\?\UNC\server\share\dir", r"\\.\pipe\name"] {
            assert_eq!(
                drive_letter_spelling(PathBuf::from(other)),
                PathBuf::from(other)
            );
        }
    }
}
