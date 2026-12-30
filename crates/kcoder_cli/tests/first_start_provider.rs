//! Verify the actual transport, not config/get (which reports persisted configuration).
use std::{
    io::{Read, Write},
    net::TcpListener,
    process::Command,
    time::{Duration, Instant},
};

#[test]
fn unknown_internal_entries_are_rejected_before_profile_bootstrap() {
    let temp = tempfile::tempdir().unwrap();
    let config = temp.path().join("uninitialized-config");
    for flag in [
        "--internal-native-channel-service-v1",
        "--internal-native-channel-scope-owner-v1",
        "--internal-native-channel-scope-core-v1",
        "--internal-app-server-host-migrate-v1",
        "--internal-app-server-host-rollback-v1",
        "--internal-app-server-carrier-retire-v1",
        "--internal-unknown-worker",
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_kcoder"))
            .env_clear()
            .env("KCODER_CONFIG_DIR", &config)
            .env("HOME", temp.path())
            .env("USERPROFILE", temp.path())
            .env("APPDATA", temp.path())
            .env("LOCALAPPDATA", temp.path())
            .current_dir(temp.path())
            .arg(flag)
            .output()
            .unwrap();
        assert!(!output.status.success(), "{flag}");
        assert!(
            String::from_utf8_lossy(&output.stderr).contains("UNKNOWN_INTERNAL_ENTRY"),
            "{flag}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(output.stdout.is_empty(), "{flag}");
        assert!(!config.exists(), "{flag} created a configuration directory");
    }
}

#[test]
fn storage_paths_query_does_not_bootstrap_or_read_the_personal_locator_for_explicit_home() {
    let owned = tempfile::tempdir().unwrap();
    let config = owned.path().join("MissingConfig");
    let lower_home = owned.path().join("UnusedHome");
    let cache = owned.path().join("MissingCache");
    let personal = owned.path().join(".config");
    std::fs::create_dir(&personal).unwrap();
    let locator = personal.join("kcoder-storage.json");
    std::fs::write(&locator, b"damaged personal record; must not be read").unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_kcoder"))
        .env_clear()
        .env("HOME", owned.path())
        .env("USERPROFILE", owned.path())
        .env("APPDATA", owned.path())
        .env("LOCALAPPDATA", owned.path())
        .env("KCODER_CONFIG_DIR", &config)
        .env("KCODER_HOME", &lower_home)
        .env("KCODER_CACHE_DIR", &cache)
        .current_dir(owned.path())
        .args(["config", "storage-paths"])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let result: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(result["dataRoot"], serde_json::json!(config));
    assert_eq!(result["cacheRoot"], serde_json::json!(cache));
    assert_eq!(
        result["temporaryRoot"],
        serde_json::json!(cache.join("tmp"))
    );
    assert_eq!(result["sources"]["dataRoot"], "configOverride");
    assert_eq!(result["layout"], "custom");
    assert!(!config.exists() && !cache.exists() && !lower_home.exists());
    assert_eq!(
        std::fs::read(&locator).unwrap(),
        b"damaged personal record; must not be read"
    );
    assert_eq!(std::fs::read_dir(&personal).unwrap().count(), 1);
    assert_eq!(std::fs::read_dir(owned.path()).unwrap().count(), 1);
}

#[test]
fn inherited_storage_selection_keeps_provenance_and_rejects_stale_business_startup() {
    use kcoder_types::{
        STORAGE_STARTUP_ENV, StorageConsumer, StorageLocationRecord, StorageStartupContext,
    };
    let owned = tempfile::tempdir().unwrap();
    let control = owned.path().join(".config");
    std::fs::create_dir(&control).unwrap();
    let record = StorageLocationRecord {
        version: 1,
        revision: 1,
        data_root: owned.path().join("Data"),
        cache_root: owned.path().join("Cache"),
        operation_id: None,
    };
    let context = StorageStartupContext {
        version: 1,
        home: Some(owned.path().to_owned()),
        platform_config: Some(owned.path().join("Platform")),
        overrides: Default::default(),
        record: Some(record.clone()),
        consumer: StorageConsumer::Desktop,
        development: false,
    };
    let locator = control.join("kcoder-storage.json");
    std::fs::write(&locator, serde_json::to_vec(&record).unwrap()).unwrap();
    let run = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_kcoder"))
            .env_clear()
            .env("HOME", owned.path())
            .env("USERPROFILE", owned.path())
            .env("APPDATA", owned.path())
            .env("LOCALAPPDATA", owned.path())
            .env("KCODER_HOME", &record.data_root)
            .env(
                STORAGE_STARTUP_ENV,
                serde_json::to_string(&context).unwrap(),
            )
            .current_dir(owned.path())
            .args(args)
            .output()
            .unwrap()
    };
    let queried = run(&["config", "storage-paths"]);
    assert!(
        queried.status.success(),
        "{}",
        String::from_utf8_lossy(&queried.stderr)
    );
    let paths: serde_json::Value = serde_json::from_slice(&queried.stdout).unwrap();
    assert_eq!(paths["layout"], "unified");
    assert_eq!(paths["sources"]["dataRoot"], "selection");
    assert_eq!(paths["externallyConfigured"], false);
    assert!(!record.data_root.exists() && !record.cache_root.exists());
    let changed = StorageLocationRecord {
        revision: 2,
        ..record.clone()
    };
    let changed_bytes = serde_json::to_vec(&changed).unwrap();
    std::fs::write(&locator, &changed_bytes).unwrap();
    let rejected = run(&["config", "path"]);
    assert!(!rejected.status.success());
    assert!(
        String::from_utf8_lossy(&rejected.stderr).contains("STORAGE_SELECTION_CHANGED"),
        "{}",
        String::from_utf8_lossy(&rejected.stderr)
    );
    assert!(!record.data_root.exists() && !record.cache_root.exists());
    assert_eq!(std::fs::read(&locator).unwrap(), changed_bytes);
}

#[test]
fn normal_storage_startup_freezes_relative_home_before_workspace_changes() {
    let owned = tempfile::tempdir().unwrap();
    let workspace = owned.path().join("Workspace");
    std::fs::create_dir(&workspace).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_kcoder"))
        .env_clear()
        .env("HOME", owned.path())
        .env("USERPROFILE", owned.path())
        .env("APPDATA", owned.path())
        .env("LOCALAPPDATA", owned.path())
        .env("KCODER_CONFIG_DIR", "RelativeProfile")
        .current_dir(owned.path())
        .arg("--cwd")
        .arg(&workspace)
        .args(["config", "path", "--scope", "user"])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        std::path::PathBuf::from(String::from_utf8(output.stdout).unwrap().trim()),
        owned.path().join("RelativeProfile/settings.json")
    );
    assert!(owned.path().join("RelativeProfile/settings.json").is_file());
    assert!(!workspace.join("RelativeProfile").exists());
    assert!(!owned.path().join(".config/kcoder-storage.lock").exists());
}

#[cfg(unix)]
#[test]
fn normal_storage_startup_rejects_incomplete_migration_before_first_start_writes() {
    use kcoder_config::storage::{StorageCoordinator, StorageResolveInput, resolve_storage_paths};
    let owned = tempfile::tempdir().unwrap();
    let coordinator = StorageCoordinator::acquire(owned.path()).unwrap();
    let from = resolve_storage_paths(&StorageResolveInput {
        home: Some(owned.path().to_owned()),
        ..Default::default()
    })
    .unwrap();
    coordinator
        .begin(kcoder_types::StorageMigrationPlan {
            version: 1,
            operation_id: "owned-startup".into(),
            original: None,
            from,
            target: kcoder_types::StorageLocationRecord {
                version: 1,
                revision: 1,
                data_root: owned.path().join("Data"),
                cache_root: owned.path().join("Cache"),
                operation_id: Some("owned-startup".into()),
            },
            components: vec![],
            target_bindings: vec![],
            launch_intent: kcoder_types::StorageLaunchIntent::Cli,
        })
        .unwrap();
    let receipt = owned
        .path()
        .join(".config/kcoder-storage-migrations/owned-startup/receipt.json");
    let mut expected_receipt: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&receipt).unwrap()).unwrap();
    let run = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_kcoder"))
            .env_clear()
            .env("HOME", owned.path())
            .env("XDG_CONFIG_HOME", owned.path().join(".config"))
            .current_dir(owned.path())
            .args(args)
            .output()
            .unwrap()
    };
    let busy = run(&["config", "path"]);
    assert!(!busy.status.success());
    assert!(String::from_utf8_lossy(&busy.stderr).contains("STORAGE_MIGRATION_BUSY"));
    drop(coordinator);
    let pending = run(&["config", "path"]);
    assert!(!pending.status.success());
    let pending_diagnostic = String::from_utf8_lossy(&pending.stderr);
    assert!(
        pending_diagnostic.contains("STORAGE_PROFILE_COMPONENT_INVALID"),
        "{pending_diagnostic}"
    );
    let query = run(&["config", "storage-paths"]);
    assert!(
        query.status.success(),
        "{}",
        String::from_utf8_lossy(&query.stderr)
    );
    assert!(!owned.path().join(".config/kcoder").exists());
    assert!(!owned.path().join("Data").exists() && !owned.path().join("Cache").exists());
    expected_receipt["errorCode"] = serde_json::json!("STORAGE_PROFILE_COMPONENT_INVALID");
    let recorded: serde_json::Value =
        serde_json::from_slice(&std::fs::read(receipt).unwrap()).unwrap();
    assert_eq!(recorded, expected_receipt);
}

fn model_server() -> (String, std::thread::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    listener.set_nonblocking(true).unwrap();
    let worker = std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(Instant::now() < deadline, "model endpoint was not called");
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(error) => panic!("{error}"),
            }
        };
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut bytes = Vec::new();
        let body = loop {
            let mut chunk = [0; 8192];
            let count = stream.read(&mut chunk).unwrap();
            assert!(count > 0);
            bytes.extend_from_slice(&chunk[..count]);
            assert!(bytes.len() <= 2 * 1024 * 1024);
            if let Some(header_end) = bytes.windows(4).position(|part| part == b"\r\n\r\n") {
                let headers = std::str::from_utf8(&bytes[..header_end]).unwrap();
                // Report only the request line; headers carry the fixture key.
                assert!(
                    headers.starts_with("POST /v1/messages "),
                    "{}",
                    headers.lines().next().unwrap_or_default()
                );
                let length: usize = headers
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse().unwrap())
                    })
                    .unwrap();
                if bytes.len() >= header_end + 4 + length {
                    break bytes[header_end + 4..header_end + 4 + length].to_vec();
                }
            }
        };
        let request: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let model = request["model"].as_str().unwrap().to_string();
        let events = [
            serde_json::json!({"type":"message_start","message":{"id":"fixture","role":"assistant","content":[],"model":model,"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}),
            serde_json::json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
            serde_json::json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}),
            serde_json::json!({"type":"content_block_stop","index":0}),
            serde_json::json!({"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}),
            serde_json::json!({"type":"message_stop"}),
        ];
        let response = events
            .iter()
            .map(|event| {
                format!(
                    "event: {}\ndata: {event}\n\n",
                    event["type"].as_str().unwrap()
                )
            })
            .collect::<String>();
        write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",response.len(),response).unwrap();
        model
    });
    (endpoint, worker)
}

#[test]
fn first_start_preserves_configured_provider_and_explicit_environment_override() {
    let temp = tempfile::tempdir().unwrap();
    let config = temp.path().join("config");
    std::fs::create_dir(&config).unwrap();
    let (endpoint, first) = model_server();
    std::fs::write(config.join("settings.json"),serde_json::json!({
        "permission_mode":"yolo","active_provider":"kunlunmeta","providers":{"kunlunmeta":{
            "endpoint":endpoint,"api_format":"anthropic_messages","authentication":{"mode":"api_key"},
            "default_model":"configured-fixture-model","context_window_tokens":128000,"max_output_tokens":1024,"output_headroom_tokens":1024,"no_proxy":true
        }}
    }).to_string()).unwrap();
    std::fs::write(
        config.join("credentials.json"),
        r#"{"kunlunmeta":{"type":"api","key":"fixture-private-not-real"}}"#,
    )
    .unwrap();
    std::fs::write(
        config.join(".env"),
        "\u{feff}KUNLUNMETA_BASE_URL=http://127.0.0.1:9/v1\nKUNLUNMETA_BASE_MODEL=obsolete-dotenv-model\n",
    )
    .unwrap();
    let run = |override_endpoint: Option<&str>| {
        let mut command = Command::new(env!("CARGO_BIN_EXE_kcoder"));
        command
            .env_clear()
            .env("KCODER_CONFIG_DIR", &config)
            .env("HOME", temp.path())
            .env("USERPROFILE", temp.path())
            .env("APPDATA", temp.path())
            .env("LOCALAPPDATA", temp.path())
            .arg("--cwd")
            .arg(temp.path())
            .args([
                "--tool-profile",
                "none",
                "--max-retries",
                "0",
                "--json",
                "hello",
            ]);
        for name in ["PATH", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP"] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        if let Some(endpoint) = override_endpoint {
            command
                .env("KUNLUNMETA_BASE_URL", endpoint)
                .env("KCODER_MODEL", "explicit-fixture-model");
        }
        let output = command.output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    run(None);
    assert_eq!(first.join().unwrap(), "configured-fixture-model");
    let (explicit_endpoint, second) = model_server();
    run(Some(&explicit_endpoint));
    assert_eq!(second.join().unwrap(), "explicit-fixture-model");
    assert!(config.join(".env").is_file());
}

fn isolated_cli(root: &std::path::Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_kcoder"));
    command
        .env_clear()
        .env("HOME", root)
        .env("USERPROFILE", root)
        .env("APPDATA", root)
        .env("LOCALAPPDATA", root)
        .env("KCODER_CONFIG_DIR", root.join("profile"))
        .current_dir(root);
    for name in ["PATH", "SystemRoot", "TEMP", "TMP"] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    command
}

#[test]
fn read_only_status_probes_and_invalid_arguments_do_not_bootstrap_a_profile() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path();
    let run = |args: &[&str]| isolated_cli(path).args(args).output().unwrap();
    let gateway = run(&["peer-gateway", "status"]);
    assert!(
        gateway.status.success(),
        "{}",
        String::from_utf8_lossy(&gateway.stderr)
    );
    let summary: serde_json::Value = serde_json::from_slice(&gateway.stdout).unwrap();
    assert_eq!(summary["status"], "unpaired");
    assert!(
        summary["hint"]
            .as_str()
            .unwrap()
            .contains("peer-gateway pair")
    );
    std::fs::write(path.join("file"), "data").unwrap();
    for (name, label) in [("missing", "not_found"), ("file", "not_directory")] {
        let output = run(&["trust", "status", "--path", name]);
        assert_eq!(output.status.code(), Some(1));
        assert!(String::from_utf8_lossy(&output.stderr).contains(label));
    }
    let home = run(&["trust", "status", "--path", "."]);
    assert!(home.status.success());
    assert!(String::from_utf8_lossy(&home.stdout).starts_with("trusted\t"));
    let zero = isolated_cli(path)
        .env("KCODER_MAX_TOKENS", "0")
        .arg("hello")
        .output()
        .unwrap();
    assert_eq!(zero.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&zero.stderr).contains("1..=4294967295"));
    #[cfg(not(target_os = "linux"))]
    {
        let ssh = run(&["peer-ssh", "observe"]);
        assert!(!ssh.status.success());
        let message = String::from_utf8_lossy(&ssh.stderr);
        assert!(
            message.contains("peer_ssh_enrollment_platform_unavailable")
                && message.contains("Linux")
        );
    }
    #[cfg(windows)]
    for args in [
        vec!["daemon", "ps"],
        vec!["daemon", "bg", "--json", "--permission-mode", "yolo", "hi"],
        vec!["daemon", "logs", "missing"],
    ] {
        let daemon = run(&args);
        assert!(!daemon.status.success());
        let message = String::from_utf8_lossy(&daemon.stderr);
        assert!(message.contains("WSL") && message.contains("Studio") && message.contains("tmux"));
    }
    assert!(!path.join("profile").exists());
}

#[test]
fn explicit_invalid_input_never_connects_and_keeps_private_values_out_of_diagnostics() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path();
    let config = path.join("profile");
    std::fs::create_dir(&config).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    std::fs::write(config.join("settings.json"), serde_json::json!({
        "active_provider":"fixture","providers":{"fixture":{
            "endpoint":endpoint,"api_format":"openai_chat_completions","authentication":{"mode":"none"},
            "default_model":"model","context_window_tokens":32768,"max_output_tokens":1024,"output_headroom_tokens":1024,"no_proxy":true
        }}
    }).to_string()).unwrap();
    std::fs::write(
        path.join("invalid.json"),
        r#"{"max_retries":"PRIVATE_CANARY"}"#,
    )
    .unwrap();
    std::fs::write(
        path.join("invalid.env"),
        "# note\nINVALID KEY=PRIVATE_CANARY\n",
    )
    .unwrap();
    let run = |args: &[&str]| {
        let output = isolated_cli(path).args(args).output().unwrap();
        assert!(!output.status.success(), "{args:?}");
        let message = String::from_utf8(output.stderr).unwrap();
        assert!(!message.contains("PRIVATE_CANARY"));
        assert!(!String::from_utf8_lossy(&output.stdout).contains("PRIVATE_CANARY"));
        message
    };
    for prompt in ["", " \n\t"] {
        assert!(run(&["--max-retries", "0", prompt]).contains("blank"));
        assert!(run(&["--json", prompt]).contains("blank"));
    }
    assert_eq!(std::fs::read_dir(&config).unwrap().count(), 1);
    for request in [vec!["hello"], vec!["config", "validate"]] {
        let args = ["--settings-file", "invalid.json"]
            .into_iter()
            .chain(request)
            .collect::<Vec<_>>();
        let message = run(&args);
        for hint in [
            "--settings-file #1",
            "/max_retries",
            "integer",
            "config validate",
            "settings_schema_invalid",
        ] {
            assert!(message.contains(hint), "{message}");
        }
    }
    assert!(run(&["--credential-env-file", "invalid.env", "hello"]).contains("line 2"));
    assert!(run(&["--max-tokens", "32769", "hello"]).contains("settings_schema_invalid"));
    assert!(!config.join("projects").exists());
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}
