use super::*;
use kcoder_engine::{
    group_chat::{
        coordinator::{
            GroupRoomRuntime, GroupRuntimeAction, GroupRuntimeClient, GroupRuntimeError,
        },
        native::{NativeGroupAction, NativeGroupCall},
    },
    integrations::core::{
        NativeToolAuthorization, NativeToolAuthorizationError, NativeToolAuthorizationRequest,
    },
};
use kcoder_state::{
    group_chat::GroupWorkspaceLease,
    integrations::core::budgets::{
        BudgetLimits, BudgetScope, BudgetWindow, NativeBudgetPolicy, NativeBudgetPolicyDefinition,
        NativeBudgetStore,
    },
};
use kcoder_types::integrations::core::{IntegrationNullable, IntegrationScope};
use std::{
    collections::BTreeMap,
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
};
use tokio_util::sync::CancellationToken;

struct OwnerAuthority;

#[async_trait::async_trait]
impl NativeToolAuthorization for OwnerAuthority {
    async fn authorize(
        &self,
        _: &NativeToolAuthorizationRequest<'_>,
    ) -> Result<(), NativeToolAuthorizationError> {
        Err(NativeToolAuthorizationError::Denied)
    }

    async fn authorize_group_member(
        &self,
        call: &NativeGroupCall,
        action: NativeGroupAction<'_>,
    ) -> Result<(), NativeToolAuthorizationError> {
        if !matches!(action, NativeGroupAction::Provider) {
            return Err(NativeToolAuthorizationError::Denied);
        }
        call.check_current()
            .map_err(|_| NativeToolAuthorizationError::Denied)
    }
}

struct WaitingProvider(Arc<AtomicUsize>);

impl Provider for WaitingProvider {
    fn name(&self) -> &'static str {
        "owned-group-waiting-provider"
    }
    fn supports_private_requests(&self) -> bool {
        true
    }
    fn supports_client_runtime_reconfiguration(&self) -> bool {
        false
    }

    fn stream_messages(&self, request: MessagesRequest) -> Result<ProviderStream, ApiErrorKind> {
        if request
            .system
            .as_deref()
            .is_some_and(|s| s.contains("[ASK_USER]") && s.contains("[PROCEED]"))
        {
            let start = response("opening", "SubmitProposal", proposal_input(), true).remove(0);
            return Ok(Box::pin(futures::stream::iter([
                Ok(start),
                Ok(StreamEvent::ContentBlockStart {
                    index: 0,
                    content_block: ContentBlock::Text {
                        text: "[PROCEED]".into(),
                    },
                }),
                Ok(StreamEvent::ContentBlockStop { index: 0 }),
                Ok(StreamEvent::MessageStop),
            ])));
        }
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(Box::pin(futures::stream::pending()))
    }
}

struct OwnedRuntimeFixture {
    fixture: HostedRoom,
    profile: PrivateDirectory,
    host: GroupRoomHost,
    engines: BTreeMap<kcoder_types::group_chat::GroupMemberId, QueryEngine>,
    calls: Arc<AtomicUsize>,
    scope: IntegrationScope,
}

fn owned_runtime_fixture() -> OwnedRuntimeFixture {
    let (fixture, configuring) = HostedRoom::new_configured(|configuration| {
        configuration.budget.total_tokens = Some(2_000_000);
    });
    let member_profiles: Vec<_> = configuring
        .projection()
        .unwrap()
        .room()
        .unwrap()
        .members
        .iter()
        .map(|member| member.profile.clone())
        .collect();
    drop(configuring);
    let profile =
        PrivateDirectory::open_or_create(&fixture.root.path().join("runtime-profile")).unwrap();
    let owner = GroupWorkspaceLease::acquire(&profile, &fixture.workspace)
        .unwrap()
        .unwrap();
    let host =
        GroupRoomHost::reopen_workspace_owned(&fixture.history, fixture.room.clone(), 1, owner)
            .unwrap();
    let parent = host.restore_parent_state().unwrap();
    let scope = IntegrationScope {
        account_id: "native-personal".into(),
        target_id: "native-target".into(),
        workspace_id: IntegrationNullable::Value("native-workspace".into()),
        organization_id: None,
        identity_generation: "generation".into(),
        target_revision: "revision".into(),
    };
    let meter = host.personal_model_meter(&scope, || Ok(())).unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let engines: BTreeMap<_, _> = member_profiles
        .into_iter()
        .map(|member| {
            let settings = Settings {
                active_provider: Some(member.model_selection.provider),
                model: member.model_selection.model,
                max_tokens: Some(32_768),
                ..Settings::default()
            };
            let engine = QueryEngine::new(
                Arc::new(WaitingProvider(calls.clone())),
                parent.clone(),
                ToolRegistry::new(),
                PermissionEngine::from_settings(&settings),
                settings,
                MemoryManager::global_only(MemoryStore::empty()),
                SkillRegistry::empty(),
                Arc::new(DenyAllUserQuestioner),
                fixture.workspace.clone(),
            )
            .with_native_tool_authorization(Arc::new(OwnerAuthority))
            .with_mandatory_native_model_request_observer(meter.clone())
            .unwrap();
            (member.member_id, engine)
        })
        .collect();
    OwnedRuntimeFixture {
        fixture,
        profile,
        host,
        engines,
        calls,
        scope,
    }
}

#[tokio::test]
async fn owned_runtime_preserves_peer_and_drains_before_releasing_workspace() {
    let OwnedRuntimeFixture {
        fixture,
        profile,
        host,
        engines,
        calls,
        scope,
    } = owned_runtime_fixture();
    let baseline = host.projection().unwrap().room().unwrap().baseline.clone();
    let observations = Arc::new(AtomicUsize::new(0));
    let observed = observations.clone();
    let (control, runtime) = GroupRoomRuntime::new(host, engines, || Ok(())).unwrap();
    let runtime = runtime.with_baseline_observer(move |_| {
        observed.fetch_add(1, Ordering::SeqCst);
        let baseline = baseline.clone();
        Box::pin(async move { Ok(baseline) })
    });
    let worker = tokio::spawn(runtime.run());
    let first = GroupRuntimeClient {
        owner: Arc::new(()),
        lifetime: CancellationToken::new(),
    };
    let second = GroupRuntimeClient {
        owner: Arc::new(()),
        lifetime: CancellationToken::new(),
    };
    let started = control
        .command(first.clone(), 1, GroupRuntimeAction::Start)
        .await
        .unwrap();
    assert_eq!(started.room.phase, GroupPhase::Proposing);
    assert!(started.room.last_sequence > 1);
    tokio::time::timeout(Duration::from_secs(3), async {
        while calls.load(Ordering::SeqCst) < 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("both Native calls must start under the personal meter");
    let current = control
        .command(second.clone(), 0, GroupRuntimeAction::Attach)
        .await
        .unwrap();
    assert_eq!(observations.load(Ordering::SeqCst), 1);
    first.lifetime.cancel();
    assert!(matches!(
        control
            .command(first, current.room.last_sequence, GroupRuntimeAction::Pause)
            .await,
        Err(GroupRuntimeError::ClientEnded)
    ));
    let peer = GroupWorkspaceLease::acquire(&profile, &fixture.workspace)
        .unwrap()
        .expect("another room can acquire the same workspace");
    assert!(
        GroupRoomHost::reopen_workspace_owned(&fixture.history, fixture.room.clone(), 5, peer)
            .is_err()
    );
    let paused = control
        .command(
            second,
            current.room.last_sequence,
            GroupRuntimeAction::Pause,
        )
        .await
        .unwrap();
    assert!(paused.room.paused.is_some());
    tokio::time::timeout(Duration::from_secs(3), worker)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let owner = GroupWorkspaceLease::acquire(&profile, &fixture.workspace)
        .unwrap()
        .unwrap();
    let reopened =
        GroupRoomHost::reopen_workspace_owned(&fixture.history, fixture.room.clone(), 5, owner)
            .unwrap();
    let restored = reopened.projection().unwrap();
    assert_eq!(restored.unresolved_calls().count(), 0);
    assert!(restored.room().unwrap().paused.is_some());

    let group = PrivateDirectory::open_existing(&fixture.session().join("group")).unwrap();
    let ledger = NativeBudgetStore::open_in(&group, OsStr::new("native-budget"), &scope)
        .unwrap()
        .unwrap();
    let budget = NativeBudgetPolicy::from_native_config(NativeBudgetPolicyDefinition {
        id: "group-room-tokens".into(),
        version: 2_000_000,
        revision: "room-tokens-2000000".into(),
        scope: BudgetScope::Workspace("native-workspace".into()),
        window: BudgetWindow {
            id: "room-lifetime".into(),
            starts_at_ms: 0,
            ends_at_ms: u64::MAX,
        },
        limits: BudgetLimits {
            tokens: Some(2_000_000),
            ..Default::default()
        },
        currency: None,
    })
    .unwrap();
    let charged = ledger.observe_policy(&budget).unwrap().unwrap();
    assert_eq!(charged.charged.model_calls, 3); // Opening decision and both proposals.
    assert!(
        charged.charged.tokens > 0,
        "unknown provider calls keep their reservations"
    );
}

#[tokio::test]
async fn observation_hints_never_preserve_revoked_runtime_authority() {
    let OwnedRuntimeFixture {
        fixture,
        profile,
        host,
        engines,
        calls,
        ..
    } = owned_runtime_fixture();
    let authority = Arc::new(AtomicBool::new(true));
    let live = authority.clone();
    let (control, runtime) = GroupRoomRuntime::new(host, engines, move || {
        anyhow::ensure!(live.load(Ordering::SeqCst), "runtime authority revoked");
        Ok(())
    })
    .unwrap();
    let mut hints = control.confirmed_sequence();
    let worker = tokio::spawn(runtime.run());
    let client = GroupRuntimeClient {
        owner: Arc::new(()),
        lifetime: CancellationToken::new(),
    };
    let started = control
        .command(client.clone(), 1, GroupRuntimeAction::Start)
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        while calls.load(Ordering::SeqCst) < 2 {
            tokio::task::yield_now().await;
        }
        while *hints.borrow_and_update() < started.room.last_sequence {
            hints.changed().await.unwrap();
        }
    })
    .await
    .unwrap();
    authority.store(false, Ordering::SeqCst);
    assert!(matches!(
        control.command(client, 0, GroupRuntimeAction::Attach).await,
        Err(GroupRuntimeError::Unavailable | GroupRuntimeError::NotAccepted)
    ));
    assert!(matches!(
        tokio::time::timeout(Duration::from_secs(3), worker)
            .await
            .unwrap()
            .unwrap(),
        Err(GroupRuntimeError::Unavailable)
    ));
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    let owner = GroupWorkspaceLease::acquire(&profile, &fixture.workspace)
        .unwrap()
        .unwrap();
    let restored =
        GroupRoomHost::reopen_workspace_owned(&fixture.history, fixture.room.clone(), 5, owner)
            .unwrap();
    let projection = restored.projection().unwrap();
    assert_eq!(projection.unresolved_calls().count(), 0);
    assert!(projection.room().unwrap().paused.is_some());
    assert!(projection.calls().all(|call| {
        let outcome = call.settlement.as_ref().unwrap().settled.outcome;
        match call.start.purpose {
            Purpose::ConsultAnswer { .. } => outcome == GroupCallOutcome::Submitted,
            Purpose::Proposal {} => outcome == GroupCallOutcome::Cancelled,
            _ => false,
        }
    }));
}
