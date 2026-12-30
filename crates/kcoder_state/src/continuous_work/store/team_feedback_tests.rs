use super::*;
use kcoder_types::team_work::feedback::{
    TeamFeedbackAssignment, TeamFeedbackDecision, TeamFeedbackSpec,
};
use ring::signature::{Ed25519KeyPair, KeyPair};

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn feedback_duplicate_event_creates_one_followup() -> Result<()> {
    let (tmp, store, root, nodes) = fixture()?;
    let save = |title: String, nodes| TeamCommand::Save {
        title,
        nodes,
        graph_id: None,
        revision: None,
    };
    let (parent, _) = store.team_command(&root, "root", "parent", save("parent".into(), nodes))?;
    let reviewer = Ed25519KeyPair::from_seed_unchecked(&[1; 32]).unwrap();
    let author = Ed25519KeyPair::from_seed_unchecked(&[2; 32]).unwrap();
    let assignment = TeamFeedbackAssignment {
        parent_id: parent.graph_id.clone(),
        parent_revision: parent.graph_revision,
        base: "a".repeat(40),
        reviewer: "verifier".into(),
        reviewer_key: hex(reviewer.public_key().as_ref()),
        spec: TeamFeedbackSpec {
            issue: "login".into(),
            sources: vec!["F01".into(), "F02".into()],
            source_digest: "b".repeat(64),
            grade: "P1".into(),
            implement: "one".into(),
            review: "two".into(),
            path: "src/login.ts".into(),
            line: 3,
            file_digest: "c".repeat(64),
        },
    };
    let key = assignment.request_id();
    let create = |a: &TeamFeedbackAssignment, request: &str| {
        let (title, nodes) = a.plan(&parent).context("bad plan")?;
        store.team_apply_with_policy(
            &root,
            "root",
            request,
            save(title, nodes),
            TeamHostPolicy {
                feedback_assignment: Some(a.clone()),
                ..Default::default()
            },
        )
    };
    let mut invalid = assignment.clone();
    invalid.reviewer = root.scope.account_id.clone();
    assert!(create(&invalid, &key).is_err());
    assert!(create(&assignment, "new-request").is_err());
    let (g, op, created) = create(&assignment, &key)?;
    assert!(created);
    assert_eq!(op.method, "team/feedback/assign");
    assert_eq!(g.nodes[1].depends_on, ["implement"]);
    assert_eq!(g.nodes[0].priority, Some(TeamPriority::High));
    let (same, receipt, new) = create(&assignment, &key)?;
    assert_eq!((same, receipt, new), (g.clone(), op, false));
    let mut changed = assignment.clone();
    changed.spec.source_digest = "a".repeat(64);
    assert!(create(&changed, &key).is_err());
    assert_eq!(store.team_list(&root, "root")?.len(), 2);
    let id = &g.graph_id;
    assert!(
        store
            .team_command(
                &root,
                "root",
                "rewrite",
                TeamCommand::Save {
                    title: "unlinked".into(),
                    nodes: g.nodes.clone(),
                    graph_id: Some(id.clone()),
                    revision: Some(g.graph_revision),
                }
            )
            .is_err()
    );
    store.team_command(
        &root,
        "root",
        "run",
        TeamCommand::Start {
            graph_id: id.clone(),
            revision: g.graph_revision,
        },
    )?;
    for name in ["implement", "review"] {
        let queued = store.team_reserve(&root, id, 2)?;
        assert_eq!(queued.len(), 1);
        let a = &queued[0];
        assert_eq!(a.node_id, name);
        store.team_launch(&root, id, &a.attempt_id)?;
        store.team_finish(&root, id, &a.attempt_id, Some(&format!("{name} evidence")))?;
    }
    let (done, _) = store.team_read(&root, "root", id)?;
    assert_eq!(done.state, TeamGraphState::WaitingReview);
    let approve = |action: &str| TeamCommand::Review {
        graph_id: id.clone(),
        revision: done.graph_revision,
        result_id: done.result_id.clone().unwrap(),
        action: action.to_owned(),
    };
    for action in ["approve", "approve_and_complete"] {
        assert!(
            store
                .team_command(&root, "root", "self", approve(action))
                .is_err()
        );
    }
    let head = "e".repeat(40);
    let record = store.team_feedback(&root, &done)?;
    assert_eq!(record.assignment, assignment);
    assert!(record.receipt.is_none());
    let ticket = store.team_feedback_challenge(&root, &done, &head)?;
    let sign = |key: &Ed25519KeyPair| TeamFeedbackDecision {
        revision: done.graph_revision,
        result_id: done.result_id.clone().unwrap(),
        request_id: "verify".into(),
        decision: "approve".into(),
        head: head.clone(),
        signature: hex(key.sign(format!("{ticket}\napprove").as_bytes()).as_ref()),
    };
    let verify = |d: TeamFeedbackDecision| {
        store.team_apply_with_policy(
            &root,
            "root",
            "verify",
            approve("approve"),
            TeamHostPolicy {
                feedback_decision: Some(d),
                ..Default::default()
            },
        )
    };
    assert!(verify(sign(&author)).is_err());
    let mut stale = sign(&reviewer);
    stale.head = "d".repeat(40);
    assert!(verify(stale).is_err());
    let (accepted, op, fresh) = verify(sign(&reviewer))?;
    assert!(fresh);
    assert_eq!(accepted.state, TeamGraphState::Completed);
    assert_eq!(op.method, "team/feedback/review");
    assert!(!verify(sign(&reviewer))?.2);
    let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    assert_eq!(
        reopened.team_feedback(&root, &accepted)?.receipt,
        Some(sign(&reviewer))
    );
    assert_eq!(
        reopened.team_operation(&root, "root", "team/feedback/review", "verify")?,
        Some(op)
    );
    assert!(
        reopened
            .team_feedback_challenge(&root, &done, &head)
            .is_err()
    );
    let snapshot = reopened
        .namespace
        .read(|bytes| Ok(serde_json::from_slice::<Value>(bytes)?))?;
    for key in ["signature", "decision", "resultId"] {
        let mut wrong = snapshot.clone();
        wrong["team"]["graphs"][id]["feedback"]["receipt"][key] = json!("altered");
        assert!(
            parse_data(&serde_json::to_vec(&wrong)?).is_err(),
            "changed {key}"
        );
    }
    let mut detached = snapshot;
    detached["team"]["graphs"][id]
        .as_object_mut()
        .unwrap()
        .remove("feedback");
    assert!(
        parse_data(&serde_json::to_vec(&detached)?).is_err(),
        "missing reviewer evidence"
    );
    Ok(())
}
