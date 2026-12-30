//! Private, read-only, one-slot Worker. The coordinator never supplies input
//! paths. Only numeric summaries of a separately approved input set may leave.
use super::*;

const POLICY: &str = "team-worker-grant-v2.json";
const JOURNAL: &str = "team-worker-state-v2.json";
const MUTEX: &str = "team-worker-state-v2.lock";
const EXECUTOR: &str = "team-worker-execution-v2.lock";
const FILE_LIMIT: usize = 1 << 20;
const TOTAL_LIMIT: usize = 16 << 20;
const JOB_LIMIT: usize = 2048;
// A controller may have reserved the last slot before another process
// consumed it. Leave room for the full controller backlog to withdraw.
const STOP_RESERVE: usize = 256;

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Policy {
    version: u8,
    worker_id: String,
    epoch: u64,
    expires_at: u64,
    workspace: PathBuf,
    tasks: Vec<String>,
    mode: String,
    inputs: Vec<(String, String)>,
}

impl Policy {
    fn read(profile: &PrivateDirectory) -> Result<Self> {
        let p: Self = serde_json::from_slice(&private_bytes(profile, POLICY, FRAME as usize)?)?;
        let mut names = BTreeSet::new();
        ensure!(
            p.version == 2
                && kcoder_types::team_work::valid_id(&p.worker_id)
                && (1..=9_007_199_254_740_991).contains(&p.epoch)
                && (1..=253_402_300_799).contains(&p.expires_at)
                && matches!(p.mode.as_str(), "ready" | "draining" | "revoked")
                && (1..=2).contains(&p.tasks.len())
                && p.tasks
                    .iter()
                    .all(|s| matches!(s.as_str(), "text-metrics" | "json-audit"))
                && p.tasks.iter().collect::<BTreeSet<_>>().len() == p.tasks.len()
                && (1..=64).contains(&p.inputs.len())
                && p.inputs.iter().all(|(name, sha)| {
                    let mut components = Path::new(name).components();
                    matches!(components.next(),Some(Component::Normal(n)) if n == OsStr::new(name))
                        && components.next().is_none()
                        && name.len() <= 192
                        && !name.starts_with('.')
                        && !name.chars().any(char::is_control)
                        && names.insert(name)
                        && atom(sha)
                }),
            "PILOT_REVOKED"
        );
        Ok(p)
    }

    fn mode(&self) -> Result<&str> {
        Ok(if self.expires_at <= now()? {
            "revoked"
        } else {
            &self.mode
        })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    action: String,
    binding: String,
    epoch: u64,
    artifact: String,
    permit: String,
    task: String,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Summary {
    files: usize,
    bytes: usize,
    lines: usize,
    words: usize,
    valid: usize,
    invalid: usize,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Job {
    permit: String,
    task: String,
    until: u64,
    state: String,
    released: bool,
    summary: Option<Summary>,
}

impl Job {
    fn terminal(&self) -> bool {
        matches!(
            self.state.as_str(),
            "completed" | "failed" | "cancelled" | "interrupted"
        )
    }

    fn starts(&self) -> u8 {
        u8::from(!matches!(self.state.as_str(), "claimed" | "cancelled"))
    }

    fn view(&self, r: &Request) -> Result<Value> {
        let starts = self.starts();
        let result_ref = self
            .summary
            .as_ref()
            .map(serde_json::to_vec)
            .transpose()?
            .map(|bytes| digest(&bytes));
        let receipt = self
            .released
            .then(|| {
                serde_json::to_vec(&(
                    &r.binding,
                    &self.permit,
                    &r.artifact,
                    &self.task,
                    &self.state,
                    starts,
                    &result_ref,
                ))
            })
            .transpose()?
            .map(|bytes| digest(&bytes));
        Ok(
            json!({"binding":r.binding,"permit":self.permit,"task":self.task,"state":self.state,
            "resultRef":result_ref, "starts":starts,"leaseUntil":self.until,"receipt":receipt,"actual":self.released.then_some(starts),
            "summary":if r.action=="fetch" {self.summary.as_ref()}else{None}}),
        )
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Journal {
    version: u8,
    witness: String,
    jobs: BTreeMap<String, Job>,
}

impl Journal {
    fn idle(&self) -> bool {
        self.jobs.values().all(|job| job.released)
    }
    fn verify(&self, worker: &Receiver) -> Result<()> {
        let mut permits = BTreeSet::new();
        ensure!(
            self.version == 2
                && self.witness == worker.witness
                && self.jobs.len() <= JOB_LIMIT + STOP_RESERVE
                && self
                    .jobs
                    .values()
                    .filter(|job| job.state != "cancelled")
                    .count()
                    <= JOB_LIMIT
                && self.jobs.values().filter(|job| !job.released).count() <= 1
                && self.jobs.iter().all(|(key, job)| {
                    atom(key)
                        && atom(&job.permit)
                        && permits.insert(&job.permit)
                        && worker.policy.tasks.contains(&job.task)
                        && job.until > 0
                        && job.until <= 253_402_300_799
                        && (job.terminal()
                            || matches!(job.state.as_str(), "claimed" | "running" | "stopping"))
                        && (!job.released || job.terminal())
                        && (job.state == "completed") == job.summary.is_some()
                        && job.summary.as_ref().is_none_or(|s| {
                            s.files == worker.policy.inputs.len()
                                && s.bytes <= TOTAL_LIMIT
                                && s.words <= s.bytes
                                && s.lines <= s.bytes
                                && if job.task == "json-audit" {
                                    s.valid.checked_add(s.invalid) == Some(s.files)
                                        && s.lines == 0
                                        && s.words == 0
                                } else {
                                    s.valid == 0 && s.invalid == 0
                                }
                        })
                }),
            "PILOT_STALE"
        );
        Ok(())
    }
}

pub(super) struct Receiver {
    profile: PrivateDirectory,
    profile_path: PathBuf,
    workspace: PrivateDirectory,
    policy: Policy,
    witness: String,
    artifact: String,
}

impl Receiver {
    pub(super) fn open(args: &[OsString]) -> Result<Self> {
        ensure!(args.len() == 4 && args[2] == "--cwd", "PILOT_REVOKED");
        let path = kcoder_config::Settings::config_dir()?;
        ensure!(
            path.is_absolute() && dunce::canonicalize(&path)? == path,
            "PILOT_REVOKED"
        );
        let profile = PrivateDirectory::open_existing(&path)?;
        profile.verify_private_directory()?;
        let policy = Policy::read(&profile)?;
        let cwd = &policy.workspace;
        ensure!(
            cwd.is_absolute()
                && cwd == Path::new(&args[3])
                && dunce::canonicalize(cwd)? == *cwd
                && dunce::canonicalize(std::env::current_dir()?)? == *cwd
                && !path.starts_with(cwd)
                && !cwd.starts_with(&path),
            "PILOT_REVOKED"
        );
        let workspace = PrivateDirectory::open_existing(cwd)?;
        let artifact = digest(&serde_json::to_vec(&(&policy.tasks, &policy.inputs))?);
        let witness = digest(&serde_json::to_vec(&(
            &policy.worker_id,
            policy.epoch,
            &artifact,
            profile.directory_identity()?,
            workspace.directory_identity()?,
        ))?);
        Ok(Self {
            profile,
            profile_path: path,
            workspace,
            policy,
            artifact,
            witness,
        })
    }

    fn verify(&self) -> Result<()> {
        self.profile.verify_private_directory()?;
        ensure!(
            self.profile.directory_identity()?
                == PrivateDirectory::open_existing(&self.profile_path)?.directory_identity()?
                && self.workspace.directory_identity()?
                    == PrivateDirectory::open_existing(&self.policy.workspace)?
                        .directory_identity()?
                && Policy::read(&self.profile)? == self.policy,
            "PILOT_REVOKED"
        );
        Ok(())
    }

    fn load(&self) -> Result<Journal> {
        self.verify()?;
        let journal: Journal = match private_bytes(&self.profile, JOURNAL, LIMIT) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(e)
                if e.chain().any(|cause| {
                    cause
                        .downcast_ref::<std::io::Error>()
                        .is_some_and(|io| io.kind() == std::io::ErrorKind::NotFound)
                }) =>
            {
                Journal {
                    version: 2,
                    witness: self.witness.clone(),
                    jobs: BTreeMap::new(),
                }
            }
            Err(e) => return Err(e),
        };
        journal.verify(self)?;
        Ok(journal)
    }

    fn save(&self, journal: &Journal) -> Result<()> {
        journal.verify(self)?;
        let bytes = serde_json::to_vec(journal)?;
        ensure!(bytes.len() <= LIMIT, "PILOT_CAPACITY");
        self.profile.atomic_publish_staged_from_reader(
            OsStr::new(JOURNAL),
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

    pub(super) fn hello(&self) -> Result<Value> {
        let journal = self.load()?;
        let full = journal.jobs.len() >= JOB_LIMIT;
        let status = match self.policy.mode()? {
            "ready" if full => "draining",
            mode => mode,
        };
        // SAFETY: geteuid takes no arguments and does not modify process state.
        let uid = unsafe { libc::geteuid() };
        Ok(
            json!({"version":2,"workerId":self.policy.worker_id,"epoch":self.policy.epoch,
            "artifact":self.artifact,"tasks":self.policy.tasks,"status":status,
            "expiresAt":self.policy.expires_at,"available":u8::from(status == "ready" && journal.idle()),"uid":uid,
            "witness":self.witness,"workspace":self.policy.workspace}),
        )
    }

    fn evaluate(&self, r: &Request) -> Result<Summary> {
        let mut summary = Summary::default();
        let begin = Instant::now();
        for (name, sha) in &self.policy.inputs {
            self.verify()?;
            ensure!(
                begin.elapsed() < Duration::from_secs(10) && self.policy.mode()? != "revoked",
                "PILOT_REVOKED"
            );
            let file = self
                .workspace
                .open_single_link_regular_file(OsStr::new(name))?;
            let size = file.metadata()?.len();
            ensure!(
                size <= FILE_LIMIT as u64 && summary.bytes + size as usize <= TOTAL_LIMIT,
                "PILOT_CAPACITY"
            );
            let mut bytes = Vec::with_capacity(size as usize);
            file.take(FILE_LIMIT as u64 + 1).read_to_end(&mut bytes)?;
            ensure!(
                bytes.len() as u64 == size && digest(&bytes) == *sha,
                "PILOT_ARTIFACT"
            );
            summary.files += 1;
            summary.bytes += bytes.len();
            if r.task == "json-audit" {
                if serde_json::from_slice::<Value>(&bytes).is_ok() {
                    summary.valid += 1;
                } else {
                    summary.invalid += 1;
                }
            } else {
                let text = std::str::from_utf8(&bytes)?;
                summary.lines += text.lines().count();
                summary.words += text.split_whitespace().count();
            }
            // The short state lock is not held while processing input. Another
            // connection can persist stop intent without stealing this lease.
            if self
                .load()?
                .jobs
                .get(&r.binding)
                .is_none_or(|job| job.state != "running" || job.permit != r.permit)
            {
                bail!("PILOT_STOPPED");
            }
        }
        Ok(summary)
    }

    pub(super) fn process(&self, bytes: &[u8]) -> Result<Value> {
        let r: Request =
            serde_json::from_slice(bytes).map_err(|_| anyhow::anyhow!("PILOT_ENVELOPE"))?;
        ensure!(
            atom(&r.binding)
                && atom(&r.permit)
                && matches!(
                    r.action.as_str(),
                    "inspect" | "claim" | "execute" | "stop" | "release" | "fetch"
                ),
            "PILOT_ENVELOPE"
        );
        ensure!(
            r.epoch == self.policy.epoch
                && r.artifact == self.artifact
                && self.policy.tasks.contains(&r.task),
            "PILOT_STALE"
        );
        if r.action == "claim" {
            ensure!(self.policy.mode()? == "ready", "PILOT_REVOKED");
        }
        let lock = || {
            self.profile
                .try_exclusive_lock_guard(OsStr::new(MUTEX))?
                .context("PILOT_CAPACITY")
        };
        let guard = lock()?;
        let mut j = self.load()?;
        let mut changed = false;
        if !j.jobs.contains_key(&r.binding) {
            if r.action == "inspect" {
                return Ok(
                    json!({"binding":r.binding,"permit":r.permit,"task":r.task,"state":"absent",
                    "resultRef":null,"starts":0,"leaseUntil":null,"actual":null,"receipt":null,"summary":null}),
                );
            }
            ensure!(r.action == "claim" || r.action == "stop", "PILOT_STALE");
            let cancelled = r.action == "stop";
            ensure!(
                if cancelled {
                    j.jobs.len() < JOB_LIMIT + STOP_RESERVE
                } else {
                    j.idle() && j.jobs.len() < JOB_LIMIT
                },
                "PILOT_CAPACITY"
            );
            j.jobs.insert(
                r.binding.clone(),
                Job {
                    permit: r.permit.clone(),
                    task: r.task.clone(),
                    until: (now()? + 45).min(self.policy.expires_at),
                    // A never-claimed cancellation owns no execution slot,
                    // even while another binding is actively running.
                    state: if cancelled { "cancelled" } else { "claimed" }.into(),
                    released: cancelled,
                    summary: None,
                },
            );
            changed = true;
        }
        let job = j.jobs.get_mut(&r.binding).context("PILOT_STALE")?;
        ensure!(r.permit == job.permit && r.task == job.task, "PILOT_STALE");
        match r.action.as_str() {
            "claim" => ensure!(job.state == "claimed", "PILOT_STALE"),
            "execute" => {
                ensure!(job.state != "cancelled", "PILOT_STOPPED");
                if job.state == "claimed" {
                    ensure!(
                        self.policy.mode()? == "ready" && now()? < job.until,
                        "PILOT_REVOKED"
                    );
                    let _running = self
                        .profile
                        .try_exclusive_lock_guard(OsStr::new(EXECUTOR))?
                        .context("PILOT_CAPACITY")?;
                    job.state = "running".into();
                    self.save(&j)?;
                    drop(guard);
                    let result = self.evaluate(&r);
                    let _guard = lock()?;
                    let mut journal = self.load()?;
                    let old = journal.jobs.get_mut(&r.binding).context("PILOT_STALE")?;
                    ensure!(
                        old.permit == r.permit
                            && matches!(old.state.as_str(), "running" | "stopping"),
                        "PILOT_STALE"
                    );
                    if old.state == "stopping" || self.policy.mode()? == "revoked" {
                        old.state = "interrupted".into();
                    } else if let Ok(summary) = result {
                        old.summary = Some(summary);
                        old.state = "completed".into();
                    } else {
                        old.state = "failed".into();
                    }
                    let view = old.view(&r)?;
                    self.save(&journal)?;
                    return Ok(view);
                }
            }
            "stop" if !job.terminal() => {
                let next = if job.state == "claimed" {
                    "cancelled"
                } else if self
                    .profile
                    .try_exclusive_lock_guard(OsStr::new(EXECUTOR))?
                    .is_some()
                {
                    "interrupted"
                } else {
                    "stopping"
                };
                changed = job.state != next;
                job.state = next.into();
            }
            "release" => {
                ensure!(job.terminal(), "PILOT_STALE");
                changed = !job.released;
                job.released = true;
            }
            "fetch" => ensure!(
                self.policy.mode()? != "revoked" && job.released && job.state == "completed",
                "PILOT_REVOKED"
            ),
            _ => {}
        }
        let view = job.view(&r)?;
        if changed {
            self.save(&j)?;
        }
        self.verify()?;
        if r.action == "fetch" {
            ensure!(self.policy.mode()? != "revoked", "PILOT_REVOKED");
        }
        Ok(view)
    }
}
