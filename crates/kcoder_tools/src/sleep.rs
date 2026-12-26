use crate::{Tool, ToolContext, ToolError, ToolOutput, parse_input};
use async_trait::async_trait;
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::Value;
use tokio::time::Duration;
use tracing::debug;

/// Wait for a specified duration.
#[derive(Debug, Default)]
pub struct SleepTool;

#[derive(Debug, Deserialize, JsonSchema)]
pub struct SleepInput {
    /// How long to sleep in seconds (0 to 86400, bounded by the turn and tool budgets). Can be interrupted by the user at any time.
    pub duration_seconds: f64,
}

#[async_trait]
impl Tool for SleepTool {
    fn name(&self) -> String {
        "Sleep".to_string()
    }

    fn description(&self) -> String {
        r#"Pause for a duration without holding a shell process (prefer it over shell sleep). Use it when the user asks you to sleep or rest, when you have nothing to do, or for a timed wait. The user can interrupt it, and background task completion, failure or cancellation also wakes it. You may receive periodic check-ins; look for useful work before sleeping again. It runs concurrently with other tools. Waiting for a specific sub-agent's completion or reading a job's output are separate, more precise controls."#
            .to_string()
    }

    fn input_schema_is_stable(&self) -> bool {
        true
    }

    fn input_schema(&self) -> Value {
        crate::clean_schema(schemars::schema_for!(SleepInput))
    }

    fn is_read_only(&self) -> bool {
        true
    }

    fn is_concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    async fn call(&self, input: Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        if ctx.is_aborted() {
            return Ok(ToolOutput::text("Sleep interrupted after 0s"));
        }

        let input: SleepInput = parse_input(&input)?;
        let duration_seconds = input.duration_seconds;
        if !(0.0..=86400.0).contains(&duration_seconds) {
            return Ok(ToolOutput::error(
                "duration_seconds must be between 0 and 86400 seconds.",
            ));
        }
        let total_duration = Duration::from_secs_f64(duration_seconds);

        debug!("sleeping for {} seconds", duration_seconds);

        let background = ctx
            .background_job_manager
            .as_ref()
            .map(|manager| manager.subscribe());
        let start = tokio::time::Instant::now();
        let mut shortened = false;
        tokio::select! {
            _ = tokio::time::sleep(total_duration) => {}
            _ = ctx.shortened() => {
                // The user collapsed the remaining wait to a short grace period
                // so that finished background work still gets one last chance
                // to land before this tool reports back.
                shortened = true;
                let remaining = total_duration.saturating_sub(start.elapsed());
                tokio::time::sleep(remaining.min(Duration::from_millis(500))).await;
            }
            _ = background_finished(background) => {
                return Ok(ToolOutput::text(format!(
                    "Sleep ended after {}s: background work changed to a terminal state; inspect its result before waiting again.",
                    start.elapsed().as_secs_f64()
                )));
            }
            _ = ctx.cancelled() => {
                return Ok(ToolOutput::text(format!(
                    "Sleep interrupted after {}s",
                    start.elapsed().as_secs_f64()
                )));
            }
        }

        if shortened {
            return Ok(ToolOutput::text(format!(
                "Slept for {}s (user shortened the wait to 0.5s)",
                start.elapsed().as_secs_f64()
            )));
        }
        Ok(ToolOutput::text(format!("Slept for {}s", duration_seconds)))
    }
}

async fn background_finished(
    receiver: Option<tokio::sync::broadcast::Receiver<crate::background::BackgroundJobEvent>>,
) {
    let Some(mut receiver) = receiver else {
        return std::future::pending().await;
    };
    loop {
        match receiver.recv().await {
            Ok(event) if event.is_final() => return,
            Ok(_) => {}
            // A lost terminal event must not leave the caller waiting blindly.
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => return,
            Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                return std::future::pending().await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kcoder_state::AppState;
    use std::sync::Arc;
    use tokio_util::sync::CancellationToken;

    #[tokio::test]
    async fn background_failure_wakes_wait_without_waiting_for_duration() {
        let (sender, receiver) = tokio::sync::broadcast::channel(8);
        sender
            .send(crate::background::BackgroundJobEvent::Failed {
                id: "workflow-test".into(),
                error: "workflow_quota".into(),
                execution_metadata: Vec::new(),
            })
            .unwrap();
        tokio::time::timeout(
            Duration::from_millis(50),
            background_finished(Some(receiver)),
        )
        .await
        .expect("background failure must wake Sleep");
    }

    #[tokio::test]
    async fn sleep_wakes_promptly_when_turn_is_cancelled() {
        let tmp = tempfile::tempdir().unwrap();
        let token = CancellationToken::new();
        let ctx = ToolContext::new(AppState::new(tmp.path())).with_abort_token(token.clone());
        let trigger = token.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(5)).await;
            trigger.cancel();
        });

        let output = tokio::time::timeout(
            Duration::from_millis(50),
            SleepTool.call(serde_json::json!({"duration_seconds": 60.0}), &ctx),
        )
        .await
        .expect("cancelled sleep should wake without a polling interval")
        .unwrap();

        assert!(output.content.iter().any(|block| {
            matches!(block, kcoder_types::ContentBlock::Text { text } if text.contains("interrupted"))
        }));
    }

    #[tokio::test]
    async fn sleep_is_shortened_to_the_grace_period_by_user_signal() {
        let tmp = tempfile::tempdir().unwrap();
        let signal = Arc::new(tokio::sync::Notify::new());
        let ctx = ToolContext::new(AppState::new(tmp.path())).with_shorten_signal(signal.clone());
        let trigger = signal.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(5)).await;
            trigger.notify_waiters();
        });

        let start = std::time::Instant::now();
        let output = tokio::time::timeout(
            Duration::from_millis(1200),
            SleepTool.call(serde_json::json!({"duration_seconds": 60.0}), &ctx),
        )
        .await
        .expect("shortened sleep should return well before the requested duration")
        .unwrap();

        assert!(
            start.elapsed() < Duration::from_millis(1000),
            "sleep should collapse to the half-second grace period"
        );
        assert!(output.content.iter().any(|block| {
            matches!(block, kcoder_types::ContentBlock::Text { text } if text.contains("shortened"))
        }));
    }
}
