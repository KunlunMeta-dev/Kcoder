//! Offline group-chat prerequisites for pinned personal experts.
//!
//! These tests drive the real selection, Native identity and ResourceStore paths with
//! owned temporary profiles. They cover a personal profile only: no organization PDP
//! decision is exercised, and no native GroupChat fork admission exists yet. The
//! Native-authorized fork rejection stays covered by the Engine preflight test
//! `group_chat_preflight_native_host_requires_original_parent_admission`.
use super::*;
use crate::app_server::integrations::core::{
    NativeIdentity, NativeIntegrationContext, capture_scope,
};
use anyhow::Context;
use kcoder_api::{ApiErrorKind, Provider, ProviderStream};
use kcoder_config::PrivateDirectory;
use kcoder_state::integrations::resources::ResourceStore;
use kcoder_types::MessagesRequest;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    ffi::OsStr,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

const PROVIDER: &str = "group-chat-preflight-offline";
const MODEL: &str = "group-chat-preflight-model";
const EXPERT: &str = "personal.reviewer";
const NOW_MS: u64 = 1_793_612_000_000;

/// Counts every model operation; the expected count in this module is always zero.
struct CountingProvider(Arc<AtomicUsize>);

impl Provider for CountingProvider {
    fn name(&self) -> &'static str {
        PROVIDER
    }
    fn supports_client_runtime_reconfiguration(&self) -> bool {
        false
    }
    fn stream_messages(&self, _: MessagesRequest) -> Result<ProviderStream, ApiErrorKind> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(Box::pin(futures::stream::empty()))
    }
}

/// One private root holding a Native profile, a workspace and Engine storage.
/// The Native profile, Office data and Engine storage under test all live here, and no
/// fixture needs the source checkout. Engine construction still performs its normal
/// read-only user-settings discovery, so isolated runs must set `KCODER_CONFIG_DIR`.
struct OwnedProfile {
    engine: QueryEngine,
    calls: Arc<AtomicUsize>,
    root: PathBuf,
    profile: PathBuf,
    workspace: PathBuf,
    _temp: tempfile::TempDir,
}

impl OwnedProfile {
    fn new() -> Result<Self> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let parent = PrivateDirectory::open_existing(&root)?;
        for child in ["profile", "workspace", "storage"] {
            parent.create_private_child(OsStr::new(child))?;
        }
        let profile = root.join("profile");
        let workspace = root.join("workspace");
        let calls = Arc::new(AtomicUsize::new(0));
        let engine = engine_in(&root, &profile, &workspace, &calls)?;
        Ok(Self {
            engine,
            calls,
            root,
            profile,
            workspace,
            _temp: temp,
        })
    }

    /// A newly built Engine on the same profile holds no state from earlier Engines.
    fn fresh_engine(&self, workspace: &Path) -> Result<QueryEngine> {
        engine_in(&self.root, &self.profile, workspace, &self.calls)
    }

    fn second_workspace(&self) -> Result<PathBuf> {
        PrivateDirectory::open_existing(&self.root)?
            .create_private_child(OsStr::new("workspace-two"))?;
        Ok(self.root.join("workspace-two"))
    }

    fn model_calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

fn engine_in(
    root: &Path,
    profile: &Path,
    workspace: &Path,
    calls: &Arc<AtomicUsize>,
) -> Result<QueryEngine> {
    let settings = kcoder_config::Settings {
        training_mode: true,
        active_provider: Some(PROVIDER.into()),
        model: MODEL.into(),
        ..Default::default()
    };
    let storage = kcoder_config::create_private_temp_dir_in(
        &root.join("storage"),
        "group-chat-preflight-engine",
    )?;
    let services = kcoder_engine::WorkspaceRuntimeServices::new(workspace, "group-chat-preflight")
        .with_private_client_storage(Arc::new(storage));
    Ok(QueryEngine::try_new_for_client_with_services(
        Arc::new(CountingProvider(calls.clone())),
        kcoder_state::AppState::new(workspace),
        kcoder_tools::ToolRegistry::new(),
        kcoder_permissions::PermissionEngine::from_settings(&settings),
        settings,
        kcoder_memory::MemoryManager::global_only(kcoder_memory::MemoryStore::empty()),
        kcoder_skills::SkillRegistry::empty(),
        Arc::new(kcoder_tools::DenyAllUserQuestioner),
        workspace.to_path_buf(),
        Some(true),
        services,
    )?
    .with_settings_persistence_path(profile.join("settings.json")))
}

fn resources(native: &NativeIntegrationContext) -> Result<AgentResources> {
    AgentResources::for_paths(native.profile_path()?, native.workspace_path()?)
}

fn resource_store(native: &NativeIntegrationContext) -> Result<ResourceStore> {
    resources(native)?
        .store(Some("group-chat-preflight-resource-store"))?
        .map(|(_, store)| store)
        .context("owned resource store missing")
}

fn definition(id: &str, instructions: &str, overrides: Value) -> Result<AgentDefinition> {
    let mut value = json!({"schemaVersion":1,"id":id,"scope":"personal","title":"Reviewer",
        "description":"Reviews a proposal","language":"en","inputSchema":{"type":"object"},
        "instructions":instructions,"modelSelection":{"kind":"inherit_current"},
        "outputKinds":["document"],"acceptanceCriteria":["State the evidence"],
        "externalSend":"deny"});
    if let (Some(base), Value::Object(extra)) = (value.as_object_mut(), overrides) {
        base.extend(extra);
    }
    Ok(serde_json::from_value(value)?)
}

fn publish(
    store: &ResourceStore,
    definition: AgentDefinition,
    version: &str,
) -> Result<AgentDefinitionVersion> {
    let id = definition.id.clone();
    let expected = store.read_draft(&id)?.map(|draft| draft.revision);
    let draft = store.save_draft(
        &format!("draft-{id}-{version}"),
        definition,
        expected,
        NOW_MS,
    )?;
    store.save_version(
        &format!("version-{id}-{version}"),
        &id,
        version,
        draft.revision,
        NOW_MS,
    )
}

fn reference(saved: &AgentDefinitionVersion) -> AgentDefinitionRef {
    AgentDefinitionRef {
        id: saved.definition.id.clone(),
        version: saved.version.clone(),
        definition_sha256: saved.definition_sha256.clone(),
    }
}

fn published(
    fixture: &OwnedProfile,
    overrides: Value,
) -> Result<(NativeIntegrationContext, ResourceStore, AgentDefinitionRef)> {
    let native = capture_scope(&fixture.engine)?;
    let store = resource_store(&native)?;
    let saved = publish(&store, definition(EXPERT, "Version one", overrides)?, "1.0")?;
    let reference = reference(&saved);
    Ok((native, store, reference))
}

fn rejected<T>(result: Result<T>) -> String {
    match result {
        Ok(_) => panic!("the request must be rejected"),
        Err(error) => error.to_string(),
    }
}

/// The relative path and exact bytes of every entry below `root`.
fn tree(root: &Path) -> Result<BTreeMap<PathBuf, Option<Vec<u8>>>> {
    let mut entries = BTreeMap::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        for entry in std::fs::read_dir(&directory)? {
            let path = entry?.path();
            let relative = path.strip_prefix(root)?.to_path_buf();
            if std::fs::symlink_metadata(&path)?.is_dir() {
                entries.insert(relative, None);
                pending.push(path);
            } else {
                entries.insert(relative, Some(std::fs::read(&path)?));
            }
        }
    }
    Ok(entries)
}

fn global_scope(native: &NativeIntegrationContext) -> IntegrationScope {
    let mut global = native.scope().clone();
    global.workspace_id = IntegrationNullable::Null;
    global
}

/// Write the stored revocation through the real identity record and reread it from disk.
fn revoke(fixture: &OwnedProfile, global: &IntegrationScope) -> Result<()> {
    let profile = PrivateDirectory::open_existing(&fixture.profile)?;
    let identity = NativeIdentity::observe(&profile, global)?.context("identity missing")?;
    let before = identity.snapshot(&profile)?;
    assert!(before.enabled);
    identity.disable(
        &profile,
        "group-chat-preflight-revocation",
        before.revision,
        NOW_MS,
    )?;
    drop(identity);
    let reopened = NativeIdentity::observe(&profile, global)?.context("identity missing")?;
    let stored = reopened.snapshot(&profile)?;
    assert!(!stored.enabled);
    assert_eq!(stored.revision, before.revision + 1);
    assert_ne!(stored.generation, before.generation);
    Ok(())
}

#[test]
fn group_chat_preflight_fixture_is_a_personal_profile_without_an_organization_pdp() -> Result<()> {
    let fixture = OwnedProfile::new()?;
    let native = capture_scope(&fixture.engine)?;
    assert!(native.scope().organization_id.is_none());
    assert_eq!(native.organization_policy_revision()?, None);
    // A personal profile makes no resource decision, so these only re-verify identity.
    assert_eq!(
        resources(&native)?
            .authorize("agent.definition.execute", "group-chat-preflight-personal",)?,
        None
    );
    assert!(
        resources(&native)?
            .authorize(
                "office.assistant.group-chat",
                "group-chat-preflight-unknown-action",
            )
            .is_err()
    );
    Ok(())
}

// Plain `#[test]`: no Tokio runtime, ThreadManager, connection or turn exists here.
#[test]
fn group_chat_preflight_pinned_selection_needs_no_host_or_turn_and_changes_nothing() -> Result<()> {
    let fixture = OwnedProfile::new()?;
    let (native, store, reference) = published(&fixture, json!({}))?;
    let parent_session = fixture.engine.session_id();
    let parent_configuration = fixture.engine.state.agent_configuration();
    assert_eq!(parent_configuration, (0, None));
    let profile_before = tree(&fixture.profile)?;

    let binding = selection(&fixture.engine, Some(&reference))?.context("binding missing")?;

    assert_eq!(binding.definition, reference);
    assert_eq!(
        binding.owner,
        IntegrationOwner::from(resources(&native)?.scope())
    );
    assert_eq!(binding.title, "Reviewer");
    assert_eq!(binding.source, AgentTaskSource::Expert);
    assert_eq!(binding.source_id, None);
    assert!(selection(&fixture.engine, None)?.is_none());

    let selected = AgentDefinitionSelection::read(resources(&native)?, &entity_ref(&reference))?;
    assert_eq!(selected.definition().id, reference.id);
    assert_eq!(selected.definition().instructions, "Version one");
    assert_eq!(
        format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(selected.definition())?)
        ),
        reference.definition_sha256
    );
    assert_eq!(
        store
            .read_version(&reference.id, &reference.version)?
            .context("saved version missing")?
            .definition,
        *selected.definition()
    );

    assert_eq!(fixture.engine.session_id(), parent_session);
    assert_eq!(
        fixture.engine.state.agent_configuration(),
        parent_configuration
    );
    assert!(fixture.engine.state.messages().is_empty());
    assert!(fixture.engine.agent_definition_context().is_none());
    assert!(fixture.engine.agent_turn_configuration().is_none());
    assert_eq!(fixture.engine.settings.read().unwrap().model, MODEL);
    assert_eq!(tree(&fixture.profile)?, profile_before);
    assert_eq!(fixture.model_calls(), 0);
    Ok(())
}

#[test]
fn group_chat_preflight_wrong_pins_never_fall_back_to_another_version() -> Result<()> {
    let fixture = OwnedProfile::new()?;
    let (_native, store, first) = published(&fixture, json!({}))?;
    let second = reference(&publish(
        &store,
        definition(EXPERT, "Version two", json!({}))?,
        "2.0",
    )?);
    assert_ne!(first.definition_sha256, second.definition_sha256);
    let engine = &fixture.engine;

    let mut crossed = first.clone();
    crossed.definition_sha256 = second.definition_sha256.clone();
    let mut unknown_hash = first.clone();
    unknown_hash.definition_sha256 = "0".repeat(64);
    for wrong in [&crossed, &unknown_hash] {
        assert_eq!(
            rejected(selection(engine, Some(wrong))),
            "CHANNEL_ASSISTANT_VERSION_CHANGED"
        );
    }

    let mut missing_version = first.clone();
    missing_version.version = "3.0".into();
    let mut missing_expert = first.clone();
    missing_expert.id = "personal.absent".into();
    for missing in [&missing_version, &missing_expert] {
        assert_eq!(
            rejected(selection(engine, Some(missing))),
            "CHANNEL_ASSISTANT_VERSION_UNAVAILABLE"
        );
    }

    let mut uppercase = first.clone();
    uppercase.definition_sha256 = first.definition_sha256.to_uppercase();
    let mut short = first.clone();
    short.definition_sha256.pop();
    let mut empty_version = first.clone();
    empty_version.version.clear();
    for malformed in [&uppercase, &short, &empty_version] {
        assert_eq!(
            rejected(selection(engine, Some(malformed))),
            "AGENT_DEFINITION_INVALID"
        );
    }

    assert_eq!(
        selection(engine, Some(&first))?
            .context("binding missing")?
            .definition,
        first
    );
    assert_eq!(
        selection(engine, Some(&second))?
            .context("binding missing")?
            .definition,
        second
    );
    assert_eq!(engine.state.agent_configuration(), (0, None));
    assert_eq!(fixture.model_calls(), 0);
    Ok(())
}

#[test]
fn group_chat_preflight_saved_versions_stay_immutable_and_archiving_fails_closed() -> Result<()> {
    let fixture = OwnedProfile::new()?;
    let (native, store, first) = published(&fixture, json!({}))?;
    let second = reference(&publish(
        &store,
        definition(EXPERT, "Version two", json!({}))?,
        "2.0",
    )?);
    let revision = store.read_draft(EXPERT)?.context("draft missing")?.revision;
    assert_eq!(
        rejected(store.save_version(
            "overwrite-first-version",
            EXPERT,
            &first.version,
            revision,
            NOW_MS
        )),
        "OFFICE_VERSION_IMMUTABLE"
    );
    let held = AgentDefinitionSelection::read(resources(&native)?, &entity_ref(&first))?;
    held.verify_current()?;

    store.archive_version("archive-first-version", EXPERT, &first.version)?;

    assert_eq!(
        rejected(selection(&fixture.engine, Some(&first))),
        "CHANNEL_ASSISTANT_VERSION_CHANGED"
    );
    assert_eq!(
        rejected(held.verify_current()),
        "CHANNEL_ASSISTANT_VERSION_CHANGED"
    );
    assert_eq!(
        selection(&fixture.engine, Some(&second))?
            .context("binding missing")?
            .definition,
        second
    );
    assert_eq!(fixture.model_calls(), 0);
    Ok(())
}

#[test]
fn group_chat_preflight_reference_does_not_cross_profiles_or_workspaces() -> Result<()> {
    let owner = OwnedProfile::new()?;
    let (native, _store, reference) = published(&owner, json!({}))?;

    // A separate profile without an Office domain has nothing to resolve.
    let other = OwnedProfile::new()?;
    assert_eq!(
        rejected(selection(&other.engine, Some(&reference))),
        "CHANNEL_ASSISTANT_STORE_UNAVAILABLE"
    );

    // A separate profile with its own, different expert never reads the owner's store.
    let other_native = capture_scope(&other.engine)?;
    let other_store = resource_store(&other_native)?;
    let different = publish(
        &other_store,
        definition(EXPERT, "Different content", json!({}))?,
        "1.0",
    )?;
    assert_eq!(
        rejected(selection(&other.engine, Some(&reference))),
        "CHANNEL_ASSISTANT_VERSION_CHANGED"
    );
    assert_ne!(different.definition_sha256, reference.definition_sha256);

    // The same profile in another workspace is a different owner with its own domain.
    let workspace = owner.second_workspace()?;
    let peer = owner.fresh_engine(&workspace)?;
    assert_ne!(
        IntegrationOwner::from(AgentResources::capture(&peer)?.scope()),
        IntegrationOwner::from(resources(&native)?.scope())
    );
    assert_eq!(
        rejected(selection(&peer, Some(&reference))),
        "CHANNEL_ASSISTANT_STORE_UNAVAILABLE"
    );
    assert_eq!(owner.model_calls() + other.model_calls(), 0);
    Ok(())
}

#[test]
fn group_chat_preflight_identical_content_elsewhere_resolves_only_to_its_own_owner() -> Result<()> {
    let owner = OwnedProfile::new()?;
    let (native, _store, reference) = published(&owner, json!({}))?;
    let original = selection(&owner.engine, Some(&reference))?.context("binding missing")?;

    let other = OwnedProfile::new()?;
    let other_native = capture_scope(&other.engine)?;
    let same_content = publish(
        &resource_store(&other_native)?,
        definition(EXPERT, "Version one", json!({}))?,
        "1.0",
    )?;
    assert_eq!(same_content.definition_sha256, reference.definition_sha256);

    // The hash names content only. Ownership always comes from the captured Native scope.
    let resolved = selection(&other.engine, Some(&reference))?.context("binding missing")?;
    assert_eq!(resolved.definition, original.definition);
    assert_eq!(
        resolved.owner,
        IntegrationOwner::from(resources(&other_native)?.scope())
    );
    assert_ne!(
        resolved.owner,
        IntegrationOwner::from(resources(&native)?.scope())
    );

    // A binding carried over from another owner is refused before any turn is configured.
    other.engine.state.bind_agent_definition(original)?;
    assert_eq!(
        rejected(configure(other.engine.clone())),
        "AGENT_DEFINITION_OWNER_CHANGED"
    );
    assert_eq!(owner.model_calls() + other.model_calls(), 0);
    Ok(())
}

#[test]
fn group_chat_preflight_stored_revocation_stops_fresh_and_captured_selection() -> Result<()> {
    let fixture = OwnedProfile::new()?;
    let (native, store, reference) = published(&fixture, json!({}))?;
    let global = global_scope(&native);
    let held = AgentDefinitionSelection::read(resources(&native)?, &entity_ref(&reference))?;
    held.verify_current()?;
    held.personalized_definition()?;
    assert!(selection(&fixture.engine, Some(&reference))?.is_some());
    let bound_engine = bind(fixture.fresh_engine(&fixture.workspace)?, &reference)?;
    configure(bound_engine.clone())?;

    // An unrelated profile proves the revocation is this identity's, not a global failure.
    let peer = OwnedProfile::new()?;
    let (_peer_native, _peer_store, peer_reference) = published(&peer, json!({}))?;

    revoke(&fixture, &global)?;

    const REVOKED: &str = "INTEGRATION_IDENTITY_REVOKED";
    assert_eq!(rejected(native.verify()), REVOKED);
    assert_eq!(rejected(capture_scope(&fixture.engine)), REVOKED);
    // Workspace resources remain accessible to ordinary tasks. A group operation
    // must separately recheck its revoked Native identity before using the pin.
    assert!(selection(&fixture.engine, Some(&reference))?.is_some());
    configure(bound_engine)?;
    held.verify_current()?;
    assert_eq!(
        resolve_group_expert(
            &native,
            &fixture.engine.session_id(),
            &reference,
            &GroupModelSelection {
                provider: PROVIDER.into(),
                model: MODEL.into()
            }
        )
        .unwrap_err(),
        Code::GroupChatExpertUnavailable
    );
    // Refusal comes from the identity record: the version itself is still stored.
    assert!(
        store
            .read_version(&reference.id, &reference.version)?
            .is_some()
    );
    assert!(selection(&peer.engine, Some(&peer_reference))?.is_some());
    assert_eq!(fixture.model_calls() + peer.model_calls(), 0);
    Ok(())
}

#[test]
fn group_chat_preflight_a_held_definition_value_is_not_revocation_evidence() -> Result<()> {
    let fixture = OwnedProfile::new()?;
    let (native, _store, reference) = published(&fixture, json!({}))?;
    let global = global_scope(&native);
    let held = AgentDefinitionSelection::read(resources(&native)?, &entity_ref(&reference))?;
    let value = held.definition().clone();
    let snapshot = fixture
        .engine
        .clone()
        .with_agent_definition_context(value.clone())?;

    revoke(&fixture, &global)?;

    // The Engine neither observes nor re-checks authority, so a value or an installed
    // snapshot outlives revocation. Each member call must re-read through selection.
    assert!(snapshot.agent_definition_context().is_some());
    assert!(
        fixture
            .engine
            .clone()
            .with_agent_definition_context(value)
            .is_ok()
    );
    assert_eq!(rejected(native.verify()), "INTEGRATION_IDENTITY_REVOKED");
    assert_eq!(fixture.model_calls(), 0);
    Ok(())
}

#[test]
fn group_chat_preflight_resource_bearing_definitions_keep_original_admission() -> Result<()> {
    let fixture = OwnedProfile::new()?;
    let native = capture_scope(&fixture.engine)?;
    let store = resource_store(&native)?;
    let cases = [
        (
            "personal.resource",
            json!({"resources":[{"kind":"dataset","id":"sales","revision":"1"}]}),
        ),
        (
            "personal.capability",
            json!({"capabilities":[{"capabilityId":"spreadsheet"}]}),
        ),
        (
            "personal.workflow",
            json!({"workflowRef":{"definitionId":"review","version":1}}),
        ),
    ];
    for (id, overrides) in cases {
        let saved = publish(&store, definition(id, "Bounded", overrides)?, "1.0")?;
        let reference = reference(&saved);
        assert_eq!(
            rejected(selection(&fixture.engine, Some(&reference))),
            "AGENT_RESOURCE_ADMISSION_REQUIRED"
        );
        assert_eq!(
            rejected(bind(fixture.engine.clone(), &reference)),
            "AGENT_RESOURCE_ADMISSION_REQUIRED"
        );
    }
    assert_eq!(fixture.engine.state.agent_configuration(), (0, None));
    assert_eq!(fixture.model_calls(), 0);
    Ok(())
}

#[test]
fn group_chat_preflight_auto_policy_requires_explicit_model_resolution() -> Result<()> {
    let fixture = OwnedProfile::new()?;
    let (_native, _store, reference) = published(
        &fixture,
        json!({"modelSelection":{"kind":"auto_policy","id":"balanced","version":"1"}}),
    )?;
    assert_eq!(
        rejected(selection(&fixture.engine, Some(&reference))),
        "AGENT_EXPLICIT_MODEL_RESOLUTION_REQUIRED"
    );
    assert_eq!(
        rejected(bind(fixture.engine.clone(), &reference)),
        "AGENT_EXPLICIT_MODEL_RESOLUTION_REQUIRED"
    );
    assert_eq!(fixture.engine.state.agent_configuration(), (0, None));
    assert_eq!(fixture.model_calls(), 0);
    Ok(())
}

// Ordinary tasks may inherit the task model. A group-chat member must name one, so the
// later entry has to reject `InheritCurrent` itself; selection is not that check.
#[test]
fn group_chat_preflight_ordinary_inherit_current_is_accepted_and_keeps_the_task_model() -> Result<()>
{
    let fixture = OwnedProfile::new()?;
    let (native, _store, reference) = published(&fixture, json!({}))?;
    let selected = AgentDefinitionSelection::read(resources(&native)?, &entity_ref(&reference))?;
    assert_eq!(
        selected.definition().model_selection,
        AgentModelSelection::InheritCurrent
    );
    assert!(selection(&fixture.engine, Some(&reference))?.is_some());

    let bound = bind(fixture.engine.clone(), &reference)?;

    assert_eq!(bound.settings.read().unwrap().model, MODEL);
    assert!(bound.agent_definition_context().is_some());
    assert_eq!(fixture.model_calls(), 0);
    Ok(())
}

#[test]
fn group_setup_pins_an_authorized_explicit_expert_and_filters_tool_names() -> Result<()> {
    use kcoder_types::{
        StudioWorkMode,
        group_chat::{GroupChatIssueCode, GroupChatMemberDraft},
    };
    let fixture = OwnedProfile::new()?;
    let (native, _store, reference) = published(
        &fixture,
        json!({
            "modelSelection":{"kind":"explicit","provider":PROVIDER,"model":MODEL},
            "allowedTools":["read","bash"]
        }),
    )?;
    let mut member = GroupChatMemberDraft {
        display_name: "Reviewer".into(),
        system_prompt: None,
        work_mode: StudioWorkMode::Kcoder,
        provider: PROVIDER.into(),
        model: MODEL.into(),
        expert: Some(reference.clone()),
        role: None,
    };
    let pinned = group_chat_expert(&native, &fixture.engine, &member)
        .map_err(|code| anyhow::anyhow!("{code:?}"))?;
    assert_eq!(pinned.pinned.definition, reference);
    assert_eq!(
        pinned.pinned.owner,
        IntegrationOwner::from(resources(&native)?.scope())
    );
    assert!(pinned.pinned.validate_shape().is_ok());
    assert!(pinned.tools_filtered);
    member.model = "another-model".into();
    assert!(matches!(
        group_chat_expert(&native, &fixture.engine, &member),
        Err(GroupChatIssueCode::GroupChatExpertExplicitModelRequired)
    ));
    assert_eq!(fixture.model_calls(), 0);
    Ok(())
}

#[test]
fn group_runtime_rechecks_effective_expert_pin_and_live_native_authority() -> Result<()> {
    let fixture = OwnedProfile::new()?;
    let model = GroupModelSelection {
        provider: PROVIDER.into(),
        model: MODEL.into(),
    };
    let selection = json!({"kind":"explicit","provider":PROVIDER,"model":MODEL});
    let (native, store, reference) =
        published(&fixture, json!({"modelSelection":selection.clone()}))?;
    let session_id = fixture.engine.session_id();
    let (_, pin) = resolve_group_expert(&native, &session_id, &reference, &model)
        .map_err(|code| anyhow::anyhow!("{code:?}"))?;
    assert_eq!(
        verify_group_expert(&native, &session_id, &pin, &model)
            .map_err(|code| anyhow::anyhow!("{code:?}"))?
            .instructions,
        "Version one"
    );

    let revision = store.read_draft(EXPERT)?.context("draft missing")?.revision;
    store.save_draft(
        "group-runtime-personalization",
        definition(
            EXPERT,
            "Modified private instructions",
            json!({"modelSelection":selection}),
        )?,
        Some(revision),
        NOW_MS,
    )?;
    assert!(matches!(
        verify_group_expert(&native, &session_id, &pin, &model),
        Err(Code::GroupChatExpertUnavailable)
    ));
    let (_, current) = resolve_group_expert(&native, &session_id, &reference, &model)
        .map_err(|code| anyhow::anyhow!("{code:?}"))?;
    assert_eq!(current.personalization_revision, Some(revision + 1));
    assert_ne!(
        current.effective_definition_sha256,
        pin.effective_definition_sha256
    );
    revoke(&fixture, &global_scope(&native))?;
    assert!(matches!(
        verify_group_expert(&native, &session_id, &current, &model),
        Err(Code::GroupChatExpertUnavailable)
    ));
    assert_eq!(fixture.model_calls(), 0);
    Ok(())
}

#[test]
fn group_chat_preflight_rejects_an_unavailable_explicit_model_before_binding() -> Result<()> {
    let fixture = OwnedProfile::new()?;
    let native = capture_scope(&fixture.engine)?;
    let store = resource_store(&native)?;
    let unknown = reference(&publish(
        &store,
        definition(
            "personal.unknown-model",
            "Explicit",
            json!({"modelSelection":{"kind":"explicit","provider":"absent","model":"absent"}}),
        )?,
        "1.0",
    )?);
    let current = reference(&publish(
        &store,
        definition(
            "personal.current-model",
            "Explicit",
            json!({"modelSelection":{"kind":"explicit","provider":PROVIDER,"model":MODEL}}),
        )?,
        "1.0",
    )?);

    let Err(selection_error) = selection(&fixture.engine, Some(&unknown)) else {
        anyhow::bail!("unavailable model must not pass selection");
    };
    let Err(binding_error) = bind(fixture.engine.clone(), &unknown) else {
        anyhow::bail!("unavailable model must not bind");
    };
    for error in [&selection_error, &binding_error] {
        assert_eq!(
            binding_error_code(error),
            "AGENT_MODEL_SELECTION_UNAVAILABLE"
        );
    }
    assert_eq!(fixture.engine.state.agent_configuration(), (0, None));

    assert!(selection(&fixture.engine, Some(&current))?.is_some());
    let bound = bind(fixture.engine.clone(), &current)?;
    assert_eq!(bound.settings.read().unwrap().model, MODEL);
    assert_eq!(fixture.model_calls(), 0);
    Ok(())
}

#[test]
fn group_chat_preflight_one_pin_can_resolve_newer_personalization() -> Result<()> {
    let fixture = OwnedProfile::new()?;
    let (native, store, reference) = published(&fixture, json!({"allowedTools":["read"]}))?;
    let before = selection(&fixture.engine, Some(&reference))?;
    let revision = store.read_draft(EXPERT)?.context("draft missing")?.revision;
    store.save_draft(
        "personalize-pinned-expert",
        definition(
            EXPERT,
            "Personalized",
            json!({"allowedTools":["read","bash"],
                "modelSelection":{"kind":"auto_policy","id":"balanced","version":"1"},
                "resources":[{"kind":"dataset","id":"sales","revision":"1"}]}),
        )?,
        Some(revision),
        NOW_MS,
    )?;

    // Selection reports the same pin although the effective text and tools changed.
    assert_eq!(selection(&fixture.engine, Some(&reference))?, before);
    let selected = AgentDefinitionSelection::read(resources(&native)?, &entity_ref(&reference))?;
    let (effective, personalization) = selected.personalized_definition()?;
    assert_eq!(selected.definition().instructions, "Version one");
    assert_eq!(
        selected.definition().allowed_tools,
        Some(vec!["read".to_owned()])
    );
    assert_eq!(effective.instructions, "Personalized");
    assert_eq!(
        effective.allowed_tools,
        Some(vec!["read".to_owned(), "bash".to_owned()])
    );
    assert_eq!(personalization, Some(revision + 1));

    // Model selection and resources always stay those of the pinned version.
    assert_eq!(
        effective.model_selection,
        AgentModelSelection::InheritCurrent
    );
    assert!(effective.resources.is_empty());
    assert_eq!(fixture.model_calls(), 0);
    Ok(())
}
