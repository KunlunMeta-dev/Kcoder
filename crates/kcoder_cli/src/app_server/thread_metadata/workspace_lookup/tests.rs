use super::*;
use serde_json::json;

#[cfg(target_os = "linux")]
#[path = "managed_relocation_tests.rs"]
mod managed_relocation_tests;

struct Fixture {
    _root: tempfile::TempDir,
    profile: PathBuf,
    workspace: PathBuf,
    project: PathBuf,
    state: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let profile = root.path().join("profile");
        let owner = PrivateDirectory::open_or_create(&profile).unwrap();
        owner.create_private_child(OsStr::new("projects")).unwrap();
        let workspace = root.path().join("aa-workspace");
        PrivateDirectory::open_or_create(&workspace).unwrap();
        let key = kcoder_config::Settings::project_data_dir(&workspace)
            .unwrap()
            .file_name()
            .unwrap()
            .to_owned();
        let projects = owner.open_child(OsStr::new("projects"), false).unwrap();
        let project = projects.create_private_child(&key).unwrap();
        project
            .atomic_replace(
                OsStr::new("original.jsonl"),
                b"owned transcript; lookup must not parse or hash this body\n",
            )
            .unwrap();
        let session = project
            .create_private_child(OsStr::new("original"))
            .unwrap();
        session
            .atomic_replace(
                OsStr::new("state.json"),
                &serde_json::to_vec(&json!({
                    "schema_version":1,"base_cwd":workspace,"cwd":workspace,
                }))
                .unwrap(),
            )
            .unwrap();
        let path = profile.join("projects").join(key);
        let state = path.join("original/state.json");
        Self {
            _root: root,
            profile,
            workspace,
            project: path,
            state,
        }
    }
    fn lookup(&self) -> ProfileWorkspaceLookup {
        ProfileWorkspaceLookup::capture(&self.profile).unwrap()
    }
    fn params(cursor: Option<String>, limit: u32) -> ThreadWorkspaceLookupParams {
        ThreadWorkspaceLookupParams {
            thread_id: "original".into(),
            cursor,
            limit: Some(limit),
        }
    }
    fn add_bad_project(&self) {
        let workspace = self._root.path().join("zz-workspace");
        PrivateDirectory::open_or_create(&workspace).unwrap();
        let key = kcoder_config::Settings::project_data_dir(&workspace)
            .unwrap()
            .file_name()
            .unwrap()
            .to_owned();
        let profile = PrivateDirectory::open_existing(&self.profile).unwrap();
        let project = profile
            .open_child(OsStr::new("projects"), false)
            .unwrap()
            .create_private_child(&key)
            .unwrap();
        project
            .atomic_replace(OsStr::new("original.jsonl"), b"owned\n")
            .unwrap();
        project
            .create_private_child(OsStr::new("original"))
            .unwrap()
            .atomic_replace(OsStr::new("state.json"), b"{corrupt")
            .unwrap();
    }
}

#[test]
fn old_unregistered_workspace_is_found_from_original_private_metadata_without_a_broker_or_registry_write()
 {
    let f = Fixture::new();
    let before = std::fs::read(&f.state).unwrap();
    let modified = std::fs::metadata(&f.state).unwrap().modified().unwrap();
    let result = f
        .lookup()
        .lookup(Fixture::params(None, 64), &CancellationToken::new())
        .unwrap();
    assert_eq!(
        result.completeness,
        ThreadWorkspaceLookupCompleteness::Complete
    );
    assert_eq!(
        result.candidates,
        [ThreadWorkspaceHintV1 {
            workspace_path: f.workspace.to_str().unwrap().into()
        }]
    );
    assert_eq!(std::fs::read(&f.state).unwrap(), before);
    assert_eq!(
        std::fs::metadata(&f.state).unwrap().modified().unwrap(),
        modified
    );
    assert!(!f.project.join("client-workspaces.json").exists());
    assert!(!f.project.join("client-workspaces.lock").exists());
}

#[test]
fn lookup_rechecks_only_the_previous_prefix_on_the_last_page() {
    let f = Fixture::new();
    let root = PrivateDirectory::open_existing(&f.profile.join("projects")).unwrap();
    for name in ["zzzz-first", "zzzz-last"] {
        root.create_private_child(OsStr::new(name)).unwrap();
    }
    let cancel = CancellationToken::new();
    let mut reader = f.lookup();
    let single = reader.lookup(Fixture::params(None, 64), &cancel).unwrap();
    assert_eq!(single.scanned_projects, 3);
    assert_eq!(single.candidates.len(), 1);
    assert_eq!(reader.hint_reads.replace(0), 3);

    let first = reader.lookup(Fixture::params(None, 1), &cancel).unwrap();
    assert_eq!(reader.hint_reads.replace(0), 1);
    let cursor = first.next_cursor.unwrap();
    let second = reader
        .lookup(Fixture::params(Some(cursor.clone()), 1), &cancel)
        .unwrap();
    assert_eq!(reader.hint_reads.replace(0), 1);
    let last = reader
        .lookup(Fixture::params(second.next_cursor, 1), &cancel)
        .unwrap();
    assert!(last.next_cursor.is_none());
    assert_eq!(last.scanned_projects, 1);
    assert_eq!(reader.hint_reads.replace(0), 3);

    // Replaying a wider page cannot overwrite a prior negative observation.
    let changed = root.open_child(OsStr::new("zzzz-first"), false).unwrap();
    changed
        .atomic_replace(OsStr::new("original.jsonl"), b"new")
        .unwrap();
    let err = reader
        .lookup(Fixture::params(Some(cursor), 64), &cancel)
        .unwrap_err();
    assert_eq!(err.to_string(), "THREAD_WORKSPACE_LOOKUP_CURSOR_STALE");
}

#[test]
fn client_metadata_reads_are_charged_to_the_page_budget() {
    let directory = tempfile::tempdir().unwrap();
    let parent = PrivateDirectory::open_or_create(&directory.path().join("client")).unwrap();
    let name = OsStr::new(super::super::THREAD_METADATA_FILE);
    parent.atomic_replace(name, b"{}").unwrap();
    let mut bytes = 2;
    assert_eq!(
        read_metadata_file(&parent, name, &mut bytes).unwrap().0,
        b"{}"
    );
    assert_eq!(bytes, 0);
    assert!(read_metadata_file(&parent, name, &mut bytes).is_err());
}

#[test]
fn paged_lookup_rejects_new_matches_in_previously_empty_projects() {
    for damaged in [false, true] {
        let f = Fixture::new();
        let prior = f._root.path().join("00-prior");
        PrivateDirectory::open_or_create(&prior).unwrap();
        let key = kcoder_config::Settings::project_data_dir_at(&f.profile, &prior).unwrap();
        let project = PrivateDirectory::open_or_create(&key).unwrap();
        let mut reader = f.lookup();
        let cancel = CancellationToken::new();
        let page = reader.lookup(Fixture::params(None, 1), &cancel).unwrap();
        assert!(page.candidates.is_empty());
        let cursor = page.next_cursor.unwrap();
        project
            .atomic_replace(OsStr::new("original.jsonl"), b"unparsed\n")
            .unwrap();
        let session = project
            .create_private_child(OsStr::new("original"))
            .unwrap();
        let valid = serde_json::to_vec(&json!({"schema_version":1,"base_cwd":prior})).unwrap();
        session
            .atomic_replace(
                OsStr::new("state.json"),
                if damaged { b"{" } else { &valid },
            )
            .unwrap();
        assert!(
            reader
                .lookup(Fixture::params(Some(cursor.clone()), 1), &cancel)
                .is_err()
        );
        let fresh = reader.lookup(Fixture::params(None, 64), &cancel).unwrap();
        assert_eq!(fresh.issue_count, u64::from(damaged));
        assert_eq!(fresh.candidates.len(), if damaged { 1 } else { 2 });
        std::fs::remove_file(key.join("original.jsonl")).unwrap();
        assert!(
            reader
                .lookup(Fixture::params(Some(cursor), 1), &cancel)
                .is_err()
        );
    }
}

#[test]
fn paged_lookup_rejects_loss_damage_and_same_name_replacement_of_an_earlier_match() {
    for change in ["delete", "history", "sidecar", "corrupt"] {
        let f = Fixture::new();
        let root = PrivateDirectory::open_existing(&f.profile.join("projects")).unwrap();
        root.create_private_child(OsStr::new("zzzz-trailing"))
            .unwrap();
        let mut reader = f.lookup();
        let cancel = CancellationToken::new();
        let page = reader.lookup(Fixture::params(None, 1), &cancel).unwrap();
        assert_eq!(page.candidates.len(), 1);
        let history = f.project.join("original.jsonl");
        let session = PrivateDirectory::open_existing(f.state.parent().unwrap()).unwrap();
        match change {
            "delete" => std::fs::remove_file(&history).unwrap(),
            "history" => PrivateDirectory::open_existing(&f.project)
                .unwrap()
                .atomic_replace(
                    OsStr::new("original.jsonl"),
                    &std::fs::read(history).unwrap(),
                )
                .unwrap(),
            "sidecar" => session
                .atomic_replace(OsStr::new("state.json"), &std::fs::read(&f.state).unwrap())
                .unwrap(),
            _ => std::fs::write(&f.state, b"{").unwrap(),
        }
        assert!(
            reader
                .lookup(Fixture::params(page.next_cursor, 1), &cancel)
                .is_err(),
            "{change}"
        );
    }
}

#[test]
fn corrupt_unknown_schema_and_foreign_project_cwd_are_partial_never_absent_or_a_grant() {
    for bytes in [
        b"{corrupt".to_vec(),
        br#"{"schema_version":4294967295}"#.to_vec(),
        serde_json::to_vec(&json!({"schema_version":1,"base_cwd":"/different/owner"})).unwrap(),
    ] {
        let f = Fixture::new();
        let session = PrivateDirectory::open_existing(f.state.parent().unwrap()).unwrap();
        session
            .atomic_replace(OsStr::new("state.json"), &bytes)
            .unwrap();
        let result = f
            .lookup()
            .lookup(Fixture::params(None, 64), &CancellationToken::new())
            .unwrap();
        assert_eq!(
            result.completeness,
            ThreadWorkspaceLookupCompleteness::Partial
        );
        assert_eq!(result.issue_count, 1);
        assert!(result.candidates.is_empty());
    }
}

#[test]
fn opaque_pages_bind_original_query_and_replaying_a_page_does_not_duplicate_issues_or_tokens() {
    let f = Fixture::new();
    f.add_bad_project();
    let mut reader = f.lookup();
    let first = reader
        .lookup(Fixture::params(None, 1), &CancellationToken::new())
        .unwrap();
    let cursor = first.next_cursor.unwrap();
    let other = ThreadWorkspaceLookupParams {
        thread_id: "different".into(),
        cursor: Some(cursor.clone()),
        limit: Some(1),
    };
    assert!(reader.lookup(other, &CancellationToken::new()).is_err());
    let second = reader
        .lookup(
            Fixture::params(Some(cursor.clone()), 1),
            &CancellationToken::new(),
        )
        .unwrap();
    let repeated = reader
        .lookup(Fixture::params(Some(cursor), 1), &CancellationToken::new())
        .unwrap();
    assert_eq!(second, repeated);
    assert_eq!(second.issue_count, 1);
    assert_eq!(
        second.completeness,
        ThreadWorkspaceLookupCompleteness::Partial
    );
}

#[cfg(unix)]
#[test]
fn linked_state_sidecars_never_supply_workspace_hints() {
    use std::os::unix::fs::symlink;
    for link_kind in ["symlink", "hardlink"] {
        let f = Fixture::new();
        match link_kind {
            "symlink" => {
                let original = f.state.with_extension("held");
                std::fs::rename(&f.state, &original).unwrap();
                symlink(original, &f.state).unwrap();
            }
            "hardlink" => std::fs::hard_link(&f.state, f.state.with_extension("alias")).unwrap(),
            _ => unreachable!(),
        }
        let result = f
            .lookup()
            .lookup(Fixture::params(None, 64), &CancellationToken::new())
            .unwrap();
        assert_eq!(
            result.completeness,
            ThreadWorkspaceLookupCompleteness::Partial,
            "{link_kind}"
        );
        assert!(result.candidates.is_empty(), "{link_kind}");
    }
}

#[cfg(unix)]
#[test]
fn profile_and_projects_replacement_retire_original_cursors_even_with_reused_directory_times() {
    let f = Fixture::new();
    f.add_bad_project();
    let mut reader = f.lookup();
    let first = reader
        .lookup(Fixture::params(None, 1), &CancellationToken::new())
        .unwrap();
    let projects = f.profile.join("projects");
    let stamp = std::fs::metadata(&projects).unwrap().modified().unwrap();
    std::fs::rename(&projects, f.profile.join("held-projects")).unwrap();
    let fresh = PrivateDirectory::open_existing(&f.profile)
        .unwrap()
        .create_private_child(OsStr::new("projects"))
        .unwrap();
    drop(fresh);
    std::fs::File::open(&projects)
        .unwrap()
        .set_times(std::fs::FileTimes::new().set_modified(stamp))
        .unwrap();
    assert!(
        reader
            .lookup(
                Fixture::params(first.next_cursor, 1),
                &CancellationToken::new()
            )
            .is_err()
    );
    let held = f._root.path().join("held-profile");
    std::fs::rename(&f.profile, &held).unwrap();
    PrivateDirectory::open_or_create(&f.profile).unwrap();
    assert!(
        reader
            .lookup(Fixture::params(None, 1), &CancellationToken::new())
            .is_err()
    );
}

#[test]
fn cancellation_and_unknown_or_expired_cursor_do_not_fall_back_to_another_profile_scan() {
    let f = Fixture::new();
    let mut reader = f.lookup();
    let cancel = CancellationToken::new();
    cancel.cancel();
    assert!(reader.lookup(Fixture::params(None, 64), &cancel).is_err());
    assert!(
        reader
            .lookup(
                Fixture::params(Some("unrecognized".into()), 64),
                &CancellationToken::new()
            )
            .is_err()
    );
    f.add_bad_project();
    let first = reader
        .lookup(Fixture::params(None, 1), &CancellationToken::new())
        .unwrap();
    for snapshot in reader.snapshots.values_mut() {
        snapshot.born = Instant::now() - LIFETIME;
    }
    assert!(
        reader
            .lookup(
                Fixture::params(first.next_cursor, 1),
                &CancellationToken::new()
            )
            .is_err()
    );
}

#[test]
fn bounded_metadata_and_empty_creation_binding_fail_closed_without_reading_history_bodies() {
    for mode in ["oversized", "foreign-empty"] {
        let f = Fixture::new();
        if mode == "oversized" {
            std::fs::OpenOptions::new()
                .write(true)
                .open(&f.state)
                .unwrap()
                .set_len(MAX_METADATA_BYTES + 1)
                .unwrap();
        } else {
            let project = PrivateDirectory::open_existing(&f.project).unwrap();
            project
                .atomic_replace(OsStr::new("original.jsonl"), b"")
                .unwrap();
            project
                .create_private_child(OsStr::new("client-sessions"))
                .unwrap()
                .create_private_child(OsStr::new("original"))
                .unwrap()
                .atomic_replace(
                    OsStr::new(super::super::THREAD_METADATA_FILE),
                    &serde_json::to_vec(&json!({
                        "version":1,"thread_id":"original","workspace":"/foreign/workspace",
                        "fields":{"permissionModeAtCreation":"default"},"updated_at":"1",
                    }))
                    .unwrap(),
                )
                .unwrap();
        }
        let result = f
            .lookup()
            .lookup(Fixture::params(None, 64), &CancellationToken::new())
            .unwrap();
        assert!(result.candidates.is_empty());
        assert_eq!(
            result.completeness,
            ThreadWorkspaceLookupCompleteness::Partial
        );
        assert_eq!(result.issue_count, 1);
    }
}

#[test]
fn controlled_native_subagent_and_channel_metadata_are_not_workspace_hints() {
    for field in ["native_subagent_outbox", "channel_task_source"] {
        let f = Fixture::new();
        // A malformed controlled field is also unavailable, never an ordinary task.
        let mut state = json!({"schema_version":1,"base_cwd":f.workspace,"cwd":f.workspace});
        state[field] = json!({"untrusted":"unknown"});
        PrivateDirectory::open_existing(f.state.parent().unwrap())
            .unwrap()
            .atomic_replace(
                OsStr::new("state.json"),
                &serde_json::to_vec(&state).unwrap(),
            )
            .unwrap();
        let result = f
            .lookup()
            .lookup(Fixture::params(None, 64), &CancellationToken::new())
            .unwrap();
        assert!(result.candidates.is_empty());
        assert_eq!(
            result.completeness,
            ThreadWorkspaceLookupCompleteness::Partial
        );
    }
}

#[test]
fn native_config_paths_keep_original_profile_when_readonly_overlay_lives_elsewhere() {
    let root = tempfile::tempdir().unwrap();
    let profile = root.path().join("original-profile");
    let overlay = root.path().join("external/readonly-overlay.json");
    let paths = kcoder_config::SettingsLoader::new(root.path())
        .with_config_dir(&profile)
        .with_overlay_files(vec![overlay.clone()])
        .paths()
        .unwrap();
    assert_eq!(original_profile_root(&paths).unwrap(), profile);
    assert_ne!(
        original_profile_root(&paths).unwrap(),
        overlay.parent().unwrap()
    );
    let mut replaced = paths;
    replaced.user_settings = overlay;
    assert!(original_profile_root(&replaced).is_err());
}

#[test]
fn unrelated_project_without_the_requested_history_is_not_an_index_issue() {
    let f = Fixture::new();
    let unrelated = f.profile.join("projects/unrelated-legacy-project");
    std::fs::create_dir(&unrelated).unwrap();
    let result = f
        .lookup()
        .lookup(Fixture::params(None, 64), &CancellationToken::new())
        .unwrap();
    assert_eq!(
        result.completeness,
        ThreadWorkspaceLookupCompleteness::Complete
    );
    assert_eq!(result.issue_count, 0);
    assert_eq!(result.candidates.len(), 1);
}
