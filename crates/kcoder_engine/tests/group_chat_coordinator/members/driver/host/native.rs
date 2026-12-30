use super::*;
use kcoder_engine::{
    group_chat::native::{NativeGroupAction, NativeGroupCall, NativeGroupModelRequest},
    integrations::core::{
        NativeToolAuthorization, NativeToolAuthorizationError, NativeToolAuthorizationRequest,
    },
    native_model_requests::*,
};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};

#[derive(Default)]
struct Evidence {
    provider_calls: AtomicUsize,
    reservations: AtomicUsize,
    usage_updates: AtomicUsize,
    submission_actions: AtomicUsize,
    terminal_receipts: AtomicUsize,
    reservation_delay_ms: AtomicU64,
    frame_delay_ms: AtomicU64,
    provider_timeout_secs: AtomicU64,
    read_actions: AtomicUsize,
    revoked: AtomicBool,
    unbounded_output: AtomicBool,
    finishes: Mutex<Vec<(NativeModelRequestEnd, bool)>>,
}

struct Policy {
    evidence: Arc<Evidence>,
    deny_reservation: bool,
    deny_finish: bool,
}

#[async_trait::async_trait]
impl NativeToolAuthorization for Policy {
    async fn authorize(
        &self,
        _: &NativeToolAuthorizationRequest<'_>,
    ) -> Result<(), NativeToolAuthorizationError> {
        panic!("group authority must not present an ordinary Native tool request");
    }

    async fn authorize_group_member(
        &self,
        call: &NativeGroupCall,
        action: NativeGroupAction<'_>,
    ) -> Result<(), NativeToolAuthorizationError> {
        assert_eq!(call.room().as_str(), call.parent_state().session_id());
        let expected_member = if matches!(
            call.start().purpose,
            Purpose::MessageSummary { .. } | Purpose::Minutes {}
        ) {
            member("m3")
        } else {
            member("m1")
        };
        assert_eq!(call.start().member_id, expected_member);
        assert!(call.receipt().identity.sequence() > 1);
        call.check_current().unwrap();
        if let NativeGroupAction::Submit { tool } = action {
            assert_eq!(tool.name(), "SubmitProposal");
            self.evidence
                .submission_actions
                .fetch_add(1, Ordering::SeqCst);
        }
        if let NativeGroupAction::Read { tool, input } = action {
            assert_eq!(tool.name(), "grep");
            assert_eq!(input["context"], 2);
            assert!(input.get("-C").is_none());
            self.evidence.read_actions.fetch_add(1, Ordering::SeqCst);
            return Err(NativeToolAuthorizationError::Denied);
        }
        Ok(())
    }
}

impl NativeModelRequestObserver for Policy {
    fn supports_unbounded_group_output(&self) -> bool {
        self.evidence.unbounded_output.load(Ordering::SeqCst)
    }
    fn observe_group_terminal(
        &self,
        call: &NativeGroupCall,
    ) -> Result<(), NativeModelRequestError> {
        let terminal = call
            .terminal_receipt()?
            .expect("observer must see a committed terminal");
        assert_eq!(call.room_receipt().identity.sequence(), 1);
        assert!(terminal.identity.sequence() > call.receipt().identity.sequence());
        assert!(call.check_current().is_err());
        self.evidence
            .terminal_receipts
            .fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    fn reserve(
        &self,
        _: &NativeModelRequestContext,
        _: &MessagesRequest,
    ) -> Result<Box<dyn NativeModelRequestLease>, NativeModelRequestError> {
        panic!("group work must not borrow an ordinary Native model reservation");
    }

    fn reserve_group(
        &self,
        context: &NativeGroupModelRequest,
        request: &MessagesRequest,
    ) -> Result<Box<dyn NativeModelRequestLease>, NativeModelRequestError> {
        assert_eq!(context.purpose(), NativeModelRequestPurpose::GroupMember);
        assert_eq!(context.configuration().model_id, request.model);
        assert_eq!(context.provider().name(), "native-group-fixture");
        assert!(request.suppress_debug_capture && request.debug_session_id.is_none());
        assert!(
            context
                .request_id()
                .contains(context.call().start().call_id.as_str())
        );
        context.call().check_current()?;
        self.evidence.reservations.fetch_add(1, Ordering::SeqCst);
        let delay = self.evidence.reservation_delay_ms.load(Ordering::SeqCst);
        if delay != 0 {
            std::thread::sleep(Duration::from_millis(delay));
        }
        if self.deny_reservation {
            return Err(NativeModelRequestError::Denied);
        }
        let deadline = (self.evidence.provider_timeout_secs.load(Ordering::SeqCst) > 0)
            .then(|| context.deadline());
        Ok(Box::new(Meter {
            deadline,
            evidence: self.evidence.clone(),
            deny_finish: self.deny_finish,
        }))
    }
}

struct Meter {
    deadline: Option<std::time::Instant>,
    evidence: Arc<Evidence>,
    deny_finish: bool,
}

impl NativeModelRequestLease for Meter {
    fn deadline(&self) -> Option<std::time::Instant> {
        self.deadline
    }

    fn record_usage(&mut self, _: &Usage) -> Result<(), NativeModelRequestError> {
        self.evidence.usage_updates.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    fn check_current(&self) -> Result<(), NativeModelRequestError> {
        if self.evidence.revoked.load(Ordering::SeqCst) {
            Err(NativeModelRequestError::Denied)
        } else {
            Ok(())
        }
    }

    fn finish(
        self: Box<Self>,
        settlement: NativeModelRequestSettlement,
    ) -> Result<(), NativeModelRequestError> {
        self.evidence
            .finishes
            .lock()
            .unwrap()
            .push((settlement.end, settlement.request_dispatched));
        if self.deny_finish {
            Err(NativeModelRequestError::Unavailable)
        } else {
            Ok(())
        }
    }
}

struct NativeProvider {
    evidence: Arc<Evidence>,
    pending: bool,
    final_usage: bool,
}

impl Provider for NativeProvider {
    fn name(&self) -> &'static str {
        "native-group-fixture"
    }
    fn supports_private_requests(&self) -> bool {
        true
    }
    fn supports_client_runtime_reconfiguration(&self) -> bool {
        false
    }

    fn request_timeout_secs(&self) -> Option<u64> {
        let seconds = self.evidence.provider_timeout_secs.load(Ordering::SeqCst);
        (seconds != 0).then_some(seconds)
    }

    fn stream_messages(&self, _: MessagesRequest) -> Result<ProviderStream, ApiErrorKind> {
        assert!(self.evidence.reservations.load(Ordering::SeqCst) > 0);
        self.evidence.provider_calls.fetch_add(1, Ordering::SeqCst);
        let mut events = response("proposal", "SubmitProposal", proposal_input(), true);
        if self.final_usage {
            events.insert(
                events.len() - 1,
                StreamEvent::MessageDelta {
                    delta: kcoder_types::MessageDeltaFields {
                        stop_reason: Some("tool_use".into()),
                        stop_sequence: None,
                        usage: Some(Usage {
                            input_tokens: 25,
                            output_tokens: 7,
                            total_tokens: Some(32),
                            cache_creation_input_tokens: None,
                            cache_read_input_tokens: Some(12),
                            iterations: None,
                        }),
                    },
                },
            );
        }
        if self.pending {
            events.truncate(1);
            return Ok(Box::pin(futures::StreamExt::chain(
                futures::stream::iter(events.into_iter().map(Ok)),
                futures::stream::pending(),
            )));
        }
        let delay = Duration::from_millis(self.evidence.frame_delay_ms.load(Ordering::SeqCst));
        Ok(Box::pin(futures::StreamExt::then(
            futures::stream::iter(events),
            move |event| async move {
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                Ok(event)
            },
        )))
    }
}

fn native_engine(fixture: &HostedRoom, policy: Arc<Policy>, pending: bool) -> QueryEngine {
    let provider = Arc::new(NativeProvider {
        evidence: policy.evidence.clone(),
        pending,
        final_usage: false,
    });
    native_engine_with(fixture, policy, provider, ToolRegistry::new())
}

fn native_engine_with(
    fixture: &HostedRoom,
    policy: Arc<Policy>,
    provider: Arc<dyn Provider>,
    tools: ToolRegistry,
) -> QueryEngine {
    let settings = Settings {
        active_provider: Some("provider-a".into()),
        model: "model-m1".into(),
        max_tokens: Some(32_768),
        ..Settings::default()
    };
    native_engine_with_settings(fixture, policy, provider, tools, settings)
}

fn native_engine_with_settings(
    fixture: &HostedRoom,
    policy: Arc<Policy>,
    provider: Arc<dyn Provider>,
    tools: ToolRegistry,
    settings: Settings,
) -> QueryEngine {
    let engine = QueryEngine::new(
        provider,
        fixture.state.clone(),
        tools,
        PermissionEngine::from_settings(&settings),
        settings,
        MemoryManager::global_only(MemoryStore::empty()),
        SkillRegistry::load_project_only(&fixture.workspace).unwrap(),
        Arc::new(DenyAllUserQuestioner),
        fixture.workspace.clone(),
    );
    engine
        .with_native_tool_authorization(policy.clone())
        .with_native_model_request_observer(policy)
        .unwrap()
}

fn launch(host: &mut GroupRoomHost, engine: &QueryEngine) {
    host.request_progression(1, Trigger::UserStart).unwrap();
    for timestamp in [2, 3] {
        assert_eq!(
            host.step(timestamp, |id| (*id == member("m1")).then_some(engine))
                .unwrap(),
            GroupDriverStep::Progress
        );
    }
    assert_eq!(host.projection().unwrap().unresolved_calls().count(), 1);
}

async fn settle_member(host: &mut GroupRoomHost, at_ms: u64) -> GroupDriverStep {
    let id = host
        .projection()
        .unwrap()
        .unresolved_calls()
        .next()
        .unwrap()
        .start
        .call_id
        .clone();
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            // A wake can now report tool activity while the same native stream still owns its slot.
            host.wait(Some(tokio::time::Instant::now() + Duration::from_millis(5)))
                .await
                .unwrap();
            let step = host.step(at_ms, |_| None).unwrap();
            if host.projection().unwrap().call(&id).unwrap().is_settled() {
                return step;
            }
        }
    })
    .await
    .expect("the owned Native member must settle")
}

/// Native admission failure is bounded even when the Provider was never dispatched.
/// User-owned cancellation remains distinct from a recorder that cannot obtain authority.
#[tokio::test]
async fn native_recorder_admission_denials_pause_instead_of_restarting_forever() {
    let (fixture, mut host) = HostedRoom::new_configured(|configuration| {
        configuration.members[2].role = Some(GroupRole::Recorder);
        configuration.policy.auto_adopt_decisions = true;
        configuration.policy.quiet_countdown_ms = 5;
        configuration.policy.bid_window_ms = 500;
    });
    let (mut engines, _) = room_engines_for_workspace(
        &fixture.session(),
        &fixture.workspace,
        fixture.room.clone(),
        false,
    );
    let evidence = Arc::new(Evidence::default());
    let policy = Arc::new(Policy {
        evidence: evidence.clone(),
        deny_reservation: true,
        deny_finish: false,
    });
    let provider = Arc::new(NativeProvider {
        evidence: evidence.clone(),
        pending: false,
        final_usage: false,
    });
    let recorder = native_engine_with_settings(
        &fixture,
        policy,
        provider,
        ToolRegistry::new(),
        Settings {
            active_provider: Some("provider-a".into()),
            model: "model-m3".into(),
            max_tokens: Some(32_768),
            ..Settings::default()
        },
    );
    engines.insert(member("m3"), recorder);
    host.request_progression(1, Trigger::UserStart).unwrap();
    for _ in 0..100 {
        let projection = host.projection().unwrap();
        if projection.room().unwrap().paused.is_some() {
            break;
        }
        let sequence = projection.applied_through();
        if let GroupDriverStep::Idle { wake_at } =
            host.step(sequence + 100, |id| engines.get(id)).unwrap()
        {
            tokio::time::timeout(Duration::from_secs(2), host.wait(wake_at))
                .await
                .expect("the Native recorder attempt must terminate")
                .unwrap();
        }
    }
    let projection = host.projection().unwrap();
    assert_eq!(
        projection.room().unwrap().paused,
        Some(PauseReason::RecorderUnavailable)
    );
    let attempts: Vec<_> = projection
        .calls()
        .filter(|call| matches!(call.start.purpose, Purpose::MessageSummary { .. }))
        .collect();
    assert_eq!(attempts.len(), 2, "two denials pause the recorder");
    for call in attempts {
        let end = &call.settlement.as_ref().unwrap().settled;
        assert_eq!(end.outcome, GroupCallOutcome::Cancelled);
        assert_eq!(
            end.cancel_reason,
            Some(GroupCallCancelReason::StepAbandoned)
        );
        assert_eq!(end.response_effect, Some(GroupResponseEffect::NotCounted));
        assert!(end.submission.is_none());
    }
    assert_eq!(evidence.reservations.load(Ordering::SeqCst), 2);
    assert_eq!(evidence.provider_calls.load(Ordering::SeqCst), 0);
    assert_eq!(evidence.terminal_receipts.load(Ordering::SeqCst), 2);
    let sequence = projection.applied_through();
    host.shutdown(sequence + 100).await.unwrap();
}

#[tokio::test]
async fn native_group_reserves_and_settles_the_actual_member_stream() {
    let (fixture, mut host) = HostedRoom::new();
    let evidence = Arc::new(Evidence::default());
    let policy = Arc::new(Policy {
        evidence: evidence.clone(),
        deny_reservation: false,
        deny_finish: false,
    });
    let engine = native_engine(&fixture, policy, false);
    launch(&mut host, &engine);
    assert_eq!(settle_member(&mut host, 4).await, GroupDriverStep::Progress);
    assert_eq!(host.projection().unwrap().proposals().count(), 1);
    assert_eq!(evidence.provider_calls.load(Ordering::SeqCst), 1);
    assert_eq!(evidence.submission_actions.load(Ordering::SeqCst), 1);
    assert_eq!(evidence.usage_updates.load(Ordering::SeqCst), 1);
    assert_eq!(evidence.terminal_receipts.load(Ordering::SeqCst), 1);
    assert_eq!(
        *evidence.finishes.lock().unwrap(),
        [(NativeModelRequestEnd::MessageStop, true)]
    );
}

#[tokio::test]
async fn omitted_output_requires_native_opt_in_and_reserves_the_full_context() {
    use kcoder_engine::group_chat::{
        coordinator::{GroupDriverError, GroupHostError, GroupMemberAdmissionError},
        member_call::GroupMemberError,
    };
    use kcoder_types::integrations::core::{IntegrationNullable, IntegrationScope};

    for (opt_in, budget, dispatch) in [
        (false, None, false),
        (true, Some(20_000), false),
        (true, None, true),
    ] {
        let (fixture, mut host) = HostedRoom::new_configured(|config| {
            config.budget.total_tokens = budget;
        });
        let evidence = Arc::new(Evidence::default());
        evidence.unbounded_output.store(opt_in, Ordering::SeqCst);
        let policy = Arc::new(Policy {
            evidence: evidence.clone(),
            deny_reservation: false,
            deny_finish: false,
        });
        let provider = Arc::new(NativeProvider {
            evidence: evidence.clone(),
            pending: false,
            final_usage: true,
        });
        let mut settings = Settings {
            active_provider: Some("provider-a".into()),
            model: "model-m1".into(),
            api_format: Some(kcoder_config::ApiFormat::OpenaiChatCompletions),
            max_tokens: Some(4096),
            context_window_tokens: Some(131_072),
            ..Settings::default()
        };
        settings
            .provider_extra_body
            .insert("max_tokens".into(), serde_json::Value::Null);
        settings.provider_extra_body.insert(
            "chat_template_kwargs".into(),
            serde_json::json!({"enable_thinking": false}),
        );
        let scope = IntegrationScope {
            account_id: "native-personal".into(),
            target_id: "native-target".into(),
            workspace_id: IntegrationNullable::Value("native-workspace".into()),
            organization_id: None,
            identity_generation: "generation".into(),
            target_revision: "revision".into(),
        };
        let meter = host.personal_model_meter(&scope, || Ok(())).unwrap();
        let engine =
            native_engine_with_settings(&fixture, policy, provider, ToolRegistry::new(), settings)
                .with_mandatory_native_model_request_observer(meter)
                .unwrap();
        host.request_progression(1, Trigger::UserStart).unwrap();
        let mut denied = false;
        for at in 2..=4 {
            match host.step(at, |id| (*id == member("m1")).then_some(&engine)) {
                Ok(_) => {}
                Err(error) => {
                    assert!(!opt_in);
                    assert!(matches!(
                        error,
                        GroupHostError::Driver(GroupDriverError::Admission(
                            GroupMemberAdmissionError::Worker(GroupMemberError::HostPolicy)
                        ))
                    ));
                    denied = true;
                    break;
                }
            }
        }
        assert_eq!(denied, !opt_in);
        if dispatch {
            assert_eq!(settle_member(&mut host, 5).await, GroupDriverStep::Progress);
        }
        let projection = host.projection().unwrap();
        if dispatch {
            assert_eq!(projection.proposals().count(), 1);
            assert_eq!(evidence.provider_calls.load(Ordering::SeqCst), 1);
            assert_eq!(evidence.terminal_receipts.load(Ordering::SeqCst), 1);
            assert_eq!(projection.room().unwrap().budget.total_tokens, None);
        } else {
            assert_eq!(
                projection.calls().count(),
                0,
                "Admission must precede CallStarted"
            );
            assert_eq!(evidence.provider_calls.load(Ordering::SeqCst), 0);
            if opt_in {
                assert_eq!(
                    projection.room().unwrap().paused,
                    Some(PauseReason::BudgetReached)
                );
            }
        }
        host.shutdown(100).await.unwrap();
    }
}

#[tokio::test]
async fn personal_meter_and_restored_workspace_owner_use_the_actual_group_receipts() {
    use kcoder_state::{
        group_chat::GroupWorkspaceLease,
        integrations::core::budgets::{
            BudgetLimits, BudgetScope, BudgetWindow, NativeBudgetPolicy,
            NativeBudgetPolicyDefinition, NativeBudgetStore,
        },
    };
    use kcoder_types::integrations::core::{IntegrationNullable, IntegrationScope};

    let (mut fixture, original) = HostedRoom::new_configured(|configuration| {
        configuration.budget.total_tokens = Some(2_000_000);
    });
    let sidecar = fixture.state.session_state_path().unwrap();
    let original_sidecar = fs::read(&sidecar).unwrap();
    drop(original);
    let profile = PrivateDirectory::open_or_create(&fixture.root.path().join("profile")).unwrap();
    let active = GroupWorkspaceLease::acquire(&profile, &fixture.workspace)
        .unwrap()
        .unwrap();
    let mut host =
        GroupRoomHost::reopen_workspace_owned(&fixture.history, fixture.room.clone(), 1, active)
            .unwrap();
    fixture.state = host.restore_parent_state().unwrap();
    assert_eq!(fixture.state.session_id(), fixture.room.as_str());
    assert_eq!(
        fixture.state.session_mode(),
        kcoder_state::SessionMode::GroupChat
    );
    assert_eq!(fs::read(&sidecar).unwrap(), original_sidecar);
    let peer = GroupWorkspaceLease::acquire(&profile, &fixture.workspace)
        .unwrap()
        .expect("another room can acquire the same workspace");
    assert!(
        GroupRoomHost::reopen_workspace_owned(&fixture.history, fixture.room.clone(), 5, peer)
            .is_err()
    );

    let scope = IntegrationScope {
        account_id: "native-personal".into(),
        target_id: "native-target".into(),
        workspace_id: IntegrationNullable::Value("native-workspace".into()),
        organization_id: None,
        identity_generation: "generation".into(),
        target_revision: "revision".into(),
    };
    struct CheckReplay(Arc<dyn NativeModelRequestObserver>);
    impl NativeModelRequestObserver for CheckReplay {
        fn reserve(
            &self,
            context: &NativeModelRequestContext,
            request: &MessagesRequest,
        ) -> Result<Box<dyn NativeModelRequestLease>, NativeModelRequestError> {
            self.0.reserve(context, request)
        }
        fn reserve_group(
            &self,
            context: &NativeGroupModelRequest,
            request: &MessagesRequest,
        ) -> Result<Box<dyn NativeModelRequestLease>, NativeModelRequestError> {
            let original = self.0.reserve_group(context, request)?;
            assert!(self.0.reserve_group(context, request).is_err());
            Ok(original)
        }
        fn observe_group_terminal(
            &self,
            call: &NativeGroupCall,
        ) -> Result<(), NativeModelRequestError> {
            self.0.observe_group_terminal(call)
        }
    }
    let meter = Arc::new(CheckReplay(
        host.personal_model_meter(&scope, || Ok(())).unwrap(),
    ));
    let evidence = Arc::new(Evidence::default());
    let policy = Arc::new(Policy {
        evidence: evidence.clone(),
        deny_reservation: false,
        deny_finish: false,
    });
    let provider = Arc::new(NativeProvider {
        evidence: evidence.clone(),
        pending: false,
        final_usage: true,
    });
    let engine = native_engine_with(&fixture, policy, provider, ToolRegistry::new())
        .with_mandatory_native_model_request_observer(meter)
        .unwrap();
    launch(&mut host, &engine);
    assert_eq!(settle_member(&mut host, 4).await, GroupDriverStep::Progress);
    assert_eq!(host.projection().unwrap().proposals().count(), 1);
    assert_eq!(evidence.provider_calls.load(Ordering::SeqCst), 1);
    let room_usage = host
        .projection()
        .unwrap()
        .room()
        .unwrap()
        .usage
        .measured_tokens;
    assert!(room_usage > 0);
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
    assert_eq!(charged.charged.tokens, room_usage);
    assert_eq!(charged.charged.model_calls, 1);
    assert_eq!(charged.active_calls, 0);
    assert_eq!(charged.active_tasks, 0);

    drop(host);
    assert!(
        GroupWorkspaceLease::acquire(&profile, &fixture.workspace)
            .unwrap()
            .is_some()
    );
    assert_eq!(fs::metadata(&fixture.history).unwrap().len(), 0);
}

#[tokio::test]
async fn a_mandatory_group_meter_denial_prevents_dispatch_and_settles_the_first_reservation() {
    let (fixture, mut host) = HostedRoom::new();
    let original = Arc::new(Evidence::default());
    let policy = Arc::new(Policy {
        evidence: original.clone(),
        deny_reservation: false,
        deny_finish: false,
    });
    let mandatory = Arc::new(Evidence::default());
    let engine = native_engine(&fixture, policy, false)
        .with_mandatory_native_model_request_observer(Arc::new(Policy {
            evidence: mandatory.clone(),
            deny_reservation: true,
            deny_finish: false,
        }))
        .unwrap();
    launch(&mut host, &engine);
    assert_eq!(settle_member(&mut host, 4).await, GroupDriverStep::Progress);
    assert_eq!(mandatory.reservations.load(Ordering::SeqCst), 1);
    assert_eq!(original.provider_calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        *original.finishes.lock().unwrap(),
        [(NativeModelRequestEnd::AdmissionChanged, false)]
    );
    let call = host.projection().unwrap().calls().next().unwrap();
    let end = &call.settlement.as_ref().unwrap().settled;
    assert_eq!(end.outcome, GroupCallOutcome::Cancelled);
    assert_eq!(
        end.cancel_reason,
        Some(GroupCallCancelReason::StepAbandoned)
    );
}

#[tokio::test]
async fn revoked_group_meter_closes_the_pending_stream_and_keeps_usage_observed() {
    let (fixture, mut host) = HostedRoom::new();
    let evidence = Arc::new(Evidence::default());
    let policy = Arc::new(Policy {
        evidence: evidence.clone(),
        deny_reservation: false,
        deny_finish: false,
    });
    let engine = native_engine(&fixture, policy, true);
    launch(&mut host, &engine);
    // Poll the first request without admitting any other member.
    tokio::time::timeout(Duration::from_secs(2), async {
        while evidence.usage_updates.load(Ordering::SeqCst) == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the original request must report its first usage before revocation");
    assert_eq!(evidence.usage_updates.load(Ordering::SeqCst), 1);
    evidence.revoked.store(true, Ordering::SeqCst);
    tokio::time::timeout(Duration::from_secs(2), host.wait(None))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(host.step(5, |_| None).unwrap(), GroupDriverStep::Progress);
    assert_eq!(
        *evidence.finishes.lock().unwrap(),
        [(NativeModelRequestEnd::AdmissionChanged, true)]
    );
    assert_eq!(host.projection().unwrap().proposals().count(), 0);
}

#[tokio::test]
async fn an_unconfirmed_native_settlement_cannot_publish_a_member_submission() {
    let (fixture, mut host) = HostedRoom::new();
    let evidence = Arc::new(Evidence::default());
    let policy = Arc::new(Policy {
        evidence: evidence.clone(),
        deny_reservation: false,
        deny_finish: true,
    });
    let engine = native_engine(&fixture, policy, false);
    launch(&mut host, &engine);
    assert_eq!(settle_member(&mut host, 4).await, GroupDriverStep::Progress);
    assert_eq!(evidence.provider_calls.load(Ordering::SeqCst), 1);
    assert_eq!(evidence.submission_actions.load(Ordering::SeqCst), 0);
    assert_eq!(host.projection().unwrap().proposals().count(), 0);
}

#[tokio::test]
async fn a_native_engine_cannot_start_a_group_member_without_the_owned_room_lease() {
    let (fixture, mut host) = HostedRoom::new();
    let evidence = Arc::new(Evidence::default());
    let policy = Arc::new(Policy {
        evidence: evidence.clone(),
        deny_reservation: false,
        deny_finish: false,
    });
    let engine = native_engine(&fixture, policy, false);
    host.request_progression(1, Trigger::UserStart).unwrap();
    assert_eq!(host.step(2, |_| None).unwrap(), GroupDriverStep::Progress);

    let log = GroupEventLog::open_existing(&fixture.session()).unwrap();
    let mut coordinator =
        GroupCoordinator::new(GroupProjectionWriter::new(log, fixture.room.clone()));
    let projection = host.projection().unwrap();
    let start = CallStarted {
        call_id: call("without-owner"),
        member_id: member("m1"),
        purpose: Purpose::Proposal {},
        snapshot: *projection.phase_snapshot().unwrap(),
        model_selection: model("m1"),
        retry_of: None,
    };
    assert!(matches!(
        coordinator.admit_member(&engine, 2, 3, start, 64 * 1024),
        Err(GroupMemberAdmissionError::Worker(
            kcoder_engine::group_chat::member_call::GroupMemberError::HostPolicy
        ))
    ));
    assert_eq!(coordinator.refresh().unwrap().log.last_sequence, 2);
    assert_eq!(evidence.provider_calls.load(Ordering::SeqCst), 0);
    assert_eq!(evidence.reservations.load(Ordering::SeqCst), 0);
}

#[cfg(any(target_os = "linux", windows))]
struct NativeReadProvider(Arc<Evidence>);

#[cfg(any(target_os = "linux", windows))]
impl Provider for NativeReadProvider {
    fn name(&self) -> &'static str {
        "native-group-fixture"
    }
    fn supports_private_requests(&self) -> bool {
        true
    }
    fn supports_client_runtime_reconfiguration(&self) -> bool {
        false
    }

    fn stream_messages(&self, request: MessagesRequest) -> Result<ProviderStream, ApiErrorKind> {
        let ordinal = self.0.provider_calls.fetch_add(1, Ordering::SeqCst);
        let events = if ordinal == 0 {
            assert!(request.suppress_debug_capture);
            assert!(request.tools.iter().any(|tool| tool.name == "Grep"));
            response(
                "read",
                "Grep",
                json!({
                    "path":"evidence.txt", "pattern":"example", "output_mode":"content", "-C":"2"
                }),
                true,
            )
        } else {
            assert_eq!(ordinal, 1);
            let body = serde_json::to_string(&request.messages).unwrap();
            assert!(body.contains("Native tool authority denied this read"));
            assert!(!body.contains("private-read-fixture"));
            response("proposal", "SubmitProposal", proposal_input(), true)
        };
        Ok(Box::pin(futures::stream::iter(events.into_iter().map(Ok))))
    }
}

#[cfg(any(target_os = "linux", windows))]
#[tokio::test]
async fn native_read_policy_receives_the_real_tool_and_effective_input_before_reading() {
    let (fixture, mut host) = HostedRoom::new();
    fs::write(
        fixture.workspace.join("evidence.txt"),
        "example private-read-fixture",
    )
    .unwrap();
    let evidence = Arc::new(Evidence::default());
    let policy = Arc::new(Policy {
        evidence: evidence.clone(),
        deny_reservation: false,
        deny_finish: false,
    });
    let engine = native_engine_with(
        &fixture,
        policy,
        Arc::new(NativeReadProvider(evidence.clone())),
        ToolRegistry::new().register(kcoder_tools::GrepTool),
    );
    launch(&mut host, &engine);
    assert_eq!(settle_member(&mut host, 4).await, GroupDriverStep::Progress);
    assert_eq!(host.projection().unwrap().proposals().count(), 1);
    assert_eq!(evidence.read_actions.load(Ordering::SeqCst), 1);
    assert_eq!(evidence.reservations.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn native_reservation_returning_after_provider_deadline_never_dispatches() {
    let (fixture, mut host) = HostedRoom::new_configured(|config| {
        config.policy.proposal_timeout_ms = 1000;
    });
    let evidence = Arc::new(Evidence::default());
    evidence.provider_timeout_secs.store(1, Ordering::SeqCst);
    evidence.reservation_delay_ms.store(1100, Ordering::SeqCst);
    let policy = Arc::new(Policy {
        evidence: evidence.clone(),
        deny_reservation: false,
        deny_finish: false,
    });
    let engine = native_engine(&fixture, policy, false);
    launch(&mut host, &engine);
    assert_eq!(settle_member(&mut host, 4).await, GroupDriverStep::Progress);
    assert_eq!(evidence.reservations.load(Ordering::SeqCst), 1);
    assert_eq!(evidence.provider_calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        *evidence.finishes.lock().unwrap(),
        [(NativeModelRequestEnd::Deadline, false)]
    );
    let call = host.projection().unwrap().calls().next().unwrap();
    assert_eq!(
        call.settlement.as_ref().unwrap().settled.outcome,
        GroupCallOutcome::Timeout
    );
}

#[tokio::test]
async fn chair_window_does_not_cancel_an_authorized_proposal() {
    let (fixture, mut host) =
        HostedRoom::new_configured(|config| config.policy.proposal_timeout_ms = 50);
    let evidence = Arc::new(Evidence::default());
    evidence.reservation_delay_ms.store(100, Ordering::SeqCst);
    evidence.frame_delay_ms.store(35, Ordering::SeqCst);
    let policy = Arc::new(Policy {
        evidence: evidence.clone(),
        deny_reservation: false,
        deny_finish: false,
    });
    let engine = native_engine(&fixture, policy, false);
    launch(&mut host, &engine);
    tokio::time::timeout(Duration::from_secs(4), async {
        while evidence.finishes.lock().unwrap().is_empty() {
            host.wait(Some(
                tokio::time::Instant::now() + Duration::from_millis(20),
            ))
            .await
            .unwrap();
        }
    })
    .await
    .expect("the authorized stream returns its terminal frame");
    assert_eq!(settle_member(&mut host, 4).await, GroupDriverStep::Progress);
    assert_eq!(
        *evidence.finishes.lock().unwrap(),
        [(NativeModelRequestEnd::MessageStop, true)]
    );
    assert_eq!(host.projection().unwrap().proposals().count(), 1);
}

#[tokio::test]
async fn productive_proposal_is_cut_off_at_ten_times_the_policy_window() {
    let (fixture, mut host) =
        HostedRoom::new_configured(|config| config.policy.proposal_timeout_ms = 50);
    let evidence = Arc::new(Evidence::default());
    // A new frame arrives every 150 ms. Only the 500 ms absolute limit can stop this stream.
    evidence.frame_delay_ms.store(150, Ordering::SeqCst);
    let policy = Arc::new(Policy {
        evidence: evidence.clone(),
        deny_reservation: false,
        deny_finish: false,
    });
    let engine = native_engine(&fixture, policy, false);
    let started = std::time::Instant::now();
    launch(&mut host, &engine);
    let id = host
        .projection()
        .unwrap()
        .unresolved_calls()
        .next()
        .unwrap()
        .start
        .call_id
        .clone();
    tokio::time::timeout(Duration::from_secs(2), async {
        while evidence.finishes.lock().unwrap().is_empty() {
            host.wait(Some(
                tokio::time::Instant::now() + Duration::from_millis(10),
            ))
            .await
            .unwrap();
        }
    })
    .await
    .expect("the hard limit must release the native request");
    let elapsed = started.elapsed();
    let _ = settle_member(&mut host, 4).await;
    assert_eq!(evidence.provider_calls.load(Ordering::SeqCst), 1);
    assert_eq!(host.projection().unwrap().proposals().count(), 0);
    assert_eq!(
        host.projection()
            .unwrap()
            .call(&id)
            .unwrap()
            .settlement
            .as_ref()
            .unwrap()
            .settled
            .outcome,
        GroupCallOutcome::Timeout
    );
    assert!(
        elapsed >= Duration::from_millis(500),
        "stream was cut off after {elapsed:?}"
    );
}

struct PendingConsultation {
    evidence: Arc<Evidence>,
    release: Arc<tokio::sync::Notify>,
}

impl Provider for PendingConsultation {
    fn name(&self) -> &'static str {
        "native-group-fixture"
    }
    fn supports_private_requests(&self) -> bool {
        true
    }
    fn supports_client_runtime_reconfiguration(&self) -> bool {
        false
    }
    fn stream_messages(&self, request: MessagesRequest) -> Result<ProviderStream, ApiErrorKind> {
        assert!(request.tools.is_empty());
        assert!(
            serde_json::to_string(&request.messages)
                .unwrap()
                .contains(QUESTION_CANARY)
        );
        self.evidence.provider_calls.fetch_add(1, Ordering::SeqCst);
        let release = self.release.clone();
        let start = response("consultation", "SubmitProposal", proposal_input(), true).remove(0);
        let pending = futures::stream::once(async move {
            release.notified().await;
            Ok::<_, ApiErrorKind>(start)
        });
        let answer = futures::stream::iter([
            Ok(StreamEvent::ContentBlockStart {
                index: 0,
                content_block: ContentBlock::Text {
                    text: ANSWER_CANARY.into(),
                },
            }),
            Ok(StreamEvent::ContentBlockStop { index: 0 }),
            Ok(StreamEvent::MessageStop),
        ]);
        Ok(Box::pin(futures::StreamExt::chain(pending, answer)))
    }
}

#[tokio::test]
async fn a_native_consultation_finishes_its_visible_snapshot_after_a_meeting_correction() {
    consult_while_meeting_changes(false).await;
}

#[tokio::test]
async fn a_paused_room_can_deliver_a_private_answer_and_keep_its_plan() {
    consult_while_meeting_changes(true).await;
}

async fn consult_while_meeting_changes(paused: bool) {
    let (fixture, mut host) = HostedRoom::new();
    let evidence = Arc::new(Evidence::default());
    let policy = Arc::new(Policy {
        evidence: evidence.clone(),
        deny_reservation: false,
        deny_finish: false,
    });
    let release = Arc::new(tokio::sync::Notify::new());
    let provider = Arc::new(PendingConsultation {
        evidence: evidence.clone(),
        release: release.clone(),
    });
    let engine = native_engine_with(&fixture, policy, provider, ToolRegistry::new());
    host.request_progression(1, Trigger::UserStart).unwrap();
    assert_eq!(host.step(2, |_| None).unwrap(), GroupDriverStep::Progress);
    assert_eq!(
        host.projection().unwrap().room().unwrap().phase,
        Phase::Proposing
    );
    let sequence = host.projection().unwrap().applied_through();
    if paused {
        committed(host.command(sequence, 3, GroupRoomCommand::Pause).unwrap());
    }
    let sequence = host.projection().unwrap().applied_through();
    let GroupSendOutcome::Append(append) = host
        .ask(
            sequence,
            3,
            ConsultAsked {
                source_sequence: None,
                meeting_follow_up: false,
                attachments: vec![],
                client_request_id: ClientMessageId::new("native-snapshot-consultation"),
                question: QUESTION_CANARY.into(),
                targets: vec![member("m1")],
            },
        )
        .unwrap()
    else {
        panic!("the consultation must append once")
    };
    committed(append);
    for at in 4..64 {
        let _ = host
            .step(at, |id| (*id == member("m1")).then_some(&engine))
            .unwrap();
        if evidence.provider_calls.load(Ordering::SeqCst) == 1 {
            break;
        }
        tokio::task::yield_now().await;
    }
    assert_eq!(evidence.provider_calls.load(Ordering::SeqCst), 1);
    let projection = host.projection().unwrap();
    let call = projection
        .calls()
        .find(|call| matches!(call.start.purpose, Purpose::ConsultAnswer { .. }))
        .unwrap();
    let call_id = call.start.call_id.clone();
    let original_revision = call.start.snapshot.charter_revision;
    if !paused {
        let mut charter = projection.room().unwrap().charter.clone();
        charter
            .corrections
            .push("Keep the corrected meeting direction".into());
        let sequence = projection.applied_through();
        committed(
            host.command(sequence, 65, GroupRoomCommand::UpdateCharter(charter))
                .unwrap(),
        );
        assert_eq!(
            host.projection().unwrap().room().unwrap().phase,
            Phase::Discussing
        );
    }
    release.notify_one();
    for at in 66..160 {
        let _ = host.step(at, |_| None).unwrap();
        if host
            .projection()
            .unwrap()
            .call(&call_id)
            .unwrap()
            .is_settled()
        {
            break;
        }
        tokio::task::yield_now().await;
    }
    let projection = host.projection().unwrap();
    let call = projection.call(&call_id).unwrap();
    let settled = &call
        .settlement
        .as_ref()
        .expect("the original consultation must settle")
        .settled;
    assert_eq!(settled.outcome, GroupCallOutcome::Submitted);
    assert_eq!(call.start.snapshot.charter_revision, original_revision);
    let room = projection.room().unwrap();
    if paused {
        assert!(room.paused.is_some());
        assert_eq!(room.phase, Phase::Proposing);
        assert_eq!(room.charter_revision, original_revision);
    } else {
        assert!(room.charter_revision > original_revision);
    }
    assert_eq!(
        projection
            .consult_answers()
            .next()
            .unwrap()
            .content
            .markdown,
        ANSWER_CANARY
    );
    assert_eq!(evidence.provider_calls.load(Ordering::SeqCst), 1);
    assert_eq!(evidence.terminal_receipts.load(Ordering::SeqCst), 1);
    host.shutdown(200).await.unwrap();
}
