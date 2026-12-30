use crate::background::{
    ForegroundWaitOutcome, ManagedForegroundJob, wait_for_foreground_completion,
    wait_with_foreground_budget,
};
use crate::process::{
    LiveOutputCapture, OutputLimits, OutputStream, background_started_output,
    background_started_output_after_foreground_budget, format_process_output,
    isolated_process_environment, join_output_pipe, read_powershell_pipe as read_output_pipe,
    redact_command_for_log,
};
use crate::{
    Tool, ToolContext, ToolDescriptionContext, ToolError, ToolOutput, ToolPermissionMode,
    parse_input,
};
use async_trait::async_trait;
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::Value;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::Stdio;
#[cfg(windows)]
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::process::Command;
use tokio::time::{Duration, timeout};
use tokio_util::sync::CancellationToken;
use tracing::debug;

/// Execute a PowerShell command on Windows.
#[derive(Debug, Default)]
pub struct PowerShellTool;

const DEFAULT_TIMEOUT_MS: u64 = kcoder_config::DEFAULT_SHELL_TIMEOUT_MS;

#[derive(Debug, Deserialize, JsonSchema)]
pub struct PowerShellInput {
    /// Raw PowerShell command or script. Quote paths with spaces.
    pub command: String,
    /// Short purpose for logs and task summaries.
    pub description: Option<String>,
    /// Positive total lifetime in milliseconds. Omit for the session default.
    #[serde(default = "default_timeout_ms")]
    pub timeout: u64,
    /// Run as a managed background task. Keep the command in foreground form.
    #[serde(default)]
    pub run_in_background: Option<bool>,
}

fn default_timeout_ms() -> u64 {
    timeout_from_env("BASH_DEFAULT_TIMEOUT_MS").unwrap_or(DEFAULT_TIMEOUT_MS)
}

fn timeout_from_env(name: &str) -> Option<u64> {
    std::env::var(name)
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0)
}

fn detect_powershell() -> Option<&'static str> {
    #[cfg(windows)]
    {
        Some(system_powershell().unwrap_or("powershell"))
    }
    #[cfg(not(windows))]
    None
}

#[cfg(any(windows, test))]
mod inspection;

#[cfg(windows)]
fn system_powershell() -> Option<&'static str> {
    use std::os::windows::ffi::OsStringExt;
    use std::sync::OnceLock;
    use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;

    static SYSTEM_POWERSHELL: OnceLock<Option<String>> = OnceLock::new();
    SYSTEM_POWERSHELL
        .get_or_init(|| {
            let mut directory = [0u16; 32768];
            // SAFETY: directory is a writable UTF-16 buffer of the provided capacity.
            let length =
                unsafe { GetSystemDirectoryW(directory.as_mut_ptr(), directory.len() as u32) }
                    as usize;
            if length == 0 || length >= directory.len() {
                return None;
            }
            let home = PathBuf::from(OsString::from_wide(&directory[..length]))
                .join("WindowsPowerShell/v1.0");
            let executable = home.join("powershell.exe");
            (executable.is_file() && home.join("Modules").is_dir())
                .then(|| executable.into_os_string().into_string().ok())
                .flatten()
        })
        .as_deref()
}

fn system_inspection(command: &str, run_in_background: bool) -> Option<(&'static str, String)> {
    #[cfg(windows)]
    if !run_in_background {
        let command = inspection::system_inspection_command(command)?;
        return Some((system_powershell()?, command));
    }
    let _ = (command, run_in_background);
    None
}

/// Classify only the literal inspection that this tool runs with system cmdlets.
/// This has no effect on shell permission decisions or concurrent execution.
pub fn can_skip_workspace_capture(input: &Value) -> bool {
    input.as_object().is_some_and(|fields| {
        fields.keys().all(|key| {
            matches!(
                key.as_str(),
                "command" | "description" | "timeout" | "run_in_background"
            )
        }) && matches!(
            fields.get("run_in_background"),
            None | Some(Value::Null | Value::Bool(false))
        ) && fields
            .get("command")
            .and_then(Value::as_str)
            .and_then(|command| system_inspection(command, false))
            .is_some()
    })
}

#[async_trait]
impl Tool for PowerShellTool {
    fn name(&self) -> String {
        "PowerShell".to_string()
    }

    fn description(&self) -> String {
        "Each Windows PowerShell call starts in session cwd. Set-Location affects only this call. \
         Prefer specialized file tools. Check $LASTEXITCODE immediately after native commands. Process \
         lifecycle is scoped to the current session. Servers/watchers require run_in_background=true and \
         an explicit total lifetime timeout. Avoid Start-Job and Start-Sleep. "
            .to_string()
            + &crate::bash::managed_process_evidence_rule(
                "the Windows process state and child-process ownership",
            )
    }

    async fn description_for_model(
        &self,
        _input: Option<&Value>,
        ctx: &ToolDescriptionContext,
    ) -> String {
        let mut description = self.description();
        if matches!(
            ctx.permission_mode,
            ToolPermissionMode::Bypass | ToolPermissionMode::Yolo
        ) {
            description.push_str(
                " This mode bypasses normal approval prompts including sandbox escalation. Explicit denies and user scope still apply.",
            );
        }
        if ctx.is_non_interactive {
            description.push_str(
                " In non-interactive/headless mode never wait for terminal input, editors, pagers or prompts.",
            );
        }
        description
    }

    fn input_schema_is_stable(&self) -> bool {
        true
    }

    fn input_schema(&self) -> Value {
        crate::bash::shell_input_schema(schemars::schema_for!(PowerShellInput))
    }

    fn is_concurrency_safe(&self, _input: &Value) -> bool {
        false
    }

    async fn call(&self, input: Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        if ctx.is_aborted() {
            return Err(ToolError::Aborted);
        }

        let input: PowerShellInput = parse_input(&input)?;
        if input.run_in_background == Some(true) {
            ctx.require_background_allowed()?;
        }
        if ctx.block_dependency_mutation && crate::bash::dependency_mutation_command(&input.command)
        {
            return Ok(ToolOutput::error(
                "Goal Pro verifier dependency guard is active. Installing, uninstalling, updating, or creating dependency environments is forbidden because it can mutate shared task state. Run the target tests with the task's existing environment; if required dependencies are unavailable, return FLAKY instead of changing the environment.",
            ));
        }
        if let Some(reason) = crate::bash::verifier_test_command_rejection(
            &input.command,
            ctx.verifier_minimum_test_scope,
            ctx.verifier_require_raw_exit_code,
        ) {
            return Ok(ToolOutput::error(reason));
        }
        let unrestricted_implementer_scope =
            !ctx.block_shell_file_mutation && ctx.allowed_write_scope_covers_filesystem_root();
        let explicitly_delegated_shell = !ctx.block_shell_file_mutation
            && crate::bash::scoped_shell_command_matches_allowed_prefixes(
                &input.command,
                &ctx.allowed_shell_prefixes,
            );
        if (ctx.block_shell_file_mutation || !ctx.allowed_write_paths.is_empty())
            && !unrestricted_implementer_scope
            && !explicitly_delegated_shell
            && !scoped_powershell_command_is_read_only(&input.command)
        {
            let scope = if ctx.allowed_write_paths.is_empty() {
                "no file write scope".to_string()
            } else {
                format!(
                    "allowed_write_paths [{}]",
                    ctx.allowed_write_paths.join(", ")
                )
            };
            return Ok(ToolOutput::error(format!(
                "Shell write guard is active for this sub-agent ({scope}). \
                 Choose a supported inspection command. An implementer can edit files within its \
                 delegated write scope. For scoped executable checks, give a verifier a literal \
                 allowed_shell_prefixes entry for the check or its exact external runtime target.",
            )));
        }

        if let Some(sandbox) = &ctx.sandbox {
            sandbox
                .check_shell()
                .map_err(|reason| ToolError::SandboxDenied {
                    reason,
                    output: None,
                })?;
        }
        let cwd = ctx.state.cwd();

        let shell = detect_powershell().ok_or_else(|| {
            ToolError::Execution(
                "PowerShell tool is only available on Windows in the default platform tool set."
                    .to_string(),
            )
        })?;
        let (shell, inspection_command) =
            match system_inspection(&input.command, input.run_in_background.unwrap_or(false)) {
                Some((shell, command)) => (shell, Some(command)),
                None => (shell, None),
            };

        if tracing::enabled!(tracing::Level::DEBUG) {
            let command_for_log = redact_command_for_log(&input.command);
            if let Some(desc) = &input.description {
                debug!(
                    "powershell: {} ({})",
                    redact_command_for_log(desc),
                    command_for_log
                );
            } else {
                debug!("powershell: {}", command_for_log);
            }
        }

        let limits = OutputLimits::from_context(ctx);
        let os_sandbox = if ctx.state.execution_directory_pinned() {
            Some(crate::process::team_process_sandbox(ctx)?)
        } else {
            ctx.sandbox.as_ref().and_then(|sandbox| sandbox.os_spec())
        };
        let isolation_root = ctx.shell_isolation_root.clone();
        let isolation_workspace_root = ctx
            .shell_isolation_root
            .as_ref()
            .and(ctx.sandbox.as_ref())
            .map(|sandbox| sandbox.workspace_root().to_path_buf());

        if input.run_in_background.unwrap_or(false) {
            let result_cwd = cwd.clone();
            let live_output = LiveOutputCapture::new(limits.clone());
            let run_live_output = live_output.clone();
            let description = crate::background::tool_background_description(
                "PowerShell",
                input.description.as_deref().unwrap_or(&input.command),
            );
            let command = input.command.clone();
            let timeout_ms = input.timeout;
            let shell = shell.to_string();
            let cancellation = CancellationToken::new();
            let stop = cancellation.clone();
            let task_id = ctx.spawn_cancellable_background(
                description,
                async move {
                    match run_powershell_command(
                        shell,
                        command,
                        cwd,
                        timeout_ms,
                        limits,
                        PowerShellRunPolicy {
                            live_output: Some(run_live_output),
                            os_sandbox,
                            isolation_root,
                            isolation_workspace_root,
                            inspection_command: None,
                            cancellation: Some(cancellation),
                        },
                    )
                    .await
                    {
                        Ok(output) => output,
                        Err(err) => ToolOutput::error(err.to_string()),
                    }
                },
                std::sync::Arc::new(move || stop.cancel()),
            )?;
            attach_managed_output(ctx, &task_id, &live_output).await;

            return Ok(background_started_output(
                "PowerShell",
                &task_id,
                &input.command,
                input.timeout,
                &result_cwd,
            ));
        }

        if ctx.background_job_manager.is_none() {
            return run_powershell_command(
                shell.to_string(),
                input.command,
                cwd,
                input.timeout,
                limits,
                PowerShellRunPolicy {
                    live_output: None,
                    os_sandbox,
                    isolation_root,
                    isolation_workspace_root,
                    inspection_command,
                    cancellation: None,
                },
            )
            .await;
        }

        let foreground_budget_ms = ctx
            .foreground_budget_ms_for("PowerShell")
            .min(input.timeout);
        let events = ctx.subscribe_background_jobs()?;
        let description = crate::background::tool_background_description(
            "PowerShell",
            input.description.as_deref().unwrap_or(&input.command),
        );
        let command = input.command.clone();
        let display_command = input.command.clone();
        let result_cwd = cwd.clone();
        let shell = shell.to_string();
        let timeout_ms = input.timeout;
        let live_output = LiveOutputCapture::new(limits.clone());
        let run_live_output = live_output.clone();
        let cancellation = CancellationToken::new();
        let stop = cancellation.clone();
        let task_id = ctx.spawn_cancellable_foreground(
            description,
            async move {
                match run_powershell_command(
                    shell,
                    command,
                    cwd,
                    timeout_ms,
                    limits,
                    PowerShellRunPolicy {
                        live_output: Some(run_live_output),
                        os_sandbox,
                        isolation_root,
                        isolation_workspace_root,
                        inspection_command,
                        cancellation: Some(cancellation),
                    },
                )
                .await
                {
                    Ok(output) => output,
                    Err(error) => ToolOutput::error(error.to_string()),
                }
            },
            std::sync::Arc::new(move || stop.cancel()),
        )?;
        let guard = ManagedForegroundJob::new(ctx, task_id.clone())?;
        attach_managed_output(ctx, &task_id, &live_output).await;
        let outcome = if foreground_budget_ms >= input.timeout {
            wait_for_foreground_completion(ctx, &task_id, events).await?
        } else {
            wait_with_foreground_budget(
                ctx,
                &task_id,
                events,
                Duration::from_millis(foreground_budget_ms),
            )
            .await?
        };
        match outcome {
            ForegroundWaitOutcome::Completed(output) => {
                guard.complete();
                Ok(output)
            }
            ForegroundWaitOutcome::TimedOut => {
                guard.promote_to_background()?;
                Ok(background_started_output_after_foreground_budget(
                    "PowerShell",
                    &task_id,
                    &display_command,
                    input.timeout,
                    foreground_budget_ms,
                    &result_cwd,
                ))
            }
        }
    }
}

struct PowerShellRunPolicy {
    live_output: Option<LiveOutputCapture>,
    os_sandbox: Option<crate::os_sandbox::OsSandboxSpec>,
    isolation_root: Option<PathBuf>,
    isolation_workspace_root: Option<PathBuf>,
    inspection_command: Option<String>,
    cancellation: Option<CancellationToken>,
}

async fn run_powershell_command(
    shell: String,
    command: String,
    cwd: PathBuf,
    timeout_ms: u64,
    limits: OutputLimits,
    policy: PowerShellRunPolicy,
) -> Result<ToolOutput, ToolError> {
    let PowerShellRunPolicy {
        live_output,
        os_sandbox,
        isolation_root,
        isolation_workspace_root,
        inspection_command,
        cancellation,
    } = policy;
    if cancellation
        .as_ref()
        .is_some_and(CancellationToken::is_cancelled)
    {
        return Err(ToolError::Aborted);
    }
    #[cfg(not(windows))]
    let _ = &os_sandbox;
    // PowerShell resolves relative paths from its own location, which can
    // differ from the process cwd. Give both launchers the same absolute PWD.
    let cwd = std::path::absolute(dunce::simplified(&cwd)).map_err(|error| {
        ToolError::Execution(format!(
            "cannot resolve PowerShell working directory: {error}"
        ))
    })?;
    let args = powershell_invocation_args(inspection_command.as_deref().unwrap_or(&command));
    let isolation_environment = isolation_root
        .as_deref()
        .map(|root| {
            crate::bash::verifier_isolation_environment(root, isolation_workspace_root.as_deref())
        })
        .transpose()?;
    let inspection_modules = inspection_command
        .as_ref()
        .map(|_| {
            Path::new(&shell)
                .parent()
                .map(|home| home.join("Modules"))
                .ok_or_else(|| {
                    ToolError::Execution("system PowerShell installation path is missing".into())
                })
        })
        .transpose()?;
    let environment = powershell_process_environment(
        &cwd,
        &shell,
        isolation_environment.as_deref(),
        inspection_modules.as_deref(),
    );
    #[cfg(windows)]
    let (mut child, stdout_reader, stderr_reader) = if let Some(spec) = os_sandbox {
        let mut child = crate::windows_sandbox::spawn(
            OsStr::new(&shell),
            &args.iter().map(Into::into).collect::<Vec<_>>(),
            &cwd,
            &environment,
            &spec,
        )
        .map_err(|reason| ToolError::SandboxDenied {
            reason,
            output: None,
        })?;
        let stdout = child.stdout.take().ok_or_else(|| {
            ToolError::Execution("failed to capture sandboxed PowerShell stdout".to_string())
        })?;
        let stderr = child.stderr.take().ok_or_else(|| {
            ToolError::Execution("failed to capture sandboxed PowerShell stderr".to_string())
        })?;
        let stdout_reader = tokio::spawn(read_output_pipe(
            stdout,
            limits.clone(),
            live_output
                .clone()
                .map(|capture| (capture, OutputStream::Stdout)),
        ));
        let stderr_reader = tokio::spawn(read_output_pipe(
            stderr,
            limits.clone(),
            live_output
                .clone()
                .map(|capture| (capture, OutputStream::Stderr)),
        ));
        (
            PowerShellChild::Windows(child),
            stdout_reader,
            stderr_reader,
        )
    } else {
        spawn_regular_powershell(
            &shell,
            &args,
            &cwd,
            &limits,
            live_output.clone(),
            &environment,
        )?
    };
    #[cfg(not(windows))]
    let (mut child, stdout_reader, stderr_reader) = spawn_regular_powershell(
        &shell,
        &args,
        &cwd,
        &limits,
        live_output.clone(),
        &environment,
    )?;
    #[cfg(windows)]
    let process_tree = (!child.uses_native_job())
        .then(|| child.id())
        .flatten()
        .map(WindowsProcessTreeTerminator::new);

    let duration = Duration::from_millis(timeout_ms);
    let cancelled = async {
        match cancellation.as_ref() {
            Some(token) => token.cancelled().await,
            None => std::future::pending().await,
        }
    };
    let result = tokio::select! {
        biased;
        outcome = timeout(duration, child.wait()) => Some(outcome),
        _ = cancelled => None,
    };

    match result {
        Some(Ok(Ok(status))) => {
            #[cfg(windows)]
            if let Some(process_tree) = &process_tree {
                process_tree.disarm();
            }
            #[cfg(windows)]
            if child.uses_native_job() {
                // A background descendant can keep inherited pipes open after
                // the root exits. End the Job before collecting output.
                let _ = child.start_kill();
            }
            let stdout = join_output_pipe(Some(stdout_reader), "stdout").await?;
            let stderr = join_output_pipe(Some(stderr_reader), "stderr").await?;
            let body = format_process_output(&stdout, &stderr, &limits);
            let exit_code = status
                .code()
                .map(|code| code.to_string())
                .unwrap_or_else(|| "null".to_string());
            let text = limits.truncate(&format!(
                "exit_code: {exit_code}\nworkdir: {}\nworkdir_scope: invocation_only\n{body}",
                cwd.display()
            ));
            Ok(ToolOutput {
                content: vec![kcoder_types::ContentBlock::Text { text }],
                is_error: !status.success(),
                execution_metadata: vec![crate::ToolExecutionMetadata::Process {
                    exit_code: status.code(),
                    signal: None,
                    cwd: cwd.clone(),
                }],
                user_context: Vec::new(),
            })
        }
        Some(Ok(Err(e))) => Err(ToolError::Execution(format!(
            "failed to run PowerShell command: {e}"
        ))),
        timed_out_or_cancelled => {
            let _ = child.start_kill();
            #[cfg(windows)]
            if let Some(process_tree) = &process_tree {
                process_tree.terminate();
            }
            let _ = child.wait().await;
            let _ = join_output_pipe(Some(stdout_reader), "stdout").await;
            let _ = join_output_pipe(Some(stderr_reader), "stderr").await;
            if timed_out_or_cancelled.is_none() {
                Err(ToolError::Aborted)
            } else {
                Err(ToolError::Execution(format!(
                    "PowerShell command timed out after {timeout_ms} ms"
                )))
            }
        }
    }
}

enum PowerShellChild {
    Tokio(
        tokio::process::Child,
        #[cfg(windows)] kcoder_process_supervisor::suspended_child::SuspendedChildJob,
    ),
    #[cfg(windows)]
    Windows(crate::windows_sandbox::WindowsSandboxChild),
}

type SpawnedPowerShell = (
    PowerShellChild,
    tokio::task::JoinHandle<std::io::Result<Vec<u8>>>,
    tokio::task::JoinHandle<std::io::Result<Vec<u8>>>,
);

impl PowerShellChild {
    #[cfg(windows)]
    fn id(&self) -> Option<u32> {
        match self {
            Self::Tokio(child, ..) => child.id(),
            Self::Windows(child) => Some(child.pid),
        }
    }

    async fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        match self {
            Self::Tokio(child, ..) => child.wait().await,
            #[cfg(windows)]
            Self::Windows(child) => child.wait().await,
        }
    }

    fn start_kill(&mut self) -> std::io::Result<()> {
        match self {
            #[cfg(not(windows))]
            Self::Tokio(child) => child.start_kill(),
            #[cfg(windows)]
            Self::Tokio(_, job) => job.terminate().map_err(std::io::Error::other),
            #[cfg(windows)]
            Self::Windows(child) => {
                child.terminate();
                Ok(())
            }
        }
    }

    #[cfg(windows)]
    fn uses_native_job(&self) -> bool {
        true
    }
}

fn powershell_process_environment(
    cwd: &Path,
    shell: &str,
    isolation: Option<&[(OsString, OsString)]>,
    system_modules: Option<&Path>,
) -> Vec<(OsString, OsString)> {
    // PowerShell drops trailing separators from ProviderPath. Match that
    // spelling in PWD without stripping the separator of a drive root.
    let mut environment = isolated_process_environment(cwd.components().as_path());
    environment.extend(isolation.into_iter().flatten().cloned());
    environment.push(("SHELL".into(), shell.into()));
    if let Some(modules) = system_modules {
        // The native launcher consumes an environment block, where duplicate names
        // would leave the effective Windows value ambiguous.
        environment.retain(|(name, _)| !name.eq_ignore_ascii_case(OsStr::new("PSModulePath")));
        environment.push(("PSModulePath".into(), modules.as_os_str().to_owned()));
    }
    environment
}

fn spawn_regular_powershell(
    shell: &str,
    args: &[String],
    cwd: &Path,
    limits: &OutputLimits,
    live_output: Option<LiveOutputCapture>,
    environment: &[(OsString, OsString)],
) -> Result<SpawnedPowerShell, ToolError> {
    let mut command_builder = Command::new(shell);
    command_builder
        .args(args)
        .env_clear()
        .envs(environment.iter().cloned());
    #[cfg(windows)]
    let mut job =
        kcoder_process_supervisor::suspended_child::SuspendedChildJob::new().map_err(|error| {
            ToolError::Execution(format!("cannot create PowerShell process job: {error}"))
        })?;
    #[cfg(windows)]
    command_builder
        .creation_flags(kcoder_process_supervisor::suspended_child::SUSPENDED_CHILD_FLAGS);
    let mut child = command_builder
        .current_dir(cwd)
        // Tool commands must not share app-server's request pipe.
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| ToolError::Execution(format!("failed to spawn PowerShell: {e}")))?;
    #[cfg(windows)]
    {
        let handle = child
            .raw_handle()
            .ok_or_else(|| ToolError::Execution("PowerShell process handle unavailable".into()))?;
        // SAFETY: the fresh suspended child owns the borrowed process handle.
        job.assign_and_resume(unsafe { std::os::windows::io::BorrowedHandle::borrow_raw(handle) })
            .map_err(|error| {
                ToolError::Execution(format!("cannot assign PowerShell process job: {error}"))
            })?;
    }
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| ToolError::Execution("failed to capture PowerShell stdout".to_string()))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| ToolError::Execution("failed to capture PowerShell stderr".to_string()))?;
    let stdout_reader = tokio::spawn(read_output_pipe(
        stdout,
        limits.clone(),
        live_output
            .clone()
            .map(|capture| (capture, OutputStream::Stdout)),
    ));
    let stderr_reader = tokio::spawn(read_output_pipe(
        stderr,
        limits.clone(),
        live_output.map(|capture| (capture, OutputStream::Stderr)),
    ));
    #[cfg(windows)]
    let child = PowerShellChild::Tokio(child, job);
    #[cfg(not(windows))]
    let child = PowerShellChild::Tokio(child);
    Ok((child, stdout_reader, stderr_reader))
}

fn powershell_invocation_args(command: &str) -> Vec<String> {
    // A restricted Windows process can start in PSHOME. Use the launcher's
    // literal PWD and fail before invoking the script if it cannot be entered.
    // Only FullLanguage allows creating the BOM-less UTF-8 encoder and
    // setting Console.OutputEncoding for redirected Windows PowerShell 5.1.
    // Keep the user's command in a script block so leading `param(...)` and
    // other script-level constructs remain valid after the preamble.
    // Windows PowerShell 5.1 can exit 0 after an unhandled Invoke-WebRequest
    // error inside & { ... }. Rethrow at the outer command boundary so the
    // process status reflects the failure without treating all stderr as fatal.
    // The outer invocation of a successful script block resets $?. Inspect
    // the last pipeline inside the block, before running another command.
    let command = format!(
        "if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') {{ \
             $KCoderUtf8 = [System.Text.UTF8Encoding]::new($false); \
             [Console]::OutputEncoding = $KCoderUtf8; \
             $OutputEncoding = $KCoderUtf8 \
         }}; \
         Microsoft.PowerShell.Management\\Set-Location -LiteralPath $env:PWD -ErrorAction Stop; \
         if (-not $? -or $PWD.Provider.Name -ne 'FileSystem' -or $PWD.ProviderPath -ne $env:PWD) {{ \
             throw 'PowerShell could not enter the requested working directory' \
         }}; try {{ & {{ {command}\n\
         if (-not $?) {{ \
             if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) {{ exit $LASTEXITCODE }}; \
             exit 1 \
         }}\n}} }} catch {{ throw }}"
    );
    vec![
        "-NoProfile".to_string(),
        "-NonInteractive".to_string(),
        "-Command".to_string(),
        command,
    ]
}

#[cfg(windows)]
struct WindowsProcessTreeTerminator {
    pid: u32,
    finished: AtomicBool,
}

#[cfg(windows)]
impl WindowsProcessTreeTerminator {
    fn new(pid: u32) -> Self {
        Self {
            pid,
            finished: AtomicBool::new(false),
        }
    }

    fn terminate(&self) {
        if self.finished.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &self.pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }

    fn disarm(&self) {
        self.finished.store(true, Ordering::SeqCst);
    }
}

#[cfg(windows)]
impl Drop for WindowsProcessTreeTerminator {
    fn drop(&mut self) {
        self.terminate();
    }
}

async fn attach_managed_output(ctx: &ToolContext, task_id: &str, capture: &LiveOutputCapture) {
    if let Some(path) = ctx.state.task(task_id).and_then(|task| task.output_path) {
        capture.attach(path).await;
    }
}

fn scoped_powershell_command_is_read_only(command: &str) -> bool {
    let lower = command.to_ascii_lowercase();
    if lower.trim().is_empty() {
        return true;
    }
    if lower.contains('>')
        || lower.contains("$(")
        || lower.contains("::")
        || lower.contains("[scriptblock]")
        || lower.contains("invoke-expression")
        || lower.contains("iex ")
        || lower.contains("-file ")
        || lower.contains("& ")
    {
        return false;
    }
    lower
        .replace("&&", ";")
        .replace("||", ";")
        .split([';', '\n', '|'])
        .map(str::trim)
        .filter(|segment| !segment.is_empty())
        .all(scoped_powershell_segment_is_read_only)
}

fn scoped_powershell_segment_is_read_only(segment: &str) -> bool {
    let tokens = powershell_tokens(segment);
    let Some(command) = tokens.first() else {
        return true;
    };
    matches!(
        command.as_str(),
        "get-content"
            | "gc"
            | "type"
            | "get-childitem"
            | "gci"
            | "dir"
            | "ls"
            | "get-item"
            | "gi"
            | "get-location"
            | "pwd"
            | "test-path"
            | "select-string"
            | "measure-object"
            | "sort-object"
            | "format-list"
            | "format-table"
            | "out-string"
            | "write-output"
            | "echo"
    )
}

fn powershell_tokens(command: &str) -> Vec<String> {
    command
        .split_whitespace()
        .map(|token| {
            token
                .trim_matches(|c: char| {
                    matches!(
                        c,
                        '(' | ')' | '{' | '}' | '[' | ']' | '"' | '\'' | '`' | ','
                    )
                })
                .to_ascii_lowercase()
        })
        .filter(|token| !token.is_empty())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn powershell_fallback_timeout_is_thirty_minutes() {
        assert_eq!(DEFAULT_TIMEOUT_MS, 1_800_000);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn powershell_writes_with_only_system32_on_child_path() {
        const CHILD: &str = "KCODER_TEST_POWERSHELL_MINIMAL_PATH_CHILD";
        let installed = Path::new(system_powershell().expect("Windows PowerShell is required"));
        let system_dir = installed.ancestors().nth(3).unwrap();
        let workspace = tempfile::tempdir().unwrap();

        if std::env::var_os(CHILD).is_none() {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "powershell::tests::powershell_writes_with_only_system32_on_child_path",
                    "--nocapture",
                ])
                .current_dir(workspace.path())
                .env(CHILD, "1")
                .env("PATH", system_dir)
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(
                output.status.success() && stdout.contains("1 passed;"),
                "restricted PATH probe failed\n{}\n{}",
                stdout,
                String::from_utf8_lossy(&output.stderr),
            );
            return;
        }

        assert_eq!(
            std::env::var_os("PATH").as_deref(),
            Some(system_dir.as_os_str())
        );
        assert!(!system_dir.join("powershell.exe").exists());
        let sandbox = std::sync::Arc::new(crate::Sandbox::new(
            workspace.path(),
            kcoder_types::SandboxConfig {
                enabled: true,
                ..Default::default()
            },
        ));
        let context = ToolContext::new(kcoder_state::AppState::new(workspace.path()));
        let sandboxed = context.clone().with_sandbox(sandbox);
        for (context, path) in [(&context, "regular.txt"), (&sandboxed, "sandboxed.txt")] {
            let command = format!(
                "$ErrorActionPreference = 'Stop'; Set-Content -LiteralPath '{path}' -Value 'owned fixture'"
            );
            assert!(system_inspection(&command, false).is_none());
            let output = PowerShellTool
                .call(
                    serde_json::json!({ "command": command, "timeout": 10_000 }),
                    context,
                )
                .await
                .unwrap();
            assert!(!output.is_error, "{output:?}");
            assert_eq!(
                std::fs::read_to_string(workspace.path().join(path))
                    .unwrap()
                    .trim(),
                "owned fixture"
            );
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn powershell_preserves_standard_windows_profile_environment() {
        let tmp = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(tmp.path()));
        let output = PowerShellTool
            .call(
                serde_json::json!({
                    "command": "if ([string]::IsNullOrEmpty($env:APPDATA) -or [string]::IsNullOrEmpty($env:ProgramData) -or [string]::IsNullOrEmpty($env:PSModulePath)) { throw 'missing standard Windows environment' }; Write-Output 'WINDOWS_ENV_OK'"
                }),
                &ctx,
            )
            .await
            .unwrap();
        let text = output
            .content
            .iter()
            .filter_map(|block| match block {
                kcoder_types::ContentBlock::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<String>();

        assert!(!output.is_error, "{text}");
        assert!(text.contains("WINDOWS_ENV_OK"), "{text}");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn powershell_uses_native_windows_sandbox() {
        let tmp = tempfile::tempdir().unwrap();
        let workspace = tmp.path().join("workspace");
        let allowed = tempfile::Builder::new()
            .prefix("kcoder-sandbox-allowed-")
            .tempdir_in(dirs::home_dir().unwrap())
            .unwrap();
        let outside = tempfile::Builder::new()
            .prefix("kcoder-sandbox-outside-")
            .tempdir_in(dirs::home_dir().unwrap())
            .unwrap();
        std::fs::create_dir_all(&workspace).unwrap();
        let inside = workspace.join("inside.txt");
        let escaped = outside.path().join("escaped.txt");
        let allowed_file = allowed.path().join("allowed.txt");
        let sandbox = std::sync::Arc::new(crate::Sandbox::new(
            &workspace,
            kcoder_types::SandboxConfig {
                enabled: true,
                allowed_paths: vec![allowed.path().display().to_string()],
                ..Default::default()
            },
        ));
        let ctx = ToolContext::new(kcoder_state::AppState::new(&workspace)).with_sandbox(sandbox);
        let command = format!(
            "$ErrorActionPreference='Continue'; Set-Content -LiteralPath '{}' -Value inside; Set-Content -LiteralPath '{}' -Value allowed; & cmd.exe /d /s /c 'echo escaped>\"{}\"'",
            inside.display(),
            allowed_file.display(),
            escaped.display()
        );

        let output = PowerShellTool
            .call(serde_json::json!({ "command": command }), &ctx)
            .await
            .expect("PowerShell sandbox should start");

        assert!(
            inside.exists(),
            "PowerShell should write inside the workspace: {output:?}"
        );
        assert!(
            allowed_file.exists(),
            "PowerShell should write to an explicit allowed path: {output:?}"
        );
        let escaped_exists = escaped.exists();
        let _ = std::fs::remove_file(&escaped);
        assert!(
            !escaped_exists,
            "a PowerShell child process must not write outside the workspace: {output:?}"
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn encoded_descendant_fixture_runs_without_sandbox() {
        let tmp = tempfile::tempdir().unwrap();
        let probe = crate::windows_process_test_support::DescendantProbe::new(tmp.path());
        let ctx = ToolContext::new(kcoder_state::AppState::new(tmp.path()));
        let command = probe.command(true);
        let mut execution = Box::pin(PowerShellTool.call(
            serde_json::json!({ "command": command, "timeout": 12_000 }),
            &ctx,
        ));
        let child = tokio::select! {
            child = probe.wait_started() => child.expect("unsandboxed fixture must start its descendant"),
            early = &mut execution => panic!("fixture root exited before handshake: {early:?}"),
        };
        // This is the fixture control, not a Job-cleanup assertion. Explicitly
        // drop the authenticated owned handle to stop only this test child.
        drop(child);
        probe.release_root();
        let output = tokio::time::timeout(Duration::from_secs(5), execution)
            .await
            .expect("fixture control must finish")
            .expect("fixture command must complete");
        assert!(!output.is_error, "fixture command failed: {output:?}");
        probe.assert_no_survival_marker();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn native_windows_job_closes_pipes_left_open_by_background_descendant() {
        windows_job_closes_descendant_pipes(true).await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn regular_windows_job_closes_pipes_left_open_by_background_descendant() {
        windows_job_closes_descendant_pipes(false).await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn cancelling_a_managed_powershell_command_stops_its_descendant_before_the_grace_period()
    {
        let tmp = tempfile::tempdir().unwrap();
        let probe = crate::windows_process_test_support::DescendantProbe::new(tmp.path());
        let ctx = ToolContext::new(kcoder_state::AppState::new(tmp.path()));
        let cancellation = CancellationToken::new();
        let mut execution = Box::pin(run_powershell_command(
            detect_powershell().unwrap().to_owned(),
            probe.command(true),
            tmp.path().to_path_buf(),
            30_000,
            OutputLimits::from_context(&ctx),
            PowerShellRunPolicy {
                live_output: None,
                os_sandbox: None,
                isolation_root: None,
                isolation_workspace_root: None,
                inspection_command: None,
                cancellation: Some(cancellation.clone()),
            },
        ));
        let child = tokio::select! {
            child = probe.wait_started() => child.expect("owned descendant must start"),
            early = &mut execution => panic!("root exited before fixture handshake: {early:?}"),
        };
        let started = std::time::Instant::now();
        cancellation.cancel();
        let result = timeout(Duration::from_secs(4), execution)
            .await
            .expect("owned child cleanup must not wait for the full background grace period");
        assert!(matches!(result, Err(ToolError::Aborted)), "{result:?}");
        child.assert_terminated();
        probe.assert_no_survival_marker();
        println!(
            "owned_powershell_cleanup_ms={}",
            started.elapsed().as_millis()
        );
    }

    #[cfg(windows)]
    async fn windows_job_closes_descendant_pipes(sandboxed: bool) {
        let tmp = tempfile::tempdir().unwrap();
        let workspace = tmp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let probe = crate::windows_process_test_support::DescendantProbe::new(&workspace);
        let sandbox = std::sync::Arc::new(crate::Sandbox::new(
            &workspace,
            kcoder_types::SandboxConfig {
                enabled: true,
                ..Default::default()
            },
        ));
        let ctx = ToolContext::new(kcoder_state::AppState::new(&workspace));
        let ctx = if sandboxed {
            ctx.with_sandbox(sandbox)
        } else {
            ctx
        };
        let command = probe.command(true);
        let mut execution = Box::pin(PowerShellTool.call(
            serde_json::json!({ "command": command, "timeout": 12_000 }),
            &ctx,
        ));
        let child = tokio::select! {
            child = probe.wait_started() => match child {
                Ok(child) => child,
                Err(error) => {
                    probe.release_root();
                    let diagnostic = tokio::time::timeout(Duration::from_secs(2), &mut execution).await;
                    panic!("descendant must execute before root exits: {error}; owned parent: {diagnostic:?}");
                }
            },
            early = &mut execution => panic!("root exited before fixture handshake: {early:?}"),
        };
        probe.release_root();
        let output = tokio::time::timeout(Duration::from_secs(5), execution)
            .await
            .expect("output pipe remained open after root exit")
            .expect("native PowerShell should complete");
        assert!(!output.is_error, "root command failed: {output:?}");
        child.assert_terminated();
        probe.assert_no_survival_marker();
    }

    #[test]
    fn scoped_powershell_policy_is_fail_closed() {
        assert!(scoped_powershell_command_is_read_only(
            "Get-ChildItem src | Select-String needle"
        ));
        assert!(!scoped_powershell_command_is_read_only("dotnet test"));
        assert!(!scoped_powershell_command_is_read_only(
            "[System.IO.File]::WriteAllText('x', 'y')"
        ));
        assert!(!scoped_powershell_command_is_read_only(
            "Get-Content x > copied.txt"
        ));
    }

    #[test]
    fn literal_workspace_inspection_accepts_only_supported_system_cmdlets() {
        for command in [
            "Get-Content -LiteralPath 'evidence.txt' -TotalCount 1",
            "Get-Content -LiteralPath \"C:\\my folder\\evidence.txt\" -Raw",
            "Get-ChildItem -LiteralPath .",
            "Get-Item -LiteralPath subdir/file.txt",
            "Test-Path -LiteralPath file.txt",
            "Get-Location",
            "Get-Content .\\README.md -TotalCount 5",
            "Get-ChildItem",
            "Get-ChildItem -Path *.md -File",
            "Get-ChildItem -Filter '*.rs' -Recurse -Depth 2",
            "Get-ChildItem -Path src -Filter *.rs | Select-Object -First 5",
            "Get-ChildItem 'C:\\my folder' | Select-Object Name, Length",
            "Get-Content README.md | Select-Object -First 5",
            "Get-Date -Format 'yyyy-MM-dd HH:mm:ss'",
            "Select-String -Path README.md -Pattern 'test|fixture' -Context 1,2",
            "cat notes.txt | sls -Pattern 'exact text' -SimpleMatch",
            "ls -Path 'src/[ab]*.rs' | sort Name | select -ExpandProperty Name",
            "Get-ChildItem | Where-Object Name -Like 'evidence.*'",
            "Get-ChildItem | where -Property Name -Eq -Value evidence.txt",
            "pwd",
            "Resolve-Path -Path C:\\",
            "Get-FileHash -Algorithm SHA256 notes.txt",
            "Get-FileHash -LiteralPath evidence.txt",
            "Get-Content evidence.txt | Measure-Object -Line",
            "Get-Process",
            "gps -Name explorer | select -First 1",
            "Get-Location; Get-Content -TotalCount 4 evidence.txt",
            "\r\nGet-Location\r\n\r\nGet-ChildItem src '*.rs' | Select-Object -First 2\r\n",
            "Get-Item 'evidence.txt'; Test-Path 'evidence.txt';",
            "gsv -Name EventLog | Select-Object -ExpandProperty Name",
            "Get-Service -DisplayName '*Event Log*' -RequiredServices",
            "Get-ItemPropertyValue -LiteralPath evidence.txt Length",
            "gpv -Path evidence.txt -Name Length",
            "cvpa -LiteralPath evidence.txt",
            "Split-Path C:\\fixture\\evidence.txt -Leaf",
            "sls -Pattern 'one;two' notes.txt -Encoding UTF8 -Context 3,4",
            "Select-String notes.txt -Pattern 'exact text' -SimpleMatch",
            "Select-String -InputObject 'one;two' -Pattern 'one' -Quiet",
            "Get-Content -Raw settings.json | ConvertFrom-Json | Select-Object -ExpandProperty count",
            "Get-Content -Raw settings.json | ConvertFrom-Json | ConvertTo-Json -Depth 4 -Compress",
            "Get-ChildItem -File | Group-Object -Property Extension -NoElement",
            "Microsoft.PowerShell.Management\\Get-Content -TotalCount:2 -LiteralPath:evidence.txt",
            "microsoft.powershell.management\\get-service -Name:EventLog,WinRM",
            "Microsoft.PowerShell.Utility\\Select-String -Pattern:'needle; literal' -Path:C:\\workspace\\file.txt",
            "Select-String -Pattern: 'needle' evidence.txt -Encoding:UTF8 -Context:1,2",
            "Select-String evidence.txt -Pattern:needle",
            "Get-ChildItem -LiteralPath:. -Force:$false -Name:$true",
            "Get-ChildItem -File | Microsoft.PowerShell.Core\\Where-Object -Property:Name -Like -Value:'*.txt'",
        ] {
            assert!(
                inspection::system_inspection_command(command).is_some(),
                "{command}"
            );
        }
        for command in [
            "Add-Content -LiteralPath 'evidence.txt' -Value no",
            "Get-Content -LiteralPath 'evidence.txt' > result.txt",
            "Get-Content -LiteralPath 'evidence.txt' | Set-Content result.txt",
            "Get-Content -LiteralPath 'evidence.txt'\n -TotalCount 1",
            "Get-Content -LiteralPath \"$variable\"",
            "Get-Content -LiteralPath ('evidence.txt')",
            "Get-Content -LiteralPath '\\\\.\\pipe\\example'",
            "Get-Content -LiteralPath 'Env:\\PATH'",
            "Get-Content -Path 'FileSystem::C:\\file.txt'",
            "Get-Content -Path 'C:\\file.txt:metadata'",
            "Get-Content '\\\\host\\share\\file.txt'",
            "Get-Content 'C:\\temp\\COM¹.txt'",
            "Get-Content 'NUL'",
            "Get-Content -LiteralPath 'evidence.txt' -TotalCount -1",
            "& Get-Content -LiteralPath 'evidence.txt'",
            "Get-ChildItem *.txt | Get-Content",
            "Get-ChildItem *.txt | Where-Object { $_.Length -gt 0 }",
            "Get-ChildItem *.txt | Where-Object -FilterScript 'Name'",
            "Get-Content README.md | Select-Object @{Name='Length';Expression={$_.Length}}",
            "Get-Content -Path @paths",
            "Get-Content 'notes.txt' -ErrorVariable outcome",
            "Get-ChildItem -UnknownOption",
            "Get-ChildItem -Path 'src' |",
            "Get-Content 'notes.txt' # inline comment",
            "Get-Content “notes.txt”",
            "Select-String -Pattern 'text' -Path 'Env:\\PATH'",
            "Get-Date; Set-Location .",
            "Get-Process -ComputerName another-host",
            "Get-Service -Name EventLog -ComputerName another-host",
            "Get-Service EventLog | Stop-Service",
            "Get-Content evidence.txt; Add-Content evidence.txt -Value other",
            "Get-Content evidence.txt\r\nTee-Object output.txt",
            "Get-Location\r\nGet-Content 'Env:\\PATH'",
            "$path = 'evidence.txt'; Get-Content $path",
            "Get-Content evidence.txt; Get-ChildItem |",
            "Get-Content evidence.txt; Get-ChildItem || Get-Location",
            "Get-Content evidence.txt; 'hello'",
            "Get-Content 'two\nlines'",
            " ; \r\n ",
            "Select-String -Pattern 'needle' 'Env:\\PATH'",
            "Select-String 'Env:\\PATH' -Pattern 'needle'",
            "Select-String 'needle' 'Env:\\PATH'",
            "Select-String -Pattern 'needle' -Path evidence.txt 'Env:\\PATH'",
            "Select-String -Pattern 'needle' -Path evidence.txt -Context 1,2,3",
            "Select-String -Pattern 'needle' -Path evidence.txt -Context 1025",
            "Select-String -Pattern 'needle' -Path evidence.txt -Encoding unknown_encoding",
            "Convert-Path 'Cert:\\CurrentUser'",
            "Get-ItemPropertyValue -Path 'HKLM:\\SOFTWARE' -Name Name",
            "Get-Content -Raw settings.json | ConvertFrom-Json -AsHashtable",
            "Get-Content -Raw settings.json | ConvertFrom-Json | ConvertTo-Json -Depth 101",
            "Some.Other.Module\\Get-Content evidence.txt",
            "Microsoft.PowerShell.Utility\\Get-Content evidence.txt",
            "Microsoft.PowerShell.Management\\gc evidence.txt",
            "Microsoft.PowerShell.Management\\Remove-Item evidence.txt",
            "Get-Content evidence.txt | Microsoft.PowerShell.Management\\Select-Object -First:1",
            "Get-Content -Path:Env:\\PATH",
            "Get-Content -LiteralPath:'Env:\\PATH'",
            "Select-String -Pattern:needle 'Env:\\PATH'",
            "Select-String 'Env:\\PATH' -Pattern:needle",
            "Select-String -Path:evidence.txt -Pattern:needle 'Env:\\PATH'",
            "Select-String -Path:evidence.txt,'Env:\\PATH' -Pattern:needle",
            "Get-Content -Path:$file",
            "Get-Content -Path:\"$file\"",
            "Get-Content -Path:('evidence.txt')",
            "Get-Content -TotalCount:$true evidence.txt",
            "Get-Content -TotalCount:2,3 evidence.txt",
            "Get-ChildItem -Force:true",
            "Get-ChildItem -Force:$state",
            "Get-ChildItem -Force:$false.ToString",
            "Get-ChildItem -Path:",
            "Where-Object -FilterScript:{ $_.Length -gt 1 }",
        ] {
            assert!(
                inspection::system_inspection_command(command).is_none(),
                "{command}"
            );
        }
    }

    #[test]
    fn read_only_pipeline_resolves_each_alias_to_its_system_module() {
        let command = inspection::system_inspection_command(
            "dir -Path 'src/*.rs' | where Name -like '*.rs' | select Name,Length -First 2 | ft -AutoSize",
        )
        .unwrap();
        assert_eq!(
            command,
            "$env:PSModulePath = \"$PSHOME\\Modules\"; \
             Microsoft.PowerShell.Management\\Get-ChildItem -Path 'src/*.rs' | \
             Microsoft.PowerShell.Core\\Where-Object Name -like '*.rs' | \
             Microsoft.PowerShell.Utility\\Select-Object Name, Length -First 2 | \
             Microsoft.PowerShell.Utility\\Format-Table -AutoSize"
        );
    }

    #[test]
    fn read_only_statement_list_resolves_each_statement_in_order() {
        let command = inspection::system_inspection_command(
            "pwd; sls -Pattern 'needle;still literal' notes.txt\r\ngsv EventLog | select -First 1",
        )
        .unwrap();
        assert_eq!(
            command,
            "$env:PSModulePath = \"$PSHOME\\Modules\"; \
             Microsoft.PowerShell.Management\\Get-Location; \
             Microsoft.PowerShell.Utility\\Select-String -Pattern 'needle;still literal' notes.txt; \
             Microsoft.PowerShell.Management\\Get-Service EventLog | \
             Microsoft.PowerShell.Utility\\Select-Object -First 1"
        );
        assert!(inspection::system_inspection_command(&"pwd;".repeat(900)).is_none());
    }

    #[test]
    fn system_inspection_preserves_bound_argument_spelling() {
        assert_eq!(
            inspection::system_inspection_command(
                "Microsoft.PowerShell.Utility\\Select-String -Pattern: 'a;b' evidence.txt -Context:1,2 \
                 | select -First:1; dir -Name:$true -Force:$false"
            ).as_deref(),
            Some("$env:PSModulePath = \"$PSHOME\\Modules\"; \
                  Microsoft.PowerShell.Utility\\Select-String -Pattern: 'a;b' evidence.txt -Context:1, 2 \
                  | Microsoft.PowerShell.Utility\\Select-Object -First:1; \
                  Microsoft.PowerShell.Management\\Get-ChildItem -Name:$true -Force:$false")
        );
    }

    #[test]
    fn system_inspection_replaces_inherited_module_paths_before_startup() {
        let owned = tempfile::tempdir().unwrap();
        let root = owned.path();
        let modules = root.join("system-modules");
        let overrides = [
            (
                "PSModulePath".into(),
                root.join("user-modules").into_os_string(),
            ),
            (
                "psmodulepath".into(),
                root.join("other-modules").into_os_string(),
            ),
            ("KCODER_INSPECTION_FIXTURE".into(), "retained".into()),
        ];
        let module_paths = |modules: Option<&Path>| {
            powershell_process_environment(root, "powershell", Some(&overrides), modules)
                .into_iter()
                .filter_map(|(name, value)| {
                    name.eq_ignore_ascii_case(OsStr::new("PSModulePath"))
                        .then_some(value)
                })
                .collect::<Vec<_>>()
        };
        assert!(module_paths(None).contains(&overrides[0].1));
        let environment =
            powershell_process_environment(root, "powershell", Some(&overrides), Some(&modules));
        assert!(environment.contains(&overrides[2]));
        assert_eq!(module_paths(Some(&modules)), [modules.into_os_string()]);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn system_inspection_child_starts_with_system_modules_on_both_launchers() {
        let workspace = tempfile::tempdir().unwrap();
        let shell = system_powershell().unwrap();
        let modules = Path::new(shell).parent().unwrap().join("Modules");
        let ctx = ToolContext::new(kcoder_state::AppState::new(workspace.path()));
        let sandbox = crate::Sandbox::new(
            workspace.path(),
            kcoder_types::SandboxConfig {
                enabled: true,
                ..Default::default()
            },
        );
        for os_sandbox in [
            None,
            Some(
                sandbox
                    .os_spec()
                    .expect("native Windows sandbox is required"),
            ),
        ] {
            let output = run_powershell_command(
                shell.to_owned(),
                String::new(),
                workspace.path().to_owned(),
                10_000,
                OutputLimits::from_context(&ctx),
                PowerShellRunPolicy {
                    live_output: None,
                    os_sandbox,
                    isolation_root: None,
                    isolation_workspace_root: None,
                    // Observe the startup environment before the ordinary inspection preamble.
                    inspection_command: Some(
                        "[Environment]::GetEnvironmentVariable('PSModulePath')".into(),
                    ),
                    cancellation: None,
                },
            )
            .await
            .unwrap();
            assert!(!output.is_error, "{output:?}");
            let modules = modules.display().to_string().to_ascii_lowercase();
            assert!(output.content.iter().any(|block| matches!(
                block, kcoder_types::ContentBlock::Text { text } if text.to_ascii_lowercase().contains(&modules)
            )), "{output:?}");
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn system_inspection_pipelines_preserve_native_output() {
        let workspace = tempfile::tempdir().unwrap();
        std::fs::write(workspace.path().join("notes.txt"), "first line\nneedle\n").unwrap();
        std::fs::write(
            workspace.path().join("settings.json"),
            r#"{"name":"fixture-json"}"#,
        )
        .unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(workspace.path()));
        for (command, expected) in [
            ("cat notes.txt | select -First 1", "first line"),
            (
                "dir -Path '*.txt' | select -ExpandProperty Name",
                "notes.txt",
            ),
            (
                "dir | where Name -Like 'notes.*' | select -ExpandProperty Name",
                "notes.txt",
            ),
            ("sls -Path notes.txt -Pattern 'needle' -Quiet", "True"),
            (
                "sls -Pattern 'needle' notes.txt -Encoding UTF8 -Context 1,1",
                "first line",
            ),
            (
                "Get-Content -Raw settings.json | ConvertFrom-Json | select -ExpandProperty name",
                "fixture-json",
            ),
            (
                "Get-Service EventLog | select -ExpandProperty Name",
                "EventLog",
            ),
            (
                "gc notes.txt -First 1; Get-ItemPropertyValue -Path notes.txt -Name Name\r\nSplit-Path src/subdir -Leaf",
                "subdir",
            ),
            (
                "Microsoft.PowerShell.Management\\Get-Content -LiteralPath:notes.txt -TotalCount:1",
                "first line",
            ),
            (
                "sls -Pattern:'needle' notes.txt -Encoding:UTF8 -Context:1,1",
                "first line",
            ),
            (
                "Get-ChildItem -Path:*.txt -Name:$true -Force:$false",
                "notes.txt",
            ),
        ] {
            let input = serde_json::json!({ "command": command, "timeout": 10_000 });
            assert!(can_skip_workspace_capture(&input), "{command}");
            let output = PowerShellTool.call(input, &ctx).await.unwrap();
            assert!(!output.is_error, "{command}: {output:?}");
            assert!(
                output.content.iter().any(|block| matches!(
                    block, kcoder_types::ContentBlock::Text { text } if text.contains(expected)
                )),
                "{command}: {output:?}"
            );
        }
        assert!(!can_skip_workspace_capture(&serde_json::json!({
            "command": "Get-Date", "run_in_background": true
        })));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn powershell_business_denial_text_remains_an_ordinary_process_failure() {
        for stream in ["", " >&2"] {
            let temp = tempfile::tempdir().unwrap();
            let fake_powershell = temp.path().join("fake-powershell");
            let staged_powershell = temp.path().join("fake-powershell.staged");
            crate::test_executable::write_executable(
                &staged_powershell,
                format!(
                    "#!/bin/sh\nprintf '%s\\n' 'Access Denied.' 'Permission denied by remote API.'{stream}\nexit 23\n"
                ),
                0o755,
            );
            std::fs::rename(staged_powershell, &fake_powershell).unwrap();

            let output = run_powershell_command(
                fake_powershell.display().to_string(),
                "ignored".to_string(),
                temp.path().to_path_buf(),
                10_000,
                OutputLimits::from_context(&ToolContext::new(kcoder_state::AppState::new(
                    temp.path(),
                ))),
                PowerShellRunPolicy {
                    live_output: None,
                    os_sandbox: None,
                    isolation_root: None,
                    isolation_workspace_root: None,
                    inspection_command: None,
                    cancellation: None,
                },
            )
            .await
            .expect("目标程序的普通拒绝文本不能被识别成沙箱拒绝");
            let text = output
                .content
                .iter()
                .filter_map(|block| match block {
                    kcoder_types::ContentBlock::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<String>();

            assert!(output.is_error, "{text}");
            assert!(text.starts_with("exit_code: 23\n"), "{text}");
            assert!(text.contains("Access Denied."), "{text}");
            assert!(text.contains("Permission denied by remote API."), "{text}");
        }
    }

    #[tokio::test]
    async fn powershell_explicit_sandbox_policy_denial_remains_structured() {
        let temp = tempfile::tempdir().unwrap();
        let sandbox = std::sync::Arc::new(crate::Sandbox::new(
            temp.path(),
            kcoder_types::SandboxConfig {
                enabled: true,
                readonly: true,
                ..Default::default()
            },
        ));
        let ctx = ToolContext::new(kcoder_state::AppState::new(temp.path())).with_sandbox(sandbox);

        let result = PowerShellTool
            .call(
                serde_json::json!({ "command": "Write-Output ignored" }),
                &ctx,
            )
            .await;

        match result {
            Err(ToolError::SandboxDenied { reason, output }) => {
                assert!(reason.contains("read-only"), "{reason}");
                assert!(output.is_none());
            }
            other => panic!("显式沙箱策略拒绝应保持结构化错误: {other:?}"),
        }
    }

    #[test]
    fn powershell_background_schema_is_not_ignored() {
        let tool = PowerShellTool;
        let schema = tool.input_schema();
        let background = schema
            .get("properties")
            .unwrap()
            .get("run_in_background")
            .unwrap();
        let description = background
            .get("description")
            .and_then(|value| value.as_str())
            .unwrap_or_default();
        assert!(description.contains("background task"));
        assert!(!description.contains("ignored"));
    }

    #[test]
    fn powershell_schema_keeps_timeout_as_plain_integer() {
        let tool = PowerShellTool;
        let schema = tool.input_schema();
        let timeout = &schema["properties"]["timeout"];
        assert_eq!(timeout["type"], serde_json::json!("integer"));
        assert!(timeout.get("maximum").is_none());
    }

    #[test]
    fn powershell_invocation_disables_profiles_and_interactive_prompts() {
        let args = powershell_invocation_args("Get-Content Cargo.toml");
        assert_eq!(&args[..3], ["-NoProfile", "-NonInteractive", "-Command"]);
        assert!(args[3].contains("try { & { Get-Content Cargo.toml\nif (-not $?)"));
        assert!(args[3].ends_with("} } catch { throw }"));
    }

    #[test]
    fn powershell_pwd_trims_trailing_separators_but_preserves_roots() {
        let workspace = tempfile::tempdir().unwrap();
        let root = workspace.path().ancestors().last().unwrap();
        for path in [workspace.path(), root] {
            let environment =
                powershell_process_environment(&path.join(""), "powershell", None, None);
            let pwd = environment.iter().find(|(key, _)| key == "PWD").unwrap();
            assert_eq!(pwd.1.as_os_str(), path.as_os_str());
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn powershell_enters_literal_session_directory_or_stops_before_script() {
        let root = tempfile::tempdir().unwrap();
        let session = root.path().join("代码 [a]'$under");
        let missing = root.path().join("missing");
        std::fs::create_dir(&session).unwrap();
        std::fs::write(session.join("marker.txt"), "session").unwrap();
        for constrained in [false, true] {
            // Windows PowerShell 5.1 double-escapes brackets in the parent
            // directory for relative Get-Content -LiteralPath arguments.
            let mut args = powershell_invocation_args(
                "Write-Output 'script started'; Get-Content -Path marker.txt",
            );
            if constrained {
                args[3].insert_str(
                    0,
                    "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'; ",
                );
            }
            for (target, exists) in [(&session, true), (&missing, false)] {
                // Simulate a shell starting somewhere other than the session cwd.
                let output = timeout(
                    Duration::from_secs(20),
                    Command::new(system_powershell().unwrap())
                        .args(&args)
                        .current_dir(root.path())
                        .env("PWD", target)
                        .kill_on_drop(true)
                        .output(),
                )
                .await
                .unwrap()
                .unwrap();
                let stdout = String::from_utf8_lossy(&output.stdout);
                assert_eq!(output.status.success(), exists, "{output:?}");
                if exists {
                    assert!(output.stderr.is_empty(), "{output:?}");
                    assert!(stdout.contains("session"), "{output:?}");
                } else {
                    assert!(!stdout.contains("script started"), "{output:?}");
                }
            }
        }
    }

    #[cfg_attr(not(windows), ignore = "requires PowerShell Core on PATH")]
    #[tokio::test]
    async fn powershell_invocation_retains_final_failure_and_recognizes_handled_errors() {
        #[cfg(windows)]
        let (shell, native) = (system_powershell().unwrap(), "cmd.exe /d /c exit 42");
        #[cfg(not(windows))]
        let (shell, native) = ("pwsh", "/bin/sh -c 'exit 42'");
        let workspace = tempfile::tempdir().unwrap();
        for (script, expected) in [
            (native, 42),
            (&format!("{native}; Write-Output 'recovered'"), 0),
            ("Get-Content -LiteralPath missing.txt", 1),
            (
                "Get-Content missing.txt -ErrorAction SilentlyContinue; Write-Output 'ok'",
                0,
            ),
            (
                "try { throw 'expected' } catch { Write-Output 'handled' }",
                0,
            ),
            ("Write-Warning 'warning only'", 0),
            ("[Console]::Error.WriteLine('diagnostic')", 0),
            ("param([int] $x=2)\nWrite-Output $x # comment", 0),
            ("exit 37", 37),
        ] {
            let output = timeout(
                Duration::from_secs(20),
                Command::new(shell)
                    .args(powershell_invocation_args(script))
                    .current_dir(workspace.path())
                    .env("PWD", workspace.path())
                    .kill_on_drop(true)
                    .output(),
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(output.status.code(), Some(expected), "{script}");
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn powershell_invocation_propagates_unhandled_download_failure() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let workspace = tempfile::tempdir().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let command = format!(
            "Invoke-WebRequest -UseBasicParsing -Uri http://{}/missing -OutFile file.bin -ErrorAction Stop",
            listener.local_addr().unwrap()
        );
        let serve = async {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                assert!(request.len() < 16384);
                request.push(stream.read_u8().await.unwrap());
            }
            stream
                .write_all(
                    b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await
                .unwrap();
        };
        let mut shell = Command::new(system_powershell().unwrap());
        shell
            .args(powershell_invocation_args(&command))
            .current_dir(workspace.path())
            .env("PWD", workspace.path())
            .kill_on_drop(true);
        let (_, output) = timeout(Duration::from_secs(20), async {
            tokio::join!(serve, shell.output())
        })
        .await
        .unwrap();
        let output = output.unwrap();
        assert!(!output.status.success());
        assert!(String::from_utf8_lossy(&output.stderr).contains("404"));
    }

    #[test]
    fn powershell_invocation_sets_utf8_only_in_full_language_mode() {
        let args = powershell_invocation_args("Write-Output '\u{6606}\u{4ed1}'");

        let (encoding, script) = args[3]
            .strip_prefix("if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') {")
            .unwrap()
            .split_once('}')
            .unwrap();
        assert!(encoding.contains("[Console]::OutputEncoding"));
        assert!(encoding.contains("[System.Text.UTF8Encoding]"));
        assert!(encoding.contains("$OutputEncoding"));
        assert!(script.contains("& { Write-Output '\u{6606}\u{4ed1}'\nif (-not $?)"));
    }
}
