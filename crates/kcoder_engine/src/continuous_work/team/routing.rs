//! Model eligibility is resolved without access to the task payload.
use crate::QueryEngine;
use anyhow::{Context, Result, ensure};
use kcoder_types::team_work::{TeamExecution, capacity::TeamPrice, valid_id};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{cmp::Reverse, collections::BTreeSet};

mod request;
pub use request::request_fingerprint;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Policy {
    version: u8,
    strategy: Strategy,
    allowed_regions: Vec<String>,
    currency: String,
    routes: Vec<Choice>,
}
#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Strategy {
    Fixed,
    Quality,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Quality {
    report_id: String,
    passed: u32,
    total: u32,
    observed_at: u64,
    valid_until: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Choice {
    provider: String,
    endpoint: String,
    model: String,
    region: String,
    private_input: bool,
    queue_ms: Option<u32>,
    quality: Option<Quality>,
    price: Option<TeamPrice>,
}

struct ContextRef<'a> {
    provider: &'a str,
    endpoint: &'a str,
    model: &'a str,
    pinned: bool,
    models: &'a [&'a str],
    now: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Selected {
    pub provider: String,
    pub model: String,
    pub automatic: bool,
    pub price: Option<TeamPrice>,
    // A configuration change invalidates a preview, including when the
    // winning model happens to have the same name as the previous winner.
    policy_digest: String,
}

fn select(raw: &str, ctx: ContextRef<'_>) -> Result<Selected> {
    ensure!((1..=65536).contains(&raw.len()), "team_route_invalid");
    let policy: Policy =
        serde_json::from_str(raw).map_err(|_| anyhow::anyhow!("team_route_invalid"))?;
    let url = url::Url::parse(ctx.endpoint).map_err(|_| anyhow::anyhow!("team_route_invalid"))?;
    ensure!(
        matches!(url.scheme(), "http" | "https")
            && url.has_host()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && ctx.provider.len() <= 128
            && !ctx.provider.contains("://")
            && kcoder_types::team_work::valid_title(ctx.provider)
            && policy.version == 1
            && (1..=64).contains(&policy.routes.len())
            && (1..=32).contains(&policy.allowed_regions.len())
            && policy.allowed_regions.iter().all(|s| valid_id(s))
            && policy.currency.len() == 3
            && policy.currency.bytes().all(|b| b.is_ascii_uppercase()),
        "team_route_invalid"
    );
    let mut names = BTreeSet::new();
    let mut eligible = Vec::new();
    for candidate in &policy.routes {
        ensure!(
            names.insert((&candidate.provider, &candidate.endpoint, &candidate.model)),
            "team_route_ambiguous"
        );
        if candidate.provider != ctx.provider
            || candidate.endpoint != ctx.endpoint
            || !candidate.private_input
            || !policy.allowed_regions.contains(&candidate.region)
            || !TeamExecution::valid_model(&candidate.model)
            || !ctx.models.contains(&candidate.model.as_str())
        {
            continue;
        }
        eligible.push(candidate);
    }
    // The current model also needs an explicit grant. A revoked deployment
    // cannot cause implicit failover to a different provider or credential.
    let fixed = *eligible
        .iter()
        .find(|c| c.model == ctx.model)
        .context("team_route_denied")?;
    let price_valid = |p: &TeamPrice| {
        p.valid()
            && p.currency == policy.currency
            && p.observed_at <= ctx.now
            && ctx.now < p.valid_until
    };
    let rank = |candidate: &Choice| {
        let score = candidate.quality.as_ref()?;
        let price = candidate.price.as_ref().filter(|p| price_valid(p))?;
        if !valid_id(&score.report_id)
            || score.total == 0
            || score.passed > score.total
            || score.observed_at == 0
            || score.observed_at > ctx.now
            || score.valid_until <= ctx.now
        {
            return None;
        }
        // Compare recorded success first, then queue delay and a standard
        // equal input/output workload in one currency. No provider is queried.
        Some((
            Reverse((u64::from(score.passed) << 32) / u64::from(score.total)),
            candidate.queue_ms?,
            price.input_micros_per_million + price.output_micros_per_million,
            candidate.model != ctx.model,
        ))
    };
    let automatic = policy.strategy == Strategy::Quality && !ctx.pinned && rank(fixed).is_some();
    let chosen = if automatic {
        eligible
            .into_iter()
            .filter_map(|c| Some((rank(c)?, c)))
            .min_by_key(|(rank, c)| (*rank, c.model.as_str()))
            .map(|(_, c)| c)
            .unwrap_or(fixed)
    } else {
        fixed
    };
    Ok(Selected {
        provider: chosen.provider.clone(),
        model: chosen.model.clone(),
        automatic,
        price: chosen.price.as_ref().filter(|p| price_valid(p)).cloned(),
        policy_digest: format!("{:x}", Sha256::digest(raw.as_bytes())),
    })
}

impl QueryEngine {
    /// Policy comes from the trusted target launch environment, never RPC
    /// parameters. Explicit selections, expert pins and preparatory requests
    /// must keep their original model.
    pub fn select_team_route(&self, policy: &str, pinned: bool) -> Result<Selected> {
        let settings = self
            .settings
            .read()
            .map_err(|_| anyhow::anyhow!("team_route_denied"))?;
        let name = settings
            .active_provider
            .as_deref()
            .context("team_route_denied")?;
        let provider = settings.providers.get(name).context("team_route_denied")?;
        request::validate(&settings)?;
        // A client proxy would no longer be the deployment covered by the
        // operator's private-input policy.
        ensure!(settings.provider_proxy_url.is_none(), "team_route_denied");
        ensure!(
            settings
                .base_url
                .as_deref()
                .is_none_or(|s| s == provider.endpoint),
            "team_route_denied"
        );
        let limits = settings.response_limits()?;
        let mut models = vec![settings.model.as_str()];
        models.extend(provider.models.iter().filter_map(|(name, spec)| {
            // We reuse the current authenticated Provider. Only its model
            // name changes. Never substitute the source model's body or
            // response limits for a different deployment profile.
            (spec.capabilities.text
                && spec.max_output_tokens >= 1024
                && spec.context_window_tokens >= 32768
                && spec.extra_body.as_ref().unwrap_or(&provider.extra_body)
                    == &settings.provider_extra_body
                && spec.reasoning_effort == settings.model_reasoning_effort
                && spec.reasoning_policy == settings.model_reasoning_policy
                && settings.response_limits_for_model(name).ok() == Some(limits))
            .then_some(name.as_str())
        }));
        select(
            policy,
            ContextRef {
                provider: name,
                endpoint: &provider.endpoint,
                model: &settings.model,
                pinned: pinned
                    || self.state.model_selection_mode()
                        != kcoder_types::ModelSelectionMode::FollowTargetDefault,
                models: &models,
                now: std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)?
                    .as_secs(),
            },
        )
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn option(name: &str, quality: u64, wait: u64, cost: u64) -> Value {
        json!({"provider":"local","endpoint":"http://127.0.0.1:1234/v1","model":name,
            "region":"private","privateInput":true,"queueMs":wait,
            "quality":{"reportId":"owned-review","passed":quality,"total":100,"observedAt":90,"validUntil":120},
            "price":{"version":"v1","currency":"USD","inputMicrosPerMillion":cost,
                "outputMicrosPerMillion":cost*2,"observedAt":95,"validUntil":110}})
    }
    fn route(rows: Vec<Value>, explicit: bool) -> Result<Selected> {
        select(
            &json!({"version":1,"strategy":"quality","allowedRegions":["private"],
            "currency":"USD","routes":rows})
            .to_string(),
            ContextRef {
                provider: "local",
                endpoint: "http://127.0.0.1:1234/v1",
                model: "fixed",
                pinned: explicit,
                models: &["fixed", "beta", "cheap"],
                now: 100,
            },
        )
    }
    #[test]
    fn cheaper_remote_model_must_not_receive_private_input() {
        let fixed = option("fixed", 60, 100, 10000);
        let remote = option("cheap", 100, 0, 0);
        for (field, value) in [
            ("region", json!("public")),
            ("privateInput", json!(false)),
            ("provider", json!("peer")),
            ("endpoint", json!("http://127.0.0.1:4321/v1")),
            ("model", json!("uncatalogued")),
        ] {
            let mut denied = remote.clone();
            denied[field] = value;
            assert_eq!(
                route(vec![fixed.clone(), denied.clone()], false)
                    .unwrap()
                    .model,
                "fixed"
            );
            assert!(route(vec![denied], true).is_err());
        }
        assert_eq!(
            route(vec![remote.clone(), fixed.clone()], true)
                .unwrap()
                .model,
            "fixed"
        );
        assert!(route(vec![remote], true).is_err());
        let mut private = fixed;
        private["privateInput"] = json!(false);
        assert!(route(vec![private], false).is_err());
    }

    #[test]
    fn evidence_precedes_wait_and_cost_and_never_changes_a_pin() {
        let fixed = option("fixed", 60, 99, 10000);
        let beta = option("beta", 96, 35, 20000);
        let cheap = option("cheap", 95, 1, 1);
        assert_eq!(
            route(vec![fixed.clone(), beta.clone(), cheap], false)
                .unwrap()
                .model,
            "beta"
        );
        let cheap = option("cheap", 96, 36, 1);
        assert_eq!(
            route(vec![fixed.clone(), beta.clone(), cheap], false)
                .unwrap()
                .model,
            "beta"
        );
        let cheap = option("cheap", 96, 35, 1);
        assert_eq!(
            route(vec![fixed.clone(), beta.clone(), cheap], false)
                .unwrap()
                .model,
            "cheap"
        );
        for (key, property, value) in [
            ("price", "currency", json!("EUR")),
            ("price", "version", json!("")),
            ("price", "validUntil", json!(100)),
            ("quality", "total", json!(0)),
            ("quality", "observedAt", json!(101)),
            ("quality", "reportId", json!("")),
        ] {
            let mut unproven = beta.clone();
            unproven[key][property] = value;
            assert_eq!(
                route(vec![fixed.clone(), unproven], false).unwrap().model,
                "fixed"
            );
        }
        let mut unpriced = fixed.clone();
        unpriced["price"] = Value::Null;
        let manual = route(vec![unpriced], false).unwrap();
        assert_eq!(manual.model, "fixed");
        assert!(manual.price.is_none());
        assert!(route(vec![fixed.clone(), fixed], true).is_err());
    }
}

/// Only complete, compatible cumulative observations can support a price
/// estimate. Never add a repeated cumulative stream counter a second time.
#[derive(Default)]
pub(super) struct TokenObservation {
    started: bool,
    invalid: bool,
    input: u32,
    output: u32,
}
impl TokenObservation {
    pub(super) fn start(
        &mut self,
        requested: &str,
        observed: &str,
        data: Option<&kcoder_types::Usage>,
    ) {
        self.invalid |= self.started || (!observed.is_empty() && requested != observed);
        self.started = true;
        self.update(data)
    }
    pub(super) fn update(&mut self, data: Option<&kcoder_types::Usage>) {
        let Some(next) = data else { return };
        self.invalid |= next.cache_creation_input_tokens.unwrap_or(0) > 0
            || next.cache_read_input_tokens.unwrap_or(0) > 0
            || next.iterations.as_ref().is_some_and(|r| !r.is_empty())
            || (next.input_tokens > 0 && self.input > 0 && next.input_tokens != self.input)
            || (next.output_tokens > 0 && next.output_tokens < self.output);
        self.input = self.input.max(next.input_tokens);
        self.output = self.output.max(next.output_tokens);
    }
    pub(super) fn finish(self) -> Option<kcoder_types::team_work::TeamTokenUsage> {
        (!self.invalid && self.input > 0 && self.output > 0).then_some(
            kcoder_types::team_work::TeamTokenUsage {
                input_tokens: self.input.into(),
                output_tokens: self.output.into(),
            },
        )
    }
}

#[test]
fn missing_or_inconsistent_usage_is_not_a_zero_price_receipt() {
    let input = |i, o| kcoder_types::Usage {
        input_tokens: i,
        output_tokens: o,
        total_tokens: None,
        cache_creation_input_tokens: None,
        cache_read_input_tokens: None,
        iterations: None,
    };
    let mut original = TokenObservation::default();
    original.start("fixture", "fixture", Some(&input(7, 0)));
    original.update(Some(&input(0, 5)));
    original.update(Some(&input(7, 5)));
    let usage = original.finish().unwrap();
    assert_eq!((usage.input_tokens, usage.output_tokens), (7, 5));
    let price = TeamPrice {
        version: "valid".into(),
        currency: "USD".into(),
        observed_at: 1,
        valid_until: 2,
        input_micros_per_million: 1_000_000,
        output_micros_per_million: 2_000_000,
    };
    assert_eq!(price.estimate(&usage), Some(17));
    for event in [None, Some(input(7, 0)), Some(input(8, 1))] {
        let mut pending = TokenObservation::default();
        pending.start("fixture", "fixture", Some(&input(7, 0)));
        pending.update(event.as_ref());
        assert!(pending.finish().is_none());
    }
    let mut mismatched = TokenObservation::default();
    mismatched.start("fixture", "different", Some(&input(7, 5)));
    assert!(mismatched.finish().is_none());
}
