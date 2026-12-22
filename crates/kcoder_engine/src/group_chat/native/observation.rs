//! Fixed, content-free failure stages for the opt-in owned host diagnostics.
use std::{io::Write, sync::OnceLock};

#[derive(Clone, Copy)]
pub(super) enum Stage {
    CallRevoked,
    LifecycleChanged,
    PrefixBusy,
    PrefixUnconfirmed,
    PrefixUnavailable,
    ProjectionDenied,
    AuthorityDenied,
    ReserveDenied,
    StreamCurrentDenied,
    UsageFailed,
    FinishFailed,
    UsageSettlementFailed,
    AdmissionSettlementChanged,
}

impl Stage {
    fn label(self) -> &'static str {
        match self {
            Self::CallRevoked => "call_revoked",
            Self::LifecycleChanged => "lifecycle_changed",
            Self::PrefixBusy => "prefix_busy",
            Self::PrefixUnconfirmed => "prefix_unconfirmed",
            Self::PrefixUnavailable => "prefix_unavailable",
            Self::ProjectionDenied => "projection_denied",
            Self::AuthorityDenied => "authority_denied",
            Self::ReserveDenied => "reserve_denied",
            Self::StreamCurrentDenied => "stream_current_denied",
            Self::UsageFailed => "usage_failed",
            Self::FinishFailed => "finish_failed",
            Self::UsageSettlementFailed => "usage_settlement_failed",
            Self::AdmissionSettlementChanged => "admission_settlement_changed",
        }
    }
}

pub(super) fn failure(stage: Stage) {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    let enabled = *ENABLED.get_or_init(|| {
        std::env::var_os("KCODER_E2E_AUTH_OBSERVE").is_some_and(|value| value == "1")
    });
    if enabled {
        let _ = write_record(true, stage, std::io::stderr().lock());
    }
}

pub(super) fn prefix_failure(error: &anyhow::Error) {
    let busy = error.chain().any(|cause| {
        matches!(
            cause.downcast_ref::<kcoder_state::group_chat::GroupLogError>(),
            Some(kcoder_state::group_chat::GroupLogError::Busy)
        )
    });
    failure(if busy {
        Stage::PrefixBusy
    } else if error.to_string() == "group prefix is unconfirmed" {
        Stage::PrefixUnconfirmed
    } else {
        Stage::PrefixUnavailable
    });
}

fn write_record(enabled: bool, stage: Stage, mut writer: impl Write) -> std::io::Result<()> {
    if enabled {
        writeln!(
            writer,
            "{{\"event\":\"native_group_admission_failed\",\"stage\":\"{}\"}}",
            stage.label()
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failure_record_contains_only_its_fixed_stage() {
        for stage in [
            Stage::PrefixBusy,
            Stage::StreamCurrentDenied,
            Stage::UsageFailed,
        ] {
            let mut bytes = Vec::new();
            write_record(true, stage, &mut bytes).unwrap();
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
                serde_json::json!({"event": "native_group_admission_failed", "stage": stage.label()})
            );
        }
    }

    #[test]
    fn a_disabled_failure_observation_writes_nothing() {
        let mut bytes = Vec::new();
        write_record(false, Stage::UsageFailed, &mut bytes).unwrap();
        assert!(bytes.is_empty());
    }
}
