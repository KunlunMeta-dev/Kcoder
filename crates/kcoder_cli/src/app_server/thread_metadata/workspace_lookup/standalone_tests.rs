use super::*;
use serde_json::{Value, json};

struct Fixture {
    _root: tempfile::TempDir,
    profile: PathBuf,
    home: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let profile = root.path().join("profile");
        let home = root.path().join("home");
        PrivateDirectory::open_or_create(&profile).unwrap();
        PrivateDirectory::open_or_create(&home).unwrap();
        Self {
            _root: root,
            profile,
            home,
        }
    }

    fn create(
        &self,
        slug: &str,
        suffix: &str,
        thread: &str,
        change: impl FnOnce(&mut Value, &mut Value, &mut Value),
    ) -> PathBuf {
        let workspace = self
            .home
            .join("Documents/KCoder/2026-12-12")
            .join(format!("{slug}-{suffix}"));
        PrivateDirectory::open_or_create(&workspace).unwrap();
        let workspace = dunce::canonicalize(workspace).unwrap();
        let path = workspace.to_str().unwrap();
        let project_path =
            kcoder_config::Settings::project_data_dir_at(&self.profile, &workspace).unwrap();
        let project = PrivateDirectory::open_or_create(&project_path).unwrap();
        project
            .atomic_replace(
                OsStr::new(&format!("{thread}.jsonl")),
                b"not-json; do not parse transcript\n",
            )
            .unwrap();
        let mut sidecar = json!({"schema_version":1,"base_cwd":path,"cwd":path,"updated_at_ms":10});
        let request = format!("aabbccdd-aaaa-4444-8888-0123{suffix}");
        let mut receipt = json!({
            "version":1,"workspace":path,"request_id":request,"params_hash":"a".repeat(64),
            "thread_id":thread,"thread":{"id":thread,"cwd":path,"studioWorkMode":"kcoder"}
        });
        let mut metadata = json!({
            "version":1,"revision":1,"thread_id":thread,"workspace":path,
            "updated_at":"7","fields":{"permissionModeAtCreation":"ask","title":format!("Title of {thread}")}
        });
        change(&mut sidecar, &mut receipt, &mut metadata);
        project
            .create_private_child(OsStr::new(thread))
            .unwrap()
            .atomic_replace(
                OsStr::new("state.json"),
                &serde_json::to_vec(&sidecar).unwrap(),
            )
            .unwrap();
        let client = project
            .create_private_child(OsStr::new("client-sessions"))
            .unwrap();
        client
            .create_private_child(OsStr::new(thread))
            .unwrap()
            .atomic_replace(
                OsStr::new(super::super::super::THREAD_METADATA_FILE),
                &serde_json::to_vec(&metadata).unwrap(),
            )
            .unwrap();
        let bucket = client
            .create_private_child(OsStr::new("thread-creations"))
            .unwrap()
            .create_private_child(OsStr::new(&hash(path)))
            .unwrap();
        let receipt_id = receipt["request_id"].as_str().unwrap();
        bucket
            .atomic_replace(
                OsStr::new(&format!("{}.json", hash(receipt_id))),
                &serde_json::to_vec(&receipt).unwrap(),
            )
            .unwrap();
        project_path
    }

    fn reader(&self) -> ProfileWorkspaceLookup {
        ProfileWorkspaceLookup::capture(&self.profile).unwrap()
    }
}

fn request(cursor: Option<String>, limit: u32) -> StandaloneThreadListParams {
    StandaloneThreadListParams {
        search_query: None,
        cursor,
        limit: Some(limit),
    }
}

#[test]
fn standalone_search_filters_by_visible_text_without_returning_history_or_mixing_cursors() {
    let f = Fixture::new();
    let cancel = CancellationToken::new();
    for (id, suffix, text) in [
        ("alpha", "abc12345", "周六到店人数合计"),
        ("omega", "xyz12345", "other"),
    ] {
        let path = f.create(id, suffix, id, |_, _, _| {});
        let entry = json!({"session_id":id,"timestamp_ms":1,"role":"user","content":[{"type":"text","text":text}]});
        let answer = json!({"session_id":id,"timestamp_ms":2,"role":"assistant","content":[{"type":"text","text":"Public answer"}]});
        let hidden = json!({"session_id":id,"timestamp_ms":3,"role":"user","origin":"runtime","content":[{"type":"text","text":"private runtime nudge"}]});
        std::fs::write(
            path.join(format!("{id}.jsonl")),
            format!("{entry}\n{answer}\n{hidden}\n"),
        )
        .unwrap();
    }
    let mut reader = f.reader();
    for (needle, expected) in [
        ("到店人数", 1),
        ("PUBLIC ANSWER", 2),
        ("private runtime nudge", 0),
        ("absent", 0),
    ] {
        let mut params = request(None, 64);
        params.search_query = Some(needle.into());
        let result = reader.standalone(params, &cancel).unwrap();
        assert_eq!(result.issue_count, 0);
        assert_eq!(result.items.len(), expected);
        assert!(!serde_json::to_string(&result).unwrap().contains("到店人数"));
    }
    let mut query = request(None, 1);
    query.search_query = Some("到店".into());
    let first = reader.standalone(query, &cancel).unwrap();
    assert!(first.next_cursor.is_some());
    assert!(
        reader
            .standalone(request(first.next_cursor, 1), &cancel)
            .is_err()
    );
}

#[test]
fn paged_standalone_keeps_active_appends_and_rechecks_changed_rows() {
    use std::io::Write;
    for change in [
        "append", "state", "client", "all", "replace", "hidden", "parent",
    ] {
        let f = Fixture::new();
        let first = f.create("aa", "abc12345", "alpha", |_, _, _| {});
        f.create("zz", "xyz12345", "omega", |_, _, _| {});
        let mut reader = f.reader();
        let cancel = CancellationToken::new();
        let mut page = reader.standalone(request(None, 1), &cancel).unwrap();
        let history = first.join("alpha.jsonl");
        let mut rows = Vec::new();
        for publication in 0..2 {
            if matches!(change, "append" | "all") {
                std::fs::OpenOptions::new()
                    .append(true)
                    .open(&history)
                    .unwrap()
                    .write_all(b"owned active append\n")
                    .unwrap();
            }
            if change == "replace" {
                PrivateDirectory::open_existing(&first)
                    .unwrap()
                    .atomic_replace(OsStr::new("alpha.jsonl"), &std::fs::read(&history).unwrap())
                    .unwrap();
            }
            let update = |path: PathBuf, callback: &dyn Fn(&mut Value)| {
                let mut value: Value =
                    serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
                callback(&mut value);
                PrivateDirectory::open_existing(path.parent().unwrap())
                    .unwrap()
                    .atomic_replace(
                        path.file_name().unwrap(),
                        &serde_json::to_vec(&value).unwrap(),
                    )
                    .unwrap();
            };
            if matches!(change, "state" | "all" | "hidden") {
                update(first.join("alpha/state.json"), &|state| {
                    state["updated_at_ms"] = json!(20 + publication);
                    if change == "hidden" {
                        state["native_subagent_outbox"] = json!({"opaque":true});
                    }
                });
            }
            if matches!(change, "client" | "all" | "parent") {
                update(
                    first.join("client-sessions/alpha/thread-metadata.json"),
                    &|client| {
                        client["revision"] = json!(2 + publication);
                        if change == "parent" {
                            client["fields"]["parent"] = json!("subordinate");
                        }
                    },
                );
            }
            let next = reader.standalone(request(page.next_cursor, 1), &cancel);
            if matches!(change, "replace" | "hidden" | "parent") {
                assert!(next.is_err(), "{change}");
                break;
            }
            page = next.unwrap_or_else(|error| panic!("{change}: {error:?}"));
            assert_eq!(page.issue_count, 0);
            rows.extend(page.items.iter().map(|row| row.thread_id.clone()));
            if publication == 1 {
                rows.sort();
                assert_eq!(rows, ["alpha", "omega"]);
                assert!(page.next_cursor.is_none());
            }
        }
    }
}

#[test]
fn paged_standalone_rejects_nested_changes_before_publication_and_at_the_last_page() {
    for at_publication in [false, true] {
        for change in ["add", "delete", "replace", "damage"] {
            let f = Fixture::new();
            let first = f.create("aa", "abc12345", "alpha", |_, _, _| {});
            f.create("zz", "xyz12345", "omega", |_, _, _| {});
            let mut reader = f.reader();
            let cancel = CancellationToken::new();
            let mut page = reader.standalone(request(None, 1), &cancel).unwrap();
            if at_publication {
                page = reader
                    .standalone(request(page.next_cursor, 1), &cancel)
                    .unwrap();
                assert_eq!(page.items.len(), 1);
            }
            let receipts = first.join("client-sessions/thread-creations");
            let bucket = std::fs::read_dir(&receipts)
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .path();
            let file = std::fs::read_dir(&bucket)
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .path();
            let parent = PrivateDirectory::open_existing(&bucket).unwrap();
            match change {
                "add" => parent
                    .atomic_replace(OsStr::new(&format!("{}.json", "a".repeat(64))), b"{")
                    .unwrap(),
                "delete" => std::fs::remove_file(file).unwrap(),
                "replace" => parent
                    .atomic_replace(file.file_name().unwrap(), &std::fs::read(&file).unwrap())
                    .unwrap(),
                _ => std::fs::write(first.join("alpha/state.json"), b"{").unwrap(),
            }
            assert!(
                reader
                    .standalone(request(page.next_cursor, 1), &cancel)
                    .is_err(),
                "publication={at_publication}, change={change}"
            );
        }
    }
}

#[test]
fn persisted_studio_receipts_return_only_public_matching_standalone_threads() {
    let fixture = Fixture::new();
    let eligible = fixture.create("archived", "abc12345", "archived-id", |_, _, metadata| {
        metadata["fields"]["archivedAt"] = json!("1760000000000");
    });
    fixture.create("manual", "aaa12345", "manual-id", |_, receipt, _| {
        receipt["request_id"] = json!("manual-request-not-the-studio-suffix");
    });
    fixture.create(
        "uncommitted",
        "bbb12345",
        "uncommitted-id",
        |_, receipt, _| {
            receipt["thread"] = Value::Null;
        },
    );
    fixture.create("child", "ccc12345", "child-id", |_, _, metadata| {
        metadata["fields"]["parent"] = json!("parent-binding");
    });
    fixture.create("channel", "ddd12345", "channel-id", |_, receipt, _| {
        receipt["thread"]["channelTaskSource"] = json!({"private":true});
    });
    fixture.create(
        "native-child",
        "eee12345",
        "native-child-id",
        |sidecar, _, _| {
            sidecar["native_subagent_outbox"] = json!({"opaque":true});
        },
    );
    fixture.create("non-studio", "fff12345", "native-id", |_, receipt, _| {
        receipt["thread"]
            .as_object_mut()
            .unwrap()
            .remove("studioWorkMode");
    });

    let path = eligible.join("archived-id.jsonl");
    let before = std::fs::metadata(&path).unwrap().modified().unwrap();
    let response = fixture
        .reader()
        .standalone(request(None, 64), &CancellationToken::new())
        .unwrap();
    assert_eq!(
        response.completeness,
        ThreadWorkspaceLookupCompleteness::Complete
    );
    assert_eq!(response.issue_count, 0);
    assert_eq!(response.items.len(), 1);
    let item = &response.items[0];
    assert_eq!(item.thread_id, "archived-id");
    assert_eq!(item.title.as_deref(), Some("Title of archived-id"));
    assert_eq!(item.archived_at.as_deref(), Some("1760000000000"));
    assert!(item.updated_at_ms > 7);
    assert_eq!(
        std::fs::metadata(&path).unwrap().modified().unwrap(),
        before
    );
    assert!(
        !eligible
            .join("client-sessions")
            .join("client-workspaces.json")
            .exists()
    );
}

#[test]
fn conflicting_and_malformed_rows_do_not_become_visible_across_scan_pages() {
    let fixture = Fixture::new();
    fixture.create("one", "abc12345", "collision-id", |_, _, _| {});
    fixture.create("two", "abd12345", "collision-id", |_, _, _| {});
    fixture.create("bad", "abe12345", "bad-id", |_, _, metadata| {
        metadata["workspace"] = json!("/foreign");
    });
    fixture.create("valid", "abf12345", "valid-id", |_, _, _| {});
    let mut reader = fixture.reader();
    let cancel = CancellationToken::new();
    let mut cursor = None;
    let mut rows = Vec::new();
    for page in 0..10 {
        let result = reader
            .standalone(request(cursor.take(), 1), &cancel)
            .unwrap();
        assert!(result.scanned_projects <= 1);
        assert!(result.items.len() <= 1);
        rows.extend(result.items);
        cursor = result.next_cursor;
        if cursor.is_none() {
            assert_eq!(result.issue_count, 2);
            assert_eq!(
                result.completeness,
                ThreadWorkspaceLookupCompleteness::Partial
            );
            assert!(page >= 3);
            break;
        }
    }
    assert_eq!(
        rows.iter()
            .map(|row| row.thread_id.as_str())
            .collect::<Vec<_>>(),
        ["valid-id"]
    );
}

#[test]
fn cursors_are_connection_owned_one_shot_and_fail_after_cancellation_or_directory_change() {
    let fixture = Fixture::new();
    fixture.create("one", "abc12345", "one-id", |_, _, _| {});
    fixture.create("two", "abd12345", "two-id", |_, _, _| {});
    let cancel = CancellationToken::new();
    let mut reader = fixture.reader();
    let initial = reader
        .standalone(request(None, 1), &cancel)
        .unwrap()
        .next_cursor
        .unwrap();
    assert!(
        fixture
            .reader()
            .standalone(request(Some(initial.clone()), 1), &cancel)
            .is_err()
    );
    let second = reader
        .standalone(request(Some(initial.clone()), 1), &cancel)
        .unwrap()
        .next_cursor
        .unwrap();
    assert!(
        reader
            .standalone(request(Some(initial), 1), &cancel)
            .is_err()
    );
    let stopped = CancellationToken::new();
    stopped.cancel();
    assert!(
        reader
            .standalone(request(Some(second.clone()), 1), &stopped)
            .is_err()
    );
    fixture.create("new", "abe12345", "new-id", |_, _, _| {});
    assert!(
        reader
            .standalone(request(Some(second), 1), &cancel)
            .is_err()
    );
}

#[test]
fn recognizable_generated_name_uses_the_renderer_contract() {
    let root = tempfile::tempdir().unwrap();
    let accepted = root
        .path()
        .join("Documents/KCoder/2024-02-29/owned-chat-abc12345");
    assert_eq!(standalone_suffix(&accepted), Some("abc12345"));
    for name in [
        "Documents/KCoder/2023-02-29/not-a-date-abc12345",
        "Documents/KCoder/2024-13-12/not-a-date-abc12345",
        "Documents/KCoder/2024-12-12/new-chat",
        "Documents/KCoder/2024-12-12/prefix-aaa",
        "Documents/KCoder/2024-12-12/extra/owned-chat-abc12345",
        "other/KCoder/2024-12-12/owned-chat-abc12345",
    ] {
        assert_eq!(standalone_suffix(&root.path().join(name)), None, "{name}");
    }
}

#[test]
fn busy_non_standalone_projects_do_not_consume_the_standalone_receipt_budget() {
    let fixture = Fixture::new();
    fixture.create("normal", "abc12345", "eligible-id", |_, _, _| {});
    for leaf in ["ordinary-project".to_owned(), "p".repeat(190)] {
        let cwd = fixture.home.join(leaf);
        PrivateDirectory::open_or_create(&cwd).unwrap();
        let cwd = dunce::canonicalize(cwd).unwrap();
        let workspace = cwd.to_str().unwrap();
        let project = kcoder_config::Settings::project_data_dir_at(&fixture.profile, &cwd).unwrap();
        let bucket = PrivateDirectory::open_or_create(
            &project
                .join("client-sessions/thread-creations")
                .join(hash(workspace)),
        )
        .unwrap();
        for index in 0..75 {
            let request_id = format!("regular-request-{index}");
            let val = json!({"version":1, "workspace":workspace, "request_id":request_id,
                "params_hash":"a".repeat(64), "thread_id":format!("thread-{index}"), "thread":null});
            bucket
                .atomic_replace(
                    OsStr::new(&format!("{}.json", hash(&request_id))),
                    &serde_json::to_vec(&val).unwrap(),
                )
                .unwrap();
        }
    }
    let response = fixture
        .reader()
        .standalone(request(None, 64), &CancellationToken::new())
        .unwrap();
    assert_eq!(
        response.completeness,
        ThreadWorkspaceLookupCompleteness::Complete
    );
    assert_eq!(response.issue_count, 0);
    assert_eq!(response.items.len(), 1);
    assert_eq!(response.items[0].thread_id, "eligible-id");
}

#[test]
fn legacy_initial_input_fields_are_read_only_and_do_not_relax_receipt_validation() {
    let fixture = Fixture::new();
    for (slug, suffix, extra) in [("legacy", "abc12345", false), ("invalid", "aaa12345", true)] {
        fixture.create(slug, suffix, slug, |_, receipt, _| {
            receipt["initial_scope"] = json!({
                "accountId": "old-account", "targetId": "old-target", "workspaceId": "old-workspace"
            });
            receipt["initial_input_id"] = json!("old-input");
            if extra {
                receipt["unexpected"] = json!(true);
            }
        });
    }
    let response = fixture
        .reader()
        .standalone(request(None, 64), &CancellationToken::new())
        .unwrap();
    assert_eq!(response.issue_count, 1);
    assert_eq!(response.items.len(), 1);
    assert_eq!(response.items[0].thread_id, "legacy");
}

fn checked_fixture() -> (Fixture, PathBuf, PathBuf) {
    let fixture = Fixture::new();
    let project = fixture.create("new-chat", "abc12345", "anchor", |_, receipt, _| {
        receipt["initial_creation_sha256"] = json!("b".repeat(64));
        receipt["thread"]["status"] = json!("idle");
        receipt["thread"]["createdAt"] = json!("1");
        receipt["thread"]["updatedAt"] = json!("1");
        receipt["thread"]["sessionMode"] = json!("default");
    });
    let path = dunce::canonicalize(
        fixture
            .home
            .join("Documents/KCoder/2026-12-12/new-chat-abc12345"),
    )
    .unwrap();
    (fixture, project, path)
}

fn check_anchor(fixture: &Fixture, requested: &str) -> Vec<StandaloneThreadCheckEntry> {
    fixture
        .reader()
        .check_standalone(
            StandaloneThreadCheckParams {
                thread_id: requested.into(),
                anchors: vec!["anchor".into()],
            },
            &CancellationToken::new(),
        )
        .unwrap()
        .checked
}

#[test]
fn standalone_check_proves_one_other_id_and_uses_no_persisted_allow_cache() {
    let (fixture, project, path) = checked_fixture();
    assert_eq!(
        verified_standalone_thread(&fixture.profile, &path).unwrap(),
        "anchor"
    );
    let reader = fixture.reader();
    let query = StandaloneThreadCheckParams {
        thread_id: "target".into(),
        anchors: vec!["anchor".into(), "missing".into()],
    };
    let before = reader
        .check_standalone(query.clone(), &CancellationToken::new())
        .unwrap();
    assert_eq!(
        before.checked,
        vec![StandaloneThreadCheckEntry {
            thread_id: "anchor".into(),
            workspace_path: path.to_str().unwrap().into()
        }]
    );
    assert!(check_anchor(&fixture, "anchor").is_empty());
    std::fs::write(project.join("target.jsonl"), b"late entry").unwrap();
    assert!(
        reader
            .check_standalone(query.clone(), &CancellationToken::new())
            .unwrap()
            .checked
            .is_empty()
    );
    assert!(verified_standalone_thread(&fixture.profile, &path).is_err());
    let cancel = CancellationToken::new();
    cancel.cancel();
    assert!(reader.check_standalone(query, &cancel).is_err());
    assert!(!path.join(".kcoder").exists());
    assert!(!fixture.profile.join("settings.json").exists());
}

#[test]
fn standalone_check_rejects_extra_receipts_compat_roots_and_untrusted_sidecars() {
    for kind in [
        "receipt",
        "compat",
        "channel",
        "group",
        "parent",
        "settings",
        "history_disabled",
        "hardlink",
        "broken",
        "missing",
    ] {
        let (fixture, project, path) = checked_fixture();
        let metadata = project.join("client-sessions/anchor/thread-metadata.json");
        let state = project.join("anchor/state.json");
        match kind {
            "receipt" => {
                let creations = project
                    .join("client-sessions/thread-creations")
                    .join(hash(path.to_str().unwrap()));
                std::fs::write(creations.join(format!("{}.json", "c".repeat(64))), b"{}").unwrap();
            }
            "compat" => {
                let other =
                    kcoder_config::Settings::project_data_dirs_for_read_at(&fixture.profile, &path)
                        .unwrap()
                        .into_iter()
                        .find(|dir| {
                            dir != &project && super::super::super::scan_root_can_exist(dir)
                        })
                        .unwrap();
                std::fs::create_dir(&other).unwrap();
                std::fs::write(other.join("target.jsonl"), b"duplicate").unwrap();
            }
            "channel" | "group" => {
                let mut v: Value = serde_json::from_slice(&std::fs::read(&state).unwrap()).unwrap();
                if kind == "group" {
                    v["session_mode"] = json!("group_chat")
                } else {
                    v["native_subagent_outbox"] = json!({"opaque":true})
                }
                std::fs::write(state, serde_json::to_vec(&v).unwrap()).unwrap();
            }
            "parent" => {
                let mut v: Value =
                    serde_json::from_slice(&std::fs::read(&metadata).unwrap()).unwrap();
                v["fields"]["parent"] = json!("owned-parent");
                std::fs::write(metadata, serde_json::to_vec(&v).unwrap()).unwrap();
            }
            "settings" | "history_disabled" => {
                let settings = kcoder_config::SettingsLoader::new(&path)
                    .with_config_dir(&fixture.profile)
                    .paths()
                    .unwrap();
                std::fs::create_dir_all(settings.local_settings.parent().unwrap()).unwrap();
                let v = if kind == "settings" {
                    json!({"history_directory":fixture.home.join("elsewhere")})
                } else {
                    json!({"history_enabled":false})
                };
                std::fs::write(settings.local_settings, serde_json::to_vec(&v).unwrap()).unwrap();
            }
            "hardlink" => std::fs::hard_link(&metadata, fixture.home.join("alias")).unwrap(),
            "broken" => std::fs::write(state, b"{").unwrap(),
            "missing" => std::fs::remove_file(state).unwrap(),
            _ => unreachable!(),
        }
        assert!(
            verified_standalone_thread(&fixture.profile, &path).is_err(),
            "{kind}"
        );
        assert!(check_anchor(&fixture, "target").is_empty(), "{kind}");
    }
}

#[test]
fn oversized_or_unreadable_inventory_never_publishes_partial_exclusions() {
    let (fixture, _, _) = checked_fixture();
    assert_eq!(check_anchor(&fixture, "target").len(), 1);
    let candidate = fixture
        .profile
        .join("projects")
        .join("unrelated-Documents-KCoder-data");
    std::fs::write(&candidate, b"not a directory").unwrap();
    assert!(check_anchor(&fixture, "target").is_empty());
    std::fs::remove_file(&candidate).unwrap();
    std::fs::create_dir(&candidate).unwrap();
    for n in 0..513 {
        std::fs::write(candidate.join(format!("row-{n}")), b"").unwrap();
    }
    assert!(check_anchor(&fixture, "target").is_empty());
}
