//! A graph edit cannot grant new write access. A protected writer is admitted
//! under the same namespace transaction as the other projects in this scope.
use super::*;
use kcoder_types::team_work::layout::{TeamWorkspaceAccess, TeamWorkspaceMode};

impl WorkspaceRun {
    pub(super) fn protected(&self) -> bool {
        self.layout
            .as_ref()
            .is_some_and(|layout| layout.mode == TeamWorkspaceMode::Protected)
    }

    pub(super) fn layout_for(&self, nodes: &[TeamNode]) -> Result<Option<TeamWorkspaceLayout>> {
        let Some(current) = self.layout.as_ref() else {
            return Ok(None);
        };
        let mut layout = current.clone();
        layout.members = nodes
            .iter()
            .map(|node| {
                current
                    .member(&node.node_id)
                    .cloned()
                    .unwrap_or_else(|| TeamWorkspaceAccess {
                        node_id: node.node_id.clone(),
                        read_only: true,
                        directory: None,
                    })
            })
            .collect();
        ensure!(layout.valid(nodes), "team_layout_invalid");
        Ok(Some(layout))
    }

    pub(super) fn revise_layout(
        &mut self,
        nodes: &[TeamNode],
        next: TeamWorkspaceLayout,
    ) -> Result<()> {
        let prior = self.layout.as_ref().context("team_layout_invalid")?;
        ensure!(
            self.state == "paused"
                && prior.mode == next.mode
                && prior.base_commit == next.base_commit
                && next.valid(nodes)
                && next
                    .members
                    .iter()
                    .zip(nodes)
                    .all(|(item, n)| item.node_id == n.node_id),
            "team_layout_invalid"
        );
        for id in self
            .members
            .keys()
            .chain(&self.preparing)
            .chain(self.verification.keys())
            .chain(self.directories.keys())
        {
            ensure!(prior.member(id) == next.member(id), "team_workspace_bound");
        }
        self.layout = Some(next);
        Ok(())
    }
}

impl ContinuousWorkStore {
    fn indexed_projects(
        data: &StoreData,
        root: &WorkIdentity,
        index: &Control,
    ) -> BTreeSet<String> {
        index.protected_projects.clone().unwrap_or_else(|| {
            // Bootstrap records created before the optional index existed.
            data.team
                .iter()
                .flat_map(|ledger| ledger.graphs.values())
                .filter(|entry| {
                    entry.root.scope == root.scope
                        && entry.root.work_id.starts_with("team-project-")
                })
                .map(|e| e.root.work_id.clone())
                .collect()
        })
    }

    // Publish the reservation index before any member can start. A crash
    // here can only leave an extra hint. Recheck and prune on the next run.
    pub(super) fn index_protected_project(
        &self,
        data: &StoreData,
        root: &WorkIdentity,
    ) -> Result<()> {
        let mut index = self.archive_index(root)?;
        let mut active = BTreeSet::from([root.work_id.clone()]);
        for work_id in Self::indexed_projects(data, root, &index) {
            if work_id == root.work_id {
                continue;
            }
            let other = WorkIdentity {
                scope: root.scope.clone(),
                work_id,
            };
            if self
                .runs(&other)?
                .runs
                .values()
                .any(|r| r.protected() && !r.settled())
            {
                active.insert(other.work_id);
            }
        }
        if index.protected_projects.as_ref() != Some(&active) {
            index.protected_projects = Some(active);
            self.save_project_record(&index)?;
        }
        Ok(())
    }

    pub fn team_protected_waiting(
        &self,
        root: &WorkIdentity,
        thread: &str,
        run: &WorkspaceRun,
    ) -> Result<BTreeSet<String>> {
        self.read(|data| {
            original(data, root, thread)?;
            self.directory_conflicts(data, root, run)
        })
    }

    pub(super) fn directory_conflicts(
        &self,
        data: &StoreData,
        root: &WorkIdentity,
        run: &WorkspaceRun,
    ) -> Result<BTreeSet<String>> {
        let Some(layout) = run.layout.as_ref().filter(|_| run.protected()) else {
            return Ok(BTreeSet::new());
        };
        let index = self.archive_index(root)?;
        let mut waiting = BTreeSet::new();
        for work_id in Self::indexed_projects(data, root, &index) {
            if work_id == root.work_id {
                continue;
            }
            let other = WorkIdentity {
                scope: root.scope.clone(),
                work_id,
            };
            for active in self
                .runs(&other)?
                .runs
                .into_values()
                .filter(|r| r.protected() && !r.settled())
            {
                let Some(peer) = &active.layout else { continue };
                for (node, member) in &active.members {
                    // Retain the scope until the first file check is committed.
                    // Otherwise another project could supply the accepted bytes.
                    let capturing = member.state == "completed"
                        && active
                            .verification
                            .get(node)
                            .is_some_and(|v| v.status == Check::Pending && v.rule.file.is_some());
                    if !capturing
                        && !matches!(member.state.as_str(), "running" | "submitting" | "unknown")
                    {
                        continue;
                    }
                    let held = peer.member(node).context("team_layout_invalid")?;
                    for access in &layout.members {
                        let alias = run
                            .directories
                            .get(&access.node_id)
                            .is_some_and(|path| active.directories.get(node) == Some(path));
                        if access.overlaps(held)
                            || (alias && (!held.read_only || !access.read_only))
                        {
                            waiting.insert(access.node_id.clone());
                        }
                    }
                }
            }
        }
        Ok(waiting)
    }
}
