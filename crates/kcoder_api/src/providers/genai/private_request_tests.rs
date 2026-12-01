use super::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

async fn read_request(socket: &mut tokio::net::TcpStream) -> (String, Value) {
    let mut bytes = Vec::new();
    loop {
        let mut chunk = [0; 4096];
        let count = socket.read(&mut chunk).await.unwrap();
        assert!(count > 0, "Owned request ended before its body");
        bytes.extend_from_slice(&chunk[..count]);
        assert!(bytes.len() <= 65536);
        if let Some(end) = bytes.windows(4).position(|value| value == b"\r\n\r\n") {
            let headers = String::from_utf8(bytes[..end].to_vec())
                .unwrap()
                .to_lowercase();
            let size: usize = headers
                .lines()
                .find_map(|line| {
                    line.strip_prefix("content-length:")
                        .map(|value| value.trim().parse().unwrap())
                })
                .unwrap();
            if bytes.len() >= end + 4 + size {
                return (
                    headers,
                    serde_json::from_slice(&bytes[end + 4..end + 4 + size]).unwrap(),
                );
            }
        }
    }
}

async fn respond(socket: &mut tokio::net::TcpStream, frames: &[Value]) {
    let body = frames
        .iter()
        .map(|frame| format!("data: {frame}\n\n"))
        .collect::<String>()
        + "data: [DONE]\n\n";
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    socket.write_all(response.as_bytes()).await.unwrap();
    socket.shutdown().await.unwrap();
}

#[tokio::test]
async fn private_wire_keeps_auth_schema_tools_usage_and_omitted_output_limit() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let (headers, body) = read_request(&mut socket).await;
        assert!(headers.starts_with("post /v1/chat/completions "));
        assert!(headers.contains("authorization: bearer synthetic-private-key"));
        assert!(headers.contains("user-agent: owned-private-transport"));
        assert_eq!(body["model"], "owned-model");
        assert_eq!(
            body["response_format"]["json_schema"]["name"],
            "owned_result"
        );
        assert_eq!(body["response_format"]["json_schema"]["strict"], true);
        assert_eq!(body["tools"][0]["function"]["name"], "read");
        assert_eq!(
            body["chat_template_kwargs"],
            json!({"enable_thinking": false})
        );
        for field in [
            "max_tokens",
            "max_completion_tokens",
            "max_output_tokens",
            "suppress_debug_capture",
            "debug_session_id",
        ] {
            assert!(
                body.get(field).is_none(),
                "Local-only or omitted field reached the wire: {field}"
            );
        }
        respond(&mut socket, &[
            json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"owned-call","type":"function","function":{"name":"read","arguments":"{\"path\":"}}]},"finish_reason":null}]}),
            json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"README.md\"}"}}]},"finish_reason":"tool_calls"}]}),
            json!({"choices":[],"usage":{"prompt_tokens":17,"completion_tokens":2,"total_tokens":19}}),
        ]).await;
    });
    let provider = GenAiProvider::new("synthetic-private-key")
        .unwrap()
        .with_base_url(endpoint)
        .with_user_agent("owned-private-transport")
        .unwrap()
        .with_no_proxy(true)
        .unwrap()
        .with_timeout_secs(10)
        .unwrap()
        .with_extra_body_field("max_tokens", Value::Null)
        .with_extra_body_field("max_completion_tokens", Value::Null)
        .with_extra_body_field("max_output_tokens", Value::Null)
        .with_extra_body_field("chat_template_kwargs", json!({"enable_thinking": false}));
    assert!(provider.supports_private_requests());
    assert!(
        provider.private_transport.get().is_none(),
        "Metadata must not initialize another transport"
    );
    let mut request = MessagesRequest::new(
        "owned-model",
        vec![Message::user_text("Owned private fixture")],
    );
    request.suppress_debug_capture = true;
    request.debug_session_id = Some("owned-private-capture-disabled".into());
    request.response_json_schema = Some(kcoder_types::ResponseJsonSchema {
        name: "owned_result".into(),
        description: None,
        strict: true,
        schema: json!({"type":"object","properties":{},"additionalProperties":false}),
    });
    request.tools.push(kcoder_types::ToolDefinition {
        name: "read".into(), description: "Read an owned file".into(),
        input_schema: json!({"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}),
    });
    let events = tokio::time::timeout(
        Duration::from_secs(10),
        provider
            .stream_messages(request)
            .unwrap()
            .collect::<Vec<_>>(),
    )
    .await
    .unwrap();
    server.await.unwrap();
    assert!(provider.private_transport.get().is_some());
    assert!(events.iter().all(Result::is_ok), "{events:?}");
    let arguments = events
        .iter()
        .filter_map(|event| match event {
            Ok(StreamEvent::ContentBlockDelta {
                delta: ContentDelta::InputJsonDelta { partial_json },
                ..
            }) => Some(partial_json.as_str()),
            _ => None,
        })
        .collect::<String>();
    assert_eq!(
        serde_json::from_str::<Value>(&arguments).unwrap(),
        json!({"path":"README.md"})
    );
    assert!(events.iter().any(|event| matches!(event,
        Ok(StreamEvent::MessageDelta { delta }) if delta.usage.as_ref().is_some_and(|usage|
            usage.input_tokens == 17 && usage.output_tokens == 2))));
    assert!(matches!(events.last(), Some(Ok(StreamEvent::MessageStop))));
}

#[test]
fn private_transport_cache_is_scoped_to_the_same_immutable_configuration() {
    let original = GenAiProvider::new("synthetic-private-key")
        .unwrap()
        .with_base_url("http://127.0.0.1:1/first");
    assert_eq!(
        original.private_transport().unwrap().endpoint(),
        Some("http://127.0.0.1:1/first")
    );
    let changed = original
        .clone()
        .with_base_url("http://127.0.0.1:1/second")
        .with_timeout_secs(19)
        .unwrap()
        .with_extra_body_field("max_tokens", Value::Null);
    assert_eq!(
        changed.private_transport().unwrap().endpoint(),
        Some("http://127.0.0.1:1/second")
    );
    assert_eq!(
        changed.private_transport().unwrap().request_timeout_secs(),
        Some(19)
    );
    assert_eq!(
        original.private_transport().unwrap().endpoint(),
        Some("http://127.0.0.1:1/first")
    );
}

#[tokio::test]
async fn private_transport_preserves_the_explicit_proxy_route() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let (headers, _) = read_request(&mut socket).await;
        assert!(headers.starts_with("post http://owned-private.invalid/v1/chat/completions "));
        respond(
            &mut socket,
            &[
                json!({"choices":[{"index":0,"delta":{"content":"42"},"finish_reason":null}]}),
                json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}),
            ],
        )
        .await;
    });
    let provider = GenAiProvider::new("synthetic-private-key")
        .unwrap()
        .with_base_url("http://owned-private.invalid/v1")
        .with_no_proxy(true)
        .unwrap()
        .with_proxy_url(Some(proxy))
        .unwrap();
    let mut request = MessagesRequest::new(
        "owned-model",
        vec![Message::user_text("Owned proxy fixture")],
    );
    request.suppress_debug_capture = true;
    let events = tokio::time::timeout(
        Duration::from_secs(10),
        provider
            .stream_messages(request)
            .unwrap()
            .collect::<Vec<_>>(),
    )
    .await
    .unwrap();
    server.await.unwrap();
    assert!(events.iter().all(Result::is_ok), "{events:?}");
    assert!(events.iter().any(|event| matches!(event,
        Ok(StreamEvent::ContentBlockDelta { delta: ContentDelta::TextDelta { text }, .. }) if text == "42")));
}
