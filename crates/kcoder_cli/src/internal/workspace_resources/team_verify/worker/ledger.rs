use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Request {
    action: String,
    binding: String,
    registration: u64,
    permit: Option<String>,
    plan_hash: Option<String>,
    edges: Option<Vec<Vec<u8>>>,
}
impl Request {
    fn parse(bytes: &[u8]) -> Result<Self> {
        let row: Self =
            serde_json::from_slice(bytes).map_err(|_| anyhow::anyhow!("PILOT_ENVELOPE"))?;
        let count = serde_json::from_slice::<Value>(bytes)?
            .as_object()
            .map_or(0, |v| v.len());
        let expected = match row.action.as_str() {
            "register" | "heartbeat" | "claim" | "stop" | "report" | "release" | "inspect" => 3,
            "arm" => 5,
            "execute" => 6,
            _ => bail!("PILOT_ENVELOPE"),
        };
        ensure!(
            count == expected
                && atom(&row.binding)
                && (1..=9_007_199_254_740_991).contains(&row.registration)
                && (expected < 5
                    || (row.permit.as_deref().is_some_and(atom)
                        && row.plan_hash.as_deref().is_some_and(atom)))
                && (expected != 6 || row.edges.is_some()),
            "PILOT_ENVELOPE"
        );
        Ok(row)
    }
}
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Report {
    order: Vec<u8>,
    actual: u32,
    artifact: String,
}
fn evaluate(edges: &[Vec<u8>], artifact: &str) -> Result<Report> {
    ensure!(
        (1..=32).contains(&edges.len())
            && edges.iter().map(Vec::len).sum::<usize>() <= 128
            && edges
                .iter()
                .all(|deps| deps.iter().all(|d| usize::from(*d) < edges.len())
                    && deps.iter().collect::<BTreeSet<_>>().len() == deps.len()),
        "PILOT_ENVELOPE"
    );
    let mut order = Vec::new();
    while order.len() < edges.len() {
        let next = edges
            .iter()
            .enumerate()
            .find(|(n, deps)| {
                !order.contains(&(*n as u8)) && deps.iter().all(|d| order.contains(d))
            })
            .context("PILOT_ENVELOPE")?;
        order.push(next.0 as u8);
    }
    Ok(Report {
        order,
        actual: edges.iter().map(|d| 1 + d.len() as u32).sum(),
        artifact: artifact.into(),
    })
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Run {
    registration: u64,
    epoch: u64,
    artifact: String,
    state: String,
    permit: Option<String>,
    plan: Option<String>,
    result: Option<Report>,
    released: bool,
}
impl Run {
    fn new(auth: &Authority, registration: u64, state: &str) -> Self {
        Self {
            registration,
            epoch: auth.grant.epoch,
            artifact: auth.artifact.clone(),
            state: state.into(),
            permit: None,
            plan: None,
            result: None,
            released: false,
        }
    }
    fn valid(&self) -> bool {
        let armed = matches!(self.state.as_str(), "armed" | "completed" | "reported");
        let done = matches!(self.state.as_str(), "completed" | "reported");
        self.registration > 0
            && self.epoch > 0
            && atom(&self.artifact)
            && matches!(
                self.state.as_str(),
                "claimed" | "armed" | "completed" | "reported" | "stopped"
            )
            && self.permit.is_some() == armed
            && self.plan.is_some() == armed
            && self.permit.as_deref().is_none_or(atom)
            && self.plan.as_deref().is_none_or(atom)
            && self.result.is_some() == done
            && (!self.released || matches!(self.state.as_str(), "reported" | "stopped"))
            && self.result.as_ref().is_none_or(|r| {
                r.artifact == self.artifact
                    && (1..=160).contains(&r.actual)
                    && (1..=32).contains(&r.order.len())
                    && r.order.iter().all(|i| usize::from(*i) < r.order.len())
                    && r.order.iter().collect::<BTreeSet<_>>().len() == r.order.len()
            })
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Journal {
    version: u8,
    worker: String,
    #[serde(default)]
    witness: String,
    epoch: u64,
    registration: u64,
    binding: Option<String>,
    runs: BTreeMap<String, Run>,
}
impl Journal {
    pub(super) fn new(auth: &Authority) -> Self {
        Self {
            version: 1,
            worker: auth.grant.worker_id.clone(),
            witness: auth.witness.clone(),
            epoch: auth.grant.epoch,
            registration: 0,
            binding: None,
            runs: BTreeMap::new(),
        }
    }
    pub(super) fn available(&self) -> u8 {
        u8::from(self.runs.values().all(|row| row.released))
    }
    pub(super) fn current_receiver(&self, auth: &Authority) -> bool {
        if self.epoch < auth.grant.epoch {
            return self.available() == 1;
        }
        self.witness == auth.witness
    }
    pub(super) fn validate(&self, auth: &Authority) -> Result<()> {
        let mut serial = BTreeSet::new();
        let mut permits = BTreeSet::new();
        ensure!(
            self.version == 1
                && self.worker == auth.grant.worker_id
                && self.epoch <= auth.grant.epoch
                && self.binding.as_deref().is_none_or(atom)
                && self.binding.is_some() == (self.registration > 0)
                && self.runs.len() <= 2048
                && self.runs.iter().all(|(binding, r)| atom(binding)
                    && r.valid()
                    && serial.insert(r.registration)
                    && r.epoch <= self.epoch
                    && r.registration <= self.registration
                    && (r.registration == self.registration)
                        == (self.binding.as_ref() == Some(binding))
                    && (r.released || r.registration == self.registration)
                    && r.permit.as_ref().is_none_or(|p| permits.insert(p))),
            "PILOT_STALE"
        );
        Ok(())
    }
    fn view(&self, r: &Request) -> Value {
        let run = self.runs.get(&r.binding);
        let done = run.is_some_and(|row| row.result.is_some());
        json!({"binding":r.binding,"registration":r.registration,
            "state":run.map_or("absent",|row|row.state.as_str()),
            "released":run.is_some_and(|row|row.released),"starts":u8::from(done),
            "permit":run.filter(|_|done).and_then(|row|row.permit.as_ref()),
            "result":run.and_then(|row|row.result.as_ref())})
    }

    fn change(&mut self, auth: &Authority, r: &Request, pulse: &mut Option<Pulse>) -> Result<bool> {
        let key = &r.binding;
        let same = self.binding.as_ref() == Some(key) && self.registration == r.registration;
        let row = self.runs.get(key);
        ensure!(
            row.is_none_or(|v| v.registration == r.registration),
            "PILOT_STALE"
        );
        if r.action == "inspect" {
            return Ok(false);
        }
        if matches!(
            r.action.as_str(),
            "register" | "heartbeat" | "claim" | "arm" | "execute"
        ) {
            ensure!(self.current_receiver(auth), "PILOT_ARTIFACT");
        }
        if r.action == "register" || (r.action == "stop" && row.is_none()) {
            ensure!(same || r.registration > self.registration, "PILOT_STALE");
            if !same {
                ensure!(
                    self.available() == 1 && self.runs.len() < 2048,
                    "PILOT_CAPACITY"
                );
                self.registration = r.registration;
                if self.epoch < auth.grant.epoch {
                    self.witness = auth.witness.clone();
                }
                self.epoch = auth.grant.epoch;
                self.binding = Some(key.clone());
                *pulse = None;
            }
            if r.action == "register" {
                return Ok(!same);
            }
        }
        if matches!(r.action.as_str(), "heartbeat" | "claim" | "arm" | "execute") {
            ensure!(same && self.epoch == auth.grant.epoch, "PILOT_STALE");
            ensure!(
                self.runs
                    .get(key)
                    .is_none_or(|v| v.artifact == auth.artifact && v.epoch == auth.grant.epoch),
                "PILOT_ARTIFACT"
            );
            if r.action == "heartbeat" {
                *pulse = Some((key.clone(), r.registration, Instant::now()));
                return Ok(false);
            }
            ensure!(
                pulse.as_ref().is_some_and(|(id, seq, since)| id == key
                    && *seq == r.registration
                    && since.elapsed() < TTL),
                "PILOT_HEARTBEAT"
            );
        }
        if matches!(r.action.as_str(), "claim" | "stop") && !self.runs.contains_key(key) {
            ensure!(
                self.available() == 1 && self.runs.len() < 2048,
                "PILOT_CAPACITY"
            );
            self.runs.insert(
                key.clone(),
                Run::new(
                    auth,
                    r.registration,
                    if r.action == "claim" {
                        "claimed"
                    } else {
                        "stopped"
                    },
                ),
            );
            return Ok(true);
        }
        let run = self.runs.get_mut(key).context("PILOT_STALE")?;
        match r.action.as_str() {
            "claim" => {
                ensure!(!run.released && run.state == "claimed", "PILOT_STALE");
                return Ok(false);
            }
            "arm" | "execute" => {
                ensure!(!run.released && run.state != "stopped", "PILOT_STOPPED");
                if r.action == "arm" && run.state == "claimed" {
                    run.permit = r.permit.clone();
                    run.plan = r.plan_hash.clone();
                    run.state = "armed".into();
                    return Ok(true);
                }
                ensure!(
                    r.permit == run.permit && r.plan_hash == run.plan,
                    "PILOT_STALE"
                );
                if r.action == "arm" {
                    return Ok(false);
                }
                let edges = r.edges.as_ref().context("PILOT_ENVELOPE")?;
                ensure!(
                    run.plan == Some(digest(&serde_json::to_vec(edges)?)),
                    "PILOT_STALE"
                );
                let report = evaluate(edges, &auth.artifact)?;
                if let Some(stored) = &run.result {
                    ensure!(*stored == report, "PILOT_STALE");
                    return Ok(false);
                }
                ensure!(run.state == "armed", "PILOT_STALE");
                run.result = Some(report);
                run.state = "completed".into();
            }
            "stop" => {
                if !matches!(run.state.as_str(), "claimed" | "armed") {
                    return Ok(false);
                }
                run.permit = None;
                run.plan = None;
                run.state = "stopped".into();
            }
            "report" => {
                if run.state == "reported" {
                    return Ok(false);
                }
                ensure!(run.state == "completed", "PILOT_STALE");
                run.state = "reported".into();
            }
            "release" => {
                ensure!(
                    matches!(run.state.as_str(), "reported" | "stopped"),
                    "PILOT_STALE"
                );
                if run.released {
                    return Ok(false);
                }
                run.released = true;
            }
            _ => bail!("PILOT_ENVELOPE"),
        }
        Ok(true)
    }
}

pub(super) type Pulse = (String, u64, Instant);
pub(super) async fn process(
    auth: &Authority,
    bytes: &[u8],
    pulse: &mut Option<Pulse>,
) -> Result<Value> {
    let r = Request::parse(bytes)?;
    auth.verify()
        .map_err(|_| anyhow::anyhow!("PILOT_REVOKED"))?;
    if matches!(
        r.action.as_str(),
        "register" | "heartbeat" | "claim" | "arm" | "execute"
    ) {
        auth.verify_artifact()
            .await
            .map_err(|_| anyhow::anyhow!("PILOT_ARTIFACT"))?;
    }
    let _lock = auth
        .profile
        .try_exclusive_lock_guard(OsStr::new("team-worker-state-v1.lock"))?
        .context("PILOT_CAPACITY")?;
    let mut journal = auth.load()?;
    if journal.change(auth, &r, pulse)? {
        if r.action == "execute" {
            auth.verify_artifact()
                .await
                .map_err(|_| anyhow::anyhow!("PILOT_ARTIFACT"))?;
        }
        auth.save(&journal)?;
    }
    auth.verify()?;
    Ok(journal.view(&r))
}
