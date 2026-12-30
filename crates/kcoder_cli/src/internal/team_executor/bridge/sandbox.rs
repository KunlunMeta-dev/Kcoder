//! Inside the empty network namespace the CLI can reach only this one-use
//! loopback endpoint. The host, not this relay, validates the request.
use super::*;
use std::{
    io,
    net::{Shutdown, TcpListener},
    os::unix::net::UnixStream,
    process::{Command, Stdio},
    thread,
};

pub(in crate::team_executor) fn enter(args: &[std::ffi::OsString]) -> Result<i32> {
    ensure!(
        args.len() == 4
            && std::env::current_exe()? == std::path::Path::new("/runtime/kcoder")
            && std::env::current_dir()? == std::path::Path::new("/work"),
        "team_executor_invalid_relay"
    );
    let model = args[3].to_str().context("team_executor_invalid_model")?;
    ensure!(
        kcoder_types::team_work::TeamExecution::valid_model(model),
        "team_executor_invalid_model"
    );
    let nonce = std::env::var("KCODER_BRIDGE_NONCE")?;
    ensure!(
        uuid::Uuid::parse_str(&nonce).is_ok(),
        "team_executor_invalid_relay"
    );
    let socket = TcpListener::bind(("127.0.0.1", 0))?;
    let base = format!("http://127.0.0.1:{}", socket.local_addr()?.port());
    let mut child = match args[2].to_str() {
        Some("codex") => {
            let mut c = Command::new("/opt/codex");
            c.env_clear().env("CODEX_HOME","/home/agent").env("CODEX_API_KEY",&nonce)
              .args(["exec","--model",model,"--ephemeral","--ignore-user-config","--json","--skip-git-repo-check",
                  "--sandbox","read-only","-c","web_search=\"disabled\"","-c","approval_policy=\"never\"",
                  "-c","model_provider=\"kcoder\"","-c"])
              .arg(format!(r#"model_providers.kcoder={{name="KCoder",base_url="{base}/v1",wire_api="responses",env_key="CODEX_API_KEY",request_max_retries=0,stream_max_retries=0}}"#))
              .arg("-");
            c
        }
        Some("claude") => {
            let mut c = Command::new("/opt/claude");
            c.env_clear()
                .env("ANTHROPIC_BASE_URL", &base)
                .env("ANTHROPIC_API_KEY", &nonce)
                .env("DISABLE_AUTOUPDATER", "1")
                .env("DISABLE_TELEMETRY", "1")
                .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
                .env("CLAUDE_CODE_MAX_RETRIES", "0")
                .args([
                    "--bare",
                    "--model",
                    model,
                    "--print",
                    "--output-format",
                    "json",
                    "--max-turns",
                    "1",
                    "--tools",
                    "",
                    "--strict-mcp-config",
                    "--mcp-config",
                    r#"{"mcpServers":{}}"#,
                    "--no-session-persistence",
                ]);
            c
        }
        _ => anyhow::bail!("team_executor_unsupported"),
    };
    // No descriptor for the service credential or cleanup witness enters
    // the child. Both sockets have CLOEXEC and are scoped to this process.
    thread::Builder::new()
        .name("team-loopback".into())
        .spawn(move || -> io::Result<()> {
            let (mut local, _) = socket.accept()?;
            drop(socket);
            let mut host = UnixStream::connect("/run/turn.sock")?;
            let mut reader = local.try_clone()?;
            let mut writer = host.try_clone()?;
            thread::Builder::new()
                .name("team-request".into())
                .spawn(move || {
                    let _ = io::copy(&mut reader, &mut writer);
                    let _ = writer.shutdown(Shutdown::Write);
                })?;
            io::copy(&mut host, &mut local)?;
            let _ = local.shutdown(Shutdown::Both);
            Ok(())
        })?;
    let status = child
        .env("HOME", "/home/agent")
        .env("PATH", "/opt")
        .env("LANG", "C.UTF-8")
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::null())
        .status()?;
    Ok(status.code().unwrap_or(1))
}
