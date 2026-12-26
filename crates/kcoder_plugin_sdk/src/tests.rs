use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, duplex, split};
use tokio::time::timeout;

use super::*;

#[derive(Deserialize, JsonSchema)]
struct EchoInput {
    text: String,
}

async fn echo(input: EchoInput) -> CallToolResult {
    if input.text.is_empty() {
        return CallToolResult::error(vec![ContentBlock::text("Supply nonempty text.")]);
    }
    CallToolResult::success(vec![ContentBlock::text(input.text)])
}

#[test]
fn rejects_duplicate_names_and_non_object_input() {
    let mut plugin = ToolPlugin::new("test", "1.0.0");
    plugin.register_tool("echo", "Echo text", echo).unwrap();
    assert!(matches!(
        plugin.register_tool("echo", "Repeated tool", echo),
        Err(RegistrationError::DuplicateTool(name)) if name == "echo"
    ));
    assert!(matches!(
        plugin.register_tool("invalid name", "Invalid tool", echo),
        Err(RegistrationError::InvalidName(_))
    ));
    assert!(matches!(
        plugin.register_tool("non_object", "Invalid input", |_: String| async {
            unreachable!()
        }),
        Err(RegistrationError::InvalidInputSchema { .. })
    ));
}

#[tokio::test]
async fn discovers_and_calls_tools_with_the_kcoder_stdio_protocol() {
    let mut plugin = ToolPlugin::new("test", "1.0.0");
    plugin.register_tool("echo", "Echo text", echo).unwrap();
    let (server, client) = duplex(16_384);
    let service = tokio::spawn(async move {
        let service = plugin.serve(split(server)).await.unwrap();
        assert!(matches!(
            service.waiting().await.unwrap(),
            QuitReason::Closed
        ));
    });

    timeout(Duration::from_secs(10), async {
        let (read, mut write) = split(client);
        let mut lines = BufReader::new(read).lines();
        let requests = [
            json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
                "protocolVersion":"2024-11-05","capabilities":{},
                "clientInfo":{"name":"kcoder","version":"0.1.0"}
            }}),
            json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
            json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
            json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{
                "name":"echo","arguments":{"text":"Rust SDK"}
            }}),
            json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{
                "name":"echo","arguments":{"text":""}
            }}),
            json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{
                "name":"echo","arguments":{"text":123}
            }}),
        ];
        for request in requests {
            write
                .write_all(format!("{request}\n").as_bytes())
                .await
                .unwrap();
            if request["id"].is_null() {
                continue;
            }
            let response: Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(response["id"], request["id"]);
            let result = &response["result"];
            match request["id"].as_i64().unwrap() {
                1 => {
                    assert_eq!(result["protocolVersion"], "2024-11-05");
                    assert!(result["capabilities"]["tools"].is_object());
                }
                2 => {
                    let tool = &result["tools"][0];
                    assert_eq!(tool["name"], "echo");
                    assert_eq!(tool["inputSchema"]["properties"]["text"]["type"], "string");
                    assert_eq!(tool["inputSchema"]["required"], json!(["text"]));
                }
                3 => assert_eq!(result["content"][0]["text"], "Rust SDK"),
                4 => assert_eq!(result["isError"], true),
                5 => assert_eq!(response["error"]["code"], -32602),
                _ => unreachable!(),
            }
        }
        drop((lines, write));
        service.await.unwrap();
    })
    .await
    .expect("stdio handshake, calls, and shutdown must complete");
}
