//! Human-selected complementary branches. A preview never launches tests.
//! A single-use check receipt is recorded before the first local test.
mod retention;
use super::*;
use kcoder_cli_storage::private_files::hex_sha256;
use kcoder_state::continuous_work::{TeamHostPolicy, TeamIntegrationAction as Action};
use kcoder_workspace_resources::team_verify;
use std::path::{Path, PathBuf};
use wire::{
    TeamIntegrationCandidate as Candidate, TeamIntegrationSource as Source,
    TeamIntegrationState as Stage,
};

pub(super) fn enabled() -> bool {
    std::env::var_os("KCODER_TEAM_VERIFY_PILOT").is_some_and(|v| v == "1")
        && std::env::var_os("KCODER_TEAM_VERIFY_NODE").is_some_and(|v| Path::new(&v).is_absolute())
        && std::env::var("KCODER_TEAM_VERIFY_TEST").is_ok_and(|s| wire::review_path(&s))
}

struct PreparedCheck {
    candidate: Candidate,
    git_id: String,
    node: PathBuf,
}

fn site_ref(graph: &wire::TeamGraph, source: &Source) -> wire::TeamSiteRead {
    wire::TeamSiteRead {
        graph_id: graph.graph_id.clone(),
        graph_revision: graph.graph_revision,
        thread_id: graph.thread_id.clone(),
        work_id: graph.work_id.clone(),
        attempt_id: source.attempt_id.clone(),
        node_id: source.node_id.clone(),
        worktree_id: source.worktree_id.clone(),
    }
}

fn options(host: &Host, g: &wire::TeamGraph) -> Result<Vec<wire::TeamSiteOption>> {
    let row = site_ref(
        g,
        &Source {
            node_id: "options".into(),
            attempt_id: "read".into(),
            worktree_id: "workspace".into(),
        },
    );
    Ok(site::choose(host, &row)?
        .options
        .into_iter()
        .filter(|item| item.worktree_id != "workspace")
        .collect())
}

async fn preview(
    host: &Host,
    graph: &wire::TeamGraph,
    sources: &[Source],
) -> Result<PreparedCheck> {
    ensure!(
        enabled() && matches!(graph.state, G::WaitingReview | G::Completed) && sources.len() == 2,
        "team_integration_unavailable"
    );
    ensure!(
        sources[0].worktree_id != sources[1].worktree_id
            && sources[0].node_id != sources[1].node_id,
        "team_integration_source"
    );
    let test = std::env::var("KCODER_TEAM_VERIFY_TEST")?;
    let node = dunce::canonicalize(PathBuf::from(
        std::env::var_os("KCODER_TEAM_VERIFY_NODE").context("team_integration_unavailable")?,
    ))?;
    let root = host.engine.state.cwd();
    let baseline = team_verify::inspect_checkout(&root, &root, "baseline").await?;
    let order = validate_graph(&graph.nodes).map_err(anyhow::Error::msg)?;
    let mut parts = Vec::new();
    let mut bindings = Vec::new();
    let mut previous = None;
    for source in sources {
        let position = order
            .iter()
            .position(|x| x == &source.node_id)
            .context("team_integration_source")?;
        ensure!(
            previous.is_none_or(|prev| prev < position),
            "team_integration_order"
        );
        previous = Some(position);
        let attempt = graph
            .attempts
            .iter()
            .rev()
            .find(|a| a.node_id == source.node_id)
            .context("stale_assignment")?;
        ensure!(
            source.worktree_id != "workspace"
                && valid_id(&source.worktree_id)
                && source.attempt_id == attempt.attempt_id
                && attempt.state == kcoder_types::team_work::TeamAttemptState::Verified,
            "stale_assignment"
        );
        let choice = site::choose(host, &site_ref(graph, source))?;
        ensure!(
            choice.baseline.as_deref() == Some(&baseline.head) && !node.starts_with(&choice.path),
            "team_integration_baseline"
        );
        let observed = team_verify::inspect_checkout(&root, &choice.path, &choice.binding).await?;
        ensure!(
            !observed.dirty && observed.branch != "HEAD" && observed.head != baseline.head,
            "team_integration_uncommitted"
        );
        let ranges = team_verify::changed_lines(&root, &baseline.head, &observed.head).await?;
        bindings.push((choice.revision, observed.identity, observed.token));
        parts.push(wire::TeamIntegrationPart {
            source: source.clone(),
            branch: observed.branch,
            commit: observed.head,
            ranges,
        });
    }
    let raw = team_verify::preview_with_runner(
        &root,
        [&baseline.branch, &parts[0].branch, &parts[1].branch],
        &test,
        &node,
    )
    .await?;
    ensure!(
        raw["baseCommit"] == baseline.head
            && raw["leftCommit"] == parts[0].commit
            && raw["rightCommit"] == parts[1].commit,
        "team_integration_stale"
    );
    let state = match raw["state"].as_str() {
        Some("preview") => Stage::Preview,
        Some("conflict") => Stage::Conflict,
        _ => bail!("team_integration_stale"),
    };
    let git_id = raw["candidateId"].as_str().unwrap_or_default().to_owned();
    ensure!(
        state == Stage::Conflict || git_id.len() == 64,
        "team_integration_stale"
    );
    let result_id = graph.result_id.clone().context("team_result_missing")?;
    let id = hex_sha256(&serde_json::to_vec(&(
        "team-branches-v1",
        &host.root,
        &graph.graph_id,
        &result_id,
        &parts,
        &bindings,
        &raw,
        &baseline.identity,
    ))?);
    let candidate = Candidate {
        id,
        graph_id: graph.graph_id.clone(),
        result_id,
        request_id: None,
        approval_id: None,
        base: baseline.branch,
        base_commit: baseline.head,
        tree: raw["combinedTree"]
            .as_str()
            .context("team_integration_stale")?
            .to_owned(),
        test,
        parts,
        state,
        conflicts: raw
            .get("paths")
            .cloned()
            .map(serde_json::from_value)
            .transpose()?
            .unwrap_or_default(),
        checks: vec![],
        notes: vec![],
    };
    ensure!(candidate.structurally_valid(), "team_integration_source");
    host.scope.verify()?;
    Ok(PreparedCheck {
        candidate,
        git_id,
        node,
    })
}

async fn run_checks(
    host: &Host,
    graph: &wire::TeamGraph,
    prepared: &PreparedCheck,
    disconnected: &tokio_util::sync::CancellationToken,
) -> Result<(Vec<wire::TeamIntegrationCheck>, bool)> {
    let evidence = &prepared.candidate;
    let root = host.engine.state.cwd();
    let guard = |cwd: &Path, actual: &Path| -> Result<()> {
        ensure!(
            !disconnected.is_cancelled() && pilot(&host.engine) && enabled(),
            "team_integration_stopped"
        );
        host.scope.verify()?;
        ensure!(
            host.read(&graph.graph_id)?.0 == *graph,
            "team_integration_stale"
        );
        let Some((kcoder_tools::VerifierTestOrigin::Candidate, relative)) =
            kcoder_engine::agent::verifier_test_provenance(cwd, actual, &root)
        else {
            bail!("team_integration_origin")
        };
        ensure!(relative.as_os_str().is_empty(), "team_integration_origin");
        Ok(())
    };
    let report = team_verify::check_for_project(
        &root,
        [
            &evidence.base,
            &evidence.parts[0].branch,
            &evidence.parts[1].branch,
        ],
        &evidence.test,
        &prepared.node,
        &prepared.git_id,
        &guard,
    )
    .await?;
    if report["state"] == "stale" {
        return Ok((vec![], false));
    }
    ensure!(
        report["candidateId"] == prepared.git_id && report["combinedTree"] == evidence.tree,
        "team_integration_stale"
    );
    let checks = ["left", "right", "combined"]
        .into_iter()
        .map(|label| serde_json::from_value(report[label].clone()))
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let selected = evidence
        .parts
        .iter()
        .map(|p| p.source.clone())
        .collect::<Vec<_>>();
    let unchanged = preview(host, graph, &selected)
        .await
        .is_ok_and(|next| next.candidate == *evidence)
        && !disconnected.is_cancelled();
    Ok((checks, unchanged))
}

struct Change {
    request: String,
    revision: u64,
    action: Action,
}

fn mutation(method: &str, params: Value) -> Result<Change> {
    Ok(match method {
        "team/integration/retain" => {
            let q: wire::TeamIntegrationRetain = serde_json::from_value(params)?;
            Change {
                request: q.request_id,
                revision: q.graph_revision,
                action: Action::Retain {
                    candidate: q.candidate_id,
                    check: q.check_request_id,
                    approval: q.approval_id,
                    token: q.token,
                    binding: None,
                },
            }
        }
        "team/integration/check" => {
            let q: wire::TeamIntegrationRun = serde_json::from_value(params)?;
            Change {
                request: q.request_id,
                revision: q.graph_revision,
                action: Action::Check {
                    candidate: q.candidate_id,
                    sources: q.sources,
                },
            }
        }
        "team/integration/feedback" => {
            let q: wire::TeamIntegrationFeedback = serde_json::from_value(params)?;
            Change {
                request: q.request_id.clone(),
                revision: q.graph_revision,
                action: Action::Feedback {
                    candidate: q.candidate_id,
                    check: q.check_request_id,
                    note: wire::TeamIntegrationNote {
                        request_id: q.request_id,
                        attempt_id: q.attempt_id,
                        path: q.path,
                        line: q.line,
                        text: q.text,
                    },
                },
            }
        }
        "team/integration/accept" => {
            let q: wire::TeamIntegrationApprove = serde_json::from_value(params)?;
            Change {
                request: q.request_id,
                revision: q.graph_revision,
                action: Action::Accept {
                    candidate: q.candidate_id,
                    check: q.check_request_id,
                },
            }
        }
        _ => bail!("team_integration_invalid"),
    })
}

fn receipt_candidate(history: Vec<Candidate>, receipt: &wire::TeamOperation) -> Result<Candidate> {
    let request = receipt.request_id.as_str();
    history
        .into_iter()
        .find(|row| match receipt.method.as_str() {
            "team/integration/check" => row.request_id.as_deref() == Some(request),
            "team/integration/accept" => row.approval_id.as_deref() == Some(request),
            "team/integration/retain" => row.state == Stage::Accepted,
            "team/integration/feedback" => row.notes.iter().any(|note| note.request_id == request),
            _ => false,
        })
        .context("team_integration_uncertain")
}

async fn execute(
    method: &str,
    params: Value,
    engine: &QueryEngine,
    threads: &ThreadManager,
    state: &mut ConnectionState,
    out: &mpsc::Sender<Value>,
) -> Result<Value> {
    let host = Host::open(engine.clone(), &params)?;
    let owner = continuous_work_admission::resident_target(
        threads,
        &host.thread,
        &state.source_management_owner,
        &state.input_ended,
    )
    .context("team_integration_unavailable")?;
    owner.verify(&host.thread)?;
    let id = params["graphId"]
        .as_str()
        .filter(|s| valid_id(s))
        .context("team_graph_missing")?
        .to_owned();
    let (graph, operation, history) =
        host.store
            .team_integration_snapshot(&host.root, &host.thread, &id)?;
    host.validate(&graph.nodes)?;
    if method == "team/integration/read" {
        let _: wire::TeamRead = serde_json::from_value(params)?;
        let options = options(&host, &graph)?;
        let mut reply =
            json!({"graph":graph,"operation":operation,"history":history,"worktrees":options});
        if state.team.retention
            && let Some(latest) = history.last()
            && let Some(view) = retention::project(&host, &graph, latest).await?
        {
            reply["retention"] = serde_json::to_value(view)?;
        }
        host.scope.verify()?;
        owner.verify(&host.thread)?;
        return Ok(reply);
    }
    if method == "team/integration/preview" {
        let q: wire::TeamIntegrationPreview = serde_json::from_value(params)?;
        ensure!(
            graph.graph_revision == q.graph_revision && graph.state == G::WaitingReview,
            "stale_revision"
        );
        let plan = preview(&host, &graph, &q.sources).await?;
        verify_owner(&owner, &host.thread)?;
        ensure!(host.read(&id)?.0 == graph, "stale_revision");
        return Ok(json!({"graph":graph,"operation":operation,"candidate":plan.candidate}));
    }
    let mut change = mutation(method, params)?;
    let retaining = matches!(&change.action, Action::Retain { .. });
    let replay = host
        .store
        .team_operation(&host.root, &host.thread, method, &change.request)?
        .is_some();
    let mut lease = None;
    let mut prepared = None;
    let mut keep = None;
    if !replay {
        verify_owner(&owner, &host.thread)?;
        ensure!(graph.graph_revision == change.revision, "stale_revision");
        ensure!(
            if retaining {
                graph.state == G::Completed
            } else {
                graph.state == G::WaitingReview
            },
            "team_integration_stale"
        );
        let sources = match &change.action {
            Action::Check { sources, .. } => sources.clone(),
            _ => history
                .last()
                .context("team_integration_unavailable")?
                .parts
                .iter()
                .map(|p| p.source.clone())
                .collect(),
        };
        lease = Some(host.store.team_lock(&id)?.context("team_work_busy")?);
        prepared = Some(preview(&host, &graph, &sources).await?);
        if retaining {
            keep = retention::prepare(
                &host,
                &graph,
                history.last().context("team_integration_unavailable")?,
                &mut change,
            )
            .await?;
        }
    }
    // A receipt only revalidates the original payload. It does not launch
    // work or need an idle turn, including immediately after resuming.
    let _gate = if replay {
        owner.verify(&host.thread)?;
        None
    } else {
        let gate = owner
            .activity_gate
            .clone()
            .try_lock_owned()
            .context("thread_busy")?;
        verify_owner(&owner, &host.thread)?;
        Some(gate)
    };
    let _idle = if retaining && !replay {
        Some(
            owner
                .engine
                .try_reserve_managed_work_idle()
                .context("thread_busy")?,
        )
    } else {
        None
    };
    host.scope.verify()?;
    let command = TeamCommand::Integration {
        graph_id: id,
        revision: change.revision,
        action: change.action,
        observation: prepared.as_ref().map(|p| Box::new(p.candidate.clone())),
    };
    let policy = TeamHostPolicy {
        independent_review: std::env::var_os("KCODER_TEAM_REVIEW_POLICY")
            .is_some_and(|v| v != "operator"),
        ..Default::default()
    };
    let (graph, operation, committed) = host
        .store
        .team_apply_with_policy(&host.root, &host.thread, &change.request, command, policy)
        .map_err(|e| match e.to_string().as_str() {
            "team_integration_feedback_invalid"
            | "team_integration_stale"
            | "team_integration_duplicate"
            | "team_integration_unavailable"
            | "team_integration_blocked"
            | "team_independent_review_required"
            | "team_site_held"
            | "invalid_transition"
            | "request_conflict"
            | "stale_revision"
            | "stale_review" => e,
            _ => e.context("team_integration_uncertain"),
        })?;
    let (current, _, latest) = host
        .store
        .team_integration_snapshot(&host.root, &host.thread, &graph.graph_id)
        .context("team_integration_uncertain")?;
    let candidate = receipt_candidate(latest, &operation)?;
    let mut value = json!({"graph":current,"operation":operation,"candidate":candidate});
    if committed && retaining {
        let plan = keep.context("team_integration_uncertain")?;
        // The journal is authoritative once committed. An interrupted or
        // partial write can only be reconciled from the original checkout.
        let _result = retention::write(plan, &host, &graph, &candidate, &owner).await;
    }
    if state.team.retention && candidate.state == Stage::Accepted {
        if let Some(view) = retention::project(&host, &current, &candidate)
            .await
            .context("team_integration_uncertain")?
        {
            value["retention"] = serde_json::to_value(view)?;
        }
        owner
            .verify(&host.thread)
            .context("team_integration_uncertain")?;
        host.scope.verify().context("team_integration_uncertain")?;
    }
    if committed {
        let events = state.team.events.then(|| out.clone());
        changed(events.as_ref(), &graph);
        if candidate.state == Stage::Checking {
            let prepared = prepared.context("team_integration_uncertain")?;
            state.team_jobs.spawn(async move {
                let _lease = lease;
                let checked = run_checks(&host, &graph, &prepared, &owner.connection_ended).await;
                let (results, fresh) = match checked {
                    Ok((rows, same)) => (Some(rows), same),
                    Err(_) => (None, false),
                };
                if let Ok(done) = host.store.team_finish_integration(
                    &host.root,
                    &graph,
                    &change.request,
                    results,
                    fresh,
                ) && host.scope.verify().is_ok()
                    && owner.verify(&host.thread).is_ok()
                {
                    changed(events.as_ref(), &done);
                }
            });
        }
    }
    Ok(value)
}

pub(super) async fn dispatch(
    request: (&str, Value, Value),
    engine: &QueryEngine,
    threads: &ThreadManager,
    state: &mut ConnectionState,
    out: &mpsc::Sender<Value>,
) -> Result<()> {
    let (method, id, params) = request;
    let reply = match execute(method, params, engine, threads, state, out).await {
        Ok(value) => success_response(id, project_execution(value, &state.team)),
        Err(e) => match e.to_string().as_str() {
            "team_integration_uncertain" => {
                error_response(id, -32034, "check original team operation")
            }
            "team_integration_stale"
            | "stale_assignment"
            | "stale_revision"
            | "team_integration_baseline" => error_response(id, -32602, "team_integration_stale"),
            "team_integration_blocked" | "team_integration_duplicate" => {
                error_response(id, -32602, "team_integration_blocked")
            }
            "team_integration_uncommitted" => {
                error_response(id, -32602, "team_integration_uncommitted")
            }
            "team_independent_review_required" => {
                error_response(id, -32602, "team_independent_review_required")
            }
            _ => error_response(id, -32602, "team_integration_unavailable"),
        },
    };
    send(out, reply).await
}
