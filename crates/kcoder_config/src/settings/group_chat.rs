//! Host settings for group rooms and their one-time capture into a room policy.

use anyhow::{Context, Result, anyhow, ensure};
use kcoder_types::group_chat::{GROUP_MAX_MEMBERS, GROUP_MIN_MEMBERS, GroupRoomPolicy};
use serde::{Deserialize, Serialize};

const MILLIS_PER_SECOND: u64 = 1_000;

/// Group-room defaults, in the units people write in a settings file.
///
/// Settings files are range-checked by the embedded schema when they load. Direct
/// deserialization and typed mutation only check field types, so [`Self::capture`]
/// repeats every rule and is the only way to obtain a policy from these values.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct GroupChatSettings {
    /// Live host switch, read when an operation runs. It is never captured, so a
    /// room cannot retain availability after the host turns this off.
    pub enabled: bool,
    /// Live host ceiling for room creation and explicit member additions. Lowering
    /// it does not remove members from an existing room.
    pub max_members: usize,
    /// Initial discussion allowance, captured for `GroupBudget` rather than the policy.
    /// `None` (the default) means no product limit; the host decides when to converge.
    pub discussion_message_limit: Option<u32>,
    /// Zero allows no revision after the first plan.
    pub max_plan_revisions: u32,
    pub bid_window_secs: u64,
    pub speak_timeout_secs: u64,
    pub proposal_timeout_secs: u64,
    pub review_timeout_secs: u64,
    pub ballot_timeout_secs: u64,
    pub draft_timeout_secs: u64,
    pub audit_timeout_secs: u64,
    pub quiet_countdown_secs: u64,
    /// Zero submits each user message without merging.
    pub user_merge_window_ms: u64,
    /// Counted in characters and excludes evidence references.
    pub max_speech_chars: u32,
    pub max_proposal_chars: u32,
    pub max_charter_chars: u32,
    pub max_workers_per_provider: u32,
    pub offline_after_missed: u32,
    /// A whole percentage written as a ratio, from 0.01 to 1.0 in steps of 0.01.
    pub summary_trigger_ratio: f64,
    /// Lets a room run to the final plan on its own: the host confirms the decision
    /// list and adopts each tally that has a suggestion. A tie still waits for the user.
    pub auto_adopt_decisions: bool,
}

impl Default for GroupChatSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            max_members: 5,
            discussion_message_limit: None,
            max_plan_revisions: 2,
            bid_window_secs: 20,
            speak_timeout_secs: 120,
            proposal_timeout_secs: 300,
            review_timeout_secs: 180,
            ballot_timeout_secs: 120,
            draft_timeout_secs: 300,
            audit_timeout_secs: 300,
            quiet_countdown_secs: 10,
            user_merge_window_ms: 2_000,
            max_speech_chars: 800,
            max_proposal_chars: 12_000,
            max_charter_chars: 40_000,
            max_workers_per_provider: 2,
            offline_after_missed: 3,
            summary_trigger_ratio: 0.6,
            auto_adopt_decisions: true,
        }
    }
}

/// Owned values copied from settings when a room is created.
///
/// `enabled` and `max_members` are deliberately absent: they stay live host checks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GroupChatCapture {
    pub policy: GroupRoomPolicy,
    /// Becomes `GroupBudget::discussion_messages`; settings hold no token budget.
    /// `None` means no product limit.
    pub initial_discussion_messages: Option<u32>,
}

impl GroupChatSettings {
    /// Check every rule without reading any other state.
    pub fn validate(&self) -> Result<()> {
        self.capture().map(drop)
    }

    /// Copy these settings into the values a new room stores.
    ///
    /// This does not read `enabled`, so a successful capture is not permission to
    /// create a room. Later settings changes cannot reach the returned copy.
    pub fn capture(&self) -> Result<GroupChatCapture> {
        ensure!(
            (GROUP_MIN_MEMBERS..=GROUP_MAX_MEMBERS).contains(&self.max_members),
            "group_chat.max_members must be between {GROUP_MIN_MEMBERS} and {GROUP_MAX_MEMBERS}"
        );
        let initial_discussion_messages = self
            .discussion_message_limit
            .map(|limit| positive("discussion_message_limit", limit))
            .transpose()?;
        let summary_trigger_percent = whole_percent(self.summary_trigger_ratio)
            .context("group_chat.summary_trigger_ratio must be a whole percentage")?;
        let policy = GroupRoomPolicy {
            auto_adopt_decisions: self.auto_adopt_decisions,
            decision_policy_version: 2,
            automatic_workflow: true,
            legacy_display_summaries: None,
            max_plan_revisions: self.max_plan_revisions,
            bid_window_ms: timeout_ms("bid_window_secs", self.bid_window_secs)?,
            speak_timeout_ms: timeout_ms("speak_timeout_secs", self.speak_timeout_secs)?,
            proposal_timeout_ms: timeout_ms("proposal_timeout_secs", self.proposal_timeout_secs)?,
            review_timeout_ms: timeout_ms("review_timeout_secs", self.review_timeout_secs)?,
            ballot_timeout_ms: timeout_ms("ballot_timeout_secs", self.ballot_timeout_secs)?,
            draft_timeout_ms: timeout_ms("draft_timeout_secs", self.draft_timeout_secs)?,
            audit_timeout_ms: timeout_ms("audit_timeout_secs", self.audit_timeout_secs)?,
            quiet_countdown_ms: timeout_ms("quiet_countdown_secs", self.quiet_countdown_secs)?,
            user_merge_window_ms: self.user_merge_window_ms,
            max_speech_chars: positive("max_speech_chars", self.max_speech_chars)?,
            max_proposal_chars: positive("max_proposal_chars", self.max_proposal_chars)?,
            max_charter_chars: positive("max_charter_chars", self.max_charter_chars)?,
            max_workers_per_provider: positive(
                "max_workers_per_provider",
                self.max_workers_per_provider,
            )?,
            offline_after_missed: positive("offline_after_missed", self.offline_after_missed)?,
            summary_trigger_percent,
        };
        policy
            .validate_shape()
            .map_err(|reason| anyhow!("invalid group_chat policy: {reason}"))?;
        Ok(GroupChatCapture {
            policy,
            initial_discussion_messages,
        })
    }
}

fn timeout_ms(field: &str, seconds: u64) -> Result<u64> {
    ensure!(seconds > 0, "group_chat.{field} must be positive");
    seconds
        .checked_mul(MILLIS_PER_SECOND)
        .ok_or_else(|| anyhow!("group_chat.{field} is too large to express in milliseconds"))
}

fn positive(field: &str, value: u32) -> Result<u32> {
    ensure!(value > 0, "group_chat.{field} must be positive");
    Ok(value)
}

/// Accept only the double nearest to a whole percentage, which is what any decimal
/// with two places parses to. Multiplying alone cannot decide this: 0.29 * 100 lands
/// just below 29, so a truncating cast would give 28 and rounding would accept 0.2901.
/// Dividing the rounded result back is correctly rounded, so it needs no tolerance.
fn whole_percent(ratio: f64) -> Option<u8> {
    let percent = (ratio * 100.0).round();
    let whole = (1.0..=100.0).contains(&percent) && percent / 100.0 == ratio;
    whole.then_some(percent as u8)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::validate_settings_schema;
    use serde_json::{Value, json};
    use std::collections::BTreeSet;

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
    const LIMIT_FIELDS: [&str; 6] = [
        "discussion_message_limit",
        "max_speech_chars",
        "max_proposal_chars",
        "max_charter_chars",
        "max_workers_per_provider",
        "offline_after_missed",
    ];

    fn plan_defaults() -> Value {
        json!({
            "enabled": true,
            "max_members": 5,
            "discussion_message_limit": null,
            "max_plan_revisions": 2,
            "bid_window_secs": 20,
            "speak_timeout_secs": 120,
            "proposal_timeout_secs": 300,
            "review_timeout_secs": 180,
            "ballot_timeout_secs": 120,
            "draft_timeout_secs": 300,
            "audit_timeout_secs": 300,
            "quiet_countdown_secs": 10,
            "user_merge_window_ms": 2000,
            "max_speech_chars": 800,
            "max_proposal_chars": 12000,
            "max_charter_chars": 40000,
            "max_workers_per_provider": 2,
            "offline_after_missed": 3,
            "summary_trigger_ratio": 0.6,
            "auto_adopt_decisions": true
        })
    }

    fn embedded_block(source: &str) -> Value {
        let document: Value =
            jsonc_parser::parse_to_serde_value(source, &Default::default()).unwrap();
        document["group_chat"].clone()
    }

    fn with_field(field: &str, value: Value) -> GroupChatSettings {
        let mut document = serde_json::to_value(GroupChatSettings::default()).unwrap();
        document[field] = value;
        serde_json::from_value(document).unwrap()
    }

    fn with_ratio(summary_trigger_ratio: f64) -> GroupChatSettings {
        GroupChatSettings {
            summary_trigger_ratio,
            ..Default::default()
        }
    }

    fn policy_of(settings: GroupChatSettings) -> GroupRoomPolicy {
        settings.capture().unwrap().policy
    }

    fn capture_error(settings: GroupChatSettings) -> String {
        settings.capture().unwrap_err().to_string()
    }

    fn schema_accepts(field: &str, value: Value) -> bool {
        validate_settings_schema(&json!({"group_chat": {field: value}})).is_ok()
    }

    #[test]
    fn typed_embedded_and_schema_defaults_all_equal_the_plan() {
        let expected = plan_defaults();
        let typed = GroupChatSettings::default();
        assert_eq!(serde_json::to_value(typed).unwrap(), expected);
        let empty: GroupChatSettings = serde_json::from_value(json!({})).unwrap();
        assert_eq!(empty, typed);
        let inline = embedded_block(include_str!("../../settting_inline.jsonc"));
        assert_eq!(inline, expected);
        let development = embedded_block(include_str!("../../setting_dev_user.jsonc"));
        assert_eq!(development, expected);

        let schema = crate::settings_schema_for_path("group_chat").unwrap();
        let properties = schema["properties"].as_object().unwrap();
        let defaults = expected.as_object().unwrap();
        let declared: BTreeSet<_> = properties.keys().collect();
        let planned: BTreeSet<_> = defaults.keys().collect();
        assert_eq!(declared, planned);
        for (field, value) in defaults {
            assert_eq!(&properties[field.as_str()]["default"], value, "{field}");
        }
    }

    #[test]
    fn schema_lists_exactly_the_ratios_capture_accepts() {
        let schema = crate::settings_schema_for_path("group_chat.summary_trigger_ratio").unwrap();
        let allowed = schema["enum"].as_array().unwrap();
        assert_eq!(allowed.len(), 100);
        for (index, value) in allowed.iter().enumerate() {
            let percent = u8::try_from(index + 1).unwrap();
            let ratio = value.as_f64().unwrap();
            assert_eq!(ratio, f64::from(percent) / 100.0);
            let policy = policy_of(with_ratio(ratio));
            assert_eq!(policy.summary_trigger_percent, percent);
        }
    }

    #[test]
    fn every_two_place_decimal_converts_to_its_own_percentage() {
        for percent in 1..=100u8 {
            let text = format!("{}.{:02}", percent / 100, percent % 100);
            let source = format!(r#"{{"summary_trigger_ratio":{text}}}"#);
            let parsed: GroupChatSettings = serde_json::from_str(&source).unwrap();
            let policy = policy_of(parsed);
            assert_eq!(policy.summary_trigger_percent, percent, "{text}");
            let ratio = json!(parsed.summary_trigger_ratio);
            assert!(schema_accepts("summary_trigger_ratio", ratio), "{text}");
        }
        assert_eq!(whole_percent(0.29), Some(29));
        assert_eq!(whole_percent(0.57), Some(57));
        assert_eq!(whole_percent(1.0), Some(100));
    }

    #[test]
    fn ratios_outside_whole_percentages_are_rejected_without_rounding() {
        let finite = [
            0.0,
            -0.0,
            -0.01,
            f64::MIN_POSITIVE,
            0.001,
            0.005,
            0.009,
            0.2901,
            0.295,
            0.333,
            0.1_f64 + 0.2_f64,
            0.9999,
            1.0001,
            1.01,
            2.0,
            f64::MAX,
        ];
        for ratio in finite {
            let error = capture_error(with_ratio(ratio));
            assert!(error.contains("summary_trigger_ratio"), "{ratio}: {error}");
            assert!(
                !schema_accepts("summary_trigger_ratio", json!(ratio)),
                "{ratio}"
            );
        }
        for ratio in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert!(with_ratio(ratio).capture().is_err(), "{ratio}");
        }
    }

    #[test]
    fn member_ceiling_follows_the_types_limits() {
        for members in GROUP_MIN_MEMBERS..=GROUP_MAX_MEMBERS {
            let settings = with_field("max_members", json!(members));
            settings.validate().unwrap();
            assert!(schema_accepts("max_members", json!(members)), "{members}");
        }
        for members in [0, GROUP_MIN_MEMBERS - 1, GROUP_MAX_MEMBERS + 1, usize::MAX] {
            let error = capture_error(with_field("max_members", json!(members)));
            assert!(error.contains("max_members"), "{error}");
            assert!(!schema_accepts("max_members", json!(members)), "{members}");
        }
    }

    #[test]
    fn zero_is_rejected_for_every_positive_field() {
        for field in TIMEOUT_FIELDS.into_iter().chain(LIMIT_FIELDS) {
            let error = capture_error(with_field(field, json!(0)));
            assert!(error.contains(field), "{field}: {error}");
            assert!(!schema_accepts(field, json!(0)), "{field}");
        }
    }

    #[test]
    fn zero_revisions_and_merge_window_are_valid() {
        let policy = policy_of(GroupChatSettings {
            max_plan_revisions: 0,
            user_merge_window_ms: 0,
            ..Default::default()
        });
        assert_eq!(policy.max_plan_revisions, 0);
        assert_eq!(policy.user_merge_window_ms, 0);
        for field in ["max_plan_revisions", "user_merge_window_ms"] {
            assert!(schema_accepts(field, json!(0)), "{field}");
        }
    }

    #[test]
    fn seconds_conversion_is_checked_at_the_exact_overflow_boundary() {
        let largest = u64::MAX / MILLIS_PER_SECOND;
        for field in TIMEOUT_FIELDS {
            with_field(field, json!(largest)).validate().unwrap();
            let error = capture_error(with_field(field, json!(largest + 1)));
            assert!(error.contains(field), "{field}: {error}");
            assert!(schema_accepts(field, json!(largest)), "{field}");
            assert!(!schema_accepts(field, json!(largest + 1)), "{field}");
            assert!(!schema_accepts(field, json!(u64::MAX)), "{field}");
            let schema = crate::settings_schema_for_path(&format!("group_chat.{field}")).unwrap();
            assert_eq!(schema["maximum"].as_u64(), Some(largest), "{field}");
        }
        let policy = policy_of(GroupChatSettings {
            bid_window_secs: largest,
            ..Default::default()
        });
        assert_eq!(policy.bid_window_ms, largest * MILLIS_PER_SECOND);
    }

    #[test]
    fn merge_window_schema_ends_exactly_at_the_typed_maximum() {
        let field = "user_merge_window_ms";
        let schema = crate::settings_schema_for_path("group_chat.user_merge_window_ms").unwrap();
        assert_eq!(schema["maximum"].as_u64(), Some(u64::MAX));
        assert!(schema_accepts(field, json!(u64::MAX)));
        let first_invalid: Value = serde_json::from_str("18446744073709551616").unwrap();
        assert!(!schema_accepts(field, first_invalid));
    }

    #[test]
    fn schema_rejects_unknown_fields_and_wrong_types() {
        assert!(!schema_accepts("maxMembers", json!(3)));
        assert!(!schema_accepts("enabled", json!("yes")));
        assert!(!schema_accepts("bid_window_secs", json!(1.5)));
        assert!(!schema_accepts("summary_trigger_ratio", json!("0.6")));
    }

    #[test]
    fn non_default_values_round_trip_through_json() {
        let settings = GroupChatSettings {
            enabled: true,
            max_members: 3,
            discussion_message_limit: Some(7),
            max_plan_revisions: 0,
            bid_window_secs: 1,
            speak_timeout_secs: 2,
            proposal_timeout_secs: 3,
            review_timeout_secs: 4,
            ballot_timeout_secs: 5,
            draft_timeout_secs: 6,
            audit_timeout_secs: 7,
            quiet_countdown_secs: 8,
            user_merge_window_ms: 0,
            max_speech_chars: 9,
            max_proposal_chars: 10,
            max_charter_chars: 11,
            max_workers_per_provider: 12,
            offline_after_missed: 13,
            summary_trigger_ratio: 0.29,
            auto_adopt_decisions: false,
        };
        let document = serde_json::to_value(settings).unwrap();
        validate_settings_schema(&json!({"group_chat": document})).unwrap();
        let restored: GroupChatSettings = serde_json::from_value(document).unwrap();
        assert_eq!(restored, settings);
    }
}
