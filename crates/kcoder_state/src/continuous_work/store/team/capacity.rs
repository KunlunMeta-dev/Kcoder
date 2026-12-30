//! Shared attempt accounting, evaluated in both the preview and the writer
//! transaction. Slots are reusable. An admitted attempt consumes one grant
//! for its lifetime and cannot be retroactively uncharged on uncertain exit.
use super::*;
use kcoder_types::team_work::capacity::{
    TeamCapacityCount as Count, TeamCapacityView, TeamLimits, TeamQuota, TeamRoleCapacity,
};
use std::collections::BTreeMap;

fn count(q: &TeamQuota) -> Count {
    Count {
        active: 0,
        used: 0,
        slots: q.slots,
        budget: q.budget,
    }
}
fn role(n: &TeamNode) -> Option<String> {
    n.expert.as_ref().map(|e| e.id.clone())
}
fn charge(total: &mut Count, live: bool) {
    total.used += 1;
    if live {
        total.active += 1;
    }
}

#[derive(Clone)]
pub(super) struct Allocation<'a> {
    limits: &'a TeamLimits,
    account: Count,
    machine: Count,
    projects: BTreeMap<String, Count>,
    roles: BTreeMap<Option<String>, Count>,
}

impl<'a> Allocation<'a> {
    fn covers(mut self, graph: &TeamGraph) -> bool {
        for node in &graph.nodes {
            if graph.attempts.iter().any(|a| {
                a.node_id == node.node_id
                    && matches!(
                        a.state,
                        A::Verified | A::Starting | A::Running | A::Reserved
                    )
            }) {
                continue;
            }
            if self.reason(&graph.graph_id, node) == "budget" {
                return false;
            }
            self.add(&graph.graph_id, node, false);
        }
        true
    }
    pub(super) fn capture(
        ledger: &TeamLedger,
        root: &WorkIdentity,
        limits: &'a TeamLimits,
    ) -> Self {
        let mut result = Self {
            limits,
            account: count(&limits.account),
            machine: count(&limits.machine),
            projects: BTreeMap::new(),
            roles: BTreeMap::new(),
        };
        for (id, entry) in &ledger.graphs {
            let same_account = entry.root.scope.account_id == root.scope.account_id;
            let same_target = entry.root.scope.target_id == root.scope.target_id;
            if !same_account && !same_target {
                continue;
            }
            let graph = &entry.graph;
            let by_node = graph
                .nodes
                .iter()
                .map(|n| (&n.node_id, role(n)))
                .collect::<BTreeMap<_, _>>();
            let project = result
                .projects
                .entry(id.clone())
                .or_insert_with(|| count(&limits.project));
            for attempt in &graph.attempts {
                let live = matches!(attempt.state, A::Starting | A::Reserved | A::Running)
                    || (attempt.state == A::Uncertain
                        && !entry.locally_ended.contains(&attempt.attempt_id)
                        && entry.owners.contains_key(&attempt.attempt_id));
                if same_account {
                    let name = by_node.get(&attempt.node_id).cloned().flatten();
                    charge(&mut result.account, live);
                    charge(project, live);
                    charge(
                        result
                            .roles
                            .entry(name)
                            .or_insert_with(|| count(&limits.role)),
                        live,
                    );
                }
                if same_target {
                    charge(&mut result.machine, live)
                }
            }
        }
        result
    }

    fn project(&self, id: &str) -> Count {
        self.projects
            .get(id)
            .cloned()
            .unwrap_or_else(|| count(&self.limits.project))
    }
    fn usage(&self, name: &Option<String>) -> Count {
        self.roles
            .get(name)
            .cloned()
            .unwrap_or_else(|| count(&self.limits.role))
    }
    pub(super) fn reason(&self, id: &str, node: &TeamNode) -> &'static str {
        let counts = [
            &self.account,
            &self.machine,
            &self.project(id),
            &self.usage(&role(node)),
        ];
        if counts.iter().any(|item| item.used >= item.budget) {
            "budget"
        } else if counts.iter().any(|item| item.active >= item.slots) {
            "capacity"
        } else {
            "ready"
        }
    }
    pub(super) fn admit(&mut self, id: &str, node: &TeamNode) -> bool {
        if self.reason(id, node) != "ready" {
            return false;
        }
        self.add(id, node, true);
        true
    }
    fn add(&mut self, id: &str, node: &TeamNode, live: bool) {
        charge(&mut self.account, live);
        charge(&mut self.machine, live);
        charge(
            self.projects
                .entry(id.into())
                .or_insert_with(|| count(&self.limits.project)),
            live,
        );
        charge(
            self.roles
                .entry(role(node))
                .or_insert_with(|| count(&self.limits.role)),
            live,
        );
    }
}

// A policy cannot be removed or changed by another concurrent host. In the
// pilot the ceiling is a property of the isolated profile, not of the page.
pub(super) fn bind(
    ledger: &mut TeamLedger,
    root: &WorkIdentity,
    id: &str,
    requested: Option<&TeamLimits>,
) -> Result<()> {
    if let Some(active) = &ledger.limits {
        ensure!(requested == Some(active), "team_capacity_changed");
    }
    let Some(limits) = requested else {
        return Ok(());
    };
    ensure!(limits.valid(), "team_capacity_invalid");
    let graph = &ledger.get(root, id)?.graph;
    ensure!(
        Allocation::capture(ledger, root, limits).covers(graph),
        "team_budget_exhausted"
    );
    ledger.limits = Some(limits.clone());
    Ok(())
}

impl ContinuousWorkStore {
    pub fn team_capacity(
        &self,
        root: &WorkIdentity,
        thread: &str,
        id: &str,
        proposed: Option<TeamLimits>,
    ) -> Result<TeamCapacityView> {
        self.team_capacity_projected(root, thread, id, proposed, false)
    }

    pub fn team_capacity_projected(
        &self,
        root: &WorkIdentity,
        thread: &str,
        id: &str,
        proposed: Option<TeamLimits>,
        recovery: bool,
    ) -> Result<TeamCapacityView> {
        self.read(|data| {
            original(data, root, thread)?;
            let ledger = data.team.as_ref().context("team_graph_missing")?;
            let entry = ledger.get(root, id)?;
            let graph = &entry.graph;
            if let (Some(original), Some(next)) = (&ledger.limits, &proposed) {
                ensure!(original == next, "team_capacity_changed");
            }
            let limits = ledger
                .limits
                .as_ref()
                .or(proposed.as_ref())
                .context("team_capacity_missing")?;
            ensure!(limits.valid(), "team_capacity_invalid");
            let usage = Allocation::capture(ledger, root, limits);
            let roles = graph
                .nodes
                .iter()
                .map(role)
                .collect::<BTreeSet<_>>()
                .into_iter()
                .map(|role| TeamRoleCapacity {
                    usage: usage.usage(&role),
                    role,
                })
                .collect();
            let eligible = graph
                .nodes
                .iter()
                .filter(|n| scheduling::eligible(graph, n))
                .collect::<Vec<_>>();
            let unresolved = graph
                .attempts
                .iter()
                .filter(|a| a.state == A::Uncertain)
                .count() as u32;
            let waiting = if graph.state == G::Running {
                eligible.len() as u32
            } else {
                0
            };
            let reason = if unresolved > 0 {
                "reconcile"
            } else if graph.state == G::WaitingReview {
                "approval"
            } else if matches!(graph.state, G::Completed | G::Stopped) {
                "closed"
            } else if !usage.clone().covers(graph) {
                "budget"
            } else if eligible
                .iter()
                .any(|node| usage.reason(id, node) == "ready")
            {
                "ready"
            } else if eligible
                .iter()
                .any(|node| usage.reason(id, node) == "capacity")
            {
                "capacity"
            } else if !eligible.is_empty() {
                "budget"
            } else {
                "idle"
            };
            Ok(TeamCapacityView {
                graph_id: id.into(),
                graph_revision: graph.graph_revision,
                reason: reason.into(),
                project: usage.project(id),
                account: usage.account,
                machine: usage.machine,
                roles,
                waiting,
                approvals: u32::from(graph.state == G::WaitingReview),
                unresolved,
                meters: self.report_meters(entry, recovery)?,
            })
        })
    }
}
