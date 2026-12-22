//! Timing-only diagnostics for a host's authorized desktop worker startup.
use std::time::Instant;

pub struct DesktopStartupPhase<'a> {
    name: &'static str,
    attempt_id: Option<&'a str>,
    started: Instant,
    finished: bool,
}

impl<'a> DesktopStartupPhase<'a> {
    pub fn begin(name: &'static str, attempt_id: Option<&'a str>) -> Self {
        Self {
            name,
            attempt_id,
            started: Instant::now(),
            finished: false,
        }
    }

    pub fn finish(mut self, succeeded: bool) {
        self.record(if succeeded { "ok" } else { "failed" });
        self.finished = true;
    }

    fn record(&self, outcome: &'static str) {
        tracing::info!(
            target: "kcoder::desktop_timing",
            phase = self.name,
            outcome,
            attempt_id = self.attempt_id.unwrap_or_default(),
            host_pid = std::process::id(),
            elapsed_ms = self.started.elapsed().as_millis() as u64,
            "desktop startup timing"
        );
    }
}

impl Drop for DesktopStartupPhase<'_> {
    fn drop(&mut self) {
        if !self.finished {
            self.record("cancelled");
        }
    }
}
