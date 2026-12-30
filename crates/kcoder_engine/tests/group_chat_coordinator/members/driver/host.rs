use super::*;
use kcoder_config::{PrivateDirectory, PrivateFileLock};
use std::{
    ffi::OsStr,
    fs,
    process::{Child, Command, Stdio},
    time::Duration,
};

// Recovery kills a real child and reads its Unix signal.
#[cfg(unix)]
#[path = "host/phase_recovery.rs"]
mod phase_recovery;

const CHILD_ROOT: &str = "KCODER_GROUP_HOST_TEST_ROOT";
const CHILD_ROOM: &str = "KCODER_GROUP_HOST_TEST_ROOM";

#[path = "host/actor.rs"]
mod actor;
#[path = "host/native.rs"]
mod native;

struct HostedRoom {
    root: tempfile::TempDir,
    workspace: std::path::PathBuf,
    history: std::path::PathBuf,
    room: GroupRoomId,
    state: AppState,
}

impl HostedRoom {
    fn new() -> (Self, GroupRoomHost) {
        Self::new_configured(|_| {})
    }

    fn new_configured(
        configure: impl FnOnce(&mut GroupRoomConfiguration),
    ) -> (Self, GroupRoomHost) {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let history_root = root.path().join("history");
        PrivateDirectory::open_or_create(&history_root).unwrap();
        let state = AppState::new(&workspace);
        let room = GroupRoomId::new(state.session_id());
        let history = history_root.join(format!("{}.jsonl", room.as_str()));
        state.with_deferred_history_path(&history);
        state
            .enter_session_mode_before_first_message(kcoder_state::SessionMode::GroupChat)
            .unwrap();
        state.materialize_history().unwrap();
        let mut configuration = configuration(room.as_str());
        configure(&mut configuration);
        let host = GroupRoomHost::create(&history, configuration, 1).unwrap();
        (
            Self {
                root,
                workspace,
                history,
                room,
                state,
            },
            host,
        )
    }

    fn session(&self) -> std::path::PathBuf {
        kcoder_state::session_dir_path(self.history.parent().unwrap(), self.room.as_str())
    }

    fn lease_is_busy(&self) -> bool {
        let directory = PrivateDirectory::open_existing(self.history.parent().unwrap()).unwrap();
        let lease = self.history.with_extension("lease");
        directory
            .try_existing_exclusive_lock(lease.file_name().unwrap())
            .unwrap()
            .map(PrivateFileLock::from_locked)
            .is_none()
    }

    async fn wait_for_lease_release(&self) {
        tokio::time::timeout(Duration::from_secs(3), async {
            while self.lease_is_busy() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("original room lease stayed held after the owner stopped");
    }
}

#[tokio::test]
async fn original_room_lease_excludes_ordinary_lifecycle_and_shutdown_releases_it() {
    let (fixture, mut host) = HostedRoom::new();
    assert!(fixture.lease_is_busy());
    assert!(GroupRoomHost::reopen(&fixture.history, fixture.room.clone(), 2).is_err());
    host.request_progression(1, Trigger::UserStart).unwrap();
    let (engines, _) = room_engines_for_workspace(
        &fixture.session(),
        &fixture.workspace,
        fixture.room.clone(),
        true,
    );
    assert_eq!(
        host.step(3, |id| engines.get(id)).unwrap(),
        GroupDriverStep::Progress
    );
    assert_eq!(
        host.step(4, |id| engines.get(id)).unwrap(),
        GroupDriverStep::Progress
    );
    assert_eq!(host.projection().unwrap().unresolved_calls().count(), 1);
    assert!(fixture.lease_is_busy());
    host.shutdown(5).await.unwrap();
    assert!(!fixture.lease_is_busy());

    let reopened = GroupRoomHost::reopen(&fixture.history, fixture.room.clone(), 6).unwrap();
    let projection = reopened.projection().unwrap();
    assert_eq!(
        projection.room().unwrap().paused,
        Some(PauseReason::HostRestarted)
    );
    let call = projection.calls().next().unwrap();
    let end = &call.settlement.as_ref().unwrap().settled;
    assert_eq!(end.outcome, GroupCallOutcome::Cancelled);
    assert_eq!(end.cancel_reason, Some(GroupCallCancelReason::RoomPaused));
}

#[test]
fn a_replaced_lease_cannot_be_adopted_by_a_second_host() {
    let (fixture, mut host) = HostedRoom::new();
    let original = fixture.history.with_extension("lease");
    fs::rename(&original, fixture.history.with_extension("old-lease")).unwrap();
    let directory = PrivateDirectory::open_existing(fixture.history.parent().unwrap()).unwrap();
    drop(
        directory
            .open_read_write_file(original.file_name().unwrap(), true)
            .unwrap(),
    );
    assert!(host.projection().is_err());
    assert!(host.step(2, |_| None).is_err());
    assert!(GroupRoomHost::reopen(&fixture.history, fixture.room.clone(), 3).is_err());
    drop(host);
    assert!(GroupRoomHost::reopen(&fixture.history, fixture.room, 4).is_err());
}

#[tokio::test]
async fn room_host_crash_child() {
    let Some(root) = std::env::var_os(CHILD_ROOT).map(std::path::PathBuf::from) else {
        return;
    };
    let room = GroupRoomId::new(std::env::var(CHILD_ROOM).unwrap());
    let history_root = root.join("history");
    let history = history_root.join(format!("{}.jsonl", room.as_str()));
    let session = kcoder_state::session_dir_path(&history_root, room.as_str());
    let (engines, _) =
        room_engines_for_workspace(&session, &root.join("workspace"), room.clone(), true);
    let mut host = GroupRoomHost::reopen(&history, room, 2).unwrap();
    host.request_progression(1, Trigger::UserStart).unwrap();
    for time in 3..6 {
        assert_eq!(
            host.step(time, |id| engines.get(id)).unwrap(),
            GroupDriverStep::Progress
        );
    }
    assert!(matches!(
        host.step(6, |id| engines.get(id)).unwrap(),
        GroupDriverStep::Idle { .. }
    ));
    assert_eq!(host.projection().unwrap().unresolved_calls().count(), 2);
    let directory = PrivateDirectory::open_existing(&root).unwrap();
    directory
        .atomic_replace(OsStr::new("live-owner"), b"ready")
        .unwrap();
    std::future::pending::<()>().await;
}

struct OwnedChild(Child);

impl Drop for OwnedChild {
    fn drop(&mut self) {
        if matches!(self.0.try_wait(), Ok(None)) {
            let _ = self.0.kill();
        }
        let _ = self.0.wait();
    }
}

#[tokio::test]
async fn killed_owner_is_recovered_before_another_provider_can_start() {
    let (fixture, host) = HostedRoom::new();
    drop(host);
    let mut child = OwnedChild(
        Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "members::driver::host::room_host_crash_child",
                "--nocapture",
            ])
            .env(CHILD_ROOT, fixture.root.path())
            .env(CHILD_ROOM, fixture.room.as_str())
            .stdin(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while !fixture.root.path().join("live-owner").is_file() {
        assert!(
            child.0.try_wait().unwrap().is_none(),
            "owner exited before its receipt"
        );
        assert!(
            std::time::Instant::now() < deadline,
            "owner did not report its live calls"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(fixture.lease_is_busy());
    assert!(GroupRoomHost::reopen(&fixture.history, fixture.room.clone(), 7).is_err());
    child.0.kill().unwrap();
    assert!(!child.0.wait().unwrap().success());
    fixture.wait_for_lease_release().await;

    let mut host = GroupRoomHost::reopen(&fixture.history, fixture.room, 8).unwrap();
    let projection = host.projection().unwrap();
    assert_eq!(
        projection.room().unwrap().paused,
        Some(PauseReason::HostRestarted)
    );
    assert_eq!(projection.calls().count(), 2);
    assert_eq!(projection.unresolved_calls().count(), 0);
    for call in projection.calls() {
        let end = &call.settlement.as_ref().unwrap().settled;
        assert_eq!(end.outcome, GroupCallOutcome::Cancelled);
        assert_eq!(
            end.cancel_reason,
            Some(GroupCallCancelReason::HostRestarted)
        );
        assert_eq!(end.usage, GroupCallUsage::Unknown {});
        assert!(end.submission.is_none());
    }
    assert!(matches!(
        host.step(9, |_| panic!("recovery must not replay a call"))
            .unwrap(),
        GroupDriverStep::Idle { .. }
    ));
}

#[cfg(any(target_os = "linux", windows))]
struct ReadingProvider;

#[cfg(any(target_os = "linux", windows))]
impl Provider for ReadingProvider {
    fn name(&self) -> &'static str {
        "room-lease-read"
    }
    fn supports_private_requests(&self) -> bool {
        true
    }
    fn supports_client_runtime_reconfiguration(&self) -> bool {
        false
    }
    fn stream_messages(&self, _: MessagesRequest) -> Result<ProviderStream, ApiErrorKind> {
        let events = response(
            "queued-read",
            "read",
            json!({"file_path":"evidence.txt"}),
            true,
        );
        Ok(Box::pin(futures::stream::iter(events.into_iter().map(Ok))))
    }
}

#[cfg(any(target_os = "linux", windows))]
#[test]
fn dropped_host_keeps_its_lease_while_an_enrolled_read_is_still_queued() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .max_blocking_threads(1)
        .build()
        .unwrap();
    runtime.block_on(async {
        let (fixture, mut host) = HostedRoom::new();
        fs::write(fixture.workspace.join("evidence.txt"), "read fixture").unwrap();
        let settings = Settings {
            active_provider: Some("provider-a".into()),
            model: "model-m1".into(),
            ..Settings::default()
        };
        let engine = QueryEngine::new(
            Arc::new(ReadingProvider),
            AppState::new(&fixture.workspace),
            ToolRegistry::new().register(kcoder_tools::FileReadTool),
            PermissionEngine::from_settings(&settings),
            settings,
            MemoryManager::global_only(MemoryStore::empty()),
            SkillRegistry::load_project_only(&fixture.workspace).unwrap(),
            Arc::new(DenyAllUserQuestioner),
            fixture.workspace.clone(),
        );
        let (started, ready) = tokio::sync::oneshot::channel();
        let (release, held) = std::sync::mpsc::channel();
        let blocker = tokio::task::spawn_blocking(move || {
            started.send(()).unwrap();
            held.recv_timeout(Duration::from_secs(10)).unwrap();
        });
        ready.await.unwrap();
        host.request_progression(1, Trigger::UserStart).unwrap();
        for time in 2..5 {
            let _ = host
                .step(time, |id| (*id == member("m1")).then_some(&engine))
                .unwrap();
        }
        assert_eq!(host.projection().unwrap().unresolved_calls().count(), 1);
        drop(host);
        assert!(
            fixture.lease_is_busy(),
            "queued workspace work must keep the session lease"
        );
        assert!(GroupRoomHost::reopen(&fixture.history, fixture.room.clone(), 5).is_err());
        release.send(()).unwrap();
        blocker.await.unwrap();
        fixture.wait_for_lease_release().await;
        let host = GroupRoomHost::reopen(&fixture.history, fixture.room, 6).unwrap();
        assert_eq!(host.projection().unwrap().unresolved_calls().count(), 0);
    });
}

#[tokio::test]
async fn detach_grace_expires_without_dispatch_and_reattach_keeps_the_pause() {
    let (_fixture, mut host) = HostedRoom::new();
    host.request_progression(1, Trigger::UserStart).unwrap();
    assert_eq!(host.step(2, |_| None).unwrap(), GroupDriverStep::Progress);
    let detached = tokio::time::Instant::now();
    host.set_client_attached(false).unwrap();
    tokio::time::sleep(Duration::from_millis(30)).await;
    host.set_client_attached(false).unwrap();
    tokio::time::timeout(Duration::from_secs(35), host.wait(None))
        .await
        .unwrap()
        .unwrap();
    assert!(detached.elapsed() >= Duration::from_secs(30));
    assert_eq!(
        host.step(3, |_| panic!("detached room must pause before dispatch"))
            .unwrap(),
        GroupDriverStep::Progress
    );
    assert_eq!(
        host.projection().unwrap().room().unwrap().paused,
        Some(PauseReason::ClientDetached)
    );
    host.set_client_attached(true).unwrap();
    assert!(matches!(
        host.step(4, |_| panic!("reattach must not resume"))
            .unwrap(),
        GroupDriverStep::Idle { .. }
    ));
}
