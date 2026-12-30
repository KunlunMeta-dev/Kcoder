//! `settings/evolution/read|save`: the user-level `evolution` block only.
//!
//! The revision is the SHA-256 of the persisted user block, so any other
//! writer of `evolution` (another client, a manual edit) invalidates it.
//! Project and local layers are never read or written here.

use crate::app_server::private_files::hex_sha256;
use kcoder_app_protocol::evolution::{
    EvolutionSettings, EvolutionSettingsReadResult, EvolutionSettingsSaveParams,
};
use kcoder_tools::evolution_service::EvolutionServiceError;
use serde_json::{Value, json};
use std::path::Path;

const FIELD: &str = "evolution";

#[derive(Debug)]
struct RevisionConflict;
impl std::fmt::Display for RevisionConflict {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("evolution settings changed; reload before saving")
    }
}
impl std::error::Error for RevisionConflict {}

#[derive(Debug)]
struct InvalidSettings(String);
impl std::fmt::Display for InvalidSettings {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}
impl std::error::Error for InvalidSettings {}

/// Preserve opt-ins and settings unknown to an older Studio client.
fn checked_block(mut incoming: Value, stored: Option<&Value>) -> Result<Value, InvalidSettings> {
    for field in ["eval", "daily_review_enabled"] {
        if incoming.get(field).is_none()
            && let Some(previous) = stored.and_then(|v| v.get(field))
        {
            incoming[field] = previous.clone();
        }
    }
    let typed: kcoder_config::EvolutionSettings = serde_json::from_value(incoming)
        .map_err(|error| InvalidSettings(format!("invalid evolution settings: {error}")))?;
    typed
        .validate()
        .map_err(|error| InvalidSettings(error.to_string()))?;
    serde_json::to_value(&typed).map_err(|error| InvalidSettings(error.to_string()))
}

fn block(document: &Value) -> Value {
    document.get(FIELD).cloned().unwrap_or_else(|| json!({}))
}

fn revision(block: &Value) -> Result<String, EvolutionServiceError> {
    // The JSONC writer preserves existing field positions. A newly added
    // property may land in a different position than in the typed document.
    let mut canonical = block.clone();
    canonical.sort_all_objects();
    Ok(hex_sha256(
        &serde_json::to_vec(&canonical).map_err(anyhow::Error::from)?,
    ))
}

fn invalid(message: impl Into<String>) -> EvolutionServiceError {
    EvolutionServiceError::new("evolution_invalid_params", message)
}

/// Resolve the stored block with typed defaults and mirror it on the wire.
fn project(block: &Value) -> Result<(EvolutionSettings, bool), EvolutionServiceError> {
    let mut document = json!({ "evolution": block });
    kcoder_config::normalize_legacy_settings_document(&mut document);
    let typed: kcoder_config::EvolutionSettings = serde_json::from_value(document[FIELD].take())
        .map_err(|error| invalid(format!("stored evolution settings are invalid: {error}")))?;
    typed
        .validate()
        .map_err(|error| invalid(error.to_string()))?;
    let daily = typed.daily_review_enabled;
    let mut wire = serde_json::to_value(typed).map_err(anyhow::Error::from)?;
    // Keep the v1 wire shape usable by older clients.
    if let Some(fields) = wire.as_object_mut() {
        fields.remove("distill_preset_version");
        fields.remove("daily_review_enabled");
    }
    serde_json::from_value(wire)
        .map(|settings| (settings, daily))
        .map_err(|error| invalid(format!("evolution settings cannot be projected: {error}")))
}

fn result(document: &Value) -> Result<EvolutionSettingsReadResult, EvolutionServiceError> {
    let block = block(document);
    let (settings, daily) = project(&block)?;
    Ok(EvolutionSettingsReadResult {
        settings,
        daily_review_enabled: Some(daily),
        revision: revision(&block)?,
    })
}

pub(super) fn read(path: &Path) -> Result<EvolutionSettingsReadResult, EvolutionServiceError> {
    let document = kcoder_config::read_settings_file_if_present(path)?.unwrap_or_else(|| json!({}));
    result(&document)
}

pub(super) fn save(
    path: &Path,
    params: EvolutionSettingsSaveParams,
) -> Result<EvolutionSettingsReadResult, EvolutionServiceError> {
    let mut incoming = serde_json::to_value(&params.settings).map_err(anyhow::Error::from)?;
    if let Some(enabled) = params.daily_review_enabled {
        incoming["daily_review_enabled"] = json!(enabled);
    }
    // Reject an invalid document before touching the file.
    checked_block(incoming.clone(), None).map_err(|error| invalid(error.0))?;
    let expected = params.expected_revision;
    let document = kcoder_config::update_settings_file(path, |document| {
        let stored = block(document);
        if revision(&stored).map_err(|error| anyhow::anyhow!(error.message))? != expected {
            return Err(RevisionConflict.into());
        }
        let value = checked_block(incoming.clone(), Some(&stored))?;
        kcoder_config::set_dotted_value(document, FIELD, value)
    })
    .map_err(|error| {
        if error.downcast_ref::<RevisionConflict>().is_some() {
            EvolutionServiceError::new("evolution_revision_conflict", error.to_string())
        } else if let Some(invalid_settings) = error.downcast_ref::<InvalidSettings>() {
            invalid(invalid_settings.0.clone())
        } else {
            EvolutionServiceError::from(error)
        }
    })?;
    result(&document)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_high_reads_as_five_and_new_standard_stays_ten_after_reopening() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("settings.json");
        let mut original = json!({"evolution":kcoder_config::EvolutionSettings::default()});
        original["evolution"]
            .as_object_mut()
            .unwrap()
            .remove("daily_review_enabled");
        original["evolution"]
            .as_object_mut()
            .unwrap()
            .remove("distill_preset_version");
        original["evolution"]["enabled"] = json!(true);
        std::fs::write(&path, original.to_string()).unwrap();
        let snapshot = read(&path).unwrap();
        assert_eq!(snapshot.settings.distill_min_usages, 5);
        assert_eq!(snapshot.revision, revision(&original["evolution"]).unwrap());
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            original.to_string()
        );
        let mut settings = snapshot.settings;
        for threshold in [10, 20, 5, 12] {
            settings.distill_min_usages = threshold;
            let saved = save(
                &path,
                EvolutionSettingsSaveParams {
                    daily_review_enabled: None,
                    settings: settings.clone(),
                    expected_revision: read(&path).unwrap().revision,
                },
            )
            .unwrap();
            assert_eq!(saved.settings, settings);
            assert_eq!(read(&path).unwrap(), saved);
        }
    }

    /// The wire mirror and the typed settings share one default document;
    /// a field missing from either side fails here.
    #[test]
    fn the_wire_mirror_and_the_typed_settings_have_the_same_default() {
        let temp = tempfile::tempdir().unwrap();
        let read = read(&temp.path().join("settings.json")).unwrap();
        let mut defaults =
            serde_json::to_value(kcoder_config::EvolutionSettings::default()).unwrap();
        assert_eq!(
            defaults
                .as_object_mut()
                .unwrap()
                .remove("distill_preset_version"),
            Some(json!(2))
        );
        defaults
            .as_object_mut()
            .unwrap()
            .remove("daily_review_enabled");
        assert_eq!(read.daily_review_enabled, Some(false));
        assert_eq!(serde_json::to_value(&read.settings).unwrap(), defaults);
        let mirrored: EvolutionSettings = serde_json::from_value(defaults).unwrap();
        assert_eq!(mirrored, read.settings);
    }

    #[test]
    fn a_save_without_eval_keeps_the_stored_thresholds() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("settings.json");
        std::fs::write(
            &path,
            r#"{"evolution":{"daily_review_enabled":true,"eval":{"win_rate":0.75,"max_diversity_drop":0.05}}}"#,
        )
        .unwrap();
        let initial = read(&path).unwrap();
        let eval = initial.settings.eval.expect("results carry eval");
        assert_eq!(eval.win_rate, 0.75);
        let mut settings = initial.settings.clone();
        settings.eval = None;
        settings.enabled = true;
        let saved = save(
            &path,
            EvolutionSettingsSaveParams {
                daily_review_enabled: None,
                settings,
                expected_revision: initial.revision,
            },
        )
        .unwrap();
        assert!(saved.settings.enabled);
        assert_eq!(saved.settings.eval, Some(eval));
        assert_eq!(saved.daily_review_enabled, Some(true));

        let mut invalid_eval = saved.settings.clone();
        invalid_eval.eval = Some(kcoder_app_protocol::evolution::EvolutionEvalSettings {
            win_rate: 0.0,
            max_diversity_drop: 0.1,
        });
        let error = save(
            &path,
            EvolutionSettingsSaveParams {
                daily_review_enabled: None,
                settings: invalid_eval,
                expected_revision: saved.revision,
            },
        )
        .unwrap_err();
        assert_eq!(error.code, "evolution_invalid_params");
    }

    #[test]
    fn save_is_user_only_revision_checked_and_validated() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("settings.json");
        std::fs::write(&path, r#"{"model":"keep-me"}"#).unwrap();
        let initial = read(&path).unwrap();
        assert!(!initial.settings.enabled);
        let mut settings = initial.settings.clone();
        settings.enabled = true;
        settings.model = Some(kcoder_app_protocol::evolution::EvolutionModelRef {
            provider: "Acme".into(),
            model: "Fast-1".into(),
        });
        let saved = save(
            &path,
            EvolutionSettingsSaveParams {
                daily_review_enabled: Some(true),
                settings: settings.clone(),
                expected_revision: initial.revision.clone(),
            },
        )
        .unwrap();
        assert!(saved.settings.enabled);
        assert_eq!(saved.daily_review_enabled, Some(true));
        assert_ne!(saved.revision, initial.revision);
        let document: Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(document["model"], "keep-me");
        assert_eq!(document["evolution"]["daily_review_enabled"], true);
        assert!(
            serde_json::to_value(&saved.settings)
                .unwrap()
                .get("daily_review_enabled")
                .is_none()
        );
        assert_eq!(document["evolution"]["model"]["provider"], "Acme");

        let stale = save(
            &path,
            EvolutionSettingsSaveParams {
                daily_review_enabled: None,
                settings: settings.clone(),
                expected_revision: initial.revision,
            },
        )
        .unwrap_err();
        assert_eq!(stale.code, "evolution_revision_conflict");

        settings.rollback_threshold = 0.95;
        let invalid = save(
            &path,
            EvolutionSettingsSaveParams {
                daily_review_enabled: None,
                settings,
                expected_revision: saved.revision,
            },
        )
        .unwrap_err();
        assert_eq!(invalid.code, "evolution_invalid_params");
    }
}
