use super::*;
use kcoder_config::{PermissionAction, PermissionRule};
use kcoder_tools::FileReadTool;
use sha2::{Digest, Sha256};
use std::{fs, sync::mpsc, time::Duration};

fn speaking() -> (
    tempfile::TempDir,
    tempfile::TempDir,
    Script,
    GroupCoordinator,
) {
    let workspace = tempfile::tempdir().unwrap();
    let session = tempfile::tempdir().unwrap();
    let mut script = discussing();
    script.grant("evidence-floor", "m1");
    let coordinator = seed(session.path(), &script);
    (workspace, session, script, coordinator)
}

fn post(references: Value) -> Vec<StreamEvent> {
    response(
        "message",
        "PostMessage",
        json!({
            "content": "The workspace supports the proposal.",
            "evidence": references,
        }),
        true,
    )
}

fn speak_start(script: &Script) -> CallStarted {
    script.started(
        "evidence-speech",
        "m1",
        Purpose::Speak {
            floor_token: token("evidence-floor"),
        },
    )
}

#[tokio::test]
async fn only_verified_bounded_excerpts_reach_the_log_and_next_member() {
    let (workspace, session, script, mut coordinator) = speaking();
    let source = workspace.path().join("evidence.txt");
    let excerpt = "quoted-first\r\nquoted-second\r\n";
    fs::write(&source, format!("outside-range\r\n{excerpt}")).unwrap();
    fs::write(workspace.path().join("private.txt"), "deny-canary\n").unwrap();
    fs::write(
        workspace.path().join("candidate.txt"),
        "OPENAI_API_KEY =\n\"credential-fixture-value\"\nsecret-tail-marker\n",
    )
    .unwrap();
    let external = tempfile::tempdir().unwrap();
    let external_file = external.path().join("external.txt");
    fs::write(&external_file, "outside-workspace-canary\n").unwrap();
    let settings = Settings {
        permission_rules: vec![PermissionRule {
            tool: "read".into(),
            input_pattern: Some("file_path=private.txt".into()),
            action: PermissionAction::Deny,
        }],
        ..Settings::default()
    };
    let (parent, _) = engine_with(
        workspace.path(),
        session.path(),
        "evidence-speech",
        [post(json!([
            {"path": "evidence.txt", "startLine": 2, "endLine": 3},
            {"path": "./private.txt", "startLine": 1, "endLine": 1},
            {"path": external_file, "startLine": 1, "endLine": 1},
            {"path": "evidence.txt", "startLine": 3, "endLine": 4},
            {"path": "candidate.txt", "startLine": 3, "endLine": 3}
        ]))],
        ToolRegistry::new().register(FileReadTool),
        settings,
    );
    let GroupMemberAdmission::Ready(worker) = coordinator
        .admit_member(&parent, script.last(), 20, speak_start(&script), 64 * 1024)
        .unwrap()
    else {
        panic!("expected a confirmed speech start");
    };
    let sequence = worker.receipt().identity.sequence();
    let result = worker.run(CancellationToken::new()).await;
    assert_eq!(result.outcome(), GroupCallOutcome::Submitted);
    // Settling preserves what the held read verified, even if the file changes.
    fs::write(&source, "changed-after-verification").unwrap();
    let GroupMemberSettlement::Append(append) = coordinator
        .settle_member(sequence, 21, &result, None, None)
        .unwrap()
    else {
        panic!("expected a public settlement");
    };
    let settled = committed(append).identity.sequence();
    drop(coordinator);

    let mut coordinator = reopen(session.path());
    coordinator.refresh().unwrap();
    let checks = &coordinator
        .projection()
        .call(&call("evidence-speech"))
        .unwrap()
        .settlement
        .as_ref()
        .unwrap()
        .settled
        .evidence_checks;
    assert_eq!(checks.len(), 5);
    let GroupEvidenceCheck::Verified(verified) = &checks[0] else {
        panic!("expected a verified excerpt");
    };
    assert_eq!(verified.excerpt(), excerpt);
    assert_eq!(
        verified.excerpt_sha256(),
        format!("{:x}", Sha256::digest(excerpt))
    );
    let failures: Vec<_> = checks[1..]
        .iter()
        .map(|check| match check {
            GroupEvidenceCheck::Unverifiable(failure) => failure.reason,
            _ => panic!("unexpected verified excerpt"),
        })
        .collect();
    assert_eq!(
        failures,
        [
            EvidenceFailureReason::ReadDenied,
            EvidenceFailureReason::OutsideWorkspace,
            EvidenceFailureReason::LineRangeInvalid,
            EvidenceFailureReason::ReadDenied,
        ]
    );

    let room = coordinator.projection().room().unwrap();
    let next = CallStarted {
        call_id: call("next-member"),
        member_id: member("m2"),
        purpose: Purpose::FloorBid {
            round_sequence: room.floor.round_sequence,
            bid_generation: room.floor.bid_generation,
        },
        snapshot: GroupPhaseSnapshot {
            phase: room.phase,
            charter_revision: room.charter_revision,
            phase_generation: room.phase_generation,
            input_event_watermark: settled,
        },
        model_selection: model("m2"),
        retry_of: None,
    };
    let (next_parent, requests) = engine_with(
        workspace.path(),
        session.path(),
        "next-member",
        [response("pass", "PassTurn", json!({}), true)],
        ToolRegistry::new().register(FileReadTool),
        Settings::default(),
    );
    next_parent.settings.write().unwrap().model = "model-m2".into();
    let GroupMemberAdmission::Ready(next_worker) = coordinator
        .admit_member(&next_parent, settled, 22, next, 64 * 1024)
        .unwrap()
    else {
        panic!("expected the next member's confirmed start");
    };
    assert_eq!(
        next_worker.run(CancellationToken::new()).await.outcome(),
        GroupCallOutcome::Submitted
    );
    let requests = requests.lock().unwrap();
    let rendered = serde_json::to_string(&requests[0].messages).unwrap();
    assert!(rendered.contains("quoted-first") && rendered.contains("quoted-second"));
    for private in [
        "outside-range",
        "deny-canary",
        "outside-workspace-canary",
        "secret-tail-marker",
        "credential-fixture-value",
        "changed-after-verification",
        "private.txt",
        "candidate.txt",
        "external.txt",
    ] {
        assert!(
            !rendered.contains(private),
            "a private marker escaped: {private}"
        );
    }
}

#[test]
fn cancelling_during_verification_drains_the_read_and_keeps_the_speech_private() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .max_blocking_threads(1)
        .build()
        .unwrap();
    runtime.block_on(async {
        let (workspace, session, script, mut coordinator) = speaking();
        fs::write(
            workspace.path().join("evidence.txt"),
            "private-before-settlement",
        )
        .unwrap();
        let (parent, _) = engine_with(
            workspace.path(),
            session.path(),
            "evidence-speech",
            [post(
                json!([{"path":"evidence.txt","startLine":1,"endLine":1}]),
            )],
            ToolRegistry::new().register(FileReadTool),
            Settings::default(),
        );
        let GroupMemberAdmission::Ready(worker) = coordinator
            .admit_member(&parent, script.last(), 20, speak_start(&script), 64 * 1024)
            .unwrap()
        else {
            panic!("expected a confirmed speech start");
        };
        let sequence = worker.receipt().identity.sequence();
        let scope = worker.workspace_io_scope().unwrap();
        let (started, ready) = tokio::sync::oneshot::channel();
        let (release, held) = mpsc::channel();
        let blocker = tokio::task::spawn_blocking(move || {
            started.send(()).unwrap();
            held.recv_timeout(Duration::from_secs(10)).unwrap();
        });
        ready.await.unwrap();
        let cancel = CancellationToken::new();
        let owner = tokio::spawn(worker.run(cancel.clone()));
        tokio::time::timeout(Duration::from_secs(3), async {
            while scope.outstanding() != 1 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let paused = committed(
            coordinator
                .command(sequence, 21, GroupRoomCommand::Pause)
                .unwrap(),
        )
        .identity
        .sequence();
        cancel.cancel();
        tokio::time::timeout(Duration::from_secs(3), async {
            while !scope.is_closed() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(!owner.is_finished());
        assert_eq!(scope.outstanding(), 1);
        release.send(()).unwrap();
        blocker.await.unwrap();
        let result = tokio::time::timeout(Duration::from_secs(3), owner)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result.outcome(), GroupCallOutcome::Cancelled);
        assert_eq!(scope.outstanding(), 0);
        let GroupMemberSettlement::Append(append) = coordinator
            .settle_member(paused, 22, &result, None, None)
            .unwrap()
        else {
            panic!("expected a cancelled settlement");
        };
        committed(append);
        let settled = &coordinator
            .projection()
            .call(&call("evidence-speech"))
            .unwrap()
            .settlement
            .as_ref()
            .unwrap()
            .settled;
        assert!(settled.submission.is_none() && settled.evidence_checks.is_empty());
    });
}
