use super::*;
use kcoder_config::PrivateLeaseMode;
use kcoder_types::integrations::core::IntegrationNullable;
use std::{fs, sync::mpsc, thread, time::Duration};

struct Fixture {
    _temp: tempfile::TempDir,
    ledger: PathBuf,
    store: Arc<NativeBudgetStore>,
    admission: Arc<Mutex<()>>,
}

impl Fixture {
    fn new() -> (Self, PersonalCallLease) {
        let temp = tempfile::tempdir().unwrap();
        let parent = PrivateDirectory::open_existing(temp.path())
            .unwrap()
            .create_private_child(OsStr::new("native-profile"))
            .unwrap();
        let ledger = temp.path().join("native-profile/budgets");
        let scope = IntegrationScope {
            account_id: "personal-owner".into(),
            target_id: "native-target".into(),
            workspace_id: IntegrationNullable::Value("native-workspace".into()),
            identity_generation: "identity-1".into(),
            target_revision: "config-1".into(),
            organization_id: None,
        };
        let store =
            Arc::new(NativeBudgetStore::create_in(&parent, OsStr::new("budgets"), &scope).unwrap());
        let policy = NativeBudgetPolicy::from_native_config(NativeBudgetPolicyDefinition {
            id: "room-unlimited".into(),
            version: 1,
            revision: "unlimited-1".into(),
            scope: BudgetScope::Workspace("native-workspace".into()),
            window: BudgetWindow {
                id: "room-lifetime".into(),
                starts_at_ms: 0,
                ends_at_ms: u64::MAX,
            },
            limits: BudgetLimits::default(),
            currency: None,
        })
        .unwrap();
        let request = NativeBudgetRequest {
            reservation_id: "model-one".into(),
            operation_id: "original-request".into(),
            principal: NativeBudgetPrincipal::from_native_facts(
                "personal-owner".into(),
                None,
                Some("native-workspace".into()),
                None,
            )
            .unwrap(),
            unit: BudgetUnit::ModelCall,
            task: BudgetTaskLink {
                root_operation_id: "original-task".into(),
                root_task: Some(IntegrationEntityRef {
                    kind: IntegrationEntityKind::Turn,
                    id: "original-native-turn".into(),
                    revision: None,
                }),
                actor: BudgetActor::Main,
                actor_attempt_id: "native-attempt".into(),
                parent_reservation_id: None,
            },
            estimate: BudgetCharge {
                tokens: 64,
                model_calls: 1,
                run_millis: 60000,
                cost_micros: None,
            },
        };
        let reserved = store
            .reserve(&request, std::slice::from_ref(&policy), now_ms().unwrap())
            .unwrap();
        let BudgetDispatchResult::Fresh(receipt) = store
            .mark_dispatched(
                "model-one",
                reserved.receipt().revision,
                &[policy],
                now_ms().unwrap(),
            )
            .unwrap()
        else {
            panic!("expected the original model dispatch")
        };
        let admission = Arc::new(Mutex::new(()));
        let lease = PersonalCallLease {
            store: store.clone(),
            admission: admission.clone(),
            verify_native: Arc::new(|| Ok(())),
            receipt,
            started: Instant::now(),
            deadline: Some(Instant::now() + Duration::from_secs(60)),
            usage: None,
            updates: 0,
        };
        (
            Self {
                _temp: temp,
                ledger,
                store,
                admission,
            },
            lease,
        )
    }
}

#[test]
fn usage_waits_for_room_admission_and_is_recorded_once_after_the_ledger_is_released() {
    let (fixture, mut lease) = Fixture::new();
    let original_revision = lease.receipt.revision;
    let admission = fixture.admission.lock().unwrap();
    let directory = PrivateDirectory::open_existing(&fixture.ledger).unwrap();
    let name = OsStr::new("budgets.lock");
    let identity = directory.portable_regular_identity(name).unwrap();
    let ledger = directory
        .try_existing_portable_lock(name, &identity, PrivateLeaseMode::Exclusive)
        .unwrap()
        .unwrap();
    let (started, ready) = mpsc::channel();
    let (finished, done) = mpsc::channel();
    let worker = thread::spawn(move || {
        started.send(()).unwrap();
        let result = lease.record_usage(&Usage {
            input_tokens: 3,
            output_tokens: 2,
            total_tokens: Some(5),
            cache_creation_input_tokens: None,
            cache_read_input_tokens: None,
            iterations: None,
        });
        let _ = finished.send(());
        (result, lease)
    });
    ready.recv_timeout(Duration::from_secs(2)).unwrap();
    let completed_while_admitting = done.recv_timeout(Duration::from_millis(300)).is_ok();
    drop(ledger);
    drop(admission);
    let (result, lease) = worker.join().unwrap();
    assert!(
        !completed_while_admitting,
        "a valid usage update must wait for the owned admission transaction: {result:?}"
    );
    result.unwrap();
    assert_eq!(lease.updates, 1);
    assert!(lease.receipt.revision > original_revision);
    assert_eq!(
        fixture
            .store
            .read_reservation("model-one")
            .unwrap()
            .unwrap()
            .revision,
        lease.receipt.revision
    );
}

#[test]
fn a_corrupt_ledger_binding_cannot_accept_or_replay_usage() {
    let (fixture, mut lease) = Fixture::new();
    let original_revision = lease.receipt.revision;
    let original_data = fs::read(fixture.ledger.join("ledger.json")).unwrap();
    fs::write(fixture.ledger.join("owner.json"), b"{}").unwrap();
    assert!(
        lease
            .record_usage(&Usage {
                input_tokens: 3,
                output_tokens: 2,
                total_tokens: Some(5),
                cache_creation_input_tokens: None,
                cache_read_input_tokens: None,
                iterations: None,
            })
            .is_err()
    );
    assert_eq!(lease.updates, 0);
    assert_eq!(lease.receipt.revision, original_revision);
    assert_eq!(
        fs::read(fixture.ledger.join("ledger.json")).unwrap(),
        original_data
    );
}
