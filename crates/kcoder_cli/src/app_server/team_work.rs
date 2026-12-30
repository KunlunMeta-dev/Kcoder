//! Local team pilot. Client IDs locate records; the host revalidates original
//! history, actual profile and resident ownership before authorizing execution.
mod activation;
mod admission;
mod artifact;
mod create;
mod executor;
#[cfg(target_os = "linux")]
mod feedback;
#[cfg(target_os = "linux")]
mod integration;
mod library;
pub(super) mod notebook;
#[cfg(target_os = "linux")]
mod site;
mod suggest;
pub(super) mod workspace;
use super::*;
use crate::team_executor::{self, Executor, Reconciliation, Report};
use anyhow::{Context, Result, bail, ensure};
use kcoder_app_protocol::team_work as wire;
use kcoder_engine::continuous_work::team::InvalidTeamReport;
use kcoder_state::continuous_work::{ContinuousWorkStore as Store, HostWorkScope, TeamCommand};
use kcoder_turn_lifecycle::thread_history::thread_history_path;
use kcoder_types::{
    continuous_work::{WorkIdentity, WorkOriginKind},
    team_work::{TeamGraphState as G, TeamReportFailure, valid_id, validate_graph},
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

#[derive(Default, Debug)]
pub(super) struct Negotiation {
    report_drivers: BTreeMap<String, std::sync::Weak<ReportDriver>>,
    read: bool,
    events: bool,
    execution: bool,
    executor: bool,
    capacity: bool,
    site: bool,
    integration: bool,
    retention: bool,
    policy: bool,
    plan: bool,
    run: bool,
    review: bool,
    artifact_read: bool,
    report_recovery: bool,
    report_policy: bool,
    pub(super) project_lifecycle: bool,
    pub(super) run_v2: bool,
    overview: bool,
    control_revision: bool,
    verify_run: bool,
    layout: bool,
    complete: bool,
    knowledge: bool,
    library: bool,
    pub(super) notebook: bool,
    feedback: bool,
    suggest: bool,
    prepare: bool,
    create: bool,
    deferred_members: bool,
}
impl Negotiation {
    pub(super) fn new(
        client: &kcoder_app_protocol::ClientCapabilities,
        advertised: &mut BTreeMap<String, bool>,
        eligible: bool,
    ) -> Self {
        use kcoder_host_transport::metadata::advertise_requested as opt;
        let read = opt(client, advertised, wire::READ, eligible);
        let executor = opt(client, advertised, wire::EXECUTOR, read);
        let plan = opt(client, advertised, wire::PLAN, read);
        let events = opt(client, advertised, wire::EVENTS, read);
        let execution = opt(client, advertised, wire::EXECUTION, read);
        let policy = opt(client, advertised, wire::POLICY, plan);
        let review = opt(client, advertised, wire::REVIEW, read);
        let artifact_read = opt(client, advertised, wire::ARTIFACT_READ, read);
        let selection = std::env::var_os("KCODER_TEAM_EXECUTOR");
        let native = selection.as_deref().is_none_or(|s| s == "native");
        let ready = read
            && review
            && !native
            && executor
            && crate::team_executor::ready()
            && std::path::Path::new("/usr/bin/bwrap").is_file();
        let codex = opt(
            client,
            advertised,
            "teamExecutorCodexV1",
            ready && selection.as_deref().is_some_and(|s| s == "codex"),
        );
        let claude = opt(
            client,
            advertised,
            "teamExecutorClaudeV1",
            ready && selection.as_deref().is_some_and(|s| s == "claude"),
        );
        let constrained = std::env::var_os("KCODER_TEAM_ROUTE_POLICY").is_some()
            || std::env::var_os("KCODER_TEAM_CAPACITY").is_some();
        let run = opt(
            client,
            advertised,
            wire::RUN,
            read && review && (native || codex || claude) && (!constrained || (native && executor)),
        );
        let capacity = opt(
            client,
            advertised,
            wire::CAPACITY,
            read && native && constrained,
        );
        let complete = opt(client, advertised, wire::COMPLETE, run && review);
        #[cfg(target_os = "linux")]
        let supported = integration::enabled();
        #[cfg(not(target_os = "linux"))]
        let supported = false;
        let integration = opt(
            client,
            advertised,
            wire::INTEGRATION,
            supported && native && review && run,
        );
        let retention = opt(
            client,
            advertised,
            wire::RETENTION,
            integration && std::env::var_os("KCODER_TEAM_RETAIN_PILOT").is_some_and(|v| v == "1"),
        );
        let site = opt(
            client,
            advertised,
            wire::SITE,
            cfg!(target_os = "linux")
                && native
                && run
                && review
                && std::env::var_os("KCODER_TEAM_SITE_PILOT").is_some_and(|v| v == "1"),
        );
        let suggest = opt(client, advertised, wire::SUGGEST, native && plan && run);
        let knowledge = opt(client, advertised, wire::KNOWLEDGE, read && review);
        #[cfg(target_os = "linux")]
        let can_review = feedback::reviewer().is_some();
        #[cfg(not(target_os = "linux"))]
        let can_review = false;
        let feedback = opt(
            client,
            advertised,
            wire::FEEDBACK,
            can_review && policy && review && run && native,
        );
        let library = opt(
            client,
            advertised,
            wire::LIBRARY,
            knowledge
                && native
                && std::env::var_os("KCODER_TEAM_LIBRARY_PILOT").is_some_and(|v| v == "1"),
        );
        let prepare = opt(
            client,
            advertised,
            wire::PREPARE,
            native
                && run
                && plan
                && std::env::var_os("KCODER_TEAM_PREPARE").is_some_and(|v| v == "1"),
        );
        let create = opt(client, advertised, wire::CREATE_WORK, prepare && review);
        let deferred_members = opt(
            client,
            advertised,
            wire::DEFERRED_MEMBERS,
            create && kcoder_host_transport::process::team_studio_parent_matches(),
        );
        let report_recovery = opt(client, advertised, wire::REPORT_RECOVERY, native && run);
        let project_lifecycle = opt(
            client,
            advertised,
            wire::PROJECT_LIFECYCLE,
            deferred_members,
        );
        let run_v2 = opt(client, advertised, wire::RUN_V2, deferred_members);
        let notebook = opt(
            client,
            advertised,
            wire::NOTEBOOK,
            library && deferred_members,
        );
        Self {
            report_drivers: BTreeMap::new(),
            notebook,
            create,
            deferred_members,
            artifact_read,
            report_recovery,
            report_policy: opt(
                client,
                advertised,
                wire::REPORT_POLICY,
                report_recovery && deferred_members,
            ),
            project_lifecycle,
            overview: opt(
                client,
                advertised,
                wire::PROJECT_OVERVIEW,
                project_lifecycle && run_v2,
            ),
            control_revision: opt(client, advertised, wire::RUN_REVISION, run_v2),
            run_v2,
            layout: opt(
                client,
                advertised,
                wire::LAYOUT,
                run_v2 && cfg!(any(target_os = "linux", windows)),
            ),
            verify_run: opt(client, advertised, wire::VERIFY_RUN, run_v2),
            read,
            events,
            execution,
            executor,
            capacity,
            site,
            integration,
            retention,
            policy,
            plan,
            run,
            review,
            complete,
            knowledge,
            library,
            feedback,
            suggest,
            prepare,
        }
    }
    /// The renderer uses this graph/thread pair for turn deduplication. It
    /// selects fixed guidance only and never grants access to another thread.
    pub(super) fn workspace_assignment(&self, thread: &str, message_id: Option<&str>) -> bool {
        self.deferred_members && Self::assignment_key(thread, message_id)
    }
    // Negotiation enables the feature. A stale sender cannot opt out of a
    // hosted run's ownership fence by omitting its capability flags.
    pub(super) fn assignment_key(thread: &str, message_id: Option<&str>) -> bool {
        !thread.is_empty()
            && message_id
                .and_then(|id| id.strip_prefix("project-member-"))
                .and_then(|id| id.split_once('-'))
                .is_some_and(|(graph, target)| {
                    target == thread
                        && graph.len() == 32
                        && graph
                            .bytes()
                            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
                })
    }

    fn allowed(&self, method: &str) -> bool {
        match wire::capability(method) {
            Some(wire::CREATE_WORK) => self.create,
            Some(wire::SITE) => self.site,
            Some(wire::INTEGRATION) => self.integration,
            Some(wire::RETENTION) => self.retention,
            Some(wire::EXECUTOR) => self.executor,
            Some(wire::CAPACITY) => self.capacity,
            Some(wire::SUGGEST) => self.suggest,
            Some(wire::KNOWLEDGE) => self.knowledge,
            Some(wire::LIBRARY) => self.library,
            Some(wire::NOTEBOOK) => self.notebook,
            Some(wire::FEEDBACK) => self.feedback,
            Some(wire::READ) => self.read,
            Some(wire::PLAN) => self.plan,
            Some(wire::RUN) => self.run,
            Some(wire::REVIEW) => self.review,
            Some(wire::ARTIFACT_READ) => self.artifact_read,
            Some(wire::PROJECT_OVERVIEW) => self.overview,
            Some(wire::PROJECT_LIFECYCLE) => self.project_lifecycle,
            Some(wire::RUN_V2) => self.run_v2,
            Some(wire::LAYOUT) => self.layout,
            _ => false,
        }
    }
}
#[cfg(test)]
#[test]
fn workspace_assignment_matches_only_the_negotiated_member_and_exact_thread() {
    let enabled = Negotiation {
        deferred_members: true,
        ..Negotiation::default()
    };
    let graph = "11111111111111111111111111111111";
    let id = format!("project-member-{graph}-owned-123");
    assert!(enabled.workspace_assignment("owned-123", Some(&id)));
    assert!(!Negotiation::default().workspace_assignment("owned-123", Some(&id)));
    assert!(Negotiation::assignment_key("owned-123", Some(&id)));
    assert!(!enabled.workspace_assignment("123", Some(&id)));
    assert!(!enabled.workspace_assignment("owned-123", None));
    assert!(!enabled.workspace_assignment("owned-123", Some("project-member-malformed-owned-123")));
    assert!(!enabled.workspace_assignment("owned-123", Some(&format!("project-run-{graph}"))));
}

pub(super) fn pilot(engine: &QueryEngine) -> bool {
    if !continuous_work_mutation::pilot_enabled() {
        return false;
    }
    let directory = if kcoder_host_transport::process::team_studio_parent_matches() {
        "KCODER_TEAM_STUDIO_ROOT"
    } else {
        "KCODER_CONFIG_DIR"
    };
    let Some(path) = std::env::var_os(directory).map(std::path::PathBuf::from) else {
        return false;
    };
    path.is_absolute()
        && engine.settings_persistence_path().is_some_and(|file| {
            file.parent().is_some_and(|parent| {
                parent == path
                    || (cfg!(windows)
                        && std::fs::canonicalize(parent).is_ok_and(|actual| {
                            std::fs::canonicalize(&path).is_ok_and(|expected| actual == expected)
                        }))
            })
        })
}

struct Host {
    scope: HostWorkScope,
    store: Store,
    root: WorkIdentity,
    thread: String,
    engine: QueryEngine,
}
impl Host {
    fn open(engine: QueryEngine, p: &Value) -> Result<Self> {
        ensure!(pilot(&engine), "pilot_unavailable");
        let thread = p["threadId"]
            .as_str()
            .filter(|s| valid_id(s))
            .context("invalid_thread")?
            .to_owned();
        let work_id = p["workId"]
            .as_str()
            .filter(|s| valid_id(s))
            .context("invalid_work")?
            .to_owned();
        let (scope, store) = Self::storage(&engine)?;
        let root = WorkIdentity {
            scope: scope.scope().clone(),
            work_id,
        };
        let host = Self {
            scope,
            store,
            root,
            thread,
            engine,
        };
        host.check(&host.thread, &host.root.work_id)?;
        Ok(host)
    }
    fn storage(engine: &QueryEngine) -> Result<(HostWorkScope, Store)> {
        let settings = engine
            .settings_persistence_path()
            .context("missing_profile")?;
        let profile = settings.parent().context("missing_profile")?;
        let principal = std::env::var_os("KCODER_ACCOUNT_PRINCIPAL_ID")
            .map(|v| {
                v.into_string()
                    .map_err(|_| anyhow::anyhow!("invalid_identity"))
            })
            .transpose()?;
        let scope = HostWorkScope::capture(profile, &engine.state.cwd(), principal.as_deref())?;

        let store = Store::open_existing(profile)?.context("missing_work")?;
        let store = if kcoder_host_transport::process::team_studio_parent_matches() {
            store.with_studio_projects()
        } else {
            store
        };
        Ok((scope, store))
    }
    fn check(&self, thread: &str, work: &str) -> Result<String> {
        self.scope.verify()?;
        let record = self
            .store
            .read_work(&self.root.scope, work)?
            .context("missing_work")?;
        self.verify_record(thread, record)
    }
    fn verify_record(
        &self,
        thread: &str,
        record: kcoder_types::continuous_work::WorkRecord,
    ) -> Result<String> {
        ensure!(
            record.origin.kind == WorkOriginKind::Foreground
                && record.origin.initial_attempt.thread_id == thread,
            "unsupported_binding"
        );
        thread_history_path(&self.engine, thread)?;
        ensure!(
            turn_attempts::records(&self.engine, thread)?
                .iter()
                .any(|a| a.identity == record.origin.initial_attempt),
            "unknown_attempt"
        );
        Ok(record
            .presentation
            .and_then(|p| p.objective_summary.or(p.title))
            .unwrap_or_default())
    }
    fn validate(&self, nodes: &[wire::TeamNode]) -> Result<Vec<String>> {
        let sorted = validate_graph(nodes).map_err(anyhow::Error::msg)?;
        self.verify_sources(nodes)?;
        Ok(sorted)
    }
    fn verify_sources(&self, nodes: &[wire::TeamNode]) -> Result<()> {
        let records = self.store.team_sources(&self.root.scope, nodes)?;
        for (n, record) in nodes.iter().zip(records) {
            ensure!(
                n.work_id != self.root.work_id
                    && n.source_thread_id != self.thread
                    && n.scope_ref.as_ref().is_none_or(
                        |scope| scope == "prepare" || scope == &self.root.scope.workspace_id
                    ),
                "scope_mismatch"
            );
            if let Some(record) = record {
                self.verify_record(&n.source_thread_id, record)?;
            } else {
                ensure!(
                    n.title
                        .as_deref()
                        .is_some_and(kcoder_types::team_work::valid_title),
                    "preparation_input_required"
                );
            }
        }
        Ok(())
    }
    fn read(&self, id: &str) -> Result<(wire::TeamGraph, wire::TeamOperation)> {
        self.read_projected(id, false)
    }
    fn read_projected(
        &self,
        id: &str,
        recovery: bool,
    ) -> Result<(wire::TeamGraph, wire::TeamOperation)> {
        let (graph, op) = self
            .store
            .team_read_projected(&self.root, &self.thread, id, recovery)?;
        self.validate(&graph.nodes)?;
        Ok((graph, op))
    }
}

type Residents = BTreeMap<String, continuous_work_mutation::ResidentTarget>;

struct Prepared {
    policy: kcoder_state::continuous_work::TeamHostPolicy,
    host: Host,
    response: Value,
    command: Option<(String, TeamCommand)>,
    nodes: Vec<wire::TeamNode>,
    launch: bool,
}
fn prepare(engine: QueryEngine, m: &str, p: Value, recovery: bool) -> Result<Prepared> {
    let host = Host::open(engine, &p)?;
    let mut nodes = Vec::new();
    let mut command = None;
    let mut launch = false;
    let response = match m {
        "team/artifact/read" => artifact::read(&host, p)?,
        "team/knowledge/read" => {
            let q: wire::TeamRead = serde_json::from_value(p)?;
            let (graph, operation) = host.read(&q.graph_id)?;
            let outputs = host
                .store
                .team_knowledge(&host.root, &graph)?
                .into_iter()
                .map(|(node_id, attempt_id, text)| wire::TeamOutput {
                    node_id,
                    attempt_id,
                    text,
                })
                .collect::<Vec<_>>();
            host.validate(&graph.nodes)?;
            json!({"graph":graph,"operation":operation,"outputs":outputs})
        }
        "team/list" => {
            let _: wire::TeamRoot = serde_json::from_value(p)?;
            let graphs = host
                .store
                .team_list_projected(&host.root, &host.thread, recovery)?;
            let sources = graphs
                .iter()
                .flat_map(|g| g.nodes.iter().cloned())
                .collect::<Vec<_>>();
            host.verify_sources(&sources)?;
            json!({"graphs":graphs})
        }
        "team/operation/read" => {
            let q: wire::TeamReadOperation = serde_json::from_value(p)?;
            let op =
                host.store
                    .team_operation(&host.root, &host.thread, &q.method, &q.request_id)?;
            // A root-scoped control or revocation receipt contains no child
            // data. Losing source access must not force a second mutation.
            if let Some(o) = &op
                && !matches!(q.method.as_str(), "team/control" | "team/knowledge/set")
            {
                host.read(&o.graph_id)?;
            }
            json!({"operation":op})
        }
        "team/read" | "team/attempts" | "team/result/read" => {
            let q: wire::TeamRead = serde_json::from_value(p)?;
            let (g, op) = host.read_projected(&q.graph_id, recovery && m != "team/result/read")?;
            let mut value = json!({"graph":g,"operation":op});
            if m == "team/result/read" {
                let outputs = host
                    .store
                    .team_outputs(&host.root, &g)?
                    .into_iter()
                    .map(|(node_id, attempt_id, text)| wire::TeamOutput {
                        node_id,
                        attempt_id,
                        text,
                    })
                    .collect::<Vec<_>>();
                value["outputs"] = serde_json::to_value(outputs)?;
            }
            value
        }
        "team/plan/validate" => {
            let q: wire::TeamValidate = serde_json::from_value(p)?;
            json!({"valid":true,"order":host.validate(&q.nodes)?})
        }
        "team/plan/save" => {
            let q: wire::TeamSave = serde_json::from_value(p)?;
            host.validate(&q.nodes)?;
            command = Some((
                q.request_id,
                TeamCommand::Save {
                    title: q.title,
                    nodes: q.nodes,
                    graph_id: q.graph_id,
                    revision: q.graph_revision,
                },
            ));
            Value::Null
        }
        _ => {
            let id = p["graphId"].as_str().context("graph_required")?;
            // Stop and revocation only reduce authority. Verify the original
            // root and graph revision, without opening revoked child histories.
            let protective = matches!(
                (m, p["action"].as_str()),
                ("team/control", Some("stop")) | ("team/knowledge/set", Some("revoke"))
            );
            if !protective {
                nodes = host.read(id)?.0.nodes;
            }
            command = Some(match m {
                "team/start" => {
                    let q: wire::TeamStart = serde_json::from_value(p)?;
                    launch = true;
                    (
                        q.request_id,
                        TeamCommand::Start {
                            graph_id: q.graph_id,
                            revision: q.graph_revision,
                        },
                    )
                }
                "team/control" => {
                    let q: wire::TeamControl = serde_json::from_value(p)?;
                    launch = q.action == "resume";
                    (
                        q.request_id,
                        TeamCommand::Control {
                            graph_id: q.graph_id,
                            revision: q.graph_revision,
                            action: q.action,
                        },
                    )
                }
                "team/retry" => {
                    let q: wire::TeamRetry = serde_json::from_value(p)?;
                    launch = true;
                    (
                        q.request_id,
                        TeamCommand::Retry {
                            graph_id: q.graph_id,
                            revision: q.graph_revision,
                            node_id: q.node_id,
                            attempt_id: q.attempt_id,
                        },
                    )
                }
                "team/library/save" => {
                    let q: wire::TeamLibrarySave = serde_json::from_value(p)?;
                    (
                        q.request_id,
                        TeamCommand::Share {
                            graph_id: q.graph_id,
                            revision: q.graph_revision,
                            node_id: q.node_id,
                            attempt_id: q.attempt_id,
                            result_id: q.result_id,
                            spec: q.spec,
                        },
                    )
                }
                "team/knowledge/set" => {
                    let q: wire::TeamKnowledge = serde_json::from_value(p)?;
                    (
                        q.request_id,
                        TeamCommand::Knowledge {
                            graph_id: q.graph_id,
                            revision: q.graph_revision,
                            result_id: q.result_id,
                            node_id: q.node_id,
                            action: q.action,
                        },
                    )
                }
                "team/review/record" => {
                    let q: wire::TeamReview = serde_json::from_value(p)?;
                    (
                        q.request_id,
                        TeamCommand::Review {
                            graph_id: q.graph_id,
                            revision: q.graph_revision,
                            result_id: q.result_id,
                            action: q.action,
                        },
                    )
                }
                _ => bail!("unknown_method"),
            });
            Value::Null
        }
    };
    host.scope.verify()?;
    Ok(Prepared {
        policy: Default::default(),
        host,
        response,
        command,
        nodes,
        launch,
    })
}

fn verify_owner(owner: &continuous_work_mutation::ResidentTarget, thread: &str) -> Result<()> {
    owner.verify(thread)?;
    ensure!(
        !owner.running.load(std::sync::atomic::Ordering::Acquire) && (owner.interactions_clear)(),
        "thread_busy"
    );
    Ok(())
}

/// Hints carry no text or terminal state. The authenticated reader checks
/// the full snapshot, including after queue pressure or reconnection.
fn changed(out: Option<&mpsc::Sender<Value>>, graph: &wire::TeamGraph) {
    let Some(out) = out else { return };
    let params = wire::TeamChanged {
        thread_id: graph.thread_id.clone(),
        work_id: graph.work_id.clone(),
        graph_id: graph.graph_id.clone(),
        graph_revision: graph.graph_revision,
    };
    let _ = out.try_send(json!({"jsonrpc":"2.0","method":wire::CHANGED,"params":params}));
}

/// Optional observation data must not break strict readers of older graphs.
fn project_execution(mut response: Value, negotiated: &Negotiation) -> Value {
    if !negotiated.execution || !negotiated.report_policy {
        let strip = |g: &mut Value| {
            if !negotiated.report_policy
                && let Some(graph) = g.as_object_mut()
            {
                graph.remove("strict");
            }
            if !negotiated.execution
                && let Some(items) = g.get_mut("attempts").and_then(Value::as_array_mut)
            {
                for row in items {
                    if let Some(attempt) = row.as_object_mut() {
                        attempt.remove("execution");
                        attempt.remove("uncertainty");
                    }
                }
            }
        };
        if let Some(graph) = response.get_mut("graph") {
            strip(graph);
        }
        if let Some(graphs) = response.get_mut("graphs").and_then(Value::as_array_mut) {
            graphs.iter_mut().for_each(strip);
        }
    }
    response
}

fn policy_allowed(negotiated: bool, has_expert: bool, has_priority: bool) -> bool {
    (!has_priority && !has_expert)
        || (negotiated
            && (!has_expert
                || std::env::var_os("KCODER_TEAM_EXECUTOR").is_none_or(|v| v == "native")))
}

pub(super) async fn dispatch(
    request: (&str, Value, Value),
    engine: &QueryEngine,
    threads: &ThreadManager,
    out: &mpsc::Sender<Value>,
    state: &mut ConnectionState,
    resources: (&TerminalRegistry, &std::sync::atomic::AtomicU64),
) -> Result<()> {
    let (method, id, params) = request;
    #[cfg(not(target_os = "linux"))]
    let _ = resources;
    let completing = method == "team/review/record"
        && params.get("action").and_then(Value::as_str) == Some(wire::APPROVE_AND_COMPLETE);
    if !state.team.allowed(method)
        || (completing && !state.team.complete)
        || state.native_source_dispatch
        || state.native_source_accepted.is_some()
    {
        return send(
            out,
            error_response(id, -32601, "team capability unavailable"),
        )
        .await;
    }
    if matches!(
        wire::capability(method),
        Some(wire::PROJECT_LIFECYCLE | wire::PROJECT_OVERVIEW | wire::RUN_V2 | wire::LAYOUT)
    ) {
        let response = match workspace::request(engine, threads, state, out, method, params).await {
            Ok(value) => success_response(id, value),
            Err(error) => match error.to_string().as_str() {
                code @ ("stale_revision"
                | "team_archived"
                | "team_control_invalid"
                | "team_layout_invalid"
                | "team_layout_conflict"
                | "team_checkout_changed"
                | "team_merge_changed"
                | "team_dirty_workspace"
                | "team_worktree_path_too_long"
                | "team_import_unconfirmed"
                | "team_check_invalid"
                | "team_project_active"
                | "request_conflict"
                | "team_independent_review_required"
                | "team_source_closed"
                | "thread_busy"
                | "team_workspace_bound"
                | "team_capacity") => error_response(id, -32602, code),
                _ => error_response(id, -32000, "team_workspace_unavailable"),
            },
        };
        return send(out, response).await;
    }
    if method == "team/work/create" {
        let response = match create::create_work(engine, threads, state, params).await {
            Ok(root) => success_response(id, serde_json::to_value(root)?),
            Err(error) => match error.to_string().as_str() {
                "team_work_occupied" | "team_work_invalid" => {
                    error_response(id, -32602, "team_work_invalid")
                }
                code => {
                    let stage = match code {
                        "project_owner"
                        | "project_creation_receipt"
                        | "project_capture"
                        | "project_scope"
                        | "project_store"
                        | "project_records"
                        | "project_read"
                        | "project_list"
                        | "project_history"
                        | "project_begin"
                        | "project_persist"
                        | "project_applied"
                        | "project_finish"
                        | "team_source_closed"
                        | "thread_busy"
                        | "team_initial_input_unavailable"
                        | "team_initial_input_unconfirmed"
                        | "team_publication_unconfirmed" => code,
                        _ => "unknown",
                    };
                    let os = error
                        .downcast_ref::<std::io::Error>()
                        .and_then(|e| e.raw_os_error());
                    tracing::warn!(stage, ?os, "Team work registration unconfirmed");
                    let mut response = error_response(id, -32000, "team_work_unconfirmed");
                    response["error"]["data"] = json!({"stage": stage, "os": os});
                    response
                }
            },
        };
        return send(out, response).await;
    }
    if matches!(method, "team/notebook/read" | "team/notebook/update") {
        let response = match notebook::request(
            engine,
            threads,
            state,
            method == "team/notebook/update",
            params,
        )
        .await
        {
            Ok(value) => success_response(id, value),
            Err(error) => match error.to_string().as_str() {
                code @ ("team_notebook_invalid"
                | "team_notebook_conflict"
                | "team_notebook_full"
                | "team_notebook_stale"
                | "team_note_missing"
                | "stale_revision") => error_response(id, -32602, code),
                _ => error_response(id, -32000, "team_notebook_unavailable"),
            },
        };
        return send(out, response).await;
    }
    if method == "team/library/read" {
        let value = match library::read(engine, threads, state, params).await {
            Ok(value) => success_response(id, project_execution(value, &state.team)),
            Err(_) => error_response(id, -32602, "team_library_unavailable"),
        };
        return send(out, value).await;
    }
    if method == "team/capacity/read" {
        let value = match executor::capacity(params, engine, threads, state) {
            Ok(reply) => success_response(id, project_execution(reply, &state.team)),
            Err(_) => error_response(id, -32602, "team_capacity_unavailable"),
        };
        return send(out, value).await;
    }
    if method == "team/executor/read" {
        let result = match executor::read(params, engine, threads, state) {
            Ok(value) => success_response(id, project_execution(value, &state.team)),
            Err(_) => error_response(id, -32602, "team_executor_changed"),
        };
        return send(out, result).await;
    }
    let dispatching = matches!(method, "team/start" | "team/retry")
        || (method == "team/control"
            && params.get("action").and_then(Value::as_str) == Some("resume"));
    // A shared Gateway may negotiate more capabilities than a legacy
    // client. Only a launch with explicit consent changes failure handling.
    let report_recovery = params.get("reportRecovery") == Some(&Value::Bool(true));
    let report_basis = params
        .get("reportBasis")
        .and_then(Value::as_str)
        .map(str::to_owned);
    if report_basis.is_some()
        && !(state.team.report_policy && method == "team/control" && params["action"] == "pause")
    {
        return send(
            out,
            error_response(id, -32601, "team report pause unavailable"),
        )
        .await;
    }
    let report_strict = params.get("strict").and_then(Value::as_bool);
    if report_strict.is_some()
        && (!dispatching
            || !state.team.report_policy
            || (report_strict == Some(true) && !report_recovery))
    {
        return send(
            out,
            error_response(id, -32601, "team report policy unavailable"),
        )
        .await;
    }
    if params.get("reportRecovery").is_some_and(|v| !v.is_null())
        && (!dispatching || !state.team.report_recovery)
    {
        return send(out, error_response(id, -32601, "team recovery unavailable")).await;
    }
    let executor_token = params
        .get("executorToken")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let approval = if dispatching && state.team.executor {
        if executor_token
            .as_deref()
            .is_none_or(|t| t.len() != 64 || !t.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return send(out, error_response(id, -32602, "team_executor_changed")).await;
        }
        Some((
            params["graphId"].as_str().unwrap_or_default().to_owned(),
            params["graphRevision"].as_u64().unwrap_or(0),
        ))
    } else {
        if executor_token.is_some() {
            return send(out, error_response(id, -32602, "team_executor_changed")).await;
        }
        None
    };
    #[cfg(target_os = "linux")]
    if matches!(
        wire::capability(method),
        Some(wire::INTEGRATION | wire::RETENTION)
    ) {
        return Box::pin(integration::dispatch(
            (method, id, params),
            engine,
            threads,
            state,
            out,
        ))
        .await;
    }
    #[cfg(target_os = "linux")]
    if wire::capability(method) == Some(wire::SITE) {
        return Box::pin(site::dispatch(
            (method, id, params),
            engine,
            threads,
            state,
            out,
            resources,
        ))
        .await;
    }
    if params
        .get("nodes")
        .and_then(Value::as_array)
        .is_some_and(|items| {
            items.iter().any(|n| {
                !policy_allowed(
                    state.team.policy,
                    !n["expert"].is_null(),
                    !n["priority"].is_null(),
                )
            })
        })
    {
        return send(out, error_response(id, -32601, "team policy unavailable")).await;
    }
    if method == "team/plan/suggest" {
        return suggest::dispatch(id, params, engine, threads, out, state).await;
    }
    let engine = engine.clone();
    let m = method.to_owned();
    #[cfg(target_os = "linux")]
    let feedback_owner = (wire::capability(&m) == Some(wire::FEEDBACK)).then(|| {
        continuous_work_admission::resident_target(
            threads,
            params["threadId"].as_str()?,
            &state.source_management_owner,
            &state.input_ended,
        )
    });
    let recovery = state.team.report_recovery;
    let prepared = tokio::task::spawn_blocking(move || {
        #[cfg(target_os = "linux")]
        if let Some(owner) = feedback_owner {
            let owner = owner.context("feedback_owner_missing")?;
            let host = Host::open(engine, &params)?;
            return tokio::runtime::Handle::current()
                .block_on(feedback::prepare(host, &m, params, owner));
        }
        prepare(engine, &m, params, recovery)
    })
    .await;
    let Ok(Ok(prepared)) = prepared else {
        return send(
            out,
            error_response(
                id,
                -32602,
                if wire::capability(method) == Some(wire::FEEDBACK) {
                    "team_feedback_unavailable"
                } else {
                    "invalid team request or unavailable original binding"
                },
            ),
        )
        .await;
    };
    let Prepared {
        mut policy,
        host,
        response,
        command,
        nodes,
        launch,
    } = prepared;
    let Some((request, cmd)) = command else {
        return send(
            out,
            success_response(id, project_execution(response, &state.team)),
        )
        .await;
    };
    let minimal_receipt = matches!(&cmd,TeamCommand::Control{action,..} if action=="stop")
        || matches!(&cmd,TeamCommand::Knowledge{action,..} if action=="revoke");
    let resident = |t| {
        continuous_work_admission::resident_target(
            threads,
            t,
            &state.source_management_owner,
            &state.input_ended,
        )
    };
    let Some(root) = resident(&host.thread) else {
        return send(
            out,
            error_response(id, -32602, "original session must be resident"),
        )
        .await;
    };
    if !state.team.prepare
        && (nodes
            .iter()
            .any(|n| n.scope_ref.as_deref() == Some("prepare"))
            || matches!(&cmd,TeamCommand::Save{nodes,..} if nodes.iter().any(|n|n.scope_ref.as_deref()==Some("prepare"))))
    {
        return send(
            out,
            error_response(id, -32601, "team preparation unavailable"),
        )
        .await;
    }
    let planned = match &cmd {
        TeamCommand::Save { nodes, .. } => nodes.clone(),
        _ => nodes,
    };
    if launch
        && planned
            .iter()
            .any(|n| !policy_allowed(state.team.policy, n.expert.is_some(), n.priority.is_some()))
    {
        return send(out, error_response(id, -32601, "team policy unavailable")).await;
    }
    let mut owners = Residents::new();
    if launch || matches!(&cmd, TeamCommand::Save { .. }) {
        for n in &planned {
            if n.is_reserved_member() {
                if !state.team.deferred_members || !host.root.work_id.starts_with("team-project-") {
                    return send(
                        out,
                        error_response(id, -32602, "team_member_requires_binding"),
                    )
                    .await;
                }
                // Report generation borrows the authorized project reader.
                // It never allocates a member conversation or grants tools.
                if let Some(owner) = resident(&host.thread) {
                    owners.insert(n.source_thread_id.clone(), owner);
                } else {
                    return send(out, error_response(id, -32602, "team_source_closed")).await;
                }
                continue;
            }
            if !launch && n.scope_ref.as_deref() != Some("prepare") && n.expert.is_none() {
                continue;
            }
            let Some(owner) = resident(&n.source_thread_id) else {
                return send(
                    out,
                    error_response(id, -32602, "source session must be resident"),
                )
                .await;
            };
            owners.insert(n.source_thread_id.clone(), owner);
        }
    }
    let options = ReportOptions {
        share_notes: state.team.notebook && host.root.work_id.starts_with("team-project-"),
        recovery: report_recovery,
    };
    let driver = match &cmd {
        TeamCommand::Control {
            graph_id, action, ..
        } if action == "resume" => state
            .team
            .report_drivers
            .get(graph_id)
            .and_then(std::sync::Weak::upgrade),
        _ => None,
    };
    let method = method.to_owned();
    let applied = tokio::task::spawn_blocking(move || -> Result<_> {
        root.verify(&host.thread)?;
        host.scope.verify()?;
        let replay = host
            .store
            .team_operation(&host.root, &host.thread, &method, &request)?
            .is_some();
        let mut lease = if launch && !replay {
            let graph_id = match &cmd {
                TeamCommand::Start { graph_id, .. }
                | TeamCommand::Control { graph_id, .. }
                | TeamCommand::Retry { graph_id, .. } => graph_id,
                _ => bail!("invalid_transition"),
            };
            let lease = host.store.team_lock(graph_id)?;
            ensure!(lease.is_some() || driver.is_some(), "team_work_busy");
            lease
        } else {
            None
        };
        if !replay {
            for (thread, owner) in &owners {
                let slot = planned
                    .iter()
                    .any(|node| node.source_thread_id == *thread && node.is_reserved_member());
                verify_owner(owner, if slot { &host.thread } else { thread })?;
                if let Some(reference) = planned
                    .iter()
                    .find(|n| n.source_thread_id == *thread)
                    .and_then(|n| n.expert.as_ref())
                {
                    integrations::agent_tasks::team_text_role(&owner.engine, reference)
                        .context("team_expert_unavailable")?;
                }
                if !slot
                    && let Some(node) = planned.iter().find(|n| {
                        n.source_thread_id == *thread && n.scope_ref.as_deref() == Some("prepare")
                    })
                    && host
                        .store
                        .read_work(&host.root.scope, &node.work_id)?
                        .is_none()
                {
                    let _gate = owner.activity_gate.try_lock().context("thread_busy")?;
                    activation::fresh(&host, owner, node)?;
                }
            }
        }
        // Keep an explicit completion fenced by the actual resident's gate.
        // A receipt lookup must remain possible even if a later turn is busy.
        let completion_gate = if completing && !replay {
            let gate = root
                .activity_gate
                .clone()
                .try_lock_owned()
                .context("thread_busy")?;
            verify_owner(&root, &host.thread)?;
            let idle = root
                .engine
                .try_reserve_managed_work_idle()
                .context("thread_busy")?;
            Some((gate, idle))
        } else {
            None
        };
        // No client field, expert or selected model provides a second principal.
        // Unknown policy values fail closed, including non-Unicode environment data.
        let independent =
            std::env::var_os("KCODER_TEAM_REVIEW_POLICY").is_some_and(|v| v != "operator");
        policy.independent_review = independent;
        policy.report_recovery = report_recovery;
        policy.report_strict = report_strict;
        policy.report_basis = report_basis;
        policy.executor_token = executor_token;
        if launch && !replay {
            policy.limits = team_executor::limits()?;
            for node in &planned {
                let owner = owners
                    .get(&node.source_thread_id)
                    .context("source_not_resident")?;
                let executor =
                    Executor::for_node(&owner.engine, node).context("team_executor_changed")?;
                policy
                    .node_executors
                    .insert(node.node_id.clone(), executor.binding().to_owned());
            }
        }
        if launch
            && !replay
            && let Some((id, revision)) = &approval
        {
            let expected = executor::token(&host.root, id, *revision, &policy.node_executors)?;
            ensure!(
                policy.executor_token.as_ref() == Some(&expected),
                "team_executor_changed"
            );
        }
        // Only this connection's original driver may keep its own report
        // readers. Serialize the resume commit with its last idle observation.
        let mut joining = None;
        if launch && !replay && lease.is_none() {
            let live = driver.as_ref().context("team_work_busy")?;
            let guard = live
                .lease
                .lock()
                .map_err(|_| anyhow::anyhow!("team_work_busy"))?;
            if guard.is_some() {
                ensure!(
                    live.root == host.root && live.thread == host.thread && live.options == options,
                    "team_work_busy"
                );
                policy.resume_live_reports = true;
                joining = Some(guard);
            } else {
                lease = Some(
                    host.store
                        .team_lock(&live.graph_id)?
                        .context("team_work_busy")?,
                );
            }
        }
        let (graph, op, committed) =
            host.store
                .team_apply_with_policy(&host.root, &host.thread, &request, cmd, policy)?;
        if joining.is_some() && committed {
            driver.as_ref().context("team_work_busy")?.wake.notify_one();
        }
        drop(joining);
        drop(completion_gate);
        host.scope.verify()?;
        Ok((host, graph, op, owners, root, !committed, lease))
    })
    .await;
    match applied {
        Ok(Ok((host, graph, operation, owners, root, replay, lease))) => {
            let result = if minimal_receipt {
                json!({"operation":operation})
            } else {
                json!({"graph":graph,"operation":operation})
            };
            let events = (state.team.events && !replay && !minimal_receipt).then(|| out.clone());
            let delivered = send(
                out,
                success_response(id, project_execution(result, &state.team)),
            )
            .await;
            changed(events.as_ref(), &graph);
            if let Some(lease) = lease
                && !replay
                && graph.state == G::Running
            {
                let driver = Arc::new(ReportDriver {
                    graph_id: graph.graph_id.clone(),
                    thread: host.thread.clone(),
                    root: host.root.clone(),
                    options,
                    lease: std::sync::Mutex::new(Some(lease)),
                    wake: tokio::sync::Notify::new(),
                });
                state
                    .team
                    .report_drivers
                    .retain(|_, slot| slot.strong_count() > 0);
                state
                    .team
                    .report_drivers
                    .insert(graph.graph_id.clone(), Arc::downgrade(&driver));
                state.team_jobs.spawn(async move {
                    if run(host, graph, owners, root, events, driver)
                        .await
                        .is_err()
                    {
                        tracing::warn!(
                            code = "TEAM_RUN_UNSETTLED",
                            "team execution requires reconciliation"
                        );
                    }
                });
            }
            delivered
        }
        Ok(Err(error))
            if matches!(
                error.to_string().as_str(),
                "stale_revision"
                    | "team_project_active"
                    | "team_workspace_bound"
                    | "team_layout_invalid"
                    | "team_layout_conflict"
                    | "team_checkout_changed"
                    | "team_archived"
                    | "team_control_invalid"
                    | "feedback_reviewer_required"
                    | "feedback_signature_invalid"
                    | "feedback_stale"
                    | "feedback_forbidden"
                    | "feedback_wrong_workflow"
                    | "stale_draft"
                    | "team_expert_unavailable"
                    | "team_integration_blocked"
                    | "team_site_held"
                    | "team_completion_blocked"
                    | "team_independent_review_required"
                    | "team_executor_changed"
                    | "team_capacity_invalid"
                    | "team_capacity_changed"
                    | "team_budget_exhausted"
                    | "team_unsettled_source"
                    | "request_conflict"
                    | "invalid_transition"
                    | "stale_assignment"
                    | "stale_review"
                    | "team_work_busy"
                    | "graph_frozen"
                    | "thread_busy"
            ) =>
        {
            send(out, error_response(id, -32602, &error.to_string())).await
        }
        _ => {
            send(
                out,
                error_response(id, -32034, "check original team operation"),
            )
            .await
        }
    }
}

struct ReportDriver {
    graph_id: String,
    root: WorkIdentity,
    thread: String,
    options: ReportOptions,
    lease: std::sync::Mutex<Option<kcoder_config::PrivateFileLock>>,
    wake: tokio::sync::Notify,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct ReportOptions {
    share_notes: bool,
    recovery: bool,
}

async fn execute_one(
    host: Arc<Host>,
    graph: Arc<wire::TeamGraph>,
    attempt: wire::TeamAttempt,
    guard: admission::Admission,
    owner: continuous_work_mutation::ResidentTarget,
    options: ReportOptions,
) -> Result<(String, continuous_work_mutation::ResidentTarget)> {
    let id = &graph.graph_id;
    let n = graph
        .nodes
        .iter()
        .find(|n| n.node_id == attempt.node_id)
        .context("team_node_missing")?;
    let mut dispatched = false;
    let authorized_thread = if n.is_reserved_member() {
        &host.thread
    } else {
        &n.source_thread_id
    };
    let future = async {
        let owner = &owner;
        verify_owner(owner, authorized_thread)?;
        let store = &host.store;
        let objective = if n.scope_ref.as_deref() == Some("prepare") {
            n.title.clone().context("missing_objective")?
        } else {
            host.check(&n.source_thread_id, &n.work_id)?
        };
        let deps = store.team_dependencies(&host.root, id, &n.node_id)?;
        let mut payload = json!({"project":graph.title,"node":n.node_id,"task":n.title,"objective":objective,"priorReports":deps});
        if let Some(reference) = &n.expert {
            payload["role"] = integrations::agent_tasks::team_text_role(&owner.engine, reference)?;
        }
        if options.share_notes && !guard.executor.external() {
            notebook::report_context(&host, id, &mut payload)?;
        }
        let assignment = serde_json::to_string(&payload)?;
        if assignment.len() > kcoder_types::team_work::MAX_REPORT_ASSIGNMENT_BYTES {
            return Err(InvalidTeamReport {
                reason: TeamReportFailure::AssignmentTooLarge,
                usage: None,
            }
            .into());
        }
        if n.scope_ref.as_deref() == Some("prepare") && !n.is_reserved_member() {
            activation::fresh(&host, owner, n)?;
        }
        let executor = &guard.executor;
        let cancel = owner.connection_ended.child_token();
        let _cancel_on_exit = cancel.clone().drop_guard();
        let external = executor.external();
        let check = |started: bool| -> Result<()> {
            verify_owner(owner, authorized_thread)?;
            host.scope.verify()?;
            let g = store.team_read(&host.root, &host.thread, id)?.0;
            ensure!(
                (g.state == G::Running || (started && g.state == G::Paused))
                    && g.attempts.iter().any(|a| a.attempt_id == attempt.attempt_id
                        && a.node_id == n.node_id
                        && matches!(
                            a.state,
                            kcoder_types::team_work::TeamAttemptState::Reserved
                                | kcoder_types::team_work::TeamAttemptState::Running
                                | kcoder_types::team_work::TeamAttemptState::Starting
                        )),
                "team_execution_revoked"
            );
            store.team_dependencies(&host.root, id, &n.node_id)?;
            Ok(())
        };
        let action = async {
            let mut authorize = || -> Result<()> {
                check(false)?;
                ensure!(
                    Executor::for_node(&owner.engine, n)?.binding() == executor.binding(),
                    "team_executor_changed"
                );
                store.team_launch_bound(&host.root, id, &attempt.attempt_id, executor.binding())?;
                dispatched = true;
                Ok(())
            };
            if n.scope_ref.as_deref() == Some("prepare") && !n.is_reserved_member() {
                ensure!(!external, "team_executor_changed");
                authorize()?;
                activation::run(
                    &host,
                    id,
                    &attempt.attempt_id,
                    n,
                    (owner, executor),
                    &assignment,
                    cancel.clone(),
                )
                .await
            } else {
                executor
                    .start(&owner.engine, &assignment, cancel.clone(), authorize)
                    .await
            }
        };
        tokio::pin!(action);
        let deadline = tokio::time::sleep(Duration::from_secs(
            kcoder_state::continuous_work::TEAM_ATTEMPT_SECONDS,
        ));
        tokio::pin!(deadline);
        let result = loop {
            tokio::select! {
                biased;
                response=&mut action=>break response?,
                _=owner.connection_ended.cancelled()=>{executor.request_control(&cancel);break action.await?;},
                _=&mut deadline=>{
                    executor.request_control(&cancel);
                    // A child must report actual termination. Never drop the
                    // supervisor while it may still be recovering descendants.
                    if external {break action.await?;}
                    bail!("team_timeout")
                }
                _=tokio::time::sleep(Duration::from_secs(1))=>{
                    if check(true).is_err(){
                        executor.request_control(&cancel);
                        break action.await?;
                    }
                }
            }
        };
        verify_owner(owner, authorized_thread)?;
        host.scope.verify()?;
        Ok::<Report, anyhow::Error>(result)
    };
    let outcome = future.await;
    // Only a typed terminal observation from the private, tool-free reader
    // can make a dispatched report retryable. An error string is insufficient.
    if options.recovery
        && host.root.work_id.starts_with("team-project-")
        && (n.is_reserved_member() || n.scope_ref.as_deref() != Some("prepare"))
        && !guard.executor.external()
        && let Err(error) = &outcome
        && let Some(invalid) = error.downcast_ref::<InvalidTeamReport>()
        && dispatched == (invalid.reason != TeamReportFailure::AssignmentTooLarge)
        && verify_owner(&owner, authorized_thread).is_ok()
        && host.scope.verify().is_ok()
    {
        let meter = if dispatched {
            guard
                .executor
                .meter_usage(&attempt.attempt_id, invalid.usage.clone())
        } else {
            None
        };
        if host
            .store
            .team_invalid_report(&host.root, id, &attempt.attempt_id, invalid.reason, meter)
            .is_ok()
        {
            return Ok((n.source_thread_id.clone(), owner));
        }
        // An unconfirmed settlement cannot authorize another send.
        host.store.team_interrupted(
            &host.root,
            id,
            &attempt.attempt_id,
            kcoder_types::team_work::TeamUncertainty::InvalidOutput,
        )?;
        bail!("team_needs_reconciliation");
    }
    let meter = outcome
        .as_ref()
        .ok()
        .and_then(|r| guard.executor.meter(&attempt.attempt_id, r));
    drop(guard);
    let report = match team_executor::reconcile(outcome, dispatched) {
        Reconciliation::Verified(report) => Some(report),
        Reconciliation::NotSent => None,
        Reconciliation::CleanupUnknown => {
            host.store
                .team_unconfirmed(&host.root, id, &attempt.attempt_id)?;
            bail!("team_needs_reconciliation");
        }
        Reconciliation::Unknown(reason) => {
            host.store
                .team_interrupted(&host.root, id, &attempt.attempt_id, reason)?;
            bail!("team_needs_reconciliation");
        }
    };
    let (text, execution) = report
        .map(|r| (Some(r.text), r.execution))
        .unwrap_or_default();
    host.store.team_finish_metered(
        &host.root,
        id,
        &attempt.attempt_id,
        text.as_deref(),
        execution,
        meter,
    )?;
    Ok((n.source_thread_id.clone(), owner))
}

async fn run(
    host: Host,
    graph: wire::TeamGraph,
    mut owners: Residents,
    root: continuous_work_mutation::ResidentTarget,
    events: Option<mpsc::Sender<Value>>,
    driver: Arc<ReportDriver>,
) -> Result<()> {
    let options = driver.options;
    let host = Arc::new(host);
    let graph = Arc::new(graph);
    let mut notified = graph.graph_revision;
    let mut observe = || -> Result<wire::TeamGraph> {
        host.scope.verify()?;
        root.verify(&host.thread)?;
        let active = host
            .store
            .team_read(&host.root, &host.thread, &graph.graph_id)?
            .0;
        if active.graph_revision > notified {
            changed(events.as_ref(), &active);
            notified = active.graph_revision;
        }
        Ok(active)
    };

    let mut tasks = futures::stream::FuturesUnordered::new();
    let mut project_reader = std::sync::Weak::new();
    let mut gate_rechecks = 0;
    let mut outcome = async {
        loop {
            let active = if tasks.is_empty() {
                // With no readers left, either observe the accepted resume
                // or release the graph lease before another owner resumes.
                let mut lease = driver
                    .lease
                    .lock()
                    .map_err(|_| anyhow::anyhow!("team_work_busy"))?;
                let active = observe()?;
                if active.state != G::Running {
                    *lease = None;
                    return Ok(());
                }
                active
            } else {
                observe()?
            };
            if !matches!(active.state, G::Running | G::Paused) {
                return Ok(());
            }
            let mut delay = Duration::from_millis(750);
            let (reserved, waiting) = if active.state == G::Paused {
                (Vec::new(), false)
            } else {
                match admission::reserve(&host, &active, &owners, &root, &mut project_reader) {
                    Ok(batch) => {
                        gate_rechecks = 0;
                        batch
                    }
                    Err(error) => {
                        if matches!(
                            error.to_string().as_str(),
                            "stale_revision" | "invalid_transition"
                        ) && observe()?.graph_revision != active.graph_revision
                        {
                            continue;
                        }
                        let Some(recheck) = admission::recheck_delay(&error, gate_rechecks) else {
                            return Err(error);
                        };
                        gate_rechecks += 1;
                        delay = recheck;
                        (Vec::new(), true)
                    }
                }
            };
            for (attempt, guard) in reserved {
                let n = graph
                    .nodes
                    .iter()
                    .find(|n| n.node_id == attempt.node_id)
                    .context("team_node_missing")?;
                let owner = owners
                    .remove(&n.source_thread_id)
                    .context("source_not_resident")?;
                tasks.push(execute_one(
                    host.clone(),
                    graph.clone(),
                    attempt,
                    guard,
                    owner,
                    options,
                ));
            }
            // Always poll in-flight work. A terminal receipt frees a slot now,
            // even if another project reader is still awaiting its first byte.
            ensure!(waiting || !tasks.is_empty(), "team_execution_blocked");
            tokio::select! {
                Some(result) = tasks.next(), if !tasks.is_empty() => {
                    let (thread, owner) = result?;
                    owners.insert(thread, owner);
                }
                _ = root.connection_ended.cancelled() => bail!("team_source_closed"),
                _ = driver.wake.notified() => {}
                _ = tokio::time::sleep(delay), if waiting => {}
            }
        }
    }
    .await;

    // Pausing, revoking admission or losing one receipt must not drop a live
    // process supervisor. Each attempt owns and settles its own cancellation.
    while let Some(result) = tasks.next().await {
        if let Err(error) = result {
            outcome = Err(error);
        }
        let _ = observe();
    }
    if outcome.is_err()
        && let Ok(active) = observe()
        && active.state == G::Running
        && let Ok(paused) =
            host.store
                .team_pause_idle(&host.root, &active.graph_id, active.graph_revision)
        && root.verify(&host.thread).is_ok()
        && host.scope.verify().is_ok()
    {
        changed(events.as_ref(), &paused);
    }
    outcome
}

/// Invoked once by the original host, never from an observation endpoint.
pub(super) fn recover(engine: QueryEngine) -> Result<()> {
    let settings = engine
        .settings_persistence_path()
        .context("missing_profile")?;
    let profile = settings.parent().context("missing_profile")?;
    let existing = if kcoder_host_transport::process::team_studio_parent_matches() {
        Store::open_studio_for_recovery(profile)?
    } else {
        Store::open_existing(profile)?
    };
    let Some(store) = existing else {
        return Ok(());
    };
    let principal = std::env::var_os("KCODER_ACCOUNT_PRINCIPAL_ID")
        .map(|v| {
            v.into_string()
                .map_err(|_| anyhow::anyhow!("invalid_identity"))
        })
        .transpose()?;
    let host = HostWorkScope::capture(profile, &engine.state.cwd(), principal.as_deref())?;
    host.verify()?;
    store.team_recover(host.scope())?;
    host.verify()
}

/// A V1 renderer may still observe the same work after a V2 host takes
/// ownership. Reject only the reserved assignment key, never a user's turn.
pub(super) fn check_assignment_sender(
    engine: &QueryEngine,
    thread: &str,
    key: &str,
    internal: bool,
) -> Result<(bool, Option<workspace::layout::Directory>)> {
    let graph_id = key
        .strip_prefix("project-member-")
        .and_then(|s| s.split_once('-'))
        .filter(|(id, t)| *t == thread && id.len() == 32)
        .map(|(id, _)| id)
        .context("team_binding_invalid")?;
    let (scope, store) = Host::storage(engine)?;
    let (root, graph, node, _) = store.team_member_binding(scope.scope(), graph_id, thread)?;
    ensure!(
        !store
            .team_archived(&root, &graph.thread_id)?
            .contains(&root.work_id),
        "team_archived"
    );
    let run = store.team_workspace_read(&root, &graph.thread_id, graph_id)?;
    if internal {
        let run = run.context("team_run_missing")?;
        ensure!(
            run.graph_revision <= graph.graph_revision
                && run.state == "running"
                && run
                    .members
                    .get(&node)
                    .is_some_and(|m| m.state == "submitting" && m.thread_id == thread),
            "team_control_changed"
        );
        let directory = workspace::layout::directory(engine, &run, &node)?;
        return Ok((
            run.verification
                .get(&node)
                .is_some_and(|record| record.rule.command.is_some()),
            directory,
        ));
    } else {
        ensure!(run.is_none(), "team_workspace_bound");
    }
    Ok((false, None))
}

// Older clients may still read creation and turn receipts, but must not
// dispatch through either legacy path once Native has taken ownership.
fn reserved_digest<'a>(key: &'a str, prefix: &str, size: usize) -> Option<&'a str> {
    key.strip_prefix(prefix).filter(|id| {
        id.len() == size
            && id
                .bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    })
}

pub(super) fn check_legacy_slot(
    engine: &QueryEngine,
    request: Option<&str>,
    origin: request_origin::RequestOrigin,
) -> Result<()> {
    if origin != request_origin::RequestOrigin::TeamWorkspace
        && let Some(key) = request.and_then(|v| reserved_digest(v, "node-", 40))
    {
        let (scope, store) = Host::storage(engine)?;
        store.team_check_legacy_slot(scope.scope(), key)?;
        scope.verify()?;
    }
    Ok(())
}

pub(super) fn check_legacy_root(
    engine: &QueryEngine,
    thread: &str,
    request: Option<&str>,
) -> Result<()> {
    if let Some(graph) = request.and_then(|v| reserved_digest(v, "project-run-", 32)) {
        let (scope, store) = Host::storage(engine)?;
        store.team_check_legacy_root(scope.scope(), graph, thread)?;
        scope.verify()?;
    }
    Ok(())
}
