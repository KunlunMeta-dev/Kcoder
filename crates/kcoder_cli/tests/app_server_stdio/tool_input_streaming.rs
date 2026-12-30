//! Real Provider -> Engine -> app-server progress before the upstream terminal frame.

use super::*;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Clone, Copy)]
pub(super) enum ProgressWire {
    Anthropic,
    GenAiChat,
}

struct ToolInputStreamFixture {
    endpoint: String,
    advance: Option<mpsc::Sender<()>>,
    stop: std::sync::Arc<AtomicBool>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl Drop for ToolInputStreamFixture {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        drop(self.advance.take());
        let result = self.worker.take().unwrap().join();
        if !std::thread::panicking() {
            result.unwrap();
        }
    }
}

fn progress_fixture_chunk(socket: &mut std::net::TcpStream, body: &str) {
    write!(socket, "{:x}\r\n{body}\r\n", body.len()).unwrap();
    socket.flush().unwrap();
}

fn progress_fixture_event(socket: &mut std::net::TcpStream, event: &str, data: Value) {
    progress_fixture_chunk(socket, &format!("event: {event}\ndata: {data}\n\n"));
}

pub(super) fn progress_fixture_delta(
    socket: &mut std::net::TcpStream,
    wire: ProgressWire,
    part: &str,
) {
    match wire {
        ProgressWire::Anthropic => progress_fixture_event(
            socket,
            "content_block_delta",
            json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":part}}),
        ),
        ProgressWire::GenAiChat => progress_fixture_chunk(
            socket,
            &format!(
                "data: {}\n\n",
                json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":part}}]},"finish_reason":null}]})
            ),
        ),
    }
}

fn progress_fixture_start(socket: &mut std::net::TcpStream, wire: ProgressWire) {
    progress_fixture_tool_start(socket, wire, "Write", "early-write");
}

pub(super) fn progress_fixture_tool_start(
    socket: &mut std::net::TcpStream,
    wire: ProgressWire,
    name: &str,
    id: &str,
) {
    write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").unwrap();
    match wire {
        ProgressWire::Anthropic => {
            progress_fixture_event(
                socket,
                "message_start",
                json!({"type":"message_start","message":{"id":"progress-message","type":"message","role":"assistant","content":[],"model":"fixture-model","usage":{"input_tokens":1,"output_tokens":0}}}),
            );
            progress_fixture_event(
                socket,
                "content_block_start",
                json!({"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":id,"name":name,"input":{}}}),
            );
        }
        ProgressWire::GenAiChat => progress_fixture_chunk(
            socket,
            &format!(
                "data: {}\n\n",
                json!({"id":"progress-message","model":"fixture-model","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":id,"type":"function","function":{"name":name,"arguments":""}}]},"finish_reason":null}]})
            ),
        ),
    }
}

pub(super) fn progress_fixture_terminal(socket: &mut std::net::TcpStream, wire: ProgressWire) {
    match wire {
        ProgressWire::Anthropic => {
            progress_fixture_event(
                socket,
                "content_block_stop",
                json!({"type":"content_block_stop","index":0}),
            );
            progress_fixture_event(
                socket,
                "message_delta",
                json!({"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":2}}),
            );
            progress_fixture_event(socket, "message_stop", json!({"type":"message_stop"}));
        }
        ProgressWire::GenAiChat => progress_fixture_chunk(
            socket,
            &format!(
                "data: {}\n\ndata: [DONE]\n\n",
                json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]})
            ),
        ),
    }
    socket.write_all(b"0\r\n\r\n").unwrap();
    socket.flush().unwrap();
}

fn progress_fixture_final_answer(socket: &mut std::net::TcpStream, wire: ProgressWire) {
    progress_fixture_final_text(socket, wire, "Done");
}

pub(super) fn progress_fixture_final_text(
    socket: &mut std::net::TcpStream,
    wire: ProgressWire,
    text: &str,
) {
    write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").unwrap();
    match wire {
        ProgressWire::Anthropic => {
            progress_fixture_event(
                socket,
                "message_start",
                json!({"type":"message_start","message":{"id":"final-message","type":"message","role":"assistant","content":[],"model":"fixture-model","usage":{"input_tokens":2,"output_tokens":0}}}),
            );
            progress_fixture_event(
                socket,
                "content_block_start",
                json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
            );
            progress_fixture_event(
                socket,
                "content_block_delta",
                json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":text}}),
            );
            progress_fixture_event(
                socket,
                "content_block_stop",
                json!({"type":"content_block_stop","index":0}),
            );
            progress_fixture_event(
                socket,
                "message_delta",
                json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}),
            );
            progress_fixture_event(socket, "message_stop", json!({"type":"message_stop"}));
        }
        ProgressWire::GenAiChat => progress_fixture_chunk(
            socket,
            &format!(
                "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
                json!({"choices":[{"index":0,"delta":{"content":text},"finish_reason":null}]}),
                json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]})
            ),
        ),
    }
    socket.write_all(b"0\r\n\r\n").unwrap();
    socket.flush().unwrap();
}

fn tool_input_stream_fixture(wire: ProgressWire) -> ToolInputStreamFixture {
    use std::io::Read;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let (advance, gate) = mpsc::channel();
    let stop = std::sync::Arc::new(AtomicBool::new(false));
    let stopped = stop.clone();
    let worker = std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut model_calls = 0;
        while model_calls < 2 && !stopped.load(Ordering::SeqCst) {
            assert!(
                Instant::now() < deadline,
                "progress fixture request timed out"
            );
            let mut socket = match listener.accept() {
                Ok((socket, _)) => socket,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(10));
                    continue;
                }
                Err(error) => panic!("progress fixture accept: {error}"),
            };
            socket
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            socket
                .set_write_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut bytes = Vec::new();
            while !bytes.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                socket.read_exact(&mut byte).unwrap();
                bytes.push(byte[0]);
                assert!(
                    bytes.len() <= 65536,
                    "progress fixture header exceeds budget"
                );
            }
            let header = String::from_utf8(bytes).unwrap().to_ascii_lowercase();
            if !header.starts_with("post ") {
                write!(
                    socket,
                    "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                )
                .unwrap();
                continue;
            }
            assert!(
                header.contains("fixture-only-stream-progress"),
                "progress fixture must receive only its synthetic credential"
            );
            let body = read_fixture_request_body(&mut socket, &header);
            let request: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(request["model"], "fixture-model");
            model_calls += 1;
            if model_calls == 2 {
                if let ProgressWire::Anthropic = wire {
                    assert!(
                        request["messages"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|message| {
                                message["content"].as_array().is_some_and(|content| {
                                    content.iter().any(|block| {
                                        block["type"] == "tool_result"
                                            && block["tool_use_id"] == "early-write"
                                            && block["is_error"] != true
                                            && !block.to_string().contains("interrupted")
                                    })
                                })
                            }),
                        "the next request must contain the completed tool result"
                    );
                }
                progress_fixture_final_answer(&mut socket, wire);
                continue;
            }
            progress_fixture_start(&mut socket, wire);
            // Keep the whole input below 128 bytes, while forcing two visible lines.
            for part in [r#"{"file_path":"streamed.txt","content":"one"#, r#"\ntwo"#] {
                progress_fixture_delta(&mut socket, wire, part);
                loop {
                    match gate.recv_timeout(Duration::from_millis(50)) {
                        Ok(()) => break,
                        Err(mpsc::RecvTimeoutError::Timeout)
                            if !stopped.load(Ordering::SeqCst) && Instant::now() < deadline => {}
                        _ => return,
                    }
                }
            }
            progress_fixture_delta(&mut socket, wire, "\\n\"}");
            progress_fixture_terminal(&mut socket, wire);
        }
    });
    ToolInputStreamFixture {
        endpoint,
        advance: Some(advance),
        stop,
        worker: Some(worker),
    }
}

fn assert_tool_lines_reach_stdio_before_provider_terminal(wire: ProgressWire, stop_hook: bool) {
    let temporary = tempfile::tempdir().unwrap();
    let workspace = temporary.path().join("workspace");
    let config = temporary.path().join("profile");
    std::fs::create_dir_all(&workspace).unwrap();
    if stop_hook {
        let profile = kcoder_config::PrivateDirectory::open_or_create(&config).unwrap();
        let command = if cfg!(windows) {
            "Add-Content stop-hook-runs.txt stop; Write-Output '{\"continue\":false}'"
        } else {
            "echo stop >> stop-hook-runs.txt; printf '{\"continue\":false}'"
        };
        profile
            .atomic_replace(
                std::ffi::OsStr::new("settings.json"),
                &serde_json::to_vec(&json!({
                    "hooks": {"Stop":[{"hooks":[{"type":"command","command":command}]}]}
                }))
                .unwrap(),
            )
            .unwrap();
    }
    let fixture = tool_input_stream_fixture(wire);
    let settings = temporary.path().join("settings.json");
    let format = match wire {
        ProgressWire::Anthropic => "anthropic_messages",
        ProgressWire::GenAiChat => "openai_chat_completions",
    };
    std::fs::write(&settings, serde_json::to_vec(&json!({
        "active_provider":"progress-fixture", "permission_mode":"bypass", "max_retries":0,
        "session_memory":{"enabled":false},
        "providers":{"progress-fixture":{
            "api_format":format, "endpoint":fixture.endpoint, "default_model":"fixture-model",
            "authentication":{"mode":"api_key"}, "credential_env":["KCODER_STREAM_PROGRESS_FIXTURE_KEY"],
            "chat_protocol":"standard", "context_window_tokens":128000,
            "output_headroom_tokens":8192, "max_output_tokens":8192,
            "request_timeout_secs":20, "no_proxy":true
        }}
    })).unwrap()).unwrap();
    let mut builder = TestAppServer::builder(&workspace, &settings)
        .config_dir(&config)
        .without_scenario();
    builder.training_mode = true;
    // Explicit fixture values prevent inherited developer credentials/endpoints
    // from reaching the test transport; no global environment is changed.
    for name in [
        "KCODER_STREAM_PROGRESS_FIXTURE_KEY",
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
    ] {
        builder
            .extra_env
            .push((name.into(), "fixture-only-stream-progress".into()));
    }
    for name in ["OPENAI_BASE_URL", "ANTHROPIC_BASE_URL"] {
        builder
            .extra_env
            .push((name.into(), fixture.endpoint.clone().into()));
    }
    builder
        .extra_env
        .push(("KCODER_PROVIDER".into(), "progress-fixture".into()));
    builder
        .extra_env
        .push(("KCODER_PERMISSION_MODE".into(), "bypass".into()));
    for name in [
        "KCODER_USE_ANTHROPIC",
        "KCODER_USE_OPENAI",
        "KCODER_USE_LOCAL",
        "KCODER_USE_VLLM",
        "KCODER_USE_SGLANG",
        "KCODER_USE_GEMINI",
        "KCODER_USE_GROK",
        "KCODER_USE_KUNLUNMETA",
    ] {
        builder.extra_env.push((name.into(), "0".into()));
    }
    let mut server = builder.spawn();
    server.send(json!({"id":1,"method":"initialize","params":{
        "protocolVersion":"2026-07-27","clientInfo":{"name":"progress-fixture","version":"1"},
        "capabilities":{"experimental":{"threadStreamContextV1":true}}
    }}));
    assert!(server.response(1).get("error").is_none());
    server.send(json!({"id":2,"method":"thread/start","params":{}}));
    let thread = server.response(2)["result"]["thread"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    server.send(json!({"id":3,"method":"turn/start","params":{"threadId":thread,"input":[{"type":"text","text":"Create streamed.txt with the complete supplied content"}]}}));
    let accepted = server.response(3);
    assert!(accepted.get("error").is_none(), "{accepted}");
    let turn = accepted["result"]["turn"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let deadline = Instant::now() + Duration::from_secs(15);
    for expected in [1, 2] {
        loop {
            let value = server.next_value(deadline);
            eprintln!(
                "progress fixture gate={expected} method={} item={} event={} id={} chars={:?} generated={:?}",
                value["method"].as_str().unwrap_or("-"),
                value["params"]["item"]["type"].as_str().unwrap_or("-"),
                value["params"]["event"]["type"].as_str().unwrap_or("-"),
                value["params"]["event"]["id"].as_str().unwrap_or("-"),
                value["params"]["event"]["chars"].as_u64(),
                value["params"]["event"]["lines"]["generatedLines"].as_u64(),
            );
            assert!(
                !(value["method"] == "item/started"
                    && value["params"]["item"]["type"] == "toolCall"),
                "tool execution was projected before its upstream input completed"
            );
            assert_ne!(value["method"], "turn/completed", "{value}");
            let event = &value["params"]["event"];
            if value["method"] == "item/event"
                && event["type"] == "tool_input_progress"
                && event["lines"]["generatedLines"] == expected
            {
                assert_eq!(event["id"], "early-write");
                assert_eq!(event["name"], "write");
                assert_eq!(value["params"]["threadId"], thread);
                assert_eq!(value["params"]["turnId"], turn);
                assert!(event["chars"].as_u64().unwrap() < 128);
                assert!(!workspace.join("streamed.txt").exists());
                server.send(
                    json!({"id":10+expected,"method":"thread/resume","params":{"threadId":thread}}),
                );
                let resumed = server.response(10 + expected);
                let context = &resumed["result"]["streamContext"];
                assert_eq!(context["serverId"], value["params"]["serverId"]);
                assert_eq!(context["activeTurn"]["id"], turn);
                assert_eq!(context["activeTurn"]["threadId"], thread);
                assert_eq!(context["activeTurn"]["status"], "running");
                assert_eq!(
                    context["activeTurn"]["attemptId"],
                    accepted["result"]["turn"]["attemptId"]
                );
                assert!(
                    context["throughSequence"].as_u64().unwrap()
                        >= value["params"]["sequence"].as_u64().unwrap()
                );
                fixture.advance.as_ref().unwrap().send(()).unwrap();
                break;
            }
        }
    }
    let mut tool_started = false;
    loop {
        let value = server.next_value(deadline);
        if value["method"] == "item/started" && value["params"]["item"]["id"] == "early-write" {
            tool_started = true;
        }
        if value["method"] == "turn/completed" {
            assert_eq!(value["params"]["turn"]["status"], "completed", "{value}");
            break;
        }
    }
    assert!(tool_started);
    server.send(json!({"id":20,"method":"thread/resume","params":{"threadId":thread}}));
    assert!(server.response(20)["result"]["streamContext"]["activeTurn"].is_null());
    assert_eq!(
        std::fs::read_to_string(workspace.join("streamed.txt")).unwrap(),
        "one\ntwo\n"
    );
    if stop_hook {
        assert_eq!(
            std::fs::read_to_string(workspace.join("stop-hook-runs.txt"))
                .unwrap()
                .lines()
                .count(),
            1
        );
    }
    server.shutdown_successfully();
}

#[test]
fn anthropic_tool_lines_reach_stdio_before_provider_terminal() {
    assert_tool_lines_reach_stdio_before_provider_terminal(ProgressWire::Anthropic, false);
}

#[test]
fn genai_chat_tool_lines_reach_stdio_before_provider_terminal() {
    assert_tool_lines_reach_stdio_before_provider_terminal(ProgressWire::GenAiChat, false);
}

#[test]
fn anthropic_stop_hook_preserves_tool_execution_and_completed_receipt() {
    assert_tool_lines_reach_stdio_before_provider_terminal(ProgressWire::Anthropic, true);
}

#[cfg(windows)]
#[test]
fn powershell_tool_does_not_inherit_app_server_stdin() {
    let scope = tempfile::tempdir().unwrap();
    let workspace = scope.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let (endpoint, calls, provider) = serving_fixture_decided_bounded(
        |index, _| match index {
            0 => FixtureAnswer::Tool {
                id: "check-shell-stdin".into(),
                name: "PowerShell".into(),
                input: json!({
                    "command": "if ([Console]::OpenStandardInput().ReadByte() -ne -1) { exit 1 }; Write-Output 'SHELL_STDIN_EOF'",
                    "timeout": 5000
                }),
            },
            _ => FixtureAnswer::Text("Checked the tool's standard input.".into()),
        },
        Some(2),
        Duration::from_secs(15),
    );
    let settings = scope.path().join("settings.json");
    write_fixture_provider_settings(&settings, &endpoint);
    let mut config: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    config["permission_mode"] = json!("bypass");
    std::fs::write(&settings, serde_json::to_vec(&config).unwrap()).unwrap();
    let mut server = TestAppServer::builder(&workspace, &settings)
        .without_scenario()
        .spawn();
    server.initialize(1);
    server.send(json!({"id":2,"method":"thread/start","params":{}}));
    let created = server.response(2);
    let thread_id = created["result"]["thread"]["id"].as_str().unwrap();
    server.send(json!({"id":3,"method":"turn/start","params":{
        "threadId":thread_id,"input":[{"type":"text","text":"Inspect the tool's standard input."}]
    }}));
    let accepted = server.response(3);
    assert!(accepted["error"].is_null(), "{accepted}");
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut saw_eof = false;
    loop {
        let event = server.next_value(deadline);
        let item = &event["params"]["item"];
        if event["method"] == "item/completed" && item["id"] == "check-shell-stdin" {
            assert_eq!(item["status"], "completed", "{event}");
            assert!(
                item["output"].as_str().unwrap().contains("SHELL_STDIN_EOF"),
                "{event}"
            );
            saw_eof = true;
        }
        if event["method"] == "turn/completed" {
            assert_eq!(event["params"]["turn"]["status"], "completed", "{event}");
            break;
        }
    }
    assert!(saw_eof);
    server.shutdown_successfully();
    provider.join().unwrap();
    let calls = calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert!(calls[1].to_string().contains("SHELL_STDIN_EOF"));
}
