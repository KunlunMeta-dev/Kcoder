//! Explicit handoff of a settled attempt to an owned local terminal.
//! Never infer a worktree from recency or accept a client-supplied path.
use super::*;
use kcoder_cli_storage::private_files::hex_sha256;
use kcoder_state::continuous_work::{TeamHostPolicy, TeamSiteObservation};
use kcoder_workspace_resources::{managed_worktrees::GitWriteLease, team_verify};
use std::{
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
};

pub(super) struct Choice {
    pub(super) path: PathBuf,
    pub(super) baseline: Option<String>,
    pub(super) binding: String,
    pub(super) revision: u64,
    pub(super) options: Vec<wire::TeamSiteOption>,
}

pub(super) fn choose(host: &Host, request: &wire::TeamSiteRead) -> Result<Choice> {
    let source = dunce::canonicalize(host.engine.state.cwd())?;
    let registry = client_worktree_store(&host.engine).load()?;
    let mut options = vec![wire::TeamSiteOption {
        worktree_id: "workspace".into(),
        label: source
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| kcoder_types::team_work::valid_title(s))
            .unwrap_or("workspace")
            .to_string(),
    }];
    let mut selected = None;
    for record in registry.records.values() {
        if record.state != "active"
            || record.comparison.is_some()
            || !valid_id(&record.worktree_id)
            || record.worktree_id == "workspace"
            || !kcoder_types::team_work::valid_title(&record.repository_name)
            || record
                .source_path
                .as_ref()
                .and_then(|p| dunce::canonicalize(p).ok())
                .as_ref()
                != Some(&source)
            || record.lease_key.is_empty()
        {
            continue;
        }
        ensure!(
            options.len() < 64 && options.iter().all(|o| o.worktree_id != record.worktree_id),
            "team_site_ambiguous"
        );
        options.push(wire::TeamSiteOption {
            worktree_id: record.worktree_id.clone(),
            label: record.repository_name.clone(),
        });
        if request.worktree_id == record.worktree_id {
            selected = Some(record);
        }
    }
    let (path, key, revision, baseline) = if request.worktree_id == "workspace" {
        (source.clone(), "workspace", 0, None)
    } else {
        let selected = selected.context("team_site_unavailable")?;
        let path = dunce::canonicalize(&selected.path)?;
        ensure!(
            path != source && path == std::path::Path::new(&selected.path),
            "team_site_changed"
        );
        (
            path,
            selected.lease_key.as_str(),
            selected.revision,
            selected.base_commit.clone(),
        )
    };
    let binding = hex_sha256(&serde_json::to_vec(&(
        &host.root,
        &request.graph_id,
        &request.node_id,
        &request.attempt_id,
        &request.worktree_id,
        key,
        &path,
    ))?);
    Ok(Choice {
        path,
        baseline,
        binding,
        revision,
        options,
    })
}

struct Mutation {
    take: bool,
    request_id: String,
    expected: String,
}
impl Mutation {
    fn command(
        &self,
        q: &wire::TeamSiteRead,
        observation: Option<TeamSiteObservation>,
    ) -> TeamCommand {
        TeamCommand::Site {
            graph_id: q.graph_id.clone(),
            revision: q.graph_revision,
            node_id: q.node_id.clone(),
            attempt_id: q.attempt_id.clone(),
            worktree_id: q.worktree_id.clone(),
            take: self.take,
            expected_token: self.expected.clone(),
            observation,
        }
    }
}

fn parse(method: &str, mut params: Value) -> Result<(wire::TeamSiteRead, Option<Mutation>)> {
    let change = if method == "team/site/read" {
        None
    } else {
        let change: wire::TeamSiteChange = serde_json::from_value(params.clone())?;
        ensure!(
            valid_id(&change.request_id)
                && change.expected_token.len() == 64
                && change.expected_token.bytes().all(|b| b.is_ascii_hexdigit()),
            "team_site_invalid"
        );
        let object = params.as_object_mut().context("team_site_invalid")?;
        object.remove("expectedToken");
        object.remove("requestId");
        Some(Mutation {
            take: method == "team/site/take",
            request_id: change.request_id,
            expected: change.expected_token,
        })
    };
    let q: wire::TeamSiteRead = serde_json::from_value(params)?;
    ensure!(
        valid_id(&q.graph_id)
            && valid_id(&q.node_id)
            && valid_id(&q.worktree_id)
            && valid_id(&q.attempt_id)
            && q.graph_revision > 0,
        "team_site_invalid"
    );
    Ok((q, change))
}

struct Outcome {
    value: Value,
    changed: Option<wire::TeamGraph>,
}

async fn execute(
    host: &Host,
    owner: &continuous_work_mutation::ResidentTarget,
    method: &str,
    q: wire::TeamSiteRead,
    change: Option<Mutation>,
    resources: (&TerminalRegistry, &AtomicU64),
    out: &mpsc::Sender<Value>,
) -> Result<Outcome> {
    let check = || -> Result<()> {
        verify_owner(owner, &host.thread)?;
        ensure!(pilot(&owner.engine), "team_site_unavailable");
        host.scope.verify()
    };
    check()?;
    let (graph, operation) = host.read(&q.graph_id)?;
    let policy = || TeamHostPolicy {
        independent_review: std::env::var_os("KCODER_TEAM_REVIEW_POLICY")
            .is_some_and(|v| v != "operator"),
        ..Default::default()
    };
    if let Some(c) = change.as_ref()
        && host
            .store
            .team_operation(&host.root, &host.thread, method, &c.request_id)?
            .is_some()
    {
        // Do not re-grant a terminal ID, look up a replaced path or spawn on replay.
        let (graph, operation, fresh) = host.store.team_apply_with_policy(
            &host.root,
            &host.thread,
            &c.request_id,
            c.command(&q, None),
            policy(),
        )?;
        ensure!(!fresh, "team_site_invalid");
        return Ok(Outcome {
            value: json!({"graph":graph,"operation":operation}),
            changed: None,
        });
    }
    ensure!(graph.graph_revision == q.graph_revision, "stale_revision");
    let attempt = graph
        .attempts
        .iter()
        .rev()
        .find(|a| a.node_id == q.node_id)
        .context("stale_assignment")?;
    ensure!(
        attempt.attempt_id == q.attempt_id
            && matches!(
                attempt.state,
                kcoder_types::team_work::TeamAttemptState::Verified
                    | kcoder_types::team_work::TeamAttemptState::Failed
            ),
        "stale_assignment"
    );
    let choice = choose(host, &q)?;
    let mut terminal = None;
    let mut handback = None;
    let mut scheduler = None;
    if let Some(c) = &change {
        scheduler = Some(
            host.store
                .team_lock(&q.graph_id)?
                .context("team_work_busy")?,
        );
        if c.take {
            terminal = Some(
                crate::app_server::terminal::prepare_site(&choice.path, &choice.binding).await?,
            );
        } else {
            // Closing the window is not an exit receipt. Refuse a live or
            // contended site and require a fresh preview of the returned tree.
            handback = Some(GitWriteLease::acquire(&choice.path, None).await?);
        }
    }
    let observed =
        team_verify::inspect_checkout(&host.engine.state.cwd(), &choice.path, &choice.binding)
            .await?;
    let token = hex_sha256(&serde_json::to_vec(&(
        &observed.token,
        choice.revision,
        &choice.baseline,
    ))?);
    check()?;
    let current = choose(host, &q)?;
    ensure!(
        choice.binding == current.binding
            && choice.revision == current.revision
            && choice.baseline == current.baseline,
        "team_site_changed"
    );
    let Some(c) = change else {
        let history = host
            .store
            .team_site_history(&host.root, &graph)?
            .into_iter()
            .map(|v| wire::TeamSiteVisit {
                node_id: v.node_id,
                attempt_id: v.attempt_id,
                worktree_id: v.worktree_id,
                request_id: v.request_id,
                changed: v.changed,
            })
            .collect();
        let view = wire::TeamSiteView {
            graph_id: q.graph_id,
            graph_revision: q.graph_revision,
            node_id: q.node_id,
            attempt_id: q.attempt_id,
            worktree_id: q.worktree_id,
            options: choice.options,
            history,
            branch: observed.branch,
            head: observed.head,
            base_commit: choice.baseline,
            token,
            dirty: observed.dirty,
            files: observed.files,
            diff: observed.diff,
            truncated: observed.truncated,
        };
        return Ok(Outcome {
            value: json!({"graph":graph,"operation":operation,"site":view}),
            changed: None,
        });
    };
    ensure!(token == c.expected, "team_site_changed");
    let _gate = owner
        .activity_gate
        .clone()
        .try_lock_owned()
        .context("thread_busy")?;
    let _idle = owner
        .engine
        .try_reserve_managed_work_idle()
        .context("thread_busy")?;
    ensure!((owner.interactions_clear)(), "thread_busy");
    check()?;
    let evidence = TeamSiteObservation {
        identity: observed.identity,
        token,
        dirty: observed.dirty,
    };
    let (graph, operation, fresh) = host
        .store
        .team_apply_with_policy(
            &host.root,
            &host.thread,
            &c.request_id,
            c.command(&q, Some(evidence)),
            policy(),
        )
        .map_err(|err| match err.to_string().as_str() {
            "team_site_unavailable"
            | "team_site_changed"
            | "team_independent_review_required"
            | "stale_assignment"
            | "stale_revision"
            | "request_conflict"
            | "team_site_held"
            | "team_site_capacity"
            | "team_capacity" => err,
            _ => err.context("team_site_uncertain"),
        })?;
    drop(handback);
    drop(scheduler);
    let mut value = json!({"graph":graph,"operation":operation});
    if fresh && let Some(terminal) = terminal {
        let port = terminal.port();
        // A failed spawn after admission leaves a paused handoff. Never
        // retry it on behalf of a client which lost the original response.
        check().context("team_site_uncertain")?;
        ensure!(
            host.store
                .team_read(&host.root, &host.thread, &q.graph_id)
                .context("team_site_uncertain")?
                .0
                == graph,
            "team_site_uncertain"
        );
        let result = crate::app_server::terminal::start_site(
            terminal,
            &host.engine.session_id(),
            resources.1.fetch_add(1, Ordering::Relaxed),
            resources.0.clone(),
            out.clone(),
        )
        .await
        .context("team_site_uncertain")?;
        value["session_id"] = json!(result.session_id);
        value["testPort"] = json!(port);
    }
    Ok(Outcome {
        value,
        changed: fresh.then_some(graph),
    })
}

pub(super) async fn dispatch(
    request: (&str, Value, Value),
    engine: &QueryEngine,
    threads: &ThreadManager,
    state: &ConnectionState,
    out: &mpsc::Sender<Value>,
    resources: (&TerminalRegistry, &AtomicU64),
) -> Result<()> {
    let (method, id, params) = request;
    let result = async {
        let host = Host::open(engine.clone(), &params)?;
        let (q, change) = parse(method, params)?;
        let owner = continuous_work_admission::resident_target(
            threads,
            &host.thread,
            &state.source_management_owner,
            &state.input_ended,
        )
        .context("team_site_unavailable")?;
        execute(&host, &owner, method, q, change, resources, out).await
    }
    .await;
    let reply = match result {
        Ok(response) => {
            if state.team.events
                && let Some(current) = response.changed
            {
                changed(Some(out), &current);
            }
            success_response(id, project_execution(response.value, &state.team))
        }
        Err(error) => {
            let code = error.to_string();
            let label = match code.as_str() {
                "team_site_uncertain" => {
                    return send(
                        out,
                        error_response(id, -32034, "check original team operation"),
                    )
                    .await;
                }
                "git_workspace_busy" | "team_work_busy" | "team_test_port_busy" | "thread_busy" => {
                    "team_site_busy"
                }
                "stale_revision"
                | "stale_assignment"
                | "team_site_changed"
                | "git_workspace_changed" => "team_site_changed",
                "team_independent_review_required" => "team_independent_review_required",
                "team_site_held" => "team_site_held",
                _ => "team_site_unavailable",
            };
            error_response(id, -32602, label)
        }
    };
    send(out, reply).await
}
