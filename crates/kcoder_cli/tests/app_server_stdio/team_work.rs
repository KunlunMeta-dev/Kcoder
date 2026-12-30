//! Real clients must not create work or turn on controls by requesting them.
use super::*;

fn initialize(server: &mut TestAppServer) -> Value {
    initialize_with_executors(server, false)
}

fn initialize_with_executors(server: &mut TestAppServer, request_executors: bool) -> Value {
    let mut request = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
        "protocolVersion":"2026-07-27","clientInfo":{"name":"team-test","version":"1"},
        "capabilities":{"experimental":{"continuousWorkReadV1":true,
        "teamWorkReadV1":true,"teamWorkPlanV1":true,"teamWorkRunV1":true,
        "teamWorkPolicyV1":true,"teamWorkEventsV1":true,"teamWorkReviewV1":true,"teamWorkKnowledgeV1":true,"teamWorkSuggestV1":true}}
    }});
    if request_executors {
        for name in [
            "teamWorkExecutorV1",
            "teamWorkExecutionV1",
            "teamExecutorCodexV1",
            "teamExecutorClaudeV1",
        ] {
            request["params"]["capabilities"]["experimental"][name] = json!(true);
        }
    }
    server.send(request);
    server.response(1)
}

#[test]
fn team_work_old_host_is_read_only() {
    let dir = tempfile::tempdir().unwrap();
    let settings = dir.path().join("settings.json");
    write_test_settings(&settings);
    let mut server = TestAppServer::builder(dir.path(), &settings)
        .discard_stderr()
        .spawn();
    let initialized = initialize(&mut server);
    assert_ne!(
        initialized["result"]["capabilities"]["experimental"]["teamWorkRunV1"],
        true
    );
    for (id, method) in [
        (2, "team/plan/save"),
        (3, "team/start"),
        (4, "team/control"),
    ] {
        server.send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":{}}));
        let response = server.response(id);
        assert_eq!(response["error"]["code"], -32601, "{response}");
    }
    server.shutdown_successfully();
}

#[test]
#[cfg(any(target_os = "linux", windows))]
fn team_work_isolated_pilot_negotiates_and_rejects_unbound_work() {
    let dir = tempfile::tempdir().unwrap();
    let profile = dir.path().join("profile");
    kcoder_config::PrivateDirectory::open_or_create(&profile).unwrap();
    let settings = profile.join("settings.json");
    write_test_settings(&settings);
    let mut server = TestAppServer::builder(dir.path(), &settings)
        .config_dir(&profile)
        .env("KCODER_TEAM_PILOT", "1")
        .env("KCODER_TEAM_PILOT_PARENT", std::process::id().to_string())
        .discard_stderr()
        .spawn();
    let initialized = initialize(&mut server);
    assert_eq!(
        initialized["result"]["capabilities"]["experimental"]["teamWorkReadV1"], true,
        "{initialized}"
    );
    for capability in ["teamWorkEventsV1", "teamWorkPolicyV1"] {
        assert_eq!(
            initialized["result"]["capabilities"]["experimental"][capability],
            true
        );
    }
    assert_eq!(initialized["collectionScope"], "team");
    server.send(json!({"jsonrpc":"2.0","id":2,"method":"team/list","params":{"threadId":"missing","workId":"missing"}}));
    let response = server.response(2);
    assert!(response.get("error").is_some(), "{response}");
    assert_eq!(response["collectionScope"], "team");
    server.shutdown_successfully();
}

#[test]
#[cfg(any(target_os = "linux", windows))]
fn team_work_existing_threads_replay_review_and_restart() {
    let dir = tempfile::tempdir().unwrap();
    let profile = dir.path().join("profile");
    kcoder_config::PrivateDirectory::open_or_create(&profile).unwrap();
    let settings = profile.join("settings.json");
    write_test_settings(&settings);
    let mut cfg: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    cfg["history_enabled"] = json!(true);
    cfg["permission_mode"] = json!("bypass");
    cfg["goal_max_auto_continuations"] = json!(0);
    cfg["session_memory"] = json!({"enabled":false});
    std::fs::write(&settings, serde_json::to_vec(&cfg).unwrap()).unwrap();
    let start = || {
        let mut b = TestAppServer::builder(dir.path(), &settings)
            .config_dir(&profile)
            .scenario("goal-pro")
            .stream_delay_ms("1")
            .env("KCODER_TEAM_PILOT", "1")
            .env("KCODER_TEAM_PILOT_PARENT", std::process::id().to_string())
            .discard_stderr();
        b.training_mode = true;
        let mut s = b.spawn();
        let init = initialize(&mut s);
        assert_eq!(
            init["result"]["capabilities"]["experimental"]["teamWorkRunV1"],
            true
        );
        s
    };
    let mut s = start();
    let mut request_id = 1;
    let mut call = |s: &mut TestAppServer, method: &str, params: Value| {
        request_id += 1;
        s.send(json!({"id":request_id,"method":method,"params":params}));
        let r = s.response(request_id);
        assert!(r.get("error").is_none(), "{method}: {r}");
        r["result"].clone()
    };
    let mut bindings = vec![];
    for idx in 0..3 {
        let thread = call(&mut s, "thread/start", json!({}))["thread"]["id"].clone();
        call(
            &mut s,
            "turn/start",
            json!({"threadId":thread,"input":[{"type":"text","text":format!("continuous-work-fixture-request: case {idx}")}]}),
        );
        s.wait_for_method("turn/completed");
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let list = call(&mut s, "work/list", json!({}));
            if let Some(item) = list["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|i| i["threadId"] == thread)
            {
                bindings.push((thread, item["workId"].clone()));
                break;
            }
            assert!(Instant::now() < deadline, "{list}");
            std::thread::sleep(Duration::from_millis(80));
        }
    }
    let (thread, root) = &bindings[0];
    let save = json!({"threadId":thread,"workId":root,"title":"Compare evidence","requestId":"save",
       "nodes":[{"nodeId":"read","workId":bindings[1].1,"sourceThreadId":bindings[1].0,"dependsOn":[]},
       {"nodeId":"review","workId":bindings[2].1,"sourceThreadId":bindings[2].0,"dependsOn":["read"]}]});
    let mut proposed = save.clone();
    proposed["requestId"] = json!("suggest");
    proposed["nodes"][1]["dependsOn"] = json!([]);
    let proposal = call(&mut s, "team/plan/suggest", proposed);
    assert_eq!(proposal["nodes"], save["nodes"]);
    assert_eq!(
        call(
            &mut s,
            "team/list",
            json!({"threadId":thread,"workId":root})
        )["graphs"],
        json!([])
    );
    let saved = call(&mut s, "team/plan/save", save.clone());
    let event = s.wait_for_method("team/changed");
    assert_eq!(
        event["params"],
        json!({"threadId":thread,"workId":root,
        "graphId":saved["graph"]["graphId"],"graphRevision":1})
    );
    assert!(event.get("id").is_none());
    assert_eq!(call(&mut s, "team/plan/save", save), saved);
    let id = saved["graph"]["graphId"].clone();
    let reference = json!({"threadId":thread,"workId":root,"graphId":id});
    let start_req =
        json!({"threadId":thread,"workId":root,"graphId":id,"requestId":"start","graphRevision":1});
    let op = call(&mut s, "team/start", start_req.clone())["operation"].clone();
    assert_eq!(call(&mut s, "team/start", start_req)["operation"], op);
    let deadline = Instant::now() + Duration::from_secs(30);
    let graph = loop {
        let graph = call(&mut s, "team/read", reference.clone())["graph"].clone();
        if graph["state"] == "waiting_review" {
            break graph;
        }
        assert!(
            graph["state"] == "running" && Instant::now() < deadline,
            "{graph}"
        );
        std::thread::sleep(Duration::from_millis(100));
    };
    assert_eq!(graph["attempts"].as_array().unwrap().len(), 2);
    let result = call(&mut s, "team/result/read", reference.clone());
    assert_eq!(result["outputs"].as_array().unwrap().len(), 2);
    let review = json!({"threadId":thread,"workId":root,"graphId":id,"requestId":"review","action":"approve",
       "graphRevision":graph["graphRevision"],"resultId":graph["resultId"]});
    assert_eq!(
        call(&mut s, "team/review/record", review)["graph"]["state"],
        "completed"
    );
    let mut revision =
        call(&mut s, "team/read", reference.clone())["graph"]["graphRevision"].clone();
    for (action, count) in [("publish", 1), ("revoke", 0)] {
        let updated = call(
            &mut s,
            "team/knowledge/set",
            json!({"threadId":thread,"workId":root,"graphId":id,
            "graphRevision":revision,"requestId":action,"resultId":graph["resultId"],"nodeId":"read","action":action}),
        );
        revision = updated["graph"]["graphRevision"].clone();
        let shared = call(&mut s, "team/knowledge/read", reference.clone());
        assert_eq!(shared["outputs"].as_array().unwrap().len(), count);
    }
    s.shutdown_successfully();
    let mut reopened = start();
    assert_eq!(
        call(&mut reopened, "team/read", reference)["graph"]["state"],
        "completed"
    );
    reopened.shutdown_successfully();
}

#[test]
#[cfg(any(target_os = "linux", windows))]
fn team_work_unknown_or_unapproved_executor_does_not_fall_back_to_native() {
    for (executor, request_executors) in ["codex", "claude", "not-a-provider"]
        .into_iter()
        .flat_map(|name| [(name, false), (name, true)])
    {
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("profile");
        kcoder_config::PrivateDirectory::open_or_create(&profile).unwrap();
        let settings = profile.join("settings.json");
        write_test_settings(&settings);
        let mut server = TestAppServer::builder(dir.path(), &settings)
            .config_dir(&profile)
            .env("KCODER_TEAM_PILOT", "1")
            .env("KCODER_TEAM_PILOT_PARENT", std::process::id().to_string())
            .env("KCODER_TEAM_EXECUTOR", executor)
            .discard_stderr()
            .spawn();
        let reply = initialize_with_executors(&mut server, request_executors);
        let features = &reply["result"]["capabilities"]["experimental"];
        assert_eq!(features["teamWorkReadV1"], true, "{executor}");
        assert_eq!(features["teamWorkRunV1"], false, "{executor}");
        assert_eq!(features["teamWorkSuggestV1"], false, "{executor}");
        if request_executors {
            assert_eq!(features["teamWorkExecutorV1"], true, "{executor}");
            assert_eq!(features["teamWorkExecutionV1"], true, "{executor}");
            assert_eq!(features["teamExecutorCodexV1"], false, "{executor}");
            assert_eq!(features["teamExecutorClaudeV1"], false, "{executor}");
        }
        for (id, method) in [
            (2, "team/start"),
            (3, "team/retry"),
            (4, "team/plan/suggest"),
        ] {
            server.send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":{}}));
            assert_eq!(
                server.response(id)["error"]["code"],
                -32601,
                "{executor} {method}"
            );
        }
        server.shutdown_successfully();
    }
}

#[test]
#[cfg(any(target_os = "linux", windows))]
fn team_work_inherited_or_stale_pilot_flag_cannot_enroll_an_older_gateway() {
    for parent in ["", "0", "4294967295", "invalid"] {
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("profile");
        kcoder_config::PrivateDirectory::open_or_create(&profile).unwrap();
        let settings = profile.join("settings.json");
        write_test_settings(&settings);
        let mut server = TestAppServer::builder(dir.path(), &settings)
            .config_dir(&profile)
            .env("KCODER_TEAM_PILOT", "1")
            .env("KCODER_TEAM_PILOT_PARENT", parent)
            .discard_stderr()
            .spawn();
        let initialized = initialize(&mut server);
        let capabilities = &initialized["result"]["capabilities"]["experimental"];
        assert_eq!(capabilities["continuousWorkReadV1"], true);
        for cap in [
            "teamWorkReadV1",
            "teamWorkPlanV1",
            "teamWorkRunV1",
            "teamWorkReviewV1",
        ] {
            assert_ne!(capabilities[cap], true);
        }
        assert_eq!(initialized["collectionScope"], "team");
        server.send(json!({"jsonrpc":"2.0","id":2,"method":"team/start","params":{}}));
        assert_eq!(server.response(2)["error"]["code"], -32601);
        server.shutdown_successfully();
    }
}
