//! NoMemory fork isolation over actual forks, an owned on-disk store and the
//! actual child engines' automatic memory paths. Hook effects are separate:
//! SessionEnd still runs and is not counted as a memory side effect.

use super::*;
use crate::test_support::engine_builder::settings_using_main_summary_runtime;
use kcoder_memory::{MemoryManager, MemoryStore, StructuredMemoryStore};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const FACT: &str = "Remember that the isolated group fork must never persist this durable fact.";

struct Fixture {
    root: tempfile::TempDir,
    parent: QueryEngine,
}

fn owned_memory(root: &Path) -> MemoryManager {
    MemoryManager::with_project_dir(
        MemoryStore::with_path(root.join("memory/global.json")),
        root.join("memory/project"),
    )
    .with_structured_store(
        StructuredMemoryStore::open(root.join("memory/structured.db")).unwrap(),
        "group-fork-policy",
    )
}

fn memory_settings() -> Settings {
    let mut settings = settings_using_main_summary_runtime(fixture_settings());
    settings.permission_mode = PermissionMode::Bypass;
    settings.memory.structured_enabled = true;
    settings.memory.observer_mode = kcoder_config::MemoryObserverMode::Deterministic;
    settings.auto_memory_enabled = true;
    settings.auto_tool_memory_enabled = true;
    settings.session_memory.enabled = true;
    settings.session_memory.update_enabled = true;
    settings.session_memory.update_interval_turns = 1;
    settings
}

fn new_fixture() -> Fixture {
    let root = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(root.path().join("workspace")).unwrap();
    let parent = TestEngineBuilder::new(&root.path().join("workspace"))
        .settings(memory_settings())
        .memory_manager(owned_memory(root.path()))
        .build_with_profile_directory();
    Fixture { root, parent }
}

/// Byte snapshot of every memory file plus workspace session-memory and
/// tool-repair artifacts. SQLite `-shm` is a reader index, not stored data.
fn snapshot(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    fn visit(base: &Path, dir: &Path, all: bool, out: &mut BTreeMap<PathBuf, Vec<u8>>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                visit(base, &path, all, out);
                continue;
            }
            let relative = path.strip_prefix(base).unwrap().to_path_buf();
            let text = relative.to_string_lossy();
            if text.ends_with("-shm") {
                continue;
            }
            if all || text.contains("session-memory") || text.contains("tool-repair-examples") {
                out.insert(relative, std::fs::read(&path).unwrap());
            }
        }
    }
    let mut out = BTreeMap::new();
    visit(root, &root.join("memory"), true, &mut out);
    visit(root, &root.join("workspace"), false, &mut out);
    out
}

fn tools(probe: &CountingTool) -> ToolRegistry {
    ToolRegistry::new().register(probe.clone())
}

fn success_steps() -> Vec<Step> {
    vec![
        // Invalid then repaired input feeds the tool-repair recorder.
        Step::Tools(vec![("p1", "probe", json!({}))]),
        Step::Tools(vec![("p2", "probe", json!({"content":"phase result"}))]),
        Step::Text(FACT),
    ]
}

fn policy_overrides(policy: ForkMemoryPolicy) -> SubagentContextOverrides {
    match policy {
        ForkMemoryPolicy::NoMemory => SubagentContextOverrides {
            memory_policy: policy,
            ..scoped_overrides(&["probe"])
        },
        ForkMemoryPolicy::Ordinary => SubagentContextOverrides::default(),
    }
}

/// Re-enable every mutable memory flag on the actual child, then drive each
/// automatic memory path and every teardown reason.
async fn drive_memory_paths(child: &QueryEngine) {
    {
        let mut settings = crate::recover_write_lock(&child.settings, "settings");
        settings.auto_memory_enabled = true;
        settings.auto_tool_memory_enabled = true;
        settings.session_memory.update_enabled = true;
        settings.memory.structured_enabled = true;
    }
    child.activate_client_session();
    child.record_user_prompt(1, "isolated prompt text");
    child.record_verification_observation(
        "verify-1",
        "bash",
        &json!({"command":"cargo test"}),
        false,
    );
    child.maybe_spawn_session_memory_update(1, &[]);
    child.wait_for_session_memory_update_before_compact().await;
    for reason in ["success", "cancelled", "error: fixture"] {
        child.run_session_end_hooks(reason).await;
    }
}

/// No owned background memory work: flags idle and no unfinished task handle.
fn assert_no_owned_memory_work(engine: &QueryEngine) {
    assert!(!engine.memory_observer_worker_running.load(Ordering::SeqCst));
    assert!(!engine.session_memory_update_running.load(Ordering::SeqCst));
    for handle in [
        &engine.memory_observer_worker_handle,
        &engine.session_memory_update_handle,
    ] {
        assert!(
            handle
                .lock()
                .unwrap()
                .as_ref()
                .is_none_or(tokio::task::JoinHandle::is_finished)
        );
    }
}

fn structured_session_exists(engine: &QueryEngine, session_id: &str) -> bool {
    engine
        .memory_manager
        .get_structured_session(session_id)
        .unwrap()
        .is_some()
}

#[tokio::test]
async fn no_memory_fork_writes_nothing_on_success_no_submission_error_and_teardown() {
    let fixture = new_fixture();
    let scenarios: [(&str, Vec<Step>, usize); 3] = [
        ("success", success_steps(), 4),
        // No submission: the turn budget ends while the probe keeps failing.
        (
            "no-submission",
            vec![Step::Tools(vec![("p1", "probe", json!({}))])],
            1,
        ),
        ("error", vec![Step::Fail], 2),
    ];
    for (name, steps, max_turns) in scenarios {
        let before = snapshot(fixture.root.path());
        let probe = CountingTool::new("probe", false).requiring_content();
        let provider = ScriptedProvider::new(steps);
        let id = format!("no-memory-{name}");
        let (result, child) = run_fork(
            &fixture.parent,
            &id,
            policy_overrides(ForkMemoryPolicy::NoMemory),
            tools(&probe),
            provider.clone(),
            memory_settings(),
            max_turns,
        )
        .await;
        assert_eq!(result.is_ok(), name == "success", "{name}: {result:?}");
        let child = child.expect("actual child engine is captured");
        assert!(child.memory_writes_isolated());
        let child_session = child.session_id();
        assert!(!structured_session_exists(&fixture.parent, &child_session));
        assert_eq!(snapshot(fixture.root.path()), before, "{name} during run");

        let requests = provider.request_count();
        drive_memory_paths(&child).await;
        assert_eq!(
            provider.request_count(),
            requests,
            "{name}: no teardown requests"
        );
        assert_eq!(
            snapshot(fixture.root.path()),
            before,
            "{name} after teardown"
        );
        assert!(!structured_session_exists(&fixture.parent, &child_session));
        assert!(
            fixture
                .parent
                .memory_manager
                .structured_summaries_for_session(&child_session, 10)
                .unwrap()
                .is_empty()
        );
        assert_no_owned_memory_work(&child);
    }
    // The parent stays ordinary: it is neither isolated nor rewired.
    assert!(!fixture.parent.memory_writes_isolated());
}

#[tokio::test]
async fn ordinary_fork_positive_control_still_registers_and_tears_down_memory() {
    let fixture = new_fixture();
    let before = snapshot(fixture.root.path());
    let probe = CountingTool::new("probe", false).requiring_content();
    let provider = ScriptedProvider::new(success_steps());
    let (result, child) = run_fork(
        &fixture.parent,
        "ordinary-memory",
        policy_overrides(ForkMemoryPolicy::Ordinary),
        tools(&probe),
        provider.clone(),
        memory_settings(),
        4,
    )
    .await;
    result.unwrap();
    let child = child.expect("actual child engine is captured");
    assert!(!child.memory_writes_isolated());
    let child_session = child.session_id();
    // Existing ordinary fork default: the constructor registers the session.
    assert!(structured_session_exists(&fixture.parent, &child_session));
    assert_ne!(snapshot(fixture.root.path()), before);

    let requests = provider.request_count();
    drive_memory_paths(&child).await;
    assert!(
        provider.request_count() > requests,
        "ordinary teardown requests a summary"
    );
    assert!(
        !fixture
            .parent
            .memory_manager
            .structured_summaries_for_session(&child_session, 10)
            .unwrap()
            .is_empty()
    );
    let repair_examples = child.cwd.join(".kcoder").join("tool-repair-examples");
    assert!(
        std::fs::read_dir(&repair_examples).is_ok_and(|mut entries| entries.next().is_some()),
        "ordinary teardown persists tool-repair examples"
    );
}

#[tokio::test]
async fn ordinary_activation_and_session_end_are_unchanged_for_root_engines() {
    let fixture = new_fixture();
    let session = fixture.parent.session_id();
    fixture.parent.activate_client_session();
    assert!(structured_session_exists(&fixture.parent, &session));
    // An isolated clone of a root engine (the future Group room parent) skips it.
    let root = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(root.path().join("workspace")).unwrap();
    let isolated = TestEngineBuilder::new(&root.path().join("workspace"))
        .settings(memory_settings())
        .memory_manager(owned_memory(root.path()))
        .build_with_profile_directory()
        .with_memory_write_policy(ForkMemoryPolicy::NoMemory)
        .with_memory_write_policy(ForkMemoryPolicy::Ordinary);
    // TestEngineBuilder registers on construction, so this is ONLY a
    // later-write proof for a policy bound after construction. It is not proof
    // of Group room preconstruction isolation, which the room integration must
    // select before its own constructor runs.
    let before = snapshot(root.path());
    assert!(isolated.memory_writes_isolated(), "binding only tightens");
    isolated.state.set_messages(vec![
        Message::user_text("question"),
        Message::assistant_text(FACT),
    ]);
    drive_memory_paths(&isolated).await;
    assert_eq!(snapshot(root.path()), before);
}

#[tokio::test]
async fn cancelled_no_memory_fork_leaves_no_owned_work_and_spares_peers() {
    let fixture = new_fixture();
    let peer = new_fixture();
    let peer_before = snapshot(peer.root.path());
    let before = snapshot(fixture.root.path());
    let probe = CountingTool::new("probe", false).requiring_content();
    let provider = ScriptedProvider::new(vec![Step::Hang]);
    let token = CancellationToken::new();
    let canceller = {
        let token = token.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            token.cancel();
        })
    };
    let overrides = SubagentContextOverrides {
        abort_token: Some(token.clone()),
        ..policy_overrides(ForkMemoryPolicy::NoMemory)
    };
    let (result, child) = tokio::time::timeout(
        std::time::Duration::from_secs(60),
        run_fork(
            &fixture.parent,
            "no-memory-cancel",
            overrides,
            tools(&probe),
            provider.clone(),
            memory_settings(),
            2,
        ),
    )
    .await
    .expect("cancellation must settle the fork");
    canceller.await.unwrap();
    let error = result.unwrap_err();
    assert!(
        error.downcast_ref::<ForkedAgentAborted>().is_some(),
        "{error:#}"
    );
    let child = child.expect("actual child engine is captured");
    assert!(child.cancel_token().is_cancelled());
    assert!(!fixture.parent.cancel_token().is_cancelled());
    assert!(!peer.parent.cancel_token().is_cancelled());
    assert_eq!(
        fixture.parent.subagent_semaphore.available_permits(),
        crate::MAX_CONCURRENT_SUBAGENTS
    );
    assert!(
        !fixture
            .parent
            .background_jobs
            .live_views
            .contains("no-memory-cancel")
    );
    assert_eq!(snapshot(fixture.root.path()), before);
    let requests = provider.request_count();
    drive_memory_paths(&child).await;
    assert_eq!(provider.request_count(), requests);
    assert_no_owned_memory_work(&child);
    assert_eq!(snapshot(fixture.root.path()), before);
    assert_eq!(snapshot(peer.root.path()), peer_before);
    assert!(!structured_session_exists(
        &fixture.parent,
        &child.session_id()
    ));
}
