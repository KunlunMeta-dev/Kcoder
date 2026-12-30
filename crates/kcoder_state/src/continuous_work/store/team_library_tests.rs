use super::*;
use kcoder_types::team_work::library::{TeamAudience as Scope, TeamShareSpec};

#[test]
fn team_library_requires_current_scope_receipt_version_and_positive_publication() -> Result<()> {
    let (dir, store, root, nodes) = fixture()?;
    let save = |key: &str, root: &WorkIdentity, thread: &str, node: TeamNode| {
        store
            .team_command(
                root,
                thread,
                key,
                TeamCommand::Save {
                    title: "Scoped knowledge".into(),
                    nodes: vec![node],
                    graph_id: None,
                    revision: None,
                },
            )
            .map(|v| v.0)
    };
    let draft = save("origin", &root, "root", nodes[0].clone())?;
    let same_work = save("sibling", &root, "root", nodes[1].clone())?;
    let mut other = root.clone();
    other.work_id = "c".into();
    let team = save("team", &other, "c", nodes[1].clone())?;
    start_graph(&store, &root, &draft)?;
    let attempt = store.team_reserve(&root, &draft.graph_id, 1)?.remove(0);
    store.team_launch(&root, &draft.graph_id, &attempt.attempt_id)?;
    let ready = store.team_finish(
        &root,
        &draft.graph_id,
        &attempt.attempt_id,
        Some("Original decision"),
    )?;
    let id = ready.graph_id.clone();
    let result = ready.result_id.clone().unwrap();
    let grant = |g: &TeamGraph, audience, days, attempt: &str| TeamCommand::Share {
        graph_id: id.clone(),
        revision: g.graph_revision,
        result_id: result.clone(),
        node_id: "one".into(),
        attempt_id: attempt.into(),
        spec: TeamShareSpec {
            audience,
            topic: "Login".into(),
            version: "v1".into(),
            days,
        },
    };
    assert!(
        store
            .team_command(
                &root,
                "root",
                "early",
                grant(&ready, Scope::Team, 1, &attempt.attempt_id)
            )
            .is_err()
    );
    let mut source = store
        .team_command(&root, "root", "accept", approve_command(&ready, "approve"))?
        .0;
    let reopened = ContinuousWorkStore::open_existing(dir.path())?.unwrap();
    let read = |owner: &WorkIdentity, g: &TeamGraph, scope| {
        reopened.team_library_snapshot(owner, g, scope, None)
    };
    assert!(read(&root, &source, Scope::Personal)?.is_empty());
    assert!(
        store
            .team_command(
                &root,
                "root",
                "early",
                grant(&source, Scope::Team, 31, &attempt.attempt_id)
            )
            .is_err()
    );
    assert!(
        store
            .team_command(
                &root,
                "root",
                "early",
                grant(&source, Scope::Team, 1, "other")
            )
            .is_err()
    );
    for (request, audience) in [
        ("private", Scope::Personal),
        ("project", Scope::Project),
        ("group", Scope::Team),
    ] {
        source = store
            .team_command(
                &root,
                "root",
                request,
                grant(&source, audience, 2, &attempt.attempt_id),
            )?
            .0;
        let refs = read(&root, &source, audience)?;
        assert_eq!(refs.len(), 1);
        let entry = &refs[0];
        assert!(entry.text.is_empty());
        assert_eq!(entry.citation.author, scope().account_id);
        assert_eq!(
            entry.citation.expires_at - entry.citation.granted_at,
            172800
        );
        assert_eq!(entry.citation.attempt_id, attempt.attempt_id);
        let keys = std::collections::BTreeSet::from([entry.citation.id.clone()]);
        assert_eq!(
            store.team_library_snapshot(&root, &source, audience, Some(&keys))?[0].text,
            "Original decision"
        );
        assert_eq!(
            read(&root, &same_work, audience)?.len(),
            usize::from(audience != Scope::Personal)
        );
        assert_eq!(
            read(&other, &team, audience)?.len(),
            usize::from(audience == Scope::Team)
        );
        for target in [Scope::Personal, Scope::Project, Scope::Team] {
            if target != audience {
                assert!(read(&root, &source, target)?.is_empty());
            }
        }
        let mut foreign = other.clone();
        foreign.scope.account_id = "another".into();
        assert!(read(&foreign, &team, audience).is_err());
        assert!(store.team_knowledge(&root, &source)?.is_empty());
    }
    let old = read(&other, &team, Scope::Team)?[0].citation.id.clone();
    let revoke = TeamCommand::Knowledge {
        graph_id: id.clone(),
        revision: source.graph_revision,
        result_id: result.clone(),
        node_id: "one".into(),
        action: "revoke".into(),
    };
    let revoked = store.team_command(&root, "root", "revoke", revoke)?.0;
    assert!(
        store
            .team_library_snapshot(
                &other,
                &team,
                Scope::Team,
                Some(&std::collections::BTreeSet::from([old.clone()]))
            )?
            .is_empty()
    );
    let reshared = store
        .team_command(
            &root,
            "root",
            "new-grant",
            grant(&revoked, Scope::Team, 2, &attempt.attempt_id),
        )?
        .0;
    assert_ne!(read(&other, &team, Scope::Team)?[0].citation.id, old);
    assert!(read(&root, &revoked, Scope::Team).is_err());
    assert_eq!(read(&root, &reshared, Scope::Team)?.len(), 1);
    Ok(())
}
