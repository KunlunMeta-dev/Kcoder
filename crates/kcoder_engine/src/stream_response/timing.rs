//! Timing diagnostics use only stable attempt metadata.

use std::time::Instant;

/// Timings cover the shared dispatch path, including deferred and external tools.
/// Queueing starts when the complete batch is ready, after model argument generation.
pub(super) fn trace_tool_latency(
    tool: &str,
    timing: Option<(Instant, Instant, Instant)>,
    outcome: &str,
) {
    if let Some((queued, started, result)) = timing {
        tracing::debug!(
            target: "kcoder::tool_timing",
            tool,
            outcome,
            queue_us = started.duration_since(queued).as_micros() as u64,
            dispatch_us = result.duration_since(started).as_micros() as u64,
            result_us = result.elapsed().as_micros() as u64,
            "tool dispatch completed"
        );
    }
}

pub(super) fn trace_model_latency(
    stage: &str,
    identity: Option<&kcoder_types::TurnAttemptIdentity>,
    attempt: usize,
) {
    tracing::debug!(
        "{}",
        serde_json::json!({
            "event": "model_latency", "stage": stage,
            "atMs": chrono::Utc::now().timestamp_millis(),
            "identity": identity, "apiAttempt": attempt
        })
    );
}

pub(super) fn trace_desktop_model(
    phase: &'static str,
    identity: &kcoder_types::TurnAttemptIdentity,
    provider_attempt: usize,
    elapsed_ms: u64,
) {
    tracing::info!(
        target: "kcoder::desktop_timing",
        phase, attempt_id = %identity.attempt_id, host_pid = std::process::id(),
        provider_attempt, elapsed_ms,
        "desktop provider timing"
    );
}
