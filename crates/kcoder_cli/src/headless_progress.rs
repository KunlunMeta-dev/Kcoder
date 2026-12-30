//! Plain terminal diagnostics. The turn driver owns the timer and the stream.
use futures::{Stream, StreamExt};
use kcoder_engine::{EngineEvent, ProviderRetryDetails};
use kcoder_types::{ProviderFailureCategory, ProviderFailureDetails};
use std::io::{self, IsTerminal, Write};
use std::time::Duration;
use tokio::time::Instant;

const FIRST_NOTICE: Duration = Duration::from_secs(5);
const NEXT_NOTICE: Duration = Duration::from_secs(10);

fn chinese() -> bool {
    ["LC_ALL", "LC_MESSAGES", "LANG"]
        .into_iter()
        .filter_map(|name| std::env::var(name).ok())
        .find(|value| !value.is_empty())
        .is_some_and(|value| {
            value
                .split(['_', '-', '.'])
                .next()
                .is_some_and(|lang| lang.eq_ignore_ascii_case("zh"))
        })
}

pub(super) fn localized_failure(details: &ProviderFailureDetails) -> Option<String> {
    let status = details.http_status?;
    chinese().then(|| chinese_http_failure(status, details))
}

fn chinese_http_failure(status: u16, details: &ProviderFailureDetails) -> String {
    use ProviderFailureCategory::*;
    let hint = match details.category {
        AuthenticationError => "认证失败，请检查该端点使用的 API 密钥。",
        Forbidden => "访问被拒绝，请检查模型权限、服务商或网关的访问策略。",
        InvalidParameter if status == 413 => "请求体过大，请缩小图片、减少附件或压缩历史。",
        InvalidParameter => "请求参数无效，请核对模型支持的参数和 API 格式。",
        ContextLengthExceeded => "请求超出上下文窗口，请缩短输入或压缩历史。",
        ModelOrRoute => "找不到模型或路由，请检查模型名称和端点。",
        RateLimit => "请求受到限流，请稍后重试。",
        QuotaExceeded => "额度不足，请检查服务商额度和账单。",
        TimeoutError => "模型请求超时，请检查上游服务。",
        NetworkError => "网络连接失败，请检查连接。",
        ModelProtocolError => "模型响应格式错误，请核对端点和 API 格式。",
        ProviderError => "模型服务返回错误，请检查服务状态和配置。",
    };
    let size = details
        .request_body_bytes
        .map(|bytes| format!(" 已发送 {bytes} 字节。"))
        .unwrap_or_default();
    format!("HTTP {status} [{}] {hint}{size}", details.category.as_str())
}

fn retry_notice(details: &ProviderRetryDetails, zh: bool, partial: bool) -> String {
    let ProviderRetryDetails {
        attempt,
        max_retries,
        retry_after_ms,
        reason,
        ..
    } = details;
    let mut line = if zh {
        let prefix =
            if reason.contains("rate_limit_error") || reason.contains("rate_limit_exceeded") {
                "请求受到限流。"
            } else {
                ""
            };
        format!("{prefix}{reason} 等待 {retry_after_ms} 毫秒后重试 {attempt}/{max_retries}。")
    } else {
        format!("{reason} Retrying {attempt}/{max_retries} in {retry_after_ms} ms.")
    };
    if partial {
        line.push_str(if zh {
            " 前次输出未完成。"
        } else {
            " Previous output is incomplete."
        });
    }
    if *attempt == 1 {
        line.push_str(if zh {
            " 取本地退避和有效 Retry-After 中较长的等待时间。可用 Ctrl+C 取消，--max-retries 0 禁用重试。"
        } else {
            " Using the longer of local backoff and a valid Retry-After. Ctrl+C cancels. --max-retries 0 disables retries."
        });
    }
    line
}

pub(super) async fn collect(
    stream: impl Stream<Item = EngineEvent> + Unpin,
    engine: &kcoder_engine::QueryEngine,
) -> Vec<EngineEvent> {
    if !io::stderr().is_terminal() || !io::stdout().is_terminal() {
        return stream.collect().await;
    }
    let cancel = engine.cancel_token();
    collect_with_progress(
        stream,
        chinese(),
        || cancel.is_cancelled(),
        |line| {
            let _ = writeln!(io::stderr().lock(), "[{line}]");
        },
    )
    .await
}

async fn collect_with_progress(
    mut stream: impl Stream<Item = EngineEvent> + Unpin,
    zh: bool,
    cancelled: impl Fn() -> bool,
    mut emit: impl FnMut(String),
) -> Vec<EngineEvent> {
    let mut events = Vec::new();
    let mut started = Instant::now();
    let mut next_notice = None;
    let mut partial = false;
    loop {
        let event = tokio::select! {
            biased;
            event = stream.next() => match event {
                Some(event) => event,
                None => break,
            },
            _ = tokio::time::sleep_until(next_notice.unwrap_or(started)), if next_notice.is_some() => {
                if cancelled() {
                    next_notice = None;
                } else {
                    let seconds = started.elapsed().as_secs();
                    emit(if zh {
                        format!("已等待模型输出 {seconds} 秒。按 Ctrl+C 取消。")
                    } else {
                        format!("Waiting for model output for {seconds}s. Press Ctrl+C to cancel.")
                    });
                    next_notice = Some(Instant::now() + NEXT_NOTICE);
                }
                continue;
            }
        };
        match &event {
            EngineEvent::ToolInputReset => {
                started = Instant::now();
                next_notice = Some(started + FIRST_NOTICE);
            }
            EngineEvent::ProviderRetry(details) => {
                next_notice = None;
                if !cancelled() {
                    emit(retry_notice(
                        details,
                        zh,
                        partial || details.first_token_ms.is_some(),
                    ));
                }
            }
            EngineEvent::AssistantTextDelta(text) | EngineEvent::AssistantThinkingDelta(text)
                if !text.is_empty() =>
            {
                partial = true;
                next_notice = None;
            }
            EngineEvent::ToolUseStarted { .. }
            | EngineEvent::ToolInputProgress { .. }
            | EngineEvent::ToolInputPreview { .. }
            | EngineEvent::WidgetInputPreview { .. }
            | EngineEvent::ToolPathPreview { path: Some(_), .. } => {
                partial = true;
                next_notice = None;
            }
            EngineEvent::AssistantMessageDone
            | EngineEvent::AssistantStopReason { .. }
            | EngineEvent::ProviderFailed { .. }
            | EngineEvent::StreamAborted { .. }
            | EngineEvent::Error(_)
            | EngineEvent::MaxTurnsReached { .. } => {
                next_notice = None;
                partial = false;
            }
            _ => {}
        }
        events.push(event);
    }
    events
}

#[cfg(test)]
mod tests {
    use super::*;

    fn retry() -> ProviderRetryDetails {
        ProviderRetryDetails {
            request_kind: "main".into(),
            provider: "fixture".into(),
            model: "test".into(),
            attempt: 1,
            max_retries: 5,
            elapsed_ms: 1000,
            turn_elapsed_ms: 1000,
            transport_elapsed_ms: 1000,
            retry_after_ms: 3000,
            first_token_ms: Some(100),
            last_token_ms: Some(100),
            timeout_kind: None,
            reason: "stream_incomplete".into(),
        }
    }

    #[tokio::test(start_paused = true)]
    async fn headless_progress_reports_wait_and_retry_before_finish_and_never_duplicates_text() {
        let started = Instant::now();
        let stream = futures::stream::iter([
            (0, EngineEvent::ToolInputReset),
            (1, EngineEvent::AssistantMessageStarted),
            (5, EngineEvent::AssistantTextDelta("one".into())),
            (12, EngineEvent::ProviderRetry(retry())),
            (3, EngineEvent::ToolInputReset),
            (1, EngineEvent::AssistantTextDelta("two".into())),
            (12, EngineEvent::AssistantMessageDone),
        ])
        .then(|(secs, event)| async move {
            tokio::time::sleep(Duration::from_secs(secs)).await;
            event
        });
        let mut lines = Vec::new();
        let events = collect_with_progress(
            Box::pin(stream),
            false,
            || false,
            |line| {
                lines.push((started.elapsed().as_secs(), line));
            },
        )
        .await;
        assert_eq!(lines.len(), 2, "{lines:?}");
        assert_eq!(lines[0].0, 5);
        assert!(lines[0].1.contains("Ctrl+C"));
        assert_eq!(lines[1].0, 18);
        for needle in [
            "1/5",
            "3000 ms",
            "incomplete",
            "Retry-After",
            "--max-retries 0",
        ] {
            assert!(lines[1].1.contains(needle));
        }
        let text: String = events
            .iter()
            .filter_map(|event| match event {
                EngineEvent::AssistantTextDelta(text) => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(text, "onetwo");
    }

    #[tokio::test(start_paused = true)]
    async fn headless_progress_stops_during_cancel_cleanup() {
        let stream = futures::stream::iter([EngineEvent::ToolInputReset]).chain(
            futures::stream::once(async {
                tokio::time::sleep(Duration::from_secs(11)).await;
                EngineEvent::StreamAborted {
                    reason: "cancelled by user".into(),
                }
            }),
        );
        let events =
            collect_with_progress(Box::pin(stream), true, || true, |_| panic!("stale timer")).await;
        assert_eq!(events.len(), 2);
    }

    #[test]
    fn localized_http_failure_uses_structured_status_and_category() {
        use ProviderFailureCategory::*;
        for (status, category, hint) in [
            (400, InvalidParameter, "参数"),
            (401, AuthenticationError, "密钥"),
            (403, Forbidden, "访问策略"),
            (429, QuotaExceeded, "账单"),
        ] {
            let details = ProviderFailureDetails {
                category,
                recovery_action: kcoder_types::ProviderFailureRecoveryAction::NeedsHuman,
                http_status: Some(status),
                request_body_bytes: None,
                context_preflight: None,
                retryable: false,
                resume_safe: false,
                retry_after_ms: None,
            };
            let line = chinese_http_failure(status, &details);
            assert!(line.contains(hint));
            assert!(line.contains(&format!("HTTP {status}")));
            assert_eq!(line.contains("密钥"), status == 401);
        }
    }
}
