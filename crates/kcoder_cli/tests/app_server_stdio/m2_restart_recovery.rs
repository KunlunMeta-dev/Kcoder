// Lean plan M2 demo: a goal survives a real process kill.
//
// 1. A goal is set; the model starts a background test run, then a slow
//    foreground step. The app-server process is killed during that step.
// 2. After a restart the goal is still active, and the killed turn reads back
//    as `unknown`: neither failed nor completed, since its last tool call may
//    or may not have run. Nothing runs on its own and no tool is replayed.
// 3. The next request carries one recovery notice naming the interrupted turn
//    and background task, asking the model to check before redoing anything.
// 4. A second restart does not add the notice again.

fn m2_answer(index: usize, request: &Value) -> FixtureAnswer {
    if request.to_string().contains("<recovery_notice") {
        return FixtureAnswer::Text("RECOVERED".into());
    }
    match index {
        0 => FixtureAnswer::Tool {
            id: "m2-tests".into(),
            name: "bash".into(),
            input: json!({
                "command": "sleep 120",
                "description": "run the long test suite",
                "run_in_background": true
            }),
        },
        1 => FixtureAnswer::Tool {
            id: "m2-step".into(),
            name: "bash".into(),
            input: json!({
                "command": "echo run >> .step-count; sleep 120",
                "description": "slow migration step"
            }),
        },
        _ => FixtureAnswer::Text("AFTER".into()),
    }
}

fn m2_read_and_wait(socket: &mut std::net::TcpStream) {
    let calls = [
        (
            "m2-read",
            "read",
            json!({"file_path":"m2-evidence.txt","format":"raw"}),
        ),
        (
            "m2-step",
            "bash",
            json!({"command":"echo run >> .step-count; sleep 120","description":"slow migration step"}),
        ),
    ];
    let tool_calls = calls
        .iter()
        .enumerate()
        .map(|(index, (id, name, input))| {
            json!({
                "index":index,"id":id,"type":"function",
                "function":{"name":name,"arguments":input.to_string()}
            })
        })
        .collect::<Vec<_>>();
    let delta = json!({"choices":[{"index":0,"delta":{"role":"assistant","tool_calls":tool_calls},"finish_reason":null}]});
    let stop = json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]});
    let body = format!("data: {delta}\n\ndata: {stop}\n\ndata: [DONE]\n\n");
    write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
}

fn m2_server(workspace: &std::path::Path, settings: &std::path::Path) -> TestAppServer {
    let mut server = TestAppServer::builder(workspace, settings)
        .without_scenario()
        .spawn();
    server.initialize(1);
    server
}

#[test]
fn m2_demo_a_killed_goal_turn_reads_back_interrupted_and_recovers_once() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let (endpoint, calls, fixture) =
        serving_fixture_decided_bounded(m2_answer, None, Duration::from_secs(60));
    let settings = temp.path().join("settings.json");
    write_fixture_provider_settings(&settings, &endpoint);
    let mut value: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    value["permission_mode"] = json!("bypass");
    std::fs::write(&settings, serde_json::to_vec(&value).unwrap()).unwrap();

    let mut server = m2_server(&workspace, &settings);
    server.send(json!({"jsonrpc": "2.0", "id": 2, "method": "thread/start", "params": {}}));
    let thread_id = server.response(2)["result"]["thread"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    server.send(json!({
        "jsonrpc": "2.0", "id": 3, "method": "thread/goal/set",
        "params": {"threadId": thread_id.clone(), "objective": "Migrate the schema"}
    }));
    assert!(server.response(3).get("error").is_none());
    server.send(json!({
        "jsonrpc": "2.0", "id": 4, "method": "turn/start",
        "params": {"threadId": thread_id.clone(), "clientMessageId": "m2-first",
            "input": [{"type": "text", "text": "migrate the schema"}]}
    }));
    let accepted = server.response(4);
    assert!(accepted.get("error").is_none());
    let attempt_id = accepted["result"]["turn"]["attemptId"].as_str().unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    while !workspace.join(".step-count").exists() {
        assert!(Instant::now() < deadline, "the slow step never started");
        let _ = server.rx.recv_timeout(Duration::from_millis(50));
    }
    // A real crash: no shutdown, no terminal record.
    server.child.kill().unwrap();
    let _ = server.child.wait();
    let calls_before_restart = calls.lock().unwrap().len();
    assert_eq!(calls_before_restart, 2);

    let mut server = m2_server(&workspace, &settings);
    server.send(json!({
        "jsonrpc": "2.0", "id": 5, "method": "thread/resume",
        "params": {"threadId": thread_id.clone()}
    }));
    let resumed = server.response(5);
    assert!(resumed.get("error").is_none(), "{resumed}");
    assert_eq!(
        resumed["result"]["interruptedTurnRecoveryV1"],
        json!({"turnId":"turn-1","attemptId":attempt_id,"reason":"resultUnconfirmed"}),
        "{resumed}"
    );
    server.send(json!({
        "jsonrpc": "2.0", "id": 6, "method": "turn/receipt/read",
        "params": {"threadId": thread_id.clone(), "clientMessageId": "m2-first"}
    }));
    let receipt = server.response(6);
    assert_eq!(
        receipt["result"]["receipt"]["status"], "unknown",
        "{receipt}"
    );
    server.send(json!({
        "jsonrpc": "2.0", "id": 7, "method": "thread/goal/get",
        "params": {"threadId": thread_id.clone()}
    }));
    assert_eq!(server.response(7)["result"]["goal"]["status"], "active");
    // Nothing runs by itself after the restart: no provider call, no replay.
    let quiet = Instant::now() + Duration::from_secs(3);
    while Instant::now() < quiet {
        let _ = server.rx.recv_timeout(Duration::from_millis(50));
    }
    assert_eq!(calls.lock().unwrap().len(), calls_before_restart);

    server.send(json!({
        "jsonrpc": "2.0", "id": 8, "method": "turn/start",
        "params": {"threadId": thread_id.clone(), "input": [{"type": "text", "text": "continue"}]}
    }));
    assert!(server.response(8).get("error").is_none());
    server.wait_for_method("turn/completed");
    let next = calls.lock().unwrap()[calls_before_restart].to_string();
    assert_eq!(next.matches("<recovery_notice").count(), 1, "{next}");
    assert!(
        next.contains("Interrupted turn turn-1 (outcome unknown"),
        "{next}"
    );
    assert!(next.contains("run the long test suite"), "{next}");
    assert!(next.contains("Do not repeat an external action"), "{next}");
    server.shutdown();

    // A second restart neither repeats the notice nor reruns the step.
    let mut server = m2_server(&workspace, &settings);
    server.send(json!({
        "jsonrpc": "2.0", "id": 9, "method": "thread/resume",
        "params": {"threadId": thread_id.clone()}
    }));
    let resumed = server.response(9);
    assert!(resumed.get("error").is_none());
    assert!(resumed["result"].get("interruptedTurnRecoveryV1").is_none());
    server.send(json!({
        "jsonrpc": "2.0", "id": 10, "method": "turn/start",
        "params": {"threadId": thread_id.clone(), "input": [{"type": "text", "text": "status?"}]}
    }));
    assert!(server.response(10).get("error").is_none());
    server.wait_for_method("turn/completed");
    let last = calls.lock().unwrap().last().unwrap().to_string();
    assert_eq!(last.matches("<recovery_notice").count(), 1, "{last}");
    let step_runs = std::fs::read_to_string(workspace.join(".step-count")).unwrap();
    assert_eq!(
        step_runs.lines().count(),
        1,
        "the interrupted step was replayed"
    );
    server.shutdown();
    drop(fixture);
}

#[test]
fn only_host_shutdown_offers_recovery_for_a_settled_interruption() {
    for user_interrupt in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::write(
            workspace.join("m2-evidence.txt"),
            "actual verified read output",
        )
        .unwrap();
        let (endpoint, calls, fixture) = serving_fixture_decided_bounded(
            |index, request| match index {
                1 => FixtureAnswer::Custom(m2_read_and_wait),
                _ => m2_answer(index, request),
            },
            None,
            Duration::from_secs(60),
        );
        let settings = temp.path().join("settings.json");
        write_fixture_provider_settings(&settings, &endpoint);
        let mut value: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
        value["permission_mode"] = json!("bypass");
        std::fs::write(&settings, serde_json::to_vec(&value).unwrap()).unwrap();

        let mut server = m2_server(&workspace, &settings);
        server.send(json!({"jsonrpc":"2.0","id":2,"method":"thread/start","params":{}}));
        let started = server.response(2);
        let thread = started["result"]["thread"]["id"].as_str().unwrap();
        server.send(
            json!({"jsonrpc":"2.0","id":3,"method":"turn/start","params":{
            "threadId":thread,"clientMessageId":"m2-ordinary",
            "input":[{"type":"text","text":"migrate the schema"}]}}),
        );
        let accepted = server.response(3);
        let original = &accepted["result"]["turn"];
        let turn = original["id"].as_str().unwrap();
        let attempt = original["attemptId"].as_str().unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        while !workspace.join(".step-count").exists() {
            assert!(Instant::now() < deadline, "the slow step never started");
            let _ = server.rx.recv_timeout(Duration::from_millis(50));
        }
        server.send(
            json!({"jsonrpc":"2.0","id":4,"method":"thread/resume","params":{"threadId":thread}}),
        );
        let live = server.response(4);
        assert!(live["result"].get("interruptedTurnRecoveryV1").is_none());
        if user_interrupt {
            server.send(
                json!({"jsonrpc":"2.0","id":5,"method":"turn/interrupt","params":{
                "threadId":thread,"turnId":turn}}),
            );
            assert_eq!(server.response(5)["result"]["interrupted"], true);
        } else {
            drop(server.stdin.take());
        }
        let settlement = server.wait_for_method("turn/completed");
        assert_eq!(settlement["params"]["turn"]["status"], "interrupted");
        server.shutdown_successfully();

        // The attempt journal remains authoritative if the derived outcome
        // file is unavailable on restart.
        let outcomes = find_dir(temp.path(), "turn-outcomes").unwrap();
        let filename = format!("{:x}.json", Sha256::digest(turn.as_bytes()));
        std::fs::remove_file(outcomes.join(filename)).unwrap();
        let mut restarted = m2_server(&workspace, &settings);
        restarted.send(
            json!({"jsonrpc":"2.0","id":6,"method":"thread/resume","params":{
            "threadId":thread,"history":{"limit":20}}}),
        );
        let resumed = restarted.response(6);
        assert!(resumed.get("error").is_none(), "{resumed}");
        let messages = resumed["result"]["history"]["page"]["messages"]
            .as_array()
            .unwrap();
        let blocks = || {
            messages
                .iter()
                .flat_map(|message| message["blocks"].as_array().into_iter().flatten())
        };
        let read = blocks()
            .find(|block| block["tool_use_id"] == "m2-read")
            .unwrap();
        assert_eq!(read["status"], "done", "{read}");
        assert_eq!(read["tool_output"], "actual verified read output", "{read}");
        let pending = blocks()
            .find(|block| block["tool_use_id"] == "m2-step")
            .unwrap();
        assert_eq!(pending["status"], "error", "{pending}");
        if user_interrupt {
            assert!(resumed["result"].get("interruptedTurnRecoveryV1").is_none());
        } else {
            assert_eq!(
                resumed["result"]["interruptedTurnRecoveryV1"],
                json!({"turnId":turn,"attemptId":attempt,"reason":"hostExit"}),
                "{resumed}"
            );
        }
        restarted.send(json!({
            "jsonrpc":"2.0","id":7,"method":"turn/receipt/read",
            "params":{"threadId":thread,"clientMessageId":"m2-ordinary"}
        }));
        let receipt = restarted.response(7);
        assert_eq!(
            receipt["result"]["receipt"],
            json!({"threadId":thread,"turnId":turn,"attemptId":attempt,"status":"interrupted"}),
            "{receipt}"
        );
        assert_eq!(
            calls.lock().unwrap().len(),
            2,
            "resume dispatched a request"
        );
        assert_eq!(
            std::fs::read_to_string(workspace.join(".step-count")).unwrap(),
            "run\n"
        );
        restarted.shutdown_successfully();
        drop(fixture);
    }
}
