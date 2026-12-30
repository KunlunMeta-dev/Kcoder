//! Schema-level checks only. No host action or permission request is performed here.
use super::{
    inline_local_schema_refs_for_model, schema_with_parameter_guidance,
    validate_input_against_schema,
};
use crate::session_discovery::{ListSessionsTool, SessionDiscoveryCall, SessionDiscoveryHost};
use crate::session_messages::{
    GetSessionMessageReceiptTool, ListSessionMessageReceiptsTool, SendSessionMessageTool,
    SessionMessageCall, SessionMessageSendError, SessionMessagesHost,
};
use crate::{ToolError, ToolRegistry};
use async_trait::async_trait;
use kcoder_types::cross_session_messages::AgentMessageIntent;
use serde_json::{Value, json};
use std::sync::Arc;

struct SchemaHost;

#[async_trait]
impl SessionDiscoveryHost for SchemaHost {
    async fn list(&self, _: SessionDiscoveryCall, _: Option<String>) -> Result<Value, ToolError> {
        unreachable!()
    }

    fn supports_read(&self) -> bool {
        true
    }
    fn supports_task_board(&self) -> bool {
        true
    }
}

#[async_trait]
impl SessionMessagesHost for SchemaHost {
    async fn send(
        &self,
        _: SessionMessageCall,
        _: AgentMessageIntent,
    ) -> Result<Value, SessionMessageSendError> {
        unreachable!()
    }

    async fn receipt(&self, _: SessionMessageCall, _: Value) -> Result<Value, ToolError> {
        unreachable!()
    }
}

fn registry() -> ToolRegistry {
    let discovery = ListSessionsTool::new(Arc::new(SchemaHost));
    crate::default_registry_for_platform(crate::ToolPlatform::UnixLike)
        .register(crate::PowerShellTool)
        .register(crate::ConfigTool)
        .register(crate::ShowWidgetTool::preview())
        .register(crate::tool_search::ToolSearchTool)
        .register(crate::tool_execute::ToolExecuteTool)
        .register(discovery.read_tool().unwrap())
        .register(discovery.task_board_tool().unwrap())
        .register(discovery)
        .register(SendSessionMessageTool::new(Arc::new(SchemaHost)))
        .register(GetSessionMessageReceiptTool::new(Arc::new(SchemaHost)))
        .register(ListSessionMessageReceiptsTool::new(Arc::new(SchemaHost)))
}

#[test]
fn native_examples_and_type_errors_survive_model_projection() {
    let registry = registry();
    let address = json!({"targetId":"host-A","workspaceId":"repo","threadId":"peer"});
    let report = "结果\n".repeat(500);
    // Pick a typed field to corrupt, or the root for a no-argument tool.
    let cases = [
        (
            "WorkflowDraft",
            json!({"action":"update","id":"flow","expected_revision":1,"input_schema":null}),
            "/expected_revision",
        ),
        (
            "Workflow",
            json!({"script":"return args.n * 2","args_json":"{\"n\":7}"}),
            "/args_json",
        ),
        (
            "spawn_agent",
            json!({"message":"Inspect build logs","run_in_background":false}),
            "/run_in_background",
        ),
        (
            "explore_agent",
            json!({"message":"Trace calls","context_turns":2}),
            "/context_turns",
        ),
        (
            "SendMessage",
            json!({"agent_id":"child","message":"Check tests"}),
            "/agent_id",
        ),
        (
            "wait",
            json!({"agent_id":"child","timeout_ms":5000}),
            "/timeout_ms",
        ),
        ("close_agent", json!({"agent_id":"child"}), "/agent_id"),
        ("ListSessions", json!({"title":"构建","limit":3}), "/limit"),
        (
            "ReadSession",
            json!({"threadId":"peer","targetAddress":address,"includeOutputs":false}),
            "/includeOutputs",
        ),
        (
            "SendSessionMessage",
            json!({"targetThreadId":"peer","targetAddress":address,"text":report,"response":"final"}),
            "/text",
        ),
        (
            "GetSessionMessageReceipt",
            json!({"clientMessageId":"outbound"}),
            "/clientMessageId",
        ),
        (
            "ListSessionMessageReceipts",
            json!({"createdAfterMs":1}),
            "/createdAfterMs",
        ),
        (
            "ListTaskBoard",
            json!({"states":["waiting"],"limit":5}),
            "/limit",
        ),
        (
            "bash",
            json!({"command":"pwd","timeout":5000,"run_in_background":false}),
            "/timeout",
        ),
        (
            "PowerShell",
            json!({"command":"Get-Location","timeout":5000}),
            "/timeout",
        ),
        (
            "REPL",
            json!({"code":"console.log(1)","timeout":5}),
            "/timeout",
        ),
        (
            "read",
            json!({"file_path":"资料/目录 a.txt","format":"raw","fresh":true}),
            "/fresh",
        ),
        (
            "write",
            json!({"file_path":"资料/目录 a.txt","content":report}),
            "/content",
        ),
        (
            "edit",
            json!({"file_path":"src/lib.rs","old_string":"a\nb","new_string":"","replace_all":false}),
            "/replace_all",
        ),
        (
            "glob",
            json!({"pattern":"**/*.rs","path":"src","limit":1}),
            "/limit",
        ),
        (
            "grep",
            json!({"pattern":"needle","context":1,"-i":false}),
            "/context",
        ),
        (
            "AskUserQuestion",
            json!({"questions":[{"question":"Which?","header":"Scope","options":[{"label":"One","description":"First"},{"label":"Both","description":"All"}],"multi_select":false}]}),
            "/questions/0/multi_select",
        ),
        (
            "Config",
            json!({"setting":"render_markdown","value":false}),
            "/setting",
        ),
        (
            "ContextHistory",
            json!({"query":"构建","limit":2}),
            "/limit",
        ),
        (
            "show_widget",
            json!({"action":"read","lookup_tool_call_id":"render","include_source":false}),
            "/include_source",
        ),
        (
            "TaskCreate",
            json!({"subject":"Review","description":"Inspect logs","metadata":{"verified":false}}),
            "/description",
        ),
        (
            "TaskUpdate",
            json!({"taskId":"t","addBlockedBy":["a","b"],"metadata":{"stale":null}}),
            "/addBlockedBy/1",
        ),
        ("TaskGet", json!({"taskId":"t"}), "/taskId"),
        ("TaskList", json!({}), ""),
        (
            "TaskOutput",
            json!({"task_id":"job","block":false}),
            "/block",
        ),
        ("TaskStop", json!({"task_id":"job"}), "/task_id"),
        (
            "TodoWrite",
            json!({"TodoList":[],"clear_reason":"Cancelled"}),
            "/TodoList",
        ),
        (
            "Sleep",
            json!({"duration_seconds":0.1}),
            "/duration_seconds",
        ),
        (
            "create_goal",
            json!({"objective":"Review logs","token_budget":2000}),
            "/token_budget",
        ),
        ("get_goal", json!({}), ""),
        (
            "update_goal",
            json!({"status":"blocked","reason":"Missing file"}),
            "/reason",
        ),
        (
            "WebSearch",
            json!({"query":"release notes","allowed_domains":["example.com"]}),
            "/query",
        ),
        (
            "WebFetch",
            json!({"url":"https://example.com","fresh":true}),
            "/fresh",
        ),
        (
            "WebBrowser",
            json!({"url":"https://example.com","action":"snapshot"}),
            "/url",
        ),
        (
            "DiscoverSkills",
            json!({"description":"review tests","limit":2}),
            "/limit",
        ),
        ("skill", json!({"skill":"review","args":"123"}), "/skill"),
        ("memory_get", json!({"id":2,"kind":"observation"}), "/id"),
        (
            "memory_search",
            json!({"query":"setup","limit":2}),
            "/limit",
        ),
        ("remember", json!({"fact":"Use concise reports"}), "/fact"),
        (
            "tool_search",
            json!({"query":"编辑工作流","limit":1}),
            "/limit",
        ),
        (
            "tool_execute",
            json!({"tool_name":"WorkflowDraft","arguments":{"action":"help"}}),
            "/tool_name",
        ),
    ];
    for (name, example, pointer) in cases {
        let raw = registry.get(name).unwrap().input_schema();
        let projected =
            inline_local_schema_refs_for_model(&schema_with_parameter_guidance(name, &raw));
        let mut invalid = example.clone();
        let field = invalid.pointer_mut(pointer).unwrap();
        *field = if pointer.is_empty() {
            json!([])
        } else {
            json!({"item":field})
        };
        for schema in [&raw, &projected] {
            for key in example.as_object().unwrap().keys() {
                assert!(schema["properties"].get(key).is_some(), "{name}.{key}");
            }
            validate_input_against_schema(&example, schema)
                .unwrap_or_else(|err| panic!("{name}: {err}"));
            assert!(
                validate_input_against_schema(&invalid, schema).is_err(),
                "{name}{pointer}"
            );
        }
    }
}
