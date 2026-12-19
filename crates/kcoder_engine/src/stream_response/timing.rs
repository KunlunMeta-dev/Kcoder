//! Timing diagnostics use only stable attempt metadata.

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
