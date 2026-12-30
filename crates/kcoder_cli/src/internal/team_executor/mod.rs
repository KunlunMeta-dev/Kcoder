//! One-turn adapters. An immutable host selection and the original attempt
//! gate precede all task material. No interactive approvals or session adoption.
use anyhow::{Context, Result, ensure};
use kcoder_engine::QueryEngine;
use kcoder_engine::continuous_work::team::routing::Selected;
use kcoder_types::team_work::{
    TeamExecution, TeamNode, TeamTokenUsage, TeamUncertainty,
    capacity::{TeamLimits, TeamRouteMeter},
};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

#[cfg(target_os = "linux")]
mod bridge;
#[cfg(target_os = "linux")]
pub(crate) fn relay_entry(args: &[std::ffi::OsString]) -> Result<i32> {
    bridge::enter(args)
}

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
mod observation;
#[cfg(target_os = "linux")]
use kcoder_types::team_work::TeamAdapter as Provider;
#[cfg(all(test, target_os = "linux"))]
mod tests;

pub(crate) struct Report {
    pub text: String,
    pub execution: Option<TeamExecution>,
    pub usage: Option<TeamTokenUsage>,
}

pub(crate) struct Executor {
    binding: String,
    provider: String,
    model: String,
    route: Option<Selected>,
    metered: bool,
    #[cfg(target_os = "linux")]
    program: Option<linux::Policy>,
}

pub(crate) enum Reconciliation {
    Verified(Report),
    NotSent,
    Unknown(TeamUncertainty),
    CleanupUnknown,
}

pub(crate) fn reconcile(result: Result<Report>, dispatched: bool) -> Reconciliation {
    match result {
        Ok(report) => Reconciliation::Verified(report),
        Err(error) if error.to_string() == "team_executor_cleanup_unconfirmed" => {
            Reconciliation::CleanupUnknown
        }
        Err(error) if dispatched => Reconciliation::Unknown(match error.to_string().as_str() {
            "team_timeout" | "team_executor_timeout" => TeamUncertainty::Deadline,
            "team_request_cancelled"
            | "team_executor_interrupted"
            | "team_execution_revoked"
            | "team_source_closed" => TeamUncertainty::Cancelled,
            "team_response_unconfirmed"
            | "team_executor_incomplete"
            | "team_executor_output_missing" => TeamUncertainty::StreamInterrupted,
            "team_provider_error" | "team_executor_failed" | "team_executor_result_refused" => {
                TeamUncertainty::ProviderError
            }
            "team_unexpected_content"
            | "team_incomplete_response"
            | "team_response_too_large"
            | "team_response_unavailable"
            | "team_executor_unexpected_event"
            | "team_executor_invalid_report"
            | "team_executor_invalid_frame"
            | "team_executor_tool_refused"
            | "team_executor_sensitive_output" => TeamUncertainty::InvalidOutput,
            _ => TeamUncertainty::Unknown,
        }),
        Err(_) => Reconciliation::NotSent,
    }
}

/// Cheap configuration probe only. A real launch still needs OS ownership,
/// confinement, credentials and an executable version check.
pub(crate) fn ready() -> bool {
    #[cfg(target_os = "linux")]
    {
        linux::Policy::load().is_ok()
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

pub(crate) const DEFAULT_TEAM_SLOTS: u32 = 4;

pub(crate) fn limits() -> Result<Option<TeamLimits>> {
    if std::env::var_os("KCODER_TEAM_CAPACITY").is_none()
        && std::env::var_os("KCODER_TEAM_ROUTE_POLICY").is_some()
    {
        use kcoder_types::team_work::capacity::TeamQuota;
        // Routing alone preserves the default concurrency and storage bounds.
        let quota = TeamQuota {
            slots: DEFAULT_TEAM_SLOTS,
            budget: 1_000_000,
        };
        return Ok(Some(TeamLimits {
            account: quota.clone(),
            machine: quota.clone(),
            role: quota,
            project: TeamQuota {
                slots: DEFAULT_TEAM_SLOTS,
                budget: kcoder_types::team_work::MAX_ATTEMPTS as u32,
            },
        }));
    }
    std::env::var_os("KCODER_TEAM_CAPACITY")
        .map(|input| {
            ensure!(input.len() <= 4096, "team_capacity_invalid");
            let value: TeamLimits =
                serde_json::from_str(input.to_str().context("team_capacity_invalid")?)
                    .map_err(|_| anyhow::anyhow!("team_capacity_invalid"))?;
            ensure!(value.valid(), "team_capacity_invalid");
            Ok(value)
        })
        .transpose()
}

impl Executor {
    pub(crate) fn for_node(engine: &QueryEngine, node: &TeamNode) -> Result<Self> {
        Self::probe(
            engine,
            node.expert.is_some() || node.scope_ref.as_deref() == Some("prepare"),
        )
    }
    pub(crate) fn probe(engine: &QueryEngine, pinned: bool) -> Result<Self> {
        let policy = std::env::var_os("KCODER_TEAM_ROUTE_POLICY");
        let capacity = limits()?;
        if std::env::var_os("KCODER_TEAM_EXECUTOR").is_some_and(|v| v != "native") {
            ensure!(policy.is_none() && capacity.is_none(), "team_route_denied");
            #[cfg(target_os = "linux")]
            {
                let policy = linux::Policy::load()?;
                return Ok(Self {
                    binding: policy.fingerprint(engine)?,
                    provider: policy.display().0.to_owned(),
                    model: policy.display().1.to_owned(),
                    route: None,
                    metered: false,
                    program: Some(policy),
                });
            }
            #[cfg(not(target_os = "linux"))]
            anyhow::bail!("team_executor_unsupported_platform")
        }
        let route = policy
            .as_ref()
            .map(|input| {
                engine.select_team_route(input.to_str().context("team_route_denied")?, pinned)
            })
            .transpose()?;
        let settings = engine
            .settings
            .read()
            .ok()
            .context("team_executor_changed")?;
        let provider = settings
            .active_provider
            .as_ref()
            .and_then(|name| settings.providers.get(name));
        let selected = serde_json::to_vec(&(
            "native-text-v2",
            &settings.active_provider,
            &settings.provider,
            &settings.model,
            settings.api_format,
            &settings.base_url,
            provider.map(|p| (&p.endpoint, p.api_format, &p.chat_protocol)),
            kcoder_engine::continuous_work::team::routing::request_fingerprint(&settings)?,
        ))?;
        let metered = capacity.is_some() || route.is_some();
        let mut binding = format!("{:x}", Sha256::digest(selected));
        if metered {
            let bytes =
                serde_json::to_vec(&("team-native-limits-v1", &binding, &route, &capacity))?;
            binding = format!("{:x}", Sha256::digest(bytes));
        }
        let result = Self {
            binding,
            provider: settings
                .active_provider
                .clone()
                .or_else(|| settings.provider.clone())
                .unwrap_or_else(|| "native".into()),
            model: route
                .as_ref()
                .map_or_else(|| settings.model.clone(), |r| r.model.clone()),
            route,
            metered,
            #[cfg(target_os = "linux")]
            program: None,
        };
        ensure!(
            !metered
                || (TeamExecution::valid_model(&result.model)
                    && kcoder_types::team_work::valid_title(&result.provider)
                    && result.provider.len() <= 128
                    && !result.provider.contains("://")),
            "team_route_denied"
        );
        Ok(result)
    }

    pub(crate) fn meter(&self, attempt: &str, result: &Report) -> Option<TeamRouteMeter> {
        if result.execution.is_some() {
            return None;
        }
        self.meter_usage(attempt, result.usage.clone())
    }

    pub(crate) fn meter_usage(
        &self,
        attempt: &str,
        usage: Option<TeamTokenUsage>,
    ) -> Option<TeamRouteMeter> {
        if !self.metered || self.external() {
            return None;
        }
        let price = self.route.as_ref().and_then(|r| r.price.clone());
        let estimated_micros = price
            .as_ref()
            .zip(usage.as_ref())
            .and_then(|(p, u)| p.estimate(u));
        Some(TeamRouteMeter {
            attempt_id: attempt.to_owned(),
            provider: self.provider.clone(),
            model: self.model.clone(),
            automatic: self.route.as_ref().is_some_and(|r| r.automatic),
            price,
            usage,
            estimated_micros,
        })
    }

    pub(crate) fn display(&self) -> (&str, &str) {
        (&self.provider, &self.model)
    }

    pub(crate) fn binding(&self) -> &str {
        &self.binding
    }

    pub(crate) fn external(&self) -> bool {
        #[cfg(target_os = "linux")]
        {
            self.program.is_some()
        }
        #[cfg(not(target_os = "linux"))]
        {
            false
        }
    }

    /// The cancellation token is scoped to one owned attempt. Cancellation
    /// cannot be taken as proof that the child or upstream billing stopped.
    pub(crate) fn request_control(&self, cancel: &CancellationToken) {
        cancel.cancel();
    }

    pub(crate) async fn start(
        &self,
        engine: &QueryEngine,
        assignment: &str,
        cancel: CancellationToken,
        authorize: impl FnOnce() -> Result<()> + Send,
    ) -> Result<Report> {
        ensure!(!cancel.is_cancelled(), "team_executor_interrupted");
        #[cfg(target_os = "linux")]
        if let Some(policy) = &self.program {
            return linux::run(
                policy.clone(),
                engine,
                &self.binding,
                assignment,
                cancel,
                authorize,
            )
            .await;
        }
        authorize()?;
        let (text, usage) = engine
            .measured_team_report(self.route.as_ref(), assignment, cancel)
            .await?;
        Ok(Report {
            text,
            usage,
            execution: None,
        })
    }
}

#[cfg(all(test, target_os = "linux"))]
fn answer(provider: Provider, bytes: &[u8]) -> Result<String> {
    Ok(observation::observe(provider, "fixture", bytes)?.text)
}
