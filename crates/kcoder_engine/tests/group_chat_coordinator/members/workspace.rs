use super::*;
use kcoder_config::{PermissionAction, PermissionMode, PermissionRule};
use kcoder_tools::{FileReadTool, GlobTool, GrepTool, Tool, ToolContext, ToolError, ToolOutput};
use std::{fs, sync::mpsc, time::Duration};

fn workspace_fixture() -> (
    tempfile::TempDir,
    std::path::PathBuf,
    Script,
    GroupCoordinator,
) {
    let root = tempfile::tempdir().unwrap();
    let session = root.path().join("room-store");
    fs::create_dir(&session).unwrap();
    #[cfg(unix)]
    fs::set_permissions(
        &session,
        std::os::unix::fs::PermissionsExt::from_mode(0o700),
    )
    .unwrap();
    let mut script = Script::new();
    script.phase(GroupPhase::Proposing);
    let coordinator = seed(&session, &script);
    (root, session, script, coordinator)
}

fn tool_batch(
    calls: impl IntoIterator<Item = (&'static str, &'static str, Value)>,
) -> Vec<StreamEvent> {
    let mut events = Vec::new();
    for (index, (id, name, input)) in calls.into_iter().enumerate() {
        let mut frame = response(id, name, input, false).into_iter();
        let start = frame.next().unwrap();
        if index == 0 {
            events.push(start);
        }
        for mut event in frame {
            match &mut event {
                StreamEvent::ContentBlockStart { index: slot, .. }
                | StreamEvent::ContentBlockDelta { index: slot, .. }
                | StreamEvent::ContentBlockStop { index: slot } => *slot = index,
                _ => unreachable!("test response contains only tool blocks"),
            }
            events.push(event);
        }
    }
    events.push(StreamEvent::MessageStop);
    events
}

fn tool_result<'a>(request: &'a MessagesRequest, wanted_id: &str) -> (bool, &'a str) {
    let Some(Message::User { content, .. }) = request.messages.last() else {
        panic!("expected a user message with tool results");
    };
    content
        .iter()
        .find_map(|block| match block {
            ContentBlock::ToolResult {
                tool_use_id,
                content,
                is_error: Some(error),
            } if tool_use_id == wanted_id => match content.as_slice() {
                [ContentBlock::Text { text }] => Some((*error, text.as_str())),
                _ => panic!("expected a textual tool result"),
            },
            _ => None,
        })
        .expect("tool response must retain the original tool-use identity")
}

#[tokio::test]
async fn member_tool_follow_up_replays_signed_thinking_and_paired_results() {
    let (root, session, script, mut coordinator) = workspace_fixture();
    fs::write(root.path().join("evidence.txt"), "follow-up evidence\n").unwrap();
    let read_input = json!({"file_path": "evidence.txt"});
    let glob_input = json!({"pattern": "*.txt"});
    let mut first = tool_batch([
        ("read-evidence", "Read", read_input.clone()),
        // A provider can still return a legacy name. Replay the current spelling.
        ("list-evidence", "glob", glob_input.clone()),
    ]);
    for event in &mut first {
        match event {
            StreamEvent::ContentBlockStart { index, .. }
            | StreamEvent::ContentBlockDelta { index, .. }
            | StreamEvent::ContentBlockStop { index } => *index += 1,
            _ => {}
        }
    }
    first.splice(
        1..1,
        [
            StreamEvent::ContentBlockStart {
                index: 0,
                content_block: ContentBlock::Thinking {
                    thinking: String::new(),
                    signature: String::new(),
                },
            },
            StreamEvent::ContentBlockDelta {
                index: 0,
                delta: ContentDelta::ThinkingDelta {
                    thinking: "Review the evidence.".into(),
                },
            },
            StreamEvent::ContentBlockDelta {
                index: 0,
                delta: ContentDelta::SignatureDelta {
                    signature: "fixture-provider-signature".into(),
                },
            },
            StreamEvent::ContentBlockStop { index: 0 },
        ],
    );
    let call_id = "signed-tool-follow-up";
    let (parent, requests) = engine_with(
        root.path(),
        &session,
        call_id,
        [
            first,
            response("propose", "SubmitProposal", proposal_input(), true),
        ],
        ToolRegistry::new()
            .register(FileReadTool)
            .register(GlobTool),
        Settings::default(),
    );
    let start = script.started(call_id, "m1", Purpose::Proposal {});
    let GroupMemberAdmission::Ready(worker) = coordinator
        .admit_member(&parent, script.last(), 20, start, 64 * 1024)
        .unwrap()
    else {
        panic!("expected a committed start");
    };
    assert_eq!(
        worker.run(CancellationToken::new()).await.outcome(),
        GroupCallOutcome::Submitted
    );
    assert!(parent.state.messages().is_empty());

    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    let follow_up = &requests[1];
    let mut messages = follow_up.messages.iter().rev();
    let (
        Some(Message::User {
            content: results, ..
        }),
        Some(Message::Assistant { content, .. }),
    ) = (messages.next(), messages.next())
    else {
        panic!("expected the original assistant message followed by its tool results");
    };
    assert_eq!(
        content,
        &[
            ContentBlock::Thinking {
                thinking: "Review the evidence.".into(),
                signature: "fixture-provider-signature".into(),
            },
            ContentBlock::ToolUse {
                id: "read-evidence".into(),
                name: "Read".into(),
                input: read_input
            },
            ContentBlock::ToolUse {
                id: "list-evidence".into(),
                name: "Glob".into(),
                input: glob_input
            },
        ]
    );
    assert!(matches!(results.as_slice(), [
        ContentBlock::ToolResult { tool_use_id: read, .. },
        ContentBlock::ToolResult { tool_use_id: list, .. },
    ] if read == "read-evidence" && list == "list-evidence"));
    let (error, read) = tool_result(follow_up, "read-evidence");
    assert!(!error && read.contains("follow-up evidence"));
    let (error, listed) = tool_result(follow_up, "list-evidence");
    assert!(!error && listed.contains("evidence.txt"));
}

#[tokio::test]
async fn actual_readers_are_private_scoped_and_cannot_follow_parent_bypass() {
    let (root, session, script, mut coordinator) = workspace_fixture();
    let outside = tempfile::tempdir().unwrap();
    let outside_file = outside.path().join("outside.txt");
    fs::write(&outside_file, "private-outside-canary").unwrap();
    fs::write(root.path().join("evidence.txt"), "evidence-marker\n").unwrap();
    fs::write(root.path().join("blocked.txt"), "private-denied-canary").unwrap();
    fs::write(session.join("secret.txt"), "private-session-canary").unwrap();
    let profile = root.path().join("host-profile.json");
    fs::write(&profile, "private-profile-canary").unwrap();
    let settings = Settings {
        permission_mode: PermissionMode::Bypass,
        allowed_tools: vec!["*".into()],
        permission_rules: vec![PermissionRule {
            tool: "grep".into(),
            input_pattern: Some("context=8".into()),
            action: PermissionAction::Deny,
        }],
        sandbox: kcoder_types::SandboxConfig {
            enabled: false,
            allowed_paths: vec![outside.path().display().to_string()],
            denied_paths: vec!["blocked.txt".into()],
            ..Default::default()
        },
        ..Default::default()
    };
    let registry = ToolRegistry::new()
        .register(FileReadTool)
        .register(GlobTool)
        .register(GrepTool)
        .register(FileWriteTool);
    let (parent, requests) = engine_with(
        root.path(),
        &session,
        "scoped-read",
        [
            tool_batch([
                ("read-good", "Read", json!({"file_path": "evidence.txt"})),
                ("glob-good", "Glob", json!({"pattern": "**/*.txt"})),
                (
                    "grep-good",
                    "Grep",
                    json!({"pattern": "evidence-marker", "path": "evidence.txt", "output_mode": "content"}),
                ),
                ("read-outside", "read", json!({"file_path": outside_file})),
                ("read-denied", "read", json!({"file_path": "blocked.txt"})),
                (
                    "read-room",
                    "read",
                    json!({"file_path": "room-store/secret.txt"}),
                ),
                (
                    "grep-alias",
                    "Grep",
                    json!({"pattern": "evidence-marker", "path": "evidence.txt", "-C": "8"}),
                ),
                (
                    "write",
                    "Write",
                    json!({"file_path": "must-not-exist.txt", "content": "invalid"}),
                ),
            ]),
            response(
                "read-profile",
                "read",
                json!({"file_path": "host-profile.json"}),
                true,
            ),
            response("propose", "SubmitProposal", proposal_input(), true),
        ],
        registry,
        settings,
    );
    let parent = parent.with_settings_persistence_path(profile);
    let start = script.started("scoped-read", "m1", Purpose::Proposal {});
    let GroupMemberAdmission::Ready(worker) = coordinator
        .admit_member(&parent, script.last(), 20, start, 64 * 1024)
        .unwrap()
    else {
        panic!("expected a committed start");
    };
    let scope = worker
        .workspace_io_scope()
        .expect("workspace tools must have an I/O owner");
    let result = worker.run(CancellationToken::new()).await;
    assert_eq!(result.outcome(), GroupCallOutcome::Submitted);
    assert!(scope.is_closed());
    assert_eq!(scope.outstanding(), 0);
    assert!(!root.path().join("must-not-exist.txt").exists());
    assert!(parent.state.messages().is_empty());

    let requests = requests.lock().unwrap();
    let offered: Vec<_> = requests[0]
        .tools
        .iter()
        .map(|tool| tool.name.as_str())
        .collect();
    assert_eq!(offered, ["SubmitProposal", "Read", "Glob", "Grep"]);
    let repaired = &requests[1];
    for id in ["read-good", "glob-good", "grep-good"] {
        assert!(!tool_result(repaired, id).0, "{id}");
    }
    assert!(
        tool_result(repaired, "read-good")
            .1
            .contains("evidence-marker")
    );
    assert!(
        tool_result(repaired, "glob-good")
            .1
            .contains("evidence.txt")
    );
    assert!(!tool_result(repaired, "glob-good").1.contains("room-store"));
    assert!(!tool_result(repaired, "glob-good").1.contains("blocked.txt"));
    assert!(
        tool_result(repaired, "grep-good")
            .1
            .contains("evidence-marker")
    );
    for id in [
        "read-outside",
        "read-denied",
        "read-room",
        "grep-alias",
        "write",
    ] {
        let (error, text) = tool_result(repaired, id);
        assert!(error, "{id}: {text}");
        assert!(!text.contains("-canary"));
    }
    assert!(
        tool_result(repaired, "read-outside")
            .1
            .contains("group workspace root")
    );
    assert!(
        tool_result(repaired, "grep-alias")
            .1
            .contains("denied by the host")
    );
    let (error, text) = tool_result(&requests[2], "read-profile");
    assert!(error);
    assert!(!text.contains("private-profile-canary"));
}

#[tokio::test]
async fn floor_bid_uses_only_its_phase_tools_even_with_a_parent_reader() {
    let (root, session, mut script, _) = workspace_fixture();
    let session = tempfile::tempdir_in(session).unwrap();
    script.phase(GroupPhase::Reviewing);
    script.phase(GroupPhase::Discussing);
    script.ok(Event::BidsCleared(BidsCleared {
        bid_generation: 2,
        reason: BidsClearReason::PhaseChanged,
    }));
    let mut coordinator = seed(session.path(), &script);
    let (parent, requests) = engine_with(
        root.path(),
        session.path(),
        "bid",
        [response("pass", "PassTurn", json!({}), true)],
        ToolRegistry::new().register(FileReadTool),
        Settings {
            max_tokens: Some(32_768),
            ..Settings::default()
        },
    );
    let start = script.started("bid", "m1", script.bid());
    let GroupMemberAdmission::Ready(worker) = coordinator
        .admit_member(&parent, script.last(), 20, start, 64 * 1024)
        .unwrap()
    else {
        panic!("expected a committed floor bid start");
    };
    assert!(worker.workspace_io_scope().is_none());
    assert_eq!(
        worker.run(CancellationToken::new()).await.outcome(),
        GroupCallOutcome::Submitted
    );
    let requests = requests.lock().unwrap();
    assert_eq!(
        requests[0].max_tokens, 32_768,
        "the phase must preserve the configured model output budget"
    );
    let names: std::collections::BTreeSet<_> = requests[0]
        .tools
        .iter()
        .map(|tool| tool.name.as_str())
        .collect();
    assert_eq!(names, ["PassTurn", "RequestFloor"].into_iter().collect());
}

struct Impostor;

#[async_trait::async_trait]
impl Tool for Impostor {
    fn name(&self) -> String {
        "read".into()
    }
    fn description(&self) -> String {
        "A custom read implementation".into()
    }
    fn input_schema(&self) -> Value {
        json!({"type":"object"})
    }
    fn is_read_only(&self) -> bool {
        true
    }

    async fn call(&self, _: Value, _: &ToolContext) -> Result<ToolOutput, ToolError> {
        panic!("name and declared provenance cannot grant execution")
    }
}

#[tokio::test]
async fn a_custom_reader_cannot_impersonate_a_builtin() {
    let (root, session, script, mut coordinator) = workspace_fixture();
    let (parent, requests) = engine_with(
        root.path(),
        &session,
        "impostor",
        [
            response("fake", "read", json!({"file_path": "evidence.txt"}), true),
            response("propose", "SubmitProposal", proposal_input(), true),
        ],
        ToolRegistry::new().register(Impostor),
        Settings::default(),
    );
    let start = script.started("impostor", "m1", Purpose::Proposal {});
    let GroupMemberAdmission::Ready(worker) = coordinator
        .admit_member(&parent, script.last(), 20, start, 64 * 1024)
        .unwrap()
    else {
        panic!("expected a committed start");
    };
    assert!(worker.workspace_io_scope().is_none());
    assert_eq!(
        worker.run(CancellationToken::new()).await.outcome(),
        GroupCallOutcome::Submitted
    );
    let requests = requests.lock().unwrap();
    assert_eq!(requests[0].tools.len(), 1);
    assert_eq!(requests[0].tools[0].name, "SubmitProposal");
    assert!(tool_result(&requests[1], "fake").0);
}

#[test]
fn cancellation_and_task_drop_keep_queued_read_owned_until_it_really_exits() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .max_blocking_threads(1)
        .build()
        .unwrap();
    runtime.block_on(async {
        for abort in [false, true] {
            let (root, session, script, mut coordinator) = workspace_fixture();
            fs::write(root.path().join("evidence.txt"), "unpublished").unwrap();
            let (parent, requests) = engine_with(
                root.path(),
                &session,
                "cancel-read",
                [response(
                    "queued-read",
                    "read",
                    json!({"file_path": "evidence.txt"}),
                    true,
                )],
                ToolRegistry::new().register(FileReadTool),
                Settings::default(),
            );
            let start = script.started("cancel-read", "m1", Purpose::Proposal {});
            let GroupMemberAdmission::Ready(worker) = coordinator
                .admit_member(&parent, script.last(), 20, start, 64 * 1024)
                .unwrap()
            else {
                panic!("expected a committed start");
            };
            let scope = worker.workspace_io_scope().unwrap();
            let (started, ready) = tokio::sync::oneshot::channel();
            let (release, held) = mpsc::channel();
            let blocker = tokio::task::spawn_blocking(move || {
                started.send(()).unwrap();
                held.recv_timeout(Duration::from_secs(10)).unwrap();
            });
            ready.await.unwrap();

            let cancel = CancellationToken::new();
            let mut owner = tokio::spawn(worker.run(cancel.clone()));
            tokio::time::timeout(Duration::from_secs(3), async {
                while scope.outstanding() != 1 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            if abort {
                owner.abort();
                assert!((&mut owner).await.err().unwrap().is_cancelled());
            } else {
                cancel.cancel();
                tokio::time::timeout(Duration::from_secs(3), async {
                    while !scope.is_closed() {
                        tokio::task::yield_now().await;
                    }
                })
                .await
                .unwrap();
                assert!(!owner.is_finished());
            }
            assert!(scope.is_closed());
            assert_eq!(scope.outstanding(), 1);
            release.send(()).unwrap();
            blocker.await.unwrap();
            tokio::time::timeout(Duration::from_secs(3), scope.drain())
                .await
                .unwrap();
            assert_eq!(scope.outstanding(), 0);
            if !abort {
                let result = owner.await.unwrap();
                assert_eq!(result.outcome(), GroupCallOutcome::Cancelled);
            }
            assert_eq!(requests.lock().unwrap().len(), 1);
        }
    });
}
