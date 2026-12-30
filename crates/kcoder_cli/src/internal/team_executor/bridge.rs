//! The untrusted CLI gets an empty network namespace. Its only transport
//! carries one bounded text request to the selected, authenticated provider.
use super::{CancellationToken, Provider, Report, linux, observation};
use anyhow::{Context, Result, bail, ensure};
use kcoder_types::team_work::TeamTokenUsage;
use serde_json::Value;
use std::sync::Arc;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    process::Command,
};
mod events;
mod sandbox;
#[cfg(test)]
mod tests;
pub(super) use sandbox::enter;

const MAX_HEADER: usize = 24 * 1024;
// The CLI wraps the assignment JSON in another JSON string. Reserve space for
// double escaping and client metadata without relaxing any other endpoint.
const MAX_REQUEST: usize = 2 * kcoder_types::team_work::MAX_REPORT_ASSIGNMENT_BYTES + 512 * 1024;
const DENIED: &str = "team_executor_request_rejected";

pub(super) fn verified_prompt(
    adapter: Provider,
    model: &str,
    expected: &str,
    route: &str,
    body: &[u8],
) -> Result<String> {
    let input: Value = serde_json::from_slice(body).context(DENIED)?;
    ensure!(
        input["model"] == model
            && input["stream"] == true
            && !expected.trim().is_empty()
            && [
                "previous_response_id",
                "conversation",
                "session_id",
                "tool_outputs",
                "tool_calls"
            ]
            .iter()
            .all(|key| input.get(key).is_none_or(Value::is_null)),
        DENIED
    );
    let (field, kind) = match adapter {
        Provider::Codex if route == "/v1/responses" => ("input", "input_text"),
        Provider::Claude if matches!(route, "/v1/messages" | "/v1/messages?beta=true") => {
            ("messages", "text")
        }
        _ => bail!(DENIED),
    };
    let items = input[field].as_array().context(DENIED)?;
    ensure!(
        (1..=16).contains(&items.len())
            && items.iter().all(|item| {
                matches!(item["role"].as_str(), Some("developer" | "user" | "system"))
                    && item.get("type").is_none_or(|v| v == "message")
                    && item["content"].as_array().is_some_and(|parts| {
                        !parts.is_empty()
                            && parts.len() <= 16
                            && parts
                                .iter()
                                .all(|part| part["type"] == kind && part["text"].is_string())
                    })
            }),
        DENIED
    );
    let user = items.last().context(DENIED)?;
    let parts = user["content"].as_array().context(DENIED)?;
    ensure!(
        user["role"] == "user"
            && parts.len() == 1
            && parts[0]["text"]
                .as_str()
                .is_some_and(|actual| actual.trim() == expected.trim()),
        DENIED
    );
    // Never forward CLI-injected system or environment text, tool descriptors,
    // cache keys, request headers or model choices. Use the original input.
    Ok(expected.to_owned())
}

fn headers(bytes: &[u8], adapter: Provider, nonce: &str) -> Result<Option<(String, usize, usize)>> {
    let mut slots = [httparse::EMPTY_HEADER; 64];
    let mut request = httparse::Request::new(&mut slots);
    let httparse::Status::Complete(start) = request.parse(bytes).context(DENIED)? else {
        ensure!(bytes.len() < MAX_HEADER, DENIED);
        return Ok(None);
    };
    ensure!(
        start <= MAX_HEADER && request.method == Some("POST") && request.version == Some(1),
        DENIED
    );
    let mut length = None;
    let mut authorized = false;
    let mut json = false;
    let mut host = false;
    for header in request.headers {
        let name = header.name.to_ascii_lowercase();
        let value = std::str::from_utf8(header.value).context(DENIED)?;
        match name.as_str() {
            "authorization" | "x-api-key" => {
                ensure!(!authorized, DENIED);
                authorized = match adapter {
                    Provider::Codex => {
                        name == "authorization" && value.strip_prefix("Bearer ") == Some(nonce)
                    }
                    Provider::Claude => name == "x-api-key" && value == nonce,
                };
                ensure!(authorized, DENIED);
            }
            "host" => {
                ensure!(
                    !host
                        && value
                            .strip_prefix("127.0.0.1:")
                            .and_then(|s| s.parse::<u16>().ok())
                            .is_some_and(|p| p > 0),
                    DENIED
                );
                host = true;
            }
            "content-type" => {
                ensure!(
                    !json
                        && value
                            .split(';')
                            .next()
                            .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json")),
                    DENIED
                );
                json = true;
            }
            "content-length" => {
                ensure!(
                    length.is_none() && value.bytes().all(|b| b.is_ascii_digit()),
                    DENIED
                );
                length = Some(value.parse::<usize>().context(DENIED)?);
            }
            "expect" | "transfer-encoding" | "content-encoding" | "upgrade" => bail!(DENIED),
            _ => {}
        }
    }
    let length = length.context(DENIED)?;
    ensure!(
        authorized && host && json && (1..=MAX_REQUEST).contains(&length),
        DENIED
    );
    Ok(Some((
        request.path.context(DENIED)?.to_owned(),
        start,
        length,
    )))
}

async fn read(
    stream: &mut UnixStream,
    adapter: Provider,
    model: &str,
    nonce: &str,
    prompt: &str,
) -> Result<String> {
    let mut input = Vec::with_capacity(4096);
    let mut part = [0_u8; 8192];
    let (path, start, length) = loop {
        let n = stream.read(&mut part).await?;
        ensure!(n > 0, DENIED);
        input.extend_from_slice(&part[..n]);
        if let Some(parsed) = headers(&input, adapter, nonce)? {
            break parsed;
        }
    };
    let end = start.checked_add(length).context(DENIED)?;
    let received = input.len();
    ensure!(received <= end, DENIED);
    input.resize(end, 0);
    stream.read_exact(&mut input[received..]).await?;
    verified_prompt(adapter, model, prompt, &path, &input[start..])
}

pub(super) struct Relay<'a> {
    pub listener: UnixListener,
    pub provider: Arc<dyn kcoder_api::Provider>,
    pub adapter: Provider,
    pub model: &'a str,
    pub nonce: &'a str,
    pub prompt: &'a str,
}

impl Relay<'_> {
    async fn serve(self, cancel: CancellationToken) -> Result<(String, Option<TeamTokenUsage>)> {
        let (mut stream, _) = self.listener.accept().await?;
        // Drop before the one authorized call. Retries and concurrent requests
        // cannot obtain another invocation, even after a lost response.
        drop(self.listener);
        let input = read(
            &mut stream,
            self.adapter,
            self.model,
            self.nonce,
            self.prompt,
        )
        .await?;
        let (text, usage) = kcoder_engine::continuous_work::team::external_text_report(
            self.provider,
            self.model.to_owned(),
            &input,
            cancel,
        )
        .await?;
        let frames = events::text_stream(self.adapter, self.model, &text, usage.as_ref())?;
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
            frames.len()
        );
        stream.write_all(head.as_bytes()).await?;
        stream.write_all(&frames).await?;
        stream.shutdown().await?;
        Ok((text, usage))
    }

    pub(super) async fn exchange(
        self,
        command: &mut Command,
        timeout: std::time::Duration,
        parent: CancellationToken,
        authorize: impl FnOnce() -> Result<()> + Send,
    ) -> Result<Report> {
        let cancel = parent.child_token();
        let Self {
            adapter,
            model,
            prompt,
            nonce,
            ..
        } = &self;
        let (adapter, model, prompt, nonce) = (*adapter, *model, *prompt, *nonce);
        let program = linux::invoke(command, prompt.as_bytes(), timeout, &cancel, authorize);
        tokio::pin!(program);
        let response = tokio::select! {
            biased;
            early=&mut program=>{
                cancel.cancel();
                early?;
                bail!("team_executor_response_missing");
            }
            response=self.serve(cancel.clone())=>response
        };
        if response.is_err() {
            cancel.cancel();
        }
        // Always finish supervision, including after HTTP rejection or EOF.
        let output = program.await;
        if output
            .as_ref()
            .is_err_and(|err| err.to_string() == "team_executor_cleanup_unconfirmed")
        {
            bail!("team_executor_cleanup_unconfirmed")
        }
        let (text, usage) = response?;
        let mut result = observation::observe_relayed(adapter, model, &output?)?;
        ensure!(
            result.text.trim() == text.trim() && !result.text.contains(nonce),
            "team_executor_invalid_report"
        );
        result
            .execution
            .as_mut()
            .context("team_executor_invalid_report")?
            .usage = usage;
        Ok(result)
    }
}
