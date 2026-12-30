//! First-frame observations are bounded feedback, never content or business verification.
use super::*;
use kcoder_state::widgets::WidgetStore;
use kcoder_types::widgets::{WidgetRef, WidgetRenderObservation, WidgetRenderStatus};

const RENDER_OBSERVATION_WINDOW: Duration = Duration::from_secs(3);
const RENDER_OBSERVATION_POLL: Duration = Duration::from_millis(50);

impl QueryEngine {
    pub(super) fn widget_render_reference(&self, output: &ToolOutput) -> Option<WidgetRef> {
        if !self.inline_widgets_enabled() {
            return None;
        }
        output
            .execution_metadata
            .iter()
            .find_map(|metadata| match metadata {
                kcoder_tools::ToolExecutionMetadata::Widget(reference)
                    if reference.identity.thread_id == self.state.session_id() =>
                {
                    Some(reference.clone())
                }
                _ => None,
            })
    }

    pub(super) async fn append_widget_render_feedback(
        &self,
        widgets: Vec<(usize, WidgetRef)>,
        tool_results: &mut [Option<ContentBlock>],
        repairs_remaining: &mut u8,
    ) {
        if widgets.is_empty() {
            return;
        }
        let Some(project) = self.state.session_artifact_project_dir() else {
            return;
        };
        let thread_id = self.state.session_id();
        let directory = kcoder_state::session_dir_path(&project, &thread_id);
        let widgets = Arc::new(widgets);
        let observations = observe_widget_batch(
            directory,
            thread_id,
            Arc::clone(&widgets),
            &self.cancel_token(),
        )
        .await;
        // Repair slots retain their original tool completion order.
        for ((index, reference), observation) in widgets.iter().zip(observations) {
            if let Some(ContentBlock::ToolResult { content, .. }) = &mut tool_results[*index] {
                content.push(ContentBlock::Text {
                    text: observation_feedback(reference, observation, repairs_remaining)
                        .to_string(),
                });
            }
        }
    }
}

async fn observe_widget_batch(
    directory: PathBuf,
    thread_id: String,
    widgets: Arc<Vec<(usize, WidgetRef)>>,
    cancel: &CancellationToken,
) -> Vec<Option<WidgetRenderObservation>> {
    let mut results = vec![None; widgets.len()];
    let mut pending = (0..widgets.len()).collect::<Vec<_>>();
    let wait = async {
        while !pending.is_empty() {
            let directory = directory.clone();
            let thread_id = thread_id.clone();
            let probe_widgets = Arc::clone(&widgets);
            let indices = std::mem::take(&mut pending);
            let probes = tokio::task::spawn_blocking(move || {
                let store = WidgetStore::open_existing(&directory, &thread_id)?;
                let observations = indices
                    .into_iter()
                    .map(|index| {
                        let result = match &store {
                            Some(store) => store.render_observation(&probe_widgets[index].1),
                            None => Ok(None),
                        };
                        (index, result)
                    })
                    .collect::<Vec<_>>();
                Ok::<_, anyhow::Error>(observations)
            })
            .await;
            let Ok(Ok(probes)) = probes else {
                return;
            };
            for (index, result) in probes {
                match result {
                    Ok(Some(observation))
                        if observation.observed_at_ms >= widgets[index].1.created_at_ms =>
                    {
                        results[index] = Some(observation);
                    }
                    Ok(_) => pending.push(index),
                    Err(_) => {}
                }
            }
            if !pending.is_empty() {
                tokio::time::sleep(RENDER_OBSERVATION_POLL).await;
            }
        }
    };
    tokio::select! {
        biased;
        _ = cancel.cancelled() => {},
        _ = tokio::time::timeout(RENDER_OBSERVATION_WINDOW, wait) => {},
    }
    results
}

fn observation_feedback(
    reference: &WidgetRef,
    observation: Option<WidgetRenderObservation>,
    repairs_remaining: &mut u8,
) -> Value {
    let mut feedback = serde_json::json!({"widget_id":reference.widget_id,"revision":reference.revision,
        "render_status":"unconfirmed","note":"No current client rendering observation was received. Do not claim visually verified. Keep the accessible summary; do not regenerate merely because a client was offline or offscreen."});
    if let Some(observation) = observation {
        match observation.status {
            WidgetRenderStatus::Rendered => {
                feedback["render_status"] = serde_json::json!("rendered");
                feedback["note"] = serde_json::json!(
                    "Client first-frame observation only. Verify data, calculations and external outcomes separately."
                );
            }
            WidgetRenderStatus::Failed => {
                let permitted = *repairs_remaining > 0;
                *repairs_remaining = repairs_remaining.saturating_sub(1);
                feedback["render_status"] = serde_json::json!("failed");
                feedback["error_code"] = serde_json::json!(observation.error_code);
                feedback["repair_allowed"] = serde_json::json!(permitted);
                feedback["repairs_remaining"] = serde_json::json!(*repairs_remaining);
                feedback["note"] = serde_json::json!(if permitted {
                    "Repair only this widget using its ID and expected_revision. Preserve older revisions. Never replay external operations to recreate a view."
                } else {
                    "The current task's two automatic rendering repairs are exhausted. Do not regenerate again automatically. Explain the rendering limitation and preserve the accessible summary."
                });
            }
        }
    }
    feedback
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{
        engine_builder::TestEngineBuilder, events::simple_text_events,
        providers::SequentialEventsProvider,
    };
    use kcoder_types::widgets::WidgetTurnBinding;

    #[tokio::test(start_paused = true)]
    async fn one_batch_projects_every_widget_before_waiting_for_render_receipts() {
        let root = tempfile::tempdir().unwrap();
        let workspace = dunce::canonicalize(root.path()).unwrap();
        let mut calls = Vec::new();
        for index in 0..3 {
            calls.push(StreamEvent::ContentBlockStart {
                index,
                content_block: ContentBlock::ToolUse {
                    id: format!("widget-{index}"),
                    name: "show_widget".into(),
                    input: serde_json::json!({
                        "title":format!("Fixture {index}"),
                        "summary":"A local fixture",
                        "format":"svg",
                        "widget_code":"<svg><text>fixture</text></svg>"
                    }),
                },
            });
            calls.push(StreamEvent::ContentBlockStop { index });
        }
        calls.push(StreamEvent::MessageStop);
        let (provider, requests) =
            SequentialEventsProvider::new(vec![calls, simple_text_events("done")]);
        let engine = TestEngineBuilder::new(&workspace)
            .provider(Arc::new(provider))
            .build_with_profile_directory();
        let thread_id = engine.state.session_id();
        let project = workspace.join("sessions");
        let directory = kcoder_state::session_dir_path(&project, &thread_id);
        engine
            .state
            .with_session_artifact_project_dir(project, &thread_id);
        engine
            .state
            .add_message(Message::user_text("Render three fixtures"));
        let engine = engine
            .with_studio_work_mode(Some(kcoder_types::StudioWorkMode::Kworker))
            .with_client_presentation(Some(kcoder_types::ClientPresentationV1 {
                version: 1,
                studio_work_mode: Some(kcoder_types::StudioWorkMode::Kworker),
                inline_widgets: true,
                isolated_widgets: false,
            }))
            .with_widget_tool(kcoder_tools::ShowWidgetTool::new(WidgetTurnBinding {
                thread_id: thread_id.clone(),
                turn_id: "fixture-turn".into(),
                attempt_id: "fixture-attempt".into(),
            }));
        let mut stream = engine.run_turn_stream(&kcoder_permissions::AutoAllowPrompt);
        let mut projected = Vec::new();
        while let Some(event) = stream.next().await {
            match event {
                EngineEvent::ToolResult { id, output, .. } => {
                    let reference = engine.widget_render_reference(&output).unwrap();
                    projected.push(tokio::time::Instant::now());
                    if id == "widget-2" {
                        let store = WidgetStore::open_existing(&directory, &thread_id)
                            .unwrap()
                            .unwrap();
                        store
                            .record_render_observation(
                                &reference,
                                WidgetRenderStatus::Failed,
                                Some("render_failed".into()),
                            )
                            .unwrap();
                    }
                }
                EngineEvent::Error(error) => panic!("widget fixture failed: {error}"),
                _ => {}
            }
        }
        assert_eq!(projected.len(), 3);
        assert!(projected[2] - projected[0] < RENDER_OBSERVATION_WINDOW);
        let elapsed = projected[0].elapsed();
        assert!(
            (RENDER_OBSERVATION_WINDOW..RENDER_OBSERVATION_WINDOW + RENDER_OBSERVATION_POLL)
                .contains(&elapsed),
            "three fixtures spent {elapsed:?} waiting on a single observation window"
        );
        assert_eq!(*requests.lock().unwrap(), 2);

        let messages = engine.state.messages();
        let mut statuses = Vec::new();
        for message in &messages {
            let Message::User { content, .. } = message else {
                continue;
            };
            for block in content {
                let ContentBlock::ToolResult { content, .. } = block else {
                    continue;
                };
                let Some(ContentBlock::Text { text }) = content.last() else {
                    continue;
                };
                let feedback: Value = serde_json::from_str(text).unwrap();
                statuses.push(feedback["render_status"].as_str().unwrap().to_owned());
            }
        }
        assert_eq!(statuses, ["unconfirmed", "unconfirmed", "failed"]);
    }

    #[test]
    fn unknown_is_not_success_and_only_two_explicit_failures_offer_a_repair() {
        let reference: WidgetRef = serde_json::from_value(serde_json::json!({
            "widgetId":"fixture","threadId":"thread","turnId":"turn","attemptId":"attempt","toolCallId":"call",
            "revision":1,"title":"Chart","summary":"One value","format":"svg","executionMode":"managed",
            "libraries":[],"sha256":"fixture","bytes":1,"createdAtMs":1
        })).unwrap();
        let mut budget = 2;
        assert_eq!(
            observation_feedback(&reference, None, &mut budget)["render_status"],
            "unconfirmed"
        );
        assert_eq!(budget, 2);
        for expected in [true, true, false] {
            let feedback = observation_feedback(
                &reference,
                Some(WidgetRenderObservation {
                    status: WidgetRenderStatus::Failed,
                    error_code: Some("render_failed".into()),
                    observed_at_ms: 2,
                }),
                &mut budget,
            );
            assert_eq!(feedback["repair_allowed"], expected);
        }
        assert_eq!(budget, 0);
        assert_eq!(
            observation_feedback(
                &reference,
                Some(WidgetRenderObservation {
                    status: WidgetRenderStatus::Rendered,
                    error_code: None,
                    observed_at_ms: 3,
                }),
                &mut budget
            )["render_status"],
            "rendered"
        );
    }
}
