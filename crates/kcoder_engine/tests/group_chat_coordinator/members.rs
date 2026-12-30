use super::*;
use kcoder_api::{ApiErrorKind, Provider, ProviderStream};
use kcoder_config::Settings;
use kcoder_engine::QueryEngine;
use kcoder_memory::{MemoryManager, MemoryStore};
use kcoder_permissions::PermissionEngine;
use kcoder_skills::SkillRegistry;
use kcoder_state::AppState;
use kcoder_tools::{DenyAllUserQuestioner, FileWriteTool, ToolRegistry};
use kcoder_types::{
    ContentBlock, ContentDelta, Message, MessagesRequest, StreamEvent, StreamingMessage, Usage,
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};
use tokio_util::sync::CancellationToken;

type Responses = VecDeque<Vec<StreamEvent>>;

#[path = "members/driver.rs"]
mod driver;

#[path = "members/request_settings.rs"]
mod request_settings;

#[cfg(any(target_os = "linux", windows))]
#[path = "members/evidence.rs"]
mod evidence;

#[cfg(any(target_os = "linux", windows))]
#[path = "members/workspace.rs"]
mod workspace;

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
#[path = "members/gates.rs"]
mod gates;

struct MockProvider {
    expected_start: GroupCallId,
    directory: std::path::PathBuf,
    responses: Mutex<Responses>,
    requests: Arc<Mutex<Vec<MessagesRequest>>>,
}

impl Provider for MockProvider {
    fn supports_private_requests(&self) -> bool {
        true
    }

    fn supports_client_runtime_reconfiguration(&self) -> bool {
        false
    }

    fn name(&self) -> &'static str {
        "group-mock"
    }

    fn stream_messages(&self, request: MessagesRequest) -> Result<ProviderStream, ApiErrorKind> {
        let mut watcher = GroupProjectionReader::open(&self.directory, room_id()).unwrap();
        watcher.refresh().unwrap();
        assert!(watcher.projection().call(&self.expected_start).is_some());
        assert!(request.suppress_debug_capture);
        assert!(request.debug_session_id.is_none());
        self.requests.lock().unwrap().push(request);
        let events = self.responses.lock().unwrap().pop_front().unwrap();
        Ok(Box::pin(futures::stream::iter(events.into_iter().map(Ok))))
    }
}

fn engine(
    root: &Path,
    expected_start: &str,
    responses: impl IntoIterator<Item = Vec<StreamEvent>>,
) -> (QueryEngine, Arc<Mutex<Vec<MessagesRequest>>>) {
    engine_with(
        root,
        root,
        expected_start,
        responses,
        ToolRegistry::new().register(FileWriteTool),
        Settings::default(),
    )
}

fn engine_with(
    root: &Path,
    session: &Path,
    expected_start: &str,
    responses: impl IntoIterator<Item = Vec<StreamEvent>>,
    tools: ToolRegistry,
    settings: Settings,
) -> (QueryEngine, Arc<Mutex<Vec<MessagesRequest>>>) {
    engine_with_trust(
        root,
        session,
        expected_start,
        responses,
        tools,
        settings,
        None,
    )
}

fn engine_with_trust(
    root: &Path,
    session: &Path,
    expected_start: &str,
    responses: impl IntoIterator<Item = Vec<StreamEvent>>,
    tools: ToolRegistry,
    settings: Settings,
    trust: Option<bool>,
) -> (QueryEngine, Arc<Mutex<Vec<MessagesRequest>>>) {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let provider = Arc::new(MockProvider {
        expected_start: call(expected_start),
        directory: session.to_owned(),
        responses: Mutex::new(responses.into_iter().collect()),
        requests: Arc::clone(&requests),
    });
    let settings = Settings {
        active_provider: Some("provider-a".into()),
        model: "model-m1".into(),
        ..settings
    };
    let engine = QueryEngine::new_with_folder_trust(
        provider,
        AppState::new(root),
        tools,
        PermissionEngine::from_settings(&settings),
        settings,
        MemoryManager::global_only(MemoryStore::empty()),
        SkillRegistry::load_project_only(root).unwrap(),
        Arc::new(DenyAllUserQuestioner),
        root.to_owned(),
        trust,
    );
    (engine, requests)
}

fn response(id: &str, name: &str, input: Value, terminal: bool) -> Vec<StreamEvent> {
    let mut events = vec![
        StreamEvent::MessageStart {
            message: StreamingMessage {
                id: format!("message-{id}"),
                role: "assistant".into(),
                content: Vec::new(),
                model: "model-m1".into(),
                stop_reason: None,
                stop_sequence: None,
                usage: Some(Usage {
                    input_tokens: 25,
                    output_tokens: 7,
                    total_tokens: Some(32),
                    cache_creation_input_tokens: None,
                    cache_read_input_tokens: Some(12),
                    iterations: None,
                }),
            },
        },
        StreamEvent::ContentBlockStart {
            index: 0,
            content_block: ContentBlock::ToolUse {
                id: id.into(),
                name: name.into(),
                input: json!({}),
            },
        },
        StreamEvent::ContentBlockDelta {
            index: 0,
            delta: ContentDelta::InputJsonDelta {
                partial_json: input.to_string(),
            },
        },
        StreamEvent::ContentBlockStop { index: 0 },
    ];
    if terminal {
        events.push(StreamEvent::MessageStop);
    }
    events
}

fn proposal_input() -> Value {
    json!({"title": "Sample plan", "summary": "", "markdown": "# Plan", "assumptions": [], "risks": []})
}

#[tokio::test]
async fn worker_reads_confirmed_start_repairs_privately_and_settles_once() {
    let temp = tempfile::tempdir().unwrap();
    let mut script = Script::new();
    script.phase(GroupPhase::Proposing);
    let mut coordinator = seed(temp.path(), &script);
    let start = script.started("member-call", "m1", Purpose::Proposal {});
    let (parent, requests) = engine(
        temp.path(),
        "member-call",
        [
            response("bad", "SubmitProposal", json!({}), true),
            response("good", "SubmitProposal", proposal_input(), true),
        ],
    );
    let GroupMemberAdmission::Ready(worker) = coordinator
        .admit_member(&parent, script.last(), 20, start.clone(), 64 * 1024)
        .unwrap()
    else {
        panic!("expected a worker from a confirmed start");
    };
    let started = worker.receipt().identity.sequence();
    assert!(requests.lock().unwrap().is_empty());
    assert!(
        coordinator
            .admit_member(&parent, started, 21, start.clone(), 64 * 1024)
            .is_err()
    );
    let result = worker.run(CancellationToken::new()).await;
    assert_eq!(result.outcome(), GroupCallOutcome::Submitted);
    assert!(parent.state.messages().is_empty());
    {
        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        assert_eq!(
            requests[0]
                .tools
                .iter()
                .map(|tool| tool.name.as_str())
                .collect::<Vec<_>>(),
            vec!["SubmitProposal"]
        );
        assert!(
            matches!(requests[1].messages.last(), Some(Message::User { content, .. })
            if matches!(&content[0], ContentBlock::ToolResult { tool_use_id, is_error: Some(true), .. } if tool_use_id == "bad"))
        );
    }
    let GroupMemberSettlement::Append(outcome) = coordinator
        .settle_member(started, 22, &result, None, None)
        .unwrap()
    else {
        panic!("expected a public proposal");
    };
    let settled = committed(outcome).identity.sequence();
    let end = &coordinator
        .projection()
        .call(&start.call_id)
        .unwrap()
        .settlement
        .as_ref()
        .unwrap()
        .settled;
    assert!(matches!(
        end.submission,
        Some(AcceptedSubmission::Proposal(_))
    ));
    assert_eq!(end.usage.budget_tokens(), Some(64));
    assert!(
        matches!(end.usage, GroupCallUsage::Measured(usage) if usage.cache_read_input_tokens == Some(24))
    );
    assert!(
        coordinator
            .settle_member(settled, 23, &result, None, None)
            .is_err()
    );
    let mut new = start;
    new.call_id = call("second-attempt");
    new.retry_of = Some(call("member-call"));
    assert!(
        coordinator
            .admit_member(&parent, settled, 23, new, 64 * 1024)
            .is_err()
    );
}

#[tokio::test]
async fn truncated_response_and_cancelled_dispatch_have_distinct_receipts() {
    let temp = tempfile::tempdir().unwrap();
    let mut script = Script::new();
    script.phase(GroupPhase::Proposing);
    let mut coordinator = seed(temp.path(), &script);
    let start = script.started("partial", "m1", Purpose::Proposal {});
    let (parent, _) = engine(
        temp.path(),
        "partial",
        [response(
            "partial",
            "SubmitProposal",
            proposal_input(),
            false,
        )],
    );
    let GroupMemberAdmission::Ready(worker) = coordinator
        .admit_member(&parent, script.last(), 20, start.clone(), 64 * 1024)
        .unwrap()
    else {
        panic!("expected a confirmed worker");
    };
    let sequence = worker.receipt().identity.sequence();
    let result = worker.run(CancellationToken::new()).await;
    assert_eq!(result.outcome(), GroupCallOutcome::ProviderError);
    let GroupMemberSettlement::Append(append) = coordinator
        .settle_member(sequence, 21, &result, None, None)
        .unwrap()
    else {
        panic!("expected provider-error settlement");
    };
    let sequence = committed(append).identity.sequence();
    assert_eq!(coordinator.projection().proposals().count(), 0);

    let mut retry = start;
    retry.retry_of = Some(retry.call_id);
    retry.call_id = call("retry");
    assert!(
        coordinator
            .admit_member(&parent, sequence, 22, retry, 64 * 1024)
            .is_err()
    );

    let other = tempfile::tempdir().unwrap();
    let mut coordinator = seed(other.path(), &script);
    let (parent, requests) = engine(other.path(), "cancelled", []);
    let start = script.started("cancelled", "m1", Purpose::Proposal {});
    let GroupMemberAdmission::Ready(worker) = coordinator
        .admit_member(&parent, script.last(), 22, start, 64 * 1024)
        .unwrap()
    else {
        panic!("expected a confirmed start");
    };
    let sequence = worker.receipt().identity.sequence();
    let cancel = CancellationToken::new();
    cancel.cancel();
    let result = worker.run(cancel).await;
    assert_eq!(result.outcome(), GroupCallOutcome::Cancelled);
    assert!(requests.lock().unwrap().is_empty());
    assert!(
        coordinator
            .settle_member(sequence, 23, &result, None, None)
            .is_err()
    );
    let paused = committed(
        coordinator
            .command(sequence, 24, GroupRoomCommand::Pause)
            .unwrap(),
    )
    .identity
    .sequence();
    let GroupMemberSettlement::Append(outcome) = coordinator
        .settle_member(paused, 25, &result, None, None)
        .unwrap()
    else {
        panic!("expected cancellation");
    };
    committed(outcome);
    let end = &coordinator
        .projection()
        .call(&call("cancelled"))
        .unwrap()
        .settlement
        .as_ref()
        .unwrap()
        .settled;
    assert_eq!(end.usage, GroupCallUsage::Unknown {});
    assert_eq!(end.response_effect, Some(GroupResponseEffect::NotCounted));
}

#[tokio::test]
async fn model_ballot_is_durable_only_through_the_private_store() {
    let temp = tempfile::tempdir().unwrap();
    let script = ballots::voting_room();
    let mut coordinator = seed(temp.path(), &script);
    let start = script.started("private", "m1", Purpose::Ballot { ballot_revision: 1 });
    let canary = "only the sealed ballot may have this reason";
    let (parent, _) = engine(
        temp.path(),
        "private",
        [response(
            "vote",
            "SubmitBallot",
            json!({
                "votes": [
                    {"decision": "d1", "ranking": ["a", "b"], "abstain": false, "reason": canary},
                    {"decision": "d2", "ranking": [], "abstain": true, "reason": ""}
                ]
            }),
            true,
        )],
    );
    let GroupMemberAdmission::Ready(worker) = coordinator
        .admit_member(&parent, script.last(), 20, start, 64 * 1024)
        .unwrap()
    else {
        panic!("expected a confirmed ballot call");
    };
    let sequence = worker.receipt().identity.sequence();
    let result = worker.run(CancellationToken::new()).await;
    assert_eq!(result.outcome(), GroupCallOutcome::Submitted);
    assert!(
        coordinator
            .settle_member(sequence, 21, &result, None, None)
            .is_err()
    );
    assert_eq!(coordinator.refresh().unwrap().log.last_sequence, sequence);
    let mut store = GroupBallotCoordinator::create(temp.path(), room_id()).unwrap();
    let GroupMemberSettlement::Ballots(GroupSealOutcome::Append(outcome)) = coordinator
        .settle_member(sequence, 22, &result, Some(&mut store), None)
        .unwrap()
    else {
        panic!("expected a durable sealed result");
    };
    committed(outcome);
    assert_eq!(store.io_counters().record_writes, 2);
    let mut log = GroupEventLogReader::open(temp.path()).unwrap();
    let page = log.read_after(sequence, 1).unwrap();
    let serialized = serde_json::to_string(page.rows[0].envelope()).unwrap();
    assert!(!serialized.contains(canary));
    assert!(serialized.contains("ballots_sealed"));
    assert!(parent.state.messages().is_empty());
}
