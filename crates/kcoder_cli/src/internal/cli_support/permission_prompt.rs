use kcoder_config::PermissionMode;
use kcoder_permissions::{PermissionPrompt, PermissionResponse};

/// Permission policy shared by noninteractive CLI and app-server turns.
pub struct HeadlessPermissionPrompt {
    mode: PermissionMode,
}

impl HeadlessPermissionPrompt {
    pub fn new(mode: PermissionMode) -> Self {
        Self { mode }
    }
}

#[async_trait::async_trait]
impl PermissionPrompt for HeadlessPermissionPrompt {
    async fn ask(
        &self,
        tool_name: &str,
        _description: String,
        _input: &serde_json::Value,
    ) -> PermissionResponse {
        // The policy evaluator has already allowed eligible reads and edits.
        // A request reaching this prompt still needs a user's decision.
        match self.mode {
            PermissionMode::Bypass | PermissionMode::Yolo => PermissionResponse::AllowOnce,
            PermissionMode::Ask
            | PermissionMode::DontAsk
            | PermissionMode::Auto
            | PermissionMode::AcceptEdits => {
                eprintln!(
                    "\n[Permission required in headless mode: {} — denied]",
                    tool_name
                );
                PermissionResponse::DenyOnce
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn headless_unresolved_approval_never_becomes_silent_consent() {
        for mode in [
            PermissionMode::Ask,
            PermissionMode::Auto,
            PermissionMode::AcceptEdits,
            PermissionMode::DontAsk,
            PermissionMode::Yolo,
            PermissionMode::Bypass,
        ] {
            let response = HeadlessPermissionPrompt::new(mode)
                .ask(
                    "powershell",
                    "Delete a file".into(),
                    &serde_json::json!({"command":"Remove-Item example.txt"}),
                )
                .await;
            assert_eq!(
                response,
                if mode.bypasses_prompts() {
                    PermissionResponse::AllowOnce
                } else {
                    PermissionResponse::DenyOnce
                },
                "{mode:?}"
            );
        }
    }
}
