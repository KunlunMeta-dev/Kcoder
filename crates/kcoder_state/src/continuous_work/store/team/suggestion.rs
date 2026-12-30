//! An explicit model proposal may incur a charge even if no response arrives.
//! Store only digests under the original cross-process work transaction.
use super::*;

const REQUEST_LIMIT: usize = 256;
const PHASE_LIMIT: usize = 3;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Round {
    phase: String,
    input: String,
    output: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Journal {
    owner: String,
    rounds: BTreeMap<String, Round>,
}

impl Journal {
    fn read(store: &ContinuousWorkStore, ledger: &TeamLedger) -> Result<Self> {
        let owner = hash(&"team-dependency-planning-v1")?;
        let Some(bytes) = store.namespace.project_control_bytes(&owner)? else {
            ensure!(
                !ledger.suggestions.contains(&owner),
                "team_suggestion_unconfirmed"
            );
            return Ok(Self {
                owner,
                rounds: BTreeMap::new(),
            });
        };
        let book: Self = serde_json::from_slice(&bytes)?;
        ensure!(
            book.owner == owner
                && !book.rounds.is_empty()
                && book.rounds.len() <= REQUEST_LIMIT
                && book.rounds.iter().all(|(id, round)| {
                    validation::digest(id)
                        && validation::digest(&round.phase)
                        && validation::digest(&round.input)
                        && round.output.as_deref().is_none_or(validation::digest)
                }),
            "team_suggestion_unconfirmed"
        );
        Ok(book)
    }

    fn save(&self, store: &ContinuousWorkStore) -> Result<()> {
        store
            .namespace
            .save_project_control(&self.owner, &serde_json::to_vec(self)?)
    }
}

fn canonical(nodes: &[TeamNode]) -> Vec<TeamNode> {
    let mut rows = nodes.to_vec();
    rows.sort_by(|a, b| a.node_id.cmp(&b.node_id));
    for row in &mut rows {
        row.priority = None;
        row.depends_on.sort();
        row.title = row.title.as_deref().map(|s| s.trim().to_owned());
    }
    rows
}

struct Facts {
    phase: String,
    input: String,
    titles: Vec<String>,
}

fn facts(
    data: &StoreData,
    root: &WorkIdentity,
    thread: &str,
    title: &str,
    nodes: &[TeamNode],
) -> Result<Facts> {
    ensure!(valid_title(title), "invalid_request");
    let mut sources = demands(data, root, thread, nodes)?;
    let mut resolved = nodes.to_vec();
    let mut titles = Vec::with_capacity(nodes.len());
    for n in &mut resolved {
        let id = source(root, n)?;
        if new_node(n) && !data.works.contains_key(&work_key(&id)?) {
            // A deferred reservation's demand includes unsaved links and
            // priorities. Those edits must not mint another planning budget.
            sources.remove(&n.work_id);
        } else if n.title.is_none() {
            n.title = original(data, &id, &n.source_thread_id)?
                .presentation
                .and_then(|p| p.title);
        }
        titles.push(n.title.as_deref().unwrap_or_default().trim().to_owned());
    }
    let scope = hash(&(root, thread, sources))?;
    let input = hash(&(&scope, title.trim(), canonical(&resolved)))?;
    // The suggestion RPC also serves drafts without a graph ID. Only a
    // substantive saved plan change or new source facts reset its three rounds.
    // The input fence above remains independent of save and graph revisions.
    let mut plans = BTreeSet::new();
    for entry in data
        .team
        .iter()
        .flat_map(|l| l.graphs.values())
        .filter(|e| e.root == *root)
    {
        plans.insert(hash(&(
            entry.graph.title.trim(),
            canonical(&entry.graph.nodes),
        ))?);
    }
    Ok(Facts {
        phase: hash(&(scope, plans))?,
        input,
        titles,
    })
}

impl ContinuousWorkStore {
    /// Resolve labels and charge the request under the same lock. No source
    /// text or generated proposal is persisted in the planning journal.
    pub fn team_begin_suggestion(
        &self,
        root: &WorkIdentity,
        thread: &str,
        request: &str,
        title: &str,
        nodes: &[TeamNode],
    ) -> Result<Vec<String>> {
        ensure!(valid_id(request), "invalid_request");
        self.update(|data| {
            ensure!(
                self.studio_projects || data.version == 3 || data.works.len() <= 512,
                "pilot_profile_too_large"
            );
            super::super::check_team_write_domains(data)?;
            self.ensure_project_mutable(root)?;
            let facts = facts(data, root, thread, title, nodes)?;
            let ledger = data.team.get_or_insert_with(TeamLedger::default);
            let mut book = Journal::read(self, ledger)?;
            let key = hash(&(root, thread, "team/plan/suggest", request))?;
            ensure!(
                !ledger.suggestions.contains(&key)
                    && !book.rounds.contains_key(&key)
                    && !book
                        .rounds
                        .values()
                        .any(|r| r.input == facts.input || r.output.as_ref() == Some(&facts.input)),
                "suggestion_already_requested"
            );
            let legacy =
                ledger.suggestions.len() - usize::from(ledger.suggestions.contains(&book.owner));
            ensure!(legacy + book.rounds.len() < REQUEST_LIMIT, "team_capacity");
            ensure!(
                book.rounds
                    .values()
                    .filter(|r| r.phase == facts.phase)
                    .count()
                    < PHASE_LIMIT,
                "team_suggestion_limit"
            );
            book.rounds.insert(
                key,
                Round {
                    phase: facts.phase,
                    input: facts.input,
                    output: None,
                },
            );
            book.save(self)?;
            let changed = ledger.suggestions.insert(book.owner);
            if data.version == 1 {
                data.version = 2;
            }
            Ok((facts.titles, changed))
        })
    }

    /// Fence the suggested dependency graph too, so accepting it and reopening
    /// the editor cannot recursively spend a second round on the same proposal.
    pub fn team_finish_suggestion(
        &self,
        root: &WorkIdentity,
        thread: &str,
        request: &str,
        title: &str,
        original: &[TeamNode],
        proposed: &[TeamNode],
    ) -> Result<()> {
        self.update(|data| {
            self.ensure_project_mutable(root)?;
            let current = facts(data, root, thread, title, original)?;
            let output = facts(data, root, thread, title, proposed)?.input;
            let ledger = data.team.as_ref().context("team_suggestion_unconfirmed")?;
            let mut book = Journal::read(self, ledger)?;
            let key = hash(&(root, thread, "team/plan/suggest", request))?;
            let row = book
                .rounds
                .get_mut(&key)
                .context("team_suggestion_unconfirmed")?;
            ensure!(
                row.phase == current.phase
                    && row.input == current.input
                    && row.output.as_ref().is_none_or(|prior| prior == &output),
                "team_suggestion_unconfirmed"
            );
            if row.output.is_none() {
                row.output = Some(output);
                book.save(self)?;
            }
            Ok(((), false))
        })
    }
}
