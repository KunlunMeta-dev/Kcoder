#[test]
fn knowledge_catalog_switch_and_sources_survive_real_app_server_restart() {
    let root = tempfile::tempdir().unwrap();
    let settings = root.path().join("settings.json");
    write_test_settings(&settings);
    let mut server = TestAppServer::builder(root.path(), &settings)
        .without_scenario()
        .spawn();
    assert_eq!(
        server.initialize(1)["result"]["capabilities"]["experimental"]["knowledgeCatalogV1"],
        true
    );
    server.send(json!({"method":"knowledge/configure","params":{"enabled":true}}));
    server.send(json!({"id":2,"method":"knowledge/status","params":{}}));
    assert_eq!(server.response(2)["result"]["enabled"], false);
    server.send(json!({"id":3,"method":"knowledge/list","params":{}}));
    assert!(server.response(3).get("error").is_some());
    server.send(json!({"id":4,"method":"knowledge/configure","params":{"enabled":true}}));
    assert_eq!(server.response(4)["result"]["enabled"], true);
    server.send(json!({"id":5,"method":"knowledge/create","params":{"idempotencyKey":"create","name":"个人 Wiki"}}));
    let created = server.response(5);
    assert!(created.get("error").is_none(), "{created}");
    let library = created["result"]["id"].as_str().unwrap().to_owned();
    server.send(json!({"id":6,"method":"knowledge/source/importText","params":{"libraryId":library,"idempotencyKey":"source","title":"说明","text":"保留原始资料与证据。"}}));
    let imported = server.response(6);
    assert!(imported.get("error").is_none(), "{imported}");
    server.shutdown_successfully();
    let mut server = TestAppServer::builder(root.path(), &settings)
        .without_scenario()
        .spawn();
    server.initialize(1);
    server.send(json!({"id":2,"method":"knowledge/source/read","params":{"libraryId":library,"sourceId":imported["result"]["sourceId"],"revisionId":imported["result"]["revisionId"]}}));
    assert_eq!(
        server.response(2)["result"]["items"][0]["text"],
        "保留原始资料与证据。"
    );
    server.send(json!({"id":3,"method":"knowledge/configure","params":{"enabled":false}}));
    assert_eq!(server.response(3)["result"]["enabled"], false);
    server.send(
        json!({"id":4,"method":"knowledge/search","params":{"libraryId":library,"query":"资料"}}),
    );
    assert!(server.response(4).get("error").is_some());
    server.send(json!({"id":5,"method":"knowledge/configure","params":{"enabled":true}}));
    assert_eq!(server.response(5)["result"]["enabled"], true);
    server.send(json!({"id":6,"method":"knowledge/list","params":{}}));
    assert_eq!(server.response(6)["result"]["items"][0]["id"], library);
    server.shutdown_successfully();
    let other = root.path().join("other-account");
    std::fs::create_dir(&other).unwrap();
    let mut server = TestAppServer::builder(root.path(), &settings)
        .config_dir(&other)
        .without_scenario()
        .spawn();
    server.initialize(1);
    server.send(json!({"id":2,"method":"knowledge/configure","params":{"enabled":true}}));
    assert_eq!(server.response(2)["result"]["enabled"], true);
    server.send(json!({"id":3,"method":"knowledge/read","params":{"libraryId":library}}));
    assert!(server.response(3).get("error").is_some());
    server.shutdown_successfully();
}

#[test]
fn knowledge_job_uses_target_provider_and_commits_generated_wiki_with_citations() {
    run_knowledge_job_fixture(false, false, false);
}

#[test]
fn knowledge_review_applies_the_exact_proposal_through_real_rpc() {
    run_knowledge_job_fixture(true, false, false);
}

#[test]
fn knowledge_worker_finishes_accepted_job_after_app_server_disconnect() {
    run_knowledge_job_fixture(false, true, false);
}

#[test]
fn knowledge_local_restart_reclaims_original_job_and_reuses_applied_tool_turns() {
    run_knowledge_job_fixture(false, false, true);
}

#[test]
fn knowledge_fast_default_publishes_uncited_markdown_in_one_request_and_replays_the_receipt() {
    let root = tempfile::tempdir().unwrap();
    let settings = root.path().join("settings.json");
    let (endpoint, calls, fixture, owner) = serving_fixture_decided_owned(|index, request| {
        assert_eq!(
            index, 0,
            "a fast batch must not request a second model turn"
        );
        assert!(request["tools"].as_array().is_none_or(Vec::is_empty));
        let messages = request["messages"].to_string();
        assert!(messages.contains("Atlas-17"));
        assert!(messages.contains("generation/markdown"));
        FixtureAnswer::Text("Atlas-17 使用 HTTPS。\n\n超时为 45 秒。".into())
    });
    write_fixture_provider_settings(&settings, &endpoint);
    let mut server = TestAppServer::builder(root.path(), &settings)
        .without_scenario()
        .spawn();
    server.initialize(1);
    server.send(json!({"id":2,"method":"knowledge/configure","params":{"enabled":true}}));
    assert_eq!(server.response(2)["result"]["enabled"], true);
    server.send(json!({"id":3,"method":"knowledge/create","params":{"idempotencyKey":"fast-lib","name":"配置"}}));
    let library = server.response(3)["result"]["id"].clone();
    server.send(
        json!({"id":4,"method":"knowledge/source/importText","params":{
            "libraryId":library,"idempotencyKey":"fast-source","title":"传输策略",
            "text":"Atlas-17 使用 HTTPS，连接超时 45 秒。"
        }}),
    );
    let source = server.response(4)["result"].clone();
    let intake = json!({"libraryId":library,"sourceId":source["sourceId"],
        "revisionId":source["revisionId"],"idempotencyKey":"fast-start","language":"zh-CN"});
    server.send(json!({"id":5,"method":"knowledge/job/start","params":intake}));
    let start = server.response(5);
    let job = start["result"]["id"].as_str().unwrap().to_owned();
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        server.send(
            json!({"id":6,"method":"knowledge/job/get","params":{"libraryId":library,"jobId":job}}),
        );
        let status = server.response(6);
        let result = &status["result"];
        if result["status"] == "completed" {
            assert_eq!(result["progress"]["repairCalls"], 0);
            let stages = result["pipeline"]["records"].as_array().unwrap();
            assert!(
                stages
                    .iter()
                    .any(|stage| stage["stageKey"] == "generation/markdown")
            );
            assert!(stages.iter().all(|stage| !matches!(
                stage["stage"].as_str(),
                Some("analyze" | "verify" | "coverage")
            )));
            break;
        }
        assert!(
            matches!(result["status"].as_str(), Some("running" | "queued")),
            "{status}"
        );
        assert!(Instant::now() < deadline, "{status}");
        std::thread::sleep(Duration::from_millis(30));
    }
    server.send(json!({"id":7,"method":"knowledge/page/list","params":{"libraryId":library}}));
    let list = server.response(7);
    let pages = list["result"]["items"].as_array().unwrap();
    assert_eq!(pages.len(), 3);
    let topic = pages.iter().find(|p| p["kind"] == "synthesis").unwrap();
    assert_eq!(topic["title"], "传输策略");
    server.send(json!({"id":8,"method":"knowledge/page/read","params":{"libraryId":library,"pageId":topic["pageId"]}}));
    let page = server.response(8);
    assert_eq!(page["result"]["verification"]["status"], "unassessed");
    assert!(
        page["result"]["draft"]["markdown"]
            .as_str()
            .unwrap()
            .contains("45 秒")
    );
    assert_eq!(
        page["result"]["draft"]["citations"][0]["revisionId"],
        source["revisionId"]
    );
    server.send(json!({"id":9,"method":"knowledge/job/start","params":intake}));
    assert_eq!(server.response(9)["result"]["id"], job);
    assert_eq!(fixture_call_count(&calls), 1);
    server.shutdown_successfully();
    drop(owner);
    fixture.join().unwrap();
}

fn run_knowledge_job_fixture(needs_review: bool, durable: bool, restart: bool) {
    let root = tempfile::tempdir().unwrap();
    let settings = root.path().join("settings.json");
    let (abandon_verification, verification_owner) = mpsc::channel();
    let (endpoint, calls, fixture, owner) = serving_fixture_decided_owned(move |index, request| {
        let messages = request["messages"].as_array().unwrap();
        let tools = request["tools"].as_array().cloned().unwrap_or_default();
        if !tools.is_empty() {
            // The provider receives only the three virtual Wiki file tools.
            let names: Vec<_> = tools
                .iter()
                .map(|tool| tool["function"]["name"].as_str().unwrap().to_owned())
                .collect();
            assert_eq!(names, ["Read", "Edit", "Write"]);
            let kickoff = messages
                .iter()
                .find(|message| message["role"] == "user")
                .unwrap()["content"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    messages.iter().find(|m| m["role"] == "user").unwrap()["content"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .filter_map(|v| v["text"].as_str())
                        .collect()
                });
            assert!(kickoff.contains("Tools: Read, Edit, Write."));
            let page = kickoff
                .lines()
                .find_map(|line| line.strip_prefix("- ")?.strip_suffix(": new topic page"))
                .unwrap()
                .to_owned();
            let chunk = kickoff
                .lines()
                .filter(|line| line.starts_with("- sources/"))
                .find_map(|line| line.split("chunkId ").nth(1))
                .unwrap()
                .split(',')
                .next()
                .unwrap()
                .to_owned();
            let results = messages.iter().filter(|m| m["role"] == "tool").count();
            return match (results, needs_review) {
                (0, _) => FixtureAnswer::Tool {
                    id: "w1".into(),
                    name: "Write".into(),
                    input: json!({"file_path":format!("draft/{page}.md"),"content":format!(
                        "---\npageId: {page}\nkind: concept\ntitle: 协议兼容性\n---\n产品支持协议 A。[^c1]\n\n[^c1]: chunk {chunk}\n"
                    )}),
                },
                (1, true) => FixtureAnswer::Tool {
                    id: "w2".into(),
                    name: "Write".into(),
                    input: json!({"file_path":"review.md","content":"# Review\n\n## Blocking\n\n- 请核对适用条件\n\n## Notes\n"}),
                },
                _ => FixtureAnswer::Text("草稿已完成。".into()),
            };
        }
        let content = &messages
            .iter()
            .rev()
            .find(|message| message["role"] == "user")
            .unwrap()["content"];
        let text = content.as_str().map(str::to_string).unwrap_or_else(|| {
            content
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|v| v["text"].as_str())
                .collect::<Vec<_>>()
                .join("")
        });
        let input: Value = serde_json::from_str(&text).unwrap();
        if input["pipeline"]["nodeId"] == "source-analysis" || index == 0 {
            return FixtureAnswer::Text(
                wiki_organization_fixture::with_plan(
                    &input,
                    json!({"summary":"产品支持协议 A","queries":["协议"],"conflicts":[]}),
                )
                .to_string(),
            );
        }
        assert_eq!(input["repairKind"], "source_support", "{input}");
        if restart && index == 3 {
            verification_owner
                .recv_timeout(Duration::from_secs(15))
                .unwrap();
            return FixtureAnswer::Custom(|_| {});
        }
        let answer = json!({"sourceCoverage":"complete","units":input["units"].as_array().unwrap().iter().map(|unit|json!({"pageId":unit["pageId"],"unit":unit["unit"],"verdict":"supported","citationIndices":unit["allowedCitationIndices"].as_array().unwrap().iter().take(1).cloned().collect::<Vec<_>>() })).collect::<Vec<_>>()});
        FixtureAnswer::Text(
            wiki_organization_fixture::with_organization_support(&input, answer).to_string(),
        )
    });
    write_fixture_provider_settings(&settings, &endpoint);
    let identity = uuid::Uuid::new_v4().to_string();
    let builder = || {
        let builder = TestAppServer::builder(root.path(), &settings).without_scenario();
        if durable {
            builder.config_dir(root.path()).wiki_account(&identity)
        } else {
            builder
        }
    };
    struct WorkerGuard(Option<std::process::Child>);
    impl Drop for WorkerGuard {
        fn drop(&mut self) {
            if let Some(child) = &mut self.0 {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
    let mut worker = WorkerGuard(None);
    let mut server = builder().spawn();
    server.initialize(1);
    server.send(json!({"id":2,"method":"knowledge/configure","params":{"enabled":true}}));
    assert_eq!(server.response(2)["result"]["enabled"], true);
    // These fixtures exercise the retained multi-turn file contract.
    let target_settings = if durable {
        settings.clone()
    } else {
        root.path().join("config/settings.json")
    };
    let mut document: Value =
        serde_json::from_slice(&std::fs::read(&target_settings).unwrap()).unwrap();
    document["knowledge"]["organization_mode"] = json!("verified");
    std::fs::write(&target_settings, serde_json::to_vec(&document).unwrap()).unwrap();
    server.send(json!({"id":3,"method":"knowledge/create","params":{"idempotencyKey":"wiki","name":"Wiki"}}));
    let library = server.response(3)["result"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    server.send(json!({"id":4,"method":"knowledge/source/importText","params":{"libraryId":library,"idempotencyKey":"source","title":"产品文档","text":"产品支持协议 A。"}}));
    let source = server.response(4)["result"].clone();
    let intake = json!({"libraryId":library,"sourceId":source["sourceId"],
        "revisionId":source["revisionId"],"idempotencyKey":"ingest","language":"zh-CN"});
    server.send(json!({"id":5,"method":"knowledge/job/start","params":intake}));
    let started = server.response(5);
    assert!(started.get("error").is_none(), "{started}");
    let job = started["result"]["id"].as_str().unwrap().to_owned();
    if durable {
        server.shutdown_successfully();
        // Start the independent runtime after the submitting connection is
        // completely gone, proving the database queue owns accepted work.
        worker.0 = Some(
            Command::new(env!("CARGO_BIN_EXE_kcoder"))
                .arg("--internal-wiki-worker")
                .arg(&settings)
                .env("KCODER_ACCOUNT_PRINCIPAL_ID", &identity)
                .env("KCODER_CONFIG_DIR", root.path())
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        );
        server = builder().spawn();
        server.initialize(1);
    }
    if restart {
        let deadline = Instant::now() + Duration::from_secs(10);
        while fixture_call_count(&calls) < 4 {
            assert!(
                Instant::now() < deadline,
                "verification was never dispatched"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        server.shutdown_successfully();
        abandon_verification.send(()).unwrap();
        // Simulate expiry of only the stopped worker's lease. Reopening the
        // real server then exercises normal reclaim without a 30 s wall wait.
        let catalog = root.path().join("config/knowledge/state.sqlite");
        let db = rusqlite::Connection::open(catalog).unwrap();
        assert_eq!(db.execute("UPDATE knowledge_jobs SET lease_until_ms=0 WHERE library_id=?1 AND job_id=?2 AND status='running'", [&library, &job]).unwrap(), 1);
        drop(db);
        server = builder().spawn();
        server.initialize(1);
    }
    let deadline = Instant::now() + Duration::from_secs(15);
    let finished = loop {
        server.send(
            json!({"id":6,"method":"knowledge/job/get","params":{"libraryId":library,"jobId":job}}),
        );
        let state = server.response(6);
        // A durable worker can hold the catalog lease while committing a stage.
        // Only retry this read, within the original deadline, never the job.
        if durable
            && state["error"]["code"] == -32602
            && matches!(
                state["error"]["message"].as_str(),
                Some("knowledge_catalog_source_busy" | "source_sqlite_recovery_required")
            )
            && Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(50));
            continue;
        }
        assert!(state.get("error").is_none(), "{state}");
        assert_ne!(state["result"]["status"], "failed", "{state}");
        if state["result"]["status"]
            == if needs_review {
                "awaiting_review"
            } else {
                "completed"
            }
        {
            break state["result"].clone();
        }
        assert!(Instant::now() < deadline, "job timeout: {state}");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert_eq!(
        finished["progress"]["repairCalls"], 0,
        "normal source verification must not consume repair allowance"
    );
    let stages = finished["pipeline"]["records"].as_array().unwrap();
    assert!(
        stages
            .iter()
            .any(|stage| stage["stageKey"] == "generation/aggregate"
                && stage["toolTurns"].as_u64().is_some_and(|turns| turns >= 2)),
        "{stages:?}"
    );
    if !needs_review {
        assert!(
            stages
                .iter()
                .any(|stage| stage["stageKey"] == "commit" && stage["status"] == "completed"),
            "{stages:?}"
        );
        assert_eq!(
            finished["outcome"]["unverified"]["unsupported"], 0,
            "{finished}"
        );
        assert!(
            finished["outcome"]["verifiedUnits"].as_u64().unwrap() > 0,
            "{finished}"
        );
    }
    if needs_review {
        server.send(json!({"id":9,"method":"knowledge/review/read","params":{"libraryId":library,"jobId":job}}));
        let review = server.response(9);
        assert!(review.get("error").is_none(), "{review}");
        let token = review["result"]["token"].clone();
        server.send(json!({"id":10,"method":"knowledge/review/page","params":{"libraryId":library,"jobId":job,"token":token,"pageId":review["result"]["pages"][0]["pageId"]}}));
        assert!(
            server.response(10)["result"]["proposed"]
                .as_str()
                .unwrap()
                .contains("协议 A")
        );
        server.send(json!({"id":11,"method":"knowledge/review/decide","params":{"libraryId":library,"jobId":job,"token":token,"decision":"accept"}}));
        let accepted = server.response(11);
        assert_eq!(accepted["result"]["status"], "completed", "{accepted}");
    }
    server.send(json!({"id":7,"method":"knowledge/page/list","params":{"libraryId":library}}));
    let list = server.response(7);
    assert_eq!(list["result"]["items"].as_array().unwrap().len(), 3);
    let page = list["result"]["items"][0]["pageId"].clone();
    server.send(
        json!({"id":8,"method":"knowledge/page/read","params":{"libraryId":library,"pageId":page}}),
    );
    let result = server.response(8);
    assert_eq!(
        result["result"]["draft"]["citations"][0]["sourceId"],
        source["sourceId"]
    );
    let mut document: Value =
        serde_json::from_slice(&std::fs::read(&target_settings).unwrap()).unwrap();
    document["knowledge"]["organization_model"] = json!("fixture-missing::model");
    std::fs::write(&target_settings, serde_json::to_vec(&document).unwrap()).unwrap();
    let mut new_request = intake.clone();
    new_request["idempotencyKey"] = json!("new-job");
    server.send(json!({"id":12,"method":"knowledge/job/start","params":new_request}));
    assert!(server.response(12).get("error").is_some());
    server.send(json!({"id":13,"method":"knowledge/job/start","params":intake}));
    let replay = server.response(13);
    assert_eq!(replay["result"]["id"], job, "{replay}");
    assert_eq!(replay["result"]["status"], "completed", "{replay}");
    let mut conflict = intake;
    conflict["language"] = json!("en");
    server.send(json!({"id":14,"method":"knowledge/job/start","params":conflict}));
    assert!(
        server.response(14)["error"]["message"]
            .as_str()
            .is_some_and(|message| message.contains("idempotency conflict"))
    );
    // analysis + tool turns (+ review.md write) + one source verification
    assert_eq!(
        fixture_call_count(&calls),
        if needs_review || restart { 5 } else { 4 }
    );
    server.shutdown_successfully();
    drop(owner);
    fixture.join().unwrap();
}

#[test]
fn knowledge_attachment_import_uses_connection_owned_upload_and_preserves_utf16() {
    use base64::Engine as _;
    let root = tempfile::tempdir().unwrap();
    let settings = root.path().join("settings.json");
    write_test_settings(&settings);
    let mut server = TestAppServer::builder(root.path(), &settings)
        .without_scenario()
        .spawn();
    server.initialize(1);
    server.send(json!({"id":2,"method":"knowledge/configure","params":{"retrievalEnabled":true,"organizationEnabled":false}}));
    assert_eq!(server.response(2)["result"]["organizationEnabled"], false);
    server.send(json!({"id":3,"method":"knowledge/create","params":{"idempotencyKey":"library","name":"Wiki"}}));
    let library = server.response(3)["result"]["id"].clone();
    server.send(json!({"id":4,"method":"knowledge/source/importAttachment","params":{"libraryId":library,"idempotencyKey":"bad","title":"settings.txt","attachmentPath":settings}}));
    assert!(server.response(4).get("error").is_some());
    let original: Vec<u8> = [0xff, 0xfe]
        .into_iter()
        .chain("中文资料".encode_utf16().flat_map(u16::to_le_bytes))
        .collect();
    server.send(json!({"id":5,"method":"attachment/save","params":{"filename":"source.txt","content_base64":base64::engine::general_purpose::STANDARD.encode(original)}}));
    let saved = server.response(5);
    assert!(saved.get("error").is_none(), "{saved}");
    server.send(json!({"id":6,"method":"knowledge/source/importAttachment","params":{"libraryId":library,"idempotencyKey":"source","title":"source.txt","attachmentPath":saved["result"]["path"]}}));
    let imported = server.response(6);
    assert!(imported.get("error").is_none(), "{imported}");
    server.send(json!({"id":7,"method":"knowledge/source/read","params":{"libraryId":library,"sourceId":imported["result"]["sourceId"],"revisionId":imported["result"]["revisionId"]}}));
    assert_eq!(server.response(7)["result"]["items"][0]["text"], "中文资料");
    server.send(json!({"id":70,"method":"knowledge/job/overview","params":{"libraryId":library}}));
    assert_eq!(server.response(70)["result"]["items"], json!([]));
    server.send(json!({"id":71,"method":"knowledge/search","params":{"libraryId":library,"query":"中文资料"}}));
    assert!(
        !server.response(71)["result"]["items"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    server.send(json!({"id":8,"method":"knowledge/export","params":{"libraryId":library}}));
    let exported = server.response(8);
    assert!(exported.get("error").is_none(), "{exported}");
    let path = exported["result"]["path"].clone();
    server.send(json!({"id":9,"method":"knowledge/export/read","params":{"attachmentPath":path,"offset":0}}));
    let downloaded = server.response(9);
    assert!(downloaded.get("error").is_none(), "{downloaded}");
    assert!(
        downloaded["result"]["contentBase64"]
            .as_str()
            .is_some_and(|value| !value.is_empty())
    );
    server.send(json!({"id":90,"method":"knowledge/importArchive","params":{"attachmentPath":path,"idempotencyKey":"restore-disabled"}}));
    assert!(server.response(90).get("error").is_some());
    server.send(
        json!({"id":91,"method":"knowledge/configure","params":{"organizationEnabled":true}}),
    );
    assert_eq!(server.response(91)["result"]["organizationEnabled"], true);
    server.send(json!({"id":10,"method":"knowledge/importArchive","params":{"attachmentPath":path,"idempotencyKey":"restore"}}));
    let restored = server.response(10);
    assert!(restored.get("error").is_none(), "{restored}");
    assert_ne!(restored["result"]["id"], library);
    server.send(json!({"id":11,"method":"knowledge/source/read","params":{"libraryId":restored["result"]["id"],"sourceId":imported["result"]["sourceId"],"revisionId":imported["result"]["revisionId"]}}));
    assert_eq!(
        server.response(11)["result"]["items"][0]["text"],
        "中文资料"
    );

    server.shutdown_successfully();
}

#[test]
fn knowledge_catalog_accepts_the_parallel_reads_used_by_the_workspace() {
    let root = tempfile::tempdir().unwrap();
    let settings = root.path().join("settings.json");
    write_test_settings(&settings);
    let mut server = TestAppServer::builder(root.path(), &settings)
        .without_scenario()
        .spawn();
    server.initialize(1);
    server.send(json!({"id":2,"method":"knowledge/configure","params":{"enabled":true}}));
    assert_eq!(server.response(2)["result"]["organizationEnabled"], true);
    server.send(json!({"id":3,"method":"knowledge/create","params":{"name":"Wiki","idempotencyKey":"create"}}));
    let library = server.response(3)["result"]["id"].clone();
    for id in 10..22 {
        let (method, params) = match id % 4 {
            0 => ("knowledge/list", json!({})),
            1 => ("knowledge/default/read", json!({})),
            2 => ("knowledge/page/list", json!({"libraryId":library})),
            _ => ("knowledge/job/overview", json!({"libraryId":library})),
        };
        server.send(json!({"id":id,"method":method,"params":params}));
    }
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut received = std::collections::BTreeSet::new();
    while received.len() < 12 {
        let response = server.next_value(deadline);
        if let Some(id) = response["id"].as_i64()
            && (10..22).contains(&id)
        {
            assert!(response.get("error").is_none(), "{response}");
            assert!(received.insert(id), "duplicate response");
        }
    }
    server.shutdown_successfully();
}

// Model-independent wire/disk recovery; seed completed private response, never substitute model quality.
#[test]
fn knowledge_image_import_rpc_recovers_after_process_restart_without_upload_or_provider() {
    let root = tempfile::tempdir().unwrap();
    let settings = root.path().join("settings.json");
    write_test_settings(&settings);
    let builder = || {
        TestAppServer::builder(root.path(), &settings)
            .config_dir(root.path())
            .without_scenario()
    };
    let mut server = builder().spawn();
    assert_eq!(
        server.initialize(1)["result"]["capabilities"]["experimental"]["knowledgeImageImportV1"],
        true
    );
    server.send(json!({"id":2,"method":"knowledge/configure","params":{"enabled":true}}));
    assert_eq!(server.response(2)["result"]["organizationEnabled"], true);
    server.send(json!({"id":3,"method":"knowledge/create","params":{"name":"Images","idempotencyKey":"create"}}));
    let library = server.response(3)["result"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let scope = kcoder_knowledge::KnowledgeScope::from_authenticated_host(
        &format!("profile:{}", root.path().canonicalize().unwrap().display()),
        "execution-host",
    )
    .unwrap();
    let path = root.path().join("knowledge/state.sqlite");
    let mut store = kcoder_knowledge::KnowledgeCatalog::open(&path).unwrap();
    let original = png_image_fixture();
    let accepted = store
        .accept_image_import(
            &scope,
            &library,
            &kcoder_knowledge::ImageImportInput {
                key: "stable",
                title: "image.png",
                original: &original,
                mime: "image/png",
                source: None,
                expected_revision: None,
            },
        )
        .unwrap();
    let lease = store
        .claim_image_import(
            &scope,
            &library,
            &accepted.id,
            false,
            0,
            "vision",
            "fixture",
        )
        .unwrap();
    store
        .receive_image_response(
            &scope,
            &library,
            &lease,
            "PRIVATE_COMPLETE_IMAGE_RESPONSE",
            Some(kcoder_knowledge::WikiTokenUsage {
                input_tokens: 12,
                output_tokens: 7,
            }),
        )
        .unwrap();
    store
        .fail_image_import(&scope, &library, &lease, "source_commit_failed", None)
        .unwrap();
    drop(store);
    server
        .send(json!({"id":4,"method":"knowledge/imageImport/list","params":{"libraryId":library}}));
    let before = server.response(4);
    assert_eq!(before["result"]["items"][0]["id"], accepted.id);
    assert!(
        !before
            .to_string()
            .contains("PRIVATE_COMPLETE_IMAGE_RESPONSE")
    );
    server.shutdown_successfully();
    let mut server = builder().spawn();
    server.initialize(1);
    server.send(json!({"id":2,"method":"knowledge/imageImport/resume","params":{"libraryId":library,"importId":accepted.id,"additionalCallBudget":0}}));
    let recovered = server.response(2);
    assert!(recovered.get("error").is_none(), "{recovered}");
    server
        .send(json!({"id":3,"method":"knowledge/imageImport/list","params":{"libraryId":library}}));
    let receipt = server.response(3);
    assert_eq!(receipt["result"]["items"][0]["status"], "completed");
    assert_eq!(receipt["result"]["items"][0]["reservedCalls"], 1);
    assert_eq!(receipt["result"]["items"][0]["inputTokens"], 12);
    assert_eq!(receipt["result"]["items"][0]["outputTokens"], 7);
    assert_eq!(
        receipt["result"]["items"][0]["sourceId"],
        recovered["result"]["sourceId"]
    );
    server.shutdown_successfully();
}
