use super::*;
use crate::app_server::session_messages::service::PeerRouterLaunch;
use kcoder_app_protocol::RetentionParentLaunchV1;
use kcoder_config::{ConfigPaths, PrivateDirectory};
use std::ffi::OsStr;
#[path = "receipt_list_tests.rs"]
mod receipt_list_tests;
#[path = "session_read_tests.rs"]
mod session_read_tests;

fn fixture(enabled: bool, private_parent: bool) -> (tempfile::TempDir, RouterRpc) {
    let root = tempfile::tempdir().unwrap();
    let profile_path = root.path().join("profile");
    let profile = PrivateDirectory::open_or_create(&profile_path).unwrap();
    let workspace = root.path().join("workspace");
    PrivateDirectory::open_or_create(&workspace).unwrap();
    let storage = workspace.join("client-sessions");
    PrivateDirectory::open_or_create(&storage).unwrap();
    if !enabled {
        profile
            .atomic_replace(
                OsStr::new("settings.json"),
                br#"{"cross_session_messages":{"enabled":false,"wake_idle":false}}"#,
            )
            .unwrap();
    }
    let paths =
        ConfigPaths::with_config_dir_and_executable_dir(&workspace, profile_path.clone(), None);
    let launch = private_parent.then_some(PeerRouterLaunch {
        parent: RetentionParentLaunchV1::LocalOs,
        account_root: profile_path,
    });
    let service = PeerMessageService::capture(paths, workspace.clone(), launch).unwrap();
    let rpc = RouterRpc::capture(service, workspace, storage, None).unwrap();
    (root, rpc)
}
fn call(rpc: &RouterRpc, name: &str, params: Value) -> Result<Value> {
    let mut envelope = json!({"jsonrpc":"2.0","id":1,"method":name,"params":params});
    if !matches!(
        name,
        router::method::IDENTITY | router::method::CAPABILITIES
    ) {
        let identity = rpc.service.identity()?;
        envelope[PRIVATE_AGENT_MESSAGE_ROUTE_FIELD] =
            serde_json::to_value(PrivatePeerRouteProofV1 {
                version: 1,
                purpose: AGENT_MESSAGE_ROUTE_PURPOSE.into(),
                authorization_id: "owned-private-route".into(),
                source: identity.clone(),
                destination: identity,
            })?;
    }
    let request = PrivatePeerRouterRequest::decode(&serde_json::to_string(&envelope)?)
        .map_err(anyhow::Error::msg)?;
    rpc.prepare(request, &ThreadManager::default())?.execute()
}

#[test]
fn native_discovery_reopens_a_response_tracking_mailbox_without_replaying_it() -> Result<()> {
    let (root, rpc) = fixture(true, true);
    let (receiver, _) = session_read_tests::saved_conversation(&root);
    let identity = rpc.service.identity()?;
    let source = rpc.service.message_source("original-sender")?;
    let intent = AgentMessageIntent {
        target_thread_id: receiver.clone(),
        target_address: Some(rpc.service.address(&receiver)?),
        client_message_id: "recorded-request".into(),
        mode: AgentMessageMode::EnqueueOnly,
        expected_turn_id: None,
        reply_to_message_id: None,
        response: Some(PeerResponseRequest::Final),
        text: "owned fixture".into(),
    };
    let authority = rpc.service.authority()?;
    let store = authority.store()?;
    let sender = source.address.clone().unwrap();
    let id = PeerMessageService::operation_id(&sender, &intent.client_message_id)?;
    let operation = store.prepare(&id, sender, &intent)?;
    let proof = operation.attestation;
    store.remember_incoming(IncomingPeerOperation {
        source_identity: identity.clone(),
        destination_identity: identity.clone(),
        attestation: proof.clone(),
    })?;
    let queue = rpc.service.mailbox()?;
    let receipt = queue.enqueue(&source, intent.clone(), queue.revision()?)?;
    let revision = queue.revision()?;
    drop(queue);
    drop(authority);
    drop(rpc);

    // Exercise the existing wire layout in the owned, pre-cutover mailbox.
    let profile = root.path().join("profile");
    let mailbox = profile
        .join("peer-router-v1")
        .join(format!("mailbox-{}", identity.workspace_id));
    let file = mailbox.join("messages.json");
    let mut data: Value = serde_json::from_slice(&std::fs::read(&file)?)?;
    let row = data["messages"]
        .as_object_mut()
        .unwrap()
        .values_mut()
        .next()
        .unwrap();
    assert_eq!(row["intent"]["response"], "final");
    assert_eq!(row["receipt"]["response"], json!({"status":"pending"}));
    data["peerResultReturns"] = json!({"prior-message": {
        "targetThreadId":"prior-target", "untilMs":1798256282566_u64, "revision":1
    }});
    let bytes = serde_json::to_vec(&data)?;
    let directory = PrivateDirectory::open_existing(&mailbox)?;
    directory.atomic_replace(OsStr::new("messages.json"), &bytes)?;

    let workspace = root.path().join("workspace");
    let capture = || {
        PeerMessageService::capture_native(
            ConfigPaths::with_config_dir_and_executable_dir(&workspace, profile.clone(), None),
            workspace.clone(),
            Some(PeerRouterLaunch {
                parent: RetentionParentLaunchV1::LocalOs,
                account_root: profile.clone(),
            }),
            None,
        )
    };
    let service = capture()?;
    assert!(service.has_private_parent());
    let reopened = RouterRpc::capture(
        service,
        workspace.clone(),
        workspace.join("client-sessions"),
        None,
    )?;
    let targets = call(
        &reopened,
        router::method::TARGETS,
        json!({"sourceThreadId":"original-sender"}),
    )?;
    assert!(
        targets["targets"]
            .as_array()
            .unwrap()
            .iter()
            .any(|target| target["threadId"] == receiver)
    );
    let observed = call(
        &reopened,
        router::method::QUERY_ORIGINAL,
        json!({"attestation": proof, "query":{"clientMessageId":intent.client_message_id}}),
    )?;
    assert_eq!(observed["receipt"]["messageId"], receipt.message_id);
    assert_eq!(observed["receipt"]["response"], json!({"status":"pending"}));
    let err = call(
        &reopened,
        router::method::ACCEPT_FORWARDED,
        json!({
            "attestation": proof, "message":{"clientMessageId":intent.client_message_id,
                "mode":intent.mode,"text":intent.text}
        }),
    )
    .unwrap_err();
    assert!(err.to_string().contains("peer_router_response_unsupported"));
    assert_eq!(reopened.service.mailbox()?.revision()?, revision);
    assert_eq!(std::fs::read(&file)?, bytes);
    drop(reopened);

    // Unknown layouts must still suppress the optional service without
    // replacing the user's original queue or exposing private field names.
    data["private_future_field"] = json!(true);
    let unsupported = serde_json::to_vec(&data)?;
    directory.atomic_replace(OsStr::new("messages.json"), &unsupported)?;
    let error = capture().err().expect("unknown mailbox field accepted");
    assert_eq!(error.to_string(), "peer_router_mailbox_open_failed");
    assert_eq!(std::fs::read(file)?, unsupported);
    Ok(())
}

#[tokio::test]
async fn response_tracking_is_not_silently_dropped_on_new_forwards() -> Result<()> {
    let (root, rpc) = fixture(true, true);
    let (receiver, _) = session_read_tests::saved_conversation(&root);
    let source = rpc.service.address("original-sender")?;
    let intent = AgentMessageIntent {
        target_thread_id: receiver.clone(),
        target_address: Some(rpc.service.address(&receiver)?),
        client_message_id: "tracked-message".into(),
        mode: AgentMessageMode::EnqueueOnly,
        text: "check admission".into(),
        expected_turn_id: None,
        reply_to_message_id: None,
        response: Some(PeerResponseRequest::Final),
    };
    let authority = rpc.service.authority()?;
    let store = authority.store()?;
    let capabilities = call(&rpc, router::method::CAPABILITIES, json!({}))?;
    assert!(
        capabilities["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|name| name == CAPABILITY_CROSS_SESSION_MESSAGE_FINAL_RESPONSE_V1)
    );
    let id = PeerMessageService::operation_id(&source, &intent.client_message_id)?;
    let operation = store.prepare(&id, source.clone(), &intent)?;
    assert_eq!(operation.attestation.claims.response, intent.response);
    store.mark_dispatching(&id)?;
    let proof = operation.attestation;
    let mut args = json!({
        "attestation":proof, "message":{"clientMessageId":intent.client_message_id,
        "mode":intent.mode,"text":intent.text}
    });
    let queue = rpc.service.mailbox()?;
    let before = queue.revision()?;
    let err = call(&rpc, router::method::ACCEPT_FORWARDED, args.clone()).unwrap_err();
    assert!(format!("{err:#}").contains("peer_router_response_unsupported"));
    assert_eq!(queue.revision()?, before);
    assert!(queue.pending_for_target(&receiver)?.is_empty());
    assert!(
        store
            .read_incoming(&source, &intent.client_message_id)?
            .is_none()
    );
    args["message"]["response"] = json!("final");
    let mut ordinary = intent.clone();
    ordinary.response = None;
    ordinary.client_message_id = "ordinary".into();
    let ordinary_id = PeerMessageService::operation_id(&source, &ordinary.client_message_id)?;
    let untracked = store.prepare(&ordinary_id, source.clone(), &ordinary)?;
    let mut unsigned = args.clone();
    unsigned["attestation"] = serde_json::to_value(untracked.attestation)?;
    unsigned["message"]["clientMessageId"] = json!(ordinary.client_message_id);
    let err = call(&rpc, router::method::ACCEPT_FORWARDED, unsigned).unwrap_err();
    assert!(err.to_string().contains("peer_router_response_unsupported"));
    assert_eq!(queue.revision()?, before);
    assert!(
        store
            .read_incoming(&source, &ordinary.client_message_id)?
            .is_none()
    );

    let receipt = call(&rpc, router::method::ACCEPT_FORWARDED, args.clone())?;
    assert_eq!(receipt["status"], "queued");
    assert_eq!(receipt["response"], json!({"status":"pending"}));
    tokio::time::timeout(
        std::time::Duration::from_millis(500),
        rpc.service.wait_for_delivery(),
    )
    .await?;
    let revision = queue.revision()?;
    assert_eq!(call(&rpc, router::method::ACCEPT_FORWARDED, args)?, receipt);
    assert_eq!(queue.revision()?, revision);
    let pending = queue.pending_for_target(&receiver)?;
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].intent, intent);
    let operation = store.record_receipt(&id, serde_json::from_value(receipt.clone())?)?;
    let query = json!({"attestation":proof, "query":{"clientMessageId":intent.client_message_id}});
    let observed = call(&rpc, router::method::QUERY_ORIGINAL_DETAILS, query)?;
    assert_eq!(observed["receipt"], receipt);
    assert_eq!(
        rpc.service
            .local_outgoing_receipt_details(&operation)?
            .receipt,
        operation.receipt
    );
    let page = crate::app_server::session_messages::receipt_list::local_page(
        &rpc.service,
        &source,
        &serde_json::from_value(json!({"limit":10}))?,
        || Ok(()),
    )?;
    let item = page
        .items
        .iter()
        .find(|item| item.client_message_id == intent.client_message_id)
        .unwrap();
    assert_eq!(item.receipt, operation.receipt);
    assert_eq!(queue.revision()?, revision);
    Ok(())
}

#[test]
fn disabled_capture_is_pure_and_an_unbranded_parent_cannot_open_private_rpc() {
    let (root, disabled) = fixture(false, true);
    assert!(!disabled.service.policy().unwrap().enabled);
    assert!(!root.path().join("profile/peer-router-v1").exists());
    assert!(call(&disabled, router::method::IDENTITY, json!({})).is_err());
    assert!(!root.path().join("profile/peer-router-v1").exists());
    let (_root, ordinary) = fixture(true, false);
    assert!(call(&ordinary, router::method::IDENTITY, json!({})).is_err());
}

#[test]
fn disabled_wake_persists_a_rejection_without_blocking_enqueue_or_replaying_the_request() {
    let (root, rpc) = fixture(true, true);
    let (receiver, _) = session_read_tests::saved_conversation(&root);
    let current = rpc.service.policy().unwrap();
    rpc.service
        .save_policy(&current.revision, true, false)
        .unwrap();
    let source = rpc.service.address("original-sender").unwrap();
    let destination = rpc.service.address(&receiver).unwrap();
    let authority = rpc.service.authority().unwrap();
    let store = authority.store().unwrap();
    let queue = rpc.service.mailbox().unwrap();
    let submit = |cid: &str, mode: AgentMessageMode| {
        let intent = AgentMessageIntent {
            reply_to_message_id: None,
            response: None,
            target_thread_id: receiver.clone(),
            target_address: Some(destination.clone()),
            client_message_id: cid.to_owned(),
            mode,
            expected_turn_id: None,
            text: "Owned message".into(),
        };
        let id = PeerMessageService::operation_id(&source, cid).unwrap();
        let operation = store.prepare(&id, source.clone(), &intent).unwrap();
        store.mark_dispatching(&id).unwrap();
        let args = json!({
            "attestation": operation.attestation,
            "message": {"clientMessageId": cid, "mode": mode, "text": intent.text}
        });
        let receipt = call(&rpc, router::method::ACCEPT_FORWARDED, args.clone()).unwrap();
        let observed = call(
            &rpc,
            router::method::QUERY_ORIGINAL,
            json!({
                "attestation": operation.attestation,
                "query": {"clientMessageId": cid}
            }),
        )
        .unwrap();
        assert_eq!(observed["receipt"], receipt);
        (receipt, args)
    };
    let (refused, original) = submit("owned-disabled-wake", AgentMessageMode::WakeIfIdle);
    assert_eq!(refused["status"], "rejected");
    assert_eq!(refused["reasonCode"], "wake_idle_disabled");
    assert!(queue.pending_for_target(&receiver).unwrap().is_empty());

    let (queued, _) = submit("owned-queue-only", AgentMessageMode::EnqueueOnly);
    assert_eq!(queued["status"], "queued");
    let pending = queue.pending_for_target(&receiver).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].intent.client_message_id, "owned-queue-only");

    let current = rpc.service.policy().unwrap();
    rpc.service
        .save_policy(&current.revision, true, true)
        .unwrap();
    rpc.service
        .bind_cold_target_owner(tokio_util::sync::CancellationToken::new())
        .unwrap();
    assert_eq!(
        call(&rpc, router::method::ACCEPT_FORWARDED, original).unwrap(),
        refused
    );
    assert_eq!(queue.pending_for_target(&receiver).unwrap().len(), 1);
}

#[test]
fn original_receipt_query_survives_retired_payload_without_reconstructing_a_body() {
    let (_root, rpc) = fixture(true, true);
    let source = rpc.service.address("source").unwrap();
    let intent = AgentMessageIntent {
        reply_to_message_id: None,
        response: None,
        target_thread_id: "receiver".into(),
        target_address: Some(rpc.service.address("receiver").unwrap()),
        client_message_id: "retired-body".into(),
        mode: AgentMessageMode::EnqueueOnly,
        expected_turn_id: None,
        text: "Private terminal payload".into(),
    };
    let id = PeerMessageService::operation_id(&source, &intent.client_message_id).unwrap();
    let authority = rpc.service.authority().unwrap();
    let store = authority.store().unwrap();
    let operation = store.prepare(&id, source, &intent).unwrap();
    store.mark_dispatching(&id).unwrap();
    let queue = rpc.service.mailbox().unwrap();
    let native_source = rpc.service.message_source("source").unwrap();
    let receipt = queue
        .enqueue(&native_source, intent, queue.revision().unwrap())
        .unwrap();
    let receipt = queue
        .reject_queued(
            &receipt.message_id,
            "fixture_rejected",
            queue.revision().unwrap(),
        )
        .unwrap();
    store.record_receipt(&id, receipt.clone()).unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    queue.maintain(now).unwrap();
    queue.maintain(now + 86_400_001).unwrap();
    assert!(queue.get_record_by_message_id(&receipt.message_id).is_err());
    let binding = queue
        .get_receipt_binding_by_message_id(&receipt.message_id)
        .unwrap()
        .unwrap();
    rpc.service.verify_local_receipt_binding(&binding).unwrap();
    let mut wrong = binding;
    wrong.body_sha256 = "0".repeat(64);
    assert!(rpc.service.verify_local_receipt_binding(&wrong).is_err());
    let result = call(
        &rpc,
        router::method::QUERY_ORIGINAL,
        json!({
            "attestation":operation.attestation,"query":{"messageId":receipt.message_id}
        }),
    )
    .unwrap();
    assert_eq!(result["receipt"], serde_json::to_value(&receipt).unwrap());
    let result_by_client = call(
        &rpc,
        router::method::QUERY_ORIGINAL,
        json!({
            "attestation":operation.attestation,"query":{"clientMessageId":"retired-body"}
        }),
    )
    .unwrap();
    assert_eq!(
        result_by_client["receipt"],
        serde_json::to_value(receipt).unwrap()
    );
}

#[test]
fn selectors_and_saved_source_facts_never_bootstrap_a_new_source_admission() {
    let (_root, rpc) = fixture(true, true);
    let identity: PeerRouterIdentityV1 =
        serde_json::from_value(call(&rpc, router::method::IDENTITY, json!({})).unwrap()).unwrap();
    assert_eq!(identity, rpc.service.identity().unwrap());
    let source = rpc.service.address("unowned-source").unwrap();
    let destination = rpc.service.address("unowned-destination").unwrap();
    let intent = AgentMessageIntent {
        reply_to_message_id: None,
        response: None,
        target_thread_id: destination.thread_id.clone(),
        target_address: Some(destination.clone()),
        client_message_id: "owned-logical-request".into(),
        mode: AgentMessageMode::EnqueueOnly,
        expected_turn_id: None,
        text: "Fixture private contribution".into(),
    };
    let operation_id =
        PeerMessageService::operation_id(&source, &intent.client_message_id).unwrap();
    assert!(
        call(
            &rpc,
            router::method::SOURCE_READ,
            json!({"operationId":operation_id})
        )
        .unwrap()
        .is_null()
    );
    let request = json!({"operationId":operation_id,"sourceThreadId":source.thread_id,"destination":destination,
        "message":{"clientMessageId":intent.client_message_id,"mode":"enqueue_only","text":intent.text}});
    assert!(call(&rpc, router::method::SOURCE_PREPARE, request.clone()).is_err());
    let authority = rpc.service.authority().unwrap();
    let store = authority.store().unwrap();
    assert!(store.read_operation(&operation_id).unwrap().is_none());
    // Signing the immutable facts is still not evidence that a live runtime
    // admitted the original send or currently permits dispatching it.
    let operation = store
        .prepare(&operation_id, source.clone(), &intent)
        .unwrap();
    assert!(
        call(
            &rpc,
            router::method::SOURCE_CHECK_ORIGINAL,
            json!({"attestation":operation.attestation,"access":"observe"})
        )
        .is_err(),
        "prepared provenance is not current dispatch authority"
    );
    assert_eq!(
        call(
            &rpc,
            router::method::SOURCE_READ,
            json!({"operationId":operation_id})
        )
        .unwrap(),
        serde_json::to_value(&operation).unwrap()
    );
    assert_eq!(call(&rpc, router::method::SOURCE_FIND, json!({"sourceThreadId":source.thread_id,"query":{"clientMessageId":intent.client_message_id}})).unwrap(), serde_json::to_value(&operation).unwrap());
    assert!(call(&rpc, router::method::SOURCE_PREPARE, request).is_err());
    assert!(
        call(
            &rpc,
            router::method::SOURCE_MARK_DISPATCH,
            json!({"operationId":operation_id})
        )
        .is_err()
    );
    assert_eq!(
        store.read_operation(&operation_id).unwrap().unwrap().stage,
        PeerRouterStageV1::Prepared
    );
    assert_eq!(rpc.service.mailbox().unwrap().revision().unwrap(), 1);
}

#[cfg(windows)]
#[path = "../../../peer_sessions/registry/windows_consumers_tests.rs"]
mod windows_consumers;
