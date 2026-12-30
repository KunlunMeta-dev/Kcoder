mod exact_thread_list {
    use super::*;
    use kcoder_app_protocol::CAPABILITY_THREAD_LIST_EXACT_ID_V1 as EXACT;

    fn initialize(server: &mut TestAppServer, offer: bool) -> Value {
        server.send(json!({
            "jsonrpc":"2.0","id":1,"method":"initialize",
            "params":{
                "protocolVersion":kcoder_app_protocol::PROTOCOL_VERSION,
                "clientInfo":{"name":"exact-list-test","version":"1"},
                "capabilities":{"experimental":{(EXACT):offer,"threadCreationReceiptsV1":true}}
            }
        }));
        server.response(1)
    }

    fn list(server: &mut TestAppServer, id: i64, params: Value) -> Value {
        server.send(json!({"jsonrpc":"2.0","id":id,"method":"thread/list","params":params}));
        server.response(id)
    }

    #[test]
    fn requires_per_connection_negotiation_and_rejects_conflicting_selectors() {
        let temp = tempfile::tempdir().unwrap();
        let settings = temp.path().join("settings.json");
        write_test_settings(&settings);
        let open = || {
            TestAppServer::builder(temp.path(), &settings)
                .without_scenario()
                .spawn()
        };
        for opt_out in [false, true] {
            let mut server = open();
            let initialized = if opt_out {
                initialize(&mut server, false)
            } else {
                server.initialize(1)
            };
            assert_eq!(
                initialized["result"]["capabilities"]["experimental"]
                    .get(EXACT)
                    .and_then(Value::as_bool),
                opt_out.then_some(false)
            );
            let refused = list(&mut server, 2, json!({"threadId":"original"}));
            assert_eq!(refused["error"]["code"], -32602, "{refused}");
            assert!(
                refused["error"]["message"]
                    .as_str()
                    .unwrap()
                    .contains(EXACT)
            );
            assert_eq!(
                list(&mut server, 3, json!({}))["result"],
                json!({"threads":[]})
            );
            server.shutdown_successfully();
        }

        let mut server = open();
        assert_eq!(
            initialize(&mut server, true)["result"]["capabilities"]["experimental"][EXACT],
            true
        );
        for (i, params) in [
            json!({"threadId":null}),
            json!({"threadId":"../private-selector"}),
            json!({"threadId":"CON"}),
            json!({"threadId":"original","query":"original"}),
            json!({"threadId":"original","archived":false}),
            json!({"threadId":"original","cursor":null}),
            json!({"threadId":"original","cursor":"1:1"}),
            json!({"threadId":"original","limit":0}),
            json!({"threadId":"original","limit":101}),
            json!({"threadId":"original","allowPartial":null}),
            json!({"threadId":"original","workspace":"private-selector"}),
            json!([true, null, 1, null, null, "original"]),
        ]
        .into_iter()
        .enumerate()
        {
            let response = list(&mut server, i as i64 + 2, params);
            assert_eq!(response["error"]["code"], -32602, "{i}: {response}");
            assert!(!response.to_string().contains("private-selector"));
        }
        assert_eq!(
            list(&mut server, 20, json!({"threadId":"original"}))["result"],
            json!({"threads":[]})
        );
        server.shutdown_successfully();
    }

    #[test]
    fn excludes_ephemeral_children_from_exact_and_full_results() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let settings = temp.path().join("settings.json");
        write_test_settings(&settings);
        let mut server = TestAppServer::start(&workspace, &settings);
        assert_eq!(
            initialize(&mut server, true)["result"]["capabilities"]["experimental"][EXACT],
            true
        );
        server.send(json!({"id":2,"method":"thread/start","params":{}}));
        let original = server.response(2)["result"]["thread"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        server.send(json!({"id":3,"method":"turn/start","params":{
            "threadId":original,"input":[{"type":"text","text":"ephemeral exact list fixture"}]
        }}));
        assert!(server.response(3)["result"].is_object());
        server.wait_for_method("turn/completed");
        server.send(
            json!({"id":4,"method":"thread/fork","params":{"threadId":original,"ephemeral":true}}),
        );
        let child = server.response(4)["result"]["thread"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_ne!(child, original);
        let missing = list(
            &mut server,
            5,
            json!({"threadId":child,"allowPartial":true}),
        );
        assert_eq!(
            missing["result"],
            json!({"threads":[],"completeness":"complete","issueCount":0})
        );
        let all = list(&mut server, 6, json!({"allowPartial":true}));
        assert_eq!(all["result"]["threads"].as_array().unwrap().len(), 1);
        assert_eq!(all["result"]["threads"][0]["id"], original);
        server.shutdown_successfully();
    }

    #[test]
    fn matches_resident_and_archived_rows_without_consuming_cursors_or_hiding_other_issues() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let profile = temp.path().join("profile");
        std::fs::create_dir(&workspace).unwrap();
        std::fs::create_dir(&profile).unwrap();
        let settings = profile.join("settings.json");
        write_test_settings(&settings);
        let open = || {
            let mut server = TestAppServer::builder(&workspace, &settings)
                .config_dir(&profile)
                .without_scenario()
                .spawn();
            assert_eq!(
                initialize(&mut server, true)["result"]["capabilities"]["experimental"][EXACT],
                true
            );
            server
        };
        let mut server = open();
        let mut ids = Vec::new();
        for id in [2, 3] {
            server.send(json!({"id":id,"method":"thread/start","params":{"clientRequestId":format!("cold-{id}")}}));
            let started = server.response(id);
            ids.push(
                started["result"]["thread"]["id"]
                    .as_str()
                    .unwrap()
                    .to_owned(),
            );
        }
        for (i, thread_id) in ids.iter().enumerate() {
            let id = 4 + i as i64;
            let mut params = json!({"threadId":thread_id,"title":"same-title"});
            if i == 0 {
                params["archivedAt"] = json!("2026-12-12T00:00:00Z");
            }
            server.send(json!({"id":id,"method":"thread/metadata/update","params":params}));
            let response = server.response(id);
            assert!(response["result"]["thread"].is_object(), "{response}");
        }
        let check = |server: &mut TestAppServer| {
            let all = list(server, 10, json!({"allowPartial":true}));
            let rows = all["result"]["threads"].as_array().unwrap();
            assert_eq!(rows.len(), 2, "{all}");
            let cursor = list(server, 11, json!({"limit":1}))["result"]["nextCursor"].clone();
            assert!(cursor.is_string());
            for (index, id) in ids.iter().enumerate() {
                let page = list(
                    server,
                    12 + index as i64,
                    json!({"threadId":id,"allowPartial":true,"limit":1}),
                );
                let row = rows.iter().find(|row| row["id"] == *id).unwrap();
                assert_eq!(row["archivedAt"].is_string(), index == 0);
                assert_eq!(
                    page["result"],
                    json!({"threads":[row],"completeness":"complete","issueCount":0})
                );
            }
            let missing = list(
                server,
                14,
                json!({"threadId":"same-title","allowPartial":true}),
            );
            assert_eq!(
                missing["result"],
                json!({"threads":[],"completeness":"complete","issueCount":0})
            );
            let next = list(server, 15, json!({"cursor":cursor}));
            assert_eq!(next["result"]["threads"].as_array().unwrap().len(), 1);
        };
        check(&mut server);
        server.shutdown_successfully();
        let mut restored = open();
        check(&mut restored);
        let path = find_named_file(&profile, &format!("{}.jsonl", ids[1])).unwrap();
        let metadata = path
            .parent()
            .unwrap()
            .join("client-sessions")
            .join(&ids[1])
            .join("thread-metadata.json");
        assert!(metadata.is_file());
        std::fs::write(metadata, b"{corrupt").unwrap();
        let full = list(&mut restored, 20, json!({"allowPartial":true}));
        assert_eq!(full["result"]["issueCount"], 1, "{full}");
        for (index, id) in [ids[0].as_str(), "nonexistent"].into_iter().enumerate() {
            let request = 21 + index as i64 * 2;
            let unavailable = list(&mut restored, request, json!({"threadId":id}));
            assert_eq!(unavailable["error"]["code"], -32020);
            let partial = list(
                &mut restored,
                request + 1,
                json!({"threadId":id,"allowPartial":true}),
            );
            assert_eq!(partial["result"]["completeness"], "partial");
            assert_eq!(
                partial["result"]["issueCount"],
                full["result"]["issueCount"]
            );
            assert_eq!(
                partial["result"]["threads"].as_array().unwrap().len(),
                1 - index
            );
            assert!(!partial.to_string().contains(&ids[1]));
        }
        restored.shutdown_successfully();
    }
}
