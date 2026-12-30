//! Verification is opt-in and applies only to the original workspace member.
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub struct TeamWorkspaceRule {
    pub node_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
}

impl TeamWorkspaceRule {
    pub fn valid(&self) -> bool {
        let clean = |text: &str, limit| {
            !text.is_empty()
                && text.trim() == text
                && text.len() <= limit
                && !text.chars().any(char::is_control)
        };
        super::valid_id(&self.node_id)
            && (self.file.is_some() || self.command.is_some())
            && self
                .command
                .as_deref()
                .is_none_or(|value| clean(value, 512))
            && self.file.as_deref().is_none_or(|value| {
                clean(value, 1024)
                    && !value.contains(':')
                    && value
                        .split(['/', '\\'])
                        .all(|part| !matches!(part, "" | ".." | "."))
            })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
pub enum TeamCheckStatus {
    Pending,
    Verified,
    FileMissing,
    FileChanged,
    CommandMissing,
    CommandFailed,
    Unverifiable,
}

impl TeamCheckStatus {
    pub fn recheckable(self) -> bool {
        matches!(
            self,
            Self::FileMissing | Self::FileChanged | Self::Unverifiable
        )
    }
    pub fn rejected(self) -> bool {
        !matches!(self, Self::Pending | Self::Verified)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rule_limits_are_bytes_and_workspace_relative() {
        let mut rule = TeamWorkspaceRule {
            node_id: "compile".into(),
            file: None,
            command: None,
        };
        assert!(!rule.valid());
        for path in [
            "../f",
            "a/../b",
            "/etc/file",
            "a/./b",
            "C:\\f",
            "a//b",
            "a\0f",
            "a/",
            "\\\\share\\x",
        ] {
            rule.file = Some(path.into());
            assert!(!rule.valid());
        }
        rule.file = Some("产品/图纸.pdf".into());
        rule.command = Some("x".repeat(512));
        assert!(rule.valid());
        rule.command = Some("文".repeat(171));
        assert!(!rule.valid());
    }
}
