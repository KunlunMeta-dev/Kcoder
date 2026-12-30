//! Translate a single tool-free CLI turn. Output remains untrusted text.
//! No parser error includes raw events, command arguments or session names.
use super::{Provider, Report};
use anyhow::{Context, Result, bail, ensure};
use kcoder_types::team_work::{TeamExecution, TeamTokenUsage, valid_id};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

fn clean(frame: &Value) -> bool {
    [
        "error",
        "errors",
        "approval",
        "permission_request",
        "tool_calls",
        "tool_use",
    ]
    .iter()
    .all(|k| frame.get(*k).is_none_or(Value::is_null))
        && frame.get("is_error").is_none_or(|v| *v == false)
        && frame
            .get("permission_denials")
            .is_none_or(|v| v.as_array().is_some_and(Vec::is_empty))
}

fn usage(frame: &Value) -> Option<TeamTokenUsage> {
    let value = frame.get("usage")?;
    let input_tokens = value.get("input_tokens")?.as_u64()?;
    let output_tokens = value.get("output_tokens")?.as_u64()?;
    // A successful nonempty report cannot establish zero generated tokens.
    (input_tokens <= 9_007_199_254_740_991 && (1..=9_007_199_254_740_991).contains(&output_tokens))
        .then_some(TeamTokenUsage {
            input_tokens,
            output_tokens,
        })
}

fn session(frame: &Value, field: &str) -> Result<String> {
    let id = frame[field]
        .as_str()
        .filter(|s| valid_id(s))
        .context("team_executor_session_missing")?;
    Ok(format!("{:x}", Sha256::digest(id.as_bytes())))
}

#[cfg(test)]
pub(super) fn observe(adapter: Provider, model: &str, bytes: &[u8]) -> Result<Report> {
    parse(adapter, model, bytes, false)
}

/// The only pre-turn diagnostic eligible for the isolated relay is the
/// exact catalog notice. The host separately verifies the selected model,
/// final text and usage. All other errors and tool events remain terminal.
pub(super) fn observe_relayed(adapter: Provider, model: &str, bytes: &[u8]) -> Result<Report> {
    parse(adapter, model, bytes, true)
}
fn parse(adapter: Provider, model: &str, bytes: &[u8], relayed: bool) -> Result<Report> {
    let mut report = None;
    let mut sequence = 0_u32;
    let mut source = None;
    let mut counts = None;
    ensure!(
        TeamExecution::valid_model(model),
        "team_executor_invalid_model"
    );
    match adapter {
        Provider::Codex => {
            let mut phase = 0;
            let mut items = BTreeSet::new();
            for line in std::str::from_utf8(bytes)?
                .lines()
                .filter(|s| !s.trim().is_empty())
            {
                sequence += 1;
                ensure!(sequence <= 4096, "team_executor_event_limit");
                let frame: Value =
                    serde_json::from_str(line).context("team_executor_invalid_frame")?;
                ensure!(clean(&frame), "team_executor_result_refused");
                if let Some(event_no) = frame.get("sequence") {
                    ensure!(
                        event_no.as_u64() == Some(u64::from(sequence)),
                        "team_executor_unexpected_event"
                    );
                }
                if phase > 0 && frame.get("thread_id").is_some() {
                    ensure!(
                        source.as_ref() == Some(&session(&frame, "thread_id")?),
                        "team_executor_session_changed"
                    );
                }
                match (phase, frame["type"].as_str()) {
                    (0, Some("thread.started")) => {
                        source = Some(session(&frame, "thread_id")?);
                        phase = 1;
                    }
                    (1, Some("turn.started")) => phase = 2,
                    (1, Some("item.completed")) if relayed && sequence == 2 => {
                        let item = &frame["item"];
                        let id = item["id"]
                            .as_str()
                            .filter(|i| valid_id(i))
                            .context("team_executor_invalid_frame")?;
                        let known = format!(
                            "Model metadata for `{model}` not found. Defaulting to fallback metadata; this can degrade performance and cause issues."
                        );
                        ensure!(
                            item.as_object().is_some_and(|v| v.len() == 3)
                                && item["type"] == "error"
                                && item["message"] == known
                                && items.insert(id.to_owned()),
                            "team_executor_unexpected_event"
                        );
                        tracing::warn!(
                            code = "TEAM_CLI_MODEL_METADATA_UNAVAILABLE",
                            "CLI used fallback metadata for a host-verified model"
                        );
                    }
                    (2, Some("item.completed")) => {
                        let item = &frame["item"];
                        ensure!(clean(item), "team_executor_tool_refused");
                        if let Some(id) = item.get("id") {
                            let id = id
                                .as_str()
                                .filter(|s| valid_id(s))
                                .context("team_executor_invalid_item")?;
                            ensure!(items.insert(id.to_owned()), "team_executor_duplicate_item");
                        }
                        match item["type"].as_str() {
                            Some("agent_message") => {
                                report = Some(
                                    item["text"]
                                        .as_str()
                                        .context("team_executor_invalid_report")?
                                        .to_owned(),
                                );
                                phase = 3;
                            }
                            Some("reasoning") => {}
                            _ => bail!("team_executor_tool_refused"),
                        }
                    }
                    (3, Some("turn.completed")) => {
                        counts = usage(&frame);
                        phase = 4;
                    }
                    _ => bail!("team_executor_unexpected_event"),
                }
            }
            ensure!(phase == 4, "team_executor_incomplete");
        }
        Provider::Claude => {
            let frame: Value =
                serde_json::from_slice(bytes).context("team_executor_invalid_frame")?;
            ensure!(
                clean(&frame)
                    && frame["type"] == "result"
                    && frame["subtype"] == "success"
                    && frame["is_error"] == false
                    && frame["permission_denials"]
                        .as_array()
                        .is_some_and(Vec::is_empty)
                    && frame.get("num_turns").is_none_or(|n| n.as_u64() == Some(1))
                    && frame
                        .get("stop_reason")
                        .is_none_or(|s| s == "end_turn" || s == "stop"),
                "team_executor_result_refused"
            );
            source = Some(session(&frame, "session_id")?);
            sequence = 1;
            report = frame["result"].as_str().map(str::to_owned);
            counts = usage(&frame);
        }
    }
    let text = report
        .filter(|s| {
            !s.trim().is_empty()
                && s.len() <= kcoder_types::team_work::MAX_REPORT_BYTES
                && !s.contains('\0')
        })
        .context("team_executor_invalid_report")?;
    let execution = TeamExecution {
        adapter,
        model: model.to_owned(),
        source_digest: source.context("team_executor_session_missing")?,
        sequence,
        usage: counts,
    };
    ensure!(execution.is_valid(), "team_executor_invalid_observation");
    Ok(Report {
        text,
        execution: Some(execution),
        usage: None,
    })
}
