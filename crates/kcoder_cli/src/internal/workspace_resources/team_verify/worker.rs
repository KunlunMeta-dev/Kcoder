//! Linux peer for a pinned KCoder image. The SSH account owns a private
//! grant. The caller cannot choose any path, command, account or model.
use super::*;
use anyhow::bail;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::{OsStr, OsString},
    io::{Read, Write},
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use tokio::io::{AsyncBufReadExt, AsyncReadExt};
mod assignment;
mod ledger;

const GRANT: &str = "team-worker-grant-v1.json";
const STATE: &str = "team-worker-state-v1.json";
const LIMIT: usize = 4 * 1024 * 1024;
const FRAME: u64 = 16384;
const TTL: Duration = Duration::from_secs(45);
const MAX_FRAMES: usize = 128;
fn now() -> Result<u64> {
    Ok(SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs())
}
fn atom(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Grant {
    version: u8,
    worker_id: String,
    epoch: u64,
    expires_at: u64,
    workspace: PathBuf,
    repository_id: String,
    base_commit: String,
    commit: String,
    tree: String,
    parents: Vec<String>,
}
impl Grant {
    fn read(dir: &PrivateDirectory) -> Result<Self> {
        let g: Self = serde_json::from_slice(&private_bytes(dir, GRANT, FRAME as usize)?)?;
        ensure!(
            g.version == 1
                && kcoder_types::team_work::valid_id(&g.worker_id)
                && kcoder_types::team_work::valid_id(&g.repository_id)
                && (1..=9_007_199_254_740_991).contains(&g.epoch)
                && g.expires_at > now()?
                && g.expires_at <= 253_402_300_799
                && g.workspace.is_absolute()
                && valid_git_object_id(&g.commit)
                && valid_git_object_id(&g.base_commit)
                && g.base_commit != g.commit
                && valid_git_object_id(&g.tree)
                && (1..=2).contains(&g.parents.len())
                && g.parents.iter().all(|p| valid_git_object_id(p))
                && g.parents.iter().collect::<BTreeSet<_>>().len() == g.parents.len(),
            "PILOT_REVOKED"
        );
        Ok(g)
    }

    fn artifact(&self) -> Result<String> {
        Ok(digest(&serde_json::to_vec(&(
            &self.repository_id,
            &self.base_commit,
            &self.commit,
            &self.tree,
            &self.parents,
        ))?))
    }
}

fn private_bytes(directory: &PrivateDirectory, name: &str, limit: usize) -> Result<Vec<u8>> {
    let file = directory.open_single_link_regular_file(OsStr::new(name))?;
    let info = file.metadata()?;
    // SAFETY: geteuid takes no arguments and has no side effects.
    ensure!(
        info.uid() == unsafe { libc::geteuid() }
            && info.mode() & 0o077 == 0
            && info.len() <= limit as u64,
        "PILOT_REVOKED"
    );
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= limit && bytes.len() as u64 == info.len(),
        "PILOT_REVOKED"
    );
    Ok(bytes)
}

struct Authority {
    grant: Grant,
    profile: PrivateDirectory,
    path: PathBuf,
    workspace: PrivateDirectory,
    identity: String,
    artifact: String,
    witness: String,
}
impl Authority {
    async fn open(args: &[OsString]) -> Result<Self> {
        ensure!(args.len() == 4 && args[2] == "--cwd", "PILOT_REVOKED");
        let path = kcoder_config::Settings::config_dir()?;
        ensure!(
            path.is_absolute() && dunce::canonicalize(&path)? == path,
            "PILOT_REVOKED"
        );
        let profile = PrivateDirectory::open_existing(&path)?;
        profile.verify_private_directory()?;
        let grant = Grant::read(&profile)?;
        ensure!(
            grant.workspace == Path::new(&args[3])
                && dunce::canonicalize(&grant.workspace)? == grant.workspace
                && dunce::canonicalize(std::env::current_dir()?)? == grant.workspace
                && !path.starts_with(&grant.workspace),
            "PILOT_REVOKED"
        );
        let workspace = PrivateDirectory::open_existing(&grant.workspace)?;
        let identity = workspace.directory_identity()?;
        let artifact = grant.artifact()?;
        let repository = LocalGit {
            cwd: grant.workspace.clone(),
            objects: None,
        };
        let witness = Self::witness(&repository, &identity, &artifact).await?;
        Ok(Self {
            grant,
            profile,
            path,
            workspace,
            identity,
            artifact,
            witness,
        })
    }
    async fn witness(git: &LocalGit, identity: &str, artifact: &str) -> Result<String> {
        let (common, objects) = git.source_identity().await?;
        let storage = PrivateDirectory::open_existing(&objects)?.directory_identity()?;
        Ok(digest(&serde_json::to_vec(&(
            "receiver-v1",
            identity,
            artifact,
            common,
            storage,
        ))?))
    }
    fn verify(&self) -> Result<()> {
        self.profile.verify_private_directory()?;
        ensure!(
            self.profile.directory_identity()?
                == PrivateDirectory::open_existing(&self.path)?.directory_identity()?
                && self.workspace.directory_identity()? == self.identity
                && PrivateDirectory::open_existing(&self.grant.workspace)?.directory_identity()?
                    == self.identity
                && Grant::read(&self.profile)? == self.grant,
            "PILOT_REVOKED"
        );
        Ok(())
    }
    async fn verify_artifact(&self) -> Result<()> {
        let g = &self.grant;
        let git = LocalGit {
            cwd: g.workspace.clone(),
            objects: None,
        };
        let checkout = inspect_checkout(&g.workspace, &g.workspace, &self.artifact).await?;
        ensure!(
            !checkout.dirty && checkout.head == g.commit,
            "PILOT_ARTIFACT"
        );
        let (common, _) = git.source_identity().await?;
        let _lease =
            GitWriteLease::reserve(&g.workspace, &self.identity, &common, &[&checkout.branch])?;
        let relation = git
            .execute(&["merge-base", "--is-ancestor", &g.base_commit, &g.commit])
            .await?;
        let expected = format!("{} {}", g.commit, g.parents.join(" "));
        ensure!(
            relation.status.success()
                && git
                    .text(&["rev-list", "--parents", "-n", "1", &g.commit])
                    .await?
                    == expected
                && git.text(&["rev-parse", "--verify", "HEAD^{tree}"]).await? == g.tree
                && git.text(&["rev-parse", "--verify", "HEAD"]).await? == g.commit
                && git.source_identity().await?.0 == common,
            "PILOT_ARTIFACT"
        );
        let refreshed = inspect_checkout(&g.workspace, &g.workspace, &self.artifact).await?;
        ensure!(
            !refreshed.dirty
                && refreshed.token == checkout.token
                && Self::witness(&git, &self.identity, &self.artifact).await? == self.witness,
            "PILOT_ARTIFACT"
        );
        self.verify()
    }
    fn load(&self) -> Result<ledger::Journal> {
        self.verify()?;
        let raw = match private_bytes(&self.profile, STATE, LIMIT) {
            Ok(data) => data,
            Err(e)
                if e.chain().any(|cause| {
                    cause
                        .downcast_ref::<std::io::Error>()
                        .is_some_and(|io| io.kind() == std::io::ErrorKind::NotFound)
                }) =>
            {
                return Ok(ledger::Journal::new(self));
            }
            Err(e) => return Err(e),
        };
        let journal: ledger::Journal = serde_json::from_slice(&raw)?;
        journal.validate(self)?;
        Ok(journal)
    }
    fn save(&self, state: &ledger::Journal) -> Result<()> {
        state.validate(self)?;
        let bytes = serde_json::to_vec(state)?;
        ensure!(bytes.len() <= LIMIT, "PILOT_CAPACITY");
        self.verify()?;
        self.profile.atomic_publish_staged_from_reader(
            OsStr::new(STATE),
            &mut bytes.as_slice(),
            true,
            Some(0o600),
            |file| {
                ensure!(file.metadata()?.mode() & 0o077 == 0, "PILOT_REVOKED");
                self.verify()
            },
        )?;
        self.verify()
    }
}

fn reply(output: &mut impl Write, value: &Value) -> Result<()> {
    let body = serde_json::to_vec(value)?;
    ensure!(body.len() < FRAME as usize, "PILOT_ENVELOPE");
    output.write_all(&body)?;
    output.write_all(b"\n")?;
    output.flush()?;
    Ok(())
}
pub async fn serve(args: &[OsString]) -> Result<()> {
    let assignment = if args
        .get(1)
        .is_some_and(|v| v == "--internal-team-worker-v2")
    {
        Some(assignment::Receiver::open(args)?)
    } else {
        None
    };
    let legacy = if assignment.is_none() {
        Some(Authority::open(args).await?)
    } else {
        None
    };
    let mut input = tokio::io::BufReader::new(tokio::io::stdin());
    let mut output = std::io::stdout().lock();
    if let Some(auth) = &legacy {
        let journal = auth.load()?;
        let verified = journal.current_receiver(auth) && auth.verify_artifact().await.is_ok();
        auth.verify()?;
        reply(
            &mut output,
            &json!({"version":1,"platform":"linux","workerId":auth.grant.worker_id,
        "epoch":auth.grant.epoch,"artifact":auth.artifact,"expiresAt":auth.grant.expires_at,
        "slots":1,"available":journal.available(),"heartbeatMs":15000,
        "capabilities":["anonymous-dag","committed-artifact"],
        "status":if verified {"ready"}else{"changed"}}),
        )?;
    } else if let Some(worker) = &assignment {
        reply(&mut output, &worker.hello()?)?;
    }
    let mut pulse = None;
    for _ in 0..MAX_FRAMES {
        let mut bytes = Vec::new();
        let size = tokio::time::timeout(
            Duration::from_secs(60),
            (&mut input).take(FRAME + 1).read_until(b'\n', &mut bytes),
        )
        .await??;
        if size == 0 {
            return Ok(());
        }
        ensure!(
            size <= FRAME as usize && bytes.last() == Some(&b'\n'),
            "PILOT_ENVELOPE"
        );
        let result = if let Some(auth) = &legacy {
            ledger::process(auth, &bytes, &mut pulse).await
        } else {
            assignment
                .as_ref()
                .context("PILOT_UNAVAILABLE")?
                .process(&bytes)
        };
        let response = match result {
            Ok(value) => json!({"ok":value}),
            Err(e) => {
                let reason = match e.to_string().as_str() {
                    "PILOT_ENVELOPE" => "PILOT_ENVELOPE",
                    "PILOT_STALE" => "PILOT_STALE",
                    "PILOT_HEARTBEAT" => "PILOT_HEARTBEAT",
                    "PILOT_CAPACITY" => "PILOT_CAPACITY",
                    "PILOT_ARTIFACT" => "PILOT_ARTIFACT",
                    "PILOT_STOPPED" => "PILOT_STOPPED",
                    "PILOT_REVOKED" => "PILOT_REVOKED",
                    _ => "PILOT_UNAVAILABLE",
                };
                json!({"error":reason})
            }
        };
        reply(&mut output, &response)?;
    }
    Ok(())
}
