use super::*;
use kcoder_config::{ModelCapabilities, Settings};
use kcoder_types::{
    ModelConfigurationBoundary,
    agent_definition::AgentDefinitionRef,
    group_chat::{GroupChatBudgetDraft, GroupChatCharterDraft},
};
use std::path::PathBuf;

fn draft() -> GroupChatDraft {
    let member = |name: &str| GroupChatMemberDraft {
        display_name: name.into(),
        system_prompt: None,
        work_mode: StudioWorkMode::Kcoder,
        provider: "Offline".into(),
        model: "test-v1".into(),
        expert: None,
        role: None,
    };
    GroupChatDraft {
        charter: GroupChatCharterDraft {
            corrections: Vec::new(),
            topic: "Review two designs".into(),
            goal: "Select a storage plan".into(),
            background: String::new(),
            attachments: Vec::new(),
        },
        members: vec![member("Architect"), member("Reviewer")],
        author: 1,
        web_enabled: false,
        allow_multiple_providers: false,
        language: "en".into(),
        budget: GroupChatBudgetDraft {
            discussion_messages: None,
            total_tokens: Some(20_000),
        },
    }
}

fn model(provider: &str, limit: Option<usize>, tools: bool) -> ConfiguredModelProfile {
    let configuration = crate::provider_runtime::model_configuration_summary(
        &Settings {
            active_provider: Some(provider.into()),
            model: "test-v1".into(),
            context_window_tokens: limit,
            model_capabilities: ModelCapabilities {
                tools,
                text: true,
                vision: false,
                ..Default::default()
            },
            ..Default::default()
        },
        ModelConfigurationBoundary::NextTurn,
    )
    .unwrap();
    ConfiguredModelProfile {
        profile_name: provider.into(),
        provider: provider.into(),
        model: "test-v1".into(),
        current: false,
        vision: false,
        reasoning: false,
        reasoning_effort: None,
        configuration: Some(configuration),
        available: true,
        error: None,
    }
}

fn run(
    draft: &GroupChatDraft,
    workspace: &WorkspaceReadCapability,
    models: Vec<ConfiguredModelProfile>,
) -> GroupDraftValidation {
    validate_group_draft_with_catalog(
        draft,
        GroupChatSettings {
            enabled: true,
            ..Default::default()
        },
        workspace,
        &mut ReadControl::new(),
        |_, _| true,
        || Ok(models),
        |_| panic!("no authorized expert lookup expected"),
    )
    .unwrap()
}

#[test]
fn exact_member_models_and_budgets_are_validated_before_a_configuration_exists() {
    let directory = tempfile::tempdir().unwrap();
    let workspace = WorkspaceReadCapability::open(directory.path(), &[]).unwrap();
    let mut draft = draft();
    let result = run(&draft, &workspace, vec![model("Offline", Some(8192), true)]);
    assert!(result.diagnostics.errors.is_empty());
    assert_eq!(
        result.diagnostics.warnings[0].code,
        Code::GroupChatSingleModel
    );
    let estimate = result.diagnostics.estimate.unwrap();
    assert_eq!(
        (estimate.discussion_tokens, estimate.closing_tokens),
        (Some(16_000), Some(4_000))
    );
    let configuration = result.validated.unwrap().into_configuration(
        GroupRoomId::new("group-1"),
        WorkspaceBaseline::NoRepository {},
    );
    configuration.validate_shape().unwrap();
    assert_eq!(configuration.author, configuration.members[1].member_id);
    // Without a draft or settings limit the discussion has no product limit.
    assert_eq!(configuration.budget.discussion_messages, None);
    assert_eq!(configuration.budget.total_tokens, Some(20_000));

    let unlimited = GroupChatDraft {
        budget: GroupChatBudgetDraft::default(),
        ..draft.clone()
    };
    let result = run(
        &unlimited,
        &workspace,
        vec![model("Offline", Some(8192), true)],
    );
    assert!(result.diagnostics.errors.is_empty());
    let estimate = result.diagnostics.estimate.unwrap();
    assert_eq!(
        (estimate.discussion_tokens, estimate.closing_tokens),
        (None, None)
    );
    let configuration = result.validated.unwrap().into_configuration(
        GroupRoomId::new("group-1"),
        WorkspaceBaseline::NoRepository {},
    );
    configuration.validate_shape().unwrap();
    assert_eq!(configuration.budget.discussion_messages, None);
    assert_eq!(configuration.budget.total_tokens, None);
    let zero_tokens = GroupChatDraft {
        budget: GroupChatBudgetDraft {
            discussion_messages: None,
            total_tokens: Some(0),
        },
        ..draft.clone()
    };
    let result = run(
        &zero_tokens,
        &workspace,
        vec![model("Offline", Some(8192), true)],
    );
    assert_eq!(
        result.diagnostics.errors[0].code,
        Code::GroupChatInvalidDraft
    );

    draft.members[0].provider = "offline".into();
    let result = run(&draft, &workspace, vec![model("Offline", None, false)]);
    assert!(result.validated.is_none());
    for (code, member_index) in [
        (Code::GroupChatModelUnavailable, 0),
        (Code::GroupChatModelLimitsMissing, 1),
        (Code::GroupChatModelNoTools, 1),
    ] {
        assert!(result.diagnostics.errors.contains(&GroupChatIssue {
            code,
            member_index: Some(member_index)
        }));
    }
}

#[test]
fn explicit_provider_confirmation_and_smallest_context_window_are_enforced() {
    let directory = tempfile::tempdir().unwrap();
    let workspace = WorkspaceReadCapability::open(directory.path(), &[]).unwrap();
    let mut draft = draft();
    draft.members[0].provider = "Other".into();
    let models = vec![
        model("Offline", Some(8192), true),
        model("Other", Some(8192), true),
    ];
    let result = run(&draft, &workspace, models);
    assert!(result.validated.is_none());
    assert!(
        result
            .diagnostics
            .errors
            .iter()
            .any(|issue| issue.code == Code::GroupChatConfirmMultipleProviders)
    );
    draft.allow_multiple_providers = true;
    let models = vec![
        model("Offline", Some(8192), true),
        model("Other", Some(8), true),
    ];
    let result = run(&draft, &workspace, models);
    assert!(result.validated.is_none());
    assert!(
        result
            .diagnostics
            .errors
            .iter()
            .any(|issue| issue.code == Code::GroupChatCharterTooLarge)
    );
    assert_eq!(
        result.diagnostics.estimate.unwrap().smallest_context_window,
        8
    );
}

#[test]
fn attachments_are_read_through_the_scoped_capability_and_pinned() {
    let directory = tempfile::tempdir().unwrap();
    std::fs::write(
        directory.path().join("image.png"),
        b"\x89PNG\r\n\x1a\nfixture",
    )
    .unwrap();
    std::fs::write(directory.path().join("private.txt"), b"protected").unwrap();
    let workspace =
        WorkspaceReadCapability::open(directory.path(), &[PathBuf::from("private.txt")]).unwrap();
    let mut draft = draft();
    draft.charter.attachments.push("./image.png".into());
    let result = run(&draft, &workspace, vec![model("Offline", Some(8192), true)]);
    assert_eq!(
        result
            .diagnostics
            .warnings
            .iter()
            .filter(|issue| issue.code == Code::GroupChatImageUnsupported)
            .count(),
        2
    );
    let validated = result.validated.unwrap();
    assert_eq!(validated.charter.attachments[0].path, "image.png");
    use sha2::{Digest, Sha256};
    assert_eq!(
        validated.charter.attachments[0].content_sha256,
        format!("{:x}", Sha256::digest(b"\x89PNG\r\n\x1a\nfixture"))
    );

    draft.charter.attachments.extend([
        "image.png".into(),
        "private.txt".into(),
        "../outside".into(),
    ]);
    let result = run(&draft, &workspace, vec![model("Offline", Some(8192), true)]);
    assert!(result.validated.is_none());
    assert_eq!(
        result
            .diagnostics
            .errors
            .iter()
            .filter(|issue| issue.code == Code::GroupChatAttachmentUnavailable)
            .count(),
        3
    );
}

#[test]
fn expert_work_mode_is_checked_before_calling_the_host_resolver() {
    let directory = tempfile::tempdir().unwrap();
    let workspace = WorkspaceReadCapability::open(directory.path(), &[]).unwrap();
    let mut draft = draft();
    draft.members[0].work_mode = StudioWorkMode::Kworker;
    draft.members[0].expert = Some(AgentDefinitionRef {
        id: "personal.review".into(),
        version: "1".into(),
        definition_sha256: "a".repeat(64),
    });
    let result = run(&draft, &workspace, vec![model("Offline", Some(8192), true)]);
    assert!(result.validated.is_none());
    assert!(result.diagnostics.errors.contains(&GroupChatIssue {
        code: Code::GroupChatExpertMode,
        member_index: Some(0)
    }));
}

#[test]
fn current_catalog_validation_creates_a_real_room_without_sending_a_model_request() {
    use crate::{
        group_chat::creation::GroupCreationJournal, test_support::engine_builder::TestEngineBuilder,
    };
    use kcoder_config::{ApiFormat, PrivateDirectory, ProviderAuthentication};
    use sha2::{Digest, Sha256};

    let directory = tempfile::tempdir().unwrap();
    let workspace = directory.path().join("workspace");
    let history = directory.path().join("history");
    std::fs::create_dir(&workspace).unwrap();
    PrivateDirectory::open_or_create(&history).unwrap();
    let mut settings = Settings::default();
    settings.group_chat.enabled = true;
    let mut profile = kcoder_config::default_active_provider_config();
    profile.default_model = "test-v1".into();
    profile.models.clear();
    profile.context_window_tokens = 8192;
    profile.output_headroom_tokens = 512;
    profile.max_output_tokens = 512;
    profile.api_format = ApiFormat::OpenaiChatCompletions;
    profile.authentication = ProviderAuthentication::None;
    profile.endpoint = "http://127.0.0.1:1/v1".into();
    settings.providers.clear();
    settings.providers.insert("Offline".into(), profile);
    settings.apply_provider(Some("Offline")).unwrap();
    let engine = TestEngineBuilder::new(&workspace)
        .settings(settings)
        .build_with_profile_directory();
    let scope = WorkspaceReadCapability::open(&engine.cwd, &[]).unwrap();
    let draft = draft();
    let validated = validate_group_draft(&engine, &draft, &scope, &mut ReadControl::new(), |_| {
        panic!("no expert expected")
    })
    .unwrap();
    assert!(
        validated.diagnostics.errors.is_empty(),
        "{:?}",
        validated.diagnostics
    );
    assert_eq!(
        validated
            .diagnostics
            .estimate
            .unwrap()
            .smallest_context_window,
        8192
    );
    let configuration = validated.validated.unwrap();
    let digest = format!("{:x}", Sha256::digest(serde_json::to_vec(&draft).unwrap()));
    let journal = GroupCreationJournal::open(&history, &engine.cwd).unwrap();
    let created = journal
        .create("catalog-to-room", &digest, 1, |room_id| {
            Ok(configuration.into_configuration(room_id, WorkspaceBaseline::NoRepository {}))
        })
        .unwrap();
    assert_eq!(created.room.last_sequence, 1);
    assert_eq!(
        created.room.members[0].profile.model_selection.provider,
        "Offline"
    );
    assert!(created.new_owner.is_some());
}

#[test]
fn charter_update_reuses_exact_model_limits_and_workspace_attachment_admission() {
    use kcoder_state::group_chat::{GroupAppendOutcome, GroupEventLog, GroupProjectionWriter};
    use kcoder_types::group_chat::{GroupEvent, MemberOffline, OfflineReason};

    let directory = tempfile::tempdir().unwrap();
    std::fs::write(directory.path().join("allowed.txt"), b"room evidence").unwrap();
    std::fs::write(directory.path().join("denied.txt"), b"private fixture").unwrap();
    let workspace =
        WorkspaceReadCapability::open(directory.path(), &[PathBuf::from("denied.txt")]).unwrap();
    let mut draft = draft();
    draft.members[1].provider = "Smaller".into();
    draft.allow_multiple_providers = true;
    let models = vec![
        model("Offline", Some(8192), true),
        model("Smaller", Some(256), true),
    ];
    let room_id = GroupRoomId::new("charter-update");
    let configuration = run(&draft, &workspace, models.clone())
        .validated
        .unwrap()
        .into_configuration(room_id.clone(), WorkspaceBaseline::NoRepository {});
    let storage = tempfile::tempdir().unwrap();
    let mut writer =
        GroupProjectionWriter::new(GroupEventLog::create(storage.path()).unwrap(), room_id);
    assert!(matches!(
        writer
            .append(0, 1, GroupEvent::RoomCreated(configuration))
            .unwrap(),
        GroupAppendOutcome::Committed(_)
    ));
    let room = writer.projection().room().unwrap();
    let validate = |draft: &GroupChatCharterDraft, room: &GroupRoomState, models: &[_]| {
        validate_group_charter_update(
            draft,
            room,
            models,
            &workspace,
            &mut ReadControl::new(),
            |_, _| true,
        )
        .unwrap()
    };
    draft.charter.attachments.push("allowed.txt".into());
    let replacement = validate(&draft.charter, room, &models).unwrap();
    assert_eq!(replacement.attachments[0].path, "allowed.txt");
    draft.charter.attachments = vec!["denied.txt".into()];
    assert_eq!(
        validate(&draft.charter, room, &models).unwrap_err(),
        Code::GroupChatAttachmentUnavailable
    );
    draft.charter.attachments.clear();
    draft.charter.background = "bounded recovery guidance ".repeat(100);
    assert_eq!(
        validate(&draft.charter, room, &models).unwrap_err(),
        Code::GroupChatCharterTooLarge
    );
    assert_eq!(
        validate(&draft.charter, room, &models[..1]).unwrap_err(),
        Code::GroupChatModelUnavailable
    );

    let member_id = room.members[1].profile.member_id.clone();
    assert!(matches!(
        writer
            .append(
                1,
                2,
                GroupEvent::MemberOffline(MemberOffline {
                    member_id,
                    reason: OfflineReason::ModelUnavailable,
                }),
            )
            .unwrap(),
        GroupAppendOutcome::Committed(_)
    ));
    assert!(
        validate(
            &draft.charter,
            writer.projection().room().unwrap(),
            &models[..1],
        )
        .is_ok()
    );
}

#[test]
fn group_chat_blank_drafts_create_rooms_that_wait_for_a_topic() {
    let directory = tempfile::tempdir().unwrap();
    let workspace = WorkspaceReadCapability::open(directory.path(), &[]).unwrap();
    let mut blank = draft();
    blank.charter.topic = String::new();
    blank.charter.goal = String::new();
    let result = run(&blank, &workspace, vec![model("Offline", Some(8192), true)]);
    assert!(
        result.diagnostics.errors.is_empty(),
        "{:?}",
        result.diagnostics
    );
    let configuration = result.validated.unwrap().into_configuration(
        GroupRoomId::new("group-1"),
        WorkspaceBaseline::NoRepository {},
    );
    configuration.validate_shape().unwrap();
    assert!(configuration.charter.is_blank());

    // Without a topic nothing else may be set, and a goal is never only whitespace.
    let mut goal_without_topic = blank.clone();
    goal_without_topic.charter.goal = "Choose".into();
    let mut whitespace_goal = draft();
    whitespace_goal.charter.goal = "  ".into();
    for invalid in [goal_without_topic, whitespace_goal] {
        let result = run(
            &invalid,
            &workspace,
            vec![model("Offline", Some(8192), true)],
        );
        assert_eq!(
            result.diagnostics.errors[0].code,
            Code::GroupChatInvalidDraft
        );
    }
    let mut topic_only = draft();
    topic_only.charter.goal = String::new();
    let result = run(
        &topic_only,
        &workspace,
        vec![model("Offline", Some(8192), true)],
    );
    assert!(
        result.diagnostics.errors.is_empty(),
        "{:?}",
        result.diagnostics
    );
}
