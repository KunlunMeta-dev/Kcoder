use super::*;
use kcoder_types::{ContentDelta, MessagesRequest, StreamEvent};
use serde_json::json;
use std::sync::Mutex;

#[test]
fn hidden_turn_option_needs_specific_cli_evidence_and_independent_guard_flags() {
    let help=b"--bare\n--model\n-p, --print\n--tools\n--strict-mcp-config\n--mcp-config\n--output-format\n--no-session-persistence";
    let confirmation = b"error: option '--max-turns <turns>' argument missing\n";
    assert!(linux::check_hidden_turn_bound(help, confirmation).is_ok());
    assert!(linux::check_hidden_turn_bound(&help[7..], confirmation).is_err());
    for denied in [
        "",
        "error: unknown option '--max-turns'",
        "--max-turns ignored",
        "error: option '--max-turns-extra <turns>' argument missing",
        "error: option '--max-turns <turns>' argument missing\nfailed",
    ] {
        assert!(linux::check_hidden_turn_bound(help, denied.as_bytes()).is_err());
    }
}

#[test]
fn ambiguous_or_unbounded_request_headers_block_before_inference() {
    let raw = "POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1:3000\r\nx-api-key: local\r\nContent-Type: application/json\r\nContent-Length: 25\r\n\r\n";
    let check = |text: &str| headers(text.as_bytes(), Provider::Claude, "local");
    assert_eq!(
        check(raw).unwrap(),
        Some(("/v1/messages".to_owned(), raw.len(), 25))
    );
    assert!(check(&raw[..17]).unwrap().is_none());
    assert!(headers(raw.as_bytes(), Provider::Codex, "local").is_err());
    let largest = raw.replace("25", &MAX_REQUEST.to_string());
    assert_eq!(check(&largest).unwrap().unwrap().2, MAX_REQUEST);
    for altered in [
        raw.replace("POST", "GET"),
        raw.replace("local", "wrong"),
        raw.replace("127.0.0.1", "example.invalid"),
        raw.replace("application/json", "text/html"),
        raw.replace("25", "0"),
        raw.replace("25", &(MAX_REQUEST + 1).to_string()),
        raw.replace("25", "25\r\nContent-Length: 25"),
        raw.replace("25", "25\r\nTransfer-Encoding: chunked"),
        raw.replace("25", "25\r\nAuthorization: Bearer other"),
    ] {
        assert!(check(&altered).is_err());
    }
}

struct Recorder(Mutex<Vec<MessagesRequest>>);
impl kcoder_api::Provider for Recorder {
    fn name(&self) -> &'static str {
        "bridge-receiver"
    }
    fn supports_private_requests(&self) -> bool {
        true
    }
    fn stream_messages(
        &self,
        request: MessagesRequest,
    ) -> std::result::Result<kcoder_api::ProviderStream, kcoder_api::ApiErrorKind> {
        self.0.lock().unwrap().push(request);
        Ok(Box::pin(futures::stream::iter([
            Ok(StreamEvent::ContentBlockDelta {
                index: 0,
                delta: ContentDelta::TextDelta {
                    text: "bounded answer".into(),
                },
            }),
            Ok(StreamEvent::MessageStop),
        ])))
    }
}

#[tokio::test]
async fn one_connection_can_only_deliver_the_confirmed_input_once() -> Result<()> {
    for (adapter, route, auth, body) in [
        (
            Provider::Codex,
            "/v1/responses",
            "Authorization: Bearer local",
            json!({"model":"fixture","stream":true,"tools":[{"type":"function","name":"unapproved"}],
            "input":[{"role":"developer","type":"message","content":[{"type":"input_text","text":"forbidden metadata"}]},
              {"role":"user","content":[{"type":"input_text","text":"confirmed task"}]}]}),
        ),
        (
            Provider::Claude,
            "/v1/messages?beta=true",
            "x-api-key: local",
            json!({"model":"fixture","stream":true,"system":"unapproved",
            "messages":[{"role":"user","content":[{"type":"text","text":"confirmed task"}]}]}),
        ),
    ] {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("one.sock");
        let listener = UnixListener::bind(&path)?;
        let provider = Arc::new(Recorder(Mutex::new(Vec::new())));
        let relay = Relay {
            listener,
            provider: provider.clone(),
            adapter,
            model: "fixture",
            nonce: "local",
            prompt: "confirmed task",
        };
        let serve = tokio::spawn(relay.serve(CancellationToken::new()));
        let mut client = UnixStream::connect(&path).await?;
        let bytes = body.to_string();
        let request = format!(
            "POST {route} HTTP/1.1\r\nHost: 127.0.0.1:3100\r\n{auth}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{bytes}",
            bytes.len()
        );
        client.write_all(request.as_bytes()).await?;
        let mut output = String::new();
        client.read_to_string(&mut output).await?;
        assert_eq!(serve.await??, ("bounded answer".to_string(), None));
        assert!(output.starts_with("HTTP/1.1 200 OK"));
        assert!(output.contains("bounded answer"));
        assert!(!output.contains("usage"));
        assert!(UnixStream::connect(&path).await.is_err());
        let requests = provider.0.lock().unwrap();
        assert_eq!(requests.len(), 1);
        let request = &requests[0];
        assert!(request.suppress_debug_capture && request.tools.is_empty());
        assert_eq!(request.messages.len(), 1);
        let serialized = serde_json::to_string(request)?;
        assert!(serialized.contains("confirmed task"));
        assert!(!serialized.contains("unapproved") && !serialized.contains("forbidden metadata"));
    }
    Ok(())
}

#[test]
fn only_the_explicit_model_metadata_notice_is_diagnostic() {
    let events=[
      json!({"type":"thread.started","thread_id":"cli"}),
      json!({"type":"item.completed","item":{"type":"error","id":"one","message":"Model metadata for `fixture` not found. Defaulting to fallback metadata; this can degrade performance and cause issues."}}),
      json!({"type":"turn.started"}),
      json!({"type":"item.completed","item":{"type":"agent_message","id":"two","text":"ok"}}),
      json!({"type":"turn.completed"}),
    ].map(|v|v.to_string()).join("\n");
    let parse = |s: &str| observation::observe_relayed(Provider::Codex, "fixture", s.as_bytes());
    assert!(parse(&events).is_ok());
    assert!(observation::observe(Provider::Codex, "fixture", events.as_bytes()).is_err());
    for altered in [
        events.replace("fixture", "other"),
        events.replace("not found", "forbidden"),
        events.replace("error", "approval"),
        events.replace("two", "one"),
    ] {
        assert!(parse(&altered).is_err());
    }
}
