use super::*;

#[test]
fn workspace_run_controls_share_a_lease_and_preserve_prior_receipts() -> Result<()> {
    let (tmp, store, root, nodes) = named_fixture("team-project-new", vec![])?;
    let thread = &root.work_id;
    let (graph, _) = store.team_command(
        &root,
        thread,
        "save",
        TeamCommand::Save {
            graph_id: None,
            revision: None,
            nodes,
            title: "Workspace".into(),
        },
    )?;
    let id = &graph.graph_id;
    let start = |key: &str, strict: bool| {
        store.team_workspace_command(
            &root,
            thread,
            id,
            graph.graph_revision,
            key,
            WorkspaceCommand::Start {
                guarded: false,
                layout: None,
                verification: vec![],
                strict,
                english: false,
            },
        )
    };
    let (started, created) = start("launch", false)?;
    assert!(created);
    assert_eq!(start("launch", false)?, (started.clone(), false));
    assert!(start("launch", true).is_err());
    assert!(start("second-window", false).is_err());
    assert!(store.team_archive(&root, thread, "archive", true).is_err());
    let control = |key: &str, action: &str| {
        store.team_workspace_command(
            &root,
            thread,
            id,
            graph.graph_revision,
            key,
            WorkspaceCommand::Control {
                layout: None,
                expected_revision: None,
                run_id: started.run_id.clone(),
                action: action.into(),
            },
        )
    };
    let (paused, _) = control("pause", "pause")?;
    assert!(!store.team_workspace_publish(&root, thread, id, &started, &started)?);
    assert_eq!(paused.state, "paused");
    let (live, _) = control("resume", "resume")?;
    let mut bound = live.clone();
    bound.members.insert(
        "one".into(),
        WorkspaceMember {
            thread_id: "a".into(),
            state: "running".into(),
            turn_id: Some("turn-a".into()),
        },
    );
    assert!(store.team_workspace_publish(&root, thread, id, &live, &bound)?);
    let mut changed = bound.clone();
    changed.members.get_mut("one").unwrap().turn_id = Some("user-turn".into());
    assert!(
        store
            .team_workspace_publish(&root, thread, id, &bound, &changed)
            .is_err()
    );
    let (stopping, _) = control("stop", "stop")?;
    assert!(!store.team_workspace_publish(&root, thread, id, &bound, &live)?);
    assert!(control("resume2", "resume").is_err());
    let mut ended = stopping.clone();
    ended.state = "stopped".into();
    ended.members.get_mut("one").unwrap().state = "interrupted".into();
    assert!(store.team_workspace_publish(&root, thread, id, &stopping, &ended)?);
    assert!(store.team_archive(&root, thread, "archive", true)?);
    let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    assert_eq!(reopened.team_archived(&root, thread)?, vec![thread.clone()]);
    assert!(reopened.team_archived(&root, "other").is_err());
    assert_eq!(
        reopened.team_workspace_read(&root, thread, id)?,
        Some(ended)
    );
    assert!(
        reopened
            .team_command(
                &root,
                thread,
                "bad",
                TeamCommand::Start {
                    graph_id: id.to_owned(),
                    revision: graph.graph_revision
                }
            )
            .is_err()
    );
    assert!(!reopened.team_archive(&root, thread, "restore", false)?);
    assert!(reopened.team_archive(&root, thread, "archive", true)?);
    assert!(reopened.team_archived(&root, thread)?.is_empty());
    assert_eq!(control("stop-again", "stop")?.0.state, "stopped");
    assert!(
        reopened
            .team_archive(&root, thread, "archive", false)
            .is_err()
    );
    assert_eq!(reopened.team_list(&root, thread)?, vec![graph]);
    Ok(())
}

#[test]
fn paused_workspace_edits_preserve_completed_nodes_and_require_current_revision() -> Result<()> {
    let (_tmp, store, root, _) = named_fixture("team-project-edit", vec![])?;
    let thread = &root.work_id;
    let slots = |id: &str| -> TeamNode {
        let binding = format!("slot-{id}");
        serde_json::from_value(json!({"nodeId":id,"title":id,"workId":binding,"sourceThreadId":binding,"scopeRef":"prepare","dependsOn":[]})).unwrap()
    };
    let mut nodes = vec![slots("a"), slots("b")];
    let save = |key: &str, nodes: Vec<TeamNode>, graph: Option<&TeamGraph>| {
        store.team_command(
            &root,
            thread,
            key,
            TeamCommand::Save {
                title: "Keep results".into(),
                nodes,
                graph_id: graph.map(|g| g.graph_id.clone()),
                revision: graph.map(|g| g.graph_revision),
            },
        )
    };
    let (graph, _) = save("plan", nodes.clone(), None)?;
    let id = &graph.graph_id;
    let (started, _) = store.team_workspace_command(
        &root,
        thread,
        id,
        graph.graph_revision,
        "start",
        WorkspaceCommand::Start {
            guarded: false,
            layout: None,
            verification: vec![],
            english: true,
            strict: false,
        },
    )?;
    let mut settled = started.clone();
    settled.members.insert(
        "a".into(),
        WorkspaceMember {
            thread_id: "real-a".into(),
            turn_id: Some("first".into()),
            state: "completed".into(),
        },
    );
    assert!(store.team_workspace_publish(&root, thread, id, &started, &settled)?);
    nodes[1].title = Some("Revised".into());
    assert!(save("early", nodes.clone(), Some(&graph)).is_err());
    let control = |rev, key: &str, action: &str| {
        store.team_workspace_command(
            &root,
            thread,
            id,
            rev,
            key,
            WorkspaceCommand::Control {
                layout: None,
                expected_revision: None,
                run_id: started.run_id.clone(),
                action: action.into(),
            },
        )
    };
    control(graph.graph_revision, "pause", "pause")?;
    let mut invalid = nodes.clone();
    invalid[0].title = Some("Wrong".into());
    assert!(save("rewrite", invalid, Some(&graph)).is_err());
    nodes.push(slots("c"));
    nodes[2].depends_on = vec!["a".into()];
    let (changed, _) = save("revision", nodes.clone(), Some(&graph))?;
    assert!(save("stale", nodes, Some(&graph)).is_err());
    assert!(control(graph.graph_revision, "stale-resume", "resume").is_err());
    let (live, _) = control(changed.graph_revision, "resume", "resume")?;
    assert_eq!(live.members, settled.members);
    assert_eq!(live.graph_revision, changed.graph_revision);
    assert_eq!(live.state, "running");
    Ok(())
}

#[test]
fn team_workspace_and_reports_share_one_root_admission_across_multiple_graphs() -> Result<()> {
    let (_tmp, store, root, nodes) = named_fixture("team-project-multi", vec![])?;
    let thread = &root.work_id;
    let save = |key: &str| {
        store.team_command(
            &root,
            thread,
            key,
            TeamCommand::Save {
                graph_id: None,
                revision: None,
                title: key.into(),
                nodes: nodes.clone(),
            },
        )
    };
    let (a, _) = save("a-plan")?;
    let (b, _) = save("b-plan")?;
    let launch = |key: &str| {
        store.team_workspace_command(
            &root,
            thread,
            &a.graph_id,
            a.graph_revision,
            key,
            WorkspaceCommand::Start {
                guarded: false,
                layout: None,
                verification: vec![],
                english: false,
                strict: false,
            },
        )
    };
    let start_report = |key: &str| {
        store.team_command(
            &root,
            thread,
            key,
            TeamCommand::Start {
                graph_id: b.graph_id.clone(),
                revision: b.graph_revision,
            },
        )
    };
    let (run, _) = launch("dispatch")?;
    assert!(start_report("other-report").is_err());
    let mut finished = run.clone();
    finished.state = "stopped".into();
    assert!(store.team_workspace_publish(&root, thread, &a.graph_id, &run, &finished)?);
    let (c, _) = save("third")?;
    start_report("report")?;
    assert!(
        store
            .team_workspace_command(
                &root,
                thread,
                &c.graph_id,
                c.graph_revision,
                "dispatch-another",
                WorkspaceCommand::Start {
                    guarded: false,
                    layout: None,
                    verification: vec![],
                    english: false,
                    strict: false
                }
            )
            .is_err()
    );
    assert!(store.team_archive(&root, thread, "archive", true).is_err());
    Ok(())
}

#[test]
fn team_workspace_projection_rejects_wrong_thread_and_terminal_regression() -> Result<()> {
    let (_tmp, store, root, nodes) = named_fixture("team-project-proof", vec![])?;
    let thread = &root.work_id;
    let (g, _) = store.team_command(
        &root,
        thread,
        "plan",
        TeamCommand::Save {
            graph_id: None,
            revision: None,
            title: "plan".into(),
            nodes,
        },
    )?;
    let (run, _) = store.team_workspace_command(
        &root,
        thread,
        &g.graph_id,
        g.graph_revision,
        "run",
        WorkspaceCommand::Start {
            guarded: false,
            layout: None,
            verification: vec![],
            english: false,
            strict: false,
        },
    )?;
    let mut next = run.clone();
    next.members.insert(
        "one".into(),
        WorkspaceMember {
            thread_id: "b".into(),
            turn_id: Some("turn".into()),
            state: "completed".into(),
        },
    );
    let publish = |a: &WorkspaceRun, b: &WorkspaceRun| {
        store.team_workspace_publish(&root, thread, &g.graph_id, a, b)
    };
    assert!(publish(&run, &next).is_err());
    next.members.get_mut("one").unwrap().thread_id = "a".into();
    assert!(publish(&run, &next)?);
    let mut stale = next.clone();
    stale.members.get_mut("one").unwrap().state = "running".into();
    assert!(publish(&next, &stale).is_err());
    Ok(())
}

#[test]
fn workspace_simultaneous_starts_share_one_binding_across_store_handles() -> Result<()> {
    let (tmp, store, root, nodes) = named_fixture("team-project-race", vec![])?;
    let thread = &root.work_id;
    let (g, _) = store.team_command(
        &root,
        thread,
        "plan",
        TeamCommand::Save {
            graph_id: None,
            revision: None,
            title: "Project".into(),
            nodes,
        },
    )?;
    let other = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    let gate = std::sync::Barrier::new(2);
    let start = |store: &ContinuousWorkStore| {
        gate.wait();
        store.team_workspace_command(
            &root,
            thread,
            &g.graph_id,
            g.graph_revision,
            "same",
            WorkspaceCommand::Start {
                guarded: false,
                layout: None,
                verification: vec![],
                english: false,
                strict: false,
            },
        )
    };
    let (left, right) = std::thread::scope(|s| {
        let first = s.spawn(|| start(&store));
        let second = start(&other);
        (first.join().unwrap(), second)
    });
    let (a, created_a) = left?;
    let (b, created_b) = right?;
    assert_eq!(a, b);
    assert_ne!(created_a, created_b);
    assert_eq!(
        store.team_workspace_read(&root, thread, &g.graph_id)?,
        Some(a)
    );
    Ok(())
}

#[test]
fn workspace_preparation_is_frozen_before_the_first_member_receipt() -> Result<()> {
    let (_tmp, store, root, _) = named_fixture("team-project-prep", vec![])?;
    let thread = &root.work_id;
    let mut nodes: Vec<TeamNode> = serde_json::from_value(json!([
        {"nodeId":"one","sourceThreadId":"slot-one","workId":"slot-one","scopeRef":"prepare","title":"Original","dependsOn":[]},
        {"nodeId":"two","sourceThreadId":"slot-two","workId":"slot-two","scopeRef":"prepare","title":"Later","dependsOn":["one"]}
    ]))?;
    let (g, _) = store.team_command(
        &root,
        thread,
        "plan",
        TeamCommand::Save {
            graph_id: None,
            revision: None,
            title: "Project".into(),
            nodes: nodes.clone(),
        },
    )?;
    let (run, _) = store.team_workspace_command(
        &root,
        thread,
        &g.graph_id,
        g.graph_revision,
        "start",
        WorkspaceCommand::Start {
            guarded: false,
            layout: None,
            verification: vec![],
            english: true,
            strict: false,
        },
    )?;
    let mut pinned = run.clone();
    pinned.preparing.insert("one".into());
    assert!(store.team_workspace_publish(&root, thread, &g.graph_id, &run, &pinned)?);
    store.team_workspace_command(
        &root,
        thread,
        &g.graph_id,
        g.graph_revision,
        "pause",
        WorkspaceCommand::Control {
            layout: None,
            expected_revision: None,
            run_id: run.run_id,
            action: "pause".into(),
        },
    )?;
    let edit = |key, nodes| {
        store.team_command(
            &root,
            thread,
            key,
            TeamCommand::Save {
                graph_id: Some(g.graph_id.clone()),
                revision: Some(g.graph_revision),
                title: "Project".into(),
                nodes,
            },
        )
    };
    nodes[0].title = Some("Changed after registration".into());
    assert_eq!(
        edit("bad", nodes.clone()).unwrap_err().to_string(),
        "team_workspace_bound"
    );
    nodes[0].title = Some("Original".into());
    nodes[1].title = Some("New assignment".into());
    edit("good", nodes)?;
    Ok(())
}

#[test]
fn verification_binds_to_the_requested_member_and_cannot_accept_replaced_evidence() -> Result<()> {
    use kcoder_types::team_work::verification::{TeamCheckStatus as Check, TeamWorkspaceRule};
    let (_tmp, store, root, nodes) = named_fixture("team-project-gates", vec![])?;
    let thread = &root.work_id;
    let (g, _) = store.team_command(
        &root,
        thread,
        "plan",
        TeamCommand::Save {
            graph_id: None,
            revision: None,
            title: "Check".into(),
            nodes,
        },
    )?;
    let rule = TeamWorkspaceRule {
        node_id: "one".into(),
        command: Some("make test".into()),
        file: Some("out/data".into()),
    };
    let begin = |request: &str, rules| {
        store.team_workspace_command(
            &root,
            thread,
            &g.graph_id,
            g.graph_revision,
            request,
            WorkspaceCommand::Start {
                guarded: false,
                layout: None,
                english: true,
                strict: false,
                verification: rules,
            },
        )
    };
    assert!(begin("dup", vec![rule.clone(), rule.clone()]).is_err());
    assert!(
        begin(
            "other",
            vec![TeamWorkspaceRule {
                node_id: "outside".into(),
                ..rule.clone()
            }]
        )
        .is_err()
    );
    let (pending, _) = begin("start", vec![rule.clone()])?;
    assert!(begin("start", vec![]).is_err());
    let mut run = pending.clone();
    let row = WorkspaceMember {
        thread_id: "a".into(),
        state: "completed".into(),
        turn_id: Some("turn-a".into()),
    };
    run.members.insert("one".into(), row);
    let publish = |before: &WorkspaceRun, after: &WorkspaceRun| {
        store.team_workspace_publish(&root, thread, &g.graph_id, before, after)
    };
    assert!(publish(&pending, &run)?);
    assert!(!run.accepted("one"));
    let mut candidate = run.clone();
    candidate.verification.get_mut("one").unwrap().status = Check::Verified;
    assert!(publish(&run, &candidate).is_err());
    let proof = candidate.verification.get_mut("one").unwrap();
    proof.evidence_id = Some("a".repeat(64));
    proof.ordinal = Some(1);
    proof.digest = Some("b".repeat(64));
    proof.exit_code = Some(7);
    assert!(publish(&run, &candidate).is_err());
    candidate.verification.get_mut("one").unwrap().exit_code = Some(0);
    assert!(publish(&run, &candidate)?);
    assert!(candidate.accepted("one"));
    let mut updated = candidate.clone();
    updated.verification.get_mut("one").unwrap().digest = Some("c".repeat(64));
    assert!(publish(&candidate, &updated).is_err());
    updated = candidate.clone();
    updated.verification.get_mut("one").unwrap().status = Check::FileChanged;
    assert!(publish(&candidate, &updated)?);
    assert!(!updated.accepted("one"));
    assert!(publish(&updated, &candidate).is_err());
    Ok(())
}

#[test]
fn workspace_confirmation_fences_late_failures_and_a_later_pause() -> Result<()> {
    let (_temp, store, root, nodes) = named_fixture("team-project-fence", vec![])?;
    let thread = &root.work_id;
    let (graph, _) = store.team_command(
        &root,
        thread,
        "plan",
        TeamCommand::Save {
            title: "Guarded".into(),
            nodes,
            graph_id: None,
            revision: None,
        },
    )?;
    let id = &graph.graph_id;
    let overview = || {
        store.team_project_overview(
            &root.scope,
            &[
                (thread.clone(), root.work_id.clone()),
                ("wrong".into(), "team-project-deleted".into()),
            ],
        )
    };
    let draft = overview()?;
    assert_eq!(draft.len(), 1);
    assert!(draft[0].updated_at_ms.is_some());
    // The previous binary rejects unknown keys throughout the shared ledger.
    store.namespace.read(|bytes| {
        let text = std::str::from_utf8(bytes)?;
        for field in [
            "progressAtMs",
            "acknowledgedFailures",
            "strict",
            "runRevision",
        ] {
            assert!(
                !text.contains(&format!("\"{field}\"")),
                "unexpected {field}"
            );
        }
        Ok(())
    })?;
    assert_eq!(
        (draft[0].mode, draft[0].total, draft[0].attention),
        ("draft", 3, 0)
    );
    let (started, _) = store.team_workspace_command(
        &root,
        thread,
        id,
        graph.graph_revision,
        "start",
        WorkspaceCommand::Start {
            guarded: true,
            english: false,
            strict: true,
            verification: vec![],
            layout: None,
        },
    )?;
    let control = |key: &str, action: &str, expected_revision| {
        store.team_workspace_command(
            &root,
            thread,
            id,
            graph.graph_revision,
            key,
            WorkspaceCommand::Control {
                layout: None,
                run_id: started.run_id.clone(),
                action: action.into(),
                expected_revision,
            },
        )
    };
    let lease = store.team_lock(id)?.unwrap();
    let mut live = started.clone();
    live.members.insert(
        "one".into(),
        WorkspaceMember {
            thread_id: "a".into(),
            turn_id: Some("turn-a".into()),
            state: "running".into(),
        },
    );
    assert!(store.team_workspace_publish(&root, thread, id, &started, &live)?);
    let running = overview()?;
    assert_eq!(
        (running[0].mode, running[0].running, running[0].active),
        ("workspace", 1, true)
    );
    assert_eq!(overview()?, running);
    let (paused, _) = control("pause", "pause", Some(live.control_revision()?))?;
    let old = paused.control_revision()?;
    let mut late = paused.clone();
    late.members.get_mut("one").unwrap().state = "failed".into();
    assert!(store.team_workspace_publish(&root, thread, id, &paused, &late)?);
    assert_eq!(overview()?[0].attention, 1);
    assert_ne!(old, late.control_revision()?);
    assert!(control("blind", "resume", None).is_err());
    assert!(control("stale", "resume", Some(old)).is_err());
    let approved = late.control_revision()?;
    let (resumed, _) = control("resume1", "resume", Some(approved.clone()))?;
    assert!(!resumed.confirmation_required());
    let (again, _) = control("pause2", "pause", Some(resumed.control_revision()?))?;
    assert_ne!(approved, again.control_revision()?);
    assert!(control("old-view", "resume", Some(approved.clone())).is_err());
    assert_eq!(
        control("resume1", "resume", Some(approved))?,
        (again, false)
    );
    drop(lease);
    assert_eq!(control("stop", "stop", None)?.0.state, "stopping");
    assert!(!overview()?[0].active);
    assert!(overview()?[0].attention > 0);
    assert!(
        store
            .team_project_overview(&root.scope, &[("other".into(), root.work_id.clone())])?
            .is_empty()
    );
    assert!(
        store
            .team_project_overview(
                &root.scope,
                &vec![(thread.clone(), root.work_id.clone()); 33]
            )
            .is_err()
    );
    Ok(())
}
