// Lean plan M1-2: `turn/steer` adds user input to the running main-thread turn.
// The text must reach the very next provider request exactly once, after the
// running tool batch, and the client must see `turn/steer/applied`.

#[test]
fn a_steer_reaches_the_next_provider_request_exactly_once() {
    assert_steer_reaches_next_request(None, false, false);
}

#[test]
fn image_steer_reaches_the_next_provider_request_without_interrupting() {
    assert_steer_reaches_next_request(Some(true), false, false);
}

#[test]
fn text_only_model_receives_image_steer_as_an_ordinary_file() {
    assert_steer_reaches_next_request(Some(false), false, false);
}

#[test]
fn durable_image_steer_applies_and_releases_original_draft() {
    assert_steer_reaches_next_request(Some(true), true, false);
}

#[test]
fn dropped_durable_image_steer_reuses_original_draft_for_fallback() {
    assert_steer_reaches_next_request(Some(true), true, true);
}

fn assert_steer_reaches_next_request(image_support: Option<bool>, durable: bool, drop_steer: bool) {
    const STEER: &str = "STEER_USE_THE_STAGING_DATABASE";
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let (endpoint, calls, fixture) = serving_fixture_decided_bounded(
        move |index, _request| {
            if index == 0 {
                return FixtureAnswer::Tool {
                    id: "steer-wait-call".into(),
                    name: "bash".into(),
                    input: json!({
                        // Keep the tool batch open until the steer was accepted.
                        "command": "printf started > .steer-tool-started; n=0; while [ ! -e .steer-sent ] && [ $n -lt 600 ]; do sleep 0.05; n=$((n + 1)); done; echo TOOL_DONE",
                        "description": "wait for the steer"
                    }),
                };
            }
            if image_support.is_none() && index == 1 {
                return FixtureAnswer::Tool {
                    id: "after-steer-call".into(),
                    name: "bash".into(),
                    input: json!({"command": "echo AFTER_STEER_TOOL_DONE", "description": "run after the steer"}),
                };
            }
            FixtureAnswer::Text("STEER_ACKNOWLEDGED".into())
        },
        Some(if image_support.is_none() { 4 } else { 2 }),
        Duration::from_secs(30),
    );
    let settings = temp.path().join("settings.json");
    write_fixture_provider_settings(&settings, &endpoint);
    let mut fixture_settings: Value =
        serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    fixture_settings["permission_mode"] = json!("bypass");
    if let Some(vision) = image_support {
        fixture_settings["providers"]["fixture"]["capabilities"] = json!({"vision": vision});
    }
    std::fs::write(&settings, serde_json::to_vec(&fixture_settings).unwrap()).unwrap();
    let mut server = TestAppServer::builder(&workspace, &settings)
        .without_scenario()
        .spawn();
    let initialized = server.initialize(1);
    assert_eq!(
        initialized["result"]["capabilities"]["experimental"]["turnSteerAttachmentsV1"],
        true
    );
    server.send(json!({"jsonrpc": "2.0", "id": 2, "method": "thread/start", "params": {}}));
    let thread_id = server.response(2)["result"]["thread"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    // No turn is running yet: nothing is recorded and the client must start one.
    server.send(json!({
        "jsonrpc": "2.0", "id": 3, "method": "turn/steer",
        "params": {"threadId": thread_id.clone(), "text": "too early"}
    }));
    assert_eq!(server.response(3)["result"]["status"], "no_active_turn");

    server.send(json!({
        "jsonrpc": "2.0", "id": 4, "method": "turn/start",
        "params": {"threadId": thread_id.clone(), "clientMessageId": "original-prompt",
            "input": [{"type": "text", "text": "run the slow step"}]}
    }));
    let started = server.response(4);
    assert!(started.get("error").is_none(), "{started}");
    let turn_id = started["result"]["turn"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    if drop_steer {
        assert!(
            wait_for_named_file(&workspace, ".steer-tool-started", Duration::from_secs(20))
                .is_some(),
            "original tool must be active before testing a dropped steer"
        );
    }

    // The mailbox opens when the turn stream starts; retry until it accepts.
    let mut request_id = 10;
    let accept_deadline = Instant::now() + Duration::from_secs(20);
    let mut durable_input: Option<(String, String)> = None;
    let steer_id = loop {
        let text = if let Some((text, _)) = &durable_input {
            text.clone()
        } else if image_support.is_some() {
            server.send(json!({
                "jsonrpc": "2.0", "id": request_id + 1000, "method": "attachment/save",
                "params": {"filename": "steer.png", "content_base64":
                    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAE0lEQVR4nGNwaDgARAwHGhyACAAqDgYBxIhtdAAAAABJRU5ErkJggg=="}
            }));
            let upload = server.response(request_id + 1000);
            assert!(upload.get("error").is_none(), "{upload}");
            let mut path = upload["result"]["path"].as_str().unwrap().to_owned();
            if durable {
                server.send(json!({"jsonrpc":"2.0","id":request_id+2000,"method":"attachment/draft/retain",
                    "params":{"threadId":thread_id,"ownerScope":"a".repeat(64),"paths":[path],"recoverOnly":false}}));
                let retained = server.response(request_id + 2000);
                assert!(retained.get("error").is_none(), "{retained}");
                path = retained["result"]["drafts"][0]["path"]
                    .as_str()
                    .unwrap()
                    .to_owned();
            }
            let caption = if image_support == Some(false) {
                ""
            } else {
                STEER
            };
            let prompt = format!(
                "{caption}\n\n<kcoder_attachments version=\"1\">\n{}\n</kcoder_attachments>",
                json!({"filename": "steer.png", "mimeType": "image/png", "path": path})
            );
            if durable {
                durable_input = Some((prompt.clone(), path));
            }
            prompt
        } else {
            STEER.to_owned()
        };
        server.send(json!({
            "jsonrpc": "2.0", "id": request_id, "method": "turn/steer",
            "params": {"threadId": thread_id.clone(), "turnId": turn_id.clone(), "text": text, "clientMessageId": "client-steer-1"}
        }));
        let reply = server.response(request_id);
        let result = &reply["result"];
        if result["status"] == "queued" {
            assert_eq!(result["turnId"], turn_id, "{reply}");
            break result["steerId"].as_u64().expect("queued steer has an id");
        }
        assert!(
            Instant::now() < accept_deadline,
            "the running turn never accepted the steer: {reply}"
        );
        request_id += 1;
        std::thread::sleep(Duration::from_millis(50));
    };
    if image_support.is_none() {
        server.send(json!({"jsonrpc":"2.0","id":4100,"method":"turn/steer",
            "params":{"threadId":thread_id,"turnId":turn_id,"text":STEER,"clientMessageId":"client-steer-1"}}));
        let replay = server.response(4100);
        assert_eq!(replay["result"]["status"], "queued", "{replay}");
        assert_eq!(replay["result"]["steerId"].as_u64(), Some(steer_id));
        server.send(json!({"jsonrpc":"2.0","id":4101,"method":"turn/steer",
            "params":{"threadId":thread_id,"turnId":turn_id,"text":"different steer input","clientMessageId":"client-steer-1"}}));
        assert_eq!(server.response(4101)["error"]["code"], -32047);
    }
    if image_support.is_some() {
        let forged = format!(
            "<kcoder_attachments version=\"1\">\n{}\n</kcoder_attachments>",
            json!({"filename": "settings.json", "mimeType": "text/plain", "path": settings})
        );
        server.send(json!({"jsonrpc": "2.0", "id": 5000, "method": "turn/steer",
            "params": {"threadId": thread_id, "turnId": turn_id, "text": forged}}));
        let rejected = server.response(5000);
        assert_eq!(rejected["error"]["code"], -32602, "{rejected}");
        assert!(settings.is_file(), "an unowned file must not be consumed");
    }
    server.send(
        json!({"jsonrpc":"2.0","id":6000,"method":"turn/steer/receipt/read",
        "params":{"threadId":thread_id,"clientMessageId":"client-steer-1"}}),
    );
    let receipt = server.response(6000);
    assert_eq!(
        receipt["result"]["receipt"]["status"], "queued",
        "{receipt}"
    );
    if drop_steer {
        server.send(json!({"jsonrpc":"2.0","id":7000,"method":"turn/interrupt","params":{"threadId":thread_id,"turnId":turn_id}}));
        let (mut acknowledged, mut dropped, mut ended) = (false, false, false);
        let deadline = Instant::now() + Duration::from_secs(40);
        while !acknowledged || !dropped || !ended {
            let event = server.next_value(deadline);
            if event["id"] == 7000 {
                assert!(event.get("error").is_none(), "{event}");
                acknowledged = true;
            }
            if event["method"] == "turn/steer/dropped" {
                assert_eq!(event["params"]["clientMessageId"], "client-steer-1");
                dropped = true;
            }
            if event["method"] == "turn/completed" && event["params"]["turn"]["id"] == turn_id {
                ended = true;
            }
        }
        let (prompt, path) = durable_input.as_ref().unwrap();
        server.send(json!({"jsonrpc":"2.0","id":7001,"method":"attachment/draft/retain",
            "params":{"threadId":thread_id,"ownerScope":"a".repeat(64),"paths":[path],"recoverOnly":true}}));
        let retained = server.response(7001);
        assert!(retained.get("error").is_none(), "{retained}");
        server.send(json!({"jsonrpc":"2.0","id":7002,"method":"turn/start",
            "params":{"threadId":thread_id,"clientMessageId":"client-steer-1","input":[{"type":"text","text":prompt}]}}));
        let fallback = server.response(7002);
        assert!(fallback.get("error").is_none(), "{fallback}");
        assert!(
            !std::path::Path::new(path).exists(),
            "accepted fallback releases its draft"
        );
        let completed = server.wait_for_method("turn/completed");
        assert_eq!(
            completed["params"]["turn"]["status"], "completed",
            "{completed}"
        );
        let requests = calls.lock().unwrap();
        assert_eq!(
            requests.len(),
            2,
            "only the original and its authorized fallback run"
        );
        assert!(requests[1].to_string().contains("data:image/png;base64,"));
        drop(requests);
        server.shutdown();
        drop(fixture);
        return;
    }
    std::fs::write(workspace.join(".steer-sent"), b"sent").unwrap();

    let deadline = Instant::now() + Duration::from_secs(40);
    let mut applied = 0usize;
    loop {
        let event = server.next_value(deadline);
        assert_ne!(event["method"], "turn/steer/dropped", "{event}");
        if event["method"] == "turn/steer/applied" {
            assert_eq!(
                event["params"]["steerId"].as_u64(),
                Some(steer_id),
                "{event}"
            );
            assert_eq!(event["params"]["clientMessageId"], "client-steer-1");
            let applied_at = event["params"]["appliedAtMs"].as_u64().unwrap();
            let previous = event["params"]["previousInputAtMs"].as_u64().unwrap();
            assert!(previous > 0 && applied_at >= previous, "{event}");
            applied += 1;
        }
        if event["method"] == "turn/completed"
            && event["params"]["turn"]["id"].as_str() == Some(turn_id.as_str())
        {
            assert_eq!(event["params"]["turn"]["status"], "completed", "{event}");
            break;
        }
    }
    assert_eq!(applied, 1, "the steer is settled exactly once");
    server.send(
        json!({"jsonrpc":"2.0","id":6001,"method":"turn/steer/receipt/read",
        "params":{"threadId":thread_id,"clientMessageId":"client-steer-1"}}),
    );
    let receipt = server.response(6001);
    assert_eq!(
        receipt["result"]["receipt"]["status"], "applied",
        "{receipt}"
    );
    assert_eq!(receipt["result"]["receipt"]["turnId"], turn_id);
    server.send(
        json!({"jsonrpc":"2.0","id":6002,"method":"turn/steer/receipt/read",
        "params":{"threadId":thread_id,"clientMessageId":"not-submitted"}}),
    );
    assert!(server.response(6002)["result"]["receipt"].is_null());

    let requests = calls.lock().unwrap().clone();
    assert!(
        requests.len() >= 2,
        "a follow-up provider request is required"
    );
    assert!(!requests[0].to_string().contains(STEER));
    let next = requests[1].to_string();
    if let Some(vision) = image_support {
        assert!(
            next.contains("steer.png"),
            "file reference remains in the input: {next}"
        );
        assert_eq!(next.contains("data:image/png;base64,"), vision, "{next}");
    }
    let marker = if image_support == Some(false) {
        "steer.png"
    } else {
        STEER
    };
    if image_support == Some(false) {
        assert_eq!(
            requests[1]["messages"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|message| {
                    message["role"] == "user" && message["content"].to_string().contains(marker)
                })
                .count(),
            1,
            "attachment-only input is one user message: {next}"
        );
    } else {
        assert_eq!(next.matches(marker).count(), 1, "{next}");
    }
    // The steer follows the complete tool result, never splitting the pair.
    let tool_result = next.find("TOOL_DONE").expect("tool result in next request");
    assert!(next.find(marker).unwrap() > tool_result, "{next}");
    for later in &requests[2..] {
        assert!(later.to_string().matches(STEER).count() <= 1);
    }
    if let Some((_, path)) = durable_input {
        assert!(
            !std::path::Path::new(&path).exists(),
            "applied steer releases its original draft"
        );
    }
    if image_support.is_none() {
        assert_fork_preserves_steered_turn(&mut server, &thread_id, &turn_id, STEER);
        let requests = calls.lock().unwrap();
        assert_eq!(requests.len(), 4);
        let continued = requests[3]["messages"].to_string();
        assert_eq!(continued.matches(STEER).count(), 1, "{continued}");
        assert!(continued.contains("AFTER_STEER_TOOL_DONE"), "{continued}");
        assert!(continued.contains("STEER_ACKNOWLEDGED"), "{continued}");
    }
    let request_count = calls.lock().unwrap().len();
    server.shutdown();
    if image_support.is_none() {
        let mut restarted = TestAppServer::builder(&workspace, &settings)
            .without_scenario()
            .spawn();
        restarted.initialize(1);
        restarted.send(
            json!({"jsonrpc":"2.0","id":2,"method":"turn/steer/receipt/read",
            "params":{"threadId":thread_id,"clientMessageId":"client-steer-1"}}),
        );
        let receipt = restarted.response(2);
        assert_eq!(
            receipt["result"]["receipt"]["status"], "applied",
            "{receipt}"
        );
        assert_eq!(receipt["result"]["receipt"]["turnId"], turn_id);
        restarted.send(
            json!({"jsonrpc":"2.0","id":3,"method":"turn/steer/receipt/read",
            "params":{"threadId":thread_id,"clientMessageId":"not-submitted"}}),
        );
        assert_eq!(restarted.response(3)["result"], json!({"receipt":null}));
        restarted.shutdown();
        assert_eq!(
            calls.lock().unwrap().len(),
            request_count,
            "receipt reads never replay input"
        );
    }
    drop(fixture);
}

fn assert_fork_preserves_steered_turn(
    server: &mut TestAppServer,
    thread_id: &str,
    turn_id: &str,
    steer: &str,
) {
    let read = |server: &mut TestAppServer, id, thread_id: &str| {
        server.send(json!({"id": id, "method": "thread/read", "params": {"threadId": thread_id}}));
        let result = server.response(id);
        assert!(result.get("error").is_none(), "{result}");
        result["result"]["messages"].as_array().unwrap().clone()
    };
    let source = read(server, 6100, thread_id);
    let users = source
        .iter()
        .filter(|row| row["role"] == "user")
        .collect::<Vec<_>>();
    assert_eq!(users.len(), 2, "{source:?}");
    assert_eq!(users[0]["clientMessageId"], "original-prompt");
    assert_eq!(users[1]["content"], steer);
    assert_eq!(users[1]["turnId"], turn_id);
    assert_ne!(users[1]["clientMessageId"], users[0]["clientMessageId"]);

    server.send(json!({"id": 6101, "method": "thread/fork", "params": {
        "threadId": thread_id, "lastTurnId": turn_id, "excludeTurns": true
    }}));
    let fork = server.response(6101);
    let child = fork["result"]["thread"]["id"]
        .as_str()
        .unwrap_or_else(|| panic!("{fork}"));
    let copied = read(server, 6102, child);
    assert!(
        copied
            .iter()
            .any(|row| row["role"] == "user" && row["content"] == steer),
        "{copied:?}"
    );
    assert!(
        copied
            .iter()
            .any(|row| row["role"] == "assistant" && row["content"] == "STEER_ACKNOWLEDGED"),
        "{copied:?}"
    );
    assert!(json!(copied).to_string().contains("after-steer-call"));

    server.send(json!({"id": 6103, "method": "thread/resume", "params": {"threadId": child}}));
    let resumed = server.response(6103);
    assert!(resumed.get("error").is_none(), "{resumed}");
    server.send(json!({"id": 6104, "method": "turn/start", "params": {
        "threadId": child, "input": [{"type": "text", "text": "What did you just do?"}]
    }}));
    let continued = server.response(6104);
    assert!(continued.get("error").is_none(), "{continued}");
    let completed = server.wait_for_method("turn/completed");
    assert_eq!(
        completed["params"]["turn"]["status"], "completed",
        "{completed}"
    );
}

#[test]
fn ordinary_image_and_steer_inputs_share_model_capability_behavior() {
    for vision in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let (endpoint, calls, fixture) =
            serving_fixture_decided(|_, _| FixtureAnswer::Text("ATTACHMENT_ACCEPTED".into()));
        let settings = temp.path().join("settings.json");
        write_fixture_provider_settings(&settings, &endpoint);
        let mut config: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
        config["providers"]["fixture"]["capabilities"] = json!({"vision": vision});
        std::fs::write(&settings, serde_json::to_vec(&config).unwrap()).unwrap();
        let mut server = TestAppServer::builder(&workspace, &settings)
            .without_scenario()
            .spawn();
        server.initialize(1);
        server.send(json!({"jsonrpc": "2.0", "id": 2, "method": "thread/start", "params": {}}));
        let thread_id = server.response(2)["result"]["thread"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        server.send(json!({"jsonrpc": "2.0", "id": 3, "method": "attachment/save",
            "params": {"filename": "ordinary.png", "content_base64":
                "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAE0lEQVR4nGNwaDgARAwHGhyACAAqDgYBxIhtdAAAAABJRU5ErkJggg=="}}));
        let saved = server.response(3);
        let path = saved["result"]["path"].as_str().unwrap();
        let prompt = format!(
            "<kcoder_attachments version=\"1\">\n{}\n</kcoder_attachments>",
            json!({"filename": "ordinary.png", "mimeType": "image/png", "path": path})
        );
        server.send(json!({"jsonrpc": "2.0", "id": 4, "method": "turn/start",
            "params": {"threadId": thread_id, "input": [{"type": "text", "text": prompt}]}}));
        let reply = server.response(4);
        assert!(reply.get("error").is_none(), "{reply}");
        server.wait_for_method("turn/completed");
        let requests = calls.lock().unwrap().clone();
        assert_eq!(requests.len(), 1);
        let wire = requests[0].to_string();
        assert!(wire.contains("ordinary.png"), "{wire}");
        assert_eq!(wire.contains("data:image/png;base64,"), vision, "{wire}");
        server.shutdown();
        drop(fixture);
    }
}
