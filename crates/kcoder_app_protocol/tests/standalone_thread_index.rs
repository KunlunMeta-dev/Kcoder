use kcoder_app_protocol::thread_workspace_lookup::{
    CAPABILITY, METHOD, STANDALONE_CAPABILITY, STANDALONE_METHOD, StandaloneThreadListParams,
    StandaloneThreadListResult, StandaloneThreadSummary, ThreadWorkspaceLookupParams,
};
use serde_json::{Value, from_value, json, to_value};

#[test]
fn standalone_checks_use_only_bounded_unique_ids_and_return_no_other_metadata() {
    use kcoder_app_protocol::thread_workspace_lookup::{
        STANDALONE_CHECK_CAPABILITY, STANDALONE_CHECK_METHOD, StandaloneThreadCheckParams,
        StandaloneThreadCheckResult,
    };
    assert_ne!(STANDALONE_CHECK_CAPABILITY, STANDALONE_CAPABILITY);
    assert_ne!(STANDALONE_CHECK_METHOD, STANDALONE_METHOD);
    let anchors: Vec<_> = (0..64).map(|i| format!("owned_{i}")).collect();
    let request = json!({"threadId":"requested","anchors":anchors});
    let params: StandaloneThreadCheckParams = from_value(request.clone()).unwrap();
    params.validate().unwrap();
    assert_eq!(to_value(params).unwrap(), request);
    for invalid in [
        json!({"threadId":"x","anchors":[]}),
        json!({"threadId":"x","anchors":["alias","alias"]}),
        json!({"threadId":"x","anchors":["/workspace"]}),
        json!({"threadId":"x","anchors":["owned"],"workspacePath":"/workspace"}),
        json!({"threadId":"x","anchors":["owned"],"profile":"other"}),
        json!({"threadId":"x","anchors":["a".repeat(129)]}),
        json!({"threadId":"x","anchors":(0..65).map(|i|format!("a{i}")).collect::<Vec<_>>()}),
        json!({"threadId":"../other","anchors":["owned"]}),
    ] {
        assert!(
            from_value::<StandaloneThreadCheckParams>(invalid.clone()).is_err(),
            "{invalid}"
        );
    }
    let row = json!({"threadId":"owned","workspacePath":"C:\\Users\\ordinary\\测试"});
    assert!(
        from_value::<StandaloneThreadCheckResult>(json!({"threadId":"x","checked":[row.clone()]}))
            .is_ok()
    );
    assert!(
        from_value::<StandaloneThreadCheckResult>(json!({"threadId":"x","checked":vec![row;65]}))
            .is_err()
    );
}

#[test]
fn standalone_list_does_not_inherit_lookup_authority_or_selectors() {
    assert_ne!(STANDALONE_CAPABILITY, CAPABILITY);
    assert_ne!(STANDALONE_METHOD, METHOD);

    let default: StandaloneThreadListParams = from_value(json!({})).unwrap();
    assert_eq!(default.cursor, None);
    assert_eq!(default.limit, None);
    assert_eq!(to_value(default).unwrap(), json!({}));

    let page = json!({"cursor":"a_".repeat(64),"limit":64});
    let accepted: StandaloneThreadListParams = from_value(page.clone()).unwrap();
    assert_eq!(to_value(accepted).unwrap(), page);
    for invalid in [
        json!({"cursor":"a".repeat(129)}),
        json!({"cursor":"../outside"}),
        json!({"limit":0}),
        json!({"limit":65}),
        json!({"profile":"/someone-else"}),
        json!({"accountId":"different-account"}),
        json!({"workspacePath":"/caller-chosen"}),
        json!({"threadId":"existing_thread"}),
    ] {
        assert!(
            from_value::<StandaloneThreadListParams>(invalid.clone()).is_err(),
            "{invalid}"
        );
    }
    let lookup: ThreadWorkspaceLookupParams =
        from_value(json!({"threadId":"existing_thread"})).unwrap();
    assert_eq!(lookup.thread_id, "existing_thread");
    assert!(from_value::<ThreadWorkspaceLookupParams>(json!({"limit":64})).is_err());
}

fn summary(thread_id: &str) -> Value {
    json!({"threadId":thread_id,"workspacePath":"C:\\Users\\ordinary\\测试","updatedAtMs":123})
}

#[test]
fn standalone_metadata_keeps_unicode_and_checks_the_wire_bounds() {
    let mut value = summary("original_1");
    value["title"] = json!("测试".repeat(512));
    let decoded: StandaloneThreadSummary = from_value(value.clone()).unwrap();
    assert_eq!(to_value(decoded).unwrap(), value);

    value["title"] = json!("测试".repeat(513));
    assert!(from_value::<StandaloneThreadSummary>(value.clone()).is_err());
    value["title"] = json!("");
    assert!(from_value::<StandaloneThreadSummary>(value.clone()).is_err());
    value.as_object_mut().unwrap().remove("title");
    value["workspacePath"] = json!("/".to_owned() + &"文".repeat(4095));
    assert!(from_value::<StandaloneThreadSummary>(value.clone()).is_ok());
    value["workspacePath"] = json!("/".to_owned() + &"文".repeat(4096));
    assert!(from_value::<StandaloneThreadSummary>(value.clone()).is_err());
    value["workspacePath"] = json!("/owned/\nforeign");
    assert!(from_value::<StandaloneThreadSummary>(value).is_err());
}

#[test]
fn standalone_page_preserves_partial_status_and_rejects_an_oversized_page() {
    let items = (0..64)
        .map(|index| summary(&format!("standalone_{index}")))
        .collect::<Vec<_>>();
    let mut page = json!({"items":items,"completeness":"partial","issueCount":1,"scannedProjects":64,"nextCursor":"opaque_page"});
    let decoded: StandaloneThreadListResult = from_value(page.clone()).unwrap();
    assert_eq!(decoded.items.len(), 64);
    assert_eq!(to_value(decoded).unwrap(), page);

    page["items"].as_array_mut().unwrap().push(summary("extra"));
    assert!(from_value::<StandaloneThreadListResult>(page.clone()).is_err());
    assert!(
        from_value::<StandaloneThreadListResult>(json!({
            "items":[summary("bad/id")],"completeness":"partial","issueCount":1,"scannedProjects":1
        }))
        .is_err()
    );
}
