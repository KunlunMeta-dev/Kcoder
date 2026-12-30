use super::*;

#[test]
fn team_suggestion_one_concurrent_charge_and_no_draft_text_in_receipts() -> Result<()> {
    let (tmp, store, root, nodes) = fixture()?;
    let barrier = std::sync::Barrier::new(2);
    let start = |request: &str| {
        let client = ContinuousWorkStore::open_existing(tmp.path())
            .unwrap()
            .unwrap();
        barrier.wait();
        client.team_begin_suggestion(&root, "root", request, "Private draft", &nodes)
    };
    let results = std::thread::scope(|threads| {
        let one = threads.spawn(|| start("first"));
        let two = threads.spawn(|| start("second"));
        [one.join().unwrap(), two.join().unwrap()]
    });
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(
        results
            .into_iter()
            .find_map(Result::err)
            .unwrap()
            .to_string(),
        "suggestion_already_requested"
    );
    let key = hash(&"team-dependency-planning-v1")?;
    let bytes = store.namespace.project_control_bytes(&key)?.unwrap();
    assert!(!String::from_utf8(bytes)?.contains("Private draft"));
    std::fs::remove_file(tmp.path().join(format!(".team-control-{key}.json")))?;
    assert_eq!(
        store
            .team_begin_suggestion(&root, "root", "retry", "Private draft", &nodes)
            .unwrap_err()
            .to_string(),
        "team_suggestion_unconfirmed"
    );
    Ok(())
}

#[test]
fn team_suggestion_checked_output_reopen_and_changed_source_fences() -> Result<()> {
    let (tmp, store, root, mut nodes) = fixture()?;
    nodes[0].title = Some("Implement".into());
    let mut proposed = nodes.clone();
    proposed[1].depends_on.push("one".into());
    let labels = store.team_begin_suggestion(&root, "root", "plan", "Release", &nodes)?;
    assert_eq!(labels[0], "Implement");
    store.team_finish_suggestion(&root, "root", "plan", "Release", &nodes, &proposed)?;
    let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    assert_eq!(
        reopened
            .team_begin_suggestion(&root, "root", "again", " Release ", &proposed)
            .unwrap_err()
            .to_string(),
        "suggestion_already_requested"
    );
    reopened.team_begin_suggestion(&root, "root", "second", "Review", &nodes)?;
    let before = store.read_work(&scope(), "a")?.unwrap();
    store.queue_input(
        &scope(),
        "a",
        &source("a"),
        before.revision.revision,
        "changed",
        "changed",
        WorkInputKind::Requirement,
        json!({"text":"new scope"}),
        Some(vec![]),
    )?;
    assert!(
        reopened
            .team_finish_suggestion(&root, "root", "second", "Review", &nodes, &proposed)
            .is_err()
    );
    assert!(
        reopened
            .team_begin_suggestion(&root, "root", "plan", "Review", &nodes)
            .is_err()
    );
    reopened.team_begin_suggestion(&root, "root", "fresh", "Review", &nodes)?;
    Ok(())
}

#[test]
fn team_suggestion_budget_reopens_only_after_substantive_saved_plan_changes() -> Result<()> {
    let name = "team-project-coordination";
    let (_tmp, store, root, _) = named_fixture(name, vec![])?;
    let store = store.with_studio_projects();
    let mut nodes: Vec<TeamNode> = serde_json::from_value(json!([
        {"nodeId":"a","workId":"slot-a","sourceThreadId":"slot-a","scopeRef":"prepare","title":"Build","dependsOn":[]},
        {"nodeId":"b","workId":"slot-b","sourceThreadId":"slot-b","scopeRef":"prepare","title":"Test","dependsOn":[]}
    ]))?;
    let save = |request, prior: Option<&TeamGraph>, draft: &[TeamNode]| {
        store
            .team_command(
                &root,
                name,
                request,
                TeamCommand::Save {
                    title: "Release".into(),
                    nodes: draft.to_vec(),
                    graph_id: prior.map(|g| g.graph_id.clone()),
                    revision: prior.map(|g| g.graph_revision),
                },
            )
            .map(|(graph, _)| graph)
    };
    let first = save("save", None, &nodes)?;
    for round in ["One", "Two", "Three"] {
        nodes[1].title = Some(round.into());
        store.team_begin_suggestion(&root, name, round, "Release", &nodes)?;
    }
    let mut reordered = first.nodes.clone();
    reordered.reverse();
    reordered[0].priority = Some(TeamPriority::High);
    let cosmetic = save("reorder", Some(&first), &reordered)?;
    assert_eq!(
        store
            .team_begin_suggestion(&root, name, "four", "Changed", &nodes)
            .unwrap_err()
            .to_string(),
        "team_suggestion_limit"
    );
    let current = save("publish-changed", Some(&cosmetic), &nodes)?;
    assert!(
        store
            .team_begin_suggestion(&root, name, "reopen", "Release", &current.nodes)
            .is_err()
    );
    nodes[1].depends_on.push("a".into());
    store.team_begin_suggestion(&root, name, "fresh", "Release", &nodes)?;
    Ok(())
}
