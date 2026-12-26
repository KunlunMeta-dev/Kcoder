//! Result bounds and fallback timing across already selected search sources.
use crate::search::{
    SearchFailure,
    request::{WebSearchInput, filter_results},
};
use async_trait::async_trait;
use kcoder_tool_error::ToolError;
use kcoder_types::web_search::{
    WEB_SEARCH_ATTEMPT_LIMIT, WEB_SEARCH_RESPONSE_VERSION, WebSearchAttemptV1, WebSearchErrorKind,
    WebSearchPageV1, WebSearchProvider, WebSearchResponseV1, WebSearchStatus,
};
use std::{collections::HashSet, future::poll_fn, task::Poll, time::Duration};
use tokio::time::{Instant, timeout_at};
use tokio_util::sync::CancellationToken;

pub const SEARCH_DEADLINE: Duration = Duration::from_secs(45);
pub const ATTEMPT_DEADLINE: Duration = Duration::from_secs(15);

#[async_trait]
pub trait SearchBackend: Send + Sync {
    /// Only the host can authorize overlapping requests to permitted sources.
    fn hedge_delay(&self) -> Option<Duration> {
        None
    }

    /// Unknown dispatch is conservatively accounted as possibly sent.
    fn query_dispatched(&self, _provider: WebSearchProvider) -> bool {
        true
    }

    fn startup_timeout(&self, _provider: WebSearchProvider) -> Option<Duration> {
        None
    }
    async fn search(
        &self,
        provider: WebSearchProvider,
        input: &WebSearchInput,
    ) -> Result<WebSearchPageV1, SearchFailure>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SearchPolicy {
    Auto,
    Pinned(WebSearchProvider),
    Configured(Vec<WebSearchProvider>),
}

impl SearchPolicy {
    pub fn from_override(value: Option<&str>) -> Result<Self, ToolError> {
        match value {
            None | Some("auto") => Ok(Self::Auto),
            Some("exa") => Ok(Self::Pinned(WebSearchProvider::Exa)),
            Some("bing") => Ok(Self::Pinned(WebSearchProvider::Bing)),
            _ => Err(ToolError::InvalidInput(
                "KCODER_WEB_SEARCH_PROVIDER must be exa, bing or auto".into(),
            )),
        }
    }

    pub fn candidates(self) -> Vec<WebSearchProvider> {
        match self {
            Self::Auto => vec![
                WebSearchProvider::Exa,
                WebSearchProvider::Searxng,
                WebSearchProvider::Bing,
            ],
            Self::Pinned(provider) => vec![provider],
            Self::Configured(providers) => providers,
        }
    }
}

pub fn bounded_page(
    mut page: WebSearchPageV1,
    input: &WebSearchInput,
    request_id: &str,
) -> Result<WebSearchPageV1, SearchFailure> {
    let raw_count = page.results.len();
    // Incomplete upstream work cannot establish an empty result. Check before
    // filtering so user restrictions never cause an additional source query.
    if raw_count == 0 && (page.incomplete || !page.engine_failures.is_empty()) {
        return Err(SearchFailure::new(
            WebSearchErrorKind::Network,
            "Search source returned no results and reported incomplete upstream processing",
            true,
        ));
    }
    page.results.retain_mut(|hit| {
        let Ok(url) = url::Url::parse(&hit.url) else {
            return false;
        };
        if !matches!(url.scheme(), "http" | "https")
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || hit.url.len() > 4096
            || hit.title.trim().is_empty()
        {
            return false;
        }
        hit.url = url.to_string();
        hit.title = hit.title.chars().take(300).collect();
        hit.snippet = hit.snippet.chars().take(4000).collect();
        hit.published_at = hit
            .published_at
            .take()
            .map(|v| v.chars().take(64).collect());
        hit.author = hit.author.take().map(|v| v.chars().take(200).collect());
        true
    });
    if raw_count > 0 && page.results.is_empty() {
        return Err(SearchFailure::new(
            WebSearchErrorKind::ContractInvalid,
            "Search response contained no valid source links",
            true,
        ));
    }
    page.results = filter_results(page.results, input);
    page.engine_failures.truncate(20);
    for failure in &mut page.engine_failures {
        failure.engine = failure.engine.chars().take(80).collect();
        failure.reason = failure.reason.chars().take(160).collect();
    }
    page.incomplete |= !page.engine_failures.is_empty();
    let report = input
        .constraints
        .filter_page(&mut page, chrono::Utc::now())
        .map_err(SearchFailure::contract)?;
    if report.applied {
        if report.retained == 0 && report.limited_by_date_evidence() {
            return Err(SearchFailure::new(
                WebSearchErrorKind::Unsupported,
                "This source did not provide sufficient publication evidence for the requested window",
                true,
            ));
        }
        page.constraint_notes.push(format!("Publication window applied: {} retained; {} unknown dates, {} ambiguous dates, {} outside-window dates, {} future dates omitted.",
            report.retained,report.dropped_unknown_date,report.dropped_ambiguous_date,report.dropped_outside_window,report.dropped_future_date));
        page.incomplete |= report.limited_by_date_evidence();
    }
    // Apply the publication window before deduplication and ranking limits. An
    // undated or superseded hit must not displace an eligible revision.
    let mut seen = HashSet::new();
    page.results.retain(|hit| {
        let page_url = hit
            .url
            .split_once('#')
            .map_or(hit.url.as_str(), |(base, _)| base);
        seen.insert(page_url.to_owned())
    });
    let limit = input.num_results.unwrap_or(8).min(20);
    page.truncated |= page.results.len() > limit;
    page.results.truncate(limit);
    for (index, result) in page.results.iter_mut().enumerate() {
        result.source_id = format!("{request_id}:{}", index + 1);
    }
    page.constraint_notes.truncate(8);
    for note in &mut page.constraint_notes {
        *note = note.chars().take(512).collect();
    }
    Ok(page)
}

pub async fn run_search_with_limits(
    backend: &dyn SearchBackend,
    input: &WebSearchInput,
    policy: SearchPolicy,
    cancel: &CancellationToken,
    total: Duration,
    per_attempt: Duration,
) -> WebSearchResponseV1 {
    let started = Instant::now();
    let deadline = started + total;
    let mut response = WebSearchResponseV1 {
        schema_version: WEB_SEARCH_RESPONSE_VERSION,
        request_id: uuid::Uuid::new_v4().to_string(),
        status: WebSearchStatus::Failed,
        failure: None,
        provider: None,
        retrieved_at: chrono::Utc::now().to_rfc3339(),
        elapsed_ms: 0,
        page: WebSearchPageV1::default(),
        attempts: Vec::new(),
        cache_hit: false,
        cache_age_ms: 0,
    };
    let candidates = policy.candidates();
    if candidates.is_empty() {
        response.failure = Some(WebSearchErrorKind::PolicyDenied);
    }
    if cancel.is_cancelled() {
        response.status = WebSearchStatus::Cancelled;
        response.failure = Some(WebSearchErrorKind::Cancelled);
        return response;
    }
    let mut sources = candidates
        .into_iter()
        .take(WEB_SEARCH_ATTEMPT_LIMIT)
        .peekable();
    let mut pending = Vec::new();
    let mut launch_at = started;
    let mut empty = None;
    let mut empty_deadline = deadline;
    // Futures stay scoped to this call. Dropping a loser releases its own
    // transport/lease without cancelling a shared context or another query.
    loop {
        let now = Instant::now();
        if cancel.is_cancelled() {
            response.status = WebSearchStatus::Cancelled;
            response.failure = Some(WebSearchErrorKind::Cancelled);
            break;
        }
        if (pending.is_empty() || now >= empty_deadline)
            && let Some((provider, page, status)) = empty.take()
        {
            response.provider = Some(provider);
            response.status = status;
            response.page = page;
            response.failure = None;
            break;
        }
        if pending.is_empty() || now >= launch_at {
            if empty.is_none()
                && now < deadline
                && let Some(provider) = sources.next()
            {
                let limit = backend.startup_timeout(provider).unwrap_or(per_attempt);
                let task = timeout_at(deadline.min(now + limit), backend.search(provider, input));
                pending.push((provider, now, false, Box::pin(task)));
                launch_at = backend.hedge_delay().map_or(deadline, |delay| now + delay);
            } else if pending.is_empty() {
                if response.failure.is_none() {
                    response.failure = Some(WebSearchErrorKind::Timeout);
                }
                break;
            }
        }
        let more = empty.is_none() && sources.peek().is_some() && launch_at < deadline;
        let (index, outcome) = tokio::select! {
            biased;
            () = cancel.cancelled() => continue,
            result = poll_fn(|cx| {
                for (i, (_, _, polled, task)) in pending.iter_mut().enumerate() {
                    *polled = true;
                    if let Poll::Ready(result) = task.as_mut().poll(cx) {
                        return Poll::Ready((i, result));
                    }
                }
                Poll::Pending
            }) => result,
            () = tokio::time::sleep_until(launch_at), if more => continue,
            () = tokio::time::sleep_until(empty_deadline), if empty.is_some() => continue,
        };
        let (provider, attempt_started, _, task) = pending.remove(index);
        drop(task);
        let outcome = outcome
            .unwrap_or_else(|_| {
                Err(SearchFailure::new(
                    WebSearchErrorKind::Timeout,
                    "Search attempt timed out",
                    backend.query_dispatched(provider),
                ))
            })
            .and_then(|page| bounded_page(page, input, &response.request_id));
        let elapsed_ms = attempt_started.elapsed().as_millis() as u64;
        match outcome {
            Ok(page) => {
                let status = if page.incomplete {
                    WebSearchStatus::Partial
                } else if page.results.is_empty() {
                    WebSearchStatus::Empty
                } else {
                    WebSearchStatus::Success
                };
                response.attempts.push(WebSearchAttemptV1 {
                    provider,
                    elapsed_ms,
                    status,
                    error: None,
                    request_sent: true,
                });
                // A valid empty page never starts another query. Give an
                // already running source a brief chance to supply usable links.
                if page.results.is_empty() {
                    // A timer can fire just as the first source completes.
                    // Do not poll a scheduled but never started backup.
                    pending.retain(|(_, _, polled, _)| *polled);
                }
                if page.results.is_empty() && (!pending.is_empty() || empty.is_some()) {
                    if empty.is_none() {
                        empty_deadline = deadline.min(Instant::now() + Duration::from_millis(350));
                        empty = Some((provider, page, status));
                    }
                    continue;
                }
                response.failure = None;
                response.status = status;
                response.provider = Some(provider);
                response.page = page;
                break;
            }
            Err(error) => {
                response.failure = Some(error.kind);
                let cancelled = error.kind == WebSearchErrorKind::Cancelled;
                response.attempts.push(WebSearchAttemptV1 {
                    provider,
                    elapsed_ms,
                    status: if cancelled {
                        WebSearchStatus::Cancelled
                    } else {
                        WebSearchStatus::Failed
                    },
                    error: Some(error.kind),
                    request_sent: error.request_sent,
                });
                if cancelled {
                    response.status = WebSearchStatus::Cancelled;
                }
                if !error.kind.allows_fallback() {
                    break;
                }
                // A failure can advance the next launch without waiting for the timer.
                launch_at = Instant::now();
            }
        }
    }
    for (provider, start, polled, task) in pending {
        drop(task);
        if !polled {
            continue;
        }
        response.attempts.push(WebSearchAttemptV1 {
            provider,
            elapsed_ms: start.elapsed().as_millis() as u64,
            status: WebSearchStatus::Cancelled,
            error: Some(WebSearchErrorKind::Cancelled),
            request_sent: backend.query_dispatched(provider),
        });
    }
    // Keep the terminal provider last for receipt consumers.
    if let Some(winner) = response.provider
        && let Some(index) = response.attempts.iter().position(|a| a.provider == winner)
    {
        response.attempts[index..].rotate_left(1);
    }
    response.elapsed_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
    response.retrieved_at = chrono::Utc::now().to_rfc3339();
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use kcoder_types::web_search::WebSearchHitV1;

    struct SearchDelays;

    #[async_trait]
    impl SearchBackend for SearchDelays {
        fn hedge_delay(&self) -> Option<Duration> {
            Some(Duration::from_millis(700))
        }

        async fn search(
            &self,
            provider: WebSearchProvider,
            _: &WebSearchInput,
        ) -> Result<WebSearchPageV1, SearchFailure> {
            let delay = match provider {
                WebSearchProvider::Exa => 5500,
                WebSearchProvider::Searxng => 19244,
                WebSearchProvider::Bing => 595,
            };
            tokio::time::sleep(Duration::from_millis(delay)).await;
            if provider != WebSearchProvider::Bing {
                return Err(SearchFailure::new(
                    WebSearchErrorKind::Network,
                    "fixture network failure",
                    true,
                ));
            }
            Ok(WebSearchPageV1 {
                results: vec![WebSearchHitV1 {
                    title: "Fixture result".into(),
                    url: "https://example.org/result".into(),
                    ..Default::default()
                }],
                ..Default::default()
            })
        }
    }

    #[tokio::test]
    async fn slow_handshake_does_not_block_a_healthy_search_source() {
        let response = run_search_with_limits(
            &SearchDelays,
            &WebSearchInput {
                query: "fixture search".into(),
                ..Default::default()
            },
            SearchPolicy::Configured(vec![
                WebSearchProvider::Exa,
                WebSearchProvider::Bing,
                WebSearchProvider::Searxng,
            ]),
            &CancellationToken::new(),
            Duration::from_secs(4),
            ATTEMPT_DEADLINE,
        )
        .await;
        assert_eq!(response.provider, Some(WebSearchProvider::Bing));
        assert_eq!(response.status, WebSearchStatus::Success);
        assert_eq!(response.attempts[0].status, WebSearchStatus::Cancelled);
        assert!(response.elapsed_ms < 4000);
        eprintln!(
            "Simulated slow search completed in {} ms",
            response.elapsed_ms
        );
    }

    #[test]
    fn outdated_entries_cannot_consume_the_requested_limit_or_hide_newer_hits() {
        let input = serde_json::from_value(serde_json::json!({
            "query": "software maintenance notices", "num_results": 1, "time_range": "week"
        }))
        .unwrap();
        let recent = (chrono::Utc::now() - chrono::TimeDelta::hours(2)).to_rfc3339();
        let hit = |path: &str, date: &str| WebSearchHitV1 {
            title: "Release support".into(),
            url: format!("https://example.org/{path}"),
            published_at: Some(date.to_owned()),
            ..Default::default()
        };
        let page = WebSearchPageV1 {
            results: vec![
                hit("schedule#archive", "2000-01-01"),
                hit("schedule#current", &recent),
                hit("schedule#another-heading", &recent),
                hit("release", &recent),
            ],
            ..Default::default()
        };
        let result = bounded_page(page, &input, "test").unwrap();
        assert_eq!(result.results.len(), 1);
        assert_eq!(result.results[0].source_id, "test:1");
        assert_eq!(
            result.results[0].url,
            "https://example.org/schedule#current"
        );
        assert!(result.truncated);
    }
}
