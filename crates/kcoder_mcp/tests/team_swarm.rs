//! Optional cross-repository exercise of the real Streamable HTTP adapters.
//! The test identity is minted by an isolated Swarm database. Only loopback
//! is involved. There is no production endpoint or reusable token input.
use anyhow::{Context, Result, ensure};
use kcoder_mcp::{McpServerConfig, McpServerHandle, tool::PrivateValues};
use serde_json::{Value, json};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdout, Command},
    time::timeout,
};

struct Peer {
    process: Child,
    out: BufReader<ChildStdout>,
    _dir: tempfile::TempDir,
}

impl Peer {
    async fn open() -> Result<Self> {
        let root = PathBuf::from(
            std::env::var_os("KCODER_TEST_SWARM_ROOT")
                .context("set an isolated Swarm source root")?,
        )
        .canonicalize()?;
        let bun = PathBuf::from(
            std::env::var_os("KCODER_TEST_BUN_BIN").context("set the Bun executable")?,
        )
        .canonicalize()?;
        ensure!(
            root.join("src/http/mcp-user.ts").is_file()
                && !root.join(".env").exists()
                && !root.join(".git").exists()
                && bun.is_file(),
            "use a trusted, clean Git archive with dependencies"
        );
        let dir = tempfile::tempdir()?;
        let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/swarm-user.ts");
        let mut process = Command::new(bun)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", dir.path())
            .env("TMPDIR", dir.path())
            .env("NO_PROXY", "localhost,127.0.0.1,::1")
            .current_dir(dir.path())
            .arg("--no-install")
            .arg(script)
            .arg(&root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let out = BufReader::new(process.stdout.take().context("missing fixture pipe")?);
        Ok(Self {
            process,
            out,
            _dir: dir,
        })
    }

    async fn receive(&mut self) -> Result<Value> {
        let mut line = String::new();
        for _ in 0..128 {
            line.clear();
            let n = self.out.read_line(&mut line).await?;
            ensure!((1..=8192).contains(&n), "missing or oversized Swarm status");
            if let Some(body) = line.strip_prefix("kcoder-fixture ") {
                return serde_json::from_str(body).context("invalid fixture envelope");
            }
        }
        anyhow::bail!("missing fixture status")
    }

    async fn step(&mut self, step: &str) -> Result<()> {
        let stdin = self.process.stdin.as_mut().context("fixture stopped")?;
        stdin.write_all(format!("{step}\n").as_bytes()).await?;
        stdin.flush().await?;
        if step == "close" {
            ensure!(
                self.process.wait().await?.success(),
                "unclean fixture shutdown"
            );
        } else {
            let ack = self.receive().await?;
            ensure!(
                ack["step"] == step && ack["tasks"] == 1,
                "unexpected task ownership or duplicate task"
            );
        }
        Ok(())
    }
}

async fn connect(info: &Value, identity: &str) -> Result<McpServerHandle> {
    let port = info["port"]
        .as_u64()
        .filter(|p| (1024..=65535).contains(p))
        .context("invalid fixture port")?;
    let token = info[identity]
        .as_str()
        .filter(|v| v.starts_with("aswt_"))
        .context("missing fixture token")?;
    let config: McpServerConfig = serde_json::from_value(json!({
        "name":"swarm-user-test","transport":"http",
        "url":format!("http://127.0.0.1:{port}/mcp-user"),
        "headers":{"Authorization":format!("Bearer {token}")},
        "policy":{"enabled_tools":["send-task","get-tasks","get-task-details"]},
    }))?;
    let values = PrivateValues::new([token.to_owned()])?;
    let (handle, tools) = kcoder_mcp::connect_server_with_private_values(&config, None, values)
        .await
        .map_err(|e| {
            anyhow::anyhow!(
                "MCP initialization failed: {:?}",
                kcoder_mcp::failure::failure_reason(&e)
            )
        })?;
    ensure!(
        tools.len() == 3,
        "tools outside the user pilot were exposed"
    );
    for expected in ["send-task", "get-tasks", "get-task-details"] {
        ensure!(
            tools.iter().filter(|t| t.name == expected).count() == 1,
            "Swarm user tool unavailable: {expected}"
        );
    }
    Ok(handle)
}

async fn exercise() -> Result<()> {
    let mut peer = Peer::open().await?;
    let info = peer.receive().await?;
    let owner = connect(&info, "owner").await?;
    let other = connect(&info, "peer").await?;
    let task = "Synthetic release summary for a local fixture";
    let accepted = owner
        .lock()
        .await
        .call_tool("send-task", json!({"task":task}))
        .await
        .context("send was not confirmed")?;
    ensure!(!accepted.is_error, "user task refused");
    let id = accepted
        .structured_content
        .as_ref()
        .and_then(|v| v["task"]["id"].as_str())
        .filter(|s| s.len() == 36)
        .context("missing server task identity")?
        .to_owned();
    let query = json!({"taskId":id});
    ensure!(
        owner
            .lock()
            .await
            .call_tool("cancel-task", query.clone())
            .await
            .is_err(),
        "out-of-scope control was not refused"
    );
    peer.step("count").await?;
    let foreign = other
        .lock()
        .await
        .call_tool("get-tasks", json!({"includeFull":true,"limit":50}))
        .await?;
    ensure!(
        !foreign.is_error
            && foreign
                .structured_content
                .as_ref()
                .is_some_and(|v| v["tasks"].as_array().is_some_and(Vec::is_empty)),
        "foreign task was visible"
    );
    let withheld = other
        .lock()
        .await
        .call_tool("get-task-details", query.clone())
        .await?;
    ensure!(
        withheld.is_error && !serde_json::to_string(&withheld)?.contains(task),
        "other user received task data"
    );
    peer.step("complete").await?;
    // Simulate reconnect by discarding the original client. Only an exact
    // task query is allowed. Never replay the earlier send.
    owner.lock().await.close();
    let reader = connect(&info, "owner").await?;
    let report = reader
        .lock()
        .await
        .call_tool("get-task-details", query.clone())
        .await?;
    ensure!(
        !report.is_error
            && report
                .structured_content
                .as_ref()
                .is_some_and(|v| v["task"]["id"] == id
                    && v["task"]["status"] == "completed"
                    && v["task"]["output"] == "LOCAL_FIXTURE_VERIFIED"),
        "original task proof unavailable"
    );
    peer.step("revoke").await?;
    let revoked = reader
        .lock()
        .await
        .call_tool("get-task-details", query)
        .await;
    ensure!(
        revoked.is_err() || revoked.as_ref().is_ok_and(|v| v.is_error),
        "revocation not enforced"
    );
    peer.step("count").await?;
    other.lock().await.close();
    reader.lock().await.close();
    peer.step("close").await?;
    println!(
        "swarm_mcp_user created=1 owner_routed=1 peer_reads=0 restored_result=1 after_revoke=0"
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires KCODER_TEST_BUN_BIN and KCODER_TEST_SWARM_ROOT in an isolated lab"]
async fn team_swarm_user_http_delegates_once_and_rechecks_authority() -> Result<()> {
    timeout(Duration::from_secs(50), exercise()).await?
}
