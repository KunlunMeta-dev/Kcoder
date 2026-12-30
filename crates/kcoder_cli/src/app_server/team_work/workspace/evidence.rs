//! Read an exact host-owned attempt. A model answer, shell output and the
//! review's proposed command alone cannot prove which command actually ran.
use super::*;
use kcoder_app_protocol::{ReviewEvidenceState, ReviewToolOutcome, TurnReviewEvidence};
use kcoder_cli_storage::review_validation::{MAX_REVIEW_BYTES, decode_review, review_identity};
use kcoder_config::PrivateDirectory;
use kcoder_types::{ContentBlock, Message, MessageOrigin, TurnAttemptIdentity, TurnAttemptStatus};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{ffi::OsStr, io::Read, path::Path};

const FAMILY: &str = "team-command-evidence-v1";
const MAX_BYTES: usize = 8192;

#[derive(Debug)]
pub(super) struct Proof {
    pub(super) evidence_id: String,
    pub(super) ordinal: u64,
    pub(super) exit_code: i32,
    pub(super) passed: bool,
}

// The original Native review records the proposed command before approval.
// This private companion binds the final invocation to the same review bytes
// without copying the command, output, or workspace path into another record.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Receipt {
    version: u8,
    review_sha256: String,
    commands: BTreeMap<u32, [u8; 32]>,
}

pub(in crate::app_server) fn record(
    engine: &QueryEngine,
    review: &TurnReviewEvidence,
) -> Result<()> {
    let commands: BTreeMap<_, _> = review
        .observations
        .iter()
        .filter_map(|row| {
            engine
                .team_command_digest(&row.tool_call_id)
                .map(|value| (row.ordinal, value))
        })
        .collect();
    if commands.is_empty() {
        return Ok(());
    }
    let thread = engine.session_id();
    kcoder_cli_storage::review_validation::validate_review(review, &thread)?;
    let receipt = Receipt {
        version: 1,
        review_sha256: hex_sha256(&serde_json::to_vec(review)?),
        commands,
    };
    let bytes = serde_json::to_vec(&receipt)?;
    ensure!(bytes.len() <= MAX_BYTES, "team_evidence_limit");
    kcoder_cli_storage::private_files::write_private_artifact_file(
        &engine
            .session_storage_dir_for(&thread)
            .join(FAMILY)
            .join(format!("{}.json", review.evidence_id)),
        &bytes,
    )
}

fn read(directory: &Path, name: &OsStr, limit: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    PrivateDirectory::open_existing(directory)?
        .open_single_link_regular_file(name)?
        .take((limit + 1) as u64)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= limit, "team_evidence_limit");
    Ok(bytes)
}

pub(super) fn verify(
    engine: &QueryEngine,
    thread: &str,
    turn: &str,
    attempt: &str,
    message_id: &str,
    command: &str,
    workspace: &Path,
) -> Result<Option<Proof>> {
    let history = thread_history_path(engine, thread)?;
    let session = engine.session_storage_dir_for(thread);
    ensure!(
        turn_attempts::strict_client_message_turn(&session, thread, message_id)?.as_deref()
            == Some(turn),
        "team_evidence_message"
    );
    let records = turn_attempts::records(engine, thread)?;
    let mut attempts = records.iter().filter(|row| row.identity.turn_id == turn);
    let original = attempts.next().context("team_evidence_attempt")?;
    ensure!(
        attempts.next().is_none()
            && original.identity.thread_id == thread
            && original.identity.attempt_id == attempt
            && original.parent_attempt_id.is_none()
            && original.retry_operation_id.is_none()
            && original.status == TurnAttemptStatus::Completed
            && original
                .completion
                .as_ref()
                .is_some_and(|c| c.status == TurnAttemptStatus::Completed),
        "team_evidence_attempt"
    );
    // An answer without tools does not create a review file. Distinguish this
    // settled negative result from a missing file for an actual invocation.
    let entries = kcoder_state::load_transcript_history_bounded(
        &history,
        32 * 1024 * 1024,
        4 * 1024 * 1024,
        100_000,
    )?;
    let Some(call) = last_proposal(&original.identity, command, &entries)? else {
        return Ok(None);
    };
    let name = format!("{}.json", review_identity(thread, turn, attempt));
    let bytes = read(
        &session.join("turn-review-evidence"),
        OsStr::new(&name),
        MAX_REVIEW_BYTES,
    )?;
    let review = decode_review(&bytes, thread, OsStr::new(&name))?;
    match_command(
        &original.identity,
        command,
        workspace,
        call,
        &review,
        || {
            let receipt: Receipt = serde_json::from_slice(&read(
                &session.join(FAMILY),
                OsStr::new(&name),
                MAX_BYTES,
            )?)?;
            ensure!(
                receipt.version == 1 && receipt.review_sha256 == hex_sha256(&bytes),
                "team_evidence_changed"
            );
            Ok(receipt.commands)
        },
    )
}

struct Proposal<'a> {
    id: &'a str,
    name: &'a str,
    failed: Option<bool>,
}

fn last_proposal<'a>(
    identity: &TurnAttemptIdentity,
    command: &str,
    history: &'a [kcoder_state::HistoryEntry],
) -> Result<Option<Proposal<'a>>> {
    ensure!(
        !command.is_empty()
            && command.len() <= 512
            && command.trim() == command
            && !command.chars().any(char::is_control),
        "team_evidence_invalid"
    );
    let mut assistant = false;
    let mut call = None;
    let mut results = BTreeMap::new();
    let mut seen = BTreeSet::new();
    for entry in history
        .iter()
        .filter(|row| row.history_attempt.as_ref() == Some(identity))
    {
        ensure!(
            entry.session_id == identity.thread_id,
            "team_evidence_thread"
        );
        match &entry.message {
            Message::Assistant { content, .. } => {
                assistant = true;
                for block in content {
                    if let ContentBlock::ToolUse { id, name, input } = block {
                        ensure!(seen.insert(id), "team_evidence_ambiguous");
                        if matches!(name.as_str(), "bash" | "PowerShell")
                            && input.get("command").and_then(Value::as_str) == Some(command)
                        {
                            call = Some((id, name, input));
                        }
                    }
                }
            }
            Message::User {
                content,
                origin: MessageOrigin::Runtime,
                agent_message: None,
            } => {
                for block in content {
                    if let ContentBlock::ToolResult {
                        tool_use_id,
                        is_error,
                        ..
                    } = block
                    {
                        ensure!(
                            seen.contains(tool_use_id)
                                && results.insert(tool_use_id, *is_error).is_none(),
                            "team_evidence_ambiguous"
                        );
                    }
                }
            }
            _ => {}
        }
    }
    ensure!(assistant, "team_evidence_missing");
    let Some((id, name, input)) = call else {
        return Ok(None);
    };
    if !matches!(
        input.get("run_in_background"),
        None | Some(Value::Null | Value::Bool(false))
    ) {
        return Ok(None);
    }
    Ok(Some(Proposal {
        id,
        name,
        failed: results.get(id).copied().flatten(),
    }))
}

fn match_command(
    identity: &TurnAttemptIdentity,
    command: &str,
    workspace: &Path,
    call: Proposal<'_>,
    review: &TurnReviewEvidence,
    load_commands: impl FnOnce() -> Result<BTreeMap<u32, [u8; 32]>>,
) -> Result<Option<Proof>> {
    ensure!(
        review.thread_id == identity.thread_id
            && review.turn_id == identity.turn_id
            && review.attempt_id == identity.attempt_id
            && review.omitted_count == 0
            && matches!(
                review.state,
                ReviewEvidenceState::Settled | ReviewEvidenceState::Partial
            ),
        "team_evidence_invalid"
    );
    let mut observations = review
        .observations
        .iter()
        .filter(|r| r.tool_call_id == call.id);
    let row = observations.next().context("team_evidence_missing")?;
    ensure!(observations.next().is_none(), "team_evidence_ambiguous");
    if row.tool_name != call.name
        || row.command.as_deref() != Some(command)
        || row.outcome == ReviewToolOutcome::Denied
    {
        return Ok(None);
    }
    ensure!(
        row.outcome == ReviewToolOutcome::Recorded
            && row.execution_observed_at_ms.is_some()
            && row.result_observed_at_ms.is_some(),
        "team_evidence_unconfirmed"
    );
    let failed = row.tool_failed.context("team_evidence_missing")?;
    ensure!(call.failed == Some(failed), "team_evidence_result");
    let Some(process) = &row.process else {
        // A settled result without a foreground process cannot satisfy the rule.
        return Ok(None);
    };
    // Historical paths can be retargeted. Never follow a caller-controlled
    // symlink or UNC path merely to turn it into a workspace match.
    ensure!(workspace.is_absolute(), "team_evidence_process");
    if dunce::simplified(Path::new(&process.cwd)) != dunce::simplified(workspace) {
        return Ok(None);
    }
    let executed = load_commands()?;
    let effective = executed
        .get(&row.ordinal)
        .context("team_evidence_missing")?;
    let digest: [u8; 32] = Sha256::digest(command.as_bytes()).into();
    // A later changed invocation must never fall back to a prior success.
    if effective != &digest
        || review.observations.iter().any(|other| {
            other.ordinal > row.ordinal
                && matches!(other.tool_name.as_str(), "bash" | "PowerShell")
                && (other.command.as_deref() == Some(command)
                    || executed.get(&other.ordinal) == Some(&digest))
        })
    {
        return Ok(None);
    }
    ensure!(process.signal.is_none(), "team_evidence_process");
    let exit_code = process.exit_code.context("team_evidence_missing")?;
    Ok(Some(Proof {
        evidence_id: review.evidence_id.clone(),
        ordinal: u64::from(row.ordinal),
        exit_code,
        passed: !failed && exit_code == 0,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use kcoder_app_protocol::{ReviewProcess, ReviewToolExecution};
    use kcoder_state::HistoryEntry;

    const COMMAND: &str = "cargo test --locked";

    struct Case {
        workspace: tempfile::TempDir,
        identity: TurnAttemptIdentity,
        review: TurnReviewEvidence,
        executed: BTreeMap<u32, [u8; 32]>,
        history: Vec<HistoryEntry>,
    }

    impl Case {
        fn new() -> Self {
            let workspace = tempfile::tempdir().unwrap();
            let identity = TurnAttemptIdentity {
                thread_id: "member".into(),
                turn_id: "turn".into(),
                attempt_id: "attempt".into(),
            };
            let review = TurnReviewEvidence {
                version: 1,
                evidence_id: review_identity("member", "turn", "attempt"),
                thread_id: identity.thread_id.clone(),
                turn_id: identity.turn_id.clone(),
                attempt_id: identity.attempt_id.clone(),
                state: ReviewEvidenceState::Settled,
                observations: vec![],
                omitted_count: 0,
            };
            Self {
                workspace,
                identity,
                review,
                executed: BTreeMap::new(),
                history: vec![],
            }
        }

        fn append(&mut self, message: Message) {
            self.history.push(HistoryEntry {
                web_sources: vec![],
                steer_receipt_key: None,
                history_attempt: Some(self.identity.clone()),
                session_id: self.identity.thread_id.clone(),
                timestamp_ms: 42,
                uuid: Some(format!("entry-{}", self.history.len())),
                parent_uuid: None,
                message,
            });
        }

        fn shell(&mut self, ordinal: u32, command: &str, exit: i32, failed: bool) {
            let id = format!("call-{ordinal}");
            self.review.observations.push(ReviewToolExecution {
                ordinal,
                tool_call_id: id.clone(),
                tool_name: "bash".into(),
                command: Some(command.into()),
                execution_observed_at_ms: Some(10),
                result_observed_at_ms: Some(11),
                outcome: ReviewToolOutcome::Recorded,
                tool_failed: Some(failed),
                process: Some(ReviewProcess {
                    exit_code: Some(exit),
                    signal: None,
                    cwd: self.workspace.path().display().to_string(),
                }),
                artifacts: vec![],
                validation: None,
                output_preview: Some("exit_code: 0".into()),
                details_truncated: false,
            });
            self.executed
                .insert(ordinal, Sha256::digest(command.as_bytes()).into());
            self.append(Message::Assistant {
                content: vec![ContentBlock::ToolUse {
                    id: id.clone(),
                    name: "bash".into(),
                    input: json!({"command":command}),
                }],
                usage: None,
            });
            self.append(Message::User {
                content: vec![ContentBlock::ToolResult {
                    tool_use_id: id,
                    content: vec![ContentBlock::Text {
                        text: "exit_code: 0".into(),
                    }],
                    is_error: Some(failed),
                }],
                origin: MessageOrigin::Runtime,
                agent_message: None,
            });
        }

        fn proof(&self) -> Result<Option<Proof>> {
            let Some(call) = last_proposal(&self.identity, COMMAND, &self.history)? else {
                return Ok(None);
            };
            match_command(
                &self.identity,
                COMMAND,
                self.workspace.path(),
                call,
                &self.review,
                || Ok(self.executed.clone()),
            )
        }
    }

    #[test]
    fn latest_exact_invocation_controls_the_gate_even_if_events_finished_out_of_order() -> Result<()>
    {
        let mut case = Case::new();
        case.shell(1, "cargo test", 0, false);
        case.append(Message::assistant_text(
            "cargo test --locked succeeded; exit_code: 0",
        ));
        assert!(case.proof()?.is_none());
        case.shell(2, COMMAND, 0, false);
        assert!(case.proof()?.unwrap().passed);
        case.shell(3, COMMAND, 7, true);
        case.review.observations.reverse();
        let last = case.proof()?.unwrap();
        assert_eq!((last.ordinal, last.exit_code, last.passed), (3, 7, false));
        case.shell(4, COMMAND, 0, true);
        assert!(!case.proof()?.unwrap().passed);
        case.shell(5, COMMAND, 0, false);
        assert!(case.proof()?.unwrap().passed);
        Ok(())
    }

    #[test]
    fn an_unverified_or_rewritten_invocation_never_reuses_an_earlier_success() {
        for fault in [
            "unknown",
            "denied",
            "omitted",
            "foreign",
            "changed",
            "legacy",
            "unbound",
            "signal",
            "duplicated",
            "background",
            "wrong-tool",
            "missing-result",
            "forged-text",
            "wrong-cwd",
        ] {
            let mut case = Case::new();
            case.shell(1, COMMAND, 0, false);
            case.shell(2, COMMAND, 0, false);
            let row = &mut case.review.observations[1];
            match fault {
                "unknown" => case.review.state = ReviewEvidenceState::Unknown,
                "denied" => row.outcome = ReviewToolOutcome::Denied,
                "omitted" => case.review.omitted_count = 1,
                "foreign" => case.review.attempt_id = "other".into(),
                "changed" => {
                    case.executed.insert(2, Sha256::digest(b"true").into());
                }
                "legacy" => case.executed.clear(),
                "unbound" => case.history[3].history_attempt = None,
                "signal" => row.process.as_mut().unwrap().signal = Some(9),
                "duplicated" => case.history.push(case.history[2].clone()),
                "background" => {
                    if let Message::Assistant { content, .. } = &mut case.history[2].message
                        && let ContentBlock::ToolUse { input, .. } = &mut content[0]
                    {
                        input["run_in_background"] = json!(true);
                    }
                }
                "wrong-tool" => row.tool_name = "mcp__other__bash".into(),
                "missing-result" => {
                    case.history.pop();
                }
                "forged-text" => row.process = None,
                "wrong-cwd" => {
                    row.process.as_mut().unwrap().cwd = case
                        .workspace
                        .path()
                        .parent()
                        .unwrap()
                        .display()
                        .to_string()
                }
                _ => unreachable!(),
            }
            if matches!(
                fault,
                "denied" | "changed" | "background" | "wrong-tool" | "forged-text" | "wrong-cwd"
            ) {
                assert!(case.proof().unwrap().is_none(), "{fault}");
            } else {
                assert!(case.proof().is_err(), "{fault}");
            }
        }
    }

    #[test]
    fn a_complete_answer_without_a_shell_call_is_final_but_missing_history_is_not() -> Result<()> {
        let mut case = Case::new();
        assert!(case.proof().is_err());
        case.append(Message::assistant_text("All checks passed. exit_code: 0"));
        assert!(case.proof()?.is_none());
        case.shell(1, COMMAND, 0, false);
        case.shell(2, "true", 0, false);
        assert!(case.proof()?.unwrap().passed);
        case.executed
            .insert(2, Sha256::digest(COMMAND.as_bytes()).into());
        assert!(case.proof()?.is_none());
        Ok(())
    }

    #[test]
    fn private_receipts_use_only_a_bounded_single_link_regular_file() -> Result<()> {
        let root = tempfile::tempdir()?;
        let name = OsStr::new("proof.json");
        assert!(read(root.path(), name, MAX_BYTES).is_err());
        let path = root.path().join(name);
        std::fs::write(&path, vec![b'x'; MAX_BYTES + 1])?;
        assert!(read(root.path(), name, MAX_BYTES).is_err());
        std::fs::write(&path, b"original")?;
        assert_eq!(read(root.path(), name, MAX_BYTES)?, b"original");
        std::fs::hard_link(&path, root.path().join("other"))?;
        assert!(read(root.path(), name, MAX_BYTES).is_err());
        Ok(())
    }
}
