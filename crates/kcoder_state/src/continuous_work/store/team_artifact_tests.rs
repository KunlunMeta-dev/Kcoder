use super::*;

#[test]
fn team_artifact_reopens_verified_sibling_without_authorizing_full_review() -> Result<()> {
    for uncertain in [false, true] {
        let (tmp, store, root, nodes) = fixture()?;
        let (draft, _) = store.team_command(
            &root,
            "root",
            "save",
            TeamCommand::Save {
                title: "Partial".into(),
                nodes,
                graph_id: None,
                revision: None,
            },
        )?;
        let id = &draft.graph_id;
        start_graph(&store, &root, &draft)?;
        let attempts = store.team_reserve(&root, id, 2)?;
        let [a, b] = attempts.as_slice() else {
            panic!("two source nodes expected")
        };
        store.team_launch(&root, id, &a.attempt_id)?;
        store.team_launch(&root, id, &b.attempt_id)?;
        let prior = store.team_finish(&root, id, &a.attempt_id, Some("原文"))?;
        if uncertain {
            store.team_unconfirmed(&root, id, &b.attempt_id)?;
        } else {
            store.team_finish(&root, id, &b.attempt_id, None)?;
        }
        let store = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
        let (graph, _) = store.team_read(&root, "root", id)?;
        assert!(graph.result_id.is_none());
        let preview = |graph: &TeamGraph, a: &TeamAttempt, digest: Option<&str>| {
            store.team_artifact(
                &root,
                graph,
                &a.node_id,
                &a.attempt_id,
                a.generation,
                digest,
            )
        };
        let before = store.namespace.read(|b| Ok(b.to_vec()))?;
        let artifact = preview(&graph, a, None)?;
        assert_eq!(artifact.text, "原文");
        assert_eq!(artifact.integrity, TeamArtifactIntegrity::Verified);
        assert_eq!(artifact.review, TeamArtifactReview::Unreviewed);
        assert_eq!(preview(&graph, a, Some(&artifact.sha256))?.text, "原文");
        assert!(preview(&graph, a, Some(&"0".repeat(64))).is_err());
        assert!(preview(&prior, a, None).is_err());
        assert!(preview(&graph, b, None).is_err());
        assert!(
            preview(
                &graph,
                &TeamAttempt {
                    generation: 2,
                    ..a.clone()
                },
                None
            )
            .is_err()
        );
        assert!(
            preview(
                &graph,
                &TeamAttempt {
                    node_id: b.node_id.clone(),
                    ..a.clone()
                },
                None
            )
            .is_err()
        );
        assert!(store.team_outputs(&root, &graph).is_err());
        assert!(
            store
                .team_command(
                    &root,
                    "root",
                    "approve",
                    TeamCommand::Review {
                        graph_id: id.to_owned(),
                        revision: graph.graph_revision,
                        result_id: artifact.sha256.clone(),
                        action: "approve".into(),
                    }
                )
                .is_err()
        );
        assert_eq!(store.namespace.read(|b| Ok(b.to_vec()))?, before);
        store.update(|data| {
            let source = WorkIdentity {
                scope: scope(),
                work_id: "a".into(),
            };
            data.works.get_mut(&work_key(&source)?).unwrap().record["futureAuthority"] = json!({});
            Ok(((), true))
        })?;
        assert!(preview(&graph, a, None).is_err());
    }
    Ok(())
}

#[test]
fn team_artifact_rejection_is_distinct_from_stop_and_cannot_publish() -> Result<()> {
    for reject in [false, true] {
        let (tmp, store, root, nodes) = fixture()?;
        let draft = single_node_draft(&store, &root, &nodes)?;
        let id = &draft.graph_id;
        start_graph(&store, &root, &draft)?;
        let a = store.team_reserve(&root, id, 1)?.remove(0);
        store.team_launch(&root, id, &a.attempt_id)?;
        let done = store.team_finish(&root, id, &a.attempt_id, Some("abc"))?;
        let result = done.result_id.unwrap();
        let command = if reject {
            TeamCommand::Review {
                graph_id: id.to_owned(),
                revision: done.graph_revision,
                result_id: result.clone(),
                action: "reject".into(),
            }
        } else {
            TeamCommand::Control {
                graph_id: id.to_owned(),
                revision: done.graph_revision,
                action: "stop".into(),
            }
        };
        let (stopped, _) = store.team_command(&root, "root", "end", command)?;
        let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
        let artifact =
            reopened.team_artifact(&root, &stopped, &a.node_id, &a.attempt_id, 1, None)?;
        assert_eq!(
            artifact.review,
            if reject {
                TeamArtifactReview::Rejected
            } else {
                TeamArtifactReview::Unreviewed
            }
        );
        assert_eq!(
            artifact.sha256,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert!(reopened.team_outputs(&root, &stopped).is_err());
        assert!(
            reopened
                .team_command(
                    &root,
                    "root",
                    "publish",
                    TeamCommand::Knowledge {
                        graph_id: id.to_owned(),
                        revision: stopped.graph_revision,
                        node_id: a.node_id,
                        result_id: result,
                        action: "publish".into(),
                    }
                )
                .is_err()
        );
        assert_eq!(reopened.team_read(&root, "root", id)?.0, stopped);
    }
    Ok(())
}

#[test]
fn team_artifact_missing_or_replaced_digest_is_not_a_legacy_downgrade() -> Result<()> {
    let (tmp, store, root, nodes) = fixture()?;
    let (draft, _) = store.team_command(
        &root,
        "root",
        "save",
        TeamCommand::Save {
            title: "Partial".into(),
            nodes,
            graph_id: None,
            revision: None,
        },
    )?;
    let id = &draft.graph_id;
    start_graph(&store, &root, &draft)?;
    let a = store.team_reserve(&root, id, 1)?.remove(0);
    store.team_launch(&root, id, &a.attempt_id)?;
    let graph = store.team_finish(&root, id, &a.attempt_id, Some("observed"))?;
    let key = hash(&("team-reports-v1", &root, id))?;
    let path = tmp.path().join(format!(".team-reports-{key}.json"));
    let snapshot = std::fs::read(&path)?;
    assert!(!std::str::from_utf8(&snapshot)?.contains("observed"));
    let file = std::fs::metadata(&path)?;
    for _ in 0..8 {
        store.team_artifact(&root, &graph, &a.node_id, &a.attempt_id, 1, None)?;
    }
    assert_eq!(std::fs::metadata(&path)?.modified()?, file.modified()?);
    assert_eq!(std::fs::read(&path)?, snapshot);
    let mut changed: Value = serde_json::from_slice(&snapshot)?;
    let row = changed["observations"]
        .as_object_mut()
        .unwrap()
        .values_mut()
        .next()
        .unwrap();
    row["verified"]["sha256"] = json!("0".repeat(64));
    std::fs::write(&path, serde_json::to_vec(&changed)?)?;
    for missing in [false, true] {
        if missing {
            std::fs::remove_file(&path)?;
        }
        let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
        assert!(
            reopened
                .team_artifact(&root, &graph, &a.node_id, &a.attempt_id, 1, None)
                .is_err()
        );
    }
    // An actual pre-index record uses the original UUID without a format
    // marker. It remains inspectable without asserting an original digest.
    let legacy = a.attempt_id.strip_prefix("r1-").unwrap();
    store.namespace.update(|bytes| {
        let text = std::str::from_utf8(bytes)?.replace(&a.attempt_id, legacy);
        Ok((Some(text.into_bytes()), ()))
    })?;
    let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    let (original, _) = reopened.team_read(&root, "root", id)?;
    let artifact = reopened.team_artifact(&root, &original, &a.node_id, legacy, 1, None)?;
    assert_eq!(artifact.integrity, TeamArtifactIntegrity::Legacy);
    assert_eq!(artifact.text, "observed");
    assert!(!path.exists());
    Ok(())
}
