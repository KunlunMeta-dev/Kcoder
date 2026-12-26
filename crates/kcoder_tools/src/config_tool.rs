use async_trait::async_trait;
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::Value;
use tracing::debug;

use crate::{Tool, ToolContext, ToolError, ToolOutput, clean_schema, parse_input};
use kcoder_config::{
    Settings, dotted_value, remove_dotted_value, set_dotted_value,
    tool_settings::{
        ToolSettingUpdate, is_secret_setting, read_setting_value, redact_config_value_for_display,
        update_setting_value,
    },
    update_settings_file,
};

/// Get or set KCoder configuration settings.
#[derive(Debug, Default)]
pub struct ConfigTool;

const SUPPORTED_CONFIG_SETTINGS: &[&str] = &[
    "model",
    "model_reasoning_effort",
    "permission_mode",
    "permissions.defaultMode",
    "auto_memory_enabled",
    "auto_tool_memory_enabled",
    "goal_enabled",
    "auto_skill_review_enabled",
    "auto_skill_review_interval",
    "history_enabled",
    "history_max_messages",
    "render_markdown",
    "rich_terminal",
    "tui",
    "tui.alternate_screen",
    "code_theme",
    "context_window_tokens",
    "context_system_tokens",
    "context_tools_tokens",
    "context_output_headroom",
    "summary_provider",
    "summary_profile",
    "summary_model",
    "summary_max_tokens",
    "goal_pro",
    "goal_pro.verifier_profile",
    "goal_pro.verifier_provider",
    "goal_pro.verifier_model",
    "goal_pro.verifier_max_turns",
    "goal_pro.completion_rejection_limit",
    "goal_pro.verification",
    "goal_pro.verification.require_tests",
    "goal_pro.verification.require_behavior_delta",
    "goal_pro.verification.minimum_test_scope",
    "goal_pro.verification.require_raw_exit_code",
    "goal_pro.verification.allow_workspace_changes",
    "goal_pro.verification.isolate_environment",
    "goal_pro.verification.allow_dependency_changes",
    "goal_pro.verification.allow_network_only_failures",
    "max_retries",
    "retry_base_delay_ms",
    "tool_timeout_ms",
    "tool_limits",
    "tool_limits.execution_timeout_ms",
    "tool_limits.foreground_budget_ms",
    "tool_limits.foreground_budget_ms.default_ms",
    "tool_limits.foreground_budget_ms.tools",
    "tool_limits.task_output_timeout_ms",
    "tool_limits.task_output_timeout_ms.default_ms",
    "tool_limits.task_output_timeout_ms.min_ms",
    "tool_limits.task_output_timeout_ms.max_ms",
    "default_subagent_max_turns",
    "subagent_max_turns",
    "allowed_tools",
    "denied_tools",
    "permission_rules",
    "permissions.rules",
    "memory_directory",
    "memory.directory",
    "knowledge",
    "knowledge.enabled",
    "knowledge.retrieval_enabled",
    "knowledge.organization_enabled",
    "memory",
    "memory.structured_enabled",
    "memory.session_end_summary_enabled",
    "memory.skip_tools",
    "memory.legacy_prompt_enabled",
    "memory.private_by_default",
    "memory.private_file_paths",
    "memory.private_verification_targets",
    "memory.record_prompt_placeholders",
    "memory.observer_mode",
    "memory.observer_queue_size",
    "memory.observer_model",
    "session_memory",
    "session_memory.enabled",
    "session_memory.update_enabled",
    "session_memory.compact_enabled",
    "session_memory.update_interval_turns",
    "session_memory.init_min_tokens",
    "session_memory.update_min_token_delta",
    "session_memory.tool_call_threshold",
    "session_memory.max_update_messages",
    "session_memory.update_max_tokens",
    "session_memory.compact_min_chars",
    "session_memory.compact_min_recent_tokens",
    "session_memory.compact_max_recent_tokens",
    "session_memory.compact_min_recent_messages",
    "history_directory",
    "history.directory",
    "mcp_servers",
    "tools.profile",
    "tools.luna",
    "tools.luna.allowed",
    "tools.coerce",
    "tools.coerce.semantic_boolean",
    "tools.coerce.semantic_number",
    "tools.coerce.semantic_integer",
    "tools.coerce.stringify_mismatched_scalar",
    "tools.file_edit_tool",
    "tools.defer_extensions",
    "skills",
    "skills.auto_skill_review_enabled",
    "skills.auto_skill_review_interval",
    "skills.auto_skill_review_idle_minutes",
    "skills.auto_curator_enabled",
    "skills.auto_curator_interval_hours",
    "skills.auto_curator_min_idle_hours",
    "skills.stale_after_days",
    "skills.archive_after_days",
    "skills.prune_builtins",
    "skills.trust_external",
    "skills.auto_lessons_learned",
    "skills.external_dirs",
    "skills.guard",
    "skills.guard.enabled",
    "skills.guard.block_high_risk",
    "skills.guard.block_medium_risk_for_community",
];

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ConfigAction {
    /// Read or write a value using the existing omit-value/read convention.
    #[default]
    Value,
    /// Discover the authoritative type, enum, and nested property schema.
    Describe,
    /// List supported tool settings, optionally filtered by setting prefix.
    List,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct ConfigInput {
    #[serde(default)]
    pub action: ConfigAction,
    /// Dotted setting path; optional prefix for list. Required for value/describe.
    #[serde(default)]
    pub setting: String,
    /// New value for action=value. Omit to read. Explicit null clears only a setting that supports clearing; use describe to check the field.
    pub value: Option<Value>,
}

#[async_trait]
impl Tool for ConfigTool {
    fn name(&self) -> String {
        "Config".to_string()
    }

    fn description(&self) -> String {
        concat!(
            "Read or update supported settings for this session's execution target. Start with action=list and an optional setting prefix if the key is unknown. ",
            "Use action=describe with the exact dotted path to check allowed values, object fields and write restrictions. Both discovery actions omit value. ",
            "Permission mode is read-only here. With action=value (default), omit value to read, e.g. {\"setting\":\"model\"}. A write such as {\"setting\":\"render_markdown\",\"value\":true} uses the target's host-authorized user settings path. ",
            "Explicit null clears an optional value only where supported. Use the account's credential UI for secrets. ",
            "tools.profile reports the configured profile; the active registry reflects the session's startup choices. tools.profile and tools.file_edit_tool use startup settings. ",
            "knowledge.retrieval_enabled and knowledge.organization_enabled control independent capabilities and default off. Legacy knowledge.enabled sets both. Change either only on an explicit user request."
        ).into()
    }

    fn input_schema_is_stable(&self) -> bool {
        true
    }

    fn input_schema(&self) -> Value {
        clean_schema(schemars::schema_for!(ConfigInput))
    }

    fn is_read_only(&self) -> bool {
        // The actual read-only status depends on the input; this is the conservative default.
        false
    }

    fn is_concurrency_safe(&self, _input: &Value) -> bool {
        false
    }

    async fn call(&self, input: Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        // `Option<Value>` alone cannot distinguish an omitted field (read) from
        // an explicit JSON null (clear an optional setting). Preserve that
        // distinction before schema-driven deserialization.
        let requested_value = input
            .as_object()
            .and_then(|object| object.get("value"))
            .cloned();
        let input: ConfigInput = parse_input(&input)?;
        let setting = input.setting;
        if requested_value.is_some()
            && matches!(
                canonical_persistence_key(&setting),
                "permission_mode" | "permissions" | "permissions.defaultMode"
            )
        {
            return Ok(ToolOutput::error(
                "Permission mode is user-controlled. Change it from the permission selector or CLI, not the Config tool.",
            ));
        }
        if matches!(input.action, ConfigAction::Value)
            && setting.is_empty()
            && requested_value.is_none()
        {
            return config_discovery(&ConfigAction::List, "");
        }

        if !matches!(input.action, ConfigAction::Value) {
            if requested_value.is_some() {
                return Err(ToolError::InvalidInput(
                    "Config discovery does not accept value".into(),
                ));
            }
            return config_discovery(&input.action, &setting);
        }

        let debug_value = requested_value
            .as_ref()
            .map(|value| redact_config_value_for_display(&setting, value));
        debug!("config tool: setting={} value={:?}", setting, debug_value);

        if requested_value.is_some() && is_secret_setting(&setting) {
            return Ok(secret_setting_write_output(&setting));
        }

        if setting == "tools.profile" && requested_value.is_some() {
            return Ok(ToolOutput::error(
                "tools.profile is startup-only; Config cannot rebuild the running tool registry. Set tools.profile in your settings file, then start a new TUI process or a new Studio conversation. --tool-profile overrides the file setting.",
            ));
        }

        // The file-edit surface is chosen when the session starts and pinned
        // for the engine's lifetime: GET reports the pinned surface (what the
        // model actually sees) and SET is rejected mid-session.
        if setting == "tools.file_edit_tool" {
            let pinned = ctx.file_edit_surface.as_str();
            if requested_value.is_none() {
                return Ok(ToolOutput::text(format!(
                    "tools.file_edit_tool = {pinned} (pinned for this session)"
                )));
            }
            return Ok(ToolOutput::error(format!(
                "tools.file_edit_tool cannot be switched mid-session: this session is pinned \
                 to `{pinned}`. To use the other file-edit tool, set tools.file_edit_tool in \
                 your settings file and start a new session."
            )));
        }

        let runtime_settings = ctx.runtime_settings.as_ref().ok_or_else(|| {
            ToolError::Execution(
                "Config tool is unavailable because the host did not provide runtime settings"
                    .to_string(),
            )
        })?;
        let Some(value) = requested_value else {
            let mut settings = runtime_settings
                .read()
                .map_err(|_| ToolError::Execution("runtime settings lock is poisoned".to_string()))?
                .clone();
            if (setting == "knowledge" || setting.starts_with("knowledge."))
                && let Some(path) = ctx.settings_persistence_path.as_deref()
                && path.is_file()
            {
                let document = kcoder_config::read_settings_file(path)
                    .map_err(|error| ToolError::Execution(error.to_string()))?;
                settings.knowledge = serde_json::from_value(
                    document
                        .get("knowledge")
                        .cloned()
                        .unwrap_or_else(|| serde_json::json!({})),
                )
                .map_err(|error| ToolError::Execution(error.to_string()))?;
            }
            if setting == "tools.profile" {
                return Ok(ToolOutput::text(format!(
                    "tools.profile = {} (configured value, not an inventory of the active registry; startup-only, --tool-profile may override it; start a new TUI process or a new Studio conversation to apply file changes)",
                    settings.tools.profile.as_str(),
                )));
            }
            return get_setting(&setting, &settings);
        };

        let Some(settings_path) = ctx.settings_persistence_path.clone() else {
            return Ok(ToolOutput::error(
                "Configuration write rejected because this host did not provide an explicit user settings path",
            ));
        };
        if let Some(sandbox) = ctx.sandbox.as_deref()
            && let Err(reason) = sandbox.check_path(&settings_path, true)
        {
            return Ok(ToolOutput::error(format!(
                "Configuration write rejected by the active sandbox: {reason}"
            )));
        }

        let order = ctx.settings_persistence_order.as_ref().ok_or_else(|| {
            ToolError::Execution(
                "Config tool cannot write because the host did not provide a settings transaction lock"
                    .to_string(),
            )
        })?;
        let _transaction = order.lock().await;
        let settings = runtime_settings
            .read()
            .map_err(|_| ToolError::Execution("runtime settings lock is poisoned".to_string()))?
            .clone();

        let mut updated_settings = settings;
        if let Some(output) = apply_setting(&setting, &value, &mut updated_settings)? {
            return Ok(output);
        }
        let persistence_key = if setting == "knowledge.enabled" {
            "knowledge"
        } else {
            canonical_persistence_key(&setting)
        };
        let serialized = serde_json::to_value(&updated_settings).map_err(|error| {
            ToolError::Execution(format!("failed to serialize runtime settings: {error}"))
        })?;
        let persisted_value = dotted_value(&serialized, persistence_key)
            .map_err(|error| {
                ToolError::Execution(format!(
                    "failed to resolve configuration field `{persistence_key}`: {error}"
                ))
            })?
            .filter(|value| !value.is_null())
            .cloned();

        let persisted_key = persistence_key.to_string();
        let pause_wiki = matches!(
            setting.as_str(),
            "knowledge" | "knowledge.enabled" | "knowledge.organization_enabled"
        ) && !updated_settings.knowledge.can_organize();
        if pause_wiki
            && let Some(database) = settings_path
                .parent()
                .map(|root| root.join("knowledge/state.sqlite"))
            && database.is_file()
            && let Some(sandbox) = ctx.sandbox.as_deref()
        {
            for path in [
                database.as_path(),
                database.parent().expect("database has parent"),
            ] {
                if let Err(reason) = sandbox.check_path(path, true) {
                    return Ok(ToolOutput::error(format!(
                        "Wiki configuration write rejected by the active sandbox: {reason}"
                    )));
                }
            }
        }
        let pause_error = tokio::task::spawn_blocking(move || {
            update_settings_file(&settings_path, move |document| {
                if let Some(persisted_value) = persisted_value {
                    set_dotted_value(document, &persisted_key, persisted_value)
                } else {
                    remove_dotted_value(document, &persisted_key).map(|_| ())
                }
            })?;
            // Persist disabling first so new requests stop even if catalog cleanup fails.
            Ok::<_, anyhow::Error>(if pause_wiki {
                pause_existing_wiki_jobs(&settings_path)
                    .err()
                    .map(|error| format!("{error:#}"))
            } else {
                None
            })
        })
        .await
        .map_err(|error| {
            ToolError::Execution(format!("configuration persistence task failed: {error}"))
        })?
        .map_err(|error| {
            ToolError::Execution(format!("failed to persist configuration: {error}"))
        })?;

        // Publish the new runtime value only after the disk commit succeeds, so the UI cannot show a change while the file remains stale.
        *runtime_settings
            .write()
            .map_err(|_| ToolError::Execution("runtime settings lock is poisoned".to_string()))? =
            updated_settings.clone();
        if let Some(observer) = &ctx.runtime_settings_observer {
            observer(&updated_settings);
        }

        if let Some(error) = pause_error {
            return Err(ToolError::Execution(format!(
                "Wiki was disabled, but pausing existing jobs failed: {error}"
            )));
        }
        Ok(ToolOutput::text(format!(
            "Set {} to {}",
            setting,
            pretty_json(&redact_config_value_for_display(&setting, &value))
        )))
    }
}

fn pause_existing_wiki_jobs(path: &std::path::Path) -> anyhow::Result<()> {
    use anyhow::Context;
    let parent = path.parent().context("Wiki profile unavailable")?;
    if !parent.join("knowledge/state.sqlite").is_file() {
        return Ok(());
    }
    let profile = parent.canonicalize()?;
    let principal = match std::env::var("KCODER_ACCOUNT_PRINCIPAL_ID") {
        Ok(value) => uuid::Uuid::parse_str(&value)
            .context("invalid host account identity")?
            .to_string(),
        Err(std::env::VarError::NotPresent) => format!("profile:{}", profile.display()),
        Err(error) => return Err(error.into()),
    };
    pause_existing_wiki_jobs_for_principal(&profile, &principal)
}

fn pause_existing_wiki_jobs_for_principal(
    profile: &std::path::Path,
    principal: &str,
) -> anyhow::Result<()> {
    let scope =
        kcoder_knowledge::KnowledgeScope::from_authenticated_host(principal, "execution-host")?;
    let database = profile.join("knowledge/state.sqlite");
    if database.is_file() {
        kcoder_knowledge::KnowledgeCatalog::open(&database)?.pause_all_jobs(&scope)?;
    }
    Ok(())
}

fn config_discovery(action: &ConfigAction, setting: &str) -> Result<ToolOutput, ToolError> {
    let settings: Vec<_> = SUPPORTED_CONFIG_SETTINGS
        .iter()
        .filter(|key| {
            setting.is_empty() || **key == setting || key.starts_with(&format!("{setting}."))
        })
        .copied()
        .collect();
    if matches!(action, ConfigAction::List) {
        return Ok(ToolOutput::text(pretty_json(
            &serde_json::json!({"settings": settings}),
        )));
    }
    if !SUPPORTED_CONFIG_SETTINGS.contains(&setting) {
        return Ok(unknown_setting_output(setting));
    }
    let canonical = canonical_persistence_key(setting);
    let startup_only = setting == "auto_skill_review_enabled";
    let schema = if startup_only {
        Some(
            serde_json::json!({"type":"boolean", "description":"Runtime startup switch, not a persisted settings key. Set with --skill-review when starting KCoder."}),
        )
    } else {
        kcoder_config::settings_schema_for_path(canonical)
    };
    let Some(schema) = schema else {
        return Ok(ToolOutput::error(format!(
            "Schema unavailable for {setting}; no shape has been inferred"
        )));
    };
    Ok(ToolOutput::text(pretty_json(&serde_json::json!({
        "setting": setting, "canonical_setting": canonical, "schema": schema,
        "writable_in_current_session": !startup_only && !matches!(setting, "tools.file_edit_tool" | "tools.profile") && !is_secret_setting(setting),
        "schema_source": if startup_only { "startup_flag" } else { "settings.schema.jsonc" },
        "note": "Schema describes persisted values, not current values. Parent objects may contain fields outside this tool's supported individual paths; writes still undergo runtime validation."
    }))))
}

fn canonical_persistence_key(setting: &str) -> &str {
    match setting {
        "permissions.defaultMode" => "permission_mode",
        "permissions.rules" => "permission_rules",
        "subagent_max_turns" => "default_subagent_max_turns",
        "memory.directory" => "memory_directory",
        "history.directory" => "history_directory",
        _ => setting,
    }
}

fn secret_setting_write_output(setting: &str) -> ToolOutput {
    ToolOutput::error(format!(
        "{} is a secret setting and cannot be written to settings.json. Use an environment variable, CLI argument, or OS keyring instead.",
        setting
    ))
}

fn get_setting(setting: &str, settings: &Settings) -> Result<ToolOutput, ToolError> {
    Ok(match read_setting_value(setting, settings) {
        Some(value) => ToolOutput::text(format!("{} = {}", setting, pretty_json(&value))),
        None => unknown_setting_output(setting),
    })
}

fn apply_setting(
    setting: &str,
    value: &Value,
    settings: &mut Settings,
) -> Result<Option<ToolOutput>, ToolError> {
    let update = update_setting_value(setting, value, settings)
        .map_err(|error| ToolError::InvalidInput(error.0))?;
    Ok(match update {
        ToolSettingUpdate::Applied => None,
        ToolSettingUpdate::Unknown => Some(unknown_setting_output(setting)),
        ToolSettingUpdate::EmptyModel => Some(ToolOutput::error("model cannot be empty")),
        ToolSettingUpdate::SkillReviewStartupOnly => Some(ToolOutput::text(
            "auto_skill_review_enabled is startup-only. Restart KCoder with --skill-review."
                .to_string(),
        )),
    })
}

fn pretty_json(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string())
}

fn supported_settings_list() -> String {
    SUPPORTED_CONFIG_SETTINGS.join(", ")
}

fn unknown_setting_output(setting: &str) -> ToolOutput {
    let quoted_setting = serde_json::to_string(setting).unwrap_or_else(|_| format!("{setting:?}"));
    ToolOutput::error(format!(
        "Unknown setting: {quoted_setting}. Supported settings: {}. To read a \
         setting, omit the value parameter, for example \
         {{\"setting\":\"model\"}}. To write a setting, include value, for \
         example {{\"setting\":\"permissions.defaultMode\",\"value\":\"yolo\"}}.",
        supported_settings_list()
    ))
}

#[cfg(test)]
use kcoder_config::{GoalProSettings, ReasoningEffort, TuiAltScreenMode};

#[cfg(test)]
mod file_edit_tool_tests {
    use super::*;

    #[test]
    fn tools_file_edit_tool_round_trips_through_config_tool() {
        assert!(supported_settings_list().contains("tools.file_edit_tool"));
        let mut settings = Settings::default();
        assert_eq!(
            settings.tools.file_edit_tool,
            kcoder_config::FileEditSurface::Edit
        );

        apply_setting(
            "tools.file_edit_tool",
            &serde_json::json!("apply_patch"),
            &mut settings,
        )
        .expect("valid value should apply");
        assert_eq!(
            settings.tools.file_edit_tool,
            kcoder_config::FileEditSurface::ApplyPatch
        );

        let output = get_setting("tools.file_edit_tool", &settings).expect("readable");
        let rendered = output
            .content
            .iter()
            .filter_map(|block| match block {
                kcoder_types::ContentBlock::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("");
        assert!(rendered.contains("apply_patch"), "rendered: {rendered}");

        assert!(
            apply_setting(
                "tools.file_edit_tool",
                &serde_json::json!("patch"),
                &mut settings
            )
            .is_err(),
            "unknown surface must be rejected"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config_context(
        cwd: &std::path::Path,
        settings: Settings,
        persistence_path: Option<std::path::PathBuf>,
    ) -> ToolContext {
        ToolContext::new(kcoder_state::AppState::new(cwd))
            .with_runtime_settings(std::sync::Arc::new(std::sync::RwLock::new(settings)))
            .with_settings_persistence_path(persistence_path)
            .with_settings_persistence_order(std::sync::Arc::new(tokio::sync::Mutex::new(())))
    }

    #[tokio::test]
    async fn knowledge_config_defaults_discovery_and_persistence() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let context = config_context(dir.path(), Settings::default(), Some(path.clone()));
        let read = ConfigTool
            .call(serde_json::json!({"setting":"knowledge.enabled"}), &context)
            .await
            .unwrap();
        assert!(!read.is_error, "{}", output_text(&read));
        assert_eq!(output_text(&read), "knowledge.enabled = false");
        let object = ConfigTool
            .call(serde_json::json!({"setting":"knowledge"}), &context)
            .await
            .unwrap();
        assert!(output_text(&object).contains("false"));
        assert!(!path.exists());
        let list = config_discovery(&ConfigAction::List, "knowledge").unwrap();
        assert!(output_text(&list).contains("knowledge.enabled"));
        for key in ["knowledge", "knowledge.enabled"] {
            let describe = config_discovery(&ConfigAction::Describe, key).unwrap();
            assert!(!describe.is_error, "{}", output_text(&describe));
            assert!(output_text(&describe).contains("boolean"));
        }
        for (setting, value, expected) in [
            ("knowledge.enabled", serde_json::json!(true), true),
            ("knowledge.enabled", serde_json::json!(false), false),
            ("knowledge", serde_json::json!({"enabled":true}), true),
            ("knowledge", serde_json::json!({"enabled":false}), false),
        ] {
            let output = ConfigTool
                .call(
                    serde_json::json!({"setting":setting,"value":value}),
                    &context,
                )
                .await
                .unwrap();
            assert!(!output.is_error, "{}", output_text(&output));
            let persisted = kcoder_config::read_settings_file(&path).unwrap();
            assert_eq!(persisted["knowledge"]["enabled"], expected);
            assert_eq!(
                context
                    .runtime_settings
                    .as_ref()
                    .unwrap()
                    .read()
                    .unwrap()
                    .knowledge
                    .enabled,
                expected
            );
            assert!(!dir.path().join("knowledge").exists());
        }
    }

    #[tokio::test]
    async fn knowledge_config_rejects_invalid_types_without_persisting() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let context = config_context(dir.path(), Settings::default(), Some(path.clone()));
        for (setting, value) in [
            ("knowledge.enabled", serde_json::json!("true")),
            ("knowledge.enabled", serde_json::json!(1)),
            ("knowledge.enabled", serde_json::json!(null)),
            ("knowledge", serde_json::json!(true)),
            ("knowledge", serde_json::json!({"enabled":"true"})),
            ("knowledge", serde_json::json!({"enabled":1})),
        ] {
            let output = ConfigTool
                .call(
                    serde_json::json!({"setting":setting,"value":value}),
                    &context,
                )
                .await;
            assert!(
                matches!(output, Err(ToolError::InvalidInput(_))),
                "unexpected result: {output:?}"
            );
            assert!(!path.exists());
            assert!(
                !context
                    .runtime_settings
                    .as_ref()
                    .unwrap()
                    .read()
                    .unwrap()
                    .knowledge
                    .enabled
            );
        }
    }

    #[tokio::test]
    async fn knowledge_config_disable_pauses_own_jobs_and_preserves_pages() {
        use kcoder_knowledge::{KnowledgeCatalog, KnowledgeScope};
        use kcoder_types::knowledge::{KnowledgeCitation, KnowledgePageDraft, KnowledgePageKind};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(&path, r#"{"knowledge":{"enabled":true}}"#).unwrap();
        std::fs::create_dir(dir.path().join("knowledge")).unwrap();
        let principal = std::env::var("KCODER_ACCOUNT_PRINCIPAL_ID")
            .map(|value| uuid::Uuid::parse_str(&value).unwrap().to_string())
            .unwrap_or_else(|_| {
                format!("profile:{}", dir.path().canonicalize().unwrap().display())
            });
        let own = KnowledgeScope::from_authenticated_host(&principal, "execution-host").unwrap();
        let other =
            KnowledgeScope::from_authenticated_host("other-user", "execution-host").unwrap();
        let other_target =
            KnowledgeScope::from_authenticated_host(&principal, "other-target").unwrap();
        let mut store = KnowledgeCatalog::open(&dir.path().join("knowledge/state.sqlite")).unwrap();
        let mut fixtures = Vec::new();
        for scope in [&own, &other, &other_target] {
            let library = store.create(scope, "wiki", "Wiki", "").unwrap();
            let source = store
                .import_text(
                    scope,
                    &library.id,
                    "source",
                    "Evidence",
                    "Original evidence",
                )
                .unwrap();
            let page = uuid::Uuid::new_v4().to_string();
            store
                .commit_generated_pages(
                    scope,
                    &library.id,
                    "page",
                    vec![KnowledgePageDraft {
                        page_id: page.clone(),
                        expected_revision: None,
                        title: "Page".into(),
                        kind: KnowledgePageKind::Concept,
                        markdown: "Original evidence".into(),
                        citations: vec![KnowledgeCitation {
                            source_id: source.source_id.clone(),
                            revision_id: source.revision_id.clone(),
                            chunk_id: "chunk-1".into(),
                            quote: "Original evidence".into(),
                        }],
                        related_page_ids: vec![],
                        meta: Default::default(),
                    }],
                )
                .unwrap();
            let mut jobs = Vec::new();
            for key in ["queued", "running"] {
                let job = store
                    .enqueue_ingest(
                        scope,
                        &library.id,
                        key,
                        &source.source_id,
                        &source.revision_id,
                        "recipe",
                        "en",
                    )
                    .unwrap();
                if key == "running" {
                    store
                        .claim_job(scope, &library.id, &job.id)
                        .unwrap()
                        .unwrap();
                }
                jobs.push((job.id, key));
            }
            fixtures.push((library.id, page, jobs));
        }
        let mut settings = Settings::default();
        settings.knowledge.enabled = true;
        let context = config_context(dir.path(), settings, Some(path.clone()));
        let output = ConfigTool
            .call(
                serde_json::json!({"setting":"knowledge.enabled","value":false}),
                &context,
            )
            .await
            .unwrap();
        assert!(!output.is_error, "{}", output_text(&output));
        assert_eq!(
            kcoder_config::read_settings_file(&path).unwrap()["knowledge"]["enabled"],
            false
        );
        for (index, scope) in [&own, &other, &other_target].iter().enumerate() {
            let (library, page, jobs) = &fixtures[index];
            assert_eq!(store.read(scope, library).unwrap().name, "Wiki");
            assert_eq!(
                store
                    .read_page(scope, library, page, None)
                    .unwrap()
                    .draft
                    .markdown,
                "Original evidence"
            );
            for (id, original_status) in jobs {
                assert_eq!(
                    store.read_job(scope, library, id).unwrap().status,
                    if index == 0 {
                        "paused"
                    } else {
                        original_status
                    }
                );
            }
        }
    }

    #[test]
    fn config_tool_schema_is_object() {
        let tool = ConfigTool;
        let schema = tool.input_schema();
        assert_eq!(schema.get("type").unwrap(), "object");
        assert!(
            !schema
                .get("properties")
                .unwrap()
                .as_object()
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn config_tool_exposes_summary_settings() {
        let settings = Settings {
            summary_provider: Some("minimax".to_string()),
            summary_model: Some("summary-small".to_string()),
            summary_max_tokens: 12_345,
            ..Settings::default()
        };

        let provider = get_setting("summary_provider", &settings).unwrap();
        let model = get_setting("summary_model", &settings).unwrap();
        let tokens = get_setting("summary_max_tokens", &settings).unwrap();
        let provider_text = provider
            .content
            .iter()
            .filter_map(|block| match block {
                kcoder_types::ContentBlock::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<String>();
        let model_text = model
            .content
            .iter()
            .filter_map(|block| match block {
                kcoder_types::ContentBlock::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<String>();
        let tokens_text = tokens
            .content
            .iter()
            .filter_map(|block| match block {
                kcoder_types::ContentBlock::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<String>();

        assert!(provider_text.contains("minimax"));
        assert!(model_text.contains("summary-small"));
        assert!(tokens_text.contains("12345"));
    }

    #[test]
    fn config_tool_exposes_goal_pro_verifier_settings() {
        let settings = Settings {
            goal_pro: GoalProSettings {
                verifier_profile: Some("mimo-review".to_string()),
                verifier_provider: Some("minimax".to_string()),
                verifier_model: Some("mimo-v2.5".to_string()),
                verifier_models: Vec::new(),
                verifier_max_turns: 6,
                completion_rejection_limit: 5,
                verification: Default::default(),
                model_escalation: Default::default(),
            },
            ..Settings::default()
        };

        assert!(output_text(&get_setting("goal_pro", &settings).unwrap()).contains("mimo-review"));
        assert!(
            output_text(&get_setting("goal_pro.verifier_provider", &settings).unwrap())
                .contains("minimax")
        );
        assert!(
            output_text(&get_setting("goal_pro.verifier_model", &settings).unwrap())
                .contains("mimo-v2.5")
        );
        assert!(supported_settings_list().contains("goal_pro.verifier_max_turns"));
        assert!(supported_settings_list().contains("goal_pro.completion_rejection_limit"));
        assert!(supported_settings_list().contains("goal_pro.verification.minimum_test_scope"));
        assert!(supported_settings_list().contains("goal_pro.verification.require_behavior_delta"));
        assert!(
            output_text(&get_setting("goal_pro.verification.require_tests", &settings).unwrap())
                .contains("true")
        );
        assert!(
            output_text(&get_setting("goal_pro.completion_rejection_limit", &settings).unwrap())
                .contains('5')
        );
        assert!(
            output_text(
                &get_setting("goal_pro.verification.require_behavior_delta", &settings).unwrap()
            )
            .contains("false")
        );

        let mut updated = Settings::default();
        apply_setting(
            "goal_pro.completion_rejection_limit",
            &serde_json::json!(3),
            &mut updated,
        )
        .unwrap();
        assert_eq!(updated.goal_pro.completion_rejection_limit, 3);
        apply_setting(
            "goal_pro.completion_rejection_limit",
            &serde_json::json!(0),
            &mut updated,
        )
        .unwrap();
        assert_eq!(updated.goal_pro.completion_rejection_limit, 1);
    }

    #[test]
    fn config_tool_exposes_model_reasoning_effort() {
        let settings = Settings {
            model_reasoning_effort: Some(ReasoningEffort::High),
            ..Settings::default()
        };

        let output = get_setting("model_reasoning_effort", &settings).unwrap();
        let text = output_text(&output);

        assert!(text.contains("model_reasoning_effort"));
        assert!(text.contains("high"));
        assert!(supported_settings_list().contains("model_reasoning_effort"));
        assert!(
            output_text(&config_discovery(&ConfigAction::List, "").unwrap())
                .contains("model_reasoning_effort")
        );
    }

    #[test]
    fn config_tool_exposes_goal_enabled() {
        let settings = Settings {
            goal_enabled: false,
            ..Settings::default()
        };

        let output = get_setting("goal_enabled", &settings).unwrap();
        let text = output_text(&output);

        assert!(text.contains("goal_enabled"));
        assert!(text.contains("false"));
        assert!(supported_settings_list().contains("goal_enabled"));
        assert!(
            output_text(&config_discovery(&ConfigAction::List, "").unwrap())
                .contains("goal_enabled")
        );
        let removed_setting = format!("{}_enabled", ["lo", "op"].concat());
        assert!(!supported_settings_list().contains(&removed_setting));
        assert!(
            !output_text(&config_discovery(&ConfigAction::List, "").unwrap())
                .contains(&removed_setting)
        );
    }

    #[test]
    fn config_tool_exposes_session_memory_settings() {
        let settings = Settings {
            session_memory: kcoder_config::SessionMemorySettings {
                enabled: true,
                update_enabled: false,
                compact_enabled: true,
                update_interval_turns: 2,
                init_min_tokens: 10,
                update_min_token_delta: 5,
                tool_call_threshold: 3,
                max_update_messages: 9,
                update_max_tokens: 1234,
                compact_min_chars: 40,
                compact_min_recent_tokens: 100,
                compact_max_recent_tokens: 200,
                compact_min_recent_messages: 3,
            },
            ..Settings::default()
        };

        let all = output_text(&get_setting("session_memory", &settings).unwrap());
        let update_enabled =
            output_text(&get_setting("session_memory.update_enabled", &settings).unwrap());
        let max_tokens =
            output_text(&get_setting("session_memory.update_max_tokens", &settings).unwrap());

        assert!(all.contains("compact_min_recent_tokens"));
        assert!(update_enabled.contains("false"));
        assert!(max_tokens.contains("1234"));
        assert!(supported_settings_list().contains("session_memory.compact_enabled"));
    }

    #[test]
    fn config_tool_exposes_tui_alternate_screen() {
        let settings = Settings {
            tui: kcoder_config::TuiSettings {
                alternate_screen: TuiAltScreenMode::Auto,
                ..kcoder_config::TuiSettings::default()
            },
            ..Settings::default()
        };

        let all = output_text(&get_setting("tui", &settings).unwrap());
        let alternate_screen =
            output_text(&get_setting("tui.alternate_screen", &settings).unwrap());

        assert!(all.contains("alternate_screen"));
        assert!(all.contains("auto"));
        assert!(alternate_screen.contains("tui.alternate_screen"));
        assert!(alternate_screen.contains("auto"));
        assert!(supported_settings_list().contains("tui.alternate_screen"));
        assert!(
            output_text(&config_discovery(&ConfigAction::List, "").unwrap())
                .contains("tui.alternate_screen")
        );
        let mut settings = settings;
        apply_setting(
            "tui.alternate_screen",
            &Value::String("always".to_string()),
            &mut settings,
        )
        .unwrap();
        assert_eq!(settings.tui.alternate_screen, TuiAltScreenMode::Always);
        apply_setting("tui.alternate_screen", &Value::Bool(false), &mut settings).unwrap();
        assert_eq!(settings.tui.alternate_screen, TuiAltScreenMode::Never);
    }

    #[test]
    fn config_tool_exposes_memory_settings() {
        let settings = Settings {
            auto_tool_memory_enabled: false,
            memory: kcoder_config::MemorySettings {
                structured_enabled: false,
                session_end_summary_enabled: false,
                skip_tools: vec!["bash".to_string(), "write".to_string()],
                legacy_prompt_enabled: false,
                private_by_default: true,
                private_file_paths: true,
                private_verification_targets: true,
                record_prompt_placeholders: false,
                observer_mode: kcoder_config::MemoryObserverMode::Model,
                observer_queue_size: 64,
                observer_model: Some("observer-mini".to_string()),
            },
            ..Settings::default()
        };

        let auto_tool = output_text(&get_setting("auto_tool_memory_enabled", &settings).unwrap());
        let memory = output_text(&get_setting("memory", &settings).unwrap());
        let structured = output_text(&get_setting("memory.structured_enabled", &settings).unwrap());
        let skip_tools = output_text(&get_setting("memory.skip_tools", &settings).unwrap());
        let legacy_prompt =
            output_text(&get_setting("memory.legacy_prompt_enabled", &settings).unwrap());
        let private = output_text(&get_setting("memory.private_by_default", &settings).unwrap());
        let private_file_paths =
            output_text(&get_setting("memory.private_file_paths", &settings).unwrap());
        let private_targets =
            output_text(&get_setting("memory.private_verification_targets", &settings).unwrap());
        let prompt_placeholders =
            output_text(&get_setting("memory.record_prompt_placeholders", &settings).unwrap());
        let observer_mode = output_text(&get_setting("memory.observer_mode", &settings).unwrap());
        let observer_queue_size =
            output_text(&get_setting("memory.observer_queue_size", &settings).unwrap());
        let observer_model = output_text(&get_setting("memory.observer_model", &settings).unwrap());

        assert!(auto_tool.contains("auto_tool_memory_enabled"));
        assert!(auto_tool.contains("false"));
        assert!(memory.contains("structured_enabled"));
        assert!(memory.contains("skip_tools"));
        assert!(memory.contains("legacy_prompt_enabled"));
        assert!(memory.contains("private_by_default"));
        assert!(memory.contains("private_file_paths"));
        assert!(memory.contains("private_verification_targets"));
        assert!(memory.contains("record_prompt_placeholders"));
        assert!(memory.contains("observer_mode"));
        assert!(memory.contains("observer_queue_size"));
        assert!(memory.contains("observer_model"));
        assert!(structured.contains("false"));
        assert!(
            output_text(&get_setting("memory.session_end_summary_enabled", &settings).unwrap())
                .contains("false")
        );
        assert!(skip_tools.contains("bash"));
        assert!(skip_tools.contains("write"));
        assert!(legacy_prompt.contains("false"));
        assert!(private.contains("true"));
        assert!(private_file_paths.contains("true"));
        assert!(private_targets.contains("true"));
        assert!(prompt_placeholders.contains("false"));
        assert!(observer_mode.contains("model"));
        assert!(observer_queue_size.contains("64"));
        assert!(observer_model.contains("observer-mini"));
        for key in [
            "auto_tool_memory_enabled",
            "memory",
            "memory.structured_enabled",
            "memory.session_end_summary_enabled",
            "memory.skip_tools",
            "memory.legacy_prompt_enabled",
            "memory.private_by_default",
            "memory.private_file_paths",
            "memory.private_verification_targets",
            "memory.record_prompt_placeholders",
            "memory.observer_mode",
            "memory.observer_queue_size",
            "memory.observer_model",
        ] {
            assert!(supported_settings_list().contains(key), "missing {key}");
            assert!(
                output_text(&config_discovery(&ConfigAction::List, "").unwrap()).contains(key),
                "description missing {key}"
            );
        }
    }

    #[test]
    fn config_tool_exposes_tool_coercion_settings() {
        let settings = Settings::default();

        let output = get_setting("tools.coerce.semantic_boolean", &settings).unwrap();
        let text = output_text(&output);

        assert!(text.contains("tools.coerce.semantic_boolean"));
        assert!(text.contains("true"));
        assert!(supported_settings_list().contains("tools.coerce.semantic_boolean"));
        assert!(
            output_text(&config_discovery(&ConfigAction::List, "").unwrap())
                .contains("tools.coerce")
        );
    }

    #[test]
    fn config_tool_exposes_luna_tool_allowlist() {
        let settings = Settings::default();

        let output = get_setting("tools.luna.allowed", &settings).unwrap();
        let text = output_text(&output);

        assert!(text.contains("tools.luna.allowed"));
        assert!(text.contains("read"));
        assert!(text.contains("grep"));
        assert!(supported_settings_list().contains("tools.luna.allowed"));
        assert!(
            output_text(&config_discovery(&ConfigAction::List, "").unwrap())
                .contains("tools.luna.allowed")
        );
    }

    #[test]
    fn config_tool_exposes_named_tool_limits() {
        let settings = Settings::default();

        let limits = output_text(&get_setting("tool_limits", &settings).unwrap());
        let foreground =
            output_text(&get_setting("tool_limits.foreground_budget_ms", &settings).unwrap());
        let task_output =
            output_text(&get_setting("tool_limits.task_output_timeout_ms", &settings).unwrap());

        assert!(limits.contains("doom_loop"));
        assert!(foreground.contains("default_ms"));
        assert!(task_output.contains("max_ms"));
        for key in [
            "tool_limits",
            "tool_limits.foreground_budget_ms",
            "tool_limits.foreground_budget_ms.tools",
            "tool_limits.task_output_timeout_ms",
            "tool_limits.task_output_timeout_ms.max_ms",
        ] {
            assert!(supported_settings_list().contains(key), "missing {key}");
            assert!(
                output_text(&config_discovery(&ConfigAction::List, "").unwrap()).contains(key),
                "description missing {key}"
            );
        }
    }

    #[test]
    fn config_tool_exposes_auto_lessons_learned_setting() {
        let settings = Settings {
            skills: kcoder_config::SkillsSettings {
                auto_lessons_learned: true,
                ..kcoder_config::SkillsSettings::default()
            },
            ..Settings::default()
        };
        let output = get_setting("skills.auto_lessons_learned", &settings).unwrap();
        let text = output_text(&output);

        assert!(text.contains("skills.auto_lessons_learned"));
        assert!(text.contains("true"));
        assert!(supported_settings_list().contains("skills.auto_lessons_learned"));
        assert!(
            output_text(&config_discovery(&ConfigAction::List, "").unwrap())
                .contains("skills.auto_lessons_learned")
        );
    }

    #[test]
    fn config_tool_exposes_persistent_skill_review_settings() {
        let settings = Settings {
            skills: kcoder_config::SkillsSettings {
                auto_skill_review_enabled: true,
                auto_skill_review_interval: 12,
                auto_skill_review_idle_minutes: 45,
                ..kcoder_config::SkillsSettings::default()
            },
            ..Settings::default()
        };

        let enabled =
            output_text(&get_setting("skills.auto_skill_review_enabled", &settings).unwrap());
        let interval =
            output_text(&get_setting("skills.auto_skill_review_interval", &settings).unwrap());

        assert!(enabled.contains("skills.auto_skill_review_enabled"));
        assert!(enabled.contains("true"));
        assert!(interval.contains("skills.auto_skill_review_interval"));
        assert!(interval.contains("12"));
        assert!(supported_settings_list().contains("skills.auto_skill_review_enabled"));
        assert!(supported_settings_list().contains("skills.auto_skill_review_interval"));
        let idle =
            output_text(&get_setting("skills.auto_skill_review_idle_minutes", &settings).unwrap());
        assert!(idle.contains("45"));
        assert!(supported_settings_list().contains("skills.auto_skill_review_idle_minutes"));
        assert!(
            output_text(&config_discovery(&ConfigAction::List, "").unwrap())
                .contains("skills.auto_skill_review_enabled")
        );
    }

    #[test]
    fn config_tool_exposes_skill_lifecycle_governance_settings() {
        let settings = Settings {
            skills: kcoder_config::SkillsSettings {
                auto_curator_enabled: true,
                auto_curator_interval_hours: 24,
                auto_curator_min_idle_hours: 3,
                stale_after_days: 14,
                archive_after_days: 45,
                prune_builtins: true,
                trust_external: true,
                external_dirs: vec![std::path::PathBuf::from("/team/skills")],
                guard: kcoder_config::SkillGuardSettings {
                    enabled: true,
                    block_high_risk: true,
                    block_medium_risk_for_community: false,
                },
                ..kcoder_config::SkillsSettings::default()
            },
            ..Settings::default()
        };

        let enabled = output_text(&get_setting("skills.auto_curator_enabled", &settings).unwrap());
        let interval =
            output_text(&get_setting("skills.auto_curator_interval_hours", &settings).unwrap());
        let min_idle =
            output_text(&get_setting("skills.auto_curator_min_idle_hours", &settings).unwrap());
        let stale = output_text(&get_setting("skills.stale_after_days", &settings).unwrap());
        let archive = output_text(&get_setting("skills.archive_after_days", &settings).unwrap());
        let prune = output_text(&get_setting("skills.prune_builtins", &settings).unwrap());
        let trust = output_text(&get_setting("skills.trust_external", &settings).unwrap());
        let dirs = output_text(&get_setting("skills.external_dirs", &settings).unwrap());
        let guard = output_text(
            &get_setting("skills.guard.block_medium_risk_for_community", &settings).unwrap(),
        );

        assert!(enabled.contains("skills.auto_curator_enabled"));
        assert!(enabled.contains("true"));
        assert!(interval.contains("24"));
        assert!(min_idle.contains("3"));
        assert!(stale.contains("14"));
        assert!(archive.contains("45"));
        assert!(prune.contains("true"));
        assert!(trust.contains("true"));
        assert!(dirs.contains("/team/skills"));
        assert!(guard.contains("false"));
        for key in [
            "skills.auto_curator_enabled",
            "skills.auto_curator_interval_hours",
            "skills.auto_curator_min_idle_hours",
            "skills.stale_after_days",
            "skills.archive_after_days",
            "skills.prune_builtins",
            "skills.trust_external",
            "skills.external_dirs",
            "skills.guard",
            "skills.guard.enabled",
            "skills.guard.block_high_risk",
            "skills.guard.block_medium_risk_for_community",
        ] {
            assert!(supported_settings_list().contains(key), "missing {key}");
            assert!(
                output_text(&config_discovery(&ConfigAction::List, "").unwrap()).contains(key),
                "description missing {key}"
            );
        }
    }

    #[test]
    fn config_tool_unknown_setting_reports_supported_keys() {
        let settings = Settings::default();
        let output = get_setting("theme", &settings).unwrap();
        let text = output
            .content
            .iter()
            .filter_map(|block| match block {
                kcoder_types::ContentBlock::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<String>();

        assert!(output.is_error);
        assert!(text.contains("Unknown setting"));
        assert!(text.contains("model"));
        assert!(text.contains("permissions.defaultMode"));
        assert!(text.contains(r#"{"setting":"model"}"#));
    }

    #[test]
    fn config_tool_description_lists_supported_shape() {
        let description = ConfigTool.description();

        assert!(description.contains(r#"{"setting":"model"}"#));
        assert!(description.contains(r#"{"setting":"render_markdown","value":true}"#));
        assert!(description.contains("action=describe"));
        assert!(description.contains("omit value to read"));
        assert!(description.contains("Explicit null clears an optional value"));
    }

    #[test]
    fn secret_settings_are_detected() {
        assert!(is_secret_setting("api_key"));
        assert!(is_secret_setting("openai_api_key"));
        assert!(is_secret_setting("anthropic.api-key"));
        assert!(!is_secret_setting("openai_base_url"));
        assert!(!is_secret_setting("mcp_servers"));
    }

    #[test]
    fn config_tool_rejects_secret_setting_writes() {
        let output = secret_setting_write_output("openai_api_key");
        let text = output
            .content
            .iter()
            .filter_map(|block| match block {
                kcoder_types::ContentBlock::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<String>();

        assert!(output.is_error);
        assert!(text.contains("secret setting"));
        assert!(text.contains("environment variable"));
    }

    #[tokio::test]
    async fn config_tool_rejects_persistent_writes_outside_active_sandbox() {
        let workspace = tempfile::tempdir().unwrap();
        let user = tempfile::tempdir().unwrap();
        let settings_path = user.path().join("settings.json");
        let sandbox = crate::Sandbox::new(
            workspace.path(),
            kcoder_types::SandboxConfig {
                enabled: true,
                allowed_paths: vec![workspace.path().display().to_string()],
                ..Default::default()
            },
        );
        let context = config_context(
            workspace.path(),
            Settings::default(),
            Some(settings_path.clone()),
        )
        .with_sandbox(std::sync::Arc::new(sandbox));

        let output = ConfigTool
            .call(
                serde_json::json!({
                    "setting": "goal_pro.verifier_max_turns",
                    "value": 999
                }),
                &context,
            )
            .await
            .unwrap();
        let text = output_text(&output);

        assert!(output.is_error, "{text}");
        assert!(text.contains("Configuration write rejected"), "{text}");
        assert!(text.contains("sandbox"), "{text}");
        assert!(!settings_path.exists());
    }

    #[tokio::test]
    async fn config_tool_rejects_writes_without_explicit_user_path() {
        let workspace = tempfile::tempdir().unwrap();
        let context = config_context(workspace.path(), Settings::default(), None);

        let output = ConfigTool
            .call(
                serde_json::json!({"setting": "render_markdown", "value": false}),
                &context,
            )
            .await
            .unwrap();
        let text = output_text(&output);

        assert!(output.is_error, "{text}");
        assert!(text.contains("explicit user settings path"), "{text}");
        assert!(
            context
                .runtime_settings
                .as_ref()
                .unwrap()
                .read()
                .unwrap()
                .render_markdown
        );
        assert!(!workspace.path().join("settings.json").exists());
        assert!(
            !workspace
                .path()
                .join(".config/kcoder/settings.json")
                .exists()
        );
    }

    #[tokio::test]
    async fn config_tool_reads_runtime_settings_and_persists_only_changed_user_field() {
        let workspace = tempfile::tempdir().unwrap();
        let user = tempfile::tempdir().unwrap();
        let settings_path = user.path().join("settings.json");
        std::fs::write(
            &settings_path,
            r#"{
  "goal_pro": { "verifier_max_turns": 16 }
}"#,
        )
        .unwrap();

        // Simulate a merged project-layer value of 99; the user layer must retain its explicitly declared 16.
        let mut effective = Settings::default();
        effective.goal_pro.verifier_max_turns = 99;
        effective.model = "project-only-model".to_string();
        effective.render_markdown = true;
        let context = config_context(workspace.path(), effective, Some(settings_path.clone()));

        let read = ConfigTool
            .call(
                serde_json::json!({"setting": "goal_pro.verifier_max_turns"}),
                &context,
            )
            .await
            .unwrap();
        assert!(output_text(&read).contains("99"));

        let write = ConfigTool
            .call(
                serde_json::json!({"setting": "render_markdown", "value": false}),
                &context,
            )
            .await
            .unwrap();
        assert!(!write.is_error, "{}", output_text(&write));

        let document: Value =
            serde_json::from_str(&std::fs::read_to_string(&settings_path).unwrap()).unwrap();
        assert_eq!(document["goal_pro"]["verifier_max_turns"], 16);
        assert_eq!(document["render_markdown"], false);
        assert!(document.get("model").is_none());
        assert!(document.get("permission_mode").is_none());

        let runtime = context.runtime_settings.as_ref().unwrap().read().unwrap();
        assert_eq!(runtime.goal_pro.verifier_max_turns, 99);
        assert!(!runtime.render_markdown);
    }

    #[tokio::test]
    async fn config_tool_persists_goal_pro_completion_rejection_limit() {
        let workspace = tempfile::tempdir().unwrap();
        let user = tempfile::tempdir().unwrap();
        let settings_path = user.path().join("settings.json");
        std::fs::write(&settings_path, "{}").unwrap();
        let context = config_context(
            workspace.path(),
            Settings::default(),
            Some(settings_path.clone()),
        );

        for (input, expected) in [(3, 3), (0, 1)] {
            let output = ConfigTool
                .call(
                    serde_json::json!({
                        "setting": "goal_pro.completion_rejection_limit",
                        "value": input
                    }),
                    &context,
                )
                .await
                .unwrap();
            assert!(!output.is_error, "{}", output_text(&output));

            let document: Value =
                serde_json::from_str(&std::fs::read_to_string(&settings_path).unwrap()).unwrap();
            assert_eq!(document["goal_pro"]["completion_rejection_limit"], expected);
            assert_eq!(
                context
                    .runtime_settings
                    .as_ref()
                    .unwrap()
                    .read()
                    .unwrap()
                    .goal_pro
                    .completion_rejection_limit,
                expected
            );
        }
    }

    #[tokio::test]
    async fn config_tool_clears_optional_user_field_without_materializing_effective_settings() {
        let workspace = tempfile::tempdir().unwrap();
        let user = tempfile::tempdir().unwrap();
        let settings_path = user.path().join("settings.json");
        std::fs::write(
            &settings_path,
            r#"{
  "goal_pro": { "verifier_max_turns": 16 },
  "model_reasoning_effort": "high"
}"#,
        )
        .unwrap();
        let effective = Settings {
            model_reasoning_effort: Some(ReasoningEffort::High),
            model: "project-only-model".to_string(),
            ..Settings::default()
        };
        let context = config_context(workspace.path(), effective, Some(settings_path.clone()));

        let read = ConfigTool
            .call(
                serde_json::json!({"setting": "model_reasoning_effort"}),
                &context,
            )
            .await
            .unwrap();
        assert!(output_text(&read).contains("high"));
        assert_eq!(
            serde_json::from_str::<Value>(&std::fs::read_to_string(&settings_path).unwrap())
                .unwrap()["model_reasoning_effort"],
            "high"
        );

        let output = ConfigTool
            .call(
                serde_json::json!({"setting": "model_reasoning_effort", "value": null}),
                &context,
            )
            .await
            .unwrap();
        assert!(!output.is_error, "{}", output_text(&output));

        let document: Value =
            serde_json::from_str(&std::fs::read_to_string(&settings_path).unwrap()).unwrap();
        assert!(document.get("model_reasoning_effort").is_none());
        assert_eq!(document["goal_pro"]["verifier_max_turns"], 16);
        assert!(document.get("model").is_none());
        assert!(
            context
                .runtime_settings
                .as_ref()
                .unwrap()
                .read()
                .unwrap()
                .model_reasoning_effort
                .is_none()
        );
    }

    #[tokio::test]
    async fn config_tool_serializes_concurrent_runtime_updates_and_refreshes_observer() {
        let workspace = tempfile::tempdir().unwrap();
        let user = tempfile::tempdir().unwrap();
        let settings_path = user.path().join("settings.json");
        let observed = std::sync::Arc::new(std::sync::RwLock::new(Settings::default()));
        let context = config_context(
            workspace.path(),
            Settings::default(),
            Some(settings_path.clone()),
        )
        .with_runtime_settings_observer({
            let observed = std::sync::Arc::clone(&observed);
            std::sync::Arc::new(move |settings| {
                *observed.write().unwrap() = settings.clone();
            })
        });

        let first_context = context.clone();
        let second_context = context.clone();
        let (first, second) = tokio::join!(
            ConfigTool.call(
                serde_json::json!({"setting": "render_markdown", "value": false}),
                &first_context,
            ),
            ConfigTool.call(
                serde_json::json!({"setting": "allowed_tools", "value": ["write"]}),
                &second_context,
            )
        );
        assert!(!first.unwrap().is_error);
        assert!(!second.unwrap().is_error);

        let runtime = context.runtime_settings.as_ref().unwrap().read().unwrap();
        assert!(!runtime.render_markdown);
        assert_eq!(runtime.allowed_tools, vec!["write"]);
        let observed = observed.read().unwrap();
        assert!(!observed.render_markdown);
        assert_eq!(observed.allowed_tools, vec!["write"]);
        let document: Value =
            serde_json::from_str(&std::fs::read_to_string(settings_path).unwrap()).unwrap();
        assert_eq!(document["render_markdown"], false);
        assert_eq!(document["allowed_tools"], serde_json::json!(["write"]));
    }

    #[test]
    fn mcp_server_env_secrets_are_redacted_on_read() {
        let settings = Settings {
            mcp_servers: vec![kcoder_types::McpServerConfig {
                name: "internal".to_string(),
                transport: "stdio".to_string(),
                command: "mcp-server".to_string(),
                args: vec![],
                url: String::new(),
                env: [
                    ("OPENAI_API_KEY".to_string(), "sk-secret-value".to_string()),
                    ("PUBLIC_FLAG".to_string(), "visible".to_string()),
                ]
                .into_iter()
                .collect(),
                headers: std::collections::HashMap::new(),
                policy: Default::default(),
            }],
            ..Settings::default()
        };

        let output = get_setting("mcp_servers", &settings).unwrap();
        let text = output_text(&output);

        assert!(text.contains("OPENAI_API_KEY"));
        assert!(text.contains("[redacted]"));
        assert!(text.contains("PUBLIC_FLAG"));
        assert!(text.contains("visible"));
        assert!(!text.contains("sk-secret-value"));
    }

    #[test]
    fn mcp_server_env_secrets_are_redacted_in_write_echo() {
        let value = serde_json::json!([
            {
                "name": "internal",
                "transport": "stdio",
                "command": "mcp-server",
                "env": {
                    "AUTHORIZATION": "Bearer secret-token",
                    "ACCESS_TOKEN": "token-value",
                    "PUBLIC_FLAG": "visible"
                }
            }
        ]);

        let redacted = redact_config_value_for_display("mcp_servers", &value);
        let text = pretty_json(&redacted);

        assert!(text.contains("AUTHORIZATION"));
        assert!(text.contains("ACCESS_TOKEN"));
        assert!(text.contains("[redacted]"));
        assert!(text.contains("PUBLIC_FLAG"));
        assert!(text.contains("visible"));
        assert!(!text.contains("Bearer secret-token"));
        assert!(!text.contains("token-value"));
    }

    #[test]
    fn mcp_server_header_secrets_are_redacted_on_read() {
        // Redact sensitive keys in HTTP transport headers such as Authorization through the same general path as env.
        let settings = Settings {
            mcp_servers: vec![kcoder_types::McpServerConfig {
                name: "remote".to_string(),
                transport: "http".to_string(),
                command: String::new(),
                args: vec![],
                url: "https://example.com/mcp".to_string(),
                env: std::collections::HashMap::new(),
                headers: [(
                    "Authorization".to_string(),
                    "Bearer secret-token".to_string(),
                )]
                .into_iter()
                .collect(),
                policy: Default::default(),
            }],
            ..Settings::default()
        };

        let output = get_setting("mcp_servers", &settings).unwrap();
        let text = output_text(&output);

        assert!(text.contains("Authorization"));
        assert!(text.contains("[redacted]"));
        assert!(!text.contains("secret-token"));
    }

    fn output_text(output: &ToolOutput) -> String {
        output
            .content
            .iter()
            .filter_map(|block| match block {
                kcoder_types::ContentBlock::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<String>()
    }

    #[tokio::test]
    async fn tools_profile_is_discoverable_but_startup_only_and_never_written() {
        let workspace = tempfile::tempdir().unwrap();
        let mut settings = Settings::default();
        settings.tools.profile = kcoder_config::ToolProfile::Core;
        let path = workspace.path().join("settings.json");
        std::fs::write(&path, r#"{"tools":{"profile":"core"}}"#).unwrap();
        let context = config_context(workspace.path(), settings, Some(path));
        let before = std::fs::read(context.settings_persistence_path.as_ref().unwrap()).ok();
        let description = ConfigTool
            .call(
                serde_json::json!({"action":"describe","setting":"tools.profile"}),
                &context,
            )
            .await
            .unwrap();
        let described: Value = serde_json::from_str(&output_text(&description)).unwrap();
        assert_eq!(
            described["schema"]["enum"],
            serde_json::json!(["full", "core", "nano", "none"])
        );
        assert_eq!(described["writable_in_current_session"], false);
        let read = ConfigTool
            .call(serde_json::json!({"setting":"tools.profile"}), &context)
            .await
            .unwrap();
        assert!(output_text(&read).contains("core"));
        assert!(output_text(&read).contains("configured value"));
        let result = ConfigTool
            .call(
                serde_json::json!({"setting":"tools.profile","value":"full"}),
                &context,
            )
            .await
            .unwrap();
        assert!(result.is_error);
        assert!(output_text(&result).contains("startup-only"));
        assert_eq!(
            context
                .runtime_settings
                .as_ref()
                .unwrap()
                .read()
                .unwrap()
                .tools
                .profile,
            kcoder_config::ToolProfile::Core
        );
        assert_eq!(
            std::fs::read(context.settings_persistence_path.as_ref().unwrap()).ok(),
            before
        );
    }

    #[tokio::test]
    async fn config_tool_rejects_mid_session_file_edit_tool_switches() {
        let workspace = tempfile::tempdir().unwrap();
        let mut settings = Settings::default();
        settings.tools.file_edit_tool = kcoder_config::FileEditSurface::ApplyPatch;
        let context = config_context(workspace.path(), settings, None)
            .with_file_edit_surface(kcoder_config::FileEditSurface::ApplyPatch);

        let output = ConfigTool
            .call(
                serde_json::json!({
                    "setting": "tools.file_edit_tool",
                    "value": "edit"
                }),
                &context,
            )
            .await
            .unwrap();
        let text = output_text(&output);

        assert!(output.is_error, "{text}");
        assert!(text.contains("cannot be switched mid-session"), "{text}");
        assert!(text.contains("apply_patch"), "{text}");
        let live = context
            .runtime_settings
            .as_ref()
            .unwrap()
            .read()
            .unwrap()
            .tools
            .file_edit_tool;
        assert_eq!(
            live,
            kcoder_config::FileEditSurface::ApplyPatch,
            "the live setting must stay untouched"
        );
    }

    #[tokio::test]
    async fn config_tool_reports_the_pinned_file_edit_surface() {
        let workspace = tempfile::tempdir().unwrap();
        let mut settings = Settings::default();
        settings.tools.file_edit_tool = kcoder_config::FileEditSurface::Edit;
        // The session pin says apply_patch even though the live setting says
        // edit; GET must report what the model actually sees.
        let context = config_context(workspace.path(), settings, None)
            .with_file_edit_surface(kcoder_config::FileEditSurface::ApplyPatch);

        let output = ConfigTool
            .call(
                serde_json::json!({ "setting": "tools.file_edit_tool" }),
                &context,
            )
            .await
            .unwrap();
        let text = output_text(&output);

        assert!(!output.is_error, "{text}");
        assert!(text.contains("apply_patch"), "{text}");
    }
}

#[cfg(test)]
mod discovery_tests {
    use super::*;
    fn json(output: ToolOutput) -> Value {
        let text = output
            .content
            .iter()
            .filter_map(|b| {
                if let kcoder_types::ContentBlock::Text { text } = b {
                    Some(text.as_str())
                } else {
                    None
                }
            })
            .collect::<String>();
        serde_json::from_str(&text).unwrap()
    }
    #[tokio::test]
    async fn settings_skill_discovery_examples_use_the_real_read_only_contract() {
        let entry = include_str!("../../kcoder_skills/src/assets/builtin/kcoder-settings/SKILL.md");
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path())).with_runtime_settings(
            std::sync::Arc::new(std::sync::RwLock::new(Settings::default())),
        );
        let before = std::fs::read_dir(temp.path()).unwrap().count();
        let mut count = 0;
        for block in entry.split("```json\n").skip(1) {
            let request: Value = serde_json::from_str(block.split("```").next().unwrap()).unwrap();
            assert!(
                request.get("value").is_none(),
                "entry examples must not mutate configuration"
            );
            let result = ConfigTool.call(request, &ctx).await.unwrap();
            assert!(!result.is_error, "{result:?}");
            count += 1;
        }
        assert_eq!(count, 3);
        assert_eq!(std::fs::read_dir(temp.path()).unwrap().count(), before);
    }

    #[test]
    fn discovers_enums_and_nested_shapes_without_runtime_settings() {
        let permission =
            json(config_discovery(&ConfigAction::Describe, "permissions.defaultMode").unwrap());
        assert_eq!(permission["canonical_setting"], "permission_mode");
        assert!(
            permission["schema"]["enum"]
                .as_array()
                .unwrap()
                .contains(&serde_json::json!("ask"))
        );
        let verification =
            json(config_discovery(&ConfigAction::Describe, "goal_pro.verification").unwrap());
        assert_eq!(
            verification["schema"]["properties"]["require_tests"]["type"],
            "boolean"
        );
        assert!(verification["schema"]["properties"]["minimum_test_scope"].is_object());
        let pinned =
            json(config_discovery(&ConfigAction::Describe, "tools.file_edit_tool").unwrap());
        assert_eq!(pinned["writable_in_current_session"], false);
    }
    #[test]
    fn every_supported_setting_is_describable() {
        for setting in SUPPORTED_CONFIG_SETTINGS {
            let result = config_discovery(&ConfigAction::Describe, setting).unwrap();
            assert!(!result.is_error, "{setting}");
            assert!(json(result)["schema"].is_object(), "{setting}");
        }
    }
    #[tokio::test]
    async fn discovery_works_without_runtime_or_mutation_access() {
        let temp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()));
        let listed = ConfigTool.call(serde_json::json!({}), &ctx).await.unwrap();
        assert!(json(listed)["settings"].as_array().unwrap().len() > 10);
        let result = ConfigTool
            .call(
                serde_json::json!({"action":"describe","setting":"permission_mode"}),
                &ctx,
            )
            .await
            .unwrap();
        assert!(json(result)["schema"]["enum"].is_array());
        assert!(matches!(
            ConfigTool
                .call(serde_json::json!({"action":"list","value":true}), &ctx)
                .await,
            Err(ToolError::InvalidInput(_))
        ));
    }
    #[test]
    fn lists_only_supported_paths_and_rejects_unknown_descriptions() {
        let result = json(config_discovery(&ConfigAction::List, "goal_pro.verification").unwrap());
        assert!(
            result["settings"]
                .as_array()
                .unwrap()
                .iter()
                .all(|s| s.as_str().unwrap().starts_with("goal_pro.verification"))
        );
        assert!(
            config_discovery(&ConfigAction::Describe, "providers.arbitrary.password")
                .unwrap()
                .is_error
        );
    }
}
