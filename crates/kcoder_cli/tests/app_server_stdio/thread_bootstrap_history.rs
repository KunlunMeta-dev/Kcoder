mod thread_bootstrap_history {
    use super::*;
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};

    fn history_files(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
        fn visit(root: &Path, files: &mut BTreeMap<PathBuf, Vec<u8>>) {
            if !root.exists() {
                return;
            }
            for entry in std::fs::read_dir(root).unwrap() {
                let entry = entry.unwrap();
                let path = entry.path();
                if entry.file_type().unwrap().is_dir() {
                    visit(&path, files);
                } else if matches!(
                    entry.file_name().to_str(),
                    Some("state.json" | "source.json")
                ) || path
                    .extension()
                    .is_some_and(|extension| extension == "jsonl")
                {
                    files.insert(path.clone(), std::fs::read(path).unwrap());
                }
            }
        }
        let mut files = BTreeMap::new();
        visit(root, &mut files);
        files
    }

    #[test]
    fn repeated_real_initialization_keeps_the_original_history_and_publishes_no_placeholder() {
        let temp = tempfile::tempdir().unwrap();
        let profile = temp.path().join("profile");
        let workspace = temp.path().join("workspace");
        std::fs::create_dir(&profile).unwrap();
        std::fs::create_dir(&workspace).unwrap();
        let settings = profile.join("settings.json");
        write_test_settings(&settings);
        let open = || {
            let mut server = TestAppServer::builder(&workspace, &settings)
                .config_dir(&profile)
                .without_scenario()
                .spawn();
            assert_eq!(
                server.initialize(1)["result"]["capabilities"]["threadResume"],
                true
            );
            server
        };
        open().shutdown_successfully();
        let first = history_files(&profile.join("projects"));
        assert_eq!(first.len(), 0, "initialize created bootstrap history files");
        let registry = profile.join("session-ids");
        let reserved = std::fs::read_dir(&registry)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(kcoder_state::short_id::is_grouped_short_id)
            })
            .expect("bootstrap still reserves its original short ID");

        let mut server = open();
        server.send(
            json!({"id":2,"method":"thread/start","params":{"clientRequestId":"durable-empty"}}),
        );
        let started = server.response(2);
        let id = started["result"]["thread"]["id"].as_str().unwrap();
        server.shutdown_successfully();
        let committed = history_files(&profile.join("projects"));
        let history = find_named_file(&profile, &format!("{id}.jsonl")).unwrap();
        let project = history.parent().unwrap();
        assert!(registry.join(id).is_file());
        assert!(reserved.is_file());
        assert_ne!(registry.join(id), reserved);
        let placeholder = project.join(reserved.file_name().unwrap());
        assert!(!placeholder.exists() && !placeholder.with_extension("hctl").exists());
        assert!(committed.contains_key(&history));
        assert!(committed.contains_key(&project.join(id).join("state.json")));
        assert!(committed.contains_key(&history.with_extension("hctl").join("source.json")));
        assert_eq!(committed.len(), 3);
        for _ in 0..3 {
            let mut current = open();
            current.send(json!({"id":2,"method":"thread/list","params":{"allowPartial":true}}));
            let listed = current.response(2);
            assert_eq!(listed["result"]["completeness"], "complete");
            let rows = listed["result"]["threads"].as_array().unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0]["id"], id);
            current.shutdown_successfully();
            let after = history_files(&profile.join("projects"));
            assert_eq!(after.len(), committed.len());
            assert!(after == committed, "reopening changed a stored source");
        }
        let resume = || {
            let mut current = open();
            current.send(json!({"id":2,"method":"thread/resume","params":{"threadId":id}}));
            let restored = current.response(2);
            assert_eq!(restored["result"]["thread"]["id"], id, "{restored}");
            current.shutdown_successfully();
            history_files(&profile.join("projects"))
        };
        // The first resume may upgrade older metadata. A second cold read
        // must preserve both the resulting state and its revision receipt.
        let settled = resume();
        assert_eq!(settled.len(), committed.len());
        assert!(
            resume() == settled,
            "a second resume changed settled metadata"
        );
    }

    #[test]
    fn custom_history_waits_for_a_real_thread_and_disabled_history_stays_disabled() {
        for enabled in [true, false] {
            let temp = tempfile::tempdir().unwrap();
            let profile = temp.path().join("profile");
            let workspace = temp.path().join("workspace");
            let history = temp.path().join("custom-history");
            std::fs::create_dir(&profile).unwrap();
            std::fs::create_dir(&workspace).unwrap();
            let settings = profile.join("settings.json");
            write_test_settings(&settings);
            let mut config: Value =
                serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
            config["history_enabled"] = json!(enabled);
            config["history_directory"] = json!(history);
            config["tools"] = json!({"studio":{"kcoder":[],"kworker":[]}});
            std::fs::write(&settings, serde_json::to_vec(&config).unwrap()).unwrap();
            let mut server = TestAppServer::builder(&workspace, &settings)
                .config_dir(&profile)
                .without_scenario()
                .spawn();
            let initialized = server.initialize(1);
            assert_eq!(
                initialized["result"]["capabilities"]["threadResume"],
                enabled
            );
            assert!(history_files(&history).is_empty());
            if enabled {
                server.send(json!({"id":2,"method":"thread/start","params":{"clientRequestId":"custom-empty"}}));
                let started = server.response(2);
                let id = started["result"]["thread"]["id"].as_str().unwrap();
                assert!(history.join(format!("{id}.jsonl")).is_file());
                let state: Value = serde_json::from_slice(
                    &std::fs::read(history.join(id).join("state.json")).unwrap(),
                )
                .unwrap();
                assert_eq!(state["studio_tool_selection"]["kcoder"], json!([]));
                assert_eq!(history_files(&history).len(), 3);
            }
            server.shutdown_successfully();
            assert!(history_files(&profile.join("projects")).is_empty());
            if !enabled {
                assert!(history_files(&history).is_empty());
            }
        }
    }
}
