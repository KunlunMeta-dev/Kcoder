#[test]
fn turn_file_capture_survives_stdio_restart_without_inventing_changes() {
    for (enabled, state, limitations) in [
        (false, "disabled", json!([])),
        (true, "partial", json!(["policyExclusions"])),
    ] {
        let (_temp, workspace, config, settings) = policy_sandbox();
        std::fs::write(workspace.join("excluded.bin"), b"private fixture content").unwrap();
        let mut overlay: Value =
            serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
        overlay["turn_file_changes"] = json!({"enabled":enabled,"retention_days":14,
            "max_total_bytes":1048576,"max_file_bytes":1048576,"ignore_globs":["excluded.bin"]});
        std::fs::write(&settings, serde_json::to_vec(&overlay).unwrap()).unwrap();
        let mut server = TestAppServer::builder(&workspace, &settings)
            .config_dir(&config)
            .stream_delay_ms("1")
            .spawn();
        let initialized = server.initialize(1);
        assert_eq!(
            initialized["result"]["capabilities"]["experimental"]["turnFileCaptureV1"], true,
            "{initialized}"
        );
        server.send(json!({"jsonrpc":"2.0","id":3,"method":"thread/start","params":{}}));
        let started = server.response(3);
        let thread = started["result"]["thread"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        server.send(json!({
            "jsonrpc":"2.0","id":4,"method":"turn/start",
            "params":{"threadId":thread,"input":[{"type":"text","text":"capture observation"}]}
        }));
        let accepted = server.response(4);
        assert!(accepted.get("error").is_none(), "{accepted}");
        let completed = server.wait_for_method("turn/completed");
        assert_eq!(
            completed["params"]["turn"]["status"], "completed",
            "{completed}"
        );
        let review = completed["params"]["reviewEvidence"].clone();
        assert_eq!(review["state"], "partial", "{completed}");
        assert_eq!(
            review["observations"][0]["detailsTruncated"], true,
            "{completed}"
        );
        assert_eq!(
            review["observations"][0]["process"]["exitCode"], 0,
            "{completed}"
        );
        let capture = completed["params"]["fileChangesCapture"].clone();
        assert_eq!(capture["threadId"], thread, "{completed}");
        assert_eq!(capture["turnId"], completed["params"]["turn"]["id"]);
        assert_eq!(capture["state"], state, "{completed}");
        assert_eq!(capture["limitations"], limitations, "{completed}");
        assert!(capture["artifactId"].is_null(), "{completed}");
        assert!(completed["params"]["fileChanges"].is_null(), "{completed}");
        if enabled {
            assert!(capture["base"]["completedAtMs"].is_u64(), "{capture}");
            assert!(capture["head"]["completedAtMs"].is_u64(), "{capture}");
        }
        server.shutdown();

        let mut reopened = TestAppServer::builder(&workspace, &settings)
            .config_dir(&config)
            .without_scenario()
            .spawn();
        reopened.initialize(1);
        reopened.send(json!({"jsonrpc":"2.0","id":2,"method":"thread/read",
            "params":{"threadId":thread,"limit":50}}));
        let history = reopened.response(2);
        assert!(history.get("error").is_none(), "{history}");
        let records: Vec<_> = history["result"]["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|message| message.get("fileChangesCapture"))
            .collect();
        assert_eq!(records, vec![&capture], "{history}");
        let reviews: Vec<_> = history["result"]["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|m| m.get("reviewEvidence"))
            .collect();
        assert_eq!(reviews, vec![&review], "{history}");
        assert_eq!(
            std::fs::read(workspace.join("excluded.bin")).unwrap(),
            b"private fixture content"
        );
        reopened.shutdown();
    }
}

#[test]
fn apply_patch_keeps_json_arguments_and_internal_file_capture_identity() {
    const CALL: &str = "apply_patch-fixture";
    const PATCH: &str = "*** Begin Patch\n*** Add File: sample.txt\n+apply_patch\n*** End Patch";
    let (_temp, workspace, config, settings) = policy_sandbox();
    let (endpoint, calls, provider, owner) =
        serving_fixture_decided_owned(|index, _| match index {
            0 => FixtureAnswer::Tool {
                id: CALL.into(),
                name: "ApplyPatch".into(),
                input: json!({"patch":PATCH}),
            },
            _ => FixtureAnswer::Ok,
        });
    write_fixture_provider_settings(&settings, &endpoint);
    let mut overlay: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    overlay["tools"]["file_edit_tool"] = json!("apply_patch");
    overlay["permission_mode"] = json!("bypass");
    std::fs::write(&settings, serde_json::to_vec(&overlay).unwrap()).unwrap();
    let mut server = TestAppServer::builder(&workspace, &settings)
        .config_dir(&config)
        .without_scenario()
        .spawn();
    server.initialize(1);
    server.send(json!({"id":2,"method":"thread/start","params":{}}));
    let started = server.response(2);
    let thread = started["result"]["thread"]["id"].as_str().unwrap();
    server.send(json!({"id":3,"method":"turn/start","params":{
        "threadId":thread,"input":[{"type":"text","text":"Add sample.txt with the patch tool."}]
    }}));
    let accepted = server.response(3);
    assert!(accepted.get("error").is_none(), "{accepted}");
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut settled = false;
    let completed = loop {
        let event = server.next_value(deadline);
        let item = &event["params"]["item"];
        if event["method"] == "item/completed" && item["id"] == CALL {
            assert_eq!(item["name"], "apply_patch", "{item}");
            assert_eq!(item["status"], "completed", "{item}");
            assert!(!settled);
            settled = true;
        }
        if event["method"] == "turn/completed" {
            break event;
        }
    };
    assert!(settled, "{completed}");
    assert_eq!(
        completed["params"]["fileChangesCapture"]["state"],
        "changed"
    );
    assert_eq!(
        std::fs::read_to_string(workspace.join("sample.txt"))
            .unwrap()
            .trim(),
        "apply_patch"
    );
    server.shutdown();
    drop(owner);
    provider.join().unwrap();

    let requests = calls.lock().unwrap();
    assert_eq!(requests.len(), 2);
    let tools = requests[0]["tools"].as_array().unwrap();
    let function = tools
        .iter()
        .map(|t| &t["function"])
        .find(|f| f["name"] == "ApplyPatch")
        .unwrap();
    assert_eq!(
        function["parameters"]["properties"]["patch"]["type"],
        "string"
    );
    assert!(!tools.iter().any(|t| matches!(
        t["function"]["name"].as_str(),
        Some("Edit" | "edit" | "apply_patch")
    )));
    let replay = requests[1]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["role"] == "assistant" && m["tool_calls"][0]["id"] == CALL)
        .unwrap();
    let call = &replay["tool_calls"][0]["function"];
    assert_eq!(call["name"], "ApplyPatch");
    assert_eq!(
        serde_json::from_str::<Value>(call["arguments"].as_str().unwrap()).unwrap(),
        json!({"patch":PATCH})
    );
}

#[test]
fn config_get_runs_without_starting_a_workspace_file_capture() {
    for deferred in [false, true] {
        check_config_get_without_capture(deferred);
    }
}

fn check_config_get_without_capture(deferred: bool) {
    let (_temp, workspace, config, settings) = policy_sandbox();
    let (endpoint, calls, provider, fixture_owner) =
        serving_fixture_decided_owned(move |index, _| match (deferred, index) {
            (true, 0) => FixtureAnswer::Tool {
                id: "fixture-config-search".into(),
                name: "ToolSearch".into(),
                input: json!({"query":"Config","limit":1}),
            },
            (false, 0) | (true, 1) => FixtureAnswer::Tool {
                id: "fixture-config-read".into(),
                name: if deferred { "ToolExecute" } else { "Config" }.into(),
                input: if deferred {
                    json!({"tool_name":"Config","arguments":{"setting":"tool_timeout_ms"}})
                } else {
                    json!({"setting": "tool_timeout_ms"})
                },
            },
            _ => FixtureAnswer::Ok,
        });
    write_fixture_provider_settings(&settings, &endpoint);
    let mut overlay: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    overlay["tool_timeout_ms"] = json!(12034);
    overlay["permission_mode"] = json!("ask");
    overlay["tools"]["defer_extensions"] = json!(deferred);
    std::fs::write(&settings, serde_json::to_vec(&overlay).unwrap()).unwrap();
    let user_file = workspace.join("user-file.txt");
    std::fs::write(&user_file, b"original workspace contents\n").unwrap();

    let mut server = TestAppServer::builder(&workspace, &settings)
        .config_dir(&config)
        .without_scenario()
        .spawn();
    server.initialize(1);
    server.send(json!({
        "jsonrpc":"2.0","id":2,"method":"settings/turn-file-changes/read","params":{}
    }));
    let policy = server.response(2);
    assert_eq!(policy["result"]["enabled"], true, "{policy}");
    server.send(json!({"jsonrpc":"2.0","id":3,"method":"thread/start","params":{}}));
    let started = server.response(3);
    let thread = started["result"]["thread"]["id"].as_str().unwrap();
    server.send(json!({
        "jsonrpc":"2.0","id":4,"method":"turn/start","params":{
            "threadId": thread,
            "input":[{"type":"text","text":"Read the tool timeout through Config."}]
        }
    }));
    let accepted = server.response(4);
    let turn = accepted["result"]["turn"]["id"].as_str().unwrap();

    let deadline = Instant::now() + Duration::from_secs(30);
    let mut approved_search = false;
    let tool_completed = loop {
        let event = server.next_value(deadline);
        assert_ne!(event["method"], "turn/completed", "{event}");
        if event["method"] == "approval/request" {
            // Ask requires approval for discovery. An omitted Config.value reads without a prompt.
            let params = &event["params"];
            assert!(deferred && !approved_search, "{event}");
            assert_eq!(params["threadId"], thread);
            assert_eq!(params["turnId"], turn);
            assert_eq!(
                params["action"],
                json!({"type":"tool","name":"tool_search","input":{"query":"Config","limit":1}})
            );
            server.send(json!({"jsonrpc":"2.0","id":event["id"],"result":{
                "decision":"accept","threadId":thread,"turnId":turn,"approvalId":params["approvalId"]
            }}));
            approved_search = true;
        }
        if event["method"] == "item/completed"
            && event["params"]["item"]["id"] == "fixture-config-read"
        {
            break event;
        }
    };
    assert_eq!(approved_search, deferred);
    assert_eq!(tool_completed["params"]["threadId"], thread);
    assert_eq!(tool_completed["params"]["turnId"], turn);
    let item = &tool_completed["params"]["item"];
    assert_eq!(
        item["name"],
        if deferred { "tool_execute" } else { "Config" },
        "{item}"
    );
    assert_eq!(item["status"], "completed", "{item}");
    assert_eq!(item["output"], "tool_timeout_ms = 12034", "{item}");

    let completed = server.wait_for_method("turn/completed");
    assert_eq!(completed["params"]["turn"]["id"], turn);
    assert_eq!(completed["params"]["turn"]["status"], "completed");
    assert_eq!(
        completed["params"].get("fileChangesCapture"),
        Some(&Value::Null),
        "{completed}"
    );
    assert_eq!(
        std::fs::read(user_file).unwrap(),
        b"original workspace contents\n"
    );
    server.shutdown();
    drop(fixture_owner);
    provider.join().unwrap();
    assert_eq!(fixture_call_count(&calls), if deferred { 3 } else { 2 });
}

#[cfg(any(target_os = "linux", windows))]
#[test]
fn shell_inspection_skips_capture_until_the_first_writer() {
    use std::fs;

    let (_temp, workspace, config, settings) = policy_sandbox();
    fs::write(workspace.join("fixture.txt"), "owned source marker\n").unwrap();
    #[cfg(target_os = "linux")]
    let (tool, inspections, writer) = (
        "Bash",
        [
            ("cat fixture.txt", "owned source marker"),
            ("ls -la", "fixture.txt"),
            ("cat fixture.txt | head -n 1", "owned source marker"),
            ("find . -maxdepth 1 -name fixture.txt -print", "fixture.txt"),
            (
                "sort -C fixture.txt && cat fixture.txt",
                "owned source marker",
            ),
            ("uniq -c fixture.txt", "owned source marker"),
            (
                "grep -n -F 'owned source' ./fixture*.txt",
                "owned source marker",
            ),
        ],
        "uniq fixture.txt copied.txt",
    );
    #[cfg(windows)]
    let (tool, inspections, writer) = (
        "PowerShell",
        [
            ("Get-Content fixture.txt", "owned source marker"),
            ("Get-ChildItem", "fixture.txt"),
            (
                r"Microsoft.PowerShell.Management\Get-Content -LiteralPath fixture.txt -TotalCount:1",
                "owned source marker",
            ),
            (
                "Get-ChildItem -Path fixture.* | Select-Object Name",
                "fixture.txt",
            ),
            (
                "Get-Content fixture.txt; Get-Item -LiteralPath fixture.txt",
                "owned source marker",
            ),
            (r"Split-Path -Leaf .\fixture.txt", "fixture.txt"),
            (
                "Select-String -Pattern:'owned source' -Path:fixture.txt -Encoding UTF8",
                "owned source marker",
            ),
        ],
        "Get-Content fixture.txt; Set-Content -LiteralPath copied.txt -Value 'owned source marker'",
    );
    let mixed_turn_start = inspections.len() + 1;
    let (endpoint, calls, provider, fixture_owner) =
        serving_fixture_decided_owned(move |index, _| {
            let command = inspections.get(index).map(|(command, _)| *command).or(
                match index.checked_sub(mixed_turn_start) {
                    Some(0) => Some(inspections[0].0),
                    Some(1) => Some(writer),
                    _ => None,
                },
            );
            match command {
                Some(command) => FixtureAnswer::Tool {
                    id: format!("shell-inspection-{index}"),
                    name: tool.into(),
                    input: json!({"command":command,"timeout":10000}),
                },
                None => FixtureAnswer::Ok,
            }
        });
    write_fixture_provider_settings(&settings, &endpoint);
    let mut document: Value = serde_json::from_slice(&fs::read(&settings).unwrap()).unwrap();
    document["permission_mode"] = json!("bypass");
    fs::write(&settings, serde_json::to_vec(&document).unwrap()).unwrap();
    let mut server = TestAppServer::builder(&workspace, &settings)
        .config_dir(&config)
        .without_scenario()
        .spawn();
    server.initialize(1);
    server.send(json!({"jsonrpc":"2.0","id":2,"method":"thread/start","params":{}}));
    let started = server.response(2);
    let thread = started["result"]["thread"]["id"].as_str().unwrap();
    for (id, start, expected_outputs) in [
        (
            3,
            0,
            inspections
                .iter()
                .map(|(_, marker)| *marker)
                .collect::<Vec<_>>(),
        ),
        (4, mixed_turn_start, vec![inspections[0].1, ""]),
    ] {
        server.send(json!({"jsonrpc":"2.0","id":id,"method":"turn/start","params":{
            "threadId":thread,"input":[{"type":"text","text":"Run owned shell capture fixture."}]
        }}));
        let accepted = server.response(id);
        let turn = accepted["result"]["turn"]["id"].as_str().unwrap();
        let mut seen = 0;
        let deadline = Instant::now() + Duration::from_secs(45);
        let completed = loop {
            let event = server.next_value(deadline);
            if event["params"]["turnId"] == turn && event["method"] == "item/completed" {
                let item = &event["params"]["item"];
                if item["id"] == format!("shell-inspection-{}", start + seen) {
                    assert_eq!(item["status"], "completed", "{item}");
                    assert_ne!(item["isError"], true, "{item}");
                    let marker = expected_outputs[seen];
                    assert!(item["output"].to_string().contains(marker), "{item}");
                    seen += 1;
                }
            }
            if event["method"] == "turn/completed" && event["params"]["turn"]["id"] == turn {
                break event;
            }
        };
        assert_eq!(seen, expected_outputs.len(), "{completed}");
        assert_eq!(
            completed["params"]["turn"]["status"], "completed",
            "{completed}"
        );
        let capture = &completed["params"]["fileChangesCapture"];
        if id == 3 {
            assert!(capture.is_null(), "{completed}");
            assert!(!workspace.join("copied.txt").exists());
        } else {
            assert_eq!(capture["state"], "changed", "{completed}");
            assert!(capture["base"]["completedAtMs"].is_u64(), "{capture}");
            let files = completed["params"]["fileChanges"]["files"]
                .as_array()
                .unwrap();
            assert!(
                files.iter().any(|file| file["path"] == "copied.txt"),
                "{completed}"
            );
            assert!(
                fs::read_to_string(workspace.join("copied.txt"))
                    .unwrap()
                    .contains("owned source marker")
            );
        }
    }
    server.shutdown();
    drop(fixture_owner);
    provider.join().unwrap();
    assert_eq!(fixture_call_count(&calls), mixed_turn_start + 3);
}

#[test]
fn read_tool_with_a_workspace_writing_hook_still_records_changes() {
    let (_temp, workspace, config, settings) = policy_sandbox();
    std::fs::write(workspace.join("fixture.txt"), "original\n").unwrap();
    std::fs::create_dir_all(&config).unwrap();
    let write_command = if cfg!(windows) {
        "Set-Content -Encoding Ascii -LiteralPath hook-result.txt -Value owned-hook-output"
    } else {
        "echo owned-hook-output > hook-result.txt"
    };
    std::fs::write(
        config.join("settings.json"),
        serde_json::to_vec(&json!({"hooks":{"PostToolUse":[{
            "matcher":"read",
            "hooks":[{"type":"command","command":write_command}]
        }]}}))
        .unwrap(),
    )
    .unwrap();
    let (endpoint, calls, provider, fixture_owner) =
        serving_fixture_decided_owned(|index, _| match index {
            0 => FixtureAnswer::Tool {
                id: "fixture-read-with-hook".into(),
                name: "Read".into(),
                input: json!({"file_path":"fixture.txt"}),
            },
            _ => FixtureAnswer::Ok,
        });
    write_fixture_provider_settings(&settings, &endpoint);
    let mut server = TestAppServer::builder(&workspace, &settings)
        .config_dir(&config)
        .without_scenario()
        .spawn();
    server.initialize(1);
    server.send(json!({"jsonrpc":"2.0","id":2,"method":"thread/start","params":{}}));
    let started = server.response(2);
    let thread = started["result"]["thread"]["id"].as_str().unwrap();
    server.send(
        json!({"jsonrpc":"2.0","id":3,"method":"turn/start","params":{
            "threadId":thread,"input":[{"type":"text","text":"Read the original fixture."}]
        }}),
    );
    let accepted = server.response(3);
    let turn = accepted["result"]["turn"]["id"].as_str().unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    let completed = loop {
        let event = server.next_value(deadline);
        if event["method"] == "approval/request" {
            server.send(json!({"jsonrpc":"2.0","id":event["id"],"result":{"decision":"accept"}}));
        }
        if event["method"] == "turn/completed" {
            break event;
        }
    };
    assert_eq!(completed["params"]["turn"]["id"], turn);
    assert_eq!(completed["params"]["turn"]["status"], "completed");
    assert_eq!(
        completed["params"]["fileChangesCapture"]["state"], "changed",
        "{completed}"
    );
    assert_eq!(
        std::fs::read_to_string(workspace.join("hook-result.txt"))
            .unwrap()
            .trim(),
        "owned-hook-output"
    );
    assert_eq!(
        std::fs::read(workspace.join("fixture.txt")).unwrap(),
        b"original\n"
    );
    server.shutdown();
    drop(fixture_owner);
    provider.join().unwrap();
    assert_eq!(fixture_call_count(&calls), 2);
}

#[test]
fn managed_widget_outside_workspace_runs_without_starting_a_workspace_file_capture() {
    const CALL_ID: &str = "fixture-managed-widget";
    const SOURCE: &str =
        r#"<svg xmlns="http://www.w3.org/2000/svg"><text x="5" y="20">Owned widget</text></svg>"#;
    let (_temp, workspace, config, settings) = policy_sandbox();
    let (endpoint, calls, provider, fixture_owner) =
        serving_fixture_decided_owned(|index, _| match index {
            0 => FixtureAnswer::Tool {
                id: CALL_ID.into(),
                name: "ShowWidget".into(),
                input: json!({"title":"Owned widget","summary":"Managed SVG proof",
                    "format":"svg","widget_code":SOURCE}),
            },
            _ => FixtureAnswer::Ok,
        });
    write_fixture_provider_settings(&settings, &endpoint);
    let user_file = workspace.join("user-file.txt");
    std::fs::write(&user_file, b"original workspace contents\n").unwrap();
    let mut server = TestAppServer::builder(&workspace, &settings)
        .config_dir(&config)
        .without_scenario()
        .spawn();
    inline_widgets::initialize_widgets(&mut server, true);
    server.send(json!({
        "jsonrpc":"2.0","id":2,"method":"settings/turn-file-changes/read","params":{}
    }));
    let policy = server.response(2);
    assert_eq!(policy["result"]["enabled"], true, "{policy}");
    server.send(json!({"jsonrpc":"2.0","id":3,"method":"thread/start",
        "params":{"studioWorkMode":"kcoder"}}));
    let started = server.response(3);
    let thread = started["result"]["thread"]["id"].as_str().unwrap();
    assert_eq!(started["result"]["thread"]["studioWorkMode"], "kcoder");
    server.send(json!({
        "jsonrpc":"2.0","id":4,"method":"turn/start","params":{
            "threadId":thread,
            "clientPresentation":{"version":1,"studioWorkMode":"kcoder","inlineWidgets":true},
            "input":[{"type":"text","text":"Render the owned managed widget."}]
        }
    }));
    let accepted = server.response(4);
    let turn = accepted["result"]["turn"]["id"].as_str().unwrap();

    let deadline = Instant::now() + Duration::from_secs(30);
    let mut approved = false;
    let reference = loop {
        let event = server.next_value(deadline);
        assert_ne!(event["method"], "turn/completed", "{event}");
        if event["method"] == "approval/request" {
            let params = &event["params"];
            assert!(!approved);
            assert_eq!(params["threadId"], thread);
            assert_eq!(params["turnId"], turn);
            assert_eq!(
                params["action"],
                json!({"type":"tool","name":"show_widget","input":{
                    "title":"Owned widget","summary":"Managed SVG proof","format":"svg","widget_code":SOURCE
                }})
            );
            server.send(json!({"id":event["id"],"result":{"decision":"accept",
                "approvalId":params["approvalId"],"turnId":turn,"threadId":thread}}));
            approved = true;
        }
        let item = &event["params"]["item"];
        if event["method"] == "item/completed" && item["id"] == CALL_ID {
            assert_eq!(item["name"], "show_widget", "{item}");
            assert_eq!(item["status"], "completed", "{item}");
            let reference = item["widgetRef"].clone();
            assert_eq!(reference["threadId"], thread);
            assert_eq!(reference["turnId"], turn);
            assert_eq!(reference["toolCallId"], CALL_ID);
            assert_eq!(reference["executionMode"], "managed");
            break reference;
        }
    };
    assert!(approved, "expected one managed widget approval");
    let bound = json!({"threadId":thread,"widgetId":reference["widgetId"],"revision":reference["revision"]});
    server.send(
        json!({"jsonrpc":"2.0","id":5,"method":"widget/render/receipt","params":{
            "widget":bound,"turnId":turn,"attemptId":reference["attemptId"],"toolCallId":CALL_ID,
            "status":"rendered"
        }}),
    );
    assert_eq!(server.response(5)["result"]["accepted"], true);
    let completed = server.wait_for_method("turn/completed");
    assert_eq!(completed["params"]["turn"]["id"], turn);
    assert_eq!(completed["params"]["turn"]["status"], "completed");
    assert_eq!(
        completed["params"].get("fileChangesCapture"),
        Some(&Value::Null),
        "{completed}"
    );
    server.send(json!({"jsonrpc":"2.0","id":6,"method":"widget/read","params":bound}));
    let read = server.response(6);
    assert_eq!(read["result"]["widget"], reference, "{read}");
    assert_eq!(
        read["result"]["renderObservation"]["status"], "rendered",
        "{read}"
    );

    let record_name = format!(
        "{}.{}.json",
        reference["widgetId"].as_str().unwrap(),
        reference["revision"].as_u64().unwrap()
    );
    let persisted =
        find_named_file(&config, &record_name).expect("widget record in the owned profile");
    assert!(
        !std::fs::canonicalize(&persisted)
            .unwrap()
            .starts_with(std::fs::canonicalize(&workspace).unwrap())
    );
    let record: Value = serde_json::from_slice(&std::fs::read(persisted).unwrap()).unwrap();
    assert_eq!(record["source"], SOURCE);
    assert_eq!(
        std::fs::read(user_file).unwrap(),
        b"original workspace contents\n"
    );
    assert_eq!(std::fs::read_dir(&workspace).unwrap().count(), 1);
    server.shutdown();
    drop(fixture_owner);
    provider.join().unwrap();
    assert_eq!(fixture_call_count(&calls), 2);
}
