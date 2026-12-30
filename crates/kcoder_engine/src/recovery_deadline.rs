//! Absolute deadlines shared by all attempts of a logical Provider request.

use crate::EngineEvent;
use std::time::Duration;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

const FIRST_RESPONSE_ERROR: &str = "Provider first response deadline exceeded (recovery.provider.first_response_timeout_ms). No further request will be sent.";
const DEADLINE_ERROR: &str = "Provider recovery deadline exceeded (recovery.provider.total_timeout_ms); no further request will be sent.";

#[derive(Clone, Copy, Default)]
pub(super) struct RecoveryDeadline {
    started: bool,
    deadline: Option<Instant>,
    first_response: Option<Instant>,
}

impl RecoveryDeadline {
    pub(super) fn start(&mut self, timeout_ms: Option<u64>, first_response_ms: Option<u64>) {
        if !self.started {
            self.started = true;
            let now = Instant::now();
            let deadline = |ms| now + Duration::from_millis(ms);
            self.deadline = timeout_ms.map(deadline);
            self.first_response = first_response_ms
                .map(deadline)
                .filter(|first| self.deadline.is_none_or(|total| *first < total));
        }
    }

    pub(super) fn observe_output(&mut self) {
        self.first_response = None;
    }

    pub(super) fn is_active(self) -> bool {
        self.first_response.is_some() || self.deadline.is_some()
    }

    pub(super) fn error_message(self) -> &'static str {
        if self.first_response.is_some() {
            FIRST_RESPONSE_ERROR
        } else {
            DEADLINE_ERROR
        }
    }

    pub(super) fn error_event(self) -> EngineEvent {
        if self.first_response.is_none() {
            return EngineEvent::Error(self.error_message().into());
        }
        // The deadline is terminal. A missing response is not proof of non-dispatch.
        EngineEvent::ProviderFailed {
            message: self.error_message().into(),
            details: kcoder_types::ProviderFailureDetails {
                category: kcoder_types::ProviderFailureCategory::TimeoutError,
                recovery_action: kcoder_types::ProviderFailureRecoveryAction::DiagnoseOnly,
                http_status: None,
                request_body_bytes: None,
                context_preflight: None,
                retryable: false,
                resume_safe: false,
                retry_after_ms: None,
            },
        }
    }

    pub(super) async fn elapsed(self) {
        match self.first_response.or(self.deadline) {
            Some(deadline) => tokio::time::sleep_until(deadline).await,
            None => std::future::pending().await,
        }
    }

    pub(super) fn stop_event(self, cancel: &CancellationToken) -> Option<EngineEvent> {
        if cancel.is_cancelled() {
            Some(EngineEvent::StreamAborted {
                reason: "cancelled by user".into(),
            })
        } else if self
            .first_response
            .or(self.deadline)
            .is_some_and(|deadline| Instant::now() >= deadline)
        {
            Some(self.error_event())
        } else {
            None
        }
    }

    pub(super) async fn backoff(
        self,
        cancel: CancellationToken,
        delay: Duration,
    ) -> Option<EngineEvent> {
        if !self.is_active() {
            return if crate::retry_policy::sleep_or_cancel(cancel, delay).await {
                None
            } else {
                Some(EngineEvent::StreamAborted {
                    reason: "cancelled by user".into(),
                })
            };
        }
        tokio::select! {
            biased;
            _ = cancel.cancelled() => {},
            _ = self.elapsed() => {},
            _ = tokio::time::sleep(delay) => {},
        }
        self.stop_event(&cancel)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logical_request_samples_disabled_timeout_only_once() {
        let mut deadline = RecoveryDeadline::default();
        deadline.start(None, None);
        deadline.start(Some(1), Some(2));
        assert!(!deadline.is_active());
    }

    #[test]
    fn logical_request_never_rebases_enabled_timeout() {
        let mut deadline = RecoveryDeadline::default();
        deadline.start(Some(1), Some(2));
        let original = deadline.deadline;
        deadline.start(Some(86_400_000), None);
        deadline.start(None, None);
        assert_eq!(deadline.deadline, original);
    }
}
