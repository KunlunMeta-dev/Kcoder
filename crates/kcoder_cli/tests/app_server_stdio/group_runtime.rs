use super::*;
use kcoder_app_protocol::method;
use std::ffi::OsStr;

fn call(server: &mut TestAppServer, id: i64, method: &str, params: Value) -> Value {
    server.send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}));
    server.response(id)
}

fn initialize(server: &mut TestAppServer) {
    let response = call(
        server,
        1,
        "initialize",
        json!({
            "protocolVersion":"2026-07-27",
            "clientInfo":{"name":"offline-native-group-stdio","version":"1"},
            "capabilities":{"experimental":{
                "integrationScopeV1":true,"groupChatSetupV1":true,"groupChatRuntimeV1":true,
                "groupChatEventsV1":true,"groupChatListV1":true,
                "groupChatCloseV1":true,"groupChatDeleteV1":true
            }}
        }),
    );
    assert_eq!(
        response["result"]["capabilities"]["experimental"]["groupChatRuntimeV1"], true,
        "{response}"
    );
    assert_eq!(
        response["result"]["capabilities"]["experimental"]["groupChatEventsV1"],
        true
    );
}

#[test]
fn group_stdio_closes_and_deletes_a_cold_room_after_its_provider_is_removed() {
    let (endpoint, requests, offline) = serving_fixture_decided_bounded(
        |_, _| FixtureAnswer::Text("Unexpected member request".into()),
        Some(1),
        Duration::from_secs(2),
    );
    let root = tempfile::tempdir().unwrap();
    let owned = kcoder_config::PrivateDirectory::open_existing(root.path()).unwrap();
    for name in ["profile", "workspace"] {
        owned.create_private_child(OsStr::new(name)).unwrap();
    }
    let profile = root.path().join("profile");
    let workspace = root.path().join("workspace");
    let settings = profile.join("settings.json");
    write_fixture_provider_settings(&settings, &endpoint);
    let mut document: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    document["group_chat"] = json!({"enabled":true});
    document["providers"]["fixture"]["discover_models"] = json!(false);
    let save = |document: &Value| {
        std::fs::write(&settings, serde_json::to_vec(document).unwrap()).unwrap();
    };
    save(&document);
    kcoder_config::FolderTrustStore::load(&profile)
        .trust(&workspace)
        .unwrap();
    let spawn = || {
        let mut builder = TestAppServer::builder(&workspace, &settings)
            .config_dir(&profile)
            .env("KCODER_HISTORY_DIR", profile.join("history"))
            .without_scenario()
            .discard_stderr();
        if let Some(binary) = std::env::var_os("KCODER_GROUP_RUNTIME_STDIO_BIN") {
            builder = builder.binary(std::path::Path::new(&binary));
        }
        let mut server = builder.spawn();
        initialize(&mut server);
        server
    };
    let mut first = spawn();
    let params = |request: &str| {
        json!({
            "clientRequestId": request, "draft": {
                "charter":{"topic":"Plan","goal":"Test room maintenance"},
                "members":[
                    {"displayName":"Alice","workMode":"kcoder","provider":"fixture","model":"fixture-model"},
                    {"displayName":"Bob","workMode":"kcoder","provider":"fixture","model":"fixture-model"}
                ],
                "author":0,"language":"en","budget":{"totalTokens":20000}
            }
        })
    };
    let created = call(
        &mut first,
        2,
        method::GROUP_CHAT_CREATE,
        params("stale-model-room"),
    );
    let original = &created["result"]["room"];
    let room_id = original["roomId"]
        .as_str()
        .unwrap_or_else(|| panic!("{created}"));
    let sequence = original["lastSequence"].as_u64().unwrap();
    let peer = call(
        &mut first,
        3,
        method::GROUP_CHAT_CREATE,
        params("unrelated-room"),
    );
    let peer_id = peer["result"]["room"]["roomId"]
        .as_str()
        .unwrap_or_else(|| panic!("{peer}"));
    first.shutdown();

    document["providers"] = json!({"replacement": document["providers"]["fixture"].clone()});
    document["active_provider"] = json!("replacement");
    save(&document);
    let mut recovered = spawn();
    let control = |sequence| json!({"roomId":room_id,"expectedSequence":sequence});
    let start = call(
        &mut recovered,
        2,
        method::GROUP_CHAT_START,
        control(sequence),
    );
    assert_eq!(
        start["error"]["message"], "GROUP_CHAT_MODEL_UNAVAILABLE",
        "{start}"
    );
    let stale = call(
        &mut recovered,
        3,
        method::GROUP_CHAT_CLOSE,
        control(sequence + 1),
    );
    assert_eq!(stale["error"]["message"], "GROUP_CHAT_STALE", "{stale}");
    let closed = call(
        &mut recovered,
        4,
        method::GROUP_CHAT_CLOSE,
        control(sequence),
    );
    assert_eq!(closed["result"]["room"]["phase"], "closed", "{closed}");
    assert_eq!(closed["result"]["room"]["roomId"], room_id, "{closed}");
    let closed_sequence = closed["result"]["room"]["lastSequence"].as_u64().unwrap();
    let deletion = json!({"roomId":room_id,"expectedSequence":closed_sequence,"confirmed":true});
    let deleted = call(
        &mut recovered,
        5,
        method::GROUP_CHAT_DELETE,
        deletion.clone(),
    );
    assert_eq!(deleted["result"]["roomId"], room_id, "{deleted}");
    let replayed = call(&mut recovered, 6, method::GROUP_CHAT_DELETE, deletion);
    assert_eq!(deleted["result"], replayed["result"], "{replayed}");
    let listed = call(&mut recovered, 7, method::GROUP_CHAT_LIST, json!({}));
    let ids: Vec<_> = listed["result"]["rooms"]
        .as_array()
        .unwrap()
        .iter()
        .map(|room| room["roomId"].as_str().unwrap())
        .collect();
    assert_eq!(ids, [peer_id], "{listed}");
    recovered.shutdown();
    drop(offline);
    assert_eq!(fixture_call_count(&requests), 0);
}

#[test]
fn group_stdio_missing_git_allows_only_a_workspace_without_repository_metadata() {
    for has_repository in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let owned = kcoder_config::PrivateDirectory::open_existing(root.path()).unwrap();
        for name in ["profile", "project", "empty-path"] {
            owned.create_private_child(OsStr::new(name)).unwrap();
        }
        let profile = root.path().join("profile");
        let project = root.path().join("project");
        let workspace = project.join("notes");
        kcoder_config::PrivateDirectory::open_existing(&project)
            .unwrap()
            .create_private_child(OsStr::new("notes"))
            .unwrap();
        if has_repository {
            let git_metadata = project.join(".git");
            std::fs::create_dir(&git_metadata).unwrap();
            std::fs::write(git_metadata.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        }
        let settings = profile.join("settings.json");
        // The start receipt does not need a model result. Keep its endpoint test-owned.
        let endpoint = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        write_fixture_provider_settings(
            &settings,
            &format!("http://{}", endpoint.local_addr().unwrap()),
        );
        let mut document: Value =
            serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
        document["group_chat"] = json!({"enabled":true});
        document["providers"]["fixture"]["discover_models"] = json!(false);
        std::fs::write(&settings, serde_json::to_vec(&document).unwrap()).unwrap();
        kcoder_config::FolderTrustStore::load(&profile)
            .trust(&workspace)
            .unwrap();
        let mut builder = TestAppServer::builder(&workspace, &settings)
            .config_dir(&profile)
            .env("KCODER_HISTORY_DIR", profile.join("history"))
            .env("PATH", root.path().join("empty-path"))
            .without_scenario()
            .discard_stderr();
        if let Some(binary) = std::env::var_os("KCODER_GROUP_RUNTIME_STDIO_BIN") {
            builder = builder.binary(std::path::Path::new(&binary));
        }
        let mut server = builder.spawn();
        initialize(&mut server);

        let params = json!({
            "clientRequestId":"owned-group-without-git",
            "draft":{
                "charter":{"topic":"Planning","goal":"Agree on next steps"},
                "members":[
                    {"displayName":"Architect","workMode":"kcoder","provider":"fixture","model":"fixture-model"},
                    {"displayName":"Reviewer","workMode":"kcoder","provider":"fixture","model":"fixture-model"}
                ],
                "author":0,"language":"en","budget":{"totalTokens":20000}
            }
        });
        let created = call(&mut server, 2, method::GROUP_CHAT_CREATE, params.clone());
        let listed = call(&mut server, 3, method::GROUP_CHAT_LIST, json!({}));
        let rooms = listed["result"]["rooms"]
            .as_array()
            .unwrap_or_else(|| panic!("{listed}"));
        if has_repository {
            assert_eq!(created["error"]["code"], -32000, "{created}");
            assert_eq!(
                created["error"]["message"], "GROUP_CHAT_GIT_UNAVAILABLE",
                "{created}"
            );
            assert!(rooms.is_empty(), "{listed}");
        } else {
            let room = &created["result"]["room"];
            let room_id = room["roomId"]
                .as_str()
                .unwrap_or_else(|| panic!("{created}"));
            assert_eq!(room["baseline"]["kind"], "no_repository", "{created}");
            assert_eq!(rooms.len(), 1, "{listed}");
            assert_eq!(rooms[0]["roomId"], room_id);
            let replayed = call(&mut server, 4, method::GROUP_CHAT_CREATE, params);
            assert_eq!(replayed["result"]["room"]["roomId"], room_id, "{replayed}");
            let started = call(
                &mut server,
                5,
                method::GROUP_CHAT_START,
                json!({"roomId":room_id,"expectedSequence":1}),
            );
            assert_eq!(started["result"]["room"]["phase"], "proposing", "{started}");
        }
        server.shutdown();
    }
}

fn chair_opening(request: &Value) -> FixtureAnswer {
    assert!(request.get("tools").is_none());
    FixtureAnswer::Text("I will clarify the goal before inviting each proposal.".into())
}

fn proposal_started(event: &&Value) -> bool {
    event["kind"] == "CallStarted" && event["payload"]["purpose"]["type"] == "proposal"
}

#[test]
fn group_runtime_stdio_uses_the_real_private_provider_and_recovers_the_paused_room() {
    let (endpoint, requests, offline) = serving_fixture_decided_bounded(
        |index, request| {
            assert_eq!(request["model"], "fixture-model");
            if index == 0 {
                return chair_opening(request);
            }
            assert!(
                request["tools"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|tool| tool["function"]["name"] == "SubmitProposal")
            );
            if index < 3 {
                assert!(
                    request["tools"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|tool| tool["function"]["name"] == "read")
                );
                FixtureAnswer::Tool {
                    id: format!("group-workspace-read-{index}"),
                    name: "read".into(),
                    input: json!({"file_path":"input.txt"}),
                }
            } else {
                FixtureAnswer::Custom(slow_partial_stream_first_call)
            }
        },
        Some(4),
        Duration::from_secs(3),
    );
    let root = tempfile::tempdir().unwrap();
    let owned = kcoder_config::PrivateDirectory::open_existing(root.path()).unwrap();
    owned.create_private_child(OsStr::new("profile")).unwrap();
    owned.create_private_child(OsStr::new("workspace")).unwrap();
    let profile = root.path().join("profile");
    let workspace = root.path().join("workspace");
    std::fs::write(workspace.join("input.txt"), "owned-group-read-canary").unwrap();
    let histories = profile.join("history");
    let settings = profile.join("settings.json");
    write_fixture_provider_settings(&settings, &endpoint);
    let mut document: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    document["group_chat"] = json!({"enabled":true});
    document["providers"]["fixture"]["discover_models"] = json!(false);
    std::fs::write(&settings, serde_json::to_vec(&document).unwrap()).unwrap();
    kcoder_config::FolderTrustStore::load(&profile)
        .trust(&workspace)
        .unwrap();
    let executable =
        std::env::var_os("KCODER_GROUP_RUNTIME_STDIO_BIN").map(std::path::PathBuf::from);
    let spawn = || {
        let mut builder = TestAppServer::builder(&workspace, &settings)
            .config_dir(&profile)
            .env("KCODER_HISTORY_DIR", &histories)
            .without_scenario()
            .discard_stderr();
        if let Some(path) = executable.as_deref() {
            builder = builder.binary(path);
        }
        builder.spawn()
    };
    let mut first = spawn();
    initialize(&mut first);
    let created = call(
        &mut first,
        2,
        method::GROUP_CHAT_CREATE,
        json!({
            "clientRequestId":"native-stdio-room", "draft":{
                "charter":{"topic":"Storage","goal":"Compare recovery approaches"},
                "members":[
                    {"displayName":"Architect","workMode":"kcoder","provider":"fixture","model":"fixture-model"},
                    {"displayName":"Reviewer","workMode":"kcoder","provider":"fixture","model":"fixture-model"}
                ],
                "author":0,"language":"en","budget":{"totalTokens":200000}
            }
        }),
    );
    let room = created["result"]["room"]["roomId"]
        .as_str()
        .unwrap_or_else(|| panic!("{created}"));
    let started = call(
        &mut first,
        3,
        method::GROUP_CHAT_START,
        json!({"roomId":room,"expectedSequence":1}),
    );
    assert_eq!(started["result"]["room"]["phase"], "proposing", "{started}");
    let mut id = 3;
    let deadline = Instant::now() + Duration::from_secs(6);
    let expected = loop {
        id += 1;
        let page = call(
            &mut first,
            id,
            method::GROUP_CHAT_READ,
            json!({"roomId":room}),
        );
        let result = &page["result"];
        let calls = result["events"]
            .as_array()
            .unwrap_or_else(|| panic!("{page}"))
            .iter()
            .filter(proposal_started)
            .count();
        if calls == 2 && fixture_call_count(&requests) == 4 {
            break result["room"]["lastSequence"].as_u64().unwrap();
        }
        assert!(
            Instant::now() < deadline,
            "real group Provider was not reached: {page}"
        );
        std::thread::sleep(Duration::from_millis(20));
    };
    assert!(
        requests
            .lock()
            .unwrap()
            .iter()
            .any(|request| request["messages"]
                .as_array()
                .unwrap()
                .iter()
                .any(|message| message["role"] == "tool"
                    && message.to_string().contains("owned-group-read-canary"))),
        "the registered Native group reader must return the admitted workspace content"
    );
    let mut expected = expected;
    let pause_deadline = Instant::now() + Duration::from_secs(4);
    let paused = loop {
        id += 1;
        let response = call(
            &mut first,
            id,
            method::GROUP_CHAT_PAUSE,
            json!({"roomId":room,"expectedSequence":expected}),
        );
        if response["error"]["message"] != "GROUP_CHAT_STALE" {
            break response;
        }
        // Provider activity can commit between read and pause. Only an explicit
        // stale rejection establishes that the attempted pause did not execute.
        assert!(Instant::now() < pause_deadline, "{response}");
        id += 1;
        let page = call(
            &mut first,
            id,
            method::GROUP_CHAT_READ,
            json!({"roomId":room}),
        );
        assert_eq!(page["result"]["room"]["phase"], "proposing", "{page}");
        let current = page["result"]["room"]["lastSequence"].as_u64().unwrap();
        assert!(current > expected, "{page}");
        expected = current;
    };
    assert_eq!(paused["result"]["room"]["paused"], "user", "{paused}");
    let deadline = Instant::now() + Duration::from_secs(5);
    let pushed = loop {
        let events: Vec<_> = first
            .observed
            .lock()
            .unwrap()
            .iter()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|frame| {
                frame["method"] == method::GROUP_CHAT_EVENT && frame["params"]["roomId"] == room
            })
            .map(|frame| frame["params"]["event"].clone())
            .filter(|event| {
                event["sequence"]
                    .as_u64()
                    .is_some_and(|sequence| sequence > expected)
            })
            .collect();
        if events
            .iter()
            .filter(|event| event["kind"] == "CallSettled")
            .count()
            == 2
        {
            break events;
        }
        assert!(
            Instant::now() < deadline,
            "missing committed group shutdown events: {events:?}"
        );
        std::thread::sleep(Duration::from_millis(15));
    };
    assert_eq!(pushed[0]["kind"], "Paused");
    assert!(
        pushed
            .iter()
            .enumerate()
            .all(|(index, event)| event["sequence"].as_u64() == Some(expected + index as u64 + 1)),
        "{pushed:?}"
    );
    first.shutdown();

    let mut second = spawn();
    initialize(&mut second);
    let loaded = call(
        &mut second,
        2,
        method::GROUP_CHAT_READ,
        json!({"roomId":room}),
    );
    assert_eq!(loaded["result"]["room"]["roomId"], room, "{loaded}");
    assert_eq!(loaded["result"]["room"]["paused"], "user", "{loaded}");
    assert!(
        loaded["result"]["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|event| event["kind"] == "CallSettled")
    );
    assert_eq!(fixture_call_count(&requests), 4);
    second.shutdown();
    offline.join().unwrap();
}

#[test]
fn group_gateway_stdio_preserves_independent_peers_and_the_final_detach_grace() {
    use kcoder_app_protocol::group_chat::CAPABILITY_GROUP_CHAT_GATEWAY_PEERS_V1;

    fn held_proposal(socket: &mut std::net::TcpStream) {
        let partial = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"unconfirmed\"},\"finish_reason\":null}]}\n\n";
        write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{partial}\r\n", partial.len()).unwrap();
        socket.flush().unwrap();
        std::thread::sleep(Duration::from_secs(36));
    }

    let (endpoint, calls, offline) = serving_fixture_decided_bounded(
        |index, request| {
            assert_eq!(request["model"], "fixture-model");
            if index == 0 {
                return chair_opening(request);
            }
            FixtureAnswer::Custom(held_proposal)
        },
        Some(2),
        Duration::from_secs(3),
    );
    let root = tempfile::tempdir().unwrap();
    let owned = kcoder_config::PrivateDirectory::open_existing(root.path()).unwrap();
    owned.create_private_child(OsStr::new("profile")).unwrap();
    owned.create_private_child(OsStr::new("workspace")).unwrap();
    let profile = root.path().join("profile");
    let workspace = root.path().join("workspace");
    let settings = profile.join("settings.json");
    write_fixture_provider_settings(&settings, &endpoint);
    let mut document: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    document["group_chat"] = json!({"enabled":true});
    document["providers"]["fixture"]["discover_models"] = json!(false);
    std::fs::write(&settings, serde_json::to_vec(&document).unwrap()).unwrap();
    kcoder_config::FolderTrustStore::load(&profile)
        .trust(&workspace)
        .unwrap();

    let spawn = |verified: bool| {
        let mut builder = TestAppServer::builder(&workspace, &settings)
            .config_dir(&profile)
            .env("KCODER_HISTORY_DIR", profile.join("history"))
            .without_scenario()
            .discard_stderr();
        if verified {
            let parent = base64::engine::general_purpose::URL_SAFE_NO_PAD
                .encode(br#"{"version":1,"mode":"localOs"}"#);
            builder = builder.env("KCODER_PRIVATE_RETENTION_PARENT_V1", format!("v1.{parent}"));
        }
        if let Some(binary) = std::env::var_os("KCODER_GROUP_RUNTIME_STDIO_BIN") {
            builder = builder.binary(std::path::Path::new(&binary));
        }
        builder.spawn()
    };
    let init = json!({
        "protocolVersion":"2026-07-27", "clientInfo":{"name":"owned-group-gateway","version":"1"},
        "capabilities":{"experimental":{"integrationScopeV1":true,"groupChatSetupV1":true,"groupChatRuntimeV1":true,
            "groupChatGatewayPeersV1":true}}
    });
    let mut unbound = spawn(false);
    let response = call(&mut unbound, 1, "initialize", init.clone());
    assert_eq!(
        response["result"]["capabilities"]["experimental"][CAPABILITY_GROUP_CHAT_GATEWAY_PEERS_V1],
        false,
        "{response}"
    );
    let rejected = call(
        &mut unbound,
        2,
        method::GROUP_CHAT_GATEWAY_CLOSE,
        json!({"peerId":1}),
    );
    assert_eq!(
        rejected["error"]["message"],
        "GROUP_CHAT_AUTHORITY_UNAVAILABLE"
    );
    unbound.shutdown();

    let mut server = spawn(true);
    let response = call(&mut server, 1, "initialize", init);
    assert_eq!(
        response["result"]["capabilities"]["experimental"][CAPABILITY_GROUP_CHAT_GATEWAY_PEERS_V1],
        true,
        "{response}"
    );
    assert_eq!(
        response["result"]["capabilities"]["experimental"]["groupChatRuntimeV1"],
        false
    );
    let created = call(
        &mut server,
        2,
        method::GROUP_CHAT_CREATE,
        json!({
            "clientRequestId":"gateway-stdio-room", "draft":{
                "charter":{"topic":"Gateway transport","goal":"Verify independent peers"},
                "members":[
                    {"displayName":"Architect","workMode":"kcoder","provider":"fixture","model":"fixture-model"},
                    {"displayName":"Reviewer","workMode":"kcoder","provider":"fixture","model":"fixture-model"}
                ],
                "author":0,"language":"en","budget":{"totalTokens":200000}
            }
        }),
    );
    let room = created["result"]["room"]["roomId"]
        .as_str()
        .unwrap_or_else(|| panic!("{created}"));
    let mut id = 2;
    let mut invoke = |server: &mut TestAppServer, name, params| {
        id += 1;
        call(server, id, name, params)
    };
    let start = json!({"roomId":room,"expectedSequence":1});
    let bare = invoke(&mut server, method::GROUP_CHAT_START, start.clone());
    assert_eq!(bare["error"]["message"], "GROUP_CHAT_DISABLED");
    let peer = |peer_id, method, params| json!({"peerId":peer_id,"method":method,"params":params,"events":true});
    let started = invoke(
        &mut server,
        method::GROUP_CHAT_GATEWAY_REQUEST,
        peer(1, method::GROUP_CHAT_START, start),
    );
    assert_eq!(started["result"]["room"]["phase"], "proposing", "{started}");
    let read = json!({"roomId":room});
    let deadline = Instant::now() + Duration::from_secs(6);
    let expected = loop {
        let page = invoke(
            &mut server,
            method::GROUP_CHAT_GATEWAY_REQUEST,
            peer(2, method::GROUP_CHAT_READ, read.clone()),
        );
        let result = &page["result"];
        let started = result["events"]
            .as_array()
            .unwrap_or_else(|| panic!("{page}"))
            .iter()
            .filter(proposal_started)
            .count();
        if started == 2 && fixture_call_count(&calls) == 2 {
            break result["room"]["lastSequence"].as_u64().unwrap();
        }
        assert!(Instant::now() < deadline, "{page}");
        std::thread::sleep(Duration::from_millis(20));
    };
    let closed = invoke(
        &mut server,
        method::GROUP_CHAT_GATEWAY_CLOSE,
        json!({"peerId":1}),
    );
    assert_eq!(closed["result"], true);
    let stale = invoke(
        &mut server,
        method::GROUP_CHAT_GATEWAY_REQUEST,
        peer(1, method::GROUP_CHAT_READ, read.clone()),
    );
    assert_eq!(stale["error"]["message"], "GROUP_CHAT_PEER_UNAVAILABLE");
    let sent = invoke(
        &mut server,
        method::GROUP_CHAT_GATEWAY_REQUEST,
        peer(
            2,
            method::GROUP_CHAT_SEND,
            json!({"roomId":room,"expectedSequence":expected,"clientMessageId":"gateway-message","content":"Keep the live peer"}),
        ),
    );
    let sequence = sent["result"]["messageSequence"]
        .as_u64()
        .unwrap_or_else(|| panic!("{sent}"));
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let events = server
            .observed
            .lock()
            .unwrap()
            .iter()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|frame| {
                frame["method"] == method::GROUP_CHAT_GATEWAY_EVENT
                    && frame["params"]["notification"]["event"]["sequence"] == sequence
            })
            .collect::<Vec<_>>();
        if !events.is_empty() {
            assert_eq!(events.len(), 1);
            assert_eq!(events[0]["params"]["peerId"], 2);
            assert_eq!(
                events[0]["params"]["notification"]["event"]["kind"],
                "UserMessage"
            );
            break;
        }
        assert!(
            Instant::now() < deadline,
            "remaining peer did not receive its event"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    let last = Instant::now();
    let closed = invoke(
        &mut server,
        method::GROUP_CHAT_GATEWAY_CLOSE,
        json!({"peerId":2}),
    );
    assert_eq!(closed["result"], true);
    loop {
        // Setup-only reads must not attach the shared stdio transport.
        let page = invoke(&mut server, method::GROUP_CHAT_READ, read.clone());
        assert!(page["result"]["room"].is_object(), "{page}");
        let pause = &page["result"]["room"]["paused"];
        if !pause.is_null() {
            assert_eq!(pause, "client_detached", "{page}");
            assert!(last.elapsed() >= Duration::from_secs(30));
            break;
        }
        assert!(last.elapsed() < Duration::from_secs(36));
        std::thread::sleep(Duration::from_millis(200));
    }
    server.shutdown();
    offline.join().unwrap();
}

#[test]
fn group_runtime_stdio_revokes_a_live_personal_expert_before_workspace_dispatch() {
    const BASE: &str = "PINNED_GROUP_EXPERT_INSTRUCTIONS";
    const SKILL: &str = "PINNED_GROUP_EXPERT_SKILL";
    const CANARY: &str = "owned-group-expert-workspace-canary";
    let (entered, entry) = std::sync::mpsc::channel();
    let (release, released) = std::sync::mpsc::channel();
    let (endpoint, requests, offline) = serving_fixture_decided_bounded(
        move |_, request| {
            let messages = request["messages"].to_string();
            if !messages.contains(BASE) {
                assert!(!messages.contains(SKILL));
                return FixtureAnswer::Text(
                    "Ordinary member received the proposal assignment".into(),
                );
            }
            let mut tools: Vec<_> = request["tools"]
                .as_array()
                .unwrap()
                .iter()
                .map(|tool| tool["function"]["name"].as_str().unwrap())
                .collect();
            tools.sort_unstable();
            assert_eq!(tools, ["ReportWorkPlan", "SubmitProposal", "read"]);
            assert!(messages.contains(SKILL));
            assert!(!messages.contains(CANARY));
            entered.send(()).unwrap();
            released.recv_timeout(Duration::from_secs(15)).unwrap();
            FixtureAnswer::Tool {
                id: "read-after-expert-change".into(),
                name: "read".into(),
                input: json!({"file_path":"input.txt"}),
            }
        },
        Some(5),
        Duration::from_secs(3),
    );

    let root = tempfile::tempdir().unwrap();
    let owned = kcoder_config::PrivateDirectory::open_existing(root.path()).unwrap();
    owned.create_private_child(OsStr::new("profile")).unwrap();
    owned.create_private_child(OsStr::new("workspace")).unwrap();
    let profile = root.path().join("profile");
    let workspace = root.path().join("workspace");
    std::fs::write(workspace.join("input.txt"), CANARY).unwrap();
    let histories = profile.join("history");
    let settings = profile.join("settings.json");
    write_fixture_provider_settings(&settings, &endpoint);
    let mut document: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    document["group_chat"] = json!({"enabled":true});
    document["integrations"] = json!({"office":{"enabled":true}});
    document["providers"]["fixture"]["discover_models"] = json!(false);
    std::fs::write(&settings, serde_json::to_vec(&document).unwrap()).unwrap();
    kcoder_config::FolderTrustStore::load(&profile)
        .trust(&workspace)
        .unwrap();
    let executable =
        std::env::var_os("KCODER_GROUP_RUNTIME_STDIO_BIN").map(std::path::PathBuf::from);
    let mut builder = TestAppServer::builder(&workspace, &settings)
        .config_dir(&profile)
        .env("KCODER_HISTORY_DIR", &histories)
        .without_scenario();
    if let Some(path) = executable.as_deref() {
        builder = builder.binary(path);
    }
    let mut server = builder.spawn();
    let initialized = call(
        &mut server,
        1,
        "initialize",
        json!({
            "protocolVersion":"2026-07-27",
            "clientInfo":{"name":"offline-native-group-expert","version":"1"},
            "capabilities":{"experimental":{
                "integrationScopeV1":true,"officeWorkspaceV1":true,
                "groupChatSetupV1":true,"groupChatRuntimeV1":true
            }}
        }),
    );
    assert_eq!(
        initialized["result"]["capabilities"]["experimental"]["groupChatRuntimeV1"],
        true
    );
    let scope = call(&mut server, 2, "integrations/scope/read", json!({}))["result"].clone();
    let office = |server: &mut TestAppServer,
                  id,
                  method,
                  payload,
                  expected_revision: Option<u64>| {
        let mut input = json!({"contractVersion":"parallel-v1","requestId":format!("request-{id}"),
            "scope":scope,"operationId":format!("operation-{id}"),"timeoutMs":10000,"payload":payload});
        if let Some(revision) = expected_revision {
            input["expectedRevision"] = json!(revision.to_string());
        }
        let response = call(server, id, method, input);
        assert_eq!(response["result"]["status"], "completed", "{response}");
        response["result"]["result"].clone()
    };
    let mut definition = json!({"schemaVersion":1,"id":"personal.group-expert","scope":"personal",
        "title":"Personal expert","description":"Review with bounded tools","language":"en",
        "inputSchema":{"type":"object"},"instructions":BASE,
        "skills":[{"slug":"private","title":"Private","description":"","content":SKILL,"enabled":true,
            "allowedTools":["Read","Bash"]}],
        "modelSelection":{"kind":"explicit","provider":"fixture","model":"fixture-model"},
        "allowedTools":["read","grep","bash"],"outputKinds":["document"],
        "acceptanceCriteria":["Use the phase tool"],"externalSend":"deny"});
    let draft = office(
        &mut server,
        3,
        "integrations/assistant/saveDraft",
        json!({"definition":definition}),
        None,
    );
    let revision = draft["draft"]["revision"].as_u64().unwrap();
    let saved = office(
        &mut server,
        4,
        "integrations/assistant/saveVersion",
        json!({"id":definition["id"],"version":"1"}),
        Some(revision),
    );
    let reference = json!({"id":definition["id"],"version":"1","definitionSha256":saved["saved"]["definitionSha256"]});
    let created = call(
        &mut server,
        5,
        method::GROUP_CHAT_CREATE,
        json!({
            "clientRequestId":"native-expert-room","draft":{
                "charter":{"topic":"Personal expert","goal":"Test the live expert boundary"},
                "members":[
                    {"displayName":"Expert","workMode":"kcoder","provider":"fixture","model":"fixture-model","expert":reference},
                    {"displayName":"Reviewer","workMode":"kcoder","provider":"fixture","model":"fixture-model"}
                ],
                "author":0,"language":"en","budget":{"totalTokens":200000}
            }
        }),
    );
    let room = created["result"]["room"]["roomId"]
        .as_str()
        .unwrap_or_else(|| panic!("{created}"));
    let expert = created["result"]["room"]["members"][0]["profile"]["memberId"]
        .as_str()
        .unwrap();
    let started = call(
        &mut server,
        6,
        method::GROUP_CHAT_START,
        json!({"roomId":room,"expectedSequence":1}),
    );
    assert_eq!(started["result"]["room"]["phase"], "proposing", "{started}");
    entry.recv_timeout(Duration::from_secs(8)).unwrap();
    definition["instructions"] = json!("NEW_GROUP_EXPERT_INSTRUCTIONS");
    office(
        &mut server,
        7,
        "integrations/assistant/saveDraft",
        json!({"definition":definition}),
        Some(revision),
    );
    release.send(()).unwrap();

    let deadline = Instant::now() + Duration::from_secs(10);
    for id in 8.. {
        let page = call(
            &mut server,
            id,
            method::GROUP_CHAT_READ,
            json!({"roomId":room}),
        );
        let result = &page["result"];
        let events = result["events"]
            .as_array()
            .unwrap_or_else(|| panic!("{page}"));
        let offline = events.iter().any(|event| {
            event["kind"] == "MemberOffline"
                && event["payload"]["memberId"] == expert
                && event["payload"]["reason"] == "expert_unavailable"
        });
        let settled = events.iter().any(|event| {
            event["kind"] == "CallSettled"
                && event["payload"]["memberId"] == expert
                && event["payload"]["outcome"] == "cancelled"
        });
        if offline && settled {
            assert!(!page.to_string().contains(BASE));
            assert!(!page.to_string().contains(SKILL));
            break;
        }
        assert!(
            Instant::now() < deadline,
            "revoked expert did not go offline and settle: {page}"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    {
        let requests = requests.lock().unwrap();
        assert_eq!(
            requests
                .iter()
                .filter(|request| request["messages"].to_string().contains(BASE))
                .count(),
            1
        );
        assert!(
            !requests
                .iter()
                .any(|request| request["messages"].to_string().contains(CANARY))
        );
    }
    server.shutdown();
    offline.join().unwrap();
}
