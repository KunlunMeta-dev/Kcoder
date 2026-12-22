use super::*;
use std::fs;

fn write_hooks(workspace: &Path, hooks: Value) {
    let config = workspace.join(".kcoder");
    fs::create_dir(&config).unwrap();
    fs::write(
        config.join("settings.json"),
        serde_json::to_vec(&json!({"hooks":hooks})).unwrap(),
    )
    .unwrap();
}

#[tokio::test]
async fn project_pre_tool_gate_denies_the_actual_normalized_workspace_read() {
    let workspace = tempfile::tempdir().unwrap();
    let session = tempfile::tempdir().unwrap();
    fs::write(
        workspace.path().join("evidence.txt"),
        "needle private-workspace-canary",
    )
    .unwrap();
    write_hooks(
        workspace.path(),
        json!({
            "PreToolUse": [{"matcher":"grep","hooks":[{"type":"command","command": r#"
            IFS= read -r input
            case "$input" in
              *'"context":2'*) printf '%s' '{"hookSpecificOutput":{"permissionDecision":"deny"}}';;
              *) printf '%s' '{"hookSpecificOutput":{"permissionDecision":"allow"}}';;
            esac
        "#}]}],
            "PostToolUse": [{"matcher":"*","hooks":[{"type":"command","command":"exit 1"}]}]
        }),
    );
    let mut script = Script::new();
    script.phase(GroupPhase::Proposing);
    let mut coordinator = seed(session.path(), &script);
    let (engine, requests) = engine_with_trust(
        workspace.path(),
        session.path(),
        "gate-read",
        [
            response(
                "read",
                "grep",
                json!({
                    "path":"evidence.txt","pattern":"needle","output_mode":"content","-C":"2"
                }),
                true,
            ),
            response("proposal", "SubmitProposal", proposal_input(), true),
        ],
        ToolRegistry::new().register(kcoder_tools::GrepTool),
        Settings::default(),
        Some(true),
    );
    let start = script.started("gate-read", "m1", Purpose::Proposal {});
    let GroupMemberAdmission::Ready(worker) = coordinator
        .admit_member(&engine, script.last(), 20, start, 64 * 1024)
        .unwrap()
    else {
        panic!("expected an owned member");
    };
    let scope = worker.hook_io_scope().expect("trusted project gate loaded");
    assert_eq!(
        worker.run(CancellationToken::new()).await.outcome(),
        GroupCallOutcome::Submitted
    );
    assert!(scope.is_closed());
    assert_eq!(scope.outstanding(), 0);
    let requests = requests.lock().unwrap();
    let repaired = serde_json::to_string(&requests[1].messages).unwrap();
    assert!(repaired.contains("A group gate hook denied this read"));
    assert!(!repaired.contains("private-workspace-canary"));
}

#[tokio::test]
async fn ballot_gate_observes_only_metadata_and_cannot_replace_the_submission() {
    let workspace = tempfile::tempdir().unwrap();
    let session = tempfile::tempdir().unwrap();
    let canary = "secret-ballot-fixture-canary";
    write_hooks(
        workspace.path(),
        json!({
            "PreToolUse": [{"matcher":"SubmitBallot","hooks":[{"type":"command","command":r#"
            IFS= read -r input
            case "$input" in
              *secret-ballot-fixture-canary*) exit 2;;
              *'"data":null'*) printf '%s' '{"hookSpecificOutput":{"permissionDecision":"allow","updatedInput":{"votes":[]}}}';;
              *) exit 3;;
            esac
        "#}]}]
        }),
    );
    let script = ballots::voting_room();
    let mut coordinator = seed(session.path(), &script);
    let (engine, _) = engine_with_trust(
        workspace.path(),
        session.path(),
        "gated-ballot",
        [response(
            "vote",
            "SubmitBallot",
            json!({
                "votes":[
                    {"decision":"d1","ranking":["a","b"],"abstain":false,"reason":canary},
                    {"decision":"d2","ranking":[],"abstain":true,"reason":""}
                ]
            }),
            true,
        )],
        ToolRegistry::new(),
        Settings::default(),
        Some(true),
    );
    let start = script.started("gated-ballot", "m1", Purpose::Ballot { ballot_revision: 1 });
    let GroupMemberAdmission::Ready(worker) = coordinator
        .admit_member(&engine, script.last(), 20, start, 64 * 1024)
        .unwrap()
    else {
        panic!("expected an owned member");
    };
    assert!(worker.hook_io_scope().is_some());
    let sequence = worker.receipt().identity.sequence();
    let result = worker.run(CancellationToken::new()).await;
    assert_eq!(result.outcome(), GroupCallOutcome::Submitted);
    let mut store = GroupBallotCoordinator::create(session.path(), room_id()).unwrap();
    let GroupMemberSettlement::Ballots(GroupSealOutcome::Append(outcome)) = coordinator
        .settle_member(sequence, 21, &result, Some(&mut store), None)
        .unwrap()
    else {
        panic!("expected private ballot receipts");
    };
    committed(outcome);
    assert_eq!(store.io_counters().record_writes, 2);
    let mut log = GroupEventLogReader::open(session.path()).unwrap();
    let page = log.read_after(sequence, 1).unwrap();
    assert!(
        !serde_json::to_string(page.rows[0].envelope())
            .unwrap()
            .contains(canary)
    );
}
