//! Small, non-sensitive evidence collected once per admitted outer turn.
use crate::QueryEngine;
use kcoder_state::{Goal, GoalProgressKind, GoalStatus};
use kcoder_types::{BackgroundRunKey, ContentBlock};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

#[derive(Default)]
pub(crate) struct TurnProgress {
    epoch: Option<(String, u64)>,
    results: BTreeSet<[u8; 32]>,
    requests: std::collections::HashMap<String, BackgroundRunKey>,
    waiting: BTreeSet<BackgroundRunKey>,
    changed_input: std::collections::HashMap<String, [u8; 32]>,
    deferred_task_lists: BTreeSet<String>,
}

impl TurnProgress {
    pub(crate) fn begin(&mut self, engine: &QueryEngine) {
        if let Some(goal) = engine.state.goal().filter(|g| g.status.is_active())
            && let Some(goal) = engine.state.record_goal_turn_start(&goal.goal_id)
        {
            self.epoch = Some((goal.goal_id, goal.turn_count));
        }
    }

    pub(crate) fn batch(
        &mut self,
        engine: &QueryEngine,
        tools: &[(String, String, serde_json::Value)],
    ) {
        if self.epoch.is_none() {
            return;
        }
        self.changed_input.clear();
        self.deferred_task_lists.clear();
        self.requests.clear();
        self.waiting.clear();
        for (id, name, input) in tools {
            // Discovery must not turn a task-status poll into goal progress.
            if name == "tool_execute" && input["tool_name"] == "TaskList" {
                self.deferred_task_lists.insert(id.clone());
            }
            // Background servers and watchers may be intended to stay alive.
            // Only a blocking read or agent wait selects an existing run.
            let field = match name.as_str() {
                "wait" => Some("agent_id"),
                "TaskOutput" if input["block"].as_bool() == Some(true) => Some("task_id"),
                _ => None,
            };
            if let Some(task_id) = field.and_then(|key| input[key].as_str())
                && let Some(run) = engine.state.goal_background_run(task_id)
                && input
                    .get("run_id")
                    .and_then(|value| value.as_str())
                    .is_none_or(|rid| rid == run.run_id)
            {
                self.requests.insert(id.clone(), run);
            }
            // Some mutating tools return only a fixed acknowledgement.
            if matches!(name.as_str(), "write" | "edit" | "apply_patch") {
                let mut hash = Sha256::new();
                if serde_json::to_writer(&mut hash, input).is_ok() {
                    self.changed_input
                        .insert(id.clone(), hash.finalize().into());
                }
            }
        }
    }

    pub(crate) fn observe(
        &mut self,
        engine: &QueryEngine,
        id: &str,
        name: &str,
        content: &[ContentBlock],
        failed: bool,
    ) {
        if self.epoch.is_none() || failed || self.deferred_task_lists.remove(id) {
            return;
        }
        if let Some(run) = self.requests.remove(id) {
            self.waiting.insert(run);
        }
        if matches!(name, "spawn_agent" | "explore_agent") {
            for block in content.iter().take(2) {
                if let ContentBlock::Text { text } = block
                    && text.len() <= 16384
                    && let Ok(reply) = serde_json::from_str::<serde_json::Value>(text)
                    && let Some(agent_id) = reply["agent_id"].as_str()
                    && let Some(key) = engine.state.goal_background_run(agent_id)
                {
                    self.waiting.insert(key);
                }
            }
        }
        self.record_result(id, name, content);
    }

    fn record_result(&mut self, id: &str, name: &str, content: &[ContentBlock]) {
        if matches!(
            name,
            "DiscoverSkills"
                | "skill"
                | "get_goal"
                | "update_goal"
                | "TodoWrite"
                | "TaskList"
                | "Sleep"
                | "wait"
                | "tool_search"
        ) {
            return;
        }
        let mut hash = Sha256::new();
        hash.update(name.as_bytes());
        let mut concrete = false;
        if let Some(input) = self.changed_input.remove(id) {
            hash.update(input);
            concrete = true;
        }
        // Bound observer work independently of raw file size. Ignore call IDs and
        // elapsed wall time, and canonicalize completion order for parallel batches.
        for block in content.iter().take(16) {
            if let ContentBlock::Text { text } = block {
                let bytes = text.trim().as_bytes();
                if bytes.is_empty() {
                    continue;
                }
                concrete = true;
                hash.update((bytes.len() as u64).to_le_bytes());
                hash.update(&bytes[..bytes.len().min(2048)]);
                hash.update(&bytes[bytes.len().saturating_sub(2048)..]);
            }
        }
        if concrete {
            self.results.insert(hash.finalize().into());
            if self.results.len() > 64 {
                self.results.pop_last();
            }
        }
    }

    fn fingerprint(&self) -> Option<String> {
        if self.results.is_empty() {
            return None;
        }
        let mut hash = Sha256::new();
        for digest in &self.results {
            hash.update(digest);
        }
        Some(format!("{:x}", hash.finalize()))
    }

    pub(crate) fn hook_stop(&mut self, engine: &QueryEngine) -> bool {
        self.epoch
            .take()
            .is_some_and(|(id, epoch)| engine.state.pause_goal_after_hook(&id, epoch))
    }

    pub(crate) fn finish(&mut self, engine: &QueryEngine) -> Option<String> {
        let (id, turn) = self.epoch.take()?;
        let waiting = self
            .waiting
            .iter()
            .find(|run| live_background_run(engine, run))
            .cloned();
        let outcome =
            engine
                .state
                .record_goal_progress(&id, turn, self.fingerprint().as_deref(), waiting)?;
        (outcome.status == GoalStatus::Paused).then(|| {
            "Goal paused after three automatic turns without new tool evidence. Review the results and resume the goal to continue.".to_owned()
        })
    }
}

fn live_background_run(engine: &QueryEngine, key: &BackgroundRunKey) -> bool {
    engine.state.goal_background_run(&key.agent_id).as_ref() == Some(key)
        && engine.background_jobs.has_live_run(&key.agent_id, key)
}

/// Waiting is valid only while a matching live execution can notify this parent.
/// A persisted task row, previous statement or lost process alone cannot defer work.
pub fn waiting_for_background(engine: &QueryEngine, goal: &Goal) -> bool {
    goal.status.is_active()
        && goal.last_progress_kind == Some(GoalProgressKind::Waiting)
        && goal
            .waiting_run
            .as_ref()
            .is_some_and(|key| live_background_run(engine, key))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn goal_wait_is_bound_to_one_live_explicit_dependency() {
        let tmp = tempfile::tempdir().unwrap();
        let engine =
            crate::test_support::engine_builder::TestEngineBuilder::new(tmp.path()).build();
        let id = engine.state.set_goal("check a local service", None).goal_id;
        let task = engine
            .background_jobs
            .spawn("test server", Box::pin(std::future::pending()))
            .unwrap();
        let mut progress = TurnProgress::default();
        progress.begin(&engine);
        progress.batch(
            &engine,
            &[(
                "launch".into(),
                "bash".into(),
                serde_json::json!({"run_in_background":true}),
            )],
        );
        progress.observe(
            &engine,
            "launch",
            "bash",
            &[ContentBlock::Text {
                text: "ready".into(),
            }],
            false,
        );
        progress.finish(&engine);
        assert!(!waiting_for_background(
            &engine,
            &engine.state.goal().unwrap()
        ));
        for (block, failed, expected) in [
            (false, false, false),
            (true, true, false),
            (true, false, true),
        ] {
            let mut next = TurnProgress::default();
            next.begin(&engine);
            next.batch(
                &engine,
                &[(
                    "probe".into(),
                    "TaskOutput".into(),
                    serde_json::json!({"task_id":task,"block":block}),
                )],
            );
            next.observe(&engine, "probe", "TaskOutput", &[], failed);
            next.finish(&engine);
            let goal = engine.state.goal().unwrap();
            assert_eq!(waiting_for_background(&engine, &goal), expected);
            if expected {
                let mut stale = goal.clone();
                stale.waiting_run.as_mut().unwrap().run_id.push_str("-old");
                assert!(!waiting_for_background(&engine, &stale));
            }
        }
        engine.abort_background_job_and_wait(&task).await;
        let latest = engine.state.goal().unwrap();
        assert_eq!(latest.goal_id, id);
        assert!(!waiting_for_background(&engine, &latest));
    }

    #[test]
    fn goal_stop_hook_never_pauses_a_replacement_goal() {
        let tmp = tempfile::tempdir().unwrap();
        let engine =
            crate::test_support::engine_builder::TestEngineBuilder::new(tmp.path()).build();
        engine.state.set_goal("first", None);
        let mut progress = TurnProgress::default();
        progress.begin(&engine);
        engine.state.set_goal("second", None);
        assert!(!progress.hook_stop(&engine));
        assert_eq!(engine.state.goal().unwrap().status, GoalStatus::Active);
        progress.begin(&engine);
        assert!(progress.hook_stop(&engine));
        assert_eq!(engine.state.goal().unwrap().status, GoalStatus::Paused);
    }

    #[test]
    fn deferred_task_polling_is_not_goal_progress() {
        let tmp = tempfile::tempdir().unwrap();
        let engine =
            crate::test_support::engine_builder::TestEngineBuilder::new(tmp.path()).build();
        let mut progress = TurnProgress {
            epoch: Some(("goal".into(), 1)),
            ..Default::default()
        };
        progress.batch(
            &engine,
            &[(
                "list".into(),
                "tool_execute".into(),
                serde_json::json!({"tool_name":"TaskList","arguments":{}}),
            )],
        );
        let output = [ContentBlock::Text {
            text: "1 task".into(),
        }];
        progress.observe(&engine, "list", "tool_execute", &output, false);
        assert!(progress.fingerprint().is_none());
        progress.observe(&engine, "another", "tool_execute", &output, false);
        assert!(progress.fingerprint().is_some());
    }

    #[test]
    fn changed_results_advance_but_reordered_calls_and_status_chatter_do_not() {
        let evidence = |results: &[(&str, &str, bool)]| {
            let mut progress = TurnProgress {
                epoch: Some(("goal".into(), 1)),
                ..Default::default()
            };
            for (name, text, failed) in results {
                if !failed {
                    progress.record_result(
                        "synthetic",
                        name,
                        &[ContentBlock::Text {
                            text: text.to_string(),
                        }],
                    );
                }
            }
            progress.fingerprint()
        };
        let one = evidence(&[("bash", "20 failures", false), ("read", "line", false)]);
        assert_eq!(
            one,
            evidence(&[
                ("read", "line", false),
                ("get_goal", "changed", false),
                ("bash", "20 failures", false)
            ])
        );
        assert_ne!(
            one,
            evidence(&[("bash", "5 failures", false), ("read", "line", false)])
        );
        assert_eq!(
            None,
            evidence(&[
                ("DiscoverSkills", "other wording", false),
                ("skill", "x", false),
                ("read", "failed", true)
            ])
        );
    }
}
