//! Each edge can be stored on either endpoint, including in older task files.
//! Project both directions without rewriting peers or their job receipts.
use super::{Task, load_payload};
use std::collections::{BTreeSet, HashMap, HashSet};

#[derive(Default)]
pub(super) struct Dependencies {
    forward: HashMap<String, BTreeSet<String>>,
    reverse: HashMap<String, BTreeSet<String>>,
}

impl Dependencies {
    pub fn from_tasks(tasks: &HashMap<String, Task>) -> Self {
        let mut graph = Self::default();
        for (id, task) in tasks {
            if super::deleted_manual(task) {
                continue;
            }
            let legacy;
            let payload = match &task.task_metadata {
                Some(value) => value,
                None if super::has_execution_output(task) || task.output.is_none() => continue,
                None => {
                    legacy = load_payload(task);
                    &legacy
                }
            };
            for other in &payload.blocks {
                if tasks.get(other).is_some_and(super::deleted_manual) {
                    continue;
                }
                graph.insert(id, other);
            }
            for other in &payload.blocked_by {
                if tasks.get(other).is_some_and(super::deleted_manual) {
                    continue;
                }
                graph.insert(other, id);
            }
        }
        graph
    }

    fn insert(&mut self, from: &str, to: &str) {
        self.forward
            .entry(from.into())
            .or_default()
            .insert(to.into());
        self.reverse
            .entry(to.into())
            .or_default()
            .insert(from.into());
    }

    pub fn blocks(&self, id: &str) -> Vec<&str> {
        self.forward
            .get(id)
            .into_iter()
            .flatten()
            .map(String::as_str)
            .collect()
    }

    pub fn blocked_by(&self, id: &str) -> Vec<&str> {
        self.reverse
            .get(id)
            .into_iter()
            .flatten()
            .map(String::as_str)
            .collect()
    }

    pub fn validate(
        tasks: &HashMap<String, Task>,
        id: &str,
        blocks: &[String],
        blocked_by: &[String],
    ) -> Result<(), String> {
        if blocks.is_empty() && blocked_by.is_empty() {
            return Ok(());
        }
        let mut graph = Self::from_tasks(tasks);
        for peer in blocks.iter().chain(blocked_by) {
            if id == peer {
                return Err(format!("Task {id} cannot depend on itself."));
            }
            if tasks.get(peer).is_none_or(super::deleted_manual) {
                return Err(format!(
                    "Dependency task {peer} does not exist. Use TaskList to select an existing task ID."
                ));
            }
        }
        for peer in blocks {
            graph.insert(id, peer);
        }
        for peer in blocked_by {
            graph.insert(peer, id);
        }
        // Every proposed edge touches id. Two iterative traversals cover a
        // full batch and terminate even on cyclic historical input.
        for (peers, edges) in [(blocks, &graph.reverse), (blocked_by, &graph.forward)] {
            if peers.is_empty() {
                continue;
            }
            let mut pending = vec![id];
            let mut seen = HashSet::new();
            while let Some(next) = pending.pop() {
                if seen.insert(next) {
                    pending.extend(edges.get(next).into_iter().flatten().map(String::as_str));
                }
            }
            if let Some(peer) = peers.iter().find(|peer| seen.contains(peer.as_str())) {
                return Err(format!(
                    "Dependency cycle between tasks {id} and {peer}. Check TaskGet before adding this dependency."
                ));
            }
        }
        Ok(())
    }
}
