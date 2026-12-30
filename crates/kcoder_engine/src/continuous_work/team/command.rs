//! One turn's actual foreground shell invocations. Never infer an execution
//! from a model's proposed input, a hook message, or the process stdout.
use kcoder_tools::{BashTool, PowerShellTool, Tool, ToolExecutionMetadata, ToolOutput};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    any::TypeId,
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

#[derive(Default)]
pub(crate) struct Commands(Mutex<BTreeMap<String, Option<[u8; 32]>>>);

impl Commands {
    pub(crate) fn observe(&self, id: &str, tool: &dyn Tool, input: &Value, output: &ToolOutput) {
        if ![TypeId::of::<BashTool>(), TypeId::of::<PowerShellTool>()].contains(&tool.type_id())
            || id.is_empty()
            || id.len() > 512
        {
            return;
        }
        let mut processes = output
            .execution_metadata
            .iter()
            .filter(|item| matches!(item, ToolExecutionMetadata::Process { .. }));
        let hash = input
            .get("command")
            .and_then(Value::as_str)
            .filter(|_| {
                matches!(
                    input.get("run_in_background"),
                    None | Some(Value::Bool(false) | Value::Null)
                ) && processes.next().is_some()
                    && processes.next().is_none()
            })
            .map(|command| Sha256::digest(command.as_bytes()).into());
        if let Ok(mut seen) = self.0.lock() {
            // Duplicated call IDs cannot attest either execution.
            if let Some(prior) = seen.get_mut(id) {
                *prior = None;
            } else if seen.len() < 128 {
                seen.insert(id.to_owned(), hash);
            }
        }
    }

    fn digest(&self, id: &str) -> Option<[u8; 32]> {
        self.0.lock().ok()?.get(id).copied().flatten()
    }
}

impl crate::QueryEngine {
    /// Install on the clone for one native workspace member only.
    pub fn with_team_command_capture(mut self) -> Self {
        self.team_commands = Some(Arc::new(Commands::default()));
        self
    }

    pub fn team_command_digest(&self, id: &str) -> Option<[u8; 32]> {
        self.team_commands.as_ref()?.digest(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_unique_native_foreground_processes_bind_effective_commands() {
        let commands = Commands::default();
        let proposed = json!({"command":"exit 8"});
        let approved = json!({"command":"exit 0"});
        let mut output = ToolOutput::text("exit_code: 0");
        commands.observe("no-exit", &BashTool, &approved, &output);
        assert_eq!(commands.digest("no-exit"), None);
        output
            .execution_metadata
            .push(ToolExecutionMetadata::Process {
                exit_code: Some(0),
                signal: None,
                cwd: ".".into(),
            });
        commands.observe("changed", &BashTool, &approved, &output);
        let digest = commands.digest("changed").unwrap();
        assert_eq!(digest.as_slice(), Sha256::digest(b"exit 0").as_slice());
        assert_ne!(
            digest.as_slice(),
            Sha256::digest(proposed["command"].as_str().unwrap()).as_slice()
        );
        commands.observe("changed", &BashTool, &approved, &output);
        assert_eq!(commands.digest("changed"), None);
        commands.observe(
            "background",
            &PowerShellTool,
            &json!({"command":"exit 0","run_in_background":true}),
            &output,
        );
        assert_eq!(commands.digest("background"), None);
    }
}
