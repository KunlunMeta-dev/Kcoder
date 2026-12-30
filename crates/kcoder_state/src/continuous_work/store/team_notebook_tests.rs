use super::*;
use kcoder_types::team_work::notebook::{
    TeamNoteKind, TeamNotebookChange as Change, TeamNotebookSources,
};

fn note(body: &str) -> Change {
    Change::Add {
        title: "API".into(),
        kind: TeamNoteKind::Interface,
        body: body.into(),
    }
}

#[test]
fn team_notebook_survives_parallel_writes_and_reconciles_deleted_receipts() -> Result<()> {
    let name = "team-project-notes";
    let (tmp, store, root, nodes) = named_fixture(name, vec![])?;
    let draft = || TeamCommand::Save {
        title: "Workspace".into(),
        nodes: nodes.clone(),
        graph_id: None,
        revision: None,
    };
    let (graph, _) = store.team_command(&root, name, "draft", draft())?;
    let (other, _) = store.team_command(&root, name, "other", draft())?;
    let read = |member| store.team_notebook_read(&root, &graph, member);
    assert_eq!(read(None)?.revision, 0);
    assert!(read(Some("unknown")).is_err());
    assert!(read(Some(name)).is_err());
    assert!(
        store
            .team_member_binding(
                &WorkScope {
                    account_id: "other".into(),
                    ..scope()
                },
                &graph.graph_id,
                "a"
            )
            .is_err()
    );
    assert_eq!(
        store.team_member_binding(&scope(), &graph.graph_id, "a")?.2,
        "one"
    );
    let write = |request, expected, change| {
        store.team_notebook_update(&root, &graph, None, request, Some(expected), change)
    };
    let saved = write("brief", 0, note("v1"))?;
    assert_eq!(write("brief", 0, note("v1"))?, saved);
    assert!(write("brief", 0, note("v2")).is_err());
    assert!(write("lost", 0, note("v2")).is_err());
    assert!(
        store
            .team_notebook_read(&root, &other, None)?
            .notes
            .is_empty()
    );
    assert!(
        store
            .team_notebook_update(
                &root,
                &graph,
                Some("b"),
                "bad",
                None,
                Change::Remove { id: "brief".into() }
            )
            .is_err()
    );
    std::thread::scope(|workers| -> Result<()> {
        let handles = ["a", "b", "c"].map(|id| {
            let (graph, root, path) = (&graph, &root, tmp.path());
            workers.spawn(move || {
                ContinuousWorkStore::open_existing(path)?
                    .unwrap()
                    .team_notebook_update(root, graph, Some(id), id, None, note(id))
            })
        });
        for pending in handles {
            pending.join().unwrap()?;
        }
        Ok(())
    })?;
    let page = read(Some("c"))?;
    assert_eq!(page.revision, 4);
    assert_eq!(page.notes.len(), 4);
    assert_eq!(
        page.notes
            .iter()
            .find(|n| n.id == "a")
            .unwrap()
            .author_node_id
            .as_deref(),
        Some("one")
    );
    assert_eq!(store.team_read(&root, name, &graph.graph_id)?.0, graph);
    write("delete", 4, Change::Remove { id: "brief".into() })?;
    assert_eq!(write("brief", 0, note("v1"))?.notes.len(), 3);
    let denied = TeamNotebookSources {
        member_read: false,
        member_write: false,
        ..Default::default()
    };
    write("withdraw", 5, Change::Configure { sources: denied })?;
    assert!(read(Some("a")).is_err());
    assert!(
        store
            .team_notebook_update(&root, &graph, Some("b"), "late", None, note("late"))
            .is_err()
    );
    assert_eq!(read(None)?.notes.len(), 3);
    Ok(())
}

#[test]
fn team_notebook_rejects_malformed_sources_oversize_and_stale_graph() -> Result<()> {
    let name = "team-project-limits";
    let (_tmp, store, root, nodes) = named_fixture(name, vec![])?;
    let (mut graph, _) = store.team_command(
        &root,
        name,
        "draft",
        TeamCommand::Save {
            title: "Project".into(),
            nodes,
            graph_id: None,
            revision: None,
        },
    )?;
    let submit = |change| store.team_notebook_update(&root, &graph, None, "note", Some(0), change);
    for change in [
        note(&"大".repeat(11000)),
        note("  "),
        Change::Configure {
            sources: TeamNotebookSources {
                member_read: false,
                ..Default::default()
            },
        },
        Change::Configure {
            sources: TeamNotebookSources {
                wiki_libraries: vec!["../other".into()],
                ..Default::default()
            },
        },
    ] {
        assert!(submit(change).is_err());
    }
    submit(note("Ready"))?;
    graph.graph_revision += 1;
    assert!(store.team_notebook_read(&root, &graph, None).is_err());
    Ok(())
}

#[test]
fn team_archived_project_preserves_read_and_replay_but_refuses_new_changes() -> Result<()> {
    let name = "team-project-notes-archive";
    let (_tmp, store, root, nodes) = named_fixture(name, vec![])?;
    let (graph, _) = store.team_command(
        &root,
        name,
        "plan",
        TeamCommand::Save {
            title: "Archive".into(),
            nodes: nodes.clone(),
            graph_id: None,
            revision: None,
        },
    )?;
    let write = |key, revision| {
        store.team_notebook_update(&root, &graph, None, key, Some(revision), note("note text"))
    };
    write("initial", 0)?;
    store.team_archive(&root, name, "archive", true)?;
    write("initial", 0)?;
    assert!(write("new", 1).is_err());
    assert!(
        store
            .team_begin_suggestion(&root, name, "plan-suggestion", "Archive", &nodes)
            .is_err()
    );
    assert_eq!(store.team_notebook_read(&root, &graph, None)?.revision, 1);
    store.team_archive(&root, name, "restore", false)?;
    assert_eq!(write("new", 1)?.revision, 2);
    Ok(())
}
