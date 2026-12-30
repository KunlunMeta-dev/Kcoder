//! Explicit local pilot. A live PTY owns a single checkout, cache and
//! cooperative test-port reservation. Release follows the owned terminal.
use super::{GitWriteLease, hex_sha256, pilot};
use anyhow::{Context, Result, ensure};
use kcoder_config::{PrivateDirectory, PrivateFileLock, PrivateTempDir};
use portable_pty::CommandBuilder;
use std::{
    net::{Ipv4Addr, TcpListener},
    os::linux::net::SocketAddrExt,
    os::unix::net::{SocketAddr, UnixDatagram},
    path::{Path, PathBuf},
};

struct Port {
    number: u16,
    _claim: UnixDatagram,
}

impl Port {
    fn acquire(requested: u16) -> Result<Self> {
        ensure!(
            requested == 0 || requested >= 1024,
            "team_test_port_invalid"
        );
        for _ in 0..16 {
            // A non-participating process may already own the requested port.
            // A cooperative reservation remains held after the local probe is
            // dropped, so the actual test service can bind its own listener.
            let probe = TcpListener::bind((Ipv4Addr::LOCALHOST, requested))
                .context("team_test_port_busy")?;
            let number = probe.local_addr()?.port();
            let key = format!("kcoder-team-port-{number}");
            let address = SocketAddr::from_abstract_name(key.as_bytes())?;
            match UnixDatagram::bind_addr(&address) {
                Ok(socket) => {
                    return Ok(Self {
                        number,
                        _claim: socket,
                    });
                }
                Err(error) if requested == 0 && error.kind() == std::io::ErrorKind::AddrInUse => {
                    continue;
                }
                Err(error) => return Err(error).context("team_test_port_busy"),
            }
        }
        anyhow::bail!("team_test_port_busy")
    }
}

enum Writer {
    Checkout(Box<(GitWriteLease, super::write_lease::TerminalCheckout)>),
    Directory { _held: Vec<PrivateFileLock> },
}

pub struct TerminalSite {
    path: PathBuf,
    handle: PrivateDirectory,
    writer: Writer,
    port: Port,
    cache: PrivateTempDir,
    site_id: String,
    head: Option<String>,
}

impl TerminalSite {
    pub(crate) async fn acquire(root: &Path, cwd: &Path, session: &str) -> Result<Option<Self>> {
        if !kcoder_host_transport::process::team_pilot_parent_matches()
            || std::env::var_os("KCODER_TEAM_SITE_PILOT").is_none_or(|v| v != "1")
        {
            return Ok(None);
        }
        let requested = match std::env::var_os("KCODER_TEAM_SITE_PORT") {
            None => 0,
            Some(value) => value
                .to_str()
                .context("team_test_port_invalid")?
                .parse::<u16>()
                .context("team_test_port_invalid")?,
        };
        let path = dunce::canonicalize(cwd)?;
        ensure!(path.starts_with(root), "git_workspace_changed");
        pilot::verify_host(&path)?;
        let handle = PrivateDirectory::open_existing(&path)?;
        let mut checkout = false;
        for parent in path.ancestors().take_while(|p| p.starts_with(root)) {
            match std::fs::symlink_metadata(parent.join(".git")) {
                Ok(file) => {
                    ensure!(file.is_dir() || file.is_file(), "git_workspace_changed");
                    checkout = true;
                    break;
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
        let (writer, head) = if checkout {
            let lease = GitWriteLease::acquire(&path, None).await?;
            let head = lease.baseline().await?;
            let checkpoint = lease.terminal_checkout(&head).await?;
            (Writer::Checkout(Box::new((lease, checkpoint))), Some(head))
        } else {
            (
                Writer::Directory {
                    _held: pilot::editor(root)?,
                },
                None,
            )
        };
        let port = Port::acquire(requested)?;
        let cache = kcoder_config::create_private_temp_dir("team-build")?;
        let site_id = hex_sha256(&serde_json::to_vec(&(
            "terminal-site-v1",
            session,
            handle.directory_identity()?,
            head.as_deref(),
            port.number,
            uuid::Uuid::new_v4().to_string(),
        ))?);
        let lease = Self {
            path,
            handle,
            writer,
            port,
            cache,
            site_id,
            head,
        };
        lease.verify()?;
        Ok(Some(lease))
    }

    pub fn port(&self) -> u16 {
        self.port.number
    }
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn isolated_shell(&self) -> CommandBuilder {
        let mut command = CommandBuilder::new("/bin/bash");
        command.args(["--noprofile", "--norc", "-i"]);
        command.env_clear();
        command.env("PATH", "/usr/bin:/bin");
        command.env("HOME", self.cache.path());
        command.env("TMPDIR", self.cache.path());
        command.env("LANG", "C.UTF-8");
        command.env("HISTFILE", "/dev/null");
        command.env("GIT_CONFIG_NOSYSTEM", "1");
        command
    }

    pub(crate) fn configure(&self, command: &mut CommandBuilder) {
        command.env("CARGO_TARGET_DIR", self.cache.path());
        command.env("KCODER_TEAM_TEST_PORT", self.port.number.to_string());
        command.env("KCODER_TEAM_SITE_ID", &self.site_id);
        if let Some(head) = &self.head {
            command.env("KCODER_TEAM_SITE_HEAD", head);
        } else {
            command.env_remove("KCODER_TEAM_SITE_HEAD");
        }
        for (name, _) in std::env::vars_os() {
            if let Some(name) = name.to_str()
                && (name.starts_with("KCODER_TEAM_EXECUTOR")
                    || matches!(
                        name,
                        "KCODER_TEAM_PILOT_PARENT"
                            | "KCODER_TEAM_PILOT"
                            | "KCODER_TEAM_SITE_PILOT"
                            | "KCODER_TEAM_SITE_PORT"
                    ))
            {
                command.env_remove(name);
            }
        }
    }

    /// Revalidate directory handles on input, without running Git per key.
    pub(crate) fn verify(&self) -> Result<()> {
        pilot::verify_host(&self.path)?;
        ensure!(
            PrivateDirectory::open_existing(&self.path)
                .context("git_workspace_changed")?
                .directory_identity()?
                == self.handle.directory_identity()?,
            "git_workspace_changed"
        );
        if let Writer::Checkout(lease) = &self.writer {
            lease
                .0
                .check_terminal(&lease.1)
                .context("git_workspace_changed")?;
        }
        Ok(())
    }
}
