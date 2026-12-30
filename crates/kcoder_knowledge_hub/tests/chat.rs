//! Workspace Q&A against the fake server: session RPCs, the answer stream relay, ownership,
//! stop/attach/detach and failure paths.
mod support;

use kcoder_knowledge_hub::{ChatOwner, ChatStream, ChatStreamEvent, ChatTurn, KnowledgeHubService};
use kcoder_types::knowledge_hub::{
    KnowledgeHubChatEvent as Event, KnowledgeHubChatFinishReason, KnowledgeHubChatRole,
    KnowledgeHubErrorCode as Code,
};
use serde_json::json;
use std::time::Duration;
use support::*;

async fn signed_in(idle: Duration) -> (FakeKunlun, tempfile::TempDir, KnowledgeHubService, String) {
    let server = FakeKunlun::start().await;
    let profile = tempfile::tempdir().unwrap();
    let hub = chat_service(profile.path(), idle);
    let (connection, _) = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    (server, profile, hub, connection.connection_id)
}

fn turn(query: &str) -> ChatTurn {
    ChatTurn {
        retry_message_id: None,
        query: query.into(),
        kb_ids: vec!["kb-1".into()],
        doc_ids: Vec::new(),
    }
}

async fn drain(stream: &mut ChatStream) -> Vec<ChatStreamEvent> {
    let mut events = Vec::new();
    while let Some(event) = tokio::time::timeout(Duration::from_secs(10), stream.next())
        .await
        .expect("the relay must not hang")
    {
        events.push(event);
    }
    events
}

fn answer_text(events: &[ChatStreamEvent]) -> String {
    events
        .iter()
        .filter_map(|event| match &event.event {
            Event::Answer { delta } => Some(delta.as_str()),
            _ => None,
        })
        .collect()
}

async fn wait_for(server: &FakeKunlun, what: impl Fn(&FakeState) -> bool) {
    for _ in 0..300 {
        if server.with(|state| what(state)) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("condition not reached");
}

fn long_script() -> Vec<serde_json::Value> {
    vec![
        sse(
            1,
            "start",
            json!({"runId": "r", "sessionId": "sess-a", "userMessageId": "m-1", "assistantMessageId": "m-2"}),
        ),
        sse(2, "answer", json!({"delta": "Partial"})),
        sleep_ms(5_000),
        sse(
            3,
            "done",
            json!({"messageId": "m-2", "finishReason": "stop"}),
        ),
    ]
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sessions_and_messages_map_and_carry_citation_handles() {
    let (server, _profile, hub, id) = signed_in(Duration::from_secs(5)).await;
    let sessions = hub.chat_sessions(&id, None, Some(20)).await.unwrap();
    assert_eq!(sessions.workspace_id.as_deref(), Some("ws-1"));
    assert_eq!(sessions.value.items[0].title, "Expenses");
    let created = hub
        .chat_session_create(&id, vec!["kb-1".into()], Some("  Policy  ".into()))
        .await
        .unwrap();
    assert_eq!(created.value.kb_ids, vec!["kb-1"]);
    assert_eq!(
        server.with(|state| state.created_sessions.clone()),
        vec![json!({"knowledgeBaseIds": ["kb-1"], "title": "Policy"})]
    );
    let messages = hub.chat_messages(&id, "sess-a", None, None).await.unwrap();
    assert_eq!(messages.value.next_cursor.as_deref(), Some("m-1"));
    let answer = &messages.value.items[1];
    assert_eq!(answer.role, KnowledgeHubChatRole::Assistant);
    assert_eq!(
        answer.references[0].citation_handle,
        format!("kh1:{id}:ws-1:kb-1:doc-1:chunk-1")
    );
    let older = hub
        .chat_messages(&id, "sess-a", Some("m-1".into()), Some(10))
        .await
        .unwrap();
    assert!(older.value.next_cursor.is_none());
    hub.chat_session_delete(&id, "sess-a").await.unwrap();
    assert_eq!(
        server.with(|state| state.deleted_sessions.clone()),
        vec!["sess-a"]
    );
    let error = hub
        .chat_session_create(&id, Vec::new(), None)
        .await
        .unwrap_err();
    assert_eq!(error.code, Code::InvalidRequest);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn relay_orders_events_drops_duplicates_and_counts_unknown_kinds() {
    let (server, _profile, hub, id) = signed_in(Duration::from_secs(5)).await;
    server.with(|state| {
        state.chat_script = vec![
            sse(1, "start", json!({"runId": "r", "sessionId": "sess-a", "userMessageId": "m-1", "assistantMessageId": "m-2"})),
            sse(2, "progress", json!({"stage": "retrieving"})),
            sse(3, "references", json!({"references": [reference_json(1)]})),
            json!({"send": ": keep-alive\n\n"}),
            sse(4, "answer", json!({"delta": "Receipts are required"})),
            // Duplicate and stale replays are dropped; an unknown kind is counted only.
            sse(4, "answer", json!({"delta": "Receipts are required"})),
            sse(5, "tool_call", json!({"delta": "SHOULD NOT RENDER"})),
            sse(3, "answer", json!({"delta": "SHOULD NOT RENDER"})),
            sse(6, "answer", json!({"delta": "[^1]."})),
            sse(7, "thinking", json!({"delta": "checking"})),
            sse(8, "title", json!({"title": "Expense policy"})),
            sse(9, "done", json!({"messageId": "m-2", "finishReason": "stop", "usage": {"promptTokens": 5, "completionTokens": 6}})),
        ];
    });
    let owner = ChatOwner::new();
    let mut stream = hub
        .chat_start(&owner, &id, "sess-a", turn("What is the expense policy?"))
        .await
        .unwrap();
    assert_eq!(stream.workspace_id, "ws-1");
    let events = drain(&mut stream).await;
    let seqs: Vec<u64> = events.iter().map(|event| event.seq).collect();
    assert_eq!(seqs, vec![1, 2, 3, 4, 6, 7, 8, 9]);
    assert_eq!(answer_text(&events), "Receipts are required[^1].");
    let Event::References { references } = &events[2].event else {
        panic!("references expected");
    };
    assert_eq!(
        references[0].citation_handle,
        format!("kh1:{id}:ws-1:kb-1:doc-1:chunk-1")
    );
    assert_eq!(
        events.last().unwrap().event,
        Event::Complete {
            message_id: Some("m-2".into()),
            finish_reason: KnowledgeHubChatFinishReason::Stop,
            usage: Some(kcoder_types::knowledge_hub::KnowledgeHubChatUsage {
                prompt_tokens: 5,
                completion_tokens: 6
            }),
            unknown_events: 1,
            duplicate_events: 2,
        }
    );
    assert!(
        stream.next().await.is_none(),
        "nothing after the terminal event"
    );
    drop(stream);
    assert_eq!(hub.open_chat_streams(), 0);
    assert_eq!(server.with(|state| state.stop_calls), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn busy_sessions_map_to_conflict_and_release_the_slot() {
    let (server, _profile, hub, id) = signed_in(Duration::from_secs(5)).await;
    server.with(|state| state.chat_busy = true);
    let owner = ChatOwner::new();
    for _ in 0..3 {
        let error = hub
            .chat_start(&owner, &id, "sess-a", turn("q"))
            .await
            .unwrap_err();
        assert_eq!(error.code, Code::Conflict);
        assert!(error.has_reason("sessionBusy"));
        assert_eq!(error.upstream_code.as_deref(), Some("session_busy"));
    }
    assert_eq!(hub.open_chat_streams(), 0);
    server.with(|state| {
        state.chat_busy = false;
        state.chat_script = vec![sse(1, "done", json!({"finishReason": "no_match"}))];
    });
    let mut stream = hub
        .chat_start(&owner, &id, "sess-a", turn("q"))
        .await
        .unwrap();
    assert!(matches!(
        drain(&mut stream).await[0].event,
        Event::Complete {
            finish_reason: KnowledgeHubChatFinishReason::NoMatch,
            ..
        }
    ));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_401_before_the_stream_refreshes_once_and_retries() {
    let (server, _profile, hub, id) = signed_in(Duration::from_secs(5)).await;
    server.with(|state| state.chat_script = vec![sse(1, "done", json!({"finishReason": "stop"}))]);
    server.expire_access_tokens();
    let mut stream = hub
        .chat_start(&ChatOwner::new(), &id, "sess-a", turn("q"))
        .await
        .unwrap();
    assert_eq!(drain(&mut stream).await.len(), 1);
    assert_eq!(
        server.with(|state| (state.refresh_calls, state.chat_calls)),
        (1, 1)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn dropping_a_stream_closes_upstream_without_stopping_the_run() {
    let (server, _profile, hub, id) = signed_in(Duration::from_secs(30)).await;
    server.with(|state| state.chat_script = long_script());
    let mut stream = hub
        .chat_start(&ChatOwner::new(), &id, "sess-a", turn("q"))
        .await
        .unwrap();
    assert_eq!(stream.next().await.unwrap().seq, 1);
    assert_eq!(stream.next().await.unwrap().seq, 2);
    // The owning client disconnected: its task drops the stream.
    drop(stream);
    wait_for(&server, |state| state.stream_disconnects == 1).await;
    assert_eq!(server.with(|state| state.stop_calls), 0);
    assert_eq!(hub.open_chat_streams(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stream_cut_before_done_is_interrupted_and_resumable() {
    let (server, _profile, hub, id) = signed_in(Duration::from_secs(5)).await;
    server.with(|state| {
        state.chat_script = vec![
            sse(1, "start", json!({})),
            sse(2, "answer", json!({"delta": "Half"})),
            json!({"send": "id: 3\nevent: answer\ndata: {\"seq\":3,\"del"}),
        ]
    });
    let owner = ChatOwner::new();
    let mut stream = hub
        .chat_start(&owner, &id, "sess-a", turn("q"))
        .await
        .unwrap();
    let events = drain(&mut stream).await;
    assert_eq!(
        answer_text(&events),
        "Half",
        "a half-received event is never delivered"
    );
    let last = events.last().unwrap();
    assert_eq!(
        last.seq, 2,
        "interrupted repeats the last delivered sequence number"
    );
    let Event::Interrupted { error, .. } = &last.event else {
        panic!("interrupted expected");
    };
    assert_eq!(error.code, Code::Unreachable);
    assert!(error.has_reason("streamEnded"));
    drop(stream);

    // Attach again after the last delivered event; replays at or below it are dropped.
    server.with(|state| {
        state.attach_script = Some(vec![
            sse(2, "answer", json!({"delta": "Half"})),
            sse(3, "answer", json!({"delta": " done"})),
            sse(4, "done", json!({"finishReason": "stop"})),
        ])
    });
    let attached = hub.chat_attach(&owner, &id, "sess-a", 2).await.unwrap();
    let mut attached = attached.value.expect("an active run");
    let events = drain(&mut attached).await;
    assert_eq!(answer_text(&events), " done");
    assert_eq!(
        server.with(|state| state.attach_after_seq.clone()),
        vec!["2"]
    );
    drop(attached);
    server.with(|state| state.attach_script = None);
    let idle = hub.chat_attach(&owner, &id, "sess-a", 0).await.unwrap();
    assert!(idle.value.is_none(), "204 means no active run");
    assert_eq!(hub.open_chat_streams(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn silence_beyond_the_idle_timeout_interrupts_but_keep_alives_do_not() {
    let (server, _profile, hub, id) = signed_in(Duration::from_millis(400)).await;
    let keep_alive = || json!({"send": ": keep-alive\n\n"});
    server.with(|state| {
        state.chat_script = vec![
            sse(1, "start", json!({})),
            sleep_ms(250),
            keep_alive(),
            sleep_ms(250),
            keep_alive(),
            sleep_ms(250),
            sse(2, "answer", json!({"delta": "ok"})),
            sleep_ms(3_000),
            sse(3, "done", json!({"finishReason": "stop"})),
        ]
    });
    let mut stream = hub
        .chat_start(&ChatOwner::new(), &id, "sess-a", turn("q"))
        .await
        .unwrap();
    let events = drain(&mut stream).await;
    assert_eq!(answer_text(&events), "ok");
    let Event::Interrupted { error, .. } = &events.last().unwrap().event else {
        panic!("interrupted expected");
    };
    assert!(error.has_reason("idleTimeout"));
    drop(stream);
    wait_for(&server, |state| state.stream_disconnects == 1).await;
    assert_eq!(server.with(|state| state.stop_calls), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_the_owner_may_stop_or_detach_and_stop_reaches_the_server() {
    let (server, _profile, hub, id) = signed_in(Duration::from_secs(30)).await;
    server.with(|state| state.chat_script = long_script());
    let owner = ChatOwner::new();
    let stranger = ChatOwner::new();
    let mut stream = hub
        .chat_start(&owner, &id, "sess-a", turn("q"))
        .await
        .unwrap();
    let stream_id = stream.stream_id.clone();
    let error = hub.chat_stop(&stranger, &stream_id).await.unwrap_err();
    assert_eq!(error.code, Code::NotFound);
    assert!(!hub.chat_detach(&stranger, &stream_id));
    assert_eq!(server.with(|state| state.stop_calls), 0);
    assert!(hub.chat_stop(&owner, &stream_id).await.unwrap());
    assert_eq!(server.with(|state| state.stop_calls), 1);
    // Detach ends the local stream without another stop.
    assert!(hub.chat_detach(&owner, &stream_id));
    let rest = drain(&mut stream).await;
    assert!(rest.iter().all(|event| !event.event.is_terminal()));
    drop(stream);
    assert!(
        !hub.chat_detach(&owner, &stream_id),
        "a closed stream is gone"
    );
    assert_eq!(server.with(|state| state.stop_calls), 1);
    let error = hub.chat_stop(&owner, &stream_id).await.unwrap_err();
    assert!(error.has_reason("streamNotFound"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn at_most_two_streams_per_connection() {
    let (server, _profile, hub, id) = signed_in(Duration::from_secs(30)).await;
    server.with(|state| state.chat_script = long_script());
    let owner = ChatOwner::new();
    let first = hub
        .chat_start(&owner, &id, "sess-a", turn("q"))
        .await
        .unwrap();
    let _second = hub
        .chat_start(&owner, &id, "sess-b", turn("q"))
        .await
        .unwrap();
    let error = hub
        .chat_start(&ChatOwner::new(), &id, "sess-c", turn("q"))
        .await
        .unwrap_err();
    assert_eq!(error.code, Code::RateLimited);
    assert!(error.has_reason("chatStreamLimit"));
    assert_eq!(
        server.with(|state| state.chat_calls),
        2,
        "the third run never started"
    );
    drop(first);
    hub.chat_start(&owner, &id, "sess-c", turn("q"))
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn invalid_turns_are_rejected_before_any_request() {
    let (server, _profile, hub, id) = signed_in(Duration::from_secs(5)).await;
    let owner = ChatOwner::new();
    for bad in [
        ChatTurn {
            query: "   ".into(),
            ..ChatTurn::default()
        },
        ChatTurn {
            query: "x".repeat(4001),
            ..ChatTurn::default()
        },
        ChatTurn {
            retry_message_id: None,
            query: "q".into(),
            kb_ids: vec!["../kb".into()],
            doc_ids: Vec::new(),
        },
    ] {
        let error = hub
            .chat_start(&owner, &id, "sess-a", bad)
            .await
            .unwrap_err();
        assert_eq!(error.code, Code::InvalidRequest);
    }
    assert_eq!(server.with(|state| state.chat_calls), 0);
}

#[tokio::test]
async fn retry_is_capability_gated_and_access_loss_is_terminal_without_done() {
    let (server, _profile, hub, id) = signed_in(Duration::from_secs(5)).await;
    let owner = ChatOwner::new();
    let retry = || ChatTurn {
        retry_message_id: Some("failed-id".into()),
        ..turn("original question")
    };
    assert!(
        hub.chat_start(&owner, &id, "sess-a", retry())
            .await
            .is_err()
    );
    assert_eq!(server.with(|s| s.chat_calls), 0);
    server.with(|s| {
        s.retry_turn_supported = true;
        s.chat_script = vec![
            sse(
                1,
                "diagnostics",
                json!({"rerankOutcome":"no_model","vectorSkipped":"unavailable"}),
            ),
            sse(
                2,
                "error",
                json!({"code":"not_found","message":"not for display"}),
            ),
            sse(3, "answer", json!({"delta":"stale text"})),
        ];
    });
    hub.refresh_server_info(&id, None).await.unwrap();
    let mut stream = hub
        .chat_start(&owner, &id, "sess-a", retry())
        .await
        .unwrap();
    let events = drain(&mut stream).await;
    assert_eq!(
        server.with(|s| s.last_chat_body.clone().unwrap()["retryMessageId"].clone()),
        json!("failed-id")
    );
    assert_eq!(events.len(), 2);
    assert!(
        matches!(&events[0].event,Event::Diagnostics{vector_skipped:Some(true),rerank_outcome:Some(value)} if value=="no_model")
    );
    assert!(matches!(&events[1].event,Event::Interrupted{error,..} if error.code==Code::NotFound));
}

#[tokio::test]
async fn replay_unavailable_never_becomes_a_completed_answer() {
    let (server, _profile, hub, id) = signed_in(Duration::from_secs(5)).await;
    server.with(|s| {
        s.attach_script = Some(vec![sse(
            10,
            "error",
            json!({"code":"conflict","details":{"replayUnavailable":true}}),
        )])
    });
    let mut stream = hub
        .chat_attach(&ChatOwner::new(), &id, "sess-a", 9)
        .await
        .unwrap()
        .value
        .unwrap();
    let events = drain(&mut stream).await;
    assert!(
        matches!(&events[0].event,Event::Interrupted{error,..} if error.has_reason("replay_unavailable"))
    );
}
