//! User-selected model tool surfaces, frozen when a Studio session is created.
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(deny_unknown_fields)]
pub struct StudioToolSelections {
    /// None preserves the host's existing mode defaults; an empty list selects no tools.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kcoder: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kworker: Option<Vec<String>>,
    /// Opt an explicit KCoder list into on-demand built-in definitions.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub kcoder_defer_builtins: bool,
    /// Opt an explicit KWorker list into on-demand built-in definitions.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub kworker_defer_builtins: bool,
}

impl StudioToolSelections {
    /// Default lists allow on-demand loading. Legacy explicit lists remain direct.
    /// The host still applies its profile, route availability and permission checks.
    pub fn defers_builtins(&self, mode: crate::StudioWorkMode) -> bool {
        match mode {
            crate::StudioWorkMode::Kcoder => self.kcoder.is_none() || self.kcoder_defer_builtins,
            crate::StudioWorkMode::Kworker => self.kworker.is_none() || self.kworker_defer_builtins,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::StudioWorkMode::{Kcoder, Kworker};
    use serde_json::json;

    #[test]
    fn implicit_lists_follow_defaults_but_legacy_explicit_lists_stay_direct() {
        let defaults = StudioToolSelections::default();
        assert!(defaults.defers_builtins(Kcoder));
        assert!(defaults.defers_builtins(Kworker));
        assert_eq!(serde_json::to_value(defaults).unwrap(), json!({}));

        let legacy = json!({"kcoder":["Config"], "kworker":[]});
        let mut current: StudioToolSelections = serde_json::from_value(legacy.clone()).unwrap();
        assert!(!current.defers_builtins(Kcoder));
        assert!(!current.defers_builtins(Kworker));
        assert_eq!(serde_json::to_value(&current).unwrap(), legacy);
        current.kworker_defer_builtins = true;
        assert!(!current.defers_builtins(Kcoder));
        assert!(current.defers_builtins(Kworker));
        let saved = serde_json::to_value(&current).unwrap();
        assert_eq!(saved["kworker_defer_builtins"], true);
        assert!(saved.get("kcoder_defer_builtins").is_none());
        assert_eq!(
            serde_json::from_value::<StudioToolSelections>(saved).unwrap(),
            current
        );
    }
}
