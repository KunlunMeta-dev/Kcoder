//! Local integration uses independent evidence, even when all text nodes
//! passed. A durable start is never an invitation to repeat a lost check.
use super::*;
use kcoder_types::team_work::integration::{
    TeamIntegrationCandidate as Candidate, TeamIntegrationCheck as Check,
    TeamIntegrationNote as Note, TeamIntegrationRetention as Retention,
    TeamIntegrationSource as Source, TeamIntegrationState as State,
};

const MAX_VERSIONS: usize = 12;

#[derive(Debug, Serialize)]
pub enum TeamIntegrationAction {
    Check {
        candidate: String,
        sources: Vec<Source>,
    },
    Feedback {
        candidate: String,
        check: String,
        note: Note,
    },
    Accept {
        candidate: String,
        check: String,
    },
    Retain {
        candidate: String,
        check: String,
        approval: String,
        token: String,
        #[serde(skip)]
        binding: Option<Box<Retention>>,
    },
}

impl TeamIntegrationAction {
    pub(super) fn method(&self) -> &'static str {
        match self {
            Self::Check { .. } => "team/integration/check",
            Self::Feedback { .. } => "team/integration/feedback",
            Self::Accept { .. } => "team/integration/accept",
            Self::Retain { .. } => "team/integration/retain",
        }
    }
}

pub(super) fn pending(entry: &Entry) -> bool {
    entry
        .integrations
        .last()
        .is_some_and(|row| row.state == State::Checking)
}

fn bound(graph: &TeamGraph, candidate: &Candidate) -> bool {
    candidate.structurally_valid()
        && graph.graph_id == candidate.graph_id
        && graph.result_id.as_ref() == Some(&candidate.result_id)
        && candidate.parts.iter().all(|part| {
            graph
                .attempts
                .iter()
                .rev()
                .find(|a| a.node_id == part.source.node_id)
                .is_some_and(|a| a.state == A::Verified && a.attempt_id == part.source.attempt_id)
        })
}

pub(super) fn validate(entry: &Entry, ledger: &TeamLedger) -> Result<()> {
    let history = &entry.integrations;
    ensure!(history.len() <= MAX_VERSIONS, "team_integration_capacity");
    let receipt = |method: &str, request: &str| -> Result<bool> {
        Ok(ledger
            .operations
            .get(&hash(&(&entry.root, method, request))?)
            .is_some_and(|r| {
                r.operation.graph_id == entry.graph.graph_id
                    && r.operation.request_id == request
                    && r.operation.method == method
            }))
    };
    let mut ids = BTreeSet::new();
    for (i, c) in history.iter().enumerate() {
        let request = c.request_id.as_ref().context("team_integration_invalid")?;
        ensure!(
            bound(&entry.graph, c)
                && ids.insert(&c.id)
                && receipt("team/integration/check", request)?
                && !matches!(c.state, State::Preview)
                && (i + 1 == history.len()
                    || !matches!(c.state, State::Checking | State::Accepted)),
            "team_integration_invalid"
        );
        for note in &c.notes {
            ensure!(
                receipt("team/integration/feedback", &note.request_id)?,
                "team_integration_invalid"
            );
        }
        if let Some(approval) = &c.approval_id {
            ensure!(
                entry.graph.state == G::Completed
                    && receipt("team/integration/accept", approval)?
                    && c.notes.is_empty(),
                "team_integration_invalid"
            );
        }
    }
    if let Some(kept) = &entry.retention {
        let last = history.last().context("team_retention_invalid")?;
        ensure!(
            kept.valid_intent(&entry.graph.thread_id, last)
                && receipt(
                    "team/integration/retain",
                    kept.request_id
                        .as_deref()
                        .context("team_retention_invalid")?
                )?,
            "team_retention_invalid"
        );
    }
    if let Some(last) = history.last() {
        ensure!(
            matches!(
                entry.graph.state,
                G::WaitingReview | G::Completed | G::Stopped
            ) && (entry.graph.state == G::Completed) == (last.state == State::Accepted),
            "team_integration_invalid"
        );
    }
    Ok(())
}

pub(super) fn apply(
    graph: &mut TeamGraph,
    history: &mut Vec<Candidate>,
    retained: &mut Option<Retention>,
    request: &str,
    action: &TeamIntegrationAction,
    observed: Option<&Candidate>,
) -> Result<()> {
    ensure!(
        valid_id(request)
            && retained.is_none()
            && if matches!(action, TeamIntegrationAction::Retain { .. }) {
                graph.state == G::Completed
            } else {
                graph.state == G::WaitingReview
            },
        "invalid_transition"
    );
    let observed = observed.context("team_integration_stale")?;
    ensure!(
        bound(graph, observed)
            && observed.request_id.is_none()
            && observed.notes.is_empty()
            && matches!(observed.state, State::Preview | State::Conflict),
        "team_integration_stale"
    );
    match action {
        TeamIntegrationAction::Retain {
            candidate,
            check,
            approval,
            token,
            binding,
        } => {
            let original = history.last().context("team_integration_missing")?;
            let intent = binding.as_deref().context("team_retention_missing")?;
            let mut expected = original.clone();
            expected.state = State::Preview;
            expected.approval_id = None;
            expected.request_id = None;
            expected.checks.clear();
            ensure!(
                observed == &expected
                    && &original.id == candidate
                    && original.request_id.as_ref() == Some(check)
                    && original.approval_id.as_ref() == Some(approval)
                    && intent.valid_intent(&graph.thread_id, original)
                    && intent.request_id.as_deref() == Some(request)
                    && &intent.token == token,
                "team_integration_stale"
            );
            *retained = Some(intent.clone());
        }
        TeamIntegrationAction::Check { candidate, sources } => {
            ensure!(history.len() < MAX_VERSIONS, "team_integration_capacity");
            ensure!(
                !history
                    .iter()
                    .any(|old| old.id == *candidate || old.state == State::Checking),
                "team_integration_duplicate"
            );
            ensure!(
                observed.id == *candidate && observed.parts.iter().map(|p| &p.source).eq(sources),
                "team_integration_stale"
            );
            let mut record = observed.clone();
            record.request_id = Some(request.into());
            if record.state != State::Conflict {
                record.state = State::Checking;
            }
            history.push(record);
        }
        TeamIntegrationAction::Feedback {
            candidate, check, ..
        }
        | TeamIntegrationAction::Accept { candidate, check } => {
            let original = history.last_mut().context("team_integration_missing")?;
            ensure!(
                original.id == *candidate
                    && original.request_id.as_ref() == Some(check)
                    && observed.id == *candidate
                    && original.parts == observed.parts
                    && original.tree == observed.tree
                    && original.test == observed.test
                    && original.base_commit == observed.base_commit
                    && original.base == observed.base
                    && observed.state == State::Preview,
                "team_integration_stale"
            );
            match action {
                TeamIntegrationAction::Feedback { note, .. } => {
                    ensure!(
                        matches!(original.state, State::Failed | State::Verified)
                            && note.request_id == request
                            && original.notes.len() < 16
                            && original.addresses(&note.attempt_id, &note.path, note.line),
                        "team_integration_feedback_invalid"
                    );
                    original.notes.push(note.clone());
                    ensure!(
                        original.structurally_valid(),
                        "team_integration_feedback_invalid"
                    );
                }
                TeamIntegrationAction::Accept { .. } => {
                    ensure!(
                        original.state == State::Verified && original.notes.is_empty(),
                        "team_integration_blocked"
                    );
                    original.state = State::Accepted;
                    original.approval_id = Some(request.to_owned());
                    graph.state = G::Completed;
                }
                _ => unreachable!(),
            }
        }
    }
    Ok(())
}

pub(super) fn recover(entry: &mut Entry) -> Result<()> {
    let record = entry
        .integrations
        .last_mut()
        .context("team_integration_missing")?;
    ensure!(record.state == State::Checking, "invalid_transition");
    record.state = State::Unknown;
    bump(&mut entry.graph, &mut entry.progress_at_ms)
}

impl ContinuousWorkStore {
    pub fn team_retention(
        &self,
        root: &WorkIdentity,
        graph: &TeamGraph,
    ) -> Result<Option<Retention>> {
        self.read(|data| {
            original(data, root, &graph.thread_id)?;
            let entry = data
                .team
                .as_ref()
                .context("team_graph_missing")?
                .get(root, &graph.graph_id)?;
            ensure!(entry.graph == *graph, "stale_revision");
            Ok(entry.retention.clone())
        })
    }

    /// Read the graph and the check receipts from the same revision. A check
    /// may finish between two RPC reads, including while the client polls.
    pub fn team_integration_snapshot(
        &self,
        root: &WorkIdentity,
        thread: &str,
        graph_id: &str,
    ) -> Result<(TeamGraph, TeamOperation, Vec<Candidate>)> {
        self.read(|data| {
            original(data, root, thread)?;
            let entry = data
                .team
                .as_ref()
                .context("team_graph_missing")?
                .get(root, graph_id)?;
            Ok((
                entry.graph.clone(),
                entry.last.clone(),
                entry.integrations.clone(),
            ))
        })
    }

    /// Only the owner holding the original scheduler lease can attest to
    /// actual checks. No result fields flow in from a client.
    pub fn team_finish_integration(
        &self,
        root: &WorkIdentity,
        graph: &TeamGraph,
        request: &str,
        results: Option<Vec<Check>>,
        unchanged: bool,
    ) -> Result<TeamGraph> {
        self.update(|data| {
            let mut ledger = data.team.take().context("team_graph_missing")?;
            ledger.get(root, &graph.graph_id)?;
            let entry = ledger
                .graphs
                .get_mut(&graph.graph_id)
                .context("team_graph_missing")?;
            let record = entry
                .integrations
                .last_mut()
                .context("team_integration_missing")?;
            ensure!(
                record.state == State::Checking && record.request_id.as_deref() == Some(request),
                "team_integration_stale"
            );
            let fresh = unchanged
                && entry.graph == *graph
                && entry.graph.state == G::WaitingReview
                && demands(data, root, &graph.thread_id, &graph.nodes)
                    .is_ok_and(|b| b == entry.basis);
            record.state = match results {
                None => State::Unknown,
                Some(rows) => {
                    record.checks = rows;
                    if !fresh {
                        State::Stale
                    } else if record.checks.iter().all(|c| c.passed) {
                        State::Verified
                    } else {
                        State::Failed
                    }
                }
            };
            ensure!(record.structurally_valid(), "team_integration_invalid");
            bump(&mut entry.graph, &mut entry.progress_at_ms)?;
            let current = entry.graph.clone();
            data.team = Some(ledger);
            Ok((current, true))
        })
    }
}
