//! Public behavior of `group_chat` settings through the crate facade and real loader.

use kcoder_config::{
    GroupChatSettings, Settings, SettingsLoader, validate_and_resolve_settings_document,
};
use kcoder_types::group_chat::GroupRoomPolicy;
use serde_json::{Value, json};
use std::path::Path;

const LARGEST_TIMEOUT_SECS: u64 = u64::MAX / 1_000;
const TIMEOUT_FIELDS: [&str; 8] = [
    "bid_window_secs",
    "speak_timeout_secs",
    "proposal_timeout_secs",
    "review_timeout_secs",
    "ballot_timeout_secs",
    "draft_timeout_secs",
    "audit_timeout_secs",
    "quiet_countdown_secs",
];

fn plan_policy() -> GroupRoomPolicy {
    GroupRoomPolicy {
        auto_adopt_decisions: true,
        decision_policy_version: 2,
        automatic_workflow: true,
        legacy_display_summaries: None,
        max_plan_revisions: 2,
        bid_window_ms: 20_000,
        speak_timeout_ms: 120_000,
        proposal_timeout_ms: 300_000,
        review_timeout_ms: 180_000,
        ballot_timeout_ms: 120_000,
        draft_timeout_ms: 300_000,
        audit_timeout_ms: 300_000,
        quiet_countdown_ms: 10_000,
        user_merge_window_ms: 2_000,
        max_speech_chars: 800,
        max_proposal_chars: 12_000,
        max_charter_chars: 40_000,
        max_workers_per_provider: 2,
        offline_after_missed: 3,
        summary_trigger_percent: 60,
    }
}

fn load(root: &Path) -> anyhow::Result<Settings> {
    let loaded = SettingsLoader::new(root.join("project"))
        .with_config_dir(root.join("profile"))
        .with_executable_dir(root.join("bin"))
        .load()?;
    Ok(loaded.settings)
}

fn fixture() -> tempfile::TempDir {
    let root = tempfile::tempdir().unwrap();
    for directory in ["profile", "bin", "project/.kcoder"] {
        std::fs::create_dir_all(root.path().join(directory)).unwrap();
    }
    root
}

/// Load one field from literal text, so large integers keep their exact spelling.
fn load_field(field: &str, literal: &str) -> anyhow::Result<Settings> {
    let root = fixture();
    let source = format!(r#"{{"group_chat":{{"{field}":{literal}}}}}"#);
    std::fs::write(root.path().join("profile/settings.json"), source).unwrap();
    load(root.path())
}

fn resolve_field(field: &str, literal: &str) -> anyhow::Result<Settings> {
    let source = format!(r#"{{"group_chat":{{"{field}":{literal}}}}}"#);
    validate_and_resolve_settings_document(&serde_json::from_str(&source).unwrap())
}

/// The value must stop at the embedded schema, not at some later or unrelated step.
fn assert_schema_rejected(result: anyhow::Result<Settings>, field: &str) {
    let error = format!("{:#}", result.unwrap_err());
    assert!(error.contains("embedded schema"), "{field}: {error}");
    assert!(error.contains(field), "{field}: {error}");
}

fn without_group_chat(settings: &Settings) -> Value {
    let mut document = serde_json::to_value(settings).unwrap();
    document.as_object_mut().unwrap().remove("group_chat");
    document
}

#[test]
fn absent_block_enables_group_chat_on_every_public_path() {
    let deserialized: Settings = serde_json::from_value(json!({})).unwrap();
    let resolved = validate_and_resolve_settings_document(&json!({})).unwrap();
    for settings in [deserialized, resolved, Settings::default()] {
        assert_eq!(settings.group_chat, GroupChatSettings::default());
        assert!(settings.group_chat.enabled);
    }
}

#[test]
fn explicit_disable_still_wins_over_the_enabled_default() {
    let document = json!({"group_chat": {"enabled": false}});
    let deserialized: Settings = serde_json::from_value(document.clone()).unwrap();
    let resolved = validate_and_resolve_settings_document(&document).unwrap();
    assert!(!deserialized.group_chat.enabled);
    assert!(!resolved.group_chat.enabled);
    let root = fixture();
    std::fs::write(
        root.path().join("profile/settings.json"),
        document.to_string(),
    )
    .unwrap();
    assert!(!load(root.path()).unwrap().group_chat.enabled);
}

#[test]
fn partial_block_keeps_every_other_default() {
    let document = json!({"group_chat": {"max_members": 3, "bid_window_secs": 7}});
    let expected = GroupChatSettings {
        max_members: 3,
        bid_window_secs: 7,
        ..Default::default()
    };
    let deserialized: Settings = serde_json::from_value(document.clone()).unwrap();
    assert_eq!(deserialized.group_chat, expected);
    let resolved = validate_and_resolve_settings_document(&document).unwrap();
    assert_eq!(resolved.group_chat, expected);
}

#[test]
fn loader_merges_partial_blocks_across_layers() {
    let root = fixture();
    std::fs::write(
        root.path().join("profile/settings.json"),
        r#"{"group_chat":{"max_members":4,"bid_window_secs":7}}"#,
    )
    .unwrap();
    std::fs::write(
        root.path().join("project/.kcoder/settings.json"),
        r#"{"group_chat":{"bid_window_secs":9}}"#,
    )
    .unwrap();
    let settings = load(root.path()).unwrap();
    let expected = GroupChatSettings {
        max_members: 4,
        bid_window_secs: 9,
        ..Default::default()
    };
    assert_eq!(settings.group_chat, expected);
}

#[test]
fn loader_rejects_each_kind_of_invalid_value() {
    for source in [
        r#"{"group_chat":{"max_members":6}}"#,
        r#"{"group_chat":{"speak_timeout_secs":0}}"#,
        r#"{"group_chat":{"speak_timeout_secs":18446744073709551615}}"#,
        r#"{"group_chat":{"summary_trigger_ratio":0.333}}"#,
        r#"{"group_chat":{"unknown_field":true}}"#,
    ] {
        let root = fixture();
        std::fs::write(root.path().join("profile/settings.json"), source).unwrap();
        assert!(load(root.path()).is_err(), "{source}");
        let document: Value = serde_json::from_str(source).unwrap();
        assert!(
            validate_and_resolve_settings_document(&document).is_err(),
            "{source}"
        );
    }
}

#[test]
fn file_and_document_boundaries_stop_at_the_first_overflowing_second() {
    let largest = LARGEST_TIMEOUT_SECS.to_string();
    let first_invalid = (LARGEST_TIMEOUT_SECS + 1).to_string();
    for field in TIMEOUT_FIELDS {
        for settings in [
            load_field(field, &largest).unwrap(),
            resolve_field(field, &largest).unwrap(),
        ] {
            settings.group_chat.capture().unwrap();
        }
        assert_schema_rejected(load_field(field, &first_invalid), field);
        assert_schema_rejected(resolve_field(field, &first_invalid), field);
    }
}

#[test]
fn file_and_document_boundaries_stop_at_the_typed_merge_window_maximum() {
    let field = "user_merge_window_ms";
    let largest = u64::MAX.to_string();
    for settings in [
        load_field(field, &largest).unwrap(),
        resolve_field(field, &largest).unwrap(),
    ] {
        let capture = settings.group_chat.capture().unwrap();
        assert_eq!(capture.policy.user_merge_window_ms, u64::MAX);
    }
    let first_invalid = "18446744073709551616";
    assert_schema_rejected(load_field(field, first_invalid), field);
    assert_schema_rejected(resolve_field(field, first_invalid), field);
}

#[test]
fn plain_deserialization_is_permissive_but_capture_fails_closed() {
    for document in [
        json!({"group_chat": {"max_members": 9}}),
        json!({"group_chat": {"speak_timeout_secs": 0}}),
        json!({"group_chat": {"summary_trigger_ratio": 0.333}}),
    ] {
        let settings: Settings = serde_json::from_value(document.clone()).unwrap();
        assert!(settings.group_chat.capture().is_err(), "{document}");
        assert!(settings.group_chat.validate().is_err(), "{document}");
        assert!(
            validate_and_resolve_settings_document(&document).is_err(),
            "{document}"
        );
    }
}

#[test]
fn capture_converts_defaults_to_the_exact_policy_and_allowance() {
    let capture = GroupChatSettings::default().capture().unwrap();
    assert_eq!(capture.policy, plan_policy());
    assert_eq!(capture.initial_discussion_messages, None);
    capture.policy.validate_shape().unwrap();

    let stored = serde_json::to_value(capture.policy).unwrap();
    let stored = stored.as_object().unwrap();
    for absent in ["enabled", "maxMembers", "discussionMessageLimit"] {
        assert!(!stored.contains_key(absent), "{absent}");
    }
}

#[test]
fn capture_does_not_depend_on_the_live_switch() {
    let enabled = GroupChatSettings {
        enabled: true,
        ..Default::default()
    };
    assert_eq!(
        enabled.capture().unwrap(),
        GroupChatSettings::default().capture().unwrap()
    );
}

#[test]
fn captured_values_stay_fixed_when_settings_change() {
    let mut settings = Settings::default();
    let capture = settings.group_chat.capture().unwrap();
    settings.group_chat.enabled = true;
    settings.group_chat.max_members = 2;
    settings.group_chat.discussion_message_limit = Some(1);
    settings.group_chat.bid_window_secs = 1;
    settings.group_chat.max_speech_chars = 1;
    settings.group_chat.summary_trigger_ratio = 0.01;

    assert_eq!(capture.policy, plan_policy());
    assert_eq!(capture.initial_discussion_messages, None);
    let changed = settings.group_chat.capture().unwrap();
    assert_eq!(changed.policy.bid_window_ms, 1_000);
    assert_eq!(changed.initial_discussion_messages, Some(1));
}

#[test]
fn explicit_empty_provider_catalog_stays_authoritative() {
    let document = json!({"providers": {}, "group_chat": {"max_members": 3}});
    let settings = validate_and_resolve_settings_document(&document).unwrap();
    assert!(settings.providers.is_empty());
    assert!(settings.active_provider.is_none());
    assert_eq!(settings.group_chat.max_members, 3);
}

#[test]
fn partial_provider_catalog_keeps_ownership_case_and_api_format() {
    let document = json!({
        "active_provider": "Team-Proxy",
        "providers": {
            "Team-Proxy": {
                "api_format": "openai_chat_completions",
                "endpoint": "https://models.example.test/v1",
                "default_model": "team-model",
                "context_window_tokens": 128000,
                "output_headroom_tokens": 8192,
                "max_output_tokens": 8192
            }
        },
        "group_chat": {"max_members": 3}
    });
    let settings = validate_and_resolve_settings_document(&document).unwrap();
    let names: Vec<_> = settings.providers.keys().map(String::as_str).collect();
    assert_eq!(names, ["Team-Proxy"]);
    assert_eq!(settings.active_provider.as_deref(), Some("Team-Proxy"));
    let format = serde_json::to_value(settings.providers["Team-Proxy"].api_format).unwrap();
    assert_eq!(format, json!("openai_chat_completions"));
    assert_eq!(settings.group_chat.max_members, 3);
}

#[test]
fn group_block_changes_no_unrelated_setting() {
    let ordinary = validate_and_resolve_settings_document(&json!({})).unwrap();
    let document = json!({"group_chat": {"max_members": 3}});
    let customized = validate_and_resolve_settings_document(&document).unwrap();
    assert_eq!(
        without_group_chat(&ordinary),
        without_group_chat(&customized)
    );
}

#[test]
fn serialized_settings_round_trip_the_group_block() {
    let mut settings = Settings::default();
    settings.group_chat.max_members = 3;
    settings.group_chat.summary_trigger_ratio = 0.29;
    let document = serde_json::to_value(&settings).unwrap();
    let restored: GroupChatSettings =
        serde_json::from_value(document["group_chat"].clone()).unwrap();
    assert_eq!(restored, settings.group_chat);
}
