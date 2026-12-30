//! One target-owned scheduler per workspace graph. Browser connections only
//! submit authenticated decisions and project the resulting member receipts.
use super::*;
use kcoder_cli_storage::private_files::hex_sha256;
use kcoder_state::continuous_work::{WorkspaceCommand, WorkspaceMember, WorkspaceRun};
use std::collections::BTreeSet;
use std::time::Duration;

mod brief;
mod deliverable;
pub(in crate::app_server) mod evidence;
mod verification;
use kcoder_state::continuous_work::WorkspaceCheck;
use kcoder_types::team_work::verification::TeamCheckStatus as Check;
mod driver;
pub(in crate::app_server) mod layout;

fn restricted() -> bool {
    std::env::var_os("KCODER_TEAM_REVIEW_POLICY").is_some_and(|v| v != "operator")
}

pub(super) async fn request(
    engine: &QueryEngine,
    threads: &ThreadManager,
    state: &mut ConnectionState,
    out: &mpsc::Sender<Value>,
    method: &str,
    params: Value,
) -> Result<Value> {
    let source = engine.clone();
    if method == "team/project/overview" {
        let query: wire::TeamProjectOverviewRequest = serde_json::from_value(params)?;
        return tokio::task::spawn_blocking(move || overview(&source, query)).await?;
    }
    let p = params.clone();
    let host = Arc::new(tokio::task::spawn_blocking(move || Host::open(source, &p)).await??);
    ensure!(
        host.root.work_id.starts_with("team-project-"),
        "team_binding_invalid"
    );
    let root = &host.root;
    let thread = &host.thread;
    if method == "team/project/listArchived" {
        let _: wire::TeamProjectArchiveList = serde_json::from_value(params)?;
        let archived_work_ids = host.store.team_archived(root, thread)?;
        let mut restricted_work_ids = host.store.team_restricted_projects(root, thread)?;
        if restricted() && !restricted_work_ids.contains(&root.work_id) {
            restricted_work_ids.push(root.work_id.clone());
        }
        return Ok(serde_json::to_value(wire::TeamProjectArchivePage {
            archived_work_ids,
            restricted_work_ids,
        })?);
    }
    if method == "team/run/preview" {
        let q: wire::TeamRead = serde_json::from_value(params)?;
        let (graph, _) = host.read(&q.graph_id)?;
        return Ok(serde_json::to_value(layout::preview(&host, &graph).await?)?);
    }
    if method != "team/run/read" {
        let owner = continuous_work_admission::resident_target(
            threads,
            thread,
            &state.source_management_owner,
            &state.input_ended,
        )
        .context("team_source_closed")?;
        if method == "team/run/control"
            && matches!(params["action"].as_str(), Some("stop" | "pause"))
        {
            owner.verify(thread)?;
        } else {
            verify_owner(&owner, thread)?;
        }
    }
    if method == "team/project/archive" {
        let q: wire::TeamProjectArchive = serde_json::from_value(params)?;
        ensure!(q.confirmed, "team_control_invalid");
        if q.archived {
            // Pre-V2 members have no project control record. An active or
            // uncertain receipt must not disappear just because it is old.
            for graph in host.store.team_list(root, thread)? {
                let old = legacy(&host, threads, &graph).await?;
                ensure!(
                    old.as_ref()
                        .is_none_or(|value| !matches!(value.as_str(), "running" | "unknown")),
                    "team_project_active"
                );
                for n in &graph.nodes {
                    let Some(t) = existing(&host, &graph, n)? else {
                        continue;
                    };
                    let m =
                        turn_receipts::query(receipt_params(&graph, &t), threads, engine).await?;
                    ensure!(
                        m.receipt.is_none_or(|r| !matches!(
                            r.status,
                            kcoder_app_protocol::TurnReceiptStatus::Running
                                | kcoder_app_protocol::TurnReceiptStatus::Unknown
                        )),
                        "team_project_active"
                    );
                }
            }
        }
        let archived = host
            .store
            .team_archive(root, thread, &q.request_id, q.archived)?;
        return Ok(serde_json::to_value(wire::TeamProjectArchiveResult {
            thread_id: q.thread_id,
            work_id: q.work_id,
            archived,
        })?);
    }
    let id = params["graphId"]
        .as_str()
        .filter(|id| valid_id(id))
        .context("team_control_invalid")?
        .to_owned();
    // Reading a single damaged member's history must not make the project
    // impossible to stop. A degraded view exposes no member addresses,
    // command evidence or folder assignments and can never start a turn.
    let protective =
        method == "team/run/control" && matches!(params["action"].as_str(), Some("stop" | "pause"));
    let (graph, limited) = if protective || method == "team/run/read" {
        let (graph, _) = host.store.team_read(root, thread, &id)?;
        validate_graph(&graph.nodes).map_err(anyhow::Error::msg)?;
        let limited = host.verify_sources(&graph.nodes).is_err();
        host.scope.verify()?;
        (graph, limited)
    } else {
        (host.read(&id)?.0, false)
    };
    let current = host.store.team_workspace_read(root, thread, &id)?;
    ensure!(!limited || current.is_some(), "team_binding_invalid");
    if matches!(
        method,
        "team/run/diff" | "team/run/apply" | "team/run/reconcile"
    ) {
        return layout::review(
            host,
            graph,
            current.context("team_run_missing")?,
            params,
            method,
        )
        .await;
    }
    if method == "team/run/read" {
        let _: wire::TeamRead = serde_json::from_value(params)?;
        let mut view = status(
            &graph,
            current.as_ref(),
            state.team.verify_run,
            state.team.layout,
            state.team.control_revision,
        )?;
        // A stale running marker cannot authorize a new worker after restart.
        if current
            .as_ref()
            .is_some_and(|run| matches!(run.state.as_str(), "running" | "stopping"))
            && host.store.team_lock(&id)?.is_some()
        {
            view.scheduled = false;
            view.recovery_required = state.team.control_revision.then_some(true);
            view.state = if current.as_ref().is_some_and(|r| r.state == "stopping") {
                "stopping"
            } else {
                "paused"
            }
            .into();
            view.can_start = view.state == "paused"
                && (state.team.verify_run
                    || current.as_ref().is_none_or(|r| r.verification.is_empty()));
            view.can_stop = true;
        }
        if current.as_ref().is_some_and(|r| {
            (!state.team.layout && r.layout.is_some())
                || (!state.team.control_revision && r.guarded())
        }) {
            view.can_start = false
        }
        return status_reply(view, limited);
    }
    let queue = state.team_queue.clone().context("team_queue_closed")?;
    let (revision, key, cmd) = match method {
        "team/run/start" => {
            let q: wire::TeamWorkspaceStart = serde_json::from_value(params)?;
            ensure!(
                q.revision_guard != Some(true) || state.team.control_revision,
                "team_control_invalid"
            );
            if let Some(layout) = &q.layout {
                ensure!(
                    state.team.layout && layout.valid(&graph.nodes),
                    "team_layout_invalid"
                );
                if current.is_none() {
                    layout::validate(&host, &graph, layout).await?;
                }
            }
            if current.is_none() && (q.verification.is_some() || q.layout.is_some()) {
                // Old turns did not receive the new criteria. Never bind a
                // new delivery contract retroactively to a prior assignment.
                for node in &graph.nodes {
                    if let Some(t) = existing(&host, &graph, node)? {
                        ensure!(
                            turn_receipts::query(receipt_params(&graph, &t), threads, engine)
                                .await?
                                .receipt
                                .is_none(),
                            "team_workspace_bound"
                        );
                    }
                }
            }
            ensure!(
                q.confirmed && !restricted(),
                "team_independent_review_required"
            );
            ensure!(
                current.is_some() || legacy(&host, threads, &graph).await?.is_none(),
                "team_workspace_bound"
            );
            ensure!(graph.nodes.iter().all(|n|n.title.is_some() && (n.is_reserved_member() || n.scope_ref.is_none())),"team_binding_invalid");
            (
                q.graph_revision,
                q.request_id,
                WorkspaceCommand::Start {
                    guarded: q.revision_guard == Some(true),
                    english: q.english,
                    strict: q.strict,
                    layout: q.layout,
                    verification: match q.verification {
                        Some(rules) => {
                            ensure!(
                                state.team.verify_run
                                    && !rules.is_empty()
                                    && rules.len() <= graph.nodes.len(),
                                "team_check_invalid"
                            );
                            rules
                        }
                        None => Vec::new(),
                    },
                },
            )
        }
        "team/run/control" => {
            let mut q: wire::TeamWorkspaceControl = serde_json::from_value(params)?;
            if let Some(token) = &q.expected_run_revision {
                ensure!(
                    state.team.control_revision
                        && token.len() == 64
                        && token.bytes().all(|c| c.is_ascii_hexdigit()),
                    "team_control_invalid"
                );
            }
            // A shared broker advertises its full capability set. A distinct
            // control verb proves that this client understands the checks.
            let has_checks = current.as_ref().is_some_and(|r| !r.verification.is_empty());
            let scoped = current.as_ref().is_some_and(|r| r.layout.is_some());
            if let Some(policy) = &q.layout {
                ensure!(
                    state.team.control_revision
                        && q.expected_run_revision.is_some()
                        && q.action == "resume_scoped"
                        && q.confirmed,
                    "team_layout_invalid"
                );
                if current.as_ref().and_then(|r| r.layout.as_ref()) != Some(policy) {
                    layout::validate(&host, &graph, policy).await?;
                }
            }
            if q.action == "resume_scoped" {
                ensure!(
                    state.team.layout && scoped && (!has_checks || state.team.verify_run),
                    "team_control_invalid"
                );
                q.action = "resume".into();
            } else if scoped && !matches!(q.action.as_str(), "pause" | "stop") {
                bail!("team_control_invalid")
            } else if q.action == "resume_verified" {
                ensure!(state.team.verify_run && has_checks, "team_control_invalid");
                q.action = "resume".into();
            } else if q.action == "resume" {
                ensure!(!has_checks, "team_control_invalid");
            }
            ensure!(
                q.confirmed && matches!(q.action.as_str(), "pause" | "resume" | "stop"),
                "team_control_invalid"
            );
            ensure!(
                q.action != "resume"
                    || (!restricted()
                        && (state.team.verify_run
                            || current.as_ref().is_none_or(|r| r.verification.is_empty()))),
                "team_independent_review_required"
            );
            (
                q.graph_revision,
                q.request_id,
                WorkspaceCommand::Control {
                    layout: q.layout,
                    expected_revision: q.expected_run_revision,
                    run_id: q.run_id,
                    action: q.action,
                },
            )
        }
        _ => bail!("team_control_invalid"),
    };
    let lease = host.store.team_lock(&id)?;
    ensure!(
        lease.is_none()
            || state.team_jobs.len() < 32
            || matches!(&cmd,WorkspaceCommand::Control{action,..} if action=="stop"),
        "team_capacity"
    );
    let stopping = matches!(&cmd, WorkspaceCommand::Control { action, .. } if action == "stop");
    let (run, committed) = host
        .store
        .team_workspace_command(root, thread, &id, revision, &key, cmd)?;
    // A paused driver may be releasing its lease exactly when resume is
    // committed. The owner re-reads after release to close that hand-off.
    let lease = if lease.is_none() && committed && !run.settled() {
        host.store.team_lock(&id)?
    } else {
        lease
    };
    let mut view = status(
        &graph,
        Some(&run),
        state.team.verify_run,
        state.team.layout,
        state.team.control_revision,
    )?;
    if !committed && lease.is_some() && run.state == "running" {
        view.recovery_required = state.team.control_revision.then_some(true);
        view.state = "paused".into();
        view.can_start = state.team.verify_run || run.verification.is_empty();
        view.can_stop = true;
        view.scheduled = false;
    }
    // A previous stop may have been accepted just before its driver died.
    // A free lease lets the exact stop receipt rejoin cancellation only.
    if let Some(lease) = lease
        && !run.settled()
        && (committed || (stopping && run.state == "stopping"))
    {
        let events = state.team.events.then(|| out.clone());
        state.team_jobs.spawn(async move {
            let mut owner = lease;
            let mut graph = graph;
            loop {
                let completed_read =
                    driver::drive(host.clone(), graph.clone(), queue.clone(), events.clone()).await;
                drop(owner);
                let Ok(Some(current)) =
                    host.store
                        .team_workspace_read(&host.root, &host.thread, &id)
                else {
                    break;
                };
                if !completed_read || !matches!(current.state.as_str(), "running" | "stopping") {
                    break;
                }
                let Ok(Some(reacquired)) = host.store.team_lock(&id) else {
                    break;
                };
                owner = reacquired;
                if graph.graph_revision != current.graph_revision {
                    let Ok((fresh, _)) = host.read(&id) else {
                        break;
                    };
                    if fresh.graph_revision != current.graph_revision {
                        break;
                    }
                    graph = fresh;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        });
    }
    status_reply(view, limited)
}

fn status_reply(mut status: wire::TeamWorkspaceStatus, limited: bool) -> Result<Value> {
    if limited {
        status.can_start = false;
        status.layout = None;
        for member in &mut status.members {
            member.thread_id = None;
            member.turn_id = None;
            member.verification = None;
        }
    }
    Ok(serde_json::to_value(status)?)
}

async fn legacy(
    host: &Host,
    threads: &ThreadManager,
    graph: &wire::TeamGraph,
) -> Result<Option<String>> {
    let result = turn_receipts::query(
        json!({"threadId":host.thread,"clientMessageId":format!("project-run-{}",graph.graph_id)}),
        threads,
        &host.engine,
    )
    .await?;
    Ok(result
        .receipt
        .map(|r| json!(r.status).as_str().unwrap_or("unknown").to_string()))
}
fn slot(graph: &wire::TeamGraph, n: &wire::TeamNode) -> Result<String> {
    let digest = hex_sha256(&serde_json::to_vec(&(
        &graph.work_id,
        &graph.graph_id,
        &n.node_id,
    ))?);
    Ok(format!("node-{}", &digest[..40]))
}
fn existing(host: &Host, graph: &wire::TeamGraph, n: &wire::TeamNode) -> Result<Option<String>> {
    if !n.is_reserved_member() {
        return Ok(Some(n.source_thread_id.clone()));
    }
    let receipt = thread_creations::query(&host.engine, &slot(graph, n)?)?;
    let r = &receipt["receipt"];
    if r.is_null() {
        return Ok(None);
    }
    ensure!(
        r["status"] == "ready" && r["threadId"] == r["thread"]["id"],
        "team_binding_invalid"
    );
    Ok(Some(
        r["threadId"]
            .as_str()
            .filter(|t| valid_id(t))
            .context("team_binding_invalid")?
            .to_string(),
    ))
}
fn message_id(graph: &wire::TeamGraph, thread: &str) -> String {
    format!("project-member-{}-{thread}", graph.graph_id)
}
fn receipt_params(graph: &wire::TeamGraph, thread: &str) -> Value {
    json!({"threadId":thread,"clientMessageId":message_id(graph,thread)})
}
fn ready(n: &wire::TeamNode, run: &WorkspaceRun) -> bool {
    run.members.get(&n.node_id).is_none_or(|m| {
        matches!(
            m.state.as_str(),
            "ready" | "expert" | "unavailable" | "busy"
        )
    }) && n.depends_on.iter().all(|dep| run.accepted(dep))
}
fn status(
    graph: &wire::TeamGraph,
    run: Option<&WorkspaceRun>,
    verify: bool,
    layout: bool,
    revision: bool,
) -> Result<wire::TeamWorkspaceStatus> {
    let state = run.map_or("ready", |r| r.state.as_str());
    let members = graph
        .nodes
        .iter()
        .map(|n| {
            let row = run.and_then(|r| r.members.get(&n.node_id));
            let progress = match row.map(|m| m.state.as_str()) {
                Some("submitting") => "running",
                None if run.is_some_and(|r| r.waiting_directories.contains(&n.node_id)) => "busy",
                None if run.is_some_and(|r| r.preparing.contains(&n.node_id)) => "busy",
                Some(s) if s != "ready" => s,
                _ if run.map_or(!n.depends_on.is_empty(), |r| !ready(n, r)) => "blocked",
                _ => "ready",
            };
            wire::TeamWorkspaceMember {
                interaction: None,
                node_id: n.node_id.clone(),
                thread_id: row.map(|m| m.thread_id.clone()),
                turn_id: row.and_then(|m| m.turn_id.clone()),
                verification: run
                    .filter(|_| verify)
                    .and_then(|r| r.verification.get(&n.node_id))
                    .map(|item| wire::TeamWorkspaceEvidence {
                        file: item.rule.file.clone(),
                        command: item.rule.command.clone(),
                        status: item.status,
                        digest: item.digest.clone(),
                        exit_code: item.exit_code,
                    }),
                state: progress.to_owned(),
            }
        })
        .collect();
    Ok(wire::TeamWorkspaceStatus {
        recovery_required: None,
        run_revision: run
            .filter(|_| revision)
            .map(WorkspaceRun::control_revision)
            .transpose()?,
        layout: run.filter(|_| layout).and_then(|r| r.layout.clone()),
        graph_id: graph.graph_id.clone(),
        graph_revision: graph.graph_revision,
        run_id: run.map(|r| r.run_id.clone()),
        state: state.into(),
        scheduled: state == "running",
        can_start: matches!(state, "ready" | "paused" | "unknown")
            && (verify || run.is_none_or(|r| r.verification.is_empty())),
        can_stop: matches!(state, "running" | "paused" | "unknown"),
        strict: run.is_some_and(|r| r.strict),
        members,
    })
}

fn overview(engine: &QueryEngine, q: wire::TeamProjectOverviewRequest) -> Result<Value> {
    ensure!(
        q.projects
            .first()
            .is_some_and(|p| p.thread_id == q.thread_id && p.work_id == q.work_id),
        "team_binding_invalid"
    );
    let (scope, store) = Host::storage(engine)?;
    let pairs = q
        .projects
        .into_iter()
        .map(|p| (p.thread_id, p.work_id))
        .collect::<Vec<_>>();
    scope.verify()?;
    let items = store
        .team_project_overview(scope.scope(), &pairs)?
        .into_iter()
        .filter(|row| thread_history_path(engine, &row.thread_id).is_ok())
        .map(|row| wire::TeamProjectOverview {
            thread_id: row.thread_id,
            work_id: row.work_id,
            mode: row.mode.into(),
            completed: row.completed,
            total: row.total,
            running: row.running,
            attention: row.attention,
            active: row.active,
            updated_at_ms: row.updated_at_ms,
            run: row.run,
        })
        .collect();
    scope.verify()?;
    Ok(serde_json::to_value(wire::TeamProjectOverviewPage {
        items,
    })?)
}
