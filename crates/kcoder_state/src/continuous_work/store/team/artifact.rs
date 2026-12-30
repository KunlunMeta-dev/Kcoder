//! Report observations share the work lease but stay outside the strict v2/v3
//! graph. Publish observations first. An interrupted transaction can leave an
//! unreferenced observation, never a grant or an attempt transition.
use super::*;
use kcoder_types::team_work::{
    TeamArtifact, TeamArtifactIntegrity as Integrity, TeamArtifactReview as Review,
    capacity::TeamRouteMeter,
};

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
enum Observation {
    Verified {
        sha256: String,
    },
    Failed {
        reason: TeamReportFailure,
        meter: Option<Box<TeamRouteMeter>>,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Reports {
    owner: String,
    version: u8,
    observations: BTreeMap<String, Observation>,
}

fn identity(attempt: &TeamAttempt) -> Result<String> {
    hash(&(&attempt.node_id, &attempt.attempt_id, attempt.generation))
}

fn requires_digest(attempt: &TeamAttempt) -> bool {
    attempt.attempt_id.starts_with("r1-")
}

impl Reports {
    fn validate(&self, owner: &str) -> Result<()> {
        ensure!(
            self.version == 1
                && self.owner == owner
                && self.observations.len() <= MAX_ATTEMPTS
                && self.observations.iter().all(|(key, item)| {
                    validation::digest(key)
                        && match item {
                            Observation::Verified { sha256 } => validation::digest(sha256),
                            Observation::Failed { meter, .. } => {
                                meter.as_ref().is_none_or(|m| m.valid())
                            }
                        }
                }),
            "team_report_invalid"
        );
        Ok(())
    }
    fn failure(
        &self,
        a: &TeamAttempt,
    ) -> Result<Option<(TeamReportFailure, Option<&TeamRouteMeter>)>> {
        if !matches!(a.state, A::Failed | A::Superseded) {
            return Ok(None);
        }
        if let Some(Observation::Failed { reason, meter }) = self.observations.get(&identity(a)?) {
            ensure!(
                meter.as_ref().is_none_or(|m| m.attempt_id == a.attempt_id),
                "team_meter_invalid"
            );
            return Ok(Some((*reason, meter.as_deref())));
        }
        Ok(None)
    }

    fn verify(&self, attempt: &TeamAttempt, sha256: &str, aggregate: bool) -> Result<Integrity> {
        match self.observations.get(&identity(attempt)?) {
            Some(Observation::Verified { sha256: original }) if original == sha256 => {
                Ok(Integrity::Verified)
            }
            // Old partial graphs carry validated terminal state and bounded
            // text, but no original content digest. Never claim one existed.
            None if !requires_digest(attempt) => Ok(if aggregate {
                Integrity::Verified
            } else {
                Integrity::Legacy
            }),
            _ => bail!("team_proof_invalid"),
        }
    }
}

impl ContinuousWorkStore {
    fn reports(&self, root: &WorkIdentity, id: &str) -> Result<Reports> {
        let owner = hash(&("team-reports-v1", root, id))?;
        let Some(bytes) = self.namespace.report_bytes(&owner)? else {
            return Ok(Reports {
                version: 1,
                owner,
                observations: BTreeMap::new(),
            });
        };
        let reports: Reports = serde_json::from_slice(&bytes)?;
        reports.validate(&owner)?;
        Ok(reports)
    }

    fn record_report(
        &self,
        root: &WorkIdentity,
        id: &str,
        a: &TeamAttempt,
        observation: Observation,
    ) -> Result<()> {
        let mut reports = self.reports(root, id)?;
        let key = identity(a)?;
        if let Some(prior) = reports.observations.get(&key) {
            ensure!(*prior == observation, "team_proof_conflict");
            return Ok(());
        }
        reports.observations.insert(key, observation);
        reports.validate(&reports.owner)?;
        self.namespace
            .save_report(&reports.owner, &serde_json::to_vec(&reports)?)
    }

    pub(super) fn record_team_proof(
        &self,
        root: &WorkIdentity,
        id: &str,
        a: &TeamAttempt,
        text: &str,
    ) -> Result<()> {
        self.record_report(
            root,
            id,
            a,
            Observation::Verified {
                sha256: format!("{:x}", Sha256::digest(text)),
            },
        )
    }

    pub(super) fn record_team_failure(
        &self,
        root: &WorkIdentity,
        id: &str,
        a: &TeamAttempt,
        reason: TeamReportFailure,
        meter: Option<&TeamRouteMeter>,
    ) -> Result<()> {
        ensure!(
            meter.is_none_or(|m| m.attempt_id == a.attempt_id && m.valid()),
            "team_meter_invalid"
        );
        self.record_report(
            root,
            id,
            a,
            Observation::Failed {
                reason,
                meter: meter.cloned().map(Box::new),
            },
        )
    }

    pub(super) fn report_projection(&self, entry: &Entry, recovery: bool) -> Result<TeamGraph> {
        let mut graph = entry.graph.clone();
        if recovery {
            graph.stop_requested = entry.stop_requested.then_some(true);
            if graph
                .attempts
                .iter()
                .any(|a| matches!(a.state, A::Failed | A::Superseded))
            {
                let reports = self.reports(&entry.root, &graph.graph_id)?;
                for a in &mut graph.attempts {
                    a.report_failure = reports.failure(a)?.map(|(reason, _)| reason);
                }
            }
        }
        Ok(graph)
    }

    pub(super) fn report_meters(
        &self,
        entry: &Entry,
        recovery: bool,
    ) -> Result<Vec<TeamRouteMeter>> {
        let mut meters: Vec<_> = entry.meters.values().cloned().collect();
        if recovery
            && entry
                .graph
                .attempts
                .iter()
                .any(|a| matches!(a.state, A::Failed | A::Superseded))
        {
            let reports = self.reports(&entry.root, &entry.graph.graph_id)?;
            for a in &entry.graph.attempts {
                if let Some((_, Some(meter))) = reports.failure(a)? {
                    meters.push(meter.clone());
                }
            }
        }
        Ok(meters)
    }

    pub(super) fn verify_reports(
        &self,
        root: &WorkIdentity,
        g: &TeamGraph,
        proofs: &BTreeMap<String, String>,
        selected: Option<&[String]>,
    ) -> Result<()> {
        if selected.is_some_and(|ids| ids.is_empty()) {
            return Ok(());
        }
        let reports = self.reports(root, &g.graph_id)?;
        for a in &g.attempts {
            if a.state == A::Verified && selected.is_none_or(|ids| ids.contains(&a.node_id)) {
                let text = proofs.get(&a.attempt_id).context("team_proof_missing")?;
                reports.verify(
                    a,
                    &format!("{:x}", Sha256::digest(text)),
                    g.result_id.is_some(),
                )?;
            }
        }
        Ok(())
    }

    /// Check the host-authorized graph again inside the original ledger read
    /// lease. A preview cannot satisfy a review, completion or publication.
    pub fn team_artifact(
        &self,
        root: &WorkIdentity,
        graph: &TeamGraph,
        node: &str,
        attempt: &str,
        generation: u32,
        expected_sha256: Option<&str>,
    ) -> Result<TeamArtifact> {
        self.read(|data| {
            let ledger = data.team.as_ref().context("team_graph_missing")?;
            let entry = ledger.get(root, &graph.graph_id)?;
            ensure!(
                &entry.graph == graph
                    && entry.basis == demands(data, root, &graph.thread_id, &graph.nodes)?,
                "stale_review"
            );
            let current = graph
                .attempts
                .iter()
                .rev()
                .find(|a| a.node_id == node)
                .filter(|a| {
                    a.attempt_id == attempt && a.generation == generation && a.state == A::Verified
                })
                .context("stale_assignment")?;
            let text = entry.proofs.get(attempt).context("team_proof_missing")?;
            let sha256 = format!("{:x}", Sha256::digest(text));
            ensure!(
                expected_sha256.is_none_or(|expected| expected == sha256),
                "team_proof_invalid"
            );
            let integrity = self.reports(root, &graph.graph_id)?.verify(
                current,
                &sha256,
                graph.result_id.is_some(),
            )?;
            let review = match graph.state {
                G::Completed => Review::Approved,
                G::Stopped
                    if graph.result_id.is_some()
                        && ledger.operations.values().any(|r| {
                            r.operation.graph_id == graph.graph_id
                                && matches!(
                                    r.operation.method.as_str(),
                                    "team/review/record" | "team/feedback/review"
                                )
                        }) =>
                {
                    Review::Rejected
                }
                _ => Review::Unreviewed,
            };
            Ok(TeamArtifact {
                node_id: node.to_owned(),
                attempt_id: attempt.to_owned(),
                generation,
                text: text.clone(),
                sha256,
                review,
                integrity,
            })
        })
    }
}
