use kcoder_types::Usage;

/// Accumulated API token usage across all streaming turns.
#[derive(Debug, Clone, Default)]
pub struct UsageAccumulator {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_creation_input_tokens: u64,
    pub cache_read_input_tokens: u64,
    pub total_tokens: u64,
}

impl UsageAccumulator {
    pub fn add(&mut self, usage: &Usage) {
        self.total_tokens = self.total_tokens.saturating_add(Self::usage_total(usage));
        self.input_tokens += u64::from(usage.input_tokens);
        self.output_tokens += u64::from(usage.output_tokens);
        if let Some(n) = usage.cache_creation_input_tokens {
            self.cache_creation_input_tokens += u64::from(n);
        }
        if let Some(n) = usage.cache_read_input_tokens {
            self.cache_read_input_tokens += u64::from(n);
        }
        if let Some(iterations) = &usage.iterations {
            for it in iterations {
                self.input_tokens += u64::from(it.input_tokens);
                self.output_tokens += u64::from(it.output_tokens);
            }
        }
    }

    pub fn total(&self) -> u64 {
        self.total_tokens
    }

    pub fn usage_total(usage: &Usage) -> u64 {
        if let Some(total) = usage.total_tokens {
            return u64::from(total);
        }
        let mut total = u64::from(usage.input_tokens) + u64::from(usage.output_tokens);
        total = total
            .saturating_add(u64::from(
                usage.cache_creation_input_tokens.unwrap_or_default(),
            ))
            .saturating_add(u64::from(usage.cache_read_input_tokens.unwrap_or_default()));
        if let Some(iterations) = &usage.iterations {
            for it in iterations {
                total = total
                    .saturating_add(u64::from(it.input_tokens))
                    .saturating_add(u64::from(it.output_tokens));
            }
        }
        total
    }

    // The normalized total always includes cache reads, whether the adapter
    // reports one inclusive total or separate Anthropic input counters.
    pub(super) fn goal_tokens(&self) -> u64 {
        self.total()
            .saturating_sub(self.cache_read_input_tokens)
            .max(
                self.output_tokens
                    .saturating_add(self.cache_creation_input_tokens),
            )
    }

    /// Replace only this attempt's contribution, including corrections to a
    /// provisional input split. All other requests retain their own counters.
    pub(super) fn replace_attempt(&mut self, old: &Self, new: &Self) {
        let replace = |sum: &mut u64, previous, current| {
            *sum = sum.saturating_sub(previous).saturating_add(current);
        };
        replace(&mut self.input_tokens, old.input_tokens, new.input_tokens);
        replace(
            &mut self.output_tokens,
            old.output_tokens,
            new.output_tokens,
        );
        replace(&mut self.total_tokens, old.total_tokens, new.total_tokens);
        replace(
            &mut self.cache_read_input_tokens,
            old.cache_read_input_tokens,
            new.cache_read_input_tokens,
        );
        replace(
            &mut self.cache_creation_input_tokens,
            old.cache_creation_input_tokens,
            new.cache_creation_input_tokens,
        );
    }

    pub fn format(&self) -> String {
        let mut lines = vec![
            format!("Input tokens:  {}", self.input_tokens),
            format!("Output tokens: {}", self.output_tokens),
            format!("Total tokens:  {}", self.total()),
        ];
        if self.cache_creation_input_tokens > 0 {
            lines.push(format!(
                "Cache creation input tokens: {}",
                self.cache_creation_input_tokens
            ));
        }
        if self.cache_read_input_tokens > 0 {
            lines.push(format!(
                "Cache read input tokens:     {}",
                self.cache_read_input_tokens
            ));
        }
        lines.join("\n")
    }
}

pub(super) fn merge_stream_usage(current: &mut Option<Usage>, incoming: Usage) {
    let Some(usage) = current.as_mut() else {
        *current = Some(incoming);
        return;
    };

    // An Anthropic-compatible gateway may report a provisional input total in
    // `message_start`, then an authoritative cached/non-cached split in `message_delta`.
    // Taking per-field maxima would synthesize a total never reported by the provider.
    // Once a snapshot contains cache fields, including explicit zeroes, treat the full
    // input split as authoritative. Output remains cumulative.
    let incoming_has_input_breakdown = incoming.cache_creation_input_tokens.is_some()
        || incoming.cache_read_input_tokens.is_some();
    let current_has_input_breakdown =
        usage.cache_creation_input_tokens.is_some() || usage.cache_read_input_tokens.is_some();
    let incoming_total_tokens = incoming.total_tokens;
    let old_output = usage.output_tokens;
    // Ignore older cumulative samples, including their cache breakdown.
    if let (Some(previous), Some(next)) = (usage.total_tokens, incoming_total_tokens)
        && next < previous
        && incoming.output_tokens <= old_output
    {
        return;
    }
    if incoming_has_input_breakdown {
        usage.input_tokens = incoming.input_tokens;
        usage.cache_creation_input_tokens = incoming.cache_creation_input_tokens;
        usage.cache_read_input_tokens = incoming.cache_read_input_tokens;
        usage.total_tokens = incoming_total_tokens;
    } else if !current_has_input_breakdown {
        usage.input_tokens = usage.input_tokens.max(incoming.input_tokens);
    }
    usage.output_tokens = usage.output_tokens.max(incoming.output_tokens);
    if !incoming_has_input_breakdown && incoming_total_tokens.is_none() {
        // An output-only delta must advance an earlier inclusive or synthesized
        // total, even when the provider does not repeat the prompt counters.
        if let Some(total) = &mut usage.total_tokens {
            *total = total.saturating_add(usage.output_tokens - old_output);
        }
    }
    if !incoming_has_input_breakdown && let Some(incoming_total_tokens) = incoming_total_tokens {
        usage.total_tokens = Some(
            usage
                .total_tokens
                .unwrap_or_default()
                .max(incoming_total_tokens),
        );
    }
    if incoming.iterations.is_some() {
        usage.iterations = incoming.iterations;
    }
    if usage.total_tokens.is_none() && (incoming_has_input_breakdown || current_has_input_breakdown)
    {
        usage.total_tokens = u32::try_from(UsageAccumulator::usage_total(usage)).ok();
    }
}

#[cfg(test)]
mod usage_increment_tests {
    use kcoder_types::Usage;

    fn usage(input: u32, output: u32) -> Usage {
        Usage {
            input_tokens: input,
            output_tokens: output,
            total_tokens: None,
            cache_creation_input_tokens: None,
            cache_read_input_tokens: None,
            iterations: None,
        }
    }

    #[test]
    fn response_replaces_only_its_own_cumulative_contribution() {
        let mut cumulative = super::UsageAccumulator::default();
        cumulative.add(&usage(27, 2));
        let mut attempt = super::UsageAccumulator::default();
        let mut current = None;
        for (input, output, expected) in [
            (100, 10, 110),
            (100, 25, 125),
            (100, 25, 125),
            (90, 12, 125),
        ] {
            super::merge_stream_usage(&mut current, usage(input, output));
            let mut next = super::UsageAccumulator::default();
            next.add(current.as_ref().unwrap());
            cumulative.replace_attempt(&attempt, &next);
            attempt = next;
            assert_eq!(cumulative.total(), 29 + expected);
        }
        assert_eq!(
            (cumulative.input_tokens, cumulative.output_tokens),
            (127, 27)
        );
    }

    #[test]
    fn goal_tokens_respect_inclusive_totals_and_never_discount_output() {
        let mut snapshot = usage(100, 15);
        snapshot.total_tokens = Some(120);
        snapshot.cache_read_input_tokens = Some(80);
        let mut response = super::UsageAccumulator::default();
        response.add(&snapshot);
        assert_eq!(response.goal_tokens(), 40);
        assert_eq!(response.total(), 120);
        response.cache_read_input_tokens = 1_000;
        assert_eq!(response.goal_tokens(), 15);
    }

    #[test]
    fn goal_tokens_keep_iterations_and_cache_writes_without_an_inclusive_total() {
        let mut snapshot = usage(5, 7);
        snapshot.cache_read_input_tokens = Some(80);
        snapshot.cache_creation_input_tokens = Some(3);
        snapshot.iterations = Some(vec![kcoder_types::UsageIteration {
            input_tokens: 2,
            output_tokens: 4,
        }]);
        let mut response = super::UsageAccumulator::default();
        response.add(&snapshot);
        assert_eq!(response.goal_tokens(), 21);
        assert_eq!(response.total(), 101);
    }

    #[test]
    fn usage_total_derives_anthropic_cache_components_without_provider_total() {
        let mut snapshot = usage(5_825, 1_518);
        snapshot.cache_creation_input_tokens = Some(0);
        snapshot.cache_read_input_tokens = Some(33_792);

        assert_eq!(super::UsageAccumulator::usage_total(&snapshot), 41_135);
    }
}
