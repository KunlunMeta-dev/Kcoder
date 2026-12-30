//! Hard limits count unique attempt grants in the selected profile. Token
//! charges are a separate, optional estimate and never an authorization.
use super::{TeamExecution, TeamTokenUsage, valid_id, valid_title};
use serde::{Deserialize, Serialize};

macro_rules! row {
    ($name:ident, $($key:ident:$ty:ty),+ $(,)?) => {
        #[derive(Debug,Clone,PartialEq,Eq,Serialize,Deserialize)]
        #[cfg_attr(feature="json-schema",derive(schemars::JsonSchema))]
        #[serde(rename_all="camelCase",deny_unknown_fields)]
        pub struct $name {$(pub $key:$ty),+}
    }
}
row!(TeamQuota,slots:u32,budget:u32);
row!(TeamLimits,account:TeamQuota,project:TeamQuota,machine:TeamQuota,role:TeamQuota);
row!(TeamCapacityCount,slots:u32,active:u32,budget:u32,used:u32);
row!(TeamRoleCapacity,role:Option<String>,usage:TeamCapacityCount);
row!(TeamPrice,version:String,currency:String,observed_at:u64,valid_until:u64,input_micros_per_million:u64,output_micros_per_million:u64);
row!(TeamRouteMeter,attempt_id:String,provider:String,model:String,automatic:bool,price:Option<TeamPrice>,usage:Option<TeamTokenUsage>,estimated_micros:Option<u64>);
row!(TeamCapacityView,graph_id:String,graph_revision:u64,reason:String,account:TeamCapacityCount,
    project:TeamCapacityCount,machine:TeamCapacityCount,roles:Vec<TeamRoleCapacity>,waiting:u32,approvals:u32,
    unresolved:u32,meters:Vec<TeamRouteMeter>);

impl TeamLimits {
    pub fn valid(&self) -> bool {
        [&self.account, &self.project, &self.machine, &self.role]
            .into_iter()
            .all(|q| (1..=4).contains(&q.slots) && (1..=1_000_000).contains(&q.budget))
    }
}

impl TeamPrice {
    pub fn valid(&self) -> bool {
        valid_id(&self.version)
            && self.currency.len() == 3
            && self.currency.bytes().all(|b| b.is_ascii_uppercase())
            && self.observed_at > 0
            && self.valid_until > self.observed_at
            && self.valid_until <= 9_007_199_254_740_991
            && self.input_micros_per_million <= 1_000_000_000_000
            && self.output_micros_per_million <= 1_000_000_000_000
    }

    pub fn estimate(&self, usage: &TeamTokenUsage) -> Option<u64> {
        if !self.valid() || usage.input_tokens == 0 || usage.output_tokens == 0 {
            return None;
        }
        let value = (u128::from(usage.input_tokens) * u128::from(self.input_micros_per_million)
            + u128::from(usage.output_tokens) * u128::from(self.output_micros_per_million))
        .div_ceil(1_000_000);
        (value <= 9_007_199_254_740_991).then_some(value as u64)
    }
}
impl TeamRouteMeter {
    pub fn valid(&self) -> bool {
        valid_id(&self.attempt_id)
            && valid_title(&self.provider)
            && self.provider.len() <= 128
            && !self.provider.contains("://")
            && TeamExecution::valid_model(&self.model)
            && self.price.as_ref().is_none_or(TeamPrice::valid)
            && self.usage.as_ref().is_none_or(|usage| {
                usage.input_tokens > 0
                    && usage.output_tokens > 0
                    && usage.input_tokens <= u32::MAX as u64
                    && usage.output_tokens <= u32::MAX as u64
            })
            && self.estimated_micros
                == self
                    .price
                    .as_ref()
                    .zip(self.usage.as_ref())
                    .and_then(|(p, u)| p.estimate(u))
    }
}
