#[test]
fn standalone_thread_index_requires_negotiation_and_rejects_foreign_selectors() {
    use kcoder_app_protocol::thread_workspace_lookup::{
        STANDALONE_CAPABILITY, STANDALONE_METHOD, StandaloneThreadListResult,
    };

    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("workspace");
    let profile = root.path().join("profile");
    std::fs::create_dir(&workspace).unwrap();
    std::fs::create_dir(&profile).unwrap();
    let settings = profile.join("settings.json");
    write_test_settings(&settings);
    let overlay = root.path().join("settings-read-only-overlay.json");
    std::fs::write(&overlay, "{}").unwrap();
    let start = || {
        TestAppServer::builder(&workspace, &overlay)
            .config_dir(&profile)
            .without_scenario()
            .spawn()
    };
    let call = |server: &mut TestAppServer, id, params| {
        server.send(json!({"jsonrpc":"2.0", "id":id, "method":STANDALONE_METHOD, "params":params}));
        server.response(id)
    };

    let mut legacy = start();
    assert_eq!(
        call(&mut legacy, 1, json!({}))["error"]["message"],
        "Not initialized"
    );
    let initialized = legacy.initialize(2);
    assert!(
        initialized["result"]["capabilities"]["experimental"]
            .get(STANDALONE_CAPABILITY)
            .is_none()
    );
    let refused = call(&mut legacy, 3, json!({}));
    assert_eq!(refused["error"]["code"], -32602);
    assert!(
        refused["error"]["message"]
            .as_str()
            .unwrap()
            .contains(STANDALONE_CAPABILITY)
    );
    legacy.shutdown_successfully();

    let mut opted_in = start();
    opted_in.send(json!({"jsonrpc":"2.0", "id":1, "method":"initialize", "params":{
        "protocolVersion":"2026-07-27", "clientInfo":{"name":"standalone-profile-test","version":"1"},
        "capabilities":{"experimental":{(STANDALONE_CAPABILITY):true}}
    }}));
    let initialized = opted_in.response(1);
    assert_eq!(
        initialized["result"]["capabilities"]["experimental"][STANDALONE_CAPABILITY],
        true
    );
    for (index, params) in [
        json!({"workspacePath": "/foreign-private-profile"}),
        json!({"profile": "/foreign-private-profile"}),
        json!({"threadId": "another-thread"}),
        json!({"cursor": "../foreign-private-profile"}),
        json!({"limit": 0}),
        json!({"limit": 65}),
        json!([]),
    ]
    .into_iter()
    .enumerate()
    {
        let response = call(&mut opted_in, index as i64 + 2, params);
        assert_eq!(
            response["error"]["code"], -32602,
            "invalid request {index}: {response}"
        );
        assert!(!response.to_string().contains("foreign-private-profile"));
    }
    let valid = call(&mut opted_in, 20, json!({"limit": 12}));
    let page: StandaloneThreadListResult = serde_json::from_value(valid["result"].clone())
        .unwrap_or_else(|error| panic!("valid standalone response: {valid}, {error}"));
    assert!(page.items.is_empty());
    assert!(page.next_cursor.is_none());
    opted_in.shutdown_successfully();
}
