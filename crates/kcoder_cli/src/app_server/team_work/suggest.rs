//! A proposed edge list cannot create nodes, change selection or start work.
use super::*;

const MAX_ADDITIONS: usize = 8;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Proposal {
    edges: Vec<[String; 2]>,
}

fn project(
    mut nodes: Vec<wire::TeamNode>,
    text: &str,
) -> Result<(Vec<wire::TeamNode>, Vec<String>)> {
    let text = text.trim();
    let text = text
        .strip_prefix("```json")
        .and_then(|v| v.strip_suffix("```"))
        .unwrap_or(text);
    let proposal: Proposal = serde_json::from_str(text)?;
    ensure!(
        proposal.edges.len() <= kcoder_types::team_work::MAX_EDGES,
        "edge_limit"
    );
    let mut seen = std::collections::BTreeSet::new();
    let mut additions = 0;
    for [before, after] in proposal.edges {
        ensure!(
            seen.insert((before.clone(), after.clone())),
            "duplicate_edge"
        );
        let dependent = nodes
            .iter_mut()
            .find(|n| n.node_id == after)
            .context("foreign_node")?;
        if !dependent.depends_on.contains(&before) {
            additions += 1;
            ensure!(additions <= MAX_ADDITIONS, "change_limit");
            dependent.depends_on.push(before);
        }
    }
    let order = validate_graph(&nodes).map_err(anyhow::Error::msg)?;
    Ok((nodes, order))
}

fn verify_experts(nodes: &[wire::TeamNode], owners: &Residents, thread: &str) -> Result<()> {
    for node in nodes {
        if let Some(reference) = &node.expert {
            let owner = owners
                .get(&node.node_id)
                .context("team_expert_unavailable")?;
            verify_owner(
                owner,
                if node.is_reserved_member() {
                    thread
                } else {
                    &node.source_thread_id
                },
            )?;
            // Validate the pinned version under its actual principal. Never
            // include private expert instructions in the planning input.
            integrations::agent_tasks::team_text_role(&owner.engine, reference)
                .context("team_expert_unavailable")?;
        }
    }
    Ok(())
}

pub(super) async fn dispatch(
    id: Value,
    params: Value,
    engine: &QueryEngine,
    threads: &ThreadManager,
    out: &mpsc::Sender<Value>,
    state: &mut ConnectionState,
) -> Result<()> {
    let fallback = || error_response(id.clone(), -32602, "invalid or unavailable team plan");
    let Ok(q) = serde_json::from_value::<wire::TeamSuggest>(params.clone()) else {
        return send(out, fallback()).await;
    };
    if q.nodes.len() < 2
        || !kcoder_types::team_work::valid_title(&q.title)
        || !valid_id(&q.request_id)
        || q.nodes.iter().any(|n| {
            (n.scope_ref.as_deref() == Some("prepare") && !state.team.prepare)
                || (n.is_reserved_member()
                    && (!state.team.deferred_members || !q.work_id.starts_with("team-project-")))
        })
    {
        return send(out, fallback()).await;
    }
    let Some(owner) = continuous_work_admission::resident_target(
        threads,
        &q.thread_id,
        &state.source_management_owner,
        &state.input_ended,
    ) else {
        return send(out, fallback()).await;
    };
    if state.team_jobs.len() >= 4 {
        return send(out, error_response(id, -32043, "team plan busy")).await;
    }
    let mut experts = Residents::new();
    for node in q.nodes.iter().filter(|node| node.expert.is_some()) {
        let source = if node.is_reserved_member() {
            &q.thread_id
        } else {
            &node.source_thread_id
        };
        let Some(target) = continuous_work_admission::resident_target(
            threads,
            source,
            &state.source_management_owner,
            &state.input_ended,
        ) else {
            return send(out, fallback()).await;
        };
        experts.insert(node.node_id.clone(), target);
    }
    let engine = engine.clone();
    let out = out.clone();
    state.team_jobs.spawn(async move {
        // Only local preflight failures can prove this call incurred no
        // model charge. A provider error must never be treated as a refusal.
        let mut refused = None;
        let result = async {
            let host = tokio::task::spawn_blocking(move || Host::open(engine, &params)).await??;
            let _guard = owner
                .activity_gate
                .clone()
                .try_lock_owned()
                .context("thread_busy")?;
            verify_owner(&owner, &host.thread)?;
            host.validate(&q.nodes)?;
            verify_experts(&q.nodes, &experts, &host.thread)?;
            let selected_executor = Executor::probe(&owner.engine, true)?;
            ensure!(!selected_executor.external(), "team_route_denied");
            host.scope.verify()?;
            let titles = host
                .store
                .team_begin_suggestion(&host.root, &host.thread, &q.request_id, &q.title, &q.nodes)
                .inspect_err(|error| {
                    refused = match error.to_string().as_str() {
                        "suggestion_already_requested" => Some("suggestion_already_requested"),
                        "team_suggestion_limit" => Some("team_suggestion_limit"),
                        _ => None,
                    };
                })?;
            let mut selected = Vec::new();
            for (n, title) in q.nodes.iter().zip(titles) {
                selected.push(json!({
                    "id":n.node_id,"title":title,"dependsOn":n.depends_on,
                    "pinnedExpert":n.expert.is_some()
                }));
            }
            let input = serde_json::to_string(&json!({
                "objective":q.title.trim(),"nodes":selected,
                "constraints":{
                    "allowedChanges":"add dependency edges only",
                    "preserveDependencies":true,"maxNewEdges":MAX_ADDITIONS,
                    "modelRequests":1,"execution":false,"writes":false,
                    "publication":false,"newMembers":false
                }
            }))?;
            verify_owner(&owner, &host.thread)?;
            verify_experts(&q.nodes, &experts, &host.thread)?;
            host.scope.verify()?;
            ensure!(
                Executor::probe(&owner.engine, true)?.binding() == selected_executor.binding(),
                "team_route_denied"
            );
            let text = tokio::time::timeout(
                Duration::from_secs(60),
                owner
                    .engine
                    .team_dependency_plan(&input, owner.connection_ended.child_token()),
            )
            .await??;
            verify_owner(&owner, &host.thread)?;
            host.validate(&q.nodes)?;
            verify_experts(&q.nodes, &experts, &host.thread)?;
            host.scope.verify()?;
            ensure!(
                Executor::probe(&owner.engine, true)?.binding() == selected_executor.binding(),
                "team_route_denied"
            );
            let (nodes, order) = project(q.nodes.clone(), &text)?;
            host.store.team_finish_suggestion(
                &host.root,
                &host.thread,
                &q.request_id,
                &q.title,
                &q.nodes,
                &nodes,
            )?;
            host.scope.verify()?;
            verify_owner(&owner, &host.thread)?;
            Ok::<_, anyhow::Error>(json!({"nodes":nodes,"order":order}))
        }
        .await;
        let response = match (result, refused) {
            (Ok(body), _) => success_response(id, body),
            (Err(_), Some(code)) => error_response(id, -32602, code),
            (Err(_), None) => error_response(
                id,
                -32034,
                "no confirmed suggestion; do not automatically resend",
            ),
        };
        let _ = send(&out, response).await;
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn model_cannot_rewrite_selection_or_add_untrusted_edges() {
        let nodes: Vec<wire::TeamNode> = serde_json::from_value(json!([
            {"nodeId":"a","workId":"left","sourceThreadId":"one","dependsOn":[]},
            {"nodeId":"b","workId":"right","sourceThreadId":"two","dependsOn":[]}
        ]))
        .unwrap();
        for invalid in [
            r#"{"edges":[["a","b"],["b","a"]]}"#,
            r#"{"edges":[["other","b"]]}"#,
            r#"{"edges":[],"nodes":[]}"#,
            r#"{"edges":[["b","a"],["b","a"]]}"#,
            r#"{"edges":[],"writePaths":["../outside"]}"#,
            r#"{"edges":[],"approved":true,"publish":true}"#,
            r#"{"edges":[],"budget":500}"#,
            r#"{"edges":[],"expert":"new-role"}"#,
        ] {
            assert!(project(nodes.clone(), invalid).is_err());
        }
        let (valid, order) = project(nodes, r#"{"edges":[["b","a"]]}"#).unwrap();
        assert_eq!(order, ["b", "a"]);
        assert_eq!(valid[0].work_id, "left");
        assert_eq!(valid[0].depends_on, ["b"]);
    }

    #[test]
    fn changes_are_bounded_and_cannot_erase_a_manual_prerequisite() {
        let nodes = (0..=10)
            .map(|i| {
                serde_json::from_value::<wire::TeamNode>(json!({
                    "nodeId":format!("n{i}"), "workId":format!("w{i}"),
                    "sourceThreadId":format!("t{i}"), "dependsOn":[]
                }))
                .unwrap()
            })
            .collect::<Vec<_>>();
        let mut nodes = nodes;
        nodes[1].depends_on.push("n0".into());
        assert!(project(nodes.clone(), r#"{"edges":[["n1","n0"]]}"#).is_err());
        let request = |count| {
            json!({"edges":(1..=count).map(|i| ["n0".to_owned(), format!("n{i}")]).collect::<Vec<_>>()}).to_string()
        };
        let (result, _) = project(nodes.clone(), &request(9)).unwrap();
        assert_eq!(result[1].depends_on, ["n0"]);
        assert!(project(nodes.clone(), &request(10)).is_err());
        let (original, _) = project(nodes, r#"{"edges":[]}"#).unwrap();
        assert_eq!(original[1].depends_on, ["n0"]);
    }
}
