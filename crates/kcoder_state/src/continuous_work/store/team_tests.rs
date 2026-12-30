use super::*;
use kcoder_types::team_work::*;
use serde_json::json;
fn scope() -> WorkScope {
    WorkScope {
        account_id: "owner".into(),
        target_id: "local".into(),
        workspace_id: "ws".into(),
    }
}
fn source(id: &str) -> WorkInputSource {
    WorkInputSource {
        kind: "foreground".into(),
        instance_id: "local".into(),
        conversation_id: id.into(),
    }
}
fn fixture() -> Result<(
    kcoder_config::PrivateTempDir,
    ContinuousWorkStore,
    WorkIdentity,
    Vec<TeamNode>,
)> {
    fixture_with_deliveries(vec![])
}

fn fixture_with_deliveries(
    deliveries: Vec<WorkDeliveryRequirement>,
) -> Result<(
    kcoder_config::PrivateTempDir,
    ContinuousWorkStore,
    WorkIdentity,
    Vec<TeamNode>,
)> {
    named_fixture("root", deliveries)
}

fn named_fixture(
    root_name: &str,
    deliveries: Vec<WorkDeliveryRequirement>,
) -> Result<(
    kcoder_config::PrivateTempDir,
    ContinuousWorkStore,
    WorkIdentity,
    Vec<TeamNode>,
)> {
    let tmp = kcoder_config::create_private_temp_dir("team-graph")?;
    let store = ContinuousWorkStore::open_or_create(tmp.path())?;
    for name in [root_name, "a", "b", "c"] {
        let work = serde_json::from_value(json!({
            "schemaVersion":1,"identity":{"scope":scope(),"workId":name},
            "origin":{"kind":"foreground","initialAttempt":{"threadId":name,"turnId":"turn","attemptId":"first"}},
            "linkedThreadIds":[name],"phase":"pending",
            "revision":{"revision":1,"requirementsRevision":1,"controlEpoch":0,"ownerEpoch":0,
            "acceptedInputSequence":1,"requiredInputSequence":1,"appliedInputSequence":0}
        }))?;
        store.admit(
            &scope(),
            work,
            &source(name),
            &format!("initial-{name}"),
            json!({"text":"original"}),
            if name == root_name {
                deliveries.clone()
            } else {
                vec![]
            },
        )?;
        // Team workers can use a work item only after the real foreground
        // request has applied its full input. Keep the store fixture honest.
        let claim = format!("first-{name}");
        store.claim(&scope(), name, 1, 0, &claim, name, ClaimTrigger::Input)?;
        store.mark_input_applied(
            &scope(),
            name,
            &source(name),
            &format!("initial-{name}"),
            &claim,
            1,
            0,
            AppliedInputReference {
                attempt: TurnAttemptIdentity {
                    thread_id: name.into(),
                    turn_id: "turn".into(),
                    attempt_id: "first".into(),
                },
                history_uuid: format!("history-{name}"),
            },
        )?;
        store.release_claim(&scope(), name, &claim, 1, ClaimSettlement::Completed)?;
    }
    let nodes = serde_json::from_value(json!([
        {"nodeId":"one","sourceThreadId":"a","workId":"a","dependsOn":[]},
        {"nodeId":"two","sourceThreadId":"b","workId":"b","dependsOn":[]},
        {"nodeId":"join","sourceThreadId":"c","workId":"c","dependsOn":["one","two"]}
    ]))?;
    Ok((
        tmp,
        store,
        WorkIdentity {
            scope: scope(),
            work_id: root_name.into(),
        },
        nodes,
    ))
}

#[test]
fn team_graph_save_is_atomic_scoped_and_idempotent() -> Result<()> {
    let (tmp, store, root, nodes) = fixture()?;
    let save = |nodes| TeamCommand::Save {
        title: "test".into(),
        nodes,
        graph_id: None,
        revision: None,
    };
    let mut invalid = nodes.clone();
    invalid[0].depends_on.push("join".into());
    assert!(
        store
            .team_command(&root, "root", "save", save(invalid))
            .is_err()
    );
    assert!(store.team_list(&root, "root")?.is_empty());
    let (graph, op) = store.team_command(&root, "root", "save", save(nodes.clone()))?;
    let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    let (same, replayed) = reopened.team_command(&root, "root", "save", save(nodes.clone()))?;
    assert_eq!((same, replayed), (graph.clone(), op));
    assert_eq!(reopened.team_list(&root, "root")?.len(), 1);
    assert!(
        store
            .team_command(&root, "root", "save", save(nodes[0..1].to_vec()))
            .is_err()
    );
    assert!(store.team_list(&root, "a").is_err());
    assert!(
        store
            .team_command(
                &root,
                "root",
                "edit",
                TeamCommand::Save {
                    title: "changed".into(),
                    nodes,
                    graph_id: Some(graph.graph_id.clone()),
                    revision: Some(99)
                }
            )
            .is_err()
    );
    assert_eq!(store.team_list(&root, "root")?, vec![graph]);
    Ok(())
}

#[test]
fn team_claim_two_contenders_one_start_and_stale_report_fenced() -> Result<()> {
    let (_tmp, store, root, nodes) = fixture()?;
    let (g, _) = store.team_command(
        &root,
        "root",
        "save",
        TeamCommand::Save {
            title: "test".into(),
            nodes,
            graph_id: None,
            revision: None,
        },
    )?;
    let (running, _) = store.team_command(
        &root,
        "root",
        "start",
        TeamCommand::Start {
            graph_id: g.graph_id.clone(),
            revision: g.graph_revision,
        },
    )?;
    let claims = store.team_reserve(&root, &g.graph_id, 1)?;
    assert_eq!(claims.len(), 1);
    assert!(store.team_reserve(&root, &g.graph_id, 1)?.is_empty());
    let a = &claims[0];
    assert_eq!(a.node_id, "one");
    assert!(
        store
            .team_finish(&root, &g.graph_id, "different", Some("proof"))
            .is_err()
    );
    store.team_launch(&root, &g.graph_id, &a.attempt_id)?;
    assert!(
        store
            .team_launch(&root, &g.graph_id, &a.attempt_id)
            .is_err()
    );
    store.team_finish(&root, &g.graph_id, &a.attempt_id, Some("proof"))?;
    assert!(
        store
            .team_finish(&root, &g.graph_id, &a.attempt_id, Some("forged"))
            .is_err()
    );
    assert_eq!(store.team_reserve(&root, &g.graph_id, 1)?[0].node_id, "two");
    assert!(
        store
            .team_command(
                &root,
                "root",
                "pause",
                TeamCommand::Control {
                    graph_id: g.graph_id,
                    revision: running.graph_revision,
                    action: "pause".into()
                }
            )
            .is_err()
    );
    Ok(())
}

#[test]
fn team_final_report_revalidates_dependencies_and_scope() -> Result<()> {
    let (_tmp, store, root, nodes) = fixture()?;
    let (g, _) = store.team_command(
        &root,
        "root",
        "save",
        TeamCommand::Save {
            title: "test".into(),
            nodes,
            graph_id: None,
            revision: None,
        },
    )?;
    let id = g.graph_id.as_str();
    store.team_command(
        &root,
        "root",
        "start",
        TeamCommand::Start {
            graph_id: id.into(),
            revision: 1,
        },
    )?;
    let first = store.team_reserve(&root, id, 2)?;
    assert_eq!(first.len(), 2);
    for a in first {
        let n = store.team_launch(&root, id, &a.attempt_id)?;
        assert!(store.team_dependencies(&root, id, &n.node_id)?.is_empty());
        store.team_finish(
            &root,
            id,
            &a.attempt_id,
            Some(&format!("{} report", n.node_id)),
        )?;
    }
    let last = store.team_reserve(&root, id, 2)?;
    assert_eq!(last.len(), 1);
    let a = &last[0];
    let n = store.team_launch(&root, id, &a.attempt_id)?;
    assert_eq!(n.node_id, "join");
    let deps = store.team_dependencies(&root, id, "join")?;
    assert_eq!(
        deps,
        vec![
            ("one".to_string(), "one report".to_string()),
            ("two".to_string(), "two report".to_string())
        ]
    );
    let done = store.team_finish(&root, id, &a.attempt_id, Some("verified draft"))?;
    assert_eq!(done.state, TeamGraphState::WaitingReview);
    let approve = |result| TeamCommand::Review {
        graph_id: id.into(),
        revision: done.graph_revision,
        result_id: result,
        action: "approve".into(),
    };
    assert!(
        store
            .team_command(&root, "root", "review", approve("stale".into()))
            .is_err()
    );
    let (graph, _) =
        store.team_command(&root, "root", "review", approve(done.result_id.unwrap()))?;
    assert_eq!(graph.state, TeamGraphState::Completed);
    Ok(())
}

fn preparation(name: &str) -> TeamNode {
    TeamNode {
        node_id: "new".into(),
        source_thread_id: "fresh-session".into(),
        work_id: name.into(),
        title: Some("Produce a summary".into()),
        scope_ref: Some("prepare".into()),
        priority: None,
        expert: None,
        depends_on: vec![],
    }
}
#[test]
fn team_preparation_reserves_without_inventing_a_work_or_claim() -> Result<()> {
    let (tmp, store, root, _) = fixture()?;
    let save = |name| TeamCommand::Save {
        title: "prepare".into(),
        nodes: vec![preparation(name)],
        graph_id: None,
        revision: None,
    };
    assert!(
        store
            .team_command(&root, "root", "collision", save("a"))
            .is_err()
    );
    let (draft, _) = store.team_command(&root, "root", "save", save("new-work"))?;
    let (running, _) = store.team_command(
        &root,
        "root",
        "start",
        TeamCommand::Start {
            graph_id: draft.graph_id.clone(),
            revision: draft.graph_revision,
        },
    )?;
    let attempts = store.team_reserve(&root, &running.graph_id, 1)?;
    assert_eq!(attempts.len(), 1);
    let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    assert!(
        reopened
            .team_reserve(&root, &running.graph_id, 1)?
            .is_empty()
    );
    assert_eq!(
        reopened.team_launch(&root, &running.graph_id, &attempts[0].attempt_id)?,
        preparation("new-work")
    );
    assert!(
        reopened
            .team_launch(&root, &running.graph_id, &attempts[0].attempt_id)
            .is_err()
    );
    assert!(reopened.read_work(&scope(), "new-work")?.is_none());
    assert!(reopened.active_claim(&scope(), "new-work")?.is_none());
    assert_eq!(
        reopened
            .team_read(&root, "root", &running.graph_id)?
            .0
            .attempts[0]
            .state,
        TeamAttemptState::Starting
    );
    assert!(
        reopened
            .team_finish(
                &root,
                &running.graph_id,
                &attempts[0].attempt_id,
                Some("unproven")
            )
            .is_err()
    );
    Ok(())
}

#[test]
fn team_knowledge_revoked_source_is_not_recalled_from_cache() -> Result<()> {
    let (tmp, store, root, mut nodes) = fixture()?;
    nodes.truncate(1);
    let save = TeamCommand::Save {
        title: "proof".into(),
        nodes,
        graph_id: None,
        revision: None,
    };
    let (g, _) = store.team_command(&root, "root", "save-k", save)?;
    let id = g.graph_id.as_str();
    store.team_command(
        &root,
        "root",
        "start-k",
        TeamCommand::Start {
            graph_id: id.into(),
            revision: 1,
        },
    )?;
    let attempt = &store.team_reserve(&root, id, 1)?[0];
    store.team_launch(&root, id, &attempt.attempt_id)?;
    let done = store.team_finish(&root, id, &attempt.attempt_id, Some("evidence"))?;
    let result = done.result_id.clone().unwrap();
    let command = |revision, action: &str| TeamCommand::Knowledge {
        graph_id: id.into(),
        revision,
        result_id: result.clone(),
        node_id: "one".into(),
        action: action.into(),
    };
    assert!(
        store
            .team_command(
                &root,
                "root",
                "too-early",
                command(done.graph_revision, "publish")
            )
            .is_err()
    );
    let (accepted, _) = store.team_command(
        &root,
        "root",
        "approve-k",
        TeamCommand::Review {
            graph_id: id.into(),
            revision: done.graph_revision,
            result_id: result.clone(),
            action: "approve".into(),
        },
    )?;
    assert!(store.team_knowledge(&root, &accepted)?.is_empty());
    let (published, _) = store.team_command(
        &root,
        "root",
        "publish-k",
        command(accepted.graph_revision, "publish"),
    )?;
    let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    assert_eq!(reopened.team_knowledge(&root, &published)?[0].2, "evidence");
    let mut foreign = root.clone();
    foreign.scope.account_id = "other".into();
    assert!(reopened.team_knowledge(&foreign, &published).is_err());
    let (revoked, _) = store.team_command(
        &root,
        "root",
        "revoke-k",
        command(published.graph_revision, "revoke"),
    )?;
    assert!(reopened.team_knowledge(&root, &published).is_err());
    assert!(reopened.team_knowledge(&root, &revoked)?.is_empty());
    let (replayed, _) = store.team_command(
        &root,
        "root",
        "publish-k",
        command(accepted.graph_revision, "publish"),
    )?;
    assert_eq!(replayed, revoked);
    assert!(reopened.team_knowledge(&root, &replayed)?.is_empty());
    Ok(())
}

// Exercise the actual namespace lock, parser and durable file replacement.
// The synthetic catalog intentionally measures record count, not payload size.
#[test]
fn team_work_capacity_and_reopen_baseline() -> Result<()> {
    use std::time::Instant;
    for count in [0, MAX_WORKS / 2, MAX_WORKS - 1, MAX_WORKS] {
        let tmp = kcoder_config::create_private_temp_dir("team-work-baseline")?;
        let store = ContinuousWorkStore::open_or_create(tmp.path())?;
        let mut data = StoreData::default();
        for i in 0..count {
            let id = WorkIdentity {
                scope: scope(),
                work_id: format!("w{i}"),
            };
            let thread = format!("thread-{i}");
            let initial = TurnAttemptIdentity {
                thread_id: thread.clone(),
                turn_id: "turn".into(),
                attempt_id: "attempt".into(),
            };
            let record = json!({"schemaVersion":1,"identity":id,"origin":{"kind":"foreground","initialAttempt":initial},
                "linkedThreadIds":[thread],"phase":"pending","revision":{"revision":1,"requirementsRevision":1,
                "controlEpoch":0,"ownerEpoch":0,"acceptedInputSequence":1,"requiredInputSequence":1,"appliedInputSequence":0}});
            let source = source(&thread);
            let key = input_key(&id, &source, "first")?;
            let digest = hash(&id)?;
            data.input_ids
                .insert(input_identity_key(&scope(), &source, "first")?, key.clone());
            data.operations.insert(
                input_operation_key(&scope(), &source, "first")?,
                StoredOperation::Input {
                    digest: digest.clone(),
                    input_key: key.clone(),
                },
            );
            data.inputs.insert(key.clone(),StoredInput{
                receipt:json!({"work":id,"inputId":"first","requestId":"first","requestDigest":digest,"payloadRef":format!("payload-{key}"),"sequence":1,"kind":"requirement","state":"accepted","requirementsRevision":1}),
                source,payload_sha256:hash(&"input")?,payload_size:7,publication:None,accepted_deliveries:Some(vec![]),applied:None
            });
            data.works.insert(
                work_key(&id)?,
                StoredWork {
                    record,
                    bindings: BTreeMap::from([(thread, initial)]),
                    active_claim: None,
                    claims: BTreeMap::new(),
                    pending_control: None,
                    accepted_deliveries: vec![],
                    deliveries: BTreeMap::new(),
                },
            );
        }
        let encoded = serde_json::to_vec(&data)?;
        parse_data(&encoded)?;
        store
            .namespace
            .update(|_| Ok((Some(encoded.clone()), ())))?;
        let mut reads = Vec::new();
        let mut writes = Vec::new();
        let mut held = Vec::new();
        for _ in 0..3 {
            let start = Instant::now();
            let n = store.read(|d| Ok(d.works.len()))?;
            reads.push(start.elapsed().as_micros());
            assert_eq!(n, count);
            let start = Instant::now();
            store.update(|d| {
                if let Some(item) = d.works.values_mut().next() {
                    let v = &mut item.record["revision"]["revision"];
                    *v = json!(v.as_u64().unwrap() + 1);
                }
                Ok(((), true))
            })?;
            writes.push(start.elapsed().as_micros());
            held.push(super::super::namespace::LAST_UPDATE_HOLD_US.get());
        }
        let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
        reopened.read(|d| {
            assert_eq!(d.works.len(), count);
            if let Some(item) = d.works.values().next() {
                assert_eq!(item.record["revision"]["revision"], 4);
            }
            Ok(())
        })?;
        let size = reopened.namespace.read(|bytes| Ok(bytes.len()))?;
        println!(
            "TEAM_BASELINE {}",
            json!({"records":count,"serializedBytes":size,"readUs":reads,"updateUs":writes,"exclusiveUs":held})
        );
        if count == MAX_WORKS {
            let before = store.namespace.read(|b| hash(&b))?;
            assert!(
                store
                    .update(|d| {
                        let mut extra: StoredWork = serde_json::from_value(serde_json::to_value(
                            d.works.values().next().unwrap(),
                        )?)?;
                        extra.record["identity"]["workId"] = json!("over");
                        d.works.insert(
                            work_key(&WorkIdentity {
                                scope: scope(),
                                work_id: "over".into(),
                            })?,
                            extra,
                        );
                        Ok(((), true))
                    })
                    .is_err()
            );
            assert_eq!(before, store.namespace.read(|b| hash(&b))?);
        }
    }
    Ok(())
}

#[tokio::test]
async fn team_preparation_attaches_only_an_original_live_commit_and_its_exact_claim() -> Result<()>
{
    let (tmp, store, root, _) = fixture()?;
    let state = crate::AppState::new(tmp.path());
    state.with_history_path(tmp.path().join("native.jsonl"));
    let mut node = preparation("fresh");
    node.source_thread_id = state.session_id();
    let (draft, _) = store.team_command(
        &root,
        "root",
        "save",
        TeamCommand::Save {
            title: "prepare".into(),
            nodes: vec![node.clone()],
            graph_id: None,
            revision: None,
        },
    )?;
    let graph = draft.graph_id.clone();
    store.team_command(
        &root,
        "root",
        "start",
        TeamCommand::Start {
            graph_id: graph.clone(),
            revision: draft.graph_revision,
        },
    )?;
    let reserved = store.team_reserve(&root, &graph, 1)?.pop().unwrap();
    let id = reserved.attempt_id;
    store.team_launch(&root, &graph, &id)?;
    let attempt = TurnAttemptIdentity {
        thread_id: state.session_id(),
        turn_id: format!("team-{id}"),
        attempt_id: "native-attempt".into(),
    };
    let original = kcoder_types::Message::user_text("Produce a summary");
    let committed = state
        .history_attempt_scope(attempt.clone())?
        .run(async {
            match state
                .try_begin_user_input(&state.inspection_lifecycle_identity(), original.clone())
            {
                crate::UserInputStart::Accepted(pending) => pending.wait_with_witness().await,
                _ => bail!("input must be accepted"),
            }
        })
        .await?;
    let work: WorkRecord = serde_json::from_value(json!({
        "schemaVersion":1,"identity":{"scope":scope(),"workId":"fresh"},
        "origin":{"kind":"foreground","initialAttempt":attempt},
        "linkedThreadIds":[state.session_id()],"phase":"pending",
        "revision":{"revision":1,"requirementsRevision":1,"controlEpoch":0,"ownerEpoch":0,
        "acceptedInputSequence":1,"requiredInputSequence":1,"appliedInputSequence":0}
    }))?;
    let source = WorkInputSource {
        kind: "team_prepared_v1".into(),
        instance_id: graph.clone(),
        conversation_id: id.clone(),
    };
    assert!(
        store
            .admit(
                &scope(),
                work.clone(),
                &source,
                "spoof",
                json!({"text":"test"}),
                vec![]
            )
            .is_err()
    );
    let capacity = NativeInitialWorkCapacity::new(1);
    let receipt = store.admit_initial_from_native(NativeInitialWorkRequest {
        state: &state,
        scope: &scope(),
        work,
        source: &source,
        request_id: committed.uuid(),
        committed: committed.clone(),
        original_accepted: &original,
        accepted_deliveries: vec![],
        capacity: &capacity,
    });
    assert!(matches!(receipt, NativeInitialWorkAdmission::Accepted(_)));
    let bound = store.read_work(&scope(), "fresh")?.unwrap();
    assert_eq!(bound.origin.initial_attempt, attempt);
    assert_eq!(bound.revision.applied_input_sequence, 0);
    let owner = store.active_claim(&scope(), "fresh")?.unwrap();
    assert_eq!(owner.claim_id, id);
    assert_eq!(
        store.team_read(&root, "root", &graph)?.0.attempts[0].state,
        TeamAttemptState::Running
    );
    assert!(store.team_reserve(&root, &graph, 1)?.is_empty());
    assert!(
        store
            .team_finish(&root, &graph, &id, Some("premature"))
            .is_err(),
        "a bound attempt has no proof the provider received the original user input yet"
    );
    store.mark_input_applied(
        &scope(),
        "fresh",
        &source,
        committed.uuid(),
        &id,
        owner.owner_epoch,
        owner.control_epoch,
        AppliedInputReference {
            attempt,
            history_uuid: committed.uuid().into(),
        },
    )?;
    let done = store.team_finish(&root, &graph, &id, Some("verified"))?;
    assert_eq!(done.state, TeamGraphState::WaitingReview);
    Ok(())
}

#[test]
fn team_migration_keeps_old_receipts_and_rejects_unknown_schema() -> Result<()> {
    let (tmp, store, root, nodes) = fixture()?;
    let control = store.control(
        &scope(),
        "a",
        store.read_work(&scope(), "a")?.unwrap().revision.revision,
        "pause-a",
        WorkControlAction::Pause,
        WorkControlTarget::Work {},
    )?;
    let old = store.namespace.read(|b| Ok(b.to_vec()))?;
    let mut value: Value = serde_json::from_slice(&old)?;
    assert_eq!(value["version"], 1);
    assert!(value.get("team").is_none());
    value["future"] = json!({"unknown":true});
    assert!(parse_data(&serde_json::to_vec(&value)?).is_err());
    let aborted: Result<()> = store.update(|data| {
        data.version = 2;
        data.team = Some(Default::default());
        bail!("interrupted migration")
    });
    assert!(aborted.is_err());
    assert_eq!(old, store.namespace.read(|b| Ok(b.to_vec()))?);
    store.team_command(
        &root,
        "root",
        "s",
        TeamCommand::Save {
            title: "sample".into(),
            nodes,
            graph_id: None,
            revision: None,
        },
    )?;
    let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    let current = reopened
        .namespace
        .read(|b| Ok(serde_json::from_slice::<Value>(b)?))?;
    assert_eq!(current["version"], 2);
    for key in ["works", "inputs", "inputIds", "operations"] {
        assert_eq!(current[key], value[key]);
    }
    assert_eq!(reopened.current_control(&scope(), "a")?, Some(control));
    Ok(())
}

#[test]
fn team_unconfirmed_owner_survives_restart_without_reassignment() -> Result<()> {
    let (tmp, store, root, nodes) = fixture()?;
    let (g, _) = store.team_command(
        &root,
        "root",
        "save",
        TeamCommand::Save {
            title: "test".into(),
            nodes,
            graph_id: None,
            revision: None,
        },
    )?;
    let id = &g.graph_id;
    store.team_command(
        &root,
        "root",
        "start",
        TeamCommand::Start {
            graph_id: id.clone(),
            revision: 1,
        },
    )?;
    let a = store.team_reserve(&root, id, 1)?.remove(0);
    store.team_launch(&root, id, &a.attempt_id)?;
    store.team_unconfirmed(&root, id, &a.attempt_id)?;
    let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    let g = reopened.team_read(&root, "root", id)?.0;
    assert_eq!(g.state, TeamGraphState::NeedsReconciliation);
    assert_eq!(g.attempts[0].state, TeamAttemptState::Uncertain);
    assert!(reopened.team_reserve(&root, id, 1).is_err());
    assert!(
        reopened
            .team_finish(&root, id, &a.attempt_id, Some("late result"))
            .is_err()
    );
    assert_eq!(
        reopened.active_claim(&scope(), "a")?.unwrap().claim_id,
        a.attempt_id
    );
    Ok(())
}

#[test]
fn team_cross_connection_replay_is_observation_not_launch_authority() -> Result<()> {
    let (tmp, store, root, nodes) = fixture()?;
    let (draft, _) = store.team_command(
        &root,
        "root",
        "save",
        TeamCommand::Save {
            title: "race".into(),
            nodes,
            graph_id: None,
            revision: None,
        },
    )?;
    let gate = std::sync::Barrier::new(2);
    let acquired = std::thread::scope(|threads| {
        let jobs = (0..2)
            .map(|_| {
                threads.spawn(|| {
                    let handle = ContinuousWorkStore::open_existing(tmp.path())
                        .unwrap()
                        .unwrap();
                    gate.wait();
                    handle
                        .team_apply(
                            &root,
                            "root",
                            "start",
                            TeamCommand::Start {
                                graph_id: draft.graph_id.clone(),
                                revision: 1,
                            },
                        )
                        .unwrap()
                        .2
                })
            })
            .collect::<Vec<_>>();
        jobs.into_iter()
            .map(|j| j.join().unwrap())
            .filter(|&fresh| fresh)
            .count()
    });
    assert_eq!(acquired, 1);
    Ok(())
}

#[test]
fn team_crash_recovery_requires_exclusive_graph_ownership_and_keeps_unknown_claims() -> Result<()> {
    let (tmp, store, root, nodes) = fixture()?;
    let (g, _) = store.team_command(
        &root,
        "root",
        "save",
        TeamCommand::Save {
            title: "test".into(),
            nodes,
            graph_id: None,
            revision: None,
        },
    )?;
    let lease = store.team_lock(&g.graph_id)?.unwrap();
    store.team_command(
        &root,
        "root",
        "start",
        TeamCommand::Start {
            graph_id: g.graph_id.clone(),
            revision: 1,
        },
    )?;
    let active = store.team_reserve(&root, &g.graph_id, 2)?;
    store.team_launch(&root, &g.graph_id, &active[0].attempt_id)?;
    let observer = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    assert_eq!(observer.team_recover(&scope())?, 0);
    assert_eq!(
        observer.team_read(&root, "root", &g.graph_id)?.0.state,
        TeamGraphState::Running
    );
    drop(lease);
    assert_eq!(observer.team_recover(&scope())?, 1);
    let after = observer.team_read(&root, "root", &g.graph_id)?.0;
    assert_eq!(after.state, TeamGraphState::NeedsReconciliation);
    assert_eq!(after.attempts[0].state, TeamAttemptState::Uncertain);
    assert_eq!(after.attempts[1].state, TeamAttemptState::Cancelled);
    assert_eq!(observer.team_recover(&scope())?, 0);
    assert!(store.active_claim(&scope(), "a")?.is_some());
    assert!(store.active_claim(&scope(), "b")?.is_none());
    Ok(())
}

#[test]
fn team_failed_siblings_remain_retryable_after_a_successful_retry() -> Result<()> {
    let (_tmp, store, root, nodes) = fixture()?;
    let (g, _) = store.team_command(
        &root,
        "root",
        "save",
        TeamCommand::Save {
            title: "test".into(),
            nodes,
            graph_id: None,
            revision: None,
        },
    )?;
    let id = &g.graph_id;
    store.team_command(
        &root,
        "root",
        "start",
        TeamCommand::Start {
            graph_id: id.clone(),
            revision: 1,
        },
    )?;
    let batch = store.team_reserve(&root, id, 2)?;
    for a in &batch {
        store.team_finish(&root, id, &a.attempt_id, None)?;
    }
    for (i, previous) in batch.iter().enumerate() {
        let state = store.team_read(&root, "root", id)?.0;
        assert_eq!(state.state, TeamGraphState::Failed);
        store.team_command(
            &root,
            "root",
            &format!("retry-{i}"),
            TeamCommand::Retry {
                graph_id: id.clone(),
                revision: state.graph_revision,
                node_id: previous.node_id.clone(),
                attempt_id: previous.attempt_id.clone(),
            },
        )?;
        let retry = store.team_reserve(&root, id, 2)?;
        assert_eq!(retry.len(), 1);
        store.team_launch(&root, id, &retry[0].attempt_id)?;
        store.team_finish(&root, id, &retry[0].attempt_id, Some("new report"))?;
    }
    assert_eq!(store.team_reserve(&root, id, 2)?[0].node_id, "join");
    Ok(())
}

fn single_node_draft(
    store: &ContinuousWorkStore,
    root: &WorkIdentity,
    nodes: &[TeamNode],
) -> Result<TeamGraph> {
    Ok(store
        .team_command(
            root,
            "root",
            "save",
            TeamCommand::Save {
                title: "one".into(),
                nodes: nodes[..1].to_vec(),
                graph_id: None,
                revision: None,
            },
        )?
        .0)
}
fn start_graph(
    store: &ContinuousWorkStore,
    root: &WorkIdentity,
    graph: &TeamGraph,
) -> Result<TeamGraph> {
    Ok(store
        .team_command(
            root,
            "root",
            "start",
            TeamCommand::Start {
                graph_id: graph.graph_id.clone(),
                revision: graph.graph_revision,
            },
        )?
        .0)
}

#[test]
fn team_unapplied_requirements_block_start_and_leave_draft_readable() -> Result<()> {
    for target in ["root", "a"] {
        let (_tmp, store, root, nodes) = fixture()?;
        let graph = single_node_draft(&store, &root, &nodes)?;
        let before = store.read_work(&scope(), target)?.unwrap();
        store.queue_input(
            &scope(),
            target,
            &source(target),
            before.revision.revision,
            "q",
            "q",
            WorkInputKind::Requirement,
            json!({"text":"new demand"}),
            Some(vec![]),
        )?;
        assert!(start_graph(&store, &root, &graph).is_err());
        assert_eq!(store.team_read(&root, "root", &graph.graph_id)?.0, graph);
        assert!(store.active_claim(&scope(), "a")?.is_none());
    }
    Ok(())
}

#[test]
fn team_ledger_checks_owner_against_original_work_and_proof_against_result() -> Result<()> {
    let (_tmp, store, root, nodes) = fixture()?;
    let g = single_node_draft(&store, &root, &nodes)?;
    start_graph(&store, &root, &g)?;
    let id = &g.graph_id;
    let a = store.team_reserve(&root, id, 1)?.pop().unwrap().attempt_id;
    store.team_launch(&root, id, &a)?;
    let snapshot = store
        .namespace
        .read(|b| Ok(serde_json::from_slice::<Value>(b)?))?;
    for (field, wrong) in [
        ("ownerEpoch", json!(999)),
        ("threadId", json!("b")),
        ("claimId", json!("wrong")),
        ("released", json!(true)),
    ] {
        let mut bad = snapshot.clone();
        bad["team"]["graphs"][id]["owners"][&a][field] = wrong;
        assert!(
            parse_data(&serde_json::to_vec(&bad)?).is_err(),
            "{field} mismatch accepted"
        );
    }
    let mut early = snapshot;
    early["team"]["graphs"][id]["proofs"][&a] = json!("premature");
    assert!(parse_data(&serde_json::to_vec(&early)?).is_err());
    store.team_finish(&root, id, &a, Some("evidence"))?;
    let mut modified = store
        .namespace
        .read(|b| Ok(serde_json::from_slice::<Value>(b)?))?;
    modified["team"]["graphs"][id]["proofs"][&a] = json!("replaced");
    assert!(parse_data(&serde_json::to_vec(&modified)?).is_err());
    Ok(())
}

#[test]
fn team_stop_does_not_depend_on_a_revoked_subordinate() -> Result<()> {
    let (_tmp, store, root, nodes) = fixture()?;
    let graph = single_node_draft(&store, &root, &nodes)?;
    let g = start_graph(&store, &root, &graph)?;
    store.update(|data| {
        let id = WorkIdentity {
            scope: scope(),
            work_id: "a".into(),
        };
        data.works.get_mut(&work_key(&id)?).unwrap().record["futureAuthority"] =
            json!({"unknown":true});
        Ok(((), true))
    })?;
    assert!(store.team_sources(&scope(), &nodes[..1]).is_err());
    let stopped = store.team_command(
        &root,
        "root",
        "stop",
        TeamCommand::Control {
            graph_id: g.graph_id,
            revision: g.graph_revision,
            action: "stop".into(),
        },
    )?;
    assert_eq!(stopped.0.state, TeamGraphState::Stopped);
    Ok(())
}

#[test]
fn team_changed_requirement_blocks_approval_and_reading_stale_outputs() -> Result<()> {
    let (_tmp, store, root, nodes) = fixture()?;
    let g = single_node_draft(&store, &root, &nodes)?;
    start_graph(&store, &root, &g)?;
    let id = &g.graph_id;
    let a = store.team_reserve(&root, id, 1)?.pop().unwrap().attempt_id;
    store.team_launch(&root, id, &a)?;
    let done = store.team_finish(&root, id, &a, Some("initial evidence"))?;
    let before = store.read_work(&scope(), "a")?.unwrap();
    store.queue_input(
        &scope(),
        "a",
        &source("a"),
        before.revision.revision,
        "new",
        "new",
        WorkInputKind::Requirement,
        json!({"text":"revise the evidence"}),
        Some(vec![]),
    )?;
    assert!(store.team_outputs(&root, &done).is_err());
    assert!(
        store
            .team_command(
                &root,
                "root",
                "review",
                TeamCommand::Review {
                    graph_id: id.clone(),
                    revision: done.graph_revision,
                    result_id: done.result_id.clone().unwrap(),
                    action: "approve".into()
                }
            )
            .is_err()
    );
    assert_eq!(store.team_read(&root, "root", id)?.0, done);
    Ok(())
}

#[test]
fn team_revocation_without_source_read_preserves_the_root_receipt() -> Result<()> {
    let (_tmp, store, root, nodes) = fixture()?;
    let g = single_node_draft(&store, &root, &nodes)?;
    start_graph(&store, &root, &g)?;
    let id = &g.graph_id;
    let a = store.team_reserve(&root, id, 1)?.pop().unwrap().attempt_id;
    store.team_launch(&root, id, &a)?;
    let done = store.team_finish(&root, id, &a, Some("owned"))?;
    let result = done.result_id.unwrap();
    let approved = store
        .team_command(
            &root,
            "root",
            "approve",
            TeamCommand::Review {
                graph_id: id.clone(),
                revision: done.graph_revision,
                result_id: result.clone(),
                action: "approve".into(),
            },
        )?
        .0;
    let command = |revision, action: &str| TeamCommand::Knowledge {
        graph_id: id.clone(),
        revision,
        result_id: result.clone(),
        node_id: "one".into(),
        action: action.into(),
    };
    let published = store
        .team_command(
            &root,
            "root",
            "publish",
            command(approved.graph_revision, "publish"),
        )?
        .0;
    store.update(|data| {
        let id = WorkIdentity {
            scope: scope(),
            work_id: "a".into(),
        };
        data.works.get_mut(&work_key(&id)?).unwrap().record["futureAuthority"] = json!(true);
        Ok(((), true))
    })?;
    assert!(store.team_knowledge(&root, &published).is_err());
    let (revoked, receipt) = store.team_command(
        &root,
        "root",
        "revoke",
        command(published.graph_revision, "revoke"),
    )?;
    assert_eq!(
        store.team_operation(&root, "root", "team/knowledge/set", "revoke")?,
        Some(receipt)
    );
    store.update(|data| {
        let id = WorkIdentity {
            scope: scope(),
            work_id: "a".into(),
        };
        data.works
            .get_mut(&work_key(&id)?)
            .unwrap()
            .record
            .as_object_mut()
            .unwrap()
            .remove("futureAuthority");
        Ok(((), true))
    })?;
    assert!(store.team_knowledge(&root, &revoked)?.is_empty());
    Ok(())
}

#[test]
fn team_suggestion_reopen_rejects_equivalent_drafts_and_caps_changed_inputs() -> Result<()> {
    let (tmp, store, root, mut nodes) = fixture()?;
    let begin = |s: &ContinuousWorkStore, request: &str, nodes: &[TeamNode]| {
        s.team_begin_suggestion(&root, "root", request, "Plan", nodes)
    };
    begin(&store, "first", &nodes)?;
    let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    nodes[2].depends_on.reverse();
    nodes[1].priority = Some(TeamPriority::High);
    nodes.reverse();
    assert_eq!(
        begin(&reopened, "reopen", &nodes).unwrap_err().to_string(),
        "suggestion_already_requested"
    );
    for request in ["second", "third"] {
        nodes[0].title = Some(request.into());
        begin(&store, request, &nodes)?;
    }
    nodes[0].title = Some("fourth".into());
    assert_eq!(
        begin(&reopened, "fourth", &nodes).unwrap_err().to_string(),
        "team_suggestion_limit"
    );
    assert!(store.team_list(&root, "root")?.is_empty());
    Ok(())
}

#[test]
fn team_suggestion_is_one_shot_and_never_creates_a_work_or_graph() -> Result<()> {
    let (tmp, store, root, nodes) = fixture()?;
    let before = store.read_work(&root.scope, "root")?;
    store.team_begin_suggestion(&root, "root", "invoice-1", "Plan", &nodes)?;
    let opened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    assert!(
        opened
            .team_begin_suggestion(&root, "root", "invoice-1", "Changed", &nodes)
            .is_err()
    );
    assert!(
        opened
            .team_begin_suggestion(&root, "wrong", "invoice-2", "Plan", &nodes)
            .is_err()
    );
    assert!(opened.team_list(&root, "root")?.is_empty());
    assert_eq!(opened.read_work(&root.scope, "root")?, before);
    Ok(())
}

#[test]
fn team_capacity_keeps_room_for_stop_and_revocation() {
    let cutoff = team::regular_operation_limit();
    assert!(cutoff > 0 && cutoff < MAX_OPERATIONS);
    assert!(team::operation_allowed(cutoff, true));
    assert!(!team::operation_allowed(cutoff, false));
    assert!(!team::operation_allowed(MAX_OPERATIONS, true));
}

#[test]
fn team_local_cleanup_is_not_a_retry_or_payment_receipt() -> Result<()> {
    let (_tmp, store, root, nodes) = fixture()?;
    let (g, _) = store.team_command(
        &root,
        "root",
        "save",
        TeamCommand::Save {
            title: "test".into(),
            nodes,
            graph_id: None,
            revision: None,
        },
    )?;
    let id = &g.graph_id;
    store.team_command(
        &root,
        "root",
        "start",
        TeamCommand::Start {
            graph_id: id.clone(),
            revision: 1,
        },
    )?;
    let attempt = store.team_reserve(&root, id, 1)?.remove(0);
    store.team_launch(&root, id, &attempt.attempt_id)?;
    store.team_unconfirmed_locally_ended(&root, id, &attempt.attempt_id)?;
    let g = store.team_read(&root, "root", id)?.0;
    assert_eq!(g.state, TeamGraphState::NeedsReconciliation);
    assert_eq!(g.attempts[0].state, TeamAttemptState::Uncertain);
    assert_eq!(store.team_occupied_slots()?, 0);
    assert!(store.active_claim(&scope(), "a")?.is_some());
    assert!(store.team_launch(&root, id, &attempt.attempt_id).is_err());
    assert!(
        store
            .team_finish(&root, id, &attempt.attempt_id, Some("stale"))
            .is_err()
    );
    Ok(())
}

#[test]
fn team_saved_draft_cannot_silently_adopt_an_applied_requirement_change() -> Result<()> {
    for target in ["a", "root"] {
        let (tmp, store, root, nodes) = fixture()?;
        let draft = single_node_draft(&store, &root, &nodes)?;
        let current = || -> Result<u64> {
            Ok(store
                .read_work(&scope(), target)?
                .unwrap()
                .revision
                .revision)
        };
        store.queue_input(
            &scope(),
            target,
            &source(target),
            current()?,
            "added",
            "add-req",
            WorkInputKind::Requirement,
            json!({"text":"Different objective"}),
            Some(vec![]),
        )?;
        let ClaimOutcome::Acquired(owner) = store.claim(
            &scope(),
            target,
            current()?,
            0,
            "apply-new",
            target,
            ClaimTrigger::Input,
        )?
        else {
            panic!("no new claim")
        };
        store.dispatch_input(
            &scope(),
            target,
            &source(target),
            "added",
            "apply-new",
            owner.owner_epoch,
            0,
        )?;
        store.mark_input_applied(
            &scope(),
            target,
            &source(target),
            "added",
            "apply-new",
            owner.owner_epoch,
            0,
            AppliedInputReference {
                attempt: TurnAttemptIdentity {
                    thread_id: target.into(),
                    turn_id: "another-turn".into(),
                    attempt_id: "another-attempt".into(),
                },
                history_uuid: "history-new".into(),
            },
        )?;
        store.release_claim(
            &scope(),
            target,
            "apply-new",
            owner.owner_epoch,
            ClaimSettlement::Completed,
        )?;
        let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
        let err = start_graph(&reopened, &root, &draft)
            .expect_err("must reject changed input even after it was applied");
        assert_eq!(err.to_string(), "stale_draft");
        assert_eq!(reopened.team_read(&root, "root", &draft.graph_id)?.0, draft);
        assert!(
            reopened
                .team_operation(&root, "root", "team/start", "start")?
                .is_none()
        );
        let edited = reopened
            .team_command(
                &root,
                "root",
                "resave",
                TeamCommand::Save {
                    title: "Confirmed again".into(),
                    nodes: draft.nodes.clone(),
                    graph_id: Some(draft.graph_id.clone()),
                    revision: Some(draft.graph_revision),
                },
            )?
            .0;
        assert_eq!(
            start_graph(&reopened, &root, &edited)?.state,
            TeamGraphState::Running
        );
    }
    Ok(())
}

#[test]
fn team_draft_freezes_preparation_identity_before_start_without_admission() -> Result<()> {
    let (_tmp, store, root, _) = fixture()?;
    let save = |name: &str, old: Option<&TeamGraph>| TeamCommand::Save {
        title: "Prepared summary".into(),
        nodes: vec![preparation(name)],
        graph_id: old.map(|g| g.graph_id.clone()),
        revision: old.map(|g| g.graph_revision),
    };
    let draft = store
        .team_command(&root, "root", "save", save("fresh", None))?
        .0;
    let state = || -> Result<serde_json::Value> {
        let bytes = store.namespace.read(|b| Ok(b.to_vec()))?;
        let db: serde_json::Value = serde_json::from_slice(&bytes)?;
        Ok(db["team"]["graphs"][&draft.graph_id]["preparations"]["new"].clone())
    };
    let original = state()?;
    assert_eq!(original["revision"], 1);
    assert!(original["binding"].is_null() && original["attempt"].is_null());
    assert!(store.read_work(&root.scope, "fresh")?.is_none());
    assert_eq!(
        store
            .team_command(&root, "root", "save", save("fresh", None))?
            .0,
        draft
    );
    assert_eq!(state()?, original);
    let edited = store
        .team_command(&root, "root", "edit", save("other", Some(&draft)))?
        .0;
    let next = state()?;
    assert_eq!(next["revision"], 2);
    assert_ne!(original["digest"], next["digest"]);
    assert!(start_graph(&store, &root, &draft).is_err());
    start_graph(&store, &root, &edited)?;
    assert_eq!(state()?, next);
    assert!(store.read_work(&root.scope, "other")?.is_none());
    Ok(())
}

fn approve_command(graph: &TeamGraph, action: &str) -> TeamCommand {
    TeamCommand::Review {
        graph_id: graph.graph_id.clone(),
        revision: graph.graph_revision,
        result_id: graph.result_id.clone().unwrap(),
        action: action.into(),
    }
}

fn team_reviewable(
    store: &ContinuousWorkStore,
    root: &WorkIdentity,
    nodes: &[TeamNode],
) -> Result<TeamGraph> {
    let draft = single_node_draft(store, root, nodes)?;
    let id = &draft.graph_id;
    start_graph(store, root, &draft)?;
    let attempt = store.team_reserve(root, id, 1)?.pop().unwrap();
    store.team_launch(root, id, &attempt.attempt_id)?;
    store.team_finish(
        root,
        id,
        &attempt.attempt_id,
        Some("Bound evidence for root"),
    )
}

#[test]
fn team_completion_is_explicit_atomic_and_preserves_the_original_basis() -> Result<()> {
    for action in ["approve", "approve_and_complete"] {
        let (tmp, store, root, nodes) = fixture()?;
        let graph = team_reviewable(&store, &root, &nodes)?;
        let before = store.read_work(&scope(), "root")?.unwrap();
        let approved =
            store.team_command(&root, "root", "approval", approve_command(&graph, action))?;
        assert_eq!(approved.0.state, TeamGraphState::Completed);
        let store = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
        let after = store.read_work(&scope(), "root")?.unwrap();
        if action == "approve" {
            assert_eq!(after, before);
        } else {
            assert_eq!(after.phase, WorkPhase::Completed);
            let result = after.result.as_ref().unwrap();
            assert_eq!(Some(&result.result_id), graph.result_id.as_ref());
            assert_eq!(result.basis.owner_epoch, before.revision.owner_epoch);
            assert_eq!(
                result.basis.applied_input_sequence,
                before.revision.applied_input_sequence
            );
            assert!(result.evidence_refs.contains(&graph.attempts[0].attempt_id));
            assert!(result.required_delivery_ids.is_empty());
        }
        assert_eq!(
            store.team_command(&root, "root", "approval", approve_command(&graph, action))?,
            approved
        );
        assert_eq!(store.read_work(&scope(), "root")?.unwrap(), after);
        assert_ne!(
            store.read_work(&scope(), "a")?.unwrap().phase,
            WorkPhase::Completed
        );
    }
    Ok(())
}

#[test]
fn team_completion_refuses_a_new_root_owner_even_after_release() -> Result<()> {
    let (_tmp, store, root, nodes) = fixture()?;
    let graph = team_reviewable(&store, &root, &nodes)?;
    let rev = store.read_work(&scope(), "root")?.unwrap().revision;
    let ClaimOutcome::Acquired(owner) = store.claim(
        &scope(),
        "root",
        rev.revision,
        rev.control_epoch,
        "another-claim",
        "root",
        ClaimTrigger::Input,
    )?
    else {
        panic!("unexpected claim")
    };
    store.release_claim(
        &scope(),
        "root",
        "another-claim",
        owner.owner_epoch,
        ClaimSettlement::Completed,
    )?;
    assert!(
        store
            .team_command(
                &root,
                "root",
                "approval",
                approve_command(&graph, "approve_and_complete")
            )
            .is_err()
    );
    assert_eq!(store.team_read(&root, "root", &graph.graph_id)?.0, graph);
    assert!(store.read_work(&scope(), "root")?.unwrap().result.is_none());
    assert!(
        store
            .team_operation(&root, "root", "team/review/record", "approval")?
            .is_none()
    );
    Ok(())
}

#[test]
fn team_completion_rolls_back_if_any_accepted_delivery_is_missing() -> Result<()> {
    use kcoder_types::continuous_work::{WorkConfirmationLevel, WorkDelivery, WorkDeliveryState};
    let required = vec![WorkDeliveryRequirement {
        delivery_id: "receipt-a".into(),
        minimum_confirmation: WorkConfirmationLevel::Accepted,
    }];
    let (_tmp, store, root, nodes) = fixture_with_deliveries(required)?;
    let graph = team_reviewable(&store, &root, &nodes)?;
    let before = store.read_work(&scope(), "root")?.unwrap();
    let submit = || {
        store.team_command(
            &root,
            "root",
            "checked-approval",
            approve_command(&graph, "approve_and_complete"),
        )
    };
    let blocked = submit().unwrap_err();
    assert!(
        blocked
            .chain()
            .any(|c| c.to_string() == "CONTINUOUS_WORK_DELIVERY_PENDING"),
        "{blocked:#}"
    );
    assert_eq!(store.read_work(&scope(), "root")?.unwrap(), before);
    assert_eq!(store.team_read(&root, "root", &graph.graph_id)?.0, graph);
    assert!(
        store
            .team_operation(&root, "root", "team/review/record", "checked-approval")?
            .is_none()
    );
    store.record_delivery(
        &scope(),
        "root",
        WorkDelivery {
            delivery_id: "receipt-a".into(),
            required_for_completion: true,
            state: WorkDeliveryState::Confirmed,
            minimum_confirmation: WorkConfirmationLevel::Accepted,
            observed_confirmation: Some(WorkConfirmationLevel::Accepted),
            receipt_ref: Some("original-receipt".into()),
        },
    )?;
    assert_eq!(submit()?.0.state, TeamGraphState::Completed);
    let completed = store.read_work(&scope(), "root")?.unwrap();
    assert_eq!(completed.phase, WorkPhase::Completed);
    assert_eq!(
        completed.result.unwrap().required_delivery_ids,
        ["receipt-a"]
    );
    Ok(())
}

#[test]
fn team_waiting_peer_runs_before_a_newly_eligible_sibling_at_equal_priority() -> Result<()> {
    for urgent in [false, true] {
        let (_tmp, store, root, mut nodes) = fixture()?;
        // The root items "one" and "two" are both ready, "aaa" is blocked on "one".
        nodes[2].node_id = "aaa".into();
        nodes[2].depends_on = vec!["one".into()];
        if urgent {
            nodes[2].priority = Some(TeamPriority::High);
        }
        let g = store
            .team_command(
                &root,
                "root",
                "save",
                TeamCommand::Save {
                    title: "Age and priority".into(),
                    nodes,
                    graph_id: None,
                    revision: None,
                },
            )?
            .0;
        start_graph(&store, &root, &g)?;
        let first = store.team_reserve(&root, &g.graph_id, 1)?.pop().unwrap();
        assert_eq!(first.node_id, "one");
        store.team_launch(&root, &g.graph_id, &first.attempt_id)?;
        store.team_finish(&root, &g.graph_id, &first.attempt_id, Some("first proof"))?;
        let second = store.team_reserve(&root, &g.graph_id, 1)?.pop().unwrap();
        assert_eq!(second.node_id, if urgent { "aaa" } else { "two" });
    }
    Ok(())
}

#[test]
fn team_equal_priority_projects_share_free_slots_before_either_gets_a_second() -> Result<()> {
    let (_dir, store, root, mut nodes) = fixture()?;
    let mut other = root.clone();
    // The second project uses a different root with a separate empty preparation.
    other.work_id = "c".into();
    nodes.pop();
    let mut drafts = vec![];
    for (identity, root_thread, plan) in [
        (&root, "root", nodes),
        (&other, "c", vec![preparation("fresh")]),
    ] {
        let saved = store
            .team_command(
                identity,
                root_thread,
                "save",
                TeamCommand::Save {
                    title: "Fair share".into(),
                    nodes: plan,
                    graph_id: None,
                    revision: None,
                },
            )?
            .0;
        let running = store
            .team_command(
                identity,
                root_thread,
                "start",
                TeamCommand::Start {
                    graph_id: saved.graph_id,
                    revision: saved.graph_revision,
                },
            )?
            .0;
        drafts.push(running);
    }
    let a = store.team_reserve(&root, &drafts[0].graph_id, 2)?;
    assert_eq!(a.len(), 1, "one graph must not starve the entire queue");
    let b = store.team_reserve(&other, &drafts[1].graph_id, 2)?;
    assert_eq!(b.len(), 1);
    assert!(
        store
            .team_reserve(&root, &drafts[0].graph_id, 2)?
            .is_empty()
    );
    Ok(())
}

#[test]
fn team_stop_before_preparation_launch_never_becomes_a_retryable_failure() -> Result<()> {
    let (_temp, store, root, _) = fixture()?;
    let saved = single_node_draft(&store, &root, &[preparation("fresh")])?;
    start_graph(&store, &root, &saved)?;
    let id = saved.graph_id;
    let item = store.team_reserve(&root, &id, 1)?.pop().unwrap();
    let graph = store.team_read(&root, "root", &id)?.0;
    let stopping = store
        .team_command(
            &root,
            "root",
            "stop",
            TeamCommand::Control {
                graph_id: id.clone(),
                revision: graph.graph_revision,
                action: "stop".into(),
            },
        )?
        .0;
    assert!(store.team_launch(&root, &id, &item.attempt_id).is_err());
    let settled = store.team_finish(&root, &id, &item.attempt_id, None)?;
    assert!(settled.graph_revision > stopping.graph_revision);
    assert_eq!(settled.state, TeamGraphState::Stopped);
    assert_eq!(settled.attempts[0].state, TeamAttemptState::Cancelled);
    assert!(store.read_work(&root.scope, "fresh")?.is_none());
    assert!(
        store
            .team_command(
                &root,
                "root",
                "retry",
                TeamCommand::Retry {
                    graph_id: id,
                    revision: settled.graph_revision,
                    node_id: item.node_id,
                    attempt_id: item.attempt_id
                }
            )
            .is_err()
    );
    Ok(())
}

#[test]
fn team_batch_refuses_changed_work_without_partial_claims() -> Result<()> {
    let (_tmp, store, root, nodes) = fixture()?;
    let graph = store
        .team_command(
            &root,
            "root",
            "save",
            TeamCommand::Save {
                title: "Check all".into(),
                nodes,
                graph_id: None,
                revision: None,
            },
        )?
        .0;
    start_graph(&store, &root, &graph)?;
    let prepared = store.team_prepare_batch(&root, &graph.graph_id, 2)?;
    assert_eq!(prepared.candidates().len(), 2);
    let key = "b";
    // Take and release a different owner after preparation without changing
    // the requirements or control epoch. The earlier batch is now stale.
    let before = store.read_work(&root.scope, key)?.unwrap().revision;
    let ClaimOutcome::Acquired(other) = store.claim(
        &root.scope,
        key,
        before.revision,
        before.control_epoch,
        "competing",
        key,
        ClaimTrigger::Input,
    )?
    else {
        panic!("competing claim missing")
    };
    store.release_claim(
        &root.scope,
        key,
        &other.claim_id,
        other.owner_epoch,
        ClaimSettlement::Completed,
    )?;
    let revision = store.read_work(&root.scope, "a")?.unwrap().revision;
    assert_eq!(
        store
            .team_reserve_prepared(prepared)
            .unwrap_err()
            .to_string(),
        "stale_assignment"
    );
    assert_eq!(
        store.read_work(&root.scope, "a")?.unwrap().revision,
        revision
    );
    assert!(store.active_claim(&root.scope, "a")?.is_none());
    assert!(
        store
            .team_read(&root, "root", &graph.graph_id)?
            .0
            .attempts
            .is_empty()
    );
    let fresh = store.team_prepare_batch(&root, &graph.graph_id, 2)?;
    let authorized_ids = fresh
        .candidates()
        .iter()
        .map(|row| row.attempt_id().to_owned())
        .collect::<Vec<_>>();
    let committed = store.team_reserve_prepared(fresh)?;
    assert_eq!(
        committed
            .into_iter()
            .map(|attempt| attempt.attempt_id)
            .collect::<Vec<_>>(),
        authorized_ids
    );
    Ok(())
}

#[test]
fn team_deadline_fences_prepared_batch_until_explicit_resume() -> Result<()> {
    let (_tmp, store, root, nodes) = fixture()?;
    let graph = single_node_draft(&store, &root, &nodes)?;
    let running = start_graph(&store, &root, &graph)?;
    let prepared = store.team_prepare_batch(&root, &graph.graph_id, 2)?;
    store.update(|data| {
        let mut value = serde_json::to_value(data.team.take())?;
        value["graphs"][&graph.graph_id]["schedule"]["startedMs"] = json!(1);
        data.team = Some(serde_json::from_value(value)?);
        Ok(((), true))
    })?;
    assert_eq!(
        store
            .team_reserve_prepared(prepared)
            .unwrap_err()
            .to_string(),
        "team_deadline"
    );
    assert!(store.active_claim(&root.scope, "a")?.is_none());
    let paused = store.team_pause_idle(&root, &graph.graph_id, running.graph_revision)?;
    assert_eq!(paused.state, TeamGraphState::Paused);
    let new_owner = store
        .team_command(
            &root,
            "root",
            "resume",
            TeamCommand::Control {
                graph_id: graph.graph_id.clone(),
                revision: paused.graph_revision,
                action: "resume".into(),
            },
        )?
        .0;
    assert!(
        store
            .team_pause_idle(&root, &graph.graph_id, running.graph_revision)
            .is_err()
    );
    assert_eq!(
        store.team_read(&root, "root", &graph.graph_id)?.0,
        new_owner
    );
    assert_eq!(store.team_reserve(&root, &graph.graph_id, 2)?.len(), 1);
    Ok(())
}

#[test]
fn team_prior_attempt_and_control_cannot_stop_or_report_on_a_later_owner() -> Result<()> {
    let (_tmp, store, root, nodes) = fixture()?;
    let draft = single_node_draft(&store, &root, &nodes)?;
    start_graph(&store, &root, &draft)?;
    let id = draft.graph_id;
    let first = store.team_reserve(&root, &id, 1)?.pop().unwrap();
    store.team_launch(&root, &id, &first.attempt_id)?;
    let failed = store.team_finish(&root, &id, &first.attempt_id, None)?;
    store.team_command(
        &root,
        "root",
        "retry",
        TeamCommand::Retry {
            graph_id: id.clone(),
            revision: failed.graph_revision,
            node_id: first.node_id,
            attempt_id: first.attempt_id.clone(),
        },
    )?;
    let second = store.team_reserve(&root, &id, 1)?.pop().unwrap();
    store.team_launch(&root, &id, &second.attempt_id)?;
    let before = store.team_read(&root, "root", &id)?;
    assert!(
        store
            .team_command(
                &root,
                "root",
                "late-stop",
                TeamCommand::Control {
                    graph_id: id.clone(),
                    revision: failed.graph_revision,
                    action: "stop".into()
                }
            )
            .is_err()
    );
    assert!(
        store
            .team_finish(&root, &id, &first.attempt_id, Some("late result"))
            .is_err()
    );
    assert_eq!(store.team_read(&root, "root", &id)?, before);
    assert_eq!(
        store.active_claim(&root.scope, "a")?.unwrap().claim_id,
        second.attempt_id
    );
    let done = store.team_finish(&root, &id, &second.attempt_id, Some("current"))?;
    let outputs = store.team_outputs(&root, &done)?;
    assert_eq!(outputs.len(), 1);
    assert_eq!(outputs[0].1, second.attempt_id);
    Ok(())
}

#[test]
fn team_recovery_exhausted_reservation_cannot_spin_or_issue_a_fourth_launch() -> Result<()> {
    let (tmp, store, root, nodes) = fixture()?;
    let draft = single_node_draft(&store, &root, &nodes)?;
    let id = &draft.graph_id;
    start_graph(&store, &root, &draft)?;
    for i in 1..=MAX_NODE_ATTEMPTS {
        let reservation = store.team_reserve(&root, id, 1)?;
        assert_eq!(reservation.len(), 1);
        assert_eq!(reservation[0].generation, i as u32);
        let observer = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
        assert_eq!(observer.team_recover(&scope())?, 1);
        let current = observer.team_read(&root, "root", id)?.0;
        assert!(observer.active_claim(&scope(), "a")?.is_none());
        let resume = || {
            observer.team_command(
                &root,
                "root",
                &format!("resume-{i}"),
                TeamCommand::Control {
                    graph_id: id.clone(),
                    revision: current.graph_revision,
                    action: "resume".into(),
                },
            )
        };
        if i < MAX_NODE_ATTEMPTS {
            assert_eq!(current.state, TeamGraphState::Paused);
            assert_eq!(resume()?.0.state, TeamGraphState::Running);
        } else {
            assert_eq!(current.state, TeamGraphState::Failed);
            assert_eq!(
                current.attempts.last().unwrap().state,
                TeamAttemptState::Cancelled
            );
            assert!(resume().is_err());
            assert!(observer.team_reserve(&root, id, 1).is_err());
            assert_eq!(observer.team_recover(&scope())?, 0);
            assert_eq!(observer.team_read(&root, "root", id)?.0, current);
        }
    }
    Ok(())
}

#[test]
fn team_recovery_failed_sibling_keeps_unlaunched_reservation_recoverable() -> Result<()> {
    let (tmp, store, root, nodes) = fixture()?;
    let graph = store
        .team_command(
            &root,
            "root",
            "save",
            TeamCommand::Save {
                title: "interrupted siblings".into(),
                nodes,
                graph_id: None,
                revision: None,
            },
        )?
        .0;
    let id = &graph.graph_id;
    start_graph(&store, &root, &graph)?;
    let reservations = store.team_reserve(&root, id, 2)?;
    let failed = &reservations[0];
    store.team_finish(&root, id, &failed.attempt_id, None)?;
    let observer = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    assert_eq!(observer.team_recover(&scope())?, 1);
    let current = observer.team_read(&root, "root", id)?.0;
    assert_eq!(current.state, TeamGraphState::Failed);
    observer.team_command(
        &root,
        "root",
        "retry",
        TeamCommand::Retry {
            graph_id: id.clone(),
            revision: current.graph_revision,
            node_id: failed.node_id.clone(),
            attempt_id: failed.attempt_id.clone(),
        },
    )?;
    let retry = observer.team_reserve(&root, id, 2)?;
    assert_eq!(retry.len(), 2);
    for attempt in retry {
        assert_eq!(attempt.generation, 2);
        observer.team_launch(&root, id, &attempt.attempt_id)?;
        observer.team_finish(&root, id, &attempt.attempt_id, Some("usable"))?;
    }
    assert_eq!(observer.team_reserve(&root, id, 2)?[0].node_id, "join");
    Ok(())
}

#[test]
fn team_executor_is_bound_to_each_node_and_not_changed_by_a_replayed_receipt() -> Result<()> {
    let (tmp, store, root, nodes) = fixture()?;
    let draft = single_node_draft(&store, &root, &nodes)?;
    let id = &draft.graph_id;
    let start = || TeamCommand::Start {
        graph_id: id.clone(),
        revision: draft.graph_revision,
    };
    let policy = |identity: &str| TeamHostPolicy {
        limits: None,
        executor_token: None,
        independent_review: false,
        node_executors: BTreeMap::from([("one".into(), identity.repeat(64))]),
        ..Default::default()
    };
    for invalid in [TeamHostPolicy::default(), policy("q")] {
        assert!(
            store
                .team_apply_with_policy(&root, "root", "start", start(), invalid)
                .is_err()
        );
        assert_eq!(store.team_read(&root, "root", id)?.0, draft);
    }
    let (_, receipt, committed) =
        store.team_apply_with_policy(&root, "root", "start", start(), policy("a"))?;
    assert!(committed);
    let other = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    let (_, replay, committed) =
        other.team_apply_with_policy(&root, "root", "start", start(), policy("b"))?;
    assert_eq!(receipt, replay);
    assert!(!committed);
    let batch = other.team_prepare_batch(&root, id, 1)?;
    assert_eq!(batch.candidates()[0].executor(), "a".repeat(64));
    let attempt = other.team_reserve_prepared(batch)?.pop().unwrap();
    let launch =
        |key: &str| other.team_launch_bound(&root, id, &attempt.attempt_id, &key.repeat(64));
    assert_eq!(
        launch("b").unwrap_err().to_string(),
        "team_executor_changed"
    );
    assert_eq!(
        other.team_read(&root, "root", id)?.0.attempts[0].state,
        TeamAttemptState::Reserved
    );
    launch("a")?;
    assert!(launch("a").is_err());
    let failed = other.team_finish(&root, id, &attempt.attempt_id, None)?;
    let retry = || TeamCommand::Retry {
        graph_id: id.clone(),
        revision: failed.graph_revision,
        node_id: attempt.node_id.clone(),
        attempt_id: attempt.attempt_id.clone(),
    };
    assert_eq!(
        store
            .team_apply_with_policy(&root, "root", "retry", retry(), policy("b"))
            .unwrap_err()
            .to_string(),
        "team_executor_changed"
    );
    assert_eq!(store.team_read(&root, "root", id)?.0, failed);
    assert!(
        store
            .team_apply_with_policy(&root, "root", "retry", retry(), policy("a"))?
            .2
    );
    Ok(())
}

#[test]
fn team_protected_draft_withdraws_pending_launch_and_preserves_original_receipts() -> Result<()> {
    let (tmp, store, root, nodes) = fixture()?;
    let draft = single_node_draft(&store, &root, &nodes)?;
    let id = &draft.graph_id;
    start_graph(&store, &root, &draft)?;
    let reservation = store.team_reserve(&root, id, 1)?.pop().unwrap();
    let before = store.team_operation(&root, "root", "team/start", "start")?;
    let other = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    other.team_apply_with_policy(
        &root,
        "root",
        "save-protected",
        TeamCommand::Save {
            title: "Independent".into(),
            nodes: nodes[1..2].to_vec(),
            graph_id: None,
            revision: None,
        },
        TeamHostPolicy {
            independent_review: true,
            ..Default::default()
        },
    )?;
    assert_eq!(
        store
            .team_launch(&root, id, &reservation.attempt_id)
            .unwrap_err()
            .to_string(),
        "team_independent_review_required"
    );
    assert!(store.team_dependencies(&root, id, "one").is_err());
    let after = store.team_finish(&root, id, &reservation.attempt_id, None)?;
    assert_eq!(after.state, TeamGraphState::Failed);
    assert!(store.active_claim(&scope(), "a")?.is_none());
    assert_eq!(
        store.team_operation(&root, "root", "team/start", "start")?,
        before
    );
    assert_eq!(
        store
            .team_command(
                &root,
                "root",
                "stop",
                TeamCommand::Control {
                    graph_id: id.clone(),
                    revision: after.graph_revision,
                    action: "stop".into()
                }
            )?
            .0
            .state,
        TeamGraphState::Stopped
    );
    Ok(())
}

#[test]
fn team_pause_before_launch_cannot_reopen_the_exhausted_last_attempt() -> Result<()> {
    let (_tmp, store, root, nodes) = fixture()?;
    let draft = single_node_draft(&store, &root, &nodes)?;
    let id = &draft.graph_id;
    start_graph(&store, &root, &draft)?;
    for i in 1..=MAX_NODE_ATTEMPTS {
        let reservation = store.team_reserve(&root, id, 1)?.pop().unwrap();
        let running = store.team_read(&root, "root", id)?.0;
        store.team_command(
            &root,
            "root",
            &format!("pause-{i}"),
            TeamCommand::Control {
                graph_id: id.clone(),
                revision: running.graph_revision,
                action: "pause".into(),
            },
        )?;
        assert!(
            store
                .team_launch(&root, id, &reservation.attempt_id)
                .is_err()
        );
        let paused = store.team_finish(&root, id, &reservation.attempt_id, None)?;
        let resume = || {
            store.team_command(
                &root,
                "root",
                &format!("resume-{i}"),
                TeamCommand::Control {
                    graph_id: id.clone(),
                    revision: paused.graph_revision,
                    action: "resume".into(),
                },
            )
        };
        if i == MAX_NODE_ATTEMPTS {
            assert_eq!(paused.state, TeamGraphState::Failed);
            assert!(resume().is_err());
            assert!(store.active_claim(&scope(), "a")?.is_none());
        } else {
            assert_eq!(paused.state, TeamGraphState::Paused);
            assert_eq!(resume()?.0.state, TeamGraphState::Running);
        }
    }
    Ok(())
}

#[test]
fn team_external_usage_survives_reopen_and_cannot_be_replaced_by_replay() -> Result<()> {
    let (tmp, store, root, nodes) = fixture()?;
    let draft = single_node_draft(&store, &root, &nodes)?;
    let id = &draft.graph_id;
    start_graph(&store, &root, &draft)?;
    let attempt = store.team_reserve(&root, id, 1)?.pop().unwrap().attempt_id;
    store.team_launch(&root, id, &attempt)?;
    let mut execution = TeamExecution {
        adapter: TeamAdapter::Claude,
        model: "fixture".into(),
        sequence: 1,
        source_digest: "1".repeat(64),
        usage: Some(TeamTokenUsage {
            input_tokens: 10,
            output_tokens: 0,
        }),
    };
    let finish = |store: &ContinuousWorkStore, observation: TeamExecution| {
        store.team_finish_observed(
            &root,
            id,
            &attempt,
            Some("approved evidence"),
            Some(observation),
        )
    };
    assert!(finish(&store, execution.clone()).is_err());
    execution.usage = None;
    let completed = finish(&store, execution.clone())?;
    assert_eq!(completed.attempts[0].execution.as_ref(), Some(&execution));
    let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
    assert_eq!(finish(&reopened, execution.clone())?, completed);
    execution.usage = Some(TeamTokenUsage {
        input_tokens: 10,
        output_tokens: 4,
    });
    assert!(finish(&reopened, execution).is_err());
    assert_eq!(reopened.team_read(&root, "root", id)?.0, completed);
    Ok(())
}

#[test]
fn team_site_takeover_prevents_stale_decisions_and_preserves_manual_changes() -> Result<()> {
    for (dirty, changed) in [(false, false), (true, false), (false, true)] {
        let (tmp, store, root, nodes) = fixture()?;
        let ready = team_reviewable(&store, &root, &nodes)?;
        let id = &ready.graph_id;
        let original = &ready.attempts[0];
        let change = |g: &TeamGraph, take: bool, expected: &str, actual: &str, owner: &str| {
            TeamCommand::Site {
                graph_id: id.clone(),
                revision: g.graph_revision,
                node_id: original.node_id.clone(),
                attempt_id: original.attempt_id.clone(),
                worktree_id: "checkout".into(),
                take,
                expected_token: expected.repeat(64),
                observation: Some(TeamSiteObservation {
                    identity: owner.repeat(64),
                    token: actual.repeat(64),
                    dirty,
                }),
            }
        };
        assert!(
            store
                .team_command(&root, "root", "take", change(&ready, true, "1", "2", "a"))
                .is_err()
        );
        let (held, receipt) =
            store.team_command(&root, "root", "take", change(&ready, true, "1", "1", "a"))?;
        assert_eq!(held.state, TeamGraphState::Paused);
        assert_eq!(store.team_site_history(&root, &held)?.len(), 1);
        assert!(
            store
                .team_command(&root, "root", "approve", approve_command(&ready, "approve"))
                .is_err()
        );
        assert!(
            store
                .team_command(
                    &root,
                    "root",
                    "resume",
                    TeamCommand::Control {
                        graph_id: id.clone(),
                        revision: held.graph_revision,
                        action: "resume".into()
                    }
                )
                .is_err()
        );
        let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
        let (_, seen, won) =
            reopened.team_apply(&root, "root", "take", change(&ready, true, "1", "3", "a"))?;
        assert!(!won);
        assert_eq!(seen, receipt);
        assert!(
            reopened
                .team_command(&root, "root", "return", change(&held, false, "2", "2", "b"))
                .is_err()
        );
        assert_eq!(reopened.team_read(&root, "root", id)?.0, held);
        let now = if changed { "2" } else { "1" };
        let (returned, _) =
            reopened.team_command(&root, "root", "return", change(&held, false, now, now, "a"))?;
        let history = reopened.team_site_history(&root, &returned)?;
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].changed, Some(changed || dirty));
        assert_eq!(history[0].attempt_id, original.attempt_id);
        assert!(
            store
                .team_command(
                    &root,
                    "root",
                    "old-approval",
                    approve_command(&ready, "approve")
                )
                .is_err()
        );
        let approve = store.team_command(
            &root,
            "root",
            "approval",
            approve_command(&returned, "approve"),
        );
        if dirty || changed {
            assert_eq!(returned.state, TeamGraphState::Stopped);
            assert!(approve.is_err());
        } else {
            assert_eq!(returned.state, TeamGraphState::WaitingReview);
            assert_eq!(approve?.0.state, TeamGraphState::Completed);
        }
    }
    Ok(())
}

#[test]
fn team_integration_lost_owner_is_query_only_and_never_passes_zero_tests() -> Result<()> {
    use kcoder_types::team_work::integration::*;
    for (interrupted, retain) in [(true, false), (false, false), (false, true)] {
        let (tmp, store, root, mut nodes) = fixture()?;
        nodes.truncate(2);
        let draft = store
            .team_command(
                &root,
                "root",
                "save",
                TeamCommand::Save {
                    graph_id: None,
                    revision: None,
                    title: "Combine".into(),
                    nodes,
                },
            )?
            .0;
        start_graph(&store, &root, &draft)?;
        let id = &draft.graph_id;
        let claims = store.team_reserve(&root, id, 2)?;
        for claim in &claims {
            store.team_launch(&root, id, &claim.attempt_id)?;
            store.team_finish(&root, id, &claim.attempt_id, Some("report"))?;
        }
        let graph = store.team_read(&root, "root", id)?.0;
        let sources = claims
            .iter()
            .map(|a| TeamIntegrationSource {
                node_id: a.node_id.clone(),
                attempt_id: a.attempt_id.clone(),
                worktree_id: format!("tree-{}", a.node_id),
            })
            .collect::<Vec<_>>();
        let candidate = TeamIntegrationCandidate {
            id: "d".repeat(64),
            graph_id: id.clone(),
            result_id: graph.result_id.clone().unwrap(),
            request_id: None,
            approval_id: None,
            base: "kcoder/integration/validated".into(),
            base_commit: "0".repeat(40),
            tree: "c".repeat(40),
            test: "sample.test.js".into(),
            parts: sources
                .iter()
                .zip(["a", "b"])
                .map(|(s, c)| TeamIntegrationPart {
                    source: s.clone(),
                    branch: format!("branch-{c}"),
                    commit: c.repeat(40),
                    ranges: vec![],
                })
                .collect(),
            state: TeamIntegrationState::Preview,
            conflicts: vec![],
            checks: vec![],
            notes: vec![],
        };
        let check = |g: &TeamGraph| TeamCommand::Integration {
            graph_id: id.clone(),
            revision: g.graph_revision,
            action: TeamIntegrationAction::Check {
                candidate: candidate.id.clone(),
                sources: sources.clone(),
            },
            observation: Some(Box::new(candidate.clone())),
        };
        let lock = store.team_lock(id)?.unwrap();
        let (checking, receipt, fresh) = store.team_apply(&root, "root", "check", check(&graph))?;
        assert!(fresh);
        let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
        assert_eq!(reopened.team_recover(&scope())?, 0);
        assert!(
            reopened
                .team_command(
                    &root,
                    "root",
                    "ordinary",
                    approve_command(&checking, "approve")
                )
                .is_err()
        );
        let results = || {
            ["a", "b", "c"]
                .into_iter()
                .map(|c| TeamIntegrationCheck {
                    revision: c.repeat(40),
                    exit_code: Some(0),
                    matched: 1,
                    failed_lines: vec![],
                    events: vec![],
                    passed: true,
                    reason: "passed".into(),
                    failures: Some(0),
                    skipped: Some(0),
                    cancelled: Some(0),
                    todo: Some(0),
                    output_sha256: "b".repeat(64),
                    diagnostic_sha256: "a".repeat(64),
                })
                .collect::<Vec<_>>()
        };
        let mut empty = results();
        empty[2].matched = 0;
        let mut invalid_lines = results();
        let combined = &mut invalid_lines[2];
        combined.passed = false;
        combined.reason = "process_failed".into();
        combined.exit_code = Some(1);
        combined.failures = Some(1);
        combined.failed_lines = vec![5, 6];
        assert!(
            store
                .team_finish_integration(&root, &checking, "check", Some(invalid_lines), true)
                .is_err()
        );
        assert!(
            store
                .team_finish_integration(&root, &checking, "check", Some(empty), true)
                .is_err()
        );
        let mut changed = results();
        changed[1].revision = "7".repeat(40);
        assert!(
            store
                .team_finish_integration(&root, &checking, "check", Some(changed), true)
                .is_err()
        );
        if retain {
            let verified =
                store.team_finish_integration(&root, &checking, "check", Some(results()), true)?;
            let approval = TeamCommand::Integration {
                graph_id: id.clone(),
                revision: verified.graph_revision,
                action: TeamIntegrationAction::Accept {
                    candidate: candidate.id.clone(),
                    check: "check".into(),
                },
                observation: Some(Box::new(candidate.clone())),
            };
            let approved = store.team_command(&root, "root", "approve", approval)?.0;
            let token = "5".repeat(64);
            let record = TeamIntegrationRetention {
                thread_id: "root".into(),
                worktree_id: "retained".into(),
                candidate_id: candidate.id.clone(),
                branch: candidate.base.clone(),
                base: "main".into(),
                token: token.clone(),
                state: "unknown".into(),
                request_id: Some("keep".into()),
                commit: Some("6".repeat(40)),
            };
            let keep = |binding: Option<TeamIntegrationRetention>| TeamCommand::Integration {
                graph_id: id.clone(),
                revision: approved.graph_revision,
                action: TeamIntegrationAction::Retain {
                    candidate: candidate.id.clone(),
                    check: "check".into(),
                    approval: "approve".into(),
                    token: token.clone(),
                    binding: binding.map(Box::new),
                },
                observation: Some(Box::new(candidate.clone())),
            };
            let mut wrong = record.clone();
            wrong.thread_id = "source".into();
            assert!(
                store
                    .team_command(&root, "root", "keep", keep(Some(wrong)))
                    .is_err()
            );
            assert!(
                store
                    .team_command(&root, "root", "keep", keep(None))
                    .is_err()
            );
            let (kept, first, won) =
                store.team_apply(&root, "root", "keep", keep(Some(record.clone())))?;
            assert!(won);
            let (current, replay, won) = reopened.team_apply(&root, "root", "keep", keep(None))?;
            assert!(!won && kept == current && first == replay);
            assert_eq!(
                reopened.team_retention(&root, &current)?,
                Some(record.clone())
            );
            assert!(
                store
                    .team_command(&root, "root", "again", keep(Some(record)))
                    .is_err()
            );
            continue;
        }
        let status = if interrupted {
            drop(lock);
            assert_eq!(reopened.team_recover(&scope())?, 1);
            assert_eq!(reopened.team_recover(&scope())?, 0);
            TeamIntegrationState::Unknown
        } else {
            store.team_finish_integration(&root, &checking, "check", Some(results()), false)?;
            drop(lock);
            TeamIntegrationState::Stale
        };
        let (current, duplicate, won) =
            reopened.team_apply(&root, "root", "check", check(&graph))?;
        assert!(!won && duplicate == receipt);
        let (snapshot, operation, history) =
            reopened.team_integration_snapshot(&root, "root", id)?;
        assert_eq!(snapshot, current);
        assert_eq!(operation, receipt);
        assert_eq!(history[0].state, status);
        assert!(
            reopened
                .team_integration_snapshot(&root, "another-thread", id)
                .is_err()
        );
        assert!(
            store
                .team_finish_integration(&root, &checking, "check", Some(results()), true)
                .is_err()
        );
        assert!(
            reopened
                .team_command(&root, "root", "again", check(&current))
                .is_err()
        );
        assert!(
            reopened
                .team_command(
                    &root,
                    "root",
                    "complete",
                    approve_command(&current, "approve_and_complete")
                )
                .is_err()
        );
        assert_eq!(reopened.team_read(&root, "root", id)?.0, current);
    }
    Ok(())
}

#[test]
fn team_capacity_limits_apply_in_the_reservation_transaction_and_survive_restart() -> Result<()> {
    use kcoder_types::team_work::capacity::{TeamLimits, TeamQuota};
    for dimension in ["account", "project", "machine", "role"] {
        let (tmp, store, root, mut nodes) = fixture()?;
        nodes.truncate(2);
        let save = TeamCommand::Save {
            graph_id: None,
            revision: None,
            title: "meter".into(),
            nodes,
        };
        let (draft, _) = store.team_command(&root, "root", "save", save)?;
        let id = &draft.graph_id;
        let start = || TeamCommand::Start {
            graph_id: id.clone(),
            revision: draft.graph_revision,
        };
        let limit = |slots, budget| {
            let quota = |scope| {
                if dimension == scope {
                    TeamQuota { slots, budget }
                } else {
                    TeamQuota {
                        slots: 2,
                        budget: 10,
                    }
                }
            };
            TeamHostPolicy {
                limits: Some(TeamLimits {
                    account: quota("account"),
                    project: quota("project"),
                    machine: quota("machine"),
                    role: quota("role"),
                }),
                node_executors: draft
                    .nodes
                    .iter()
                    .map(|n| (n.node_id.clone(), "0".repeat(64)))
                    .collect(),
                ..Default::default()
            }
        };
        assert!(
            store
                .team_apply_with_policy(&root, "root", "too-small", start(), limit(1, 1))
                .is_err()
        );
        assert_eq!(store.team_read(&root, "root", id)?.0, draft);
        let (_, _, won) =
            store.team_apply_with_policy(&root, "root", "go", start(), limit(1, 2))?;
        assert!(won);
        let batch = store.team_prepare_batch(&root, id, 2)?;
        let backup = store.team_prepare_batch(&root, id, 2)?;
        assert_eq!(batch.candidates().len(), 1);
        let first = store.team_reserve_prepared(batch)?;
        assert!(store.team_reserve_prepared(backup).is_err());
        let reopened = ContinuousWorkStore::open_existing(tmp.path())?.unwrap();
        assert!(reopened.team_reserve(&root, id, 2)?.is_empty());
        let view = reopened.team_capacity(&root, "root", id, None)?;
        assert_eq!(view.reason, "capacity");
        assert_eq!(view.project.used, 1);
        assert_eq!(view.project.active, 1);
        assert_eq!(view.waiting, 1);
        assert!(reopened.team_capacity(&root, "another", id, None).is_err());
        store.team_launch(&root, id, &first[0].attempt_id)?;
        store.team_finish(&root, id, &first[0].attempt_id, Some("one"))?;
        assert_eq!(
            reopened.team_capacity(&root, "root", id, None)?.reason,
            "ready"
        );
        let last = reopened.team_reserve(&root, id, 2)?;
        assert_eq!(last.len(), 1);
        reopened.team_launch(&root, id, &last[0].attempt_id)?;
        let done = reopened.team_finish(&root, id, &last[0].attempt_id, Some("two"))?;
        assert_eq!(done.state, TeamGraphState::WaitingReview);
        let status = store.team_capacity(&root, "root", id, None)?;
        assert_eq!(status.approvals, 1);
        assert_eq!(status.project.active, 0);
        assert_eq!(status.account.used, 2);
        assert_eq!(status.project.used, 2);
        assert_eq!(status.machine.used, 2);
        assert_eq!(status.roles.len(), 1);
        assert_eq!(status.roles[0].usage.used, 2);
        assert!(
            store
                .team_capacity(&root, "root", id, limit(2, 4).limits)
                .is_err()
        );
    }
    Ok(())
}

#[path = "team_artifact_tests.rs"]
mod artifact_tests;
#[path = "team_feedback_tests.rs"]
mod feedback_tests;
#[path = "team_library_tests.rs"]
mod library_tests;
#[path = "team_notebook_tests.rs"]
mod notebook_tests;
#[path = "team_report_tests.rs"]
mod report_tests;
#[path = "team_suggestion_tests.rs"]
mod suggestion_tests;

#[path = "team_control_tests.rs"]
mod control_tests;
