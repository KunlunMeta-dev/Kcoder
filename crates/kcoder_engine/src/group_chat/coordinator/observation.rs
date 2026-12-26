//! Opt-in, content-free timings for the owned Windows host diagnostics.
use std::{collections::BTreeMap, io::Write, sync::OnceLock, time::Instant};

#[derive(Clone, Copy)]
pub(super) enum Kind {
    Actor,
    Driver,
}

#[derive(Clone, Copy)]
pub(super) enum Stage {
    Owner,
    Commands,
    Baseline,
    Driver,
    Publish,
    Lease,
    Refresh,
    Control,
    Settle,
    Record,
    Answer,
    Progress,
}

impl Stage {
    fn label(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Commands => "commands",
            Self::Baseline => "baseline",
            Self::Driver => "driver",
            Self::Publish => "publish",
            Self::Lease => "lease",
            Self::Refresh => "refresh",
            Self::Control => "control",
            Self::Settle => "settle",
            Self::Record => "record",
            Self::Answer => "answer",
            Self::Progress => "progress",
        }
    }
}

struct Clock {
    kind: Kind,
    started: Instant,
    changed: Instant,
    stage: Stage,
    sections: BTreeMap<&'static str, u64>,
}

pub(super) struct Observation(Option<Clock>);

impl Observation {
    pub(super) fn new(kind: Kind, stage: Stage) -> Self {
        static ENABLED: OnceLock<bool> = OnceLock::new();
        let enabled = *ENABLED.get_or_init(|| {
            std::env::var_os("KCODER_E2E_AUTH_OBSERVE").is_some_and(|value| value == "1")
        });
        Self(enabled.then(|| {
            let now = Instant::now();
            Clock {
                kind,
                started: now,
                changed: now,
                stage,
                sections: BTreeMap::new(),
            }
        }))
    }

    pub(super) fn stage(&mut self, next: Stage) {
        if let Some(clock) = &mut self.0 {
            clock.stage_at(next, Instant::now());
        }
    }

    fn finish_at(&mut self, now: Instant) -> Option<serde_json::Value> {
        let mut clock = self.0.take()?;
        clock.stage_at(clock.stage, now);
        Some(serde_json::json!({
            "event": "native_group_work_observed",
            "kind": match clock.kind { Kind::Actor => "actor", Kind::Driver => "driver" },
            "elapsedMs": millis(now.saturating_duration_since(clock.started)),
            "sections": clock.sections,
        }))
    }
}

impl Clock {
    fn stage_at(&mut self, next: Stage, now: Instant) {
        let elapsed = millis(now.saturating_duration_since(self.changed));
        let section = self.sections.entry(self.stage.label()).or_default();
        *section = section.saturating_add(elapsed);
        self.stage = next;
        self.changed = now;
    }
}

fn millis(duration: std::time::Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

impl Drop for Observation {
    fn drop(&mut self) {
        if self.0.is_some()
            && let Some(value) = self.finish_at(Instant::now())
        {
            // A closed diagnostic pipe cannot alter the room's result or cleanup.
            let _ = writeln!(std::io::stderr().lock(), "{value}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn timings_have_fixed_sections_and_no_room_or_request_content() {
        let now = Instant::now();
        let mut observation = Observation(Some(Clock {
            kind: Kind::Driver,
            started: now,
            changed: now,
            stage: Stage::Lease,
            sections: BTreeMap::new(),
        }));
        observation
            .0
            .as_mut()
            .unwrap()
            .stage_at(Stage::Refresh, now + Duration::from_millis(3));
        observation
            .0
            .as_mut()
            .unwrap()
            .stage_at(Stage::Settle, now + Duration::from_millis(7));
        let value = observation
            .finish_at(now + Duration::from_millis(12))
            .unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "event": "native_group_work_observed", "kind": "driver", "elapsedMs": 12,
                "sections": { "lease": 3, "refresh": 4, "settle": 5 },
            })
        );
        assert!(observation.finish_at(now).is_none());
    }

    #[test]
    fn disabled_observation_has_no_clock_or_output() {
        let mut observation = Observation(None);
        observation.stage(Stage::Owner);
        assert!(observation.finish_at(Instant::now()).is_none());
    }
}
