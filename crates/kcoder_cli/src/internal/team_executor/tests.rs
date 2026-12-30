use super::linux::supervised;
#[test]
fn external_request_must_be_exactly_the_confirmed_text_and_model() {
    use super::bridge::verified_prompt;
    use serde_json::json;
    for provider in [Provider::Codex, Provider::Claude] {
        let (route, body) = match provider {
            Provider::Codex => (
                "/v1/responses",
                json!({
                    "model":"fixture","stream":true,"input":[
                        {"role":"developer","type":"message","content":[{"type":"input_text","text":"isolated CLI"}]},
                        {"role":"user","type":"message","content":[{"type":"input_text","text":"approved\n"}]}
                    ],"tools":[{"type":"function","name":"exec_command"}],"client_metadata":{"private":"untrusted"}
                }),
            ),
            Provider::Claude => (
                "/v1/messages",
                json!({
                    "model":"fixture","stream":true,"messages":[{"role":"user","content":[{"type":"text","text":"approved"}]}],
                    "system":"untrusted","metadata":{"private":"untrusted"},"tools":[]
                }),
            ),
        };
        let check = |path: &str, value: &serde_json::Value| {
            verified_prompt(
                provider,
                "fixture",
                "approved",
                path,
                &serde_json::to_vec(value).unwrap(),
            )
        };
        assert_eq!(check(route, &body).unwrap(), "approved");
        assert!(check("/v1/models", &body).is_err());
        let key = if provider == Provider::Codex {
            "input"
        } else {
            "messages"
        };
        let mut changed = body.clone();
        changed["model"] = json!("other");
        assert!(check(route, &changed).is_err());
        for extra in [
            json!({"role":"assistant","content":"wrong"}),
            json!({"role":"tool","content":"private"}),
            json!({"type":"function_call"}),
            json!({"role":"user","content":[{"type":"image","url":"private"}]}),
        ] {
            let mut altered = body.clone();
            altered[key].as_array_mut().unwrap().insert(0, extra);
            assert!(check(route, &altered).is_err());
        }
        let mut changed = body;
        changed[key].as_array_mut().unwrap().last_mut().unwrap()["content"][0]["text"] =
            json!("not the authorized assignment");
        assert!(check(route, &changed).is_err());
    }
}

use super::*;

#[test]
fn codex_returns_only_the_terminal_agent_message() {
    let accepted = br#"{"type":"thread.started","thread_id":"id"}
{"type":"turn.started"}
{"type":"item.completed","item":{"type":"agent_message","text":"hello"}}
{"type":"turn.completed","usage":{}}"#;
    assert_eq!(answer(Provider::Codex, accepted).unwrap(), "hello");
    assert!(answer(Provider::Codex, &accepted[..accepted.len() - 1]).is_err());
    for denied in ["approval.requested", "item.started", "turn.failed", "error"] {
        let observed = format!(
            "{{\"type\":\"{denied}\",\"item\":{{\"type\":\"command_execution\"}}}}\n{}",
            std::str::from_utf8(accepted).unwrap()
        );
        assert!(answer(Provider::Codex, observed.as_bytes()).is_err());
    }
}

#[test]
fn claude_never_allows_a_tool_or_failed_result() {
    let accepted=br#"{"type":"result","session_id":"active","subtype":"success","is_error":false,"result":"answer","permission_denials":[]}"#;
    assert_eq!(answer(Provider::Claude, accepted).unwrap(), "answer");
    for denied in [
        r#"{"type":"result","subtype":"success","is_error":true,"result":"answer"}"#,
        r#"{"type":"result","subtype":"success","is_error":false,"result":"answer","permission_denials":[{"tool_name":"Read"}]}"#,
        r#"{"type":"result","subtype":"error_max_turns","result":"answer"}"#,
    ] {
        assert!(answer(Provider::Claude, denied.as_bytes()).is_err());
    }
}

fn owner_fixture(script: &str) -> (tokio::process::Command, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let mut command = tokio::process::Command::new("/bin/sh");
    command
        .env_clear()
        .current_dir(dir.path())
        .args(["-c", script]);
    (command, dir)
}

#[tokio::test]
#[ignore = "requires KCODER_TEST_TEAM_OWNER_BIN pointing to a built KCoder binary"]
async fn private_stdio_owner_reaps_detached_descendants_and_keeps_streams_separate() {
    assert!(std::env::var_os("KCODER_TEST_TEAM_OWNER_BIN").is_some());
    let (mut command, dir) = owner_fixture(
        r#"
        /usr/bin/setsid /bin/sh -c 'echo $$ > pid; exec /bin/sleep 60' &
        until test -s pid; do /bin/sleep .02; done
        echo not-report >&2
        /bin/cat
    "#,
    );
    let result = supervised(
        &mut command,
        b"example",
        std::time::Duration::from_secs(3),
        &tokio_util::sync::CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(result, b"example");
    let pid = std::fs::read_to_string(dir.path().join("pid")).unwrap();
    assert!(!std::path::Path::new("/proc").join(pid.trim()).exists());
}

#[tokio::test]
#[ignore = "requires KCODER_TEST_TEAM_OWNER_BIN pointing to a built KCoder binary"]
async fn timeout_does_not_accept_a_partial_result_or_release_a_live_writer() {
    assert!(std::env::var_os("KCODER_TEST_TEAM_OWNER_BIN").is_some());
    let (mut command, dir) = owner_fixture("echo $$ > pid; echo partial; exec /bin/sleep 60");
    let error = supervised(
        &mut command,
        b"",
        std::time::Duration::from_millis(500),
        &tokio_util::sync::CancellationToken::new(),
    )
    .await
    .unwrap_err();
    assert_eq!(error.to_string(), "team_executor_interrupted");
    let pid = std::fs::read_to_string(dir.path().join("pid")).unwrap();
    assert!(!std::path::Path::new("/proc").join(pid.trim()).exists());
}

#[test]
fn permission_prompt_cannot_auto_allow() {
    for interrupt in [
        r#"{"type":"approval.requested","permission":"file_write"}"#,
        r#"{"type":"item.completed","item":{"type":"command_execution","status":"completed"}}"#,
        r#"{"type":"error","message":"login expired"}"#,
        r#"{"type":"turn.failed","error":{"code":"invalid_token"}}"#,
        r#"{"type":"turn.started"}"#,
        r#"{"type":"item.completed","item":{"type":"agent_message","text":"earlier answer"}}"#,
    ] {
        let wire = format!(
            r#"{{"type":"thread.started","thread_id":"one"}}
{{"type":"turn.started"}}
{interrupt}
{{"type":"item.completed","item":{{"type":"agent_message","text":"untrusted"}}}}
{{"type":"turn.completed"}}"#
        );
        assert!(
            answer(Provider::Codex, wire.as_bytes()).is_err(),
            "unexpected event: {interrupt}"
        );
    }
}

#[test]
fn external_report_needs_original_identity_and_single_terminal_event() {
    let wire = r#"{"type":"thread.started","thread_id":"test-session"}
{"type":"turn.started"}
{"type":"item.completed","item":{"type":"agent_message","text":"answer"}}
{"type":"turn.completed"}"#;
    for invalid in [
        wire.replace("test-session", ""),
        wire.replace("test-session", "../other"),
        wire.replace("turn.started", "turn.completed"),
        wire.replace("turn.completed", "turn.failed"),
        wire.replace(
            "turn.completed\"",
            "turn.completed\",\"error\":\"unauthorized\"",
        ),
        format!("{wire}\n{{\"type\":\"turn.completed\"}}"),
    ] {
        assert!(
            answer(Provider::Codex, invalid.as_bytes()).is_err(),
            "{invalid}"
        );
    }
    let valid = r#"{"type":"result","subtype":"success","session_id":"authorized","is_error":false,"result":"answer","permission_denials":[]}"#;
    for invalid in [
        valid.replace("authorized", ""),
        valid.replace("authorized", "../other"),
        valid.replace("success", "error_during_execution"),
        valid.replace("[]", "[],\"num_turns\":2"),
        valid.replace("[]", "[],\"stop_reason\":\"max_tokens\""),
        valid.replace("[]", "[],\"error\":\"invalid_key\""),
        format!("{valid}\n{valid}"),
    ] {
        assert!(
            answer(Provider::Claude, invalid.as_bytes()).is_err(),
            "{invalid}"
        );
    }
}

#[test]
fn external_usage_is_absent_for_unmetered_turns() -> Result<()> {
    for (adapter, wire) in [
        (
            Provider::Codex,
            r#"{"type":"thread.started","thread_id":"fixture"}
{"type":"turn.started"}
{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}
{"type":"turn.completed","usage":{}}"#,
        ),
        (
            Provider::Claude,
            r#"{"type":"result","session_id":"fixture","subtype":"success","result":"ok","permission_denials":[],"is_error":false,"usage":{}}"#,
        ),
    ] {
        for unknown in [
            r#"{}"#,
            r#"{"input_tokens":10}"#,
            r#"{"input_tokens":10,"output_tokens":0}"#,
            r#"{"input_tokens":-1,"output_tokens":2}"#,
        ] {
            let observed =
                observation::observe(adapter, "model", wire.replace("{}", unknown).as_bytes())?
                    .execution
                    .unwrap();
            assert!(observed.usage.is_none());
            assert_ne!(observed.source_digest, "fixture");
        }
        let wire = wire.replace("{}", r#"{"input_tokens":10,"output_tokens":2}"#);
        let record = observation::observe(adapter, "model", wire.as_bytes())?
            .execution
            .unwrap();
        assert_eq!(record.adapter, adapter);
        let usage = record.usage.unwrap();
        assert_eq!((usage.input_tokens, usage.output_tokens), (10, 2));
    }
    Ok(())
}

fn ledger_fixture() -> Result<(
    kcoder_config::PrivateTempDir,
    kcoder_state::continuous_work::ContinuousWorkStore,
    kcoder_types::continuous_work::WorkIdentity,
    String,
    String,
)> {
    use kcoder_state::continuous_work::*;
    use kcoder_types::{TurnAttemptIdentity, continuous_work::*};
    use serde_json::json;
    let temp = kcoder_config::create_private_temp_dir("external-attempt")?;
    let store = ContinuousWorkStore::open_or_create(temp.path())?;
    let scope = WorkScope {
        account_id: "test".into(),
        target_id: "host".into(),
        workspace_id: "project".into(),
    };
    for id in ["root", "leaf"] {
        let source = WorkInputSource {
            kind: "foreground".into(),
            instance_id: "cli".into(),
            conversation_id: id.into(),
        };
        let input = format!("initial-{id}");
        let claim = format!("claim-{id}");
        let work = serde_json::from_value(json!({
            "schemaVersion":1,"identity":{"scope":scope,"workId":id},
            "origin":{"kind":"foreground","initialAttempt":{"threadId":id,"turnId":"turn","attemptId":"first"}},
            "linkedThreadIds":[id],"phase":"pending","revision":{"revision":1,"requirementsRevision":1,
            "controlEpoch":0,"ownerEpoch":0,"acceptedInputSequence":1,"requiredInputSequence":1,"appliedInputSequence":0}
        }))?;
        store.admit(
            &scope,
            work,
            &source,
            &input,
            json!({"text":"test report"}),
            vec![],
        )?;
        store.claim(&scope, id, 1, 0, &claim, id, ClaimTrigger::Input)?;
        store.mark_input_applied(
            &scope,
            id,
            &source,
            &input,
            &claim,
            1,
            0,
            AppliedInputReference {
                attempt: TurnAttemptIdentity {
                    thread_id: id.into(),
                    turn_id: "turn".into(),
                    attempt_id: "first".into(),
                },
                history_uuid: format!("history-{id}"),
            },
        )?;
        store.release_claim(&scope, id, &claim, 1, ClaimSettlement::Completed)?;
    }
    let root = WorkIdentity {
        scope,
        work_id: "root".into(),
    };
    let draft=store.team_apply_with_policy(&root,"root","save",TeamCommand::Save{
        title:"one turn".into(),graph_id:None,revision:None,
        nodes:serde_json::from_value(json!([{"nodeId":"item","workId":"leaf","sourceThreadId":"leaf","dependsOn":[]}]))?
    },TeamHostPolicy::default())?.0;
    let graph = draft.graph_id;
    store.team_apply_with_policy(
        &root,
        "root",
        "start",
        TeamCommand::Start {
            graph_id: graph.clone(),
            revision: draft.graph_revision,
        },
        TeamHostPolicy {
            node_executors: std::collections::BTreeMap::from([("item".into(), "d".repeat(64))]),
            ..Default::default()
        },
    )?;
    let batch = store.team_prepare_batch(&root, &graph, 1)?;
    let attempt = store
        .team_reserve_prepared(batch)?
        .pop()
        .unwrap()
        .attempt_id;
    Ok((temp, store, root, graph, attempt))
}

#[tokio::test]
#[ignore = "requires KCODER_TEST_TEAM_OWNER_BIN pointing to a built KCoder binary"]
async fn external_start_lost_reply_does_not_spawn_twice() -> Result<()> {
    use kcoder_state::continuous_work::ContinuousWorkStore;
    use kcoder_types::team_work::{TeamAttemptState, TeamGraphState};
    use std::time::Duration;
    for adapter in [Provider::Codex, Provider::Claude] {
        let (temp, store, root, graph, attempt) = ledger_fixture()?;
        let (mut command, dir) = owner_fixture("echo sent >> launches; /bin/cat");
        let cancel = CancellationToken::new();
        let turn = match adapter {
            Provider::Codex => {
                r#"{"type":"thread.started","thread_id":"session"}
{"type":"turn.started"}
{"type":"item.completed","item":{"type":"agent_message","text":"answer"}}
{"type":"turn.completed"}"#
            }
            Provider::Claude => {
                r#"{"type":"result","session_id":"session","subtype":"success","permission_denials":[],"is_error":false,"result":"answer"}"#
            }
        };
        let authorize = |db: &ContinuousWorkStore| {
            db.team_launch_bound(&root, &graph, &attempt, &"d".repeat(64))
                .map(drop)
        };
        let first = linux::invoke(
            &mut command,
            turn.as_bytes(),
            Duration::from_secs(3),
            &cancel,
            || authorize(&store),
        )
        .await?;
        assert_eq!(
            observation::observe(adapter, "model", &first)?.text,
            "answer"
        );
        // Simulate losing the terminal response before publishing it.
        drop(first);
        drop(store);
        let other = ContinuousWorkStore::open_existing(temp.path())?.unwrap();
        assert_eq!(other.team_recover(&root.scope)?, 1);
        let prior = other.team_read(&root, "root", &graph)?.0;
        assert_eq!(prior.state, TeamGraphState::NeedsReconciliation);
        assert_eq!(prior.attempts[0].state, TeamAttemptState::Uncertain);
        assert!(
            linux::invoke(
                &mut command,
                turn.as_bytes(),
                Duration::from_secs(3),
                &cancel,
                || authorize(&other)
            )
            .await
            .is_err()
        );
        assert_eq!(other.team_read(&root, "root", &graph)?.0, prior);
        assert!(
            other
                .team_operation(&root, "root", "team/start", "start")?
                .is_some()
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("launches"))?,
            "sent\n"
        );
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires KCODER_TEST_TEAM_OWNER_BIN pointing to a built KCoder binary"]
async fn child_permission_prompt_cannot_auto_allow_and_login_failure_keeps_unknown_cost()
-> Result<()> {
    use std::time::Duration;
    for (adapter, event) in [
        (
            Provider::Codex,
            r#"{"type":"approval.requested","permission":"write"}"#,
        ),
        (
            Provider::Claude,
            r#"{"type":"result","is_error":true,"subtype":"error_during_execution"}"#,
        ),
        (
            Provider::Codex,
            r#"{"type":"thread.started","thread_id":"one"}"#,
        ),
        (
            Provider::Claude,
            r#"{"type":"result","session_id":"one","subtype":"success","is_error":false,"permission_denials":[{"tool_name":"Write"}],"result":"ok"}"#,
        ),
    ] {
        let script = format!(
            "read task || exit 3; echo '{event}'; if read answer; then echo unexpected > approval; fi"
        );
        let (mut command, dir) = owner_fixture(&script);
        let result = linux::invoke(
            &mut command,
            b"task\n",
            Duration::from_secs(3),
            &CancellationToken::new(),
            || Ok(()),
        )
        .await?;
        assert!(!dir.path().join("approval").exists());
        assert!(matches!(
            reconcile(observation::observe(adapter, "fixture", &result), true),
            Reconciliation::Unknown(_)
        ));
    }
    Ok(())
}

#[test]
fn unsupported_resume_never_restarts_session() {
    use kcoder_app_protocol::team_work::{TeamControl, TeamRetry, TeamStart};
    use serde_json::json;
    for key in [
        "resume",
        "sessionId",
        "threadRef",
        "externalSessionId",
        "adopt",
        "resumeFrom",
    ] {
        let mut request = json!({"threadId":"host","workId":"owner","requestId":"r","graphId":"g","graphRevision":1});
        request[key] = json!("prior-session");
        assert!(serde_json::from_value::<TeamStart>(request.clone()).is_err());
        request["action"] = json!("resume");
        assert!(serde_json::from_value::<TeamControl>(request.clone()).is_err());
        request.as_object_mut().unwrap().remove("action");
        request["attemptId"] = json!("a");
        request["nodeId"] = json!("n");
        assert!(serde_json::from_value::<TeamRetry>(request).is_err());
    }
}

#[test]
fn every_required_option_must_be_observed_in_the_correct_program_help() {
    let codex = "  -m, --model <name>\n    --ephemeral\n    --json\n    --sandbox <mode>\n    --config <k=v>\n    --skip-git-repo-check\n    --ignore-user-config\n";
    let claude = "  --model <name>\n --bare\n  -p, --print\n --max-turns\n --tools\n --output-format\n --strict-mcp-config\n --mcp-config\n --no-session-persistence\n";
    for (program, help, other) in [
        (Provider::Codex, codex, claude),
        (Provider::Claude, claude, codex),
    ] {
        assert!(linux::check_options(program, help.as_bytes()).is_ok());
        assert!(linux::check_options(program, other.as_bytes()).is_err());
        for line in help.lines() {
            let invalid = help.replace(
                line,
                " This description mentions --model and --tools and --json",
            );
            assert!(
                linux::check_options(program, invalid.as_bytes()).is_err(),
                "{line}"
            );
        }
        assert!(
            linux::check_options(program, help.replace("--model", "--models").as_bytes()).is_err()
        );
    }
}

#[test]
fn error_categories_do_not_embed_provider_details_or_release_a_process_without_evidence() {
    for (text, reason) in [
        ("team_timeout", TeamUncertainty::Deadline),
        (
            "team_response_unconfirmed",
            TeamUncertainty::StreamInterrupted,
        ),
        ("team_provider_error", TeamUncertainty::ProviderError),
        (
            "team_executor_unexpected_event",
            TeamUncertainty::InvalidOutput,
        ),
        ("sensitive text", TeamUncertainty::Unknown),
    ] {
        assert!(
            matches!(reconcile(Err(anyhow::anyhow!(text)),true),Reconciliation::Unknown(r) if r==reason)
        );
        assert!(matches!(
            reconcile(Err(anyhow::anyhow!(text)), false),
            Reconciliation::NotSent
        ));
    }
    assert!(matches!(
        reconcile(
            Err(anyhow::anyhow!("team_executor_cleanup_unconfirmed")),
            false
        ),
        Reconciliation::CleanupUnknown
    ));
}
