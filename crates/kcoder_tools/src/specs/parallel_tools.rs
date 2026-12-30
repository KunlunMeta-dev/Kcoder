//! Spec parallel tools adapter behavior; domain operations remain in kcoder_specs.

use super::*;
use futures::{StreamExt, stream};
use kcoder_specs::parallel_draft::DraftTarget;
use tokio_util::sync::CancellationToken;

#[async_trait]
impl Tool for SpecParallelDraftTool {
    fn name(&self) -> String {
        "SpecParallelDraft".to_string()
    }

    fn description(&self) -> String {
        "Draft delta specs for distinct capability domains in an existing named change. This starts a background task with one subagent per domain. Each subagent drafts `.kcoder/specs/changes/<name>/specs/<domain>/spec.md`. Keep the returned task ID and wait for completion before reviewing the written deltas. Resolve overlaps and failed domains before validating the change."
            .to_string()
    }

    fn input_schema_is_stable(&self) -> bool {
        true
    }

    fn input_schema(&self) -> Value {
        schema_with_agent_turn_bounds::<SpecParallelDraftInput>()
    }

    fn is_destructive(&self) -> bool {
        true
    }

    fn is_concurrency_safe(&self, _input: &Value) -> bool {
        false
    }

    async fn call(&self, input: Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        let input: SpecParallelDraftInput = parse_input(&input)?;
        ctx.require_background_allowed()?;
        require_using_specs_skill(ctx)?;

        let cwd = ctx.state.cwd();
        let name = input.name;
        let change_name = name.clone();
        let (proposal, targets) = tokio::task::spawn_blocking(move || {
            kcoder_specs::parallel_draft::prepare_parallel_drafts(
                &cwd,
                &change_name,
                &input.domains,
            )
        })
        .await
        .map_err(|error| ToolError::Execution(error.to_string()))?
        .map_err(|error| ToolError::Execution(format!("cannot prepare spec drafts: {error:#}")))?;
        for target in &targets {
            ctx.check_allowed_write_path(Path::new(&target.relative_path))
                .map_err(ToolError::Execution)?;
        }
        let runner = ctx
            .agent_runner
            .clone()
            .ok_or_else(|| ToolError::Execution("agent runner not available".into()))?;
        // The coordinator is an ordinary cancellable job. Each actual worker is
        // admitted as a managed subagent, so a one-worker limit can make progress.
        let cap = ctx
            .max_concurrent_subagents
            .filter(|cap| *cap > 0)
            .unwrap_or(targets.len());
        let description = format!("parallel spec draft for {name} ({} domains)", targets.len());
        let cancel = tokio_util::sync::CancellationToken::new();
        let workers = cancel.clone();
        let max_turns = clamp_agent_max_turns(input.max_turns);
        let work = async move {
            let jobs = targets.into_iter().map(|target| {
                let prompt = format!(
                    "Draft the delta spec for {domain} in change {name}. Write only {path}. \
                     Read .kcoder/specs/specs/{domain}/spec.md if it exists. Use ADDED, MODIFIED, \
                     REMOVED or RENAMED Requirements sections and WHEN/THEN scenarios. \
                     Return a short summary after writing.\n\nProposal:\n{proposal}",
                    domain = target.domain,
                    path = target.relative_path
                );
                draft_domain(
                    runner.clone(),
                    target,
                    prompt,
                    max_turns,
                    workers.child_token(),
                )
            });
            let results = stream::iter(jobs).buffer_unordered(cap).collect().await;
            render_draft_results(results)
        };
        let id =
            ctx.spawn_cancellable_background(description, work, Arc::new(move || cancel.cancel()))?;
        Ok(ToolOutput::text(format!(
            "Started background parallel spec draft task {id}. It will run independently and the result will be incorporated automatically when it completes."
        )))
    }
}

async fn draft_domain(
    runner: Arc<dyn crate::AgentRunner>,
    target: DraftTarget,
    prompt: String,
    max_turns: usize,
    cancel: CancellationToken,
) -> (String, Result<String, String>) {
    let result = runner
        .run_spec_draft(prompt, max_turns, target.relative_path.clone(), cancel)
        .await
        .map_err(|error| error.to_string())
        .and_then(|summary| {
            target
                .verify()
                .map(|()| summary)
                .map_err(|error| format!("{error:#}"))
        });
    (target.domain, result)
}

fn render_draft_results(results: Vec<(String, Result<String, String>)>) -> ToolOutput {
    let failed = results.iter().any(|(_, result)| result.is_err());
    let text = results
        .into_iter()
        .map(|(domain, result)| {
            let summary = result.unwrap_or_else(|error| format!("Draft failed: {error}"));
            format!("## Domain: {domain}\n\n{summary}")
        })
        .collect::<Vec<_>>()
        .join("\n\n");
    if failed {
        ToolOutput::error(text)
    } else {
        ToolOutput::text(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{AgentError, AgentRunner, BackgroundJobSpawner};
    use futures::future::BoxFuture;
    use std::sync::{Mutex, RwLock};

    // Keep the coordinator owned by the test so it can check both admission and completion.
    #[derive(Default)]
    struct DraftJob(Mutex<Option<BoxFuture<'static, ToolOutput>>>);

    impl BackgroundJobSpawner for DraftJob {
        fn spawn(
            &self,
            _: String,
            work: BoxFuture<'static, ToolOutput>,
            _: Option<usize>,
        ) -> Result<String, crate::SpawnError> {
            assert!(self.0.lock().unwrap().replace(work).is_none());
            Ok("draft-job".into())
        }

        fn subscribe(
            &self,
        ) -> tokio::sync::broadcast::Receiver<crate::background::BackgroundJobEvent> {
            tokio::sync::broadcast::channel(1).1
        }

        fn abort(&self, _: &str) -> bool {
            false
        }
    }

    struct FakeWorker {
        workspace: PathBuf,
    }
    #[async_trait]
    impl AgentRunner for FakeWorker {
        async fn run_agent(&self, _: String, _: usize) -> Result<String, AgentError> {
            panic!("spec drafts must use a scoped worker")
        }
        async fn run_spec_draft(
            &self,
            _: String,
            _: usize,
            relative_path: String,
            _: CancellationToken,
        ) -> Result<String, AgentError> {
            let path = self.workspace.join(relative_path);
            let domain = path
                .parent()
                .unwrap()
                .file_name()
                .unwrap()
                .to_str()
                .unwrap();
            match domain {
                "error" => Err(AgentError::NotAvailable),
                "missing" => Ok("All done".into()),
                _ => {
                    fs::create_dir(path.parent().unwrap()).unwrap();
                    fs::write(path, "## ADDED Requirements\n\n### Requirement: Label\nThe label SHALL be readable.\n").unwrap();
                    Ok("Draft written".into())
                }
            }
        }
    }

    #[tokio::test]
    async fn spec_parallel_draft_requires_skills_and_completes_scoped_domain_files() {
        let temp = tempfile::tempdir().unwrap();
        kcoder_specs::init(temp.path()).unwrap();
        let change = kcoder_specs::new_change(temp.path(), "colors", None).unwrap();
        let job = Arc::new(DraftJob::default());
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path()))
            .with_agent_runner(Arc::new(FakeWorker {
                workspace: temp.path().to_owned(),
            }))
            .with_background_job_manager(job.clone());
        let input = serde_json::json!({"name":"colors","domains":["labels","palette"]});
        assert!(
            matches!(SpecParallelDraftTool.call(input.clone(), &ctx).await,
            Err(ToolError::Execution(message)) if message.contains("using-superpowers"))
        );

        let ctx = ctx.with_active_skills(Arc::new(RwLock::new(vec![
            "using-superpowers".into(),
            "using-specs".into(),
        ])));
        let restricted = ctx
            .clone()
            .with_allowed_write_paths(vec![".kcoder/specs/changes/colors/specs/labels".into()]);
        assert!(
            matches!(SpecParallelDraftTool.call(input.clone(), &restricted).await,
            Err(ToolError::Execution(message)) if message.contains("outside allowed_write_paths"))
        );
        assert!(job.0.lock().unwrap().is_none());

        let receipt = SpecParallelDraftTool.call(input, &ctx).await.unwrap();
        assert!(!receipt.is_error);
        assert!(matches!(receipt.content.as_slice(),
            [kcoder_types::ContentBlock::Text { text }] if text.contains("draft-job")));
        let work = job.0.lock().unwrap().take().unwrap();
        let completed = work.await;
        assert!(!completed.is_error);
        for domain in ["labels", "palette"] {
            let path = change.join("specs").join(domain).join("spec.md");
            assert!(
                fs::read_to_string(path)
                    .unwrap()
                    .contains("The label SHALL be readable.")
            );
            assert!(matches!(completed.content.as_slice(),
                [kcoder_types::ContentBlock::Text { text }] if text.contains(&format!("## Domain: {domain}"))));
        }
    }

    #[tokio::test]
    async fn parallel_draft_reports_each_domain_and_fails_on_missing_or_refused_work() {
        let temp = tempfile::tempdir().unwrap();
        kcoder_specs::init(temp.path()).unwrap();
        kcoder_specs::new_change(temp.path(), "colors", None).unwrap();
        let (_, targets) = kcoder_specs::parallel_draft::prepare_parallel_drafts(
            temp.path(),
            "colors",
            &["labels".into(), "error".into(), "missing".into()],
        )
        .unwrap();
        let worker = Arc::new(FakeWorker {
            workspace: temp.path().to_owned(),
        });
        let mut results = Vec::new();
        for target in targets {
            results.push(
                draft_domain(
                    worker.clone(),
                    target,
                    "draft".into(),
                    4,
                    CancellationToken::new(),
                )
                .await,
            );
        }
        assert!(results[0].1.is_ok());
        assert!(results[1].1.is_err() && results[2].1.is_err());
        assert!(!render_draft_results(vec![results[0].clone()]).is_error);
        assert!(render_draft_results(results).is_error);
    }
}
