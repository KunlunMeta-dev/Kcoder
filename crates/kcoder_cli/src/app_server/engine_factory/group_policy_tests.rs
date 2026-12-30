use super::tests::configured_factory;
use kcoder_types::group_chat::GroupModelSelection;
use serde_json::{Value, json};
use std::{fs, path::Path};

#[test]
fn group_model_admission_keeps_unbounded_output_closed_to_unrelated_overrides() {
    let mut settings = kcoder_config::validate_and_resolve_settings_document(&document()).unwrap();
    let selection = GroupModelSelection {
        provider: "fixture".into(),
        model: "fixture-model".into(),
    };
    settings.provider_extra_body = serde_json::from_value(json!({
        "max_tokens": null, "max_completion_tokens": null, "max_output_tokens": null,
        "chat_template_kwargs": { "enable_thinking": false }
    }))
    .unwrap();
    assert_eq!(
        super::group_model_admission_reason(&settings, &selection),
        None
    );
    settings
        .provider_extra_body
        .insert("temperature".into(), json!(0));
    assert_eq!(
        super::group_model_admission_reason(&settings, &selection),
        Some("GROUP_CHAT_MODEL_OVERRIDE_FIELD_UNSUPPORTED")
    );
    settings.provider_extra_body.remove("temperature");
    settings.training_mode = true;
    assert_eq!(
        super::group_model_admission_reason(&settings, &selection),
        Some("GROUP_CHAT_MODEL_TRAINING_MODE")
    );
    settings.training_mode = false;
    settings.max_tokens = None;
    assert_eq!(
        super::group_model_admission_reason(&settings, &selection),
        Some("GROUP_CHAT_MODEL_OUTPUT_RESERVATION_UNAVAILABLE")
    );
}

#[test]
fn authenticated_group_model_factory_preserves_private_transport_and_revocation() {
    let root = tempfile::tempdir().unwrap();
    let profile = root.path().join("profile");
    fs::create_dir(&profile).unwrap();
    let path = profile.join("settings.json");
    let mut current = document();
    current["credential_store"] = json!("file");
    current["providers"]["fixture"]["authentication"] = json!({ "mode": "api_key" });
    fs::write(&path, current.to_string()).unwrap();
    let mut credentials = kcoder_config::CredentialStore::default();
    credentials
        .set_api_key("fixture", "synthetic-group-transport-unit-key".into())
        .unwrap();
    let credential_path = profile.join("credentials.json");
    credentials.save_to(&credential_path).unwrap();
    let factory = configured_factory(root.path(), &profile, &path, None);
    let selection = GroupModelSelection {
        provider: "fixture".into(),
        model: "fixture-model".into(),
    };
    let selected = factory.resolve_group_model(&selection).unwrap();
    let source = factory.configuration.as_ref().unwrap().model_source();
    assert!(
        source
            .provider(&selected)
            .unwrap()
            .supports_private_requests()
    );
    credentials.remove_api_key("fixture").unwrap();
    credentials.save_to(&credential_path).unwrap();
    let revoked = factory.resolve_group_model(&selection).unwrap();
    let revoked_provider = source.provider(&revoked).unwrap();
    assert_eq!(revoked_provider.api_key_configured(), Some(false));
    assert!(!revoked_provider.supports_private_requests());
}

fn document() -> Value {
    json!({
        "active_provider": "fixture",
        "history_enabled": true,
        "group_chat": { "enabled": true },
        "providers": { "fixture": {
            "api_format": "openai_chat_completions",
            "authentication": { "mode": "none" },
            "endpoint": "http://127.0.0.1:1/v1",
            "default_model": "fixture-model",
            "context_window_tokens": 128000,
            "output_headroom_tokens": 4096,
            "max_output_tokens": 4096
        } }
    })
}

fn entries(path: &Path) -> Vec<std::ffi::OsString> {
    let mut entries = fs::read_dir(path)
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect::<Vec<_>>();
    entries.sort();
    entries
}

#[test]
fn group_policy_observation_neither_hydrates_credentials_nor_initializes_the_profile() {
    let root = tempfile::tempdir().unwrap();
    let profile = root.path().join("profile");
    fs::create_dir(&profile).unwrap();
    let path = profile.join("settings.json");
    fs::write(&path, document().to_string()).unwrap();
    let credentials = profile.join("credentials.json");
    fs::write(&credentials, "{invalid isolated credential fixture").unwrap();
    let before = entries(&profile);
    let factory = configured_factory(root.path(), &profile, &path, None);
    for _ in 0..3 {
        let settings = factory.current_group_policy_settings().unwrap();
        assert!(settings.group_chat.enabled && settings.history_enabled);
        assert_eq!(settings.providers.len(), 1);
        assert!(settings.providers.contains_key("fixture"));
    }
    assert_eq!(entries(&profile), before);
    assert_eq!(
        fs::read_to_string(&credentials).unwrap(),
        "{invalid isolated credential fixture"
    );
    // A policy observation never replaces the full model/credential admission.
    assert!(
        factory
            .resolve_group_model(&GroupModelSelection {
                provider: "fixture".into(),
                model: "fixture-model".into(),
            })
            .is_err()
    );
}

#[test]
fn group_policy_observation_rereads_revocation_and_denied_paths() {
    let root = tempfile::tempdir().unwrap();
    let profile = root.path().join("profile");
    fs::create_dir(&profile).unwrap();
    let path = profile.join("settings.json");
    let mut current = document();
    fs::write(&path, current.to_string()).unwrap();
    let factory = configured_factory(root.path(), &profile, &path, None);
    assert!(
        factory
            .current_group_policy_settings()
            .unwrap()
            .group_chat
            .enabled
    );
    current["group_chat"]["enabled"] = json!(false);
    current["history_enabled"] = json!(false);
    current["sandbox"] = json!({ "denied_paths": ["meeting-private/**"] });
    fs::write(&path, current.to_string()).unwrap();
    let revoked = factory.current_group_policy_settings().unwrap();
    assert!(!revoked.group_chat.enabled && !revoked.history_enabled);
    assert_eq!(revoked.sandbox.denied_paths, ["meeting-private/**"]);
}

#[test]
fn group_policy_observation_refuses_pending_configuration_without_recovery_or_writes() {
    let root = tempfile::tempdir().unwrap();
    let profile = root.path().join("profile");
    fs::create_dir(&profile).unwrap();
    let path = profile.join("settings.json");
    let original = document().to_string();
    fs::write(&path, &original).unwrap();
    let pending = profile.join(".provider-transaction.json");
    fs::write(&pending, "{isolated unfinished transaction").unwrap();
    let before = entries(&profile);
    let factory = configured_factory(root.path(), &profile, &path, None);
    assert!(factory.current_group_policy_settings().is_err());
    assert_eq!(entries(&profile), before);
    assert_eq!(fs::read_to_string(path).unwrap(), original);
    assert_eq!(
        fs::read_to_string(pending).unwrap(),
        "{isolated unfinished transaction"
    );
}
