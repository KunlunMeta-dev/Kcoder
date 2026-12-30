//! Executable evidence for group-chat storage assumptions A6 and A10.
//!
//! These tests exercise public State APIs against owned temporary fixtures.
//! The app-server `SessionLease` type is private to `kcoder_cli`, so `hold_session_lease`
//! holds the same exclusive lock on the same `<history>.lease` file that State retention checks.

use fs2::FileExt;
use kcoder_config::PrivateDirectory;
use kcoder_state::{
    AppState, PreparedSessionResume, SessionCandidateScanner, SessionMode,
    artifact_id_path_component, capture_session_metadata_bounded, capture_task_workspace_metadata,
    delete_session_history_files, history_has_persisted_session_cwd, history_persisted_base_cwd,
    history_persisted_goal, history_persisted_goal_history, history_persisted_session_mode,
    load_history, load_transcript_history, prepare_session_metadata,
    prepare_session_metadata_bounded, prepare_session_resume, prepare_session_resume_counting,
    prepare_session_resume_real_user_counting, prune_session_history, recent_session_candidates,
    recent_session_candidates_report, recent_sessions, session_dir_path, session_state_path,
    session_timestamps_ms,
};
use kcoder_types::Message;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

// Deliberately not `group_chat`: this value must stay unknown after that variant is added.
const UNSUPPORTED_MODE: &str = "kcoder_preflight_unsupported_future_mode";
const SIDECAR_BUDGET: u64 = 1024 * 1024;

#[test]
fn group_chat_mode_owns_an_empty_history_and_rejects_transcript_writes() {
    use kcoder_state::group_chat::GroupSessionLease;
    use kcoder_types::group_chat::GroupRoomId;

    let fixture = Fixture::new();
    let ordinary = fixture.deferred_session();
    ordinary.state.commit_session_state();
    ordinary.state.materialize_history().unwrap();
    assert!(
        GroupSessionLease::acquire_for_creation(&ordinary.history, GroupRoomId::new(ordinary.id))
            .err()
            .unwrap()
            .to_string()
            .contains("persisted group_chat session")
    );
    assert!(!ordinary.history.with_extension("lease").exists());

    let group = fixture.deferred_session();
    assert!(
        group
            .state
            .enter_session_mode_before_first_message(SessionMode::GroupChat)
            .unwrap()
    );
    assert!(!group.history.exists());
    group.state.materialize_history().unwrap();
    assert_eq!(
        history_persisted_session_mode(&group.history).unwrap(),
        SessionMode::GroupChat
    );
    assert_eq!(
        prepare_session_resume(&group.history)
            .unwrap()
            .session_mode(),
        SessionMode::GroupChat
    );
    assert!(
        AppState::new(&fixture.workspace)
            .resume_from_history(&group.history)
            .is_err()
    );
    assert!(
        group
            .state
            .enter_session_mode_before_first_message(SessionMode::Default)
            .is_err()
    );
    assert!(
        group
            .state
            .add_message_with_uuid(Message::user_text("ordinary input"), "input-1")
            .is_err()
    );
    group.state.save_history().unwrap();
    assert!(group.state.messages().is_empty());
    assert_eq!(fs::metadata(&group.history).unwrap().len(), 0);
    assert!(
        GroupSessionLease::acquire_for_creation(&group.history, GroupRoomId::new(group.id)).is_ok()
    );
}

struct Fixture {
    _root: tempfile::TempDir,
    workspace: PathBuf,
    history_dir: PathBuf,
}

struct Session {
    state: AppState,
    id: String,
    history: PathBuf,
    directory: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let canonical = fs::canonicalize(root.path()).unwrap();
        let workspace = canonical.join("workspace");
        fs::create_dir(&workspace).unwrap();
        let history_dir = canonical.join("history");
        PrivateDirectory::open_or_create(&history_dir).unwrap();
        Self {
            _root: root,
            workspace,
            history_dir,
        }
    }

    /// Bind a new session the way app-server candidates do, without publishing anything.
    fn deferred_session(&self) -> Session {
        let state = AppState::new(&self.workspace);
        let id = state.session_id();
        let history = self
            .history_dir
            .join(format!("{}.jsonl", artifact_id_path_component(&id)));
        state.with_deferred_history_path(&history);
        let directory = session_dir_path(&self.history_dir, &id);
        Session {
            state,
            id,
            history,
            directory,
        }
    }

    /// Publish a zero-message session in the mode-before-body order the plan requires.
    fn room(&self) -> Session {
        let session = self.deferred_session();
        session.state.commit_session_state();
        session.state.materialize_history().unwrap();
        write_group_artifacts(&session.directory);
        session
    }

    fn chat(&self, text: &str) -> Session {
        let session = self.deferred_session();
        session.state.add_message(Message::user_text(text));
        session.state.save_history().unwrap();
        session.state.commit_session_state();
        session
    }

    fn candidate_ids(&self) -> BTreeSet<String> {
        recent_session_candidates(&self.history_dir)
            .unwrap()
            .into_iter()
            .map(|(id, _, _)| id)
            .collect()
    }
}

/// Mirror the planned `<session dir>/group/` layout through the private-file boundary.
fn write_group_artifacts(session_directory: &Path) {
    let session = PrivateDirectory::open_or_create(session_directory).unwrap();
    let group = session.open_child(OsStr::new("group"), true).unwrap();
    group
        .append(OsStr::new("events.jsonl"), b"{\"sequence\":1}\n")
        .unwrap();
    group
        .atomic_replace(OsStr::new("ballots.jsonl"), b"{\"sealed\":true}\n")
        .unwrap();
    group
        .open_child(OsStr::new("evidence"), true)
        .unwrap()
        .atomic_replace(OsStr::new("excerpt.txt"), b"evidence")
        .unwrap();
    group
        .open_child(OsStr::new("plan"), true)
        .unwrap()
        .atomic_replace(OsStr::new("v1.md"), b"# plan")
        .unwrap();
}

fn group_files() -> [&'static str; 4] {
    [
        "group/events.jsonl",
        "group/ballots.jsonl",
        "group/evidence/excerpt.txt",
        "group/plan/v1.md",
    ]
}

fn assert_group_present(session_directory: &Path) {
    for file in group_files() {
        assert!(session_directory.join(file).is_file(), "missing {file}");
    }
}

/// Directories map to `None` so that an emptied subtree is still a visible change.
fn tree(root: &Path) -> BTreeMap<PathBuf, Option<Vec<u8>>> {
    fn visit(root: &Path, path: &Path, result: &mut BTreeMap<PathBuf, Option<Vec<u8>>>) {
        for entry in fs::read_dir(path).unwrap() {
            let path = entry.unwrap().path();
            let relative = path.strip_prefix(root).unwrap().to_path_buf();
            if fs::symlink_metadata(&path).unwrap().is_dir() {
                result.insert(relative, None);
                visit(root, &path, result);
            } else {
                result.insert(relative, Some(fs::read(&path).unwrap()));
            }
        }
    }
    let mut result = BTreeMap::new();
    visit(root, root, &mut result);
    result
}

/// Hold the exclusive advisory lock that both SessionLease and State retention contend on.
fn hold_session_lease(history: &Path) -> File {
    let mut options = OpenOptions::new();
    options.create(true).truncate(false).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(history.with_extension("lease")).unwrap();
    FileExt::try_lock_exclusive(&file).unwrap();
    file
}

fn lease_is_contended(history: &Path) -> bool {
    let probe = File::open(history.with_extension("lease")).unwrap();
    FileExt::try_lock_exclusive(&probe).is_err()
}

/// Retention sorts on the primary file's mtime, so fixed values give a deterministic age.
fn set_history_age(history: &Path, epoch_seconds: u64) {
    OpenOptions::new()
        .write(true)
        .open(history)
        .unwrap()
        .set_modified(UNIX_EPOCH + Duration::from_secs(epoch_seconds))
        .unwrap();
}

fn history_mtime(history: &Path) -> SystemTime {
    fs::metadata(history).unwrap().modified().unwrap()
}

/// Change only `session_mode`, using the same handle-relative replace the sidecar commit uses.
fn set_persisted_session_mode(fixture: &Fixture, session: &Session, mode: &str) {
    let path = session_state_path(&fixture.history_dir, &session.id);
    let before: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let mut after = before.clone();
    after
        .as_object_mut()
        .unwrap()
        .insert("session_mode".into(), json!(mode));
    PrivateDirectory::open_existing(&session.directory)
        .unwrap()
        .atomic_replace(
            OsStr::new("state.json"),
            &serde_json::to_vec_pretty(&after).unwrap(),
        )
        .unwrap();

    let mut written: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(written["session_mode"], json!(mode));
    let mut expected = before;
    let written = written.as_object_mut().unwrap();
    let expected = expected.as_object_mut().unwrap();
    written.remove("session_mode");
    expected.remove("session_mode");
    assert_eq!(written, expected, "only session_mode may change");
}

fn rejected<T>(label: &str, result: anyhow::Result<T>) -> anyhow::Error {
    match result {
        Ok(_) => panic!("{label} accepted an unsupported session mode"),
        Err(error) => error,
    }
}

/// Assert the mode itself caused the rejection, not an unrelated fixture failure.
fn assert_mode_rejected<T>(label: &str, result: anyhow::Result<T>) {
    let error = format!("{:#}", rejected(label, result));
    assert!(
        error.contains("unknown variant") && error.contains(UNSUPPORTED_MODE),
        "{label} failed for another reason: {error}"
    );
}

fn state_fingerprint(state: &AppState) -> Value {
    json!({
        "snapshot": state.snapshot(),
        "history": state.history_path(),
        "sidecar": state.session_state_path(),
        "base_cwd": state.base_cwd(),
        "artifact_session": state.artifact_session_id(),
    })
}

#[test]
fn group_chat_preflight_materialize_publishes_empty_room_after_sidecar_commit() {
    let fixture = Fixture::new();
    let session = fixture.deferred_session();
    let sidecar = session_state_path(&fixture.history_dir, &session.id);

    // Binding a deferred path publishes neither a body nor a sidecar.
    assert!(!session.history.exists());
    assert!(!sidecar.exists());
    assert!(fixture.candidate_ids().is_empty());

    // The sidecar alone does not make a session discoverable or resumable.
    session.state.commit_session_state();
    assert!(sidecar.is_file());
    assert!(!session.history.exists());
    assert!(fixture.candidate_ids().is_empty());
    assert!(prepare_session_resume(&session.history).is_err());

    // Group data under the session directory publishes nothing either.
    write_group_artifacts(&session.directory);
    assert!(fixture.candidate_ids().is_empty());
    assert!(prepare_session_resume(&session.history).is_err());

    // Materialization is the publishing step, and it adds no conversation record.
    session.state.materialize_history().unwrap();
    assert_eq!(fs::read(&session.history).unwrap(), b"");
    assert_eq!(
        fixture.candidate_ids(),
        BTreeSet::from([session.id.clone()])
    );

    let prepared = prepare_session_resume(&session.history).unwrap();
    prepared.verify_empty_creation_history().unwrap();
    assert_eq!(prepared.transcript_len(), 0);
    assert!(prepared.load_transcript_messages().unwrap().is_empty());
    assert_eq!(
        prepared.persisted_base_cwd(),
        Some(fixture.workspace.as_path())
    );
    assert!(load_history(&session.history).unwrap().is_empty());
    assert!(
        load_transcript_history(&session.history)
            .unwrap()
            .is_empty()
    );

    let metadata = prepare_session_metadata(&session.history).unwrap();
    assert_eq!(metadata.session_mode(), SessionMode::Default);
    assert_eq!(metadata.base_cwd(), Some(fixture.workspace.as_path()));

    // Message-counting discovery intentionally omits empty sessions, so a room needs
    // candidate discovery rather than `recent_sessions`.
    assert!(
        recent_sessions(&fixture.history_dir, 10)
            .unwrap()
            .is_empty()
    );

    let group = session.directory.join("group");
    let group_before = tree(&group);
    let restored = AppState::new(&fixture.workspace);
    assert_eq!(restored.resume_from_history(&session.history).unwrap(), 0);
    assert_eq!(restored.session_id(), session.id);
    assert_eq!(restored.history_path().as_ref(), Some(&session.history));
    assert!(restored.messages().is_empty());
    assert_eq!(tree(&group), group_before);
    assert_eq!(fs::read(&session.history).unwrap(), b"");
    prepare_session_resume(&session.history)
        .unwrap()
        .verify_empty_creation_history()
        .unwrap();
}

#[test]
fn group_chat_preflight_group_events_are_not_scanned_as_sessions() {
    let fixture = Fixture::new();
    let room = fixture.room();

    // `events.jsonl` has a primary-history extension, but scans stay at the top level.
    assert_group_present(&room.directory);
    let report = recent_session_candidates_report(&fixture.history_dir).unwrap();
    assert_eq!(report.issue_count, 0);
    assert_eq!(fixture.candidate_ids(), BTreeSet::from([room.id]));
}

#[test]
fn group_chat_preflight_mode_commit_must_precede_materialization() {
    // Without a sidecar the same empty body reads as an ordinary Default session.
    let fixture = Fixture::new();
    let unordered = fixture.deferred_session();
    unordered.state.materialize_history().unwrap();
    assert!(fixture.candidate_ids().contains(&unordered.id));
    assert_eq!(
        history_persisted_session_mode(&unordered.history).unwrap(),
        SessionMode::Default
    );
    assert_eq!(
        history_persisted_base_cwd(&unordered.history).unwrap(),
        None
    );
    assert!(!history_has_persisted_session_cwd(&unordered.history).unwrap());

    // A mode committed first survives materialization and a zero-message resume.
    let ordered = fixture.deferred_session();
    assert!(
        ordered
            .state
            .enter_session_mode_before_first_message(SessionMode::Orchestrate)
            .unwrap()
    );
    ordered.state.materialize_history().unwrap();
    assert_eq!(
        history_persisted_session_mode(&ordered.history).unwrap(),
        SessionMode::Orchestrate
    );
    let restored = AppState::new(&fixture.workspace);
    assert_eq!(restored.resume_from_history(&ordered.history).unwrap(), 0);
    assert_eq!(restored.session_mode(), SessionMode::Orchestrate);
}

#[test]
fn group_chat_preflight_delete_removes_room_group_tree_and_keeps_peer() {
    let fixture = Fixture::new();
    let room = fixture.room();
    let peer = fixture.room();
    let peer_before = tree(&peer.directory);

    // State accepts only a primary history path; these sources must not delete the room.
    assert!(delete_session_history_files(&room.directory).is_err());
    assert!(delete_session_history_files(&room.history.with_extension("exit.jsonl")).is_err());
    assert_group_present(&room.directory);

    let lease = hold_session_lease(&room.history);
    assert!(lease_is_contended(&room.history));
    let deleted = delete_session_history_files(&room.history).unwrap();

    assert!(deleted.contains(&room.history));
    assert!(deleted.contains(&room.directory));
    assert!(!room.history.exists());
    assert!(!room.directory.exists());

    // The lock identity stays stable for handles another process already opened.
    assert!(room.history.with_extension("lease").is_file());
    assert!(lease_is_contended(&room.history));
    drop(lease);

    // The tombstone keeps the room gone, including for its previously bound writer.
    assert_eq!(fixture.candidate_ids(), BTreeSet::from([peer.id.clone()]));
    assert!(prepare_session_resume(&room.history).is_err());
    assert!(room.state.materialize_history().is_err());
    assert!(!room.history.exists());
    assert!(!room.directory.exists());

    assert_eq!(tree(&peer.directory), peer_before);
    assert_group_present(&peer.directory);
    prepare_session_resume(&peer.history)
        .unwrap()
        .verify_empty_creation_history()
        .unwrap();
}

#[test]
fn group_chat_preflight_group_directory_without_source_is_not_a_deletable_session() {
    let fixture = Fixture::new();
    let id = "orphan-group-directory";
    let history = fixture.history_dir.join(format!("{id}.jsonl"));
    let directory = session_dir_path(&fixture.history_dir, id);
    write_group_artifacts(&directory);
    let before = tree(&fixture.history_dir);

    assert!(fixture.candidate_ids().is_empty());
    assert!(prepare_session_resume(&history).is_err());
    let error = format!(
        "{:#}",
        rejected("delete", delete_session_history_files(&history))
    );
    assert!(error.contains("persisted thread not found"), "{error}");
    let report = prune_session_history(&fixture.history_dir, 0).unwrap();
    assert_eq!(report.deleted_sessions, 0);
    assert_eq!(tree(&fixture.history_dir), before);
}

#[cfg(target_os = "linux")]
#[test]
fn group_chat_preflight_linux_marked_delete_binds_workspace_and_removes_group_tree() {
    let fixture = Fixture::new();
    let room = fixture.room();
    let peer = fixture.room();
    let peer_before = tree(&peer.directory);
    let foreign = fixture.workspace.with_file_name("foreign-workspace");
    fs::create_dir(&foreign).unwrap();

    let _lease = hold_session_lease(&room.history);
    assert!(kcoder_state::mark_session_history_deleted(&room.history, &foreign).is_err());
    assert!(room.history.is_file());
    assert_group_present(&room.directory);

    // The same order as app-server thread/delete: lease, tombstone, then sidecars.
    let proof =
        kcoder_state::mark_session_history_deleted(&room.history, &fixture.workspace).unwrap();
    assert_eq!(proof.thread_id(), room.id);
    assert!(!room.history.exists());
    assert_group_present(&room.directory);

    delete_session_history_files(&room.history).unwrap();
    assert!(!room.directory.exists());
    kcoder_state::read_session_history_deletion(&room.history, &fixture.workspace)
        .unwrap()
        .unwrap()
        .verify(&room.history, &fixture.workspace)
        .unwrap();
    assert_eq!(fixture.candidate_ids(), BTreeSet::from([peer.id]));
    assert_eq!(tree(&peer.directory), peer_before);
}

#[test]
fn group_chat_preflight_prune_covers_group_artifacts_and_respects_held_lease() {
    let fixture = Fixture::new();
    let newest = fixture.room();
    let expired = fixture.room();
    let leased = fixture.room();
    set_history_age(&newest.history, 3_000);
    set_history_age(&expired.history, 2_000);
    set_history_age(&leased.history, 1_000);
    let newest_before = tree(&newest.directory);
    let leased_before = tree(&leased.directory);

    let lease = hold_session_lease(&leased.history);
    let report = prune_session_history(&fixture.history_dir, 1).unwrap();

    assert_eq!(report.deleted_sessions, 1);
    assert_eq!(report.kept_sessions, 2);
    assert!(report.deleted_files.contains(&expired.history));
    assert!(report.deleted_files.contains(&expired.directory));
    assert!(!expired.history.exists());
    assert!(!expired.directory.exists());
    assert_eq!(tree(&newest.directory), newest_before);
    assert_eq!(tree(&leased.directory), leased_before);
    assert!(leased.history.is_file());
    prepare_session_resume(&leased.history)
        .unwrap()
        .verify_empty_creation_history()
        .unwrap();

    // Only the lease protected that older session; releasing it makes it eligible.
    drop(lease);
    let report = prune_session_history(&fixture.history_dir, 1).unwrap();
    assert_eq!(report.deleted_sessions, 1);
    assert!(!leased.directory.exists());
    assert_eq!(tree(&newest.directory), newest_before);
}

#[test]
fn group_chat_preflight_prune_age_ignores_group_activity_without_a_lease() {
    let fixture = Fixture::new();
    let quiet_peer = fixture.room();
    let active_room = fixture.room();
    set_history_age(&quiet_peer.history, 2_000);
    set_history_age(&active_room.history, 1_000);
    let active_age = history_mtime(&active_room.history);

    // Neither group appends nor sidecar commits advance the primary file's mtime.
    PrivateDirectory::open_existing(&active_room.directory.join("group"))
        .unwrap()
        .append(OsStr::new("events.jsonl"), b"{\"sequence\":2}\n")
        .unwrap();
    active_room.state.commit_session_state();
    assert_eq!(history_mtime(&active_room.history), active_age);

    let report = prune_session_history(&fixture.history_dir, 1).unwrap();
    assert_eq!(report.deleted_sessions, 1);
    assert!(!active_room.directory.exists());
    assert_group_present(&quiet_peer.directory);
}

#[test]
fn group_chat_preflight_unsupported_mode_is_rejected_without_side_effects() {
    let fixture = Fixture::new();
    let target = fixture.chat("target conversation must survive");
    let unsupported = [fixture.room(), fixture.chat("persisted conversation")];
    for session in &unsupported {
        set_persisted_session_mode(&fixture, session, UNSUPPORTED_MODE);
    }
    let disk_before = tree(&fixture.history_dir);
    let target_before = state_fingerprint(&target.state);

    for session in &unsupported {
        let history = &session.history;
        assert_mode_rejected("prepare", prepare_session_resume(history));
        assert_mode_rejected(
            "prepare counting",
            prepare_session_resume_counting(history, |_| true),
        );
        assert_mode_rejected(
            "prepare real-user counting",
            prepare_session_resume_real_user_counting(history),
        );
        assert_mode_rejected("restore", target.state.resume_from_history(history));

        assert_mode_rejected("metadata", prepare_session_metadata(history));
        assert_mode_rejected(
            "bounded metadata",
            prepare_session_metadata_bounded(history, SIDECAR_BUDGET),
        );
        assert_mode_rejected(
            "captured metadata",
            capture_session_metadata_bounded(history, SIDECAR_BUDGET)
                .unwrap()
                .prepare(),
        );
        assert_mode_rejected(
            "captured task metadata",
            capture_task_workspace_metadata(history, || Ok(()))
                .unwrap()
                .prepare(),
        );
        assert_mode_rejected("mode", history_persisted_session_mode(history));
        assert_mode_rejected("base cwd", history_persisted_base_cwd(history));
        assert_mode_rejected("cwd presence", history_has_persisted_session_cwd(history));
        assert_mode_rejected("goal", history_persisted_goal(history));
        assert_mode_rejected("goal history", history_persisted_goal_history(history));
        assert_mode_rejected("timestamps", session_timestamps_ms(history));
    }

    assert_eq!(state_fingerprint(&target.state), target_before);
    assert_eq!(tree(&fixture.history_dir), disk_before);
}

#[test]
fn group_chat_preflight_rejection_comes_from_mode_not_the_rewrite_boundary() {
    // A known value through the identical rewrite stays restorable, so the rejection
    // above cannot be an artifact of editing the sidecar outside a source transaction.
    let fixture = Fixture::new();
    let room = fixture.room();
    set_persisted_session_mode(&fixture, &room, "orchestrate");

    let restored = AppState::new(&fixture.workspace);
    assert_eq!(restored.resume_from_history(&room.history).unwrap(), 0);
    assert_eq!(restored.session_mode(), SessionMode::Orchestrate);
}

#[test]
fn group_chat_preflight_prepared_resume_does_not_erase_a_later_unsupported_mode() {
    // The rewrite below bypasses the source transaction, so the prepared control stamp still
    // matches at apply time; only the prepared sidecar observation can reject it.
    let fixture = Fixture::new();
    let target = fixture.chat("target conversation must survive");
    let room = fixture.room();
    let prepared = prepare_session_resume(&room.history).unwrap();
    set_persisted_session_mode(&fixture, &room, UNSUPPORTED_MODE);
    let sidecar = session_state_path(&fixture.history_dir, &room.id);
    let target_before = state_fingerprint(&target.state);
    let disk_before = tree(&fixture.history_dir);

    let result = target.state.apply_prepared_session_resume(prepared);

    let persisted: Value = serde_json::from_slice(&fs::read(&sidecar).unwrap()).unwrap();
    assert!(
        result.is_err(),
        "stale prepared restore accepted an unsupported mode: target session is room={}, \
         target mode={:?}, on-disk session_mode={}",
        target.state.session_id() == room.id,
        target.state.session_mode(),
        persisted["session_mode"],
    );
    assert_eq!(state_fingerprint(&target.state), target_before);
    assert_eq!(tree(&fixture.history_dir), disk_before);
}

#[test]
fn group_chat_preflight_prepared_resume_is_fenced_by_source_metadata_transactions() {
    // Any writer using the source transaction advances the control revision, which is
    // what a future release's mode write would do; only out-of-band edits escape it.
    let fixture = Fixture::new();
    let target = fixture.chat("target conversation must survive");
    let room = fixture.room();
    let prepared = prepare_session_resume(&room.history).unwrap();
    room.state.commit_session_state();
    let target_before = state_fingerprint(&target.state);
    let disk_before = tree(&fixture.history_dir);

    let error = format!(
        "{:#}",
        rejected(
            "fenced prepared restore",
            target.state.apply_prepared_session_resume(prepared)
        )
    );

    assert!(error.contains("history source changed"), "{error}");
    assert_eq!(state_fingerprint(&target.state), target_before);
    assert_eq!(tree(&fixture.history_dir), disk_before);
}

/// Apply `prepared` to a separate live session and require a stale-metadata rejection that
/// leaves the target and every file, including control records, exactly as they were.
fn assert_stale_observation_rejected(
    fixture: &Fixture,
    target: &Session,
    prepared: PreparedSessionResume,
) {
    let target_before = state_fingerprint(&target.state);
    let disk_before = tree(&fixture.history_dir);

    let error = format!(
        "{:#}",
        rejected(
            "stale metadata restore",
            target.state.apply_prepared_session_resume(prepared)
        )
    );

    assert!(error.contains("session metadata changed"), "{error}");
    assert_eq!(state_fingerprint(&target.state), target_before);
    assert_eq!(tree(&fixture.history_dir), disk_before);
}

/// Move a primary sidecar to the legacy `<id>.state.json` leaf.
fn move_sidecar_to_legacy(fixture: &Fixture, session: &Session) -> PathBuf {
    let legacy = session.history.with_extension("state.json");
    fs::rename(
        session_state_path(&fixture.history_dir, &session.id),
        &legacy,
    )
    .unwrap();
    legacy
}

fn write_primary_sidecar(session: &Session, bytes: &[u8]) {
    PrivateDirectory::open_or_create(&session.directory)
        .unwrap()
        .atomic_replace(OsStr::new("state.json"), bytes)
        .unwrap();
}

#[test]
fn group_chat_preflight_prepared_resume_applies_when_metadata_is_unchanged() {
    let fixture = Fixture::new();
    let target = fixture.chat("target conversation is replaced");
    let room = fixture.room();
    let prepared = prepare_session_resume(&room.history).unwrap();

    assert_eq!(
        target
            .state
            .apply_prepared_session_resume(prepared)
            .unwrap(),
        0
    );
    assert_eq!(target.state.session_id(), room.id);
    assert!(target.state.messages().is_empty());
    assert_group_present(&room.directory);
}

#[test]
fn group_chat_preflight_prepared_resume_rejects_stale_supported_field() {
    // A supported value is parseable, so only the observation can protect the newer write.
    let fixture = Fixture::new();
    let target = fixture.chat("target conversation must survive");
    let room = fixture.room();
    let prepared = prepare_session_resume(&room.history).unwrap();
    set_persisted_session_mode(&fixture, &room, "orchestrate");

    assert_stale_observation_rejected(&fixture, &target, prepared);
}

#[test]
fn group_chat_preflight_prepared_resume_rejects_removed_sidecar() {
    let fixture = Fixture::new();
    let target = fixture.chat("target conversation must survive");
    let room = fixture.room();
    let prepared = prepare_session_resume(&room.history).unwrap();
    fs::remove_file(session_state_path(&fixture.history_dir, &room.id)).unwrap();

    assert_stale_observation_rejected(&fixture, &target, prepared);
}

#[test]
fn group_chat_preflight_prepared_resume_rejects_identical_bytes_at_a_new_identity() {
    let fixture = Fixture::new();
    let target = fixture.chat("target conversation must survive");
    let room = fixture.room();
    let prepared = prepare_session_resume(&room.history).unwrap();
    let sidecar = session_state_path(&fixture.history_dir, &room.id);
    write_primary_sidecar(&room, &fs::read(sidecar).unwrap());

    assert_stale_observation_rejected(&fixture, &target, prepared);
}

#[test]
fn group_chat_preflight_prepared_resume_rejects_in_place_byte_change() {
    // Identity alone would miss this: the same inode now holds different bytes.
    let fixture = Fixture::new();
    let target = fixture.chat("target conversation must survive");
    let room = fixture.room();
    let prepared = prepare_session_resume(&room.history).unwrap();
    let sidecar = session_state_path(&fixture.history_dir, &room.id);
    let mut bytes = fs::read(&sidecar).unwrap();
    bytes.push(b'\n');
    OpenOptions::new()
        .write(true)
        .open(&sidecar)
        .unwrap()
        .write_all(&bytes)
        .unwrap();

    assert_stale_observation_rejected(&fixture, &target, prepared);
}

#[test]
fn group_chat_preflight_prepared_resume_rejects_primary_appearing_over_legacy() {
    let fixture = Fixture::new();
    let target = fixture.chat("target conversation must survive");
    let room = fixture.room();
    let legacy = move_sidecar_to_legacy(&fixture, &room);
    let prepared = prepare_session_resume(&room.history).unwrap();
    write_primary_sidecar(&room, &fs::read(legacy).unwrap());

    assert_stale_observation_rejected(&fixture, &target, prepared);
}

#[test]
fn group_chat_preflight_prepared_resume_rejects_selection_falling_back_to_legacy() {
    let fixture = Fixture::new();
    let target = fixture.chat("target conversation must survive");
    let room = fixture.room();
    let prepared = prepare_session_resume(&room.history).unwrap();
    move_sidecar_to_legacy(&fixture, &room);

    assert_stale_observation_rejected(&fixture, &target, prepared);
}

#[test]
fn group_chat_preflight_prepared_resume_rejects_sidecar_appearing_after_missing() {
    let fixture = Fixture::new();
    let target = fixture.chat("target conversation must survive");
    let room = fixture.deferred_session();
    room.state.materialize_history().unwrap();
    let prepared = prepare_session_resume(&room.history).unwrap();
    write_primary_sidecar(
        &room,
        br#"{"schema_version":1,"session_mode":"orchestrate"}"#,
    );

    assert_stale_observation_rejected(&fixture, &target, prepared);
}

#[test]
fn group_chat_preflight_prepared_resume_keeps_uncontrolled_legacy_source_untouched() {
    // This source has no control record, and entering the fence would publish one.
    let fixture = Fixture::new();
    let target = fixture.chat("target conversation must survive");
    let id = "legacy-uncontrolled-session";
    let history = fixture.history_dir.join(format!("{id}.jsonl"));
    fs::write(&history, b"").unwrap();
    let legacy = history.with_extension("state.json");
    fs::write(&legacy, br#"{"schema_version":1}"#).unwrap();
    let prepared = prepare_session_resume(&history).unwrap();
    let primary = session_dir_path(&fixture.history_dir, id);
    PrivateDirectory::open_or_create(&primary)
        .unwrap()
        .atomic_replace(OsStr::new("state.json"), br#"{"schema_version":1}"#)
        .unwrap();

    assert_stale_observation_rejected(&fixture, &target, prepared);
}

#[test]
fn group_chat_preflight_prepared_resume_still_supports_legacy_and_missing_sidecars() {
    let fixture = Fixture::new();

    let legacy_room = fixture.room();
    set_persisted_session_mode(&fixture, &legacy_room, "orchestrate");
    move_sidecar_to_legacy(&fixture, &legacy_room);
    let restored = AppState::new(&fixture.workspace);
    let prepared = prepare_session_resume(&legacy_room.history).unwrap();
    assert_eq!(restored.apply_prepared_session_resume(prepared).unwrap(), 0);
    assert_eq!(restored.session_mode(), SessionMode::Orchestrate);

    let missing = fixture.deferred_session();
    missing.state.materialize_history().unwrap();
    let restored = AppState::new(&fixture.workspace);
    let prepared = prepare_session_resume(&missing.history).unwrap();
    assert_eq!(restored.apply_prepared_session_resume(prepared).unwrap(), 0);
    assert_eq!(restored.session_mode(), SessionMode::Default);
}

#[test]
fn group_chat_preflight_prepared_resume_still_does_not_reread_the_history_body() {
    // The revalidation covers the sidecar only: the prepared body stays authoritative.
    let fixture = Fixture::new();
    let chat = fixture.chat("captured before the body disappeared");
    let prepared = prepare_session_resume(&chat.history).unwrap();
    fs::remove_file(&chat.history).unwrap();

    let restored = AppState::new(&fixture.workspace);
    assert_eq!(restored.apply_prepared_session_resume(prepared).unwrap(), 1);
    assert_eq!(restored.session_id(), chat.id);
    assert!(
        restored.messages()[0]
            .preview(100)
            .contains("captured before the body disappeared")
    );
}

#[cfg(unix)]
#[test]
fn group_chat_preflight_prepared_resume_works_below_a_symlinked_history_directory() {
    // The metadata capture walks without following links, so it must resolve the parent
    // first, as the history source does; a profile may legitimately sit below a symlink.
    let fixture = Fixture::new();
    let room = fixture.room();
    let link = fixture.history_dir.with_file_name("history-link");
    std::os::unix::fs::symlink(&fixture.history_dir, &link).unwrap();
    let linked_history = link.join(room.history.file_name().unwrap());

    let restored = AppState::new(&fixture.workspace);
    assert_eq!(restored.resume_from_history(&linked_history).unwrap(), 0);
    assert_eq!(restored.session_id(), room.id);
}

#[test]
fn group_chat_preflight_writers_cannot_replace_an_unsupported_sidecar() {
    let fixture = Fixture::new();
    let room = fixture.room();
    set_persisted_session_mode(&fixture, &room, UNSUPPORTED_MODE);
    let sidecar = session_state_path(&fixture.history_dir, &room.id);
    let before = fs::read(&sidecar).unwrap();

    // Its original writer and a fresh binding both reparse the authority before writing.
    room.state.commit_session_state();
    let rebound = AppState::new(&fixture.workspace);
    rebound.with_history_path(&room.history);
    rebound.commit_session_state();

    assert_eq!(fs::read(&sidecar).unwrap(), before);
    assert_group_present(&room.directory);
}

#[test]
fn group_chat_preflight_unsupported_session_lifecycle_limits() {
    let fixture = Fixture::new();
    let newest = fixture.chat("newest healthy session");
    let leased = fixture.room();
    let expired = fixture.room();
    set_persisted_session_mode(&fixture, &leased, UNSUPPORTED_MODE);
    set_persisted_session_mode(&fixture, &expired, UNSUPPORTED_MODE);
    set_history_age(&newest.history, 3_000);
    set_history_age(&leased.history, 2_000);
    set_history_age(&expired.history, 1_000);

    // Linux thread/delete needs the sidecar's workspace, so it fails closed here.
    #[cfg(target_os = "linux")]
    {
        let before = tree(&fixture.history_dir);
        assert_mode_rejected(
            "marked delete",
            kcoder_state::mark_session_history_deleted(&leased.history, &fixture.workspace),
        );
        assert_eq!(tree(&fixture.history_dir), before);
    }

    // Retention never parses the sidecar: age and the lease are the only inputs.
    let lease = hold_session_lease(&leased.history);
    let report = prune_session_history(&fixture.history_dir, 1).unwrap();
    assert_eq!(report.deleted_sessions, 1);
    assert!(!expired.directory.exists());
    assert_group_present(&leased.directory);

    // Unconditional deletion is likewise mode-blind and relies on its caller's lease.
    delete_session_history_files(&leased.history).unwrap();
    assert!(!leased.directory.exists());
    drop(lease);
    assert_eq!(fixture.candidate_ids(), BTreeSet::from([newest.id]));
}

#[test]
fn group_chat_preflight_healthy_sessions_stay_inspectable_beside_unsupported_ones() {
    let fixture = Fixture::new();
    let healthy_room = fixture.room();
    let healthy_chat = fixture.chat("healthy conversation");
    let unsupported_room = fixture.room();
    let unsupported_chat = fixture.chat("unsupported conversation");
    set_persisted_session_mode(&fixture, &unsupported_room, UNSUPPORTED_MODE);
    set_persisted_session_mode(&fixture, &unsupported_chat, UNSUPPORTED_MODE);

    // Unsupported sessions sort first, so healthy ones are reached only after them.
    set_history_age(&healthy_room.history, 1_000);
    set_history_age(&healthy_chat.history, 2_000);
    set_history_age(&unsupported_room.history, 3_000);
    set_history_age(&unsupported_chat.history, 4_000);
    let unsupported_room_before = tree(&unsupported_room.directory);
    let unsupported_chat_before = tree(&unsupported_chat.directory);
    let all_ids = BTreeSet::from([
        healthy_room.id.clone(),
        healthy_chat.id.clone(),
        unsupported_room.id.clone(),
        unsupported_chat.id.clone(),
    ]);

    // Candidate discovery validates source control only and never parses sidecars.
    assert_eq!(fixture.candidate_ids(), all_ids);
    let report = recent_session_candidates_report(&fixture.history_dir).unwrap();
    assert_eq!(report.issue_count, 0);
    assert_eq!(report.candidates[0].0, unsupported_chat.id);

    let mut scanner = SessionCandidateScanner::open(&fixture.history_dir).unwrap();
    let mut scanned = BTreeSet::new();
    loop {
        let batch = scanner.next_batch(1).unwrap();
        assert_eq!(batch.scan.issue_count, 0);
        scanned.extend(batch.scan.candidates.into_iter().map(|(id, _, _)| id));
        if batch.complete {
            break;
        }
    }
    assert_eq!(scanned, all_ids);

    // `recent_sessions` counts body messages only: it is not a session-mode filter.
    let counted: BTreeSet<_> = recent_sessions(&fixture.history_dir, 10)
        .unwrap()
        .into_iter()
        .map(|(id, _, _)| id)
        .collect();
    assert_eq!(
        counted,
        BTreeSet::from([healthy_chat.id.clone(), unsupported_chat.id.clone()])
    );

    // Each session fails on its own, leaving later healthy sessions inspectable.
    let mut inspected = BTreeSet::new();
    let mut failed = BTreeSet::new();
    for (id, path, _) in report.candidates {
        match prepare_session_metadata_bounded(&path, SIDECAR_BUDGET) {
            Ok(metadata) => {
                assert_eq!(metadata.session_mode(), SessionMode::Default);
                inspected.insert(id);
            }
            Err(error) => {
                assert!(format!("{error:#}").contains(UNSUPPORTED_MODE));
                failed.insert(id);
            }
        }
    }
    assert_eq!(
        inspected,
        BTreeSet::from([healthy_room.id.clone(), healthy_chat.id.clone()])
    );
    assert_eq!(
        failed,
        BTreeSet::from([unsupported_room.id.clone(), unsupported_chat.id.clone()])
    );

    let restored_room = AppState::new(&fixture.workspace);
    assert_eq!(
        restored_room
            .resume_from_history(&healthy_room.history)
            .unwrap(),
        0
    );
    assert_eq!(restored_room.session_id(), healthy_room.id);
    assert_group_present(&healthy_room.directory);

    let restored_chat = AppState::new(&fixture.workspace);
    assert_eq!(
        restored_chat
            .resume_from_history(&healthy_chat.history)
            .unwrap(),
        1
    );
    assert_eq!(restored_chat.session_id(), healthy_chat.id);

    assert_eq!(tree(&unsupported_room.directory), unsupported_room_before);
    assert_eq!(tree(&unsupported_chat.directory), unsupported_chat_before);
}
