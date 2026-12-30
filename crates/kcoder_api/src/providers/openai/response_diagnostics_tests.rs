use super::*;
use tokio::io::AsyncWriteExt;

async fn response_events(
    reply: Option<(u16, &str)>,
    proxy: bool,
) -> Vec<Result<StreamEvent, ApiErrorKind>> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let reply = reply.map(|(status, body)| format!(
        "HTTP/1.1 {status} Test\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    ));
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let request = crate::providers::http_fixture::read_request(&mut socket).await;
        if proxy {
            assert!(request.starts_with(b"POST http://provider.invalid/v1/responses "));
        } else {
            assert!(request.starts_with(b"POST /v1/responses "));
        }
        if let Some(reply) = reply {
            socket.write_all(reply.as_bytes()).await.unwrap();
        }
    });
    let mut provider = OpenAiProvider::local_compatible()
        .unwrap()
        .with_api_format(ApiFormat::OpenaiResponses);
    provider = if proxy {
        provider
            .with_base_url("http://provider.invalid/v1")
            .with_proxy_url(Some(url))
            .unwrap()
    } else {
        provider.with_base_url(format!("{url}/v1"))
    };
    let events = tokio::time::timeout(
        Duration::from_secs(4),
        provider
            .stream_messages(MessagesRequest::new("fixture", vec![]))
            .unwrap()
            .collect(),
    )
    .await
    .expect("local stream ended");
    crate::providers::http_fixture::join(server).await;
    events
}

#[tokio::test]
async fn responses_disconnect_has_no_status_but_actual_proxy_and_origin_errors_do() {
    for proxy in [false, true] {
        for status in [None, Some(502)] {
            let events = response_events(status.map(|s| (s, "PRIVATE_BODY")), proxy).await;
            assert_eq!(events.len(), 1);
            let error = events[0].as_ref().unwrap_err();
            match status {
                Some(code) => {
                    assert!(
                        matches!(error, ApiErrorKind::Http {metadata, ..} if metadata.status == code)
                    );
                    assert!(error.to_string().contains("HTTP 502"));
                }
                None => {
                    assert!(matches!(error, ApiErrorKind::Network(_)));
                    assert!(!error.to_string().contains("HTTP"));
                }
            }
            assert!(!format!("{error} {error:?}").contains("PRIVATE_BODY"));
        }
    }
}

#[tokio::test]
async fn responses_empty_non_sse_invalid_first_event_and_incomplete_are_distinct() {
    let delta = "event: response.output_text.delta\ndata: {\"delta\":\"ok\"}\n\n";
    let done = "event: response.completed\ndata: {\"response\":{}}\n\n";
    for (body, expected) in [
        ("", "empty_response"),
        ("<html>PRIVATE_BODY</html>", "unexpected_response_format"),
        (r#"{"error":"PRIVATE_BODY"}"#, "unexpected_response_format"),
        (
            "event: response.created\ndata: PRIVATE_BODY\n\n",
            "invalid_first_event",
        ),
        (
            "event: response.completed\ndata: null\n\n",
            "invalid_first_event",
        ),
        ("data: {}\n\n", "invalid_first_event"),
        (delta, "stream_incomplete"),
    ] {
        let body = if expected == "invalid_first_event" {
            format!("{body}{done}")
        } else {
            body.into()
        };
        let events = response_events(Some((200, &body)), false).await;
        let error = events.last().unwrap().as_ref().unwrap_err();
        assert!(
            matches!(error, ApiErrorKind::Api {error_type, ..} if error_type == expected),
            "{expected}: {error}"
        );
        assert!(error.to_string().contains(expected));
        assert!(!format!("{error:?} {error}").contains("PRIVATE_BODY"));
        assert!(
            !events
                .iter()
                .any(|event| matches!(event, Ok(StreamEvent::MessageStop)))
        );
        assert_eq!(
            events.iter().any(Result::is_ok),
            expected == "stream_incomplete"
        );
    }
    let events = response_events(Some((200, &format!("{delta}{done}"))), false).await;
    assert!(events.iter().all(Result::is_ok));
    assert!(matches!(events.last(), Some(Ok(StreamEvent::MessageStop))));
}
