//! A display-only preview, with a separate revision-bound confirmation.
//! No executable loads, credential access, or model requests on the read path.
use super::*;
use kcoder_cli_storage::private_files::hex_sha256;

pub(super) fn token(
    root: &WorkIdentity,
    graph_id: &str,
    revision: u64,
    bindings: &BTreeMap<String, String>,
) -> Result<String> {
    Ok(hex_sha256(&serde_json::to_vec(&(
        "team-executor-v1",
        root,
        graph_id,
        revision,
        bindings,
    ))?))
}

fn configured_program() -> &'static str {
    match std::env::var("KCODER_TEAM_EXECUTOR").as_deref() {
        Ok("native") | Err(std::env::VarError::NotPresent) => "native",
        Ok("claude") => "claude",
        Ok("codex") => "codex",
        _ => "other",
    }
}

fn status(program: &str, runnable: bool) -> &'static str {
    if std::env::var_os("KCODER_TEAM_REVIEW_POLICY").is_some_and(|v| v != "operator") {
        return "independent_required";
    }
    if program == "other" || (program != "native" && !cfg!(target_os = "linux")) {
        return "unsupported";
    }
    if program != "native" {
        if [
            "KCODER_TEAM_EXECUTOR_AUTHORIZED",
            "KCODER_TEAM_EXECUTOR_NETWORK_AUTHORIZED",
        ]
        .iter()
        .any(|name| std::env::var_os(name).is_none_or(|v| v != "1"))
        {
            return "unauthorized";
        }
        if !std::path::Path::new("/usr/bin/bwrap").is_file() {
            return "isolation_missing";
        }
        if !team_executor::ready() {
            return "incomplete";
        }
    }
    if runnable {
        "configured"
    } else {
        "unsupported"
    }
}

pub(super) fn read(
    params: Value,
    engine: &QueryEngine,
    threads: &ThreadManager,
    state: &ConnectionState,
) -> Result<Value> {
    let host = Host::open(engine.clone(), &params)?;
    let q: wire::TeamRead = serde_json::from_value(params)?;
    let resident = |thread: &str| {
        continuous_work_admission::resident_target(
            threads,
            thread,
            &state.source_management_owner,
            &state.input_ended,
        )
    };
    let root = resident(&host.thread).context("team_source_closed")?;
    verify_owner(&root, &host.thread)?;
    let (graph, operation) = host.read(&q.graph_id)?;
    let program = configured_program();
    let mut status = status(program, state.team.run);
    let mut bindings = BTreeMap::new();
    let mut models = Vec::new();
    if status == "configured" {
        for node in &graph.nodes {
            let thread = if node.is_reserved_member() {
                ensure!(
                    state.team.deferred_members && host.root.work_id.starts_with("team-project-"),
                    "team_member_requires_binding"
                );
                &host.thread
            } else {
                &node.source_thread_id
            };
            let Some(owner) = resident(thread) else {
                status = "source_unavailable";
                break;
            };
            verify_owner(&owner, thread)?;
            let Ok(executor) = Executor::for_node(&owner.engine, node) else {
                status = "unauthorized";
                break;
            };
            let (provider, model) = executor.display();
            if ![provider, model].iter().all(|label| {
                !label.trim().is_empty()
                    && label.len() <= 256
                    && !label.chars().any(char::is_control)
                    && !label.contains("://")
            }) {
                status = "incomplete";
                break;
            }
            bindings.insert(node.node_id.clone(), executor.binding().to_owned());
            models.push(wire::TeamExecutorModel {
                node_id: node.node_id.clone(),
                provider: provider.to_owned(),
                model: model.to_owned(),
            });
        }
    }
    let proof = if status == "configured" {
        Some(token(
            &host.root,
            &graph.graph_id,
            graph.graph_revision,
            &bindings,
        )?)
    } else {
        models.clear();
        None
    };
    let executor = wire::TeamExecutorView {
        graph_id: graph.graph_id.clone(),
        graph_revision: graph.graph_revision,
        program: program.into(),
        platform: std::env::consts::OS.into(),
        status: status.into(),
        session_resume: false,
        tools: false,
        models,
        token: proof,
    };
    verify_owner(&root, &host.thread)?;
    host.scope.verify()?;
    Ok(json!({"graph":graph,"operation":operation,"executor":executor}))
}

/// An owner may query measured attempts including after a reload. No
/// workspace paths, other project identities or credentials are returned.
pub(super) fn capacity(
    params: Value,
    engine: &QueryEngine,
    threads: &ThreadManager,
    state: &ConnectionState,
) -> Result<Value> {
    let host = Host::open(engine.clone(), &params)?;
    let q: wire::TeamRead = serde_json::from_value(params)?;
    let root = continuous_work_admission::resident_target(
        threads,
        &host.thread,
        &state.source_management_owner,
        &state.input_ended,
    )
    .context("team_source_closed")?;
    root.verify(&host.thread)?;
    let limits = team_executor::limits()?;
    for _ in 0..3 {
        let capacity = host.store.team_capacity_projected(
            &host.root,
            &host.thread,
            &q.graph_id,
            limits.clone(),
            state.team.report_recovery,
        )?;
        let (graph, operation) = host.read_projected(&q.graph_id, state.team.report_recovery)?;
        if capacity.graph_revision != graph.graph_revision {
            continue;
        }
        root.verify(&host.thread)?;
        host.scope.verify()?;
        return Ok(json!({"graph":graph,"operation":operation,"capacity":capacity}));
    }
    bail!("stale_revision")
}
