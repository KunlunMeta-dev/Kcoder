//! Group gate commands use the registered matcher and a reject-only effect policy.
use crate::{
    HookCommand, HookEvent, HookInput, HookJSONOutput, HookMatcher, HookRegistry,
    execution::{collect_group_gate_output, hook_matches_if_rule, resolve_hook_template_value},
    matches_pattern,
};
use kcoder_tools::group_chat::WorkspaceIoScope;
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

const MAX_GATES: usize = 32;
const MAX_TIMEOUT_SECONDS: u64 = 5;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum GateDecision {
    Continue,
    Ask,
    Deny,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GatePolicyError;

impl std::fmt::Display for GatePolicyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("configured group gate cannot run in the strict command sandbox")
    }
}
impl std::error::Error for GatePolicyError {}

/// Read-only gate commands from the resolved, trusted HookRegistry. No other
/// hook lifecycle runs inside a group member call.
pub struct GatesOnly {
    matchers: Vec<(HookEvent, HookMatcher)>,
    cwd: PathBuf,
    scope: WorkspaceIoScope,
}

impl GatesOnly {
    pub fn prepare(
        registry: &HookRegistry,
        cwd: &Path,
        tool_names: &[String],
    ) -> Result<Option<Self>, GatePolicyError> {
        if registry.disabled {
            return Ok(None);
        }
        let matchers: Vec<_> = registry
            .settings_hooks
            .iter()
            .filter(|(event, matcher)| {
                is_gate(*event)
                    && tool_names.iter().any(|tool| {
                        matches_pattern(tool, matcher.matcher.as_deref().unwrap_or("*"))
                    })
            })
            .cloned()
            .collect();
        if matchers.is_empty() {
            return Ok(None);
        }
        if !cwd.is_absolute()
            || matchers
                .iter()
                .map(|(_, matcher)| matcher.hooks.len())
                .sum::<usize>()
                > MAX_GATES
        {
            return Err(GatePolicyError);
        }
        for (_, matcher) in &matchers {
            for hook in &matcher.hooks {
                let HookCommand::Command {
                    shell,
                    async_hook: false,
                    timeout,
                    ..
                } = hook
                else {
                    return Err(GatePolicyError);
                };
                if *timeout == 0 {
                    return Err(GatePolicyError);
                }
                let shell = supported_shell(shell).ok_or(GatePolicyError)?;
                let mut command = std::process::Command::new(shell);
                kcoder_tools::os_sandbox::configure_group_hook(&mut command, shell)
                    .map_err(|_| GatePolicyError)?;
            }
        }
        Ok(Some(Self {
            matchers,
            cwd: cwd.to_owned(),
            scope: WorkspaceIoScope::new(),
        }))
    }

    pub fn scope(&self) -> &WorkspaceIoScope {
        &self.scope
    }

    /// A tool without public gate data (including sealed submissions) is
    /// matched by name alone. A conditional gate on hidden fields refuses.
    pub async fn authorize(
        &self,
        name: &str,
        input: Option<&Value>,
        cancellation: &CancellationToken,
    ) -> bool {
        let decision = self
            .run(HookEvent::PreToolUse, name, input, cancellation)
            .await;
        if decision == GateDecision::Continue {
            return true;
        }
        if decision == GateDecision::Ask {
            // A group never waits for a human permission prompt. An
            // observation here cannot authorize the rejected action.
            let _ = self
                .run(HookEvent::PermissionRequest, name, input, cancellation)
                .await;
        }
        self.observe_denied(name, input, cancellation).await;
        false
    }

    pub async fn observe_denied(
        &self,
        name: &str,
        input: Option<&Value>,
        cancellation: &CancellationToken,
    ) {
        let _ = self
            .run(HookEvent::PermissionDenied, name, input, cancellation)
            .await;
    }

    async fn run(
        &self,
        event: HookEvent,
        name: &str,
        data: Option<&Value>,
        cancellation: &CancellationToken,
    ) -> GateDecision {
        let input = HookInput::new(event, name, data.cloned().unwrap_or(Value::Null)).with_extra(
            "cwd",
            Value::String(self.cwd.to_string_lossy().into_owned()),
        );
        let mut decision = GateDecision::Continue;
        for (_, matcher) in self.matchers.iter().filter(|(configured, matcher)| {
            *configured == event && matches_pattern(name, matcher.matcher.as_deref().unwrap_or("*"))
        }) {
            for hook in &matcher.hooks {
                if data.is_none()
                    && matches!(
                        hook,
                        HookCommand::Command {
                            if_rule: Some(_),
                            ..
                        }
                    )
                {
                    decision = GateDecision::Deny;
                    continue;
                }
                if !hook_matches_if_rule(&input, hook) {
                    continue;
                }
                let token = cancellation.child_token();
                let Ok(enrollment) = self.scope.track_group_effect(&token) else {
                    return GateDecision::Deny;
                };
                let _cancel_if_dropped = CancelOnDrop(token.clone());
                let hook = hook.clone();
                let input = input.clone();
                let cwd = self.cwd.clone();
                let runtime = matcher
                    .source
                    .as_ref()
                    .and_then(|source| source.runtime_guard.clone());
                let task = tokio::spawn(async move {
                    let _enrollment = enrollment;
                    let _runtime = runtime;
                    execute(hook, input, &cwd, &token).await
                });
                decision = decision.max(task.await.unwrap_or(GateDecision::Deny));
            }
        }
        decision
    }
}

impl Drop for GatesOnly {
    fn drop(&mut self) {
        self.scope.close();
    }
}

struct CancelOnDrop(CancellationToken);
impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

fn is_gate(event: HookEvent) -> bool {
    matches!(
        event,
        HookEvent::PreToolUse | HookEvent::PermissionRequest | HookEvent::PermissionDenied
    )
}

fn supported_shell(shell: &str) -> Option<&'static Path> {
    match shell {
        "bash" | "/bin/bash" | "/usr/bin/bash" => Some(Path::new("/bin/bash")),
        "sh" | "/bin/sh" | "/usr/bin/sh" => Some(Path::new("/bin/sh")),
        _ => None,
    }
}

async fn execute(
    hook: HookCommand,
    input: HookInput,
    cwd: &Path,
    cancellation: &CancellationToken,
) -> GateDecision {
    if cancellation.is_cancelled() {
        return GateDecision::Deny;
    }
    let HookCommand::Command {
        shell,
        command,
        timeout,
        async_hook: false,
        ..
    } = hook
    else {
        return GateDecision::Deny;
    };
    let Some(shell) = supported_shell(&shell) else {
        return GateDecision::Deny;
    };
    let Ok(json) = serde_json::to_string(&input) else {
        return GateDecision::Deny;
    };
    let Ok(rendered) = crate::command_template::render(
        &command,
        crate::command_template::CommandShell::Posix,
        |key| {
            key.map_or_else(
                || Some(json.clone()),
                |key| resolve_hook_template_value(&input, key, &json),
            )
        },
    ) else {
        return GateDecision::Deny;
    };

    let mut command = tokio::process::Command::new(shell);
    if shell.ends_with("bash") {
        command.args(["--noprofile", "--norc"]);
    }
    command
        .args(["-c", &rendered.command])
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .envs(rendered.environment)
        .env("KCODER_HOOK_EVENT", input.event.as_str())
        .env("KCODER_HOOK_QUERY", &input.query)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    if kcoder_tools::os_sandbox::configure_group_hook(command.as_std_mut(), shell).is_err() {
        return GateDecision::Deny;
    }
    let seconds = timeout.min(MAX_TIMEOUT_SECONDS);
    let deadline = Instant::now() + Duration::from_secs(seconds);
    let Ok(child) = command.spawn() else {
        return GateDecision::Deny;
    };
    let Ok((status, stdout, _)) =
        collect_group_gate_output(child, json.into_bytes(), deadline, seconds, cancellation).await
    else {
        return GateDecision::Deny;
    };
    if !status.success() {
        return GateDecision::Deny;
    }
    let Ok(stdout) = std::str::from_utf8(&stdout) else {
        return GateDecision::Deny;
    };
    if stdout.trim().is_empty() {
        return GateDecision::Continue;
    }
    let Ok(output) = serde_json::from_str::<HookJSONOutput>(stdout) else {
        return GateDecision::Deny;
    };
    if output.r#async == Some(true) {
        return GateDecision::Deny;
    }
    if output.r#continue == Some(false) {
        return GateDecision::Deny;
    }
    let top = match output.decision.as_deref() {
        None | Some("allow" | "approve") => GateDecision::Continue,
        Some("ask") => GateDecision::Ask,
        _ => GateDecision::Deny,
    };
    let specific = match output
        .hook_specific_output
        .as_ref()
        .and_then(|specific| specific.get("permissionDecision"))
    {
        None => GateDecision::Continue,
        Some(value) if value == "allow" => GateDecision::Continue,
        Some(value) if value == "ask" => GateDecision::Ask,
        Some(_) => GateDecision::Deny,
    };
    top.max(specific)
}

#[cfg(all(test, target_os = "linux", target_arch = "x86_64"))]
mod tests;
