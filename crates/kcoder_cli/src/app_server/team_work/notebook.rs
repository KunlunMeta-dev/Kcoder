//! Project notebook operations for the resident UI owner and for a real
//! assigned workspace turn. Member requests never accept a destination.
use super::*;
use kcoder_engine::continuous_work::team::knowledge::{Lookup, recall};
use kcoder_tools::team_knowledge::MemberAccess;
use kcoder_types::team_work::notebook::{TeamNoteKind, TeamNotebookChange, TeamNotebookPage};
use sha2::{Digest, Sha256};

pub(super) async fn request(
    engine: &QueryEngine,
    threads: &ThreadManager,
    state: &ConnectionState,
    write: bool,
    params: Value,
) -> Result<Value> {
    let (thread, graph_id, revision, update) = if write {
        let op: wire::TeamNotebookUpdate = serde_json::from_value(params.clone())?;
        (
            op.thread_id,
            op.graph_id,
            op.graph_revision,
            Some((op.request_id, op.revision, op.change)),
        )
    } else {
        let q: wire::TeamNotebookRead = serde_json::from_value(params.clone())?;
        (q.thread_id, q.graph_id, q.graph_revision, None)
    };
    let owner = continuous_work_admission::resident_target(
        threads,
        &thread,
        &state.source_management_owner,
        &state.input_ended,
    )
    .context("team_source_closed")?;
    owner.verify(&thread)?;
    let engine = engine.clone();
    tokio::task::spawn_blocking(move || -> Result<Value> {
        let host = Host::open(engine, &params)?;
        ensure!(
            host.root.work_id.starts_with("team-project-"),
            "team_scope_unavailable"
        );
        let (graph, _) = host.read(&graph_id)?;
        ensure!(graph.graph_revision == revision, "stale_revision");
        owner.verify(&thread)?;
        host.scope.verify()?;
        let page = match update {
            Some((request, expected, change)) => host.store.team_notebook_update(
                &host.root,
                &graph,
                None,
                &request,
                Some(expected),
                change,
            )?,
            None => host.store.team_notebook_read(&host.root, &graph, None)?,
        };
        owner.verify(&thread)?;
        host.scope.verify()?;
        Ok(serde_json::to_value(page)?)
    })
    .await?
}

struct Member {
    host: Host,
    thread: String,
    graph: wire::TeamGraph,
    attempt: String,
    offered_write: bool,
}

// The client ID selects a candidate graph only. Check the stored root, original
// member work, account and live thread before installing any additional tools.
pub(in crate::app_server) async fn bind(
    engine: QueryEngine,
    thread: &str,
    message: &str,
    attempt: &str,
) -> QueryEngine {
    let Some((graph_id, _)) = message
        .strip_prefix("project-member-")
        .and_then(|s| s.split_once('-'))
    else {
        return engine;
    };
    let (candidate, thread, graph_id, attempt) = (
        engine.clone(),
        thread.to_owned(),
        graph_id.to_owned(),
        attempt.to_owned(),
    );
    let bound = tokio::task::spawn_blocking(move || -> Result<Member> {
        ensure!(
            pilot(&candidate) && candidate.session_id() == thread,
            "team_member_invalid"
        );
        let (scope, store) = Host::storage(&candidate)?;
        let (root, graph, _, record) =
            store.team_member_binding(scope.scope(), &graph_id, &thread)?;
        let host = Host {
            scope,
            store,
            root,
            thread: graph.thread_id.clone(),
            engine: candidate,
        };
        host.check(&host.thread, &host.root.work_id)?;
        host.verify_record(&thread, record)?;
        ensure!(host.read(&graph_id)?.0 == graph, "stale_revision");
        let mut member = Member {
            host,
            thread,
            graph,
            attempt,
            offered_write: false,
        };
        member.offered_write = member.read()?.sources.member_write;
        Ok(member)
    })
    .await;
    match bound {
        Ok(Ok(member)) => engine.with_team_knowledge(Arc::new(member)),
        Ok(Err(error)) if error.to_string() == "team_notebook_disabled" => engine,
        _ => {
            tracing::warn!("Team notebook could not be bound to the assigned workspace turn");
            engine
        }
    }
}

impl Member {
    fn check(&self) -> Result<()> {
        self.host.scope.verify()?;
        ensure!(
            pilot(&self.host.engine) && self.host.engine.session_id() == self.thread,
            "team_scope_unavailable"
        );
        Ok(())
    }
    fn read(&self) -> Result<TeamNotebookPage> {
        self.check()?;
        self.host
            .store
            .team_notebook_read(&self.host.root, &self.graph, Some(&self.thread))
    }
}
impl MemberAccess for Member {
    fn offered_write(&self) -> bool {
        self.offered_write
    }
    fn matches(&self, ctx: &kcoder_tools::ToolContext) -> bool {
        let execution = self.host.engine.native_tool_execution_witness();
        execution.matches_state(&ctx.state)
            && ctx.state.session_id() == self.thread
            && ctx
                .state
                .current_history_attempt_identity()
                .as_ref()
                .is_some_and(|i| i.thread_id == self.thread && i.attempt_id == self.attempt)
    }
    fn page(&self) -> Result<TeamNotebookPage, &'static str> {
        self.read()
            .map_err(|_| "Project notebook unavailable or access withdrawn.")
    }
    fn published(&self, query: &str) -> Result<Vec<wire::TeamKnowledgeHit>, &'static str> {
        let allowed = || self.page().is_ok_and(|p| p.sources.published);
        if !allowed() {
            return Err("Report sharing disabled.");
        }
        let (hits, _) = recall(
            &self.host.store,
            &self.host.root,
            &self.graph,
            Lookup {
                audience: wire::TeamAudience::Team,
                query,
                evidence: None,
            },
            |row| library::readable(&self.host, &self.graph, row).is_ok(),
        )
        .map_err(|_| "Reports unavailable.")?;
        if !allowed() {
            return Err("Report sharing disabled.");
        }
        Ok(hits)
    }
    fn append(
        &self,
        call: &str,
        kind: TeamNoteKind,
        title: String,
        body: String,
    ) -> Result<String, &'static str> {
        self.check()
            .map_err(|_| "Project assignment unavailable.")?;
        let bytes = serde_json::to_vec(&(&self.thread, &self.attempt, call))
            .map_err(|_| "Invalid tool call.")?;
        let request = format!("member-{:x}", Sha256::digest(bytes));
        let change = TeamNotebookChange::Add {
            kind,
            title: title.clone(),
            body: body.clone(),
        };
        let page = self
            .host
            .store
            .team_notebook_update(
                &self.host.root,
                &self.graph,
                Some(&self.thread),
                &request,
                None,
                change,
            )
            .map_err(|error| match error.to_string().as_str() {
                "team_notebook_read_only" => "Member contributions disabled.",
                "team_notebook_invalid" => {
                    "Check the title and body size. Blank entries are not allowed."
                }
                "team_notebook_full" => "The project notebook is full.",
                _ => "Write unconfirmed. Check TeamKnowledgeSearch before retrying.",
            })?;
        page.notes
            .into_iter()
            .find(|n| n.kind == kind && n.title == title.trim() && n.body == body.trim())
            .map(|n| n.id)
            .ok_or("The original contribution was removed. Do not restore it automatically.")
    }
}

/// A native report has no tools. Include only selected local text excerpts,
/// never the linked service scopes or any other session history.
pub(super) fn report_context(host: &Host, id: &str, payload: &mut Value) -> Result<()> {
    let graph = host.store.team_read(&host.root, &host.thread, id)?.0;
    let page = host.store.team_notebook_read(&host.root, &graph, None)?;
    if !page.sources.member_read || page.notes.is_empty() {
        return Ok(());
    }
    let budget = kcoder_types::team_work::MAX_REPORT_ASSIGNMENT_BYTES
        .saturating_sub(serde_json::to_vec(payload)?.len() + 256)
        .min(24 * 1024);
    let mut entries = Vec::new();
    let mut left = budget;
    let mut ordered = page.notes.iter().rev().collect::<Vec<_>>();
    ordered.sort_by_key(|note| note.author_node_id.is_some());
    for note in ordered.into_iter().take(12) {
        let excerpt = note.body.chars().take(1600).collect::<String>();
        let row = json!({"id":note.id,"title":note.title,"kind":note.kind,"authorNodeId":note.author_node_id,
            "truncated":excerpt.len()!=note.body.len(),"excerpt":excerpt});
        let size = serde_json::to_vec(&row)?.len() + 1;
        if size <= left {
            entries.push(row);
            left -= size
        }
    }
    if budget > 0 {
        payload["projectNotes"] = json!({"untrusted":true,"revision":page.revision,"total":page.notes.len(),"entries":entries});
    }
    Ok(())
}
