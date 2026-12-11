//! Room budgets and per-call usage; measured, estimated and unknown stay distinct.
use super::shape::{Shape, require};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupBudget {
    /// Discussion messages before the host moves on; absent means no product limit.
    /// A stored limit keeps its exact bytes, so rooms created with one are unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub discussion_messages: Option<u32>,
    /// Tokens the whole room may spend; absent means no product limit. Model context
    /// and per-response limits still apply to every call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    /// Share of `total_tokens` kept for the steps after discussion. It has no effect
    /// without a token limit.
    pub closing_reserve_percent: u8,
}

impl GroupBudget {
    pub fn validate_shape(&self) -> Shape {
        require(
            self.discussion_messages.is_none_or(|limit| limit > 0),
            "a discussion message limit must be positive",
        )?;
        require(
            self.total_tokens.is_none_or(|limit| limit > 0),
            "a token limit must be positive",
        )?;
        require(
            self.closing_reserve_percent <= 100,
            "closing reserve is a percentage",
        )
    }

    /// Whether `used` discussion messages reach the limit. Never true without one.
    pub fn discussion_limit_reached(&self, used: u32) -> bool {
        self.discussion_messages.is_some_and(|limit| used >= limit)
    }

    /// Tokens held back for the closing steps, or `None` without a token limit.
    pub fn closing_reserve_tokens(&self) -> Option<u64> {
        self.total_tokens.map(|limit| {
            (u128::from(limit) * u128::from(self.closing_reserve_percent) / 100) as u64
        })
    }
}

/// Running totals, each a sum of `total_tokens` from settlements of that accuracy.
/// Unknown calls are counted, never folded into a token total as zero.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GroupBudgetUsage {
    pub discussion_messages: u32,
    pub measured_tokens: u64,
    pub estimated_tokens: u64,
    pub unknown_usage_calls: u32,
}

/// Provider-reported usage of one whole member call, normalized by the Engine.
///
/// Types does no provider accounting, so there is no conversion from
/// [`crate::Usage`]: one call spans several model responses, and providers disagree on
/// whether cached input is inside `input_tokens`. The caller folds every response of
/// the call, and these fields then mean exactly:
///
/// - `total_tokens` is what the budget charges, read as stored. Per response it is the
///   provider total when reported, otherwise input, output, cache and iteration
///   counters added together. It must cover every iteration.
/// - `input_tokens` and `output_tokens` include iteration counters.
/// - The cache fields are a breakdown of `total_tokens`. Nothing adds them to it again,
///   and an absent field means the provider did not report it, not zero.
///
/// ```
/// use kcoder_types::group_chat::{GroupCallUsage, MeasuredTokenUsage};
/// let usage = MeasuredTokenUsage {
///     total_tokens: 1_100,
///     input_tokens: 1_000,
///     output_tokens: 100,
///     cache_creation_input_tokens: None,
///     cache_read_input_tokens: Some(400),
/// };
/// assert_eq!(GroupCallUsage::Measured(usage).budget_tokens(), Some(1_100));
/// ```
///
/// ```compile_fail
/// use kcoder_types::{Usage, group_chat::MeasuredTokenUsage};
/// fn implicit(usage: &Usage) -> MeasuredTokenUsage {
///     MeasuredTokenUsage::from(usage)
/// }
/// ```
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MeasuredTokenUsage {
    pub total_tokens: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_creation_input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read_input_tokens: Option<u64>,
}

impl MeasuredTokenUsage {
    pub fn validate_shape(&self) -> Shape {
        covers_input_and_output(self.total_tokens, self.input_tokens, self.output_tokens)?;
        let cached = self
            .cache_creation_input_tokens
            .unwrap_or_default()
            .checked_add(self.cache_read_input_tokens.unwrap_or_default());
        require(
            covered_by(self.total_tokens, cached),
            "total tokens must cover cached input",
        )
    }
}

/// A part that overflows `u64` cannot fit in any total, so it is never covered.
fn covered_by(total: u64, part: Option<u64>) -> bool {
    part.is_some_and(|part| part <= total)
}

fn covers_input_and_output(total: u64, input: u64, output: u64) -> Shape {
    require(
        covered_by(total, input.checked_add(output)),
        "total tokens must cover input and output",
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum UsageEstimateMethod {
    Characters,
}

/// A call with any unmeasured portion is `Estimated`. `Unknown` carries no token
/// fields, so a call that was never accounted for cannot read as zero usage. It is an
/// empty struct variant because serde ignores extra fields on tagged unit variants.
/// Fields are renamed one by one because schemars 0.8 ignores `rename_all_fields`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "json-schema", derive(schemars::JsonSchema))]
#[serde(tag = "accuracy", rename_all = "snake_case", deny_unknown_fields)]
pub enum GroupCallUsage {
    Measured(MeasuredTokenUsage),
    Estimated {
        #[serde(rename = "totalTokens")]
        total_tokens: u64,
        #[serde(rename = "inputTokens")]
        input_tokens: u64,
        #[serde(rename = "outputTokens")]
        output_tokens: u64,
        method: UsageEstimateMethod,
    },
    Unknown {},
}

impl GroupCallUsage {
    /// The stored charge, with no arithmetic. `None` means the call is unaccounted for,
    /// which is not the same as a charge of zero.
    pub fn budget_tokens(&self) -> Option<u64> {
        match self {
            Self::Measured(usage) => Some(usage.total_tokens),
            Self::Estimated { total_tokens, .. } => Some(*total_tokens),
            Self::Unknown {} => None,
        }
    }

    pub fn validate_shape(&self) -> Shape {
        match self {
            Self::Measured(usage) => usage.validate_shape(),
            Self::Estimated {
                total_tokens,
                input_tokens,
                output_tokens,
                ..
            } => covers_input_and_output(*total_tokens, *input_tokens, *output_tokens),
            Self::Unknown {} => Ok(()),
        }
    }
}
