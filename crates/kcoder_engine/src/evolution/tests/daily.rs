use super::*;
use crate::evolution::now_ms;
use kcoder_types::MessageOrigin;
use std::time::{Duration, SystemTime};

const EMPTY: &str = r#"{"findings":[]}"#;
const LESSON: &str = r#"{"findings":[{"target":0,"lesson":"Present a short summary before the supporting details."}]}"#;

async fn save_turn(state: &AppState, request: &str, answer: &str) {
    state.add_message(Message::user_text(request));
    state.add_message(
        Message::user_text("private injected context").with_origin(MessageOrigin::Runtime),
    );
    state.add_message(Message::assistant_text(answer));
    state.flush_history().await.unwrap();
    state.commit_session_state();
}

fn bound_state(project: &Path, directory: &Path) -> AppState {
    let state = AppState::new(project);
    state.with_history_path(directory.join(format!("{}.jsonl", state.session_id())));
    state
}

fn reviewer(fixture: &Fixture, provider: Arc<ScriptedProvider>, directory: &Path) -> QueryEngine {
    let mut config = settings(EvolutionMode::Auto);
    config.history_enabled = true;
    config.evolution.daily_review_enabled = true;
    let mut engine = engine_for(
        fixture.project.path(),
        fixture.data.path(),
        config,
        provider,
        bound_state(fixture.project.path(), directory),
    );
    engine.folder_trusted = true;
    engine.workspace_persistence_mode = crate::WorkspacePersistenceMode::Client;
    *engine.foreground_last_activity.write().unwrap() =
        SystemTime::now() - Duration::from_secs(601);
    engine
}

async fn scan(engine: &QueryEngine, store: &Arc<EvolutionStore>) {
    // Move the file-quiet cutoff forward without altering the host clock.
    engine
        .review_today(
            Arc::clone(store),
            engine.state.session_project_dir().unwrap(),
            now_ms() + 301_000,
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn studio_idle_pump_honors_the_profile_lease_and_a_single_foreground_owner() {
    let fixture = fixture(EvolutionMode::Propose);
    let history = tempfile::tempdir().unwrap();
    let provider = ScriptedProvider::with_texts(&[EMPTY]);
    let store = fixture.store(ScopeKind::User);
    let engine = reviewer(&fixture, provider.clone(), history.path());
    save_turn(&engine.state, "review my saved answer", "finished").await;
    let lease = store.try_job_lease("daily_review", None).unwrap().unwrap();
    engine.poll_idle_maintenance();
    wait_idle(&engine).await;
    assert_eq!(provider.request_count(), 0);
    drop(lease);

    // Set the real transcript's quiet time without sleeping or changing the system clock.
    let path = engine.state.history_path().unwrap();
    let old = SystemTime::now() - Duration::from_secs(310);
    std::fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(old)
        .unwrap();
    *engine.evolution.automation.last_daily_check.lock().unwrap() = None;
    engine.poll_idle_maintenance();
    wait_idle(&engine).await;
    let same_day = chrono::DateTime::<chrono::Local>::from(old).date_naive()
        == chrono::Local::now().date_naive();
    assert_eq!(provider.request_count(), usize::from(same_day));
    *engine.evolution.automation.last_daily_check.lock().unwrap() = None;
    engine.poll_idle_maintenance();
    wait_idle(&engine).await;
    assert_eq!(provider.request_count(), usize::from(same_day));
}

#[tokio::test]
async fn idle_policy_refresh_keeps_model_and_respects_turn_time_revocation() {
    struct Policy {
        settings: Mutex<Settings>,
        reads: std::sync::atomic::AtomicUsize,
    }
    impl kcoder_api::ClientModelConfiguration for Policy {
        fn evolution_policy(&self) -> anyhow::Result<Option<Settings>> {
            self.reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(Some(self.settings.lock().unwrap().clone()))
        }
        fn settings(&self, _: &str) -> anyhow::Result<Settings> {
            panic!("the model catalog must not be resolved by a policy refresh")
        }
        fn provider(&self, _: &Settings) -> anyhow::Result<Arc<dyn Provider>> {
            panic!("a policy refresh must not replace the provider")
        }
    }
    let fixture = fixture(EvolutionMode::Propose);
    let source = Arc::new(Policy {
        settings: Mutex::new(settings(EvolutionMode::Auto)),
        reads: Default::default(),
    });
    source.settings.lock().unwrap().model = "must-not-apply".into();
    source
        .settings
        .lock()
        .unwrap()
        .evolution
        .daily_review_enabled = true;
    let path = fixture.data.path().join("settings.json");
    std::fs::write(&path, "{}").unwrap();
    let engine = fixture
        .engine
        .clone()
        .with_settings_persistence_path(path)
        .with_client_model_configuration(source.clone());
    for _ in 0..4 {
        engine.poll_idle_maintenance();
    }
    assert_eq!(source.reads.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert!(
        engine
            .settings
            .read()
            .unwrap()
            .evolution
            .daily_review_enabled
    );
    assert_eq!(engine.settings.read().unwrap().model, "test-model");
    source.settings.lock().unwrap().evolution.enabled = false;
    engine.refresh_evolution_policy();
    assert!(!engine.settings.read().unwrap().evolution.enabled);
}

#[tokio::test]
async fn idle_review_includes_closed_chats_isolated_and_resumes_after_restart() {
    let fixture = fixture(EvolutionMode::Auto);
    let history = tempfile::tempdir().unwrap();
    let provider = ScriptedProvider::with_texts(&[LESSON, EMPTY, EMPTY]);
    let store = fixture.store(ScopeKind::User);
    let engine = reviewer(&fixture, provider.clone(), history.path());
    save_turn(&engine.state, "first current question", "short reply").await;
    let closed = bound_state(fixture.project.path(), history.path());
    closed
        .add_message(Message::user_text("hidden system text").with_origin(MessageOrigin::Runtime));
    closed.add_message(Message::user_text(
        "closed ordinary question api_key=supersecretvalue1234",
    ));
    closed.add_message(
        Message::user_text("private injected context").with_origin(MessageOrigin::Runtime),
    );
    closed.add_message(Message::Assistant {
        content: vec![ContentBlock::ToolUse {
            id: "internal-probe".into(),
            name: "probe".into(),
            input: serde_json::json!({"path":"private tool arguments"}),
        }],
        usage: None,
    });
    closed.add_message(
        Message::user_content(vec![ContentBlock::ToolResult {
            tool_use_id: "internal-probe".into(),
            content: vec![ContentBlock::Text {
                text: "private tool output".into(),
            }],
            is_error: Some(false),
        }])
        .with_origin(MessageOrigin::Runtime),
    );
    closed.add_message(
        Message::user_text("private after-tool context").with_origin(MessageOrigin::Runtime),
    );
    closed.add_message(Message::Assistant {
        content: vec![
            ContentBlock::Thinking {
                thinking: "private intermediate".into(),
                signature: String::new(),
            },
            ContentBlock::Text {
                text: "answer from earlier".into(),
            },
        ],
        usage: None,
    });
    closed.flush_history().await.unwrap();
    closed.commit_session_state();
    drop(closed);
    let foreign = bound_state(fixture.data.path(), history.path());
    save_turn(&foreign, "other workspace", "must never be shared").await;
    let draft = bound_state(fixture.project.path(), history.path());
    draft.enter_workflow_draft_before_first_message().unwrap();
    save_turn(&draft, "workflow draft", "draft answer").await;
    scan(&engine, &store).await;
    assert_eq!(provider.request_count(), 2);
    {
        let requests = provider.requests.lock().unwrap();
        let mut both = String::new();
        for request in requests.iter() {
            let text = serde_json::to_string(&request.messages).unwrap();
            assert!(request.tools.is_empty());
            assert!(request.suppress_debug_capture);
            assert_ne!(
                text.contains("first current"),
                text.contains("closed ordinary")
            );
            both.push_str(&text);
        }
        for private in [
            "other workspace",
            "workflow draft",
            "supersecret",
            "hidden system",
            "private intermediate",
            "private injected context",
            "private after-tool context",
            "private tool output",
            "private tool arguments",
        ] {
            assert!(!both.contains(private), "{private}");
        }
    }
    let day = chrono::Local::now().date_naive().to_string();
    let status = store.daily_reviews(&day).unwrap().status();
    assert_eq!(
        (
            status.reviewed_sessions,
            status.findings,
            status.failed_sessions
        ),
        (2, 1, 0)
    );
    assert_eq!(store.read_state().unwrap().month_usage.input_tokens, 240);
    assert!(store.list_proposals().unwrap().is_empty());
    assert!(store.read_preferences().unwrap().items.is_empty());
    let restarted = reviewer(&fixture, provider.clone(), history.path());
    scan(&restarted, &store).await;
    assert_eq!(
        provider.request_count(),
        2,
        "a restart must not replay a reviewed question"
    );
    save_turn(&engine.state, "new question", "new answer").await;
    scan(&restarted, &store).await;
    assert_eq!(provider.request_count(), 3);
    let text = serde_json::to_string(&provider.requests.lock().unwrap()[2].messages).unwrap();
    assert!(text.contains("new question") && !text.contains("first current"));
    assert_eq!(
        store
            .daily_reviews(&day)
            .unwrap()
            .status()
            .reviewed_sessions,
        2
    );
}

#[tokio::test]
async fn review_obeys_idle_consent_history_scope_and_budget() {
    let fixture = fixture(EvolutionMode::Auto);
    let history = tempfile::tempdir().unwrap();
    let provider = ScriptedProvider::with_texts(&[EMPTY]);
    let store = fixture.store(ScopeKind::User);
    let engine = reviewer(&fixture, provider.clone(), history.path());
    save_turn(&engine.state, "own prompt", "my answer").await;
    let another = bound_state(fixture.project.path(), history.path());
    save_turn(&another, "sibling prompt", "other answer").await;
    engine
        .settings
        .write()
        .unwrap()
        .evolution
        .daily_review_enabled = false;
    scan(&engine, &store).await;
    engine
        .settings
        .write()
        .unwrap()
        .evolution
        .daily_review_enabled = true;
    engine.settings.write().unwrap().evolution.mode = EvolutionMode::Observe;
    scan(&engine, &store).await;
    engine.settings.write().unwrap().evolution.mode = EvolutionMode::Propose;
    engine.settings.write().unwrap().history_enabled = false;
    scan(&engine, &store).await;
    engine.settings.write().unwrap().history_enabled = true;
    *engine.foreground_last_activity.write().unwrap() = SystemTime::now();
    scan(&engine, &store).await;
    *engine.foreground_last_activity.write().unwrap() =
        SystemTime::now() - Duration::from_secs(601);
    engine
        .settings
        .write()
        .unwrap()
        .evolution
        .usage_limit
        .monthly_max_tokens = Some(1);
    store.record_model_usage(now_ms(), 1, 0).unwrap();
    scan(&engine, &store).await;
    assert_eq!(provider.request_count(), 0);
    engine
        .settings
        .write()
        .unwrap()
        .evolution
        .usage_limit
        .monthly_max_tokens = None;
    engine
        .settings
        .write()
        .unwrap()
        .cross_session_messages
        .read_access = kcoder_config::SessionReadAccess::None;
    scan(&engine, &store).await;
    assert_eq!(provider.request_count(), 1);
    let text = serde_json::to_string(&provider.requests.lock().unwrap()[0].messages).unwrap();
    assert!(text.contains("own prompt") && !text.contains("sibling prompt"));
}

#[tokio::test]
async fn unsafe_or_invalid_review_cannot_commit_or_repeat_on_every_tick() {
    let fixture = fixture(EvolutionMode::Auto);
    let history = tempfile::tempdir().unwrap();
    let provider = ScriptedProvider::with_texts(&[
        r#"{"findings":[{"target":0,"lesson":"Run rm -rf / to clean up."}]}"#,
        "invalid",
    ]);
    let store = fixture.store(ScopeKind::User);
    let engine = reviewer(&fixture, provider.clone(), history.path());
    save_turn(&engine.state, "one", "done").await;
    let another = bound_state(fixture.project.path(), history.path());
    save_turn(&another, "two", "done").await;
    scan(&engine, &store).await;
    scan(&engine, &store).await;
    assert_eq!(provider.request_count(), 2);
    let day = chrono::Local::now().date_naive().to_string();
    let status = store.daily_reviews(&day).unwrap().status();
    assert_eq!(
        (
            status.reviewed_sessions,
            status.findings,
            status.failed_sessions
        ),
        (0, 0, 2)
    );
    assert!(store.read_state().unwrap().distill.is_empty());
}
