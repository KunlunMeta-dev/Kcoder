//! A small project-local notebook with an independent revision. Writes do not
//! edit the plan, invalidate execution receipts or make a report authoritative.
use super::*;
use kcoder_types::knowledge_hub::normalize_knowledge_hub_session_selection;
use kcoder_types::team_work::notebook::{
    TeamNote, TeamNotebookChange as Change, TeamNotebookPage as Page, TeamNotebookSources,
};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_NOTES: usize = 128;
const MAX_RECEIPTS: usize = 4096;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Notebook {
    owner: String,
    revision: u64,
    notes: Vec<TeamNote>,
    receipts: BTreeMap<String, String>,
    sources: TeamNotebookSources,
}

fn valid_text(title: &str, body: &str) -> bool {
    valid_title(title)
        && title.len() <= 256
        && !body.trim().is_empty()
        && body.len() <= 32 * 1024
        && !body.contains('\0')
}

fn validate_sources(s: &TeamNotebookSources) -> Result<()> {
    ensure!(
        (s.member_read || !s.member_write)
            && s.wiki_libraries.len() <= 8
            && s.wiki_libraries.iter().all(|id| valid_id(id))
            && s.wiki_libraries
                .iter()
                .collect::<std::collections::BTreeSet<_>>()
                .len()
                == s.wiki_libraries.len(),
        "team_notebook_invalid"
    );
    normalize_knowledge_hub_session_selection(s.server_scopes.clone())
        .map_err(anyhow::Error::msg)?;
    Ok(())
}

impl Notebook {
    fn validate(&self, key: &str) -> Result<()> {
        ensure!(
            self.owner == key
                && self.receipts.len() <= MAX_RECEIPTS
                && self.revision == self.receipts.len() as u64
                && self.receipts.keys().all(|key| valid_id(key)),
            "team_notebook_invalid"
        );
        let mut ids = std::collections::BTreeSet::new();
        ensure!(
            self.notes.len() <= MAX_NOTES
                && self.notes.iter().all(|n| valid_text(&n.title, &n.body)
                    && self.receipts.contains_key(&n.id)
                    && ids.insert(&n.id)
                    && n.author_node_id.as_deref().is_none_or(valid_id)),
            "team_notebook_invalid"
        );
        ensure!(
            self.notes.iter().map(|n| n.body.len()).sum::<usize>() <= 256 * 1024,
            "team_notebook_full"
        );
        validate_sources(&self.sources)
    }

    fn page(self, graph: &TeamGraph, request_id: Option<String>) -> Page {
        Page {
            graph_id: graph.graph_id.clone(),
            graph_revision: graph.graph_revision,
            revision: self.revision,
            sources: self.sources,
            notes: self.notes,
            request_id,
        }
    }

    fn apply(
        &mut self,
        request: &str,
        expected: Option<u64>,
        change: Change,
        actor: Option<&str>,
    ) -> Result<bool> {
        ensure!(valid_id(request), "team_notebook_invalid");
        if actor.is_some() {
            ensure!(
                self.sources.member_read
                    && self.sources.member_write
                    && matches!(change, Change::Add { .. }),
                "team_notebook_read_only"
            );
        } else {
            ensure!(expected.is_some(), "team_notebook_missing_revision");
        }
        let digest = hash(&(actor, expected, &change))?;
        if let Some(old) = self.receipts.get(request) {
            ensure!(old == &digest, "team_notebook_conflict");
            return Ok(false);
        }
        ensure!(
            expected.is_none_or(|e| e == self.revision),
            "team_notebook_stale"
        );
        ensure!(self.receipts.len() < MAX_RECEIPTS, "team_notebook_full");
        match change {
            Change::Configure { sources } => {
                validate_sources(&sources)?;
                self.sources = sources;
            }
            Change::Remove { id } => {
                let i = self
                    .notes
                    .iter()
                    .position(|n| n.id == id)
                    .context("team_note_missing")?;
                self.notes.remove(i);
            }
            Change::Add { kind, title, body } => {
                ensure!(valid_text(&title, &body), "team_notebook_invalid");
                let title = title.trim().to_string();
                let body = body.trim().to_string();
                if !self
                    .notes
                    .iter()
                    .any(|n| n.kind == kind && n.body == body && n.title == title)
                {
                    ensure!(self.notes.len() < MAX_NOTES, "team_notebook_full");
                    self.notes.push(TeamNote {
                        id: request.to_string(),
                        title,
                        body,
                        kind,
                        author_node_id: actor.map(str::to_string),
                        created_at_ms: SystemTime::now()
                            .duration_since(UNIX_EPOCH)?
                            .as_millis()
                            .try_into()?,
                    });
                }
            }
        }
        self.revision += 1;
        self.receipts.insert(request.to_string(), digest);
        Ok(true)
    }
}

// Deferred nodes have an immutable, deterministic work creation request.
// The original work and its bound thread must exist; a message ID is not proof.
fn participant(data: &StoreData, entry: &Entry, thread: &str) -> Result<(String, WorkRecord)> {
    let graph = &entry.graph;
    ensure!(
        entry.root.work_id.starts_with("team-project-") && thread != graph.thread_id,
        "team_member_invalid"
    );
    for node in &graph.nodes {
        let work_id = if node.is_reserved_member() {
            let digest = hash(&(&entry.root.work_id, &graph.graph_id, &node.node_id))?;
            format!("team-node-{}", &digest[..40])
        } else {
            if node.source_thread_id != thread {
                continue;
            }
            node.work_id.clone()
        };
        let id = WorkIdentity {
            scope: entry.root.scope.clone(),
            work_id,
        };
        if let Ok(work) = original(data, &id, thread) {
            return Ok((node.node_id.clone(), work));
        }
    }
    bail!("team_member_invalid")
}

fn checked<'a>(
    data: &'a StoreData,
    root: &WorkIdentity,
    graph: &TeamGraph,
    member: Option<&str>,
) -> Result<(&'a Entry, Option<String>)> {
    original(data, root, &graph.thread_id)?;
    let entry = data
        .team
        .as_ref()
        .context("team_graph_missing")?
        .get(root, &graph.graph_id)?;
    ensure!(entry.graph == *graph, "stale_revision");
    let actor = member
        .map(|t| participant(data, entry, t).map(|p| p.0))
        .transpose()?;
    Ok((entry, actor))
}

impl ContinuousWorkStore {
    pub fn team_member_binding(
        &self,
        scope: &WorkScope,
        graph_id: &str,
        thread: &str,
    ) -> Result<(WorkIdentity, TeamGraph, String, WorkRecord)> {
        self.read(|data| {
            let entry = data
                .team
                .as_ref()
                .and_then(|t| t.graphs.get(graph_id))
                .context("team_graph_missing")?;
            ensure!(entry.root.matches_scope(scope), "team_scope_unavailable");
            original(data, &entry.root, &entry.graph.thread_id)?;
            let (node, member) = participant(data, entry, thread)?;
            Ok((entry.root.clone(), entry.graph.clone(), node, member))
        })
    }

    fn notebook(&self, root: &WorkIdentity, graph: &TeamGraph) -> Result<Notebook> {
        let key = hash(&("team-notebook-v1", root, &graph.thread_id, &graph.graph_id))?;
        let Some(raw) = self.namespace.notebook_bytes(&key)? else {
            return Ok(Notebook {
                owner: key,
                revision: 0,
                notes: vec![],
                receipts: BTreeMap::new(),
                sources: TeamNotebookSources::default(),
            });
        };
        let value: Notebook = serde_json::from_slice(&raw)?;
        value.validate(&key)?;
        Ok(value)
    }

    pub fn team_notebook_read(
        &self,
        root: &WorkIdentity,
        graph: &TeamGraph,
        member: Option<&str>,
    ) -> Result<Page> {
        self.read(|data| {
            checked(data, root, graph, member)?;
            let record = self.notebook(root, graph)?;
            ensure!(
                member.is_none() || record.sources.member_read,
                "team_notebook_disabled"
            );
            Ok(record.page(graph, None))
        })
    }

    pub fn team_notebook_update(
        &self,
        root: &WorkIdentity,
        graph: &TeamGraph,
        member: Option<&str>,
        request: &str,
        expected: Option<u64>,
        change: Change,
    ) -> Result<Page> {
        self.update(|data| {
            let (_, actor) = checked(data, root, graph, member)?;
            let mut record = self.notebook(root, graph)?;
            if record.apply(request, expected, change, actor.as_deref())? {
                self.ensure_project_mutable(root)?;
                record.validate(&record.owner)?;
                self.namespace
                    .save_notebook(&record.owner, &serde_json::to_vec(&record)?)?;
            }
            Ok((record.page(graph, Some(request.to_owned())), false))
        })
    }
}
