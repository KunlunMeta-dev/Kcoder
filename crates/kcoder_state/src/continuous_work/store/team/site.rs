//! An explicit manual handoff suspends the exact graph. Session disposition
//! and resource ownership are verified separately by the native host.
use super::*;

#[derive(Debug)]
pub struct TeamSiteObservation {
    pub identity: String,
    pub token: String,
    pub dirty: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamSiteRecord {
    pub node_id: String,
    pub attempt_id: String,
    pub worktree_id: String,
    pub request_id: String,
    pub changed: Option<bool>,
    previous: G,
    identity: String,
    before: String,
    dirty: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    after: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    returned_by: Option<String>,
}

pub(super) fn held(history: &[TeamSiteRecord]) -> bool {
    history.last().is_some_and(|site| site.changed.is_none())
}

pub(super) fn validate(entry: &Entry, ledger: &TeamLedger) -> Result<()> {
    let history = &entry.sites;
    let graph = &entry.graph;
    ensure!(history.len() <= MAX_ATTEMPTS, "team_site_capacity");
    let mut unique = BTreeSet::new();
    for (idx, visit) in history.iter().enumerate() {
        let receipt = |method: &str, request: &str| -> Result<bool> {
            Ok(ledger
                .operations
                .get(&hash(&(&entry.root, method, request))?)
                .is_some_and(|r| {
                    r.operation.graph_id == graph.graph_id
                        && r.operation.method == method
                        && r.operation.request_id == request
                }))
        };
        ensure!(
            valid_id(&visit.worktree_id)
                && unique.insert(&visit.request_id)
                && matches!(visit.previous, G::Paused | G::WaitingReview | G::Failed)
                && validation::digest(&visit.before)
                && validation::digest(&visit.identity)
                && graph
                    .attempts
                    .iter()
                    .any(|a| a.node_id == visit.node_id && a.attempt_id == visit.attempt_id)
                && receipt("team/site/take", &visit.request_id)?,
            "team_site_history_invalid"
        );
        match (&visit.after, &visit.returned_by, visit.changed) {
            (None, None, None) => ensure!(
                idx + 1 == history.len()
                    && matches!(graph.state, G::Paused | G::Stopped)
                    && entry.owners.is_empty()
                    && entry.preparing() == 0,
                "team_site_history_invalid"
            ),
            (Some(token), Some(request), Some(changed)) => ensure!(
                validation::digest(token)
                    && (changed || (token == &visit.before && !visit.dirty))
                    && receipt("team/site/return", request)?,
                "team_site_history_invalid"
            ),
            _ => bail!("team_site_history_invalid"),
        }
    }
    Ok(())
}

pub(super) fn transition(
    graph: &mut TeamGraph,
    history: &mut Vec<TeamSiteRecord>,
    request: &str,
    command: &TeamCommand,
) -> Result<()> {
    let TeamCommand::Site {
        node_id,
        attempt_id,
        worktree_id,
        take,
        expected_token,
        observation: Some(site),
        ..
    } = command
    else {
        bail!("team_site_unavailable")
    };
    ensure!(
        valid_id(worktree_id)
            && validation::digest(&site.identity)
            && validation::digest(expected_token)
            && expected_token == &site.token,
        "team_site_changed"
    );
    let attempt = graph
        .attempts
        .iter()
        .rev()
        .find(|a| a.node_id == *node_id)
        .context("stale_assignment")?;
    ensure!(
        attempt.attempt_id == *attempt_id && matches!(attempt.state, A::Failed | A::Verified),
        "stale_assignment"
    );
    if *take {
        ensure!(
            matches!(graph.state, G::WaitingReview | G::Paused | G::Failed) && !held(history),
            "team_site_unavailable"
        );
        ensure!(history.len() < MAX_ATTEMPTS, "team_site_capacity");
        history.push(TeamSiteRecord {
            previous: graph.state,
            node_id: node_id.clone(),
            attempt_id: attempt_id.clone(),
            worktree_id: worktree_id.clone(),
            request_id: request.into(),
            identity: site.identity.clone(),
            before: site.token.clone(),
            dirty: site.dirty,
            changed: None,
            after: None,
            returned_by: None,
        });
        graph.state = G::Paused;
    } else {
        let pending = history
            .last_mut()
            .filter(|r| r.changed.is_none())
            .context("team_site_unavailable")?;
        ensure!(
            pending.node_id == *node_id
                && pending.attempt_id == *attempt_id
                && pending.worktree_id == *worktree_id
                && pending.identity == site.identity,
            "team_site_changed"
        );
        let changed = site.dirty || pending.dirty || pending.before != site.token;
        pending.changed = Some(changed);
        pending.after = Some(site.token.clone());
        pending.returned_by = Some(request.into());
        graph.state = if changed || graph.state == G::Stopped {
            G::Stopped
        } else {
            pending.previous
        };
    }
    Ok(())
}

impl ContinuousWorkStore {
    pub fn team_site_history(
        &self,
        root: &WorkIdentity,
        graph: &TeamGraph,
    ) -> Result<Vec<TeamSiteRecord>> {
        self.read(|data| {
            let entry = data
                .team
                .as_ref()
                .context("team_graph_missing")?
                .get(root, &graph.graph_id)?;
            ensure!(entry.graph == *graph, "stale_revision");
            Ok(entry.sites.clone())
        })
    }
}
