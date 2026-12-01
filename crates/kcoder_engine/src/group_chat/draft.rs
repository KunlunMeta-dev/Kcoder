//! Resolve creation intent into the configuration that may be recorded by a room owner.

use crate::{QueryEngine, provider_runtime::ConfiguredModelProfile};
use anyhow::{Context, Result, ensure};
use kcoder_config::GroupChatSettings;
use kcoder_permissions::PermissionEngine;
use kcoder_tools::group_chat::workspace_read::{
    ReadControl, ReadLimits, WorkspaceReadCapability, WorkspaceRelativePath,
};
use kcoder_types::{
    Message, StudioWorkMode,
    group_chat::{
        Charter, CharterAttachmentRef, GROUP_MAX_CORRECTIONS, GROUP_MIN_MEMBERS, GroupBudget,
        GroupChatBudgetEstimate, GroupChatCharterDraft, GroupChatDraft, GroupChatIssue,
        GroupChatIssueCode as Code, GroupChatMemberDraft, GroupChatValidateResult, GroupMemberId,
        GroupMemberProfile, GroupModelSelection, GroupRole, GroupRoomConfiguration, GroupRoomId,
        GroupRoomPolicy, GroupRoomState, MemberStatus, PinnedExpertRef, WorkspaceBaseline,
    },
};
use std::collections::BTreeSet;
use std::path::Path;

const MAX_ATTACHMENTS: usize = 16;
pub(super) const MAX_ATTACHMENT_BYTES: u64 = 2 * 1024 * 1024;
const MAX_WIRE_TOKENS: u64 = (1 << 53) - 1;
const CLOSING_RESERVE_PERCENT: u8 = 20;

/// Current expert facts from the host's authorized definition resolver.
pub struct GroupDraftExpert {
    pub pinned: PinnedExpertRef,
    pub tools_filtered: bool,
}

pub struct GroupDraftValidation {
    pub diagnostics: GroupChatValidateResult,
    pub validated: Option<ValidatedGroupDraft>,
}

/// Use the same handle-relative protection as member reads and also exclude
/// the actual host history root and freshly loaded denied paths.
pub fn group_draft_workspace(
    engine: &QueryEngine,
    history: &Path,
    live_denied_paths: &[String],
) -> Result<WorkspaceReadCapability> {
    Ok(super::member_call::workspace::open_group_workspace(
        engine,
        history,
        live_denied_paths,
    )?)
}

pub fn group_draft_attachment_allowed(
    engine: &QueryEngine,
    live: &PermissionEngine,
    raw: &str,
    path: &WorkspaceRelativePath,
) -> bool {
    let Ok(original) = engine.permissions.read() else {
        return false;
    };
    let relative = path.to_path_buf();
    let absolute = engine.cwd.join(&relative);
    [
        raw.into(),
        relative.to_string_lossy(),
        absolute.to_string_lossy(),
    ]
    .into_iter()
    .all(|file_path| {
        let input = serde_json::json!({"file_path": file_path});
        !original.is_explicitly_denied("read", &input) && !live.is_explicitly_denied("read", &input)
    })
}

/// All fields are produced by validation. The host supplies its observed baseline
/// and stable room identity when preparing the creation transaction.
pub struct ValidatedGroupDraft {
    charter: Charter,
    members: Vec<GroupMemberProfile>,
    author: GroupMemberId,
    budget: GroupBudget,
    policy: GroupRoomPolicy,
    web_enabled: bool,
    language: String,
}

impl ValidatedGroupDraft {
    pub fn into_configuration(
        self,
        room_id: GroupRoomId,
        baseline: WorkspaceBaseline,
    ) -> GroupRoomConfiguration {
        GroupRoomConfiguration {
            room_id,
            charter: self.charter,
            charter_revision: 1,
            members: self.members,
            author: self.author,
            baseline,
            budget: self.budget,
            policy: self.policy,
            web_enabled: self.web_enabled,
            language: self.language,
        }
    }
}

/// Use the host's current exact model resolver and an already scoped workspace
/// capability. This performs no model request and does not grant member authority.
pub fn validate_group_draft(
    engine: &QueryEngine,
    draft: &GroupChatDraft,
    workspace: &WorkspaceReadCapability,
    control: &mut ReadControl<'_>,
    resolve_expert: impl FnMut(&GroupChatMemberDraft) -> Result<GroupDraftExpert, Code>,
) -> Result<GroupDraftValidation> {
    ensure!(
        workspace.root_path() == engine.cwd,
        "group draft workspace capability has a different root"
    );
    let settings = engine
        .settings
        .read()
        .ok()
        .context("settings unavailable")?
        .group_chat;
    let permissions = engine
        .permissions
        .read()
        .ok()
        .context("permissions unavailable")?
        .clone();
    validate_group_draft_with_catalog(
        draft,
        settings,
        workspace,
        control,
        |raw, path| group_draft_attachment_allowed(engine, &permissions, raw, path),
        || engine.current_configured_model_profiles(),
        resolve_expert,
    )
}

pub fn validate_group_draft_with_catalog(
    draft: &GroupChatDraft,
    settings: GroupChatSettings,
    workspace: &WorkspaceReadCapability,
    control: &mut ReadControl<'_>,
    attachment_allowed: impl Fn(&str, &WorkspaceRelativePath) -> bool,
    load_models: impl FnOnce() -> Result<Vec<ConfiguredModelProfile>>,
    mut resolve_expert: impl FnMut(&GroupChatMemberDraft) -> Result<GroupDraftExpert, Code>,
) -> Result<GroupDraftValidation> {
    let mut diagnostics = GroupChatValidateResult {
        errors: Vec::new(),
        warnings: Vec::new(),
        estimate: None,
    };
    let capture = settings.capture()?;
    // Absent limits stay absent: no product limit unless the user or settings set one.
    let budget = GroupBudget {
        discussion_messages: draft
            .budget
            .discussion_messages
            .or(capture.initial_discussion_messages),
        total_tokens: draft.budget.total_tokens,
        closing_reserve_percent: CLOSING_RESERVE_PERCENT,
    };
    // The recorder is extra to the member ceiling and never the author: the author arbitrates
    // and writes the plan, so it must be one of the deliberating members.
    let recorders = draft
        .members
        .iter()
        .enumerate()
        .filter(|(_, member)| member.role == Some(GroupRole::Recorder))
        .map(|(index, _)| index);
    let deliberating = draft.members.len() - recorders.clone().count();
    if !settings.enabled {
        push(&mut diagnostics.errors, Code::GroupChatDisabled, None);
    } else if !(GROUP_MIN_MEMBERS..=settings.max_members).contains(&deliberating)
        || draft.author >= draft.members.len()
        || recorders.clone().count() > 1
        || recorders.clone().any(|index| index == draft.author)
        || !draft.charter.corrections.is_empty()
        || !charter_draft_is_well_formed(&draft.charter)
        || draft.charter.attachments.len() > MAX_ATTACHMENTS
        || !GroupMemberId::new(&draft.language).is_valid()
        || budget.validate_shape().is_err()
        || budget
            .total_tokens
            .is_some_and(|limit| limit > MAX_WIRE_TOKENS)
    {
        push(&mut diagnostics.errors, Code::GroupChatInvalidDraft, None);
    } else if charter_characters(&draft.charter) > capture.policy.max_charter_chars as usize {
        push(
            &mut diagnostics.errors,
            Code::GroupChatCharterTooLarge,
            None,
        );
    }
    if !diagnostics.errors.is_empty() {
        return Ok(GroupDraftValidation {
            diagnostics,
            validated: None,
        });
    }

    let models = load_models()?;
    let mut names = BTreeSet::new();
    let mut providers = BTreeSet::new();
    let mut selections = BTreeSet::new();
    let mut members = Vec::with_capacity(draft.members.len());
    let mut smallest_window = None::<usize>;
    let (attachments, has_images) = read_attachments(
        &draft.charter,
        workspace,
        control,
        attachment_allowed,
        &mut diagnostics.errors,
    )?;

    for (index, member) in draft.members.iter().enumerate() {
        let identity = GroupMemberId::new(format!("member-{}", index + 1));
        let model_selection = GroupModelSelection {
            provider: member.provider.clone(),
            model: member.model.clone(),
        };
        let profile = GroupMemberProfile {
            member_id: identity,
            display_name: member.display_name.clone(),
            system_prompt: member.system_prompt.clone(),
            alias: format!("Member {}", index + 1),
            work_mode: member.work_mode,
            expert: None,
            model_selection,
            role: member.role,
        };
        if profile.validate_shape().is_err() || !names.insert(member.display_name.as_str()) {
            push(
                &mut diagnostics.errors,
                Code::GroupChatInvalidDraft,
                Some(index),
            );
            continue;
        }
        providers.insert(member.provider.as_str());
        selections.insert((member.provider.as_str(), member.model.as_str()));
        let configuration = configured_model(&models, &member.provider, &member.model);
        match configuration {
            None => push(
                &mut diagnostics.errors,
                Code::GroupChatModelUnavailable,
                Some(index),
            ),
            Some(configuration) => {
                if !configuration.tools || !configuration.text {
                    push(
                        &mut diagnostics.errors,
                        Code::GroupChatModelNoTools,
                        Some(index),
                    );
                }
                if let Some(limit) = configuration
                    .context_window_tokens
                    .filter(|limit| *limit > 0)
                {
                    smallest_window =
                        Some(smallest_window.map_or(limit, |window| window.min(limit)));
                } else {
                    push(
                        &mut diagnostics.errors,
                        Code::GroupChatModelLimitsMissing,
                        Some(index),
                    );
                }
                if has_images && !configuration.vision {
                    push(
                        &mut diagnostics.warnings,
                        Code::GroupChatImageUnsupported,
                        Some(index),
                    );
                }
            }
        }
        let expert = if let Some(reference) = &member.expert {
            if member.work_mode != StudioWorkMode::Kcoder {
                push(
                    &mut diagnostics.errors,
                    Code::GroupChatExpertMode,
                    Some(index),
                );
                None
            } else if !reference.is_valid() {
                push(
                    &mut diagnostics.errors,
                    Code::GroupChatExpertUnavailable,
                    Some(index),
                );
                None
            } else {
                match resolve_expert(member) {
                    Ok(expert)
                        if expert.pinned.definition == *reference
                            && expert.pinned.validate_shape().is_ok() =>
                    {
                        if expert.tools_filtered {
                            push(
                                &mut diagnostics.warnings,
                                Code::GroupChatExpertToolsFiltered,
                                Some(index),
                            );
                        }
                        Some(expert.pinned)
                    }
                    Ok(_) => {
                        push(
                            &mut diagnostics.errors,
                            Code::GroupChatExpertUnavailable,
                            Some(index),
                        );
                        None
                    }
                    Err(code) => {
                        push(&mut diagnostics.errors, code, Some(index));
                        None
                    }
                }
            }
        } else {
            None
        };
        members.push(GroupMemberProfile { expert, ..profile });
    }

    if providers.len() > 1 && !draft.allow_multiple_providers {
        push(
            &mut diagnostics.errors,
            Code::GroupChatConfirmMultipleProviders,
            None,
        );
    } else if selections.len() == 1 {
        push(&mut diagnostics.warnings, Code::GroupChatSingleModel, None);
    } else if providers.len() == 1 {
        push(
            &mut diagnostics.warnings,
            Code::GroupChatSingleProvider,
            None,
        );
    }
    let charter = Charter {
        // A correction amends a running room, so a new room starts without any.
        corrections: Vec::new(),
        // A source conversation is captured by Native after validation.
        source: None,
        topic: draft.charter.topic.clone(),
        goal: draft.charter.goal.clone(),
        background: draft.charter.background.clone(),
        attachments,
    };
    if let Some(window) = smallest_window {
        let charter_tokens = charter_tokens(&charter)? as u64;
        if charter_tokens > (window / 2) as u64 {
            push(
                &mut diagnostics.errors,
                Code::GroupChatCharterTooLarge,
                None,
            );
        }
        let closing_tokens = budget.closing_reserve_tokens();
        diagnostics.estimate = Some(GroupChatBudgetEstimate {
            charter_tokens,
            smallest_context_window: window as u64,
            discussion_tokens: budget
                .total_tokens
                .zip(closing_tokens)
                .map(|(limit, closing)| limit - closing),
            closing_tokens,
        });
    }

    let validated = diagnostics.errors.is_empty().then(|| ValidatedGroupDraft {
        charter,
        author: members[draft.author].member_id.clone(),
        members,
        budget,
        policy: capture.policy,
        web_enabled: draft.web_enabled,
        language: draft.language.clone(),
    });
    Ok(GroupDraftValidation {
        diagnostics,
        validated,
    })
}

/// Validate a replacement with the original room policy and the current exact model catalog.
/// A room may be created blank and get its topic later from the room composer. A charter
/// without a topic must then carry nothing else; a goal is optional but never only
/// whitespace. Matches `Charter::validate_shape`.
fn charter_draft_is_well_formed(charter: &GroupChatCharterDraft) -> bool {
    let blank = charter.goal.is_empty()
        && charter.background.is_empty()
        && charter.attachments.is_empty()
        && charter.corrections.is_empty();
    (!charter.topic.trim().is_empty() || blank)
        && (charter.goal.is_empty() || !charter.goal.trim().is_empty())
}

pub fn validate_group_charter_update(
    draft: &GroupChatCharterDraft,
    room: &GroupRoomState,
    models: &[ConfiguredModelProfile],
    workspace: &WorkspaceReadCapability,
    control: &mut ReadControl<'_>,
    attachment_allowed: impl Fn(&str, &WorkspaceRelativePath) -> bool,
) -> Result<Result<Charter, Code>> {
    // An update always names the topic; the goal stays optional.
    if draft.topic.trim().is_empty()
        || !charter_draft_is_well_formed(draft)
        || draft.attachments.len() > MAX_ATTACHMENTS
        || draft.corrections.len() > GROUP_MAX_CORRECTIONS
        || !draft.corrections.starts_with(&room.charter.corrections)
        || draft.corrections.iter().any(|text| text.trim().is_empty())
    {
        return Ok(Err(Code::GroupChatInvalidDraft));
    }
    if charter_characters(draft) > room.policy.max_charter_chars as usize {
        return Ok(Err(Code::GroupChatCharterTooLarge));
    }
    let mut smallest = None::<usize>;
    for member in room
        .members
        .iter()
        .filter(|member| matches!(member.status, MemberStatus::Online {}))
    {
        let selected = &member.profile.model_selection;
        let Some(configuration) = configured_model(models, &selected.provider, &selected.model)
        else {
            return Ok(Err(Code::GroupChatModelUnavailable));
        };
        let Some(window) = configuration
            .context_window_tokens
            .filter(|window| *window > 0)
        else {
            return Ok(Err(Code::GroupChatModelLimitsMissing));
        };
        smallest = Some(smallest.map_or(window, |limit| limit.min(window)));
    }
    let Some(window) = smallest else {
        return Ok(Err(Code::GroupChatModelUnavailable));
    };
    let mut errors = Vec::new();
    let (attachments, _) =
        read_attachments(draft, workspace, control, attachment_allowed, &mut errors)?;
    if let Some(issue) = errors.first() {
        return Ok(Err(issue.code));
    }
    let charter = Charter {
        corrections: draft.corrections.clone(),
        // The coordinator keeps the room's source conversation on an update.
        source: None,
        topic: draft.topic.clone(),
        goal: draft.goal.clone(),
        background: draft.background.clone(),
        attachments,
    };
    if !charter_fits_model_window(&charter, window)? {
        return Ok(Err(Code::GroupChatCharterTooLarge));
    }
    Ok(Ok(charter))
}

fn charter_characters(draft: &GroupChatCharterDraft) -> usize {
    [&draft.topic, &draft.goal, &draft.background]
        .into_iter()
        .chain(&draft.corrections)
        .map(|text| text.chars().count())
        .sum()
}

fn charter_tokens(charter: &Charter) -> Result<usize> {
    let encoded = serde_json::to_string(charter)?;
    Ok(crate::context::ContextManager::estimate_tokens(&[
        Message::user_text(encoded),
    ]))
}

fn configured_model<'a>(
    models: &'a [ConfiguredModelProfile],
    provider: &str,
    model: &str,
) -> Option<&'a kcoder_types::ModelConfigurationSummary> {
    models
        .iter()
        .find(|profile| {
            profile.available && profile.profile_name == provider && profile.model == model
        })
        .and_then(|profile| profile.configuration.as_ref())
        .filter(|configuration| {
            configuration.provider_id.as_deref() == Some(provider)
                && configuration.model_id == model
        })
}

pub(crate) fn charter_fits_model_window(charter: &Charter, window: usize) -> Result<bool> {
    Ok(charter_tokens(charter)? <= window / 2)
}

fn read_attachments(
    draft: &GroupChatCharterDraft,
    workspace: &WorkspaceReadCapability,
    control: &mut ReadControl<'_>,
    attachment_allowed: impl Fn(&str, &WorkspaceRelativePath) -> bool,
    errors: &mut Vec<GroupChatIssue>,
) -> Result<(Vec<CharterAttachmentRef>, bool)> {
    let mut paths = BTreeSet::new();
    let mut refs = Vec::with_capacity(draft.attachments.len());
    let mut has_images = false;
    let limit = ReadLimits::new(MAX_ATTACHMENT_BYTES)?;
    for selection in &draft.attachments {
        let attachment = WorkspaceRelativePath::parse(selection).and_then(|path| {
            if !paths.insert(path.clone()) || !attachment_allowed(selection, &path) {
                return Ok(None);
            }
            let snapshot = workspace.read_file(&path, limit, control)?;
            Ok(attachment_allowed(selection, &path).then_some(snapshot))
        });
        match attachment {
            Ok(Some(snapshot)) => {
                let bytes = snapshot.bytes();
                has_images |= bytes.starts_with(b"\x89PNG\r\n\x1a\n")
                    || bytes.starts_with(b"\xff\xd8\xff")
                    || bytes.starts_with(b"GIF87a")
                    || bytes.starts_with(b"GIF89a")
                    || bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP");
                refs.push(CharterAttachmentRef {
                    path: snapshot
                        .path()
                        .components()
                        .map(|part| part.to_string_lossy())
                        .collect::<Vec<_>>()
                        .join("/"),
                    content_sha256: snapshot.sha256().into(),
                });
            }
            Ok(None) | Err(_) => push(errors, Code::GroupChatAttachmentUnavailable, None),
        }
    }
    Ok((refs, has_images))
}

fn push(issues: &mut Vec<GroupChatIssue>, code: Code, member_index: Option<usize>) {
    issues.push(GroupChatIssue { code, member_index });
}

#[cfg(test)]
mod tests;
