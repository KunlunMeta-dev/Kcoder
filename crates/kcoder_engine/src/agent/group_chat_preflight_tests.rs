//! Offline probes for the group-chat plan's fork-runtime assumptions.

use super::*;
use crate::test_support::engine_builder::{
    TestEngineBuilder, fixture_settings, initialize_owned_native_profile,
};
use kcoder_api::{ApiErrorKind, ProviderStream};
use kcoder_tools::{Tool, ToolError};
use kcoder_types::{ContentDelta, MessagesRequest, StreamEvent};
use serde_json::{Value, json};
use std::sync::Mutex;

/// Test-only submission channel, deliberately absent from the shipped registry.
#[derive(Clone)]
struct SubmissionProbe {
    name: &'static str,
    slot: Arc<Mutex<Option<Value>>>,
}

#[async_trait::async_trait]
impl Tool for SubmissionProbe {
    fn name(&self) -> String {
        self.name.into()
    }

    fn description(&self) -> String {
        "Submit one test-only group-chat result to memory.".into()
    }

    fn input_schema(&self) -> Value {
        json!({"type":"object","properties":{"content":{"type":"string"}},"required":["content"],"additionalProperties":false})
    }

    async fn call(&self, input: Value, _: &ToolContext) -> Result<ToolOutput, ToolError> {
        if input.get("content").and_then(Value::as_str).is_none() {
            return Err(ToolError::InvalidInput("content must be a string".into()));
        }
        let mut slot = self.slot.lock().unwrap();
        if slot.is_some() {
            return Ok(ToolOutput::error("already submitted"));
        }
        *slot = Some(input);
        Ok(ToolOutput::text("submitted"))
    }
}

struct SubmissionProvider {
    name: &'static str,
    tool: &'static str,
    requests: Arc<Mutex<Vec<MessagesRequest>>>,
}

impl Provider for SubmissionProvider {
    fn name(&self) -> &'static str {
        self.name
    }

    fn stream_messages(&self, request: MessagesRequest) -> Result<ProviderStream, ApiErrorKind> {
        self.requests.lock().unwrap().push(request);
        let name = self.tool.to_string();
        let stream = async_stream::stream! {
            yield Ok(StreamEvent::ContentBlockStart {
                index: 0,
                content_block: ContentBlock::ToolUse {
                    id: "preflight-submission".into(), name, input: json!({}),
                },
            });
            yield Ok(StreamEvent::ContentBlockDelta {
                index: 0,
                delta: ContentDelta::InputJsonDelta {
                    partial_json: json!({"content":"preflight result"}).to_string(),
                },
            });
            yield Ok(StreamEvent::ContentBlockStop { index: 0 });
            yield Ok(StreamEvent::MessageStop);
        };
        Ok(Box::pin(stream))
    }
}

fn cache_safe(engine: &QueryEngine) -> CacheSafeParams {
    CacheSafeParams {
        context_history_anchor: None,
        fork_context_messages: Vec::new().into(),
        active_skills: Vec::new(),
        snapshot_provider: engine.provider_name(),
        snapshot_model: engine.model_name(),
        full_context_compatible: false,
    }
}

struct DeniedNativeAuthority;

#[async_trait::async_trait]
impl crate::integrations::core::NativeToolAuthorization for DeniedNativeAuthority {
    async fn authorize(
        &self,
        _: &crate::integrations::core::NativeToolAuthorizationRequest<'_>,
    ) -> Result<(), crate::integrations::core::NativeToolAuthorizationError> {
        Err(crate::integrations::core::NativeToolAuthorizationError::Denied)
    }
}

#[tokio::test]
async fn group_chat_preflight_native_host_requires_original_parent_admission() {
    let root = tempfile::tempdir().unwrap();
    let parent = TestEngineBuilder::new(root.path())
        .build_with_profile_directory()
        .with_native_tool_authorization(Arc::new(DeniedNativeAuthority));
    let requests = Arc::new(Mutex::new(Vec::new()));
    let result = run_forked_agent_from_messages(
        &parent,
        &cache_safe(&parent),
        ForkedAgentRequest {
            agent_id: Some("group-native-preflight".into()),
            messages: vec![Message::user_text("Submit this phase's result once.")],
            prompt_message_count: 1,
            initial_delivery: None,
            overrides: SubagentContextOverrides::default(),
            max_turns: 1,
            tools: ToolRegistry::new(),
            runtime: Some(ForkedAgentRuntime {
                provider: Arc::new(SubmissionProvider {
                    name: "preflight-native",
                    tool: "RequestFloor",
                    requests: requests.clone(),
                }),
                settings: fixture_settings(),
            }),
        },
    )
    .await;
    assert!(
        result
            .unwrap_err()
            .to_string()
            .contains("NATIVE_CHILD_ORIGINAL_PARENT_REQUIRED")
    );
    assert!(requests.lock().unwrap().is_empty());
    assert!(parent.state.messages().is_empty());
    assert!(parent.state.task("group-native-preflight").is_none());
}

#[tokio::test]
async fn group_chat_preflight_two_models_bid_and_speak_without_an_active_parent_turn() {
    let root = tempfile::tempdir().unwrap();
    let mut settings = fixture_settings();
    settings.permission_mode = PermissionMode::Bypass;
    settings.memory.structured_enabled = true;
    let memory = kcoder_memory::MemoryManager::global_only(kcoder_memory::MemoryStore::empty())
        .with_structured_store(
            kcoder_memory::StructuredMemoryStore::in_memory().unwrap(),
            "group-preflight",
        );
    let parent = TestEngineBuilder::new(root.path())
        .settings(settings)
        .memory_manager(memory)
        .build_with_profile_directory();
    initialize_owned_native_profile(&parent).unwrap();
    parent
        .state
        .with_session_artifact_project_dir(root.path().join("artifacts"), "host");
    let before = parent.state.messages();
    let requests = Arc::new(Mutex::new(Vec::new()));

    for (member, provider_name, model) in [
        ("a", "preflight-a", "model-a"),
        ("b", "preflight-b", "model-b"),
    ] {
        for tool in ["RequestFloor", "PostMessage"] {
            let slot = Arc::new(Mutex::new(None));
            let registry = ToolRegistry::new().register(SubmissionProbe {
                name: tool,
                slot: slot.clone(),
            });
            let mut member_settings = fixture_settings();
            member_settings.provider = Some(provider_name.into());
            member_settings.model = model.into();
            member_settings.memory.structured_enabled = true;
            let id = format!("group-preflight-{member}-{tool}");
            let result = run_forked_agent_from_messages(
                &parent,
                &cache_safe(&parent),
                ForkedAgentRequest {
                    agent_id: Some(id.clone()),
                    messages: vec![Message::user_text("Submit this phase's result once.")],
                    prompt_message_count: 1,
                    initial_delivery: None,
                    overrides: SubagentContextOverrides::default(),
                    max_turns: 1,
                    tools: registry,
                    runtime: Some(ForkedAgentRuntime {
                        provider: Arc::new(SubmissionProvider {
                            name: provider_name,
                            tool,
                            requests: requests.clone(),
                        }),
                        settings: member_settings,
                    }),
                },
            )
            .await;
            // Like /moa-plan, reaching the turn boundary does not undo submission.
            if let Err(error) = result {
                assert!(error.is::<ForkedAgentMaxTurnsReached>(), "{error:#}");
            }
            assert_eq!(
                *slot.lock().unwrap(),
                Some(json!({"content":"preflight result"}))
            );
            assert_eq!(parent.state.messages(), before);
            assert!(parent.state.task(&id).is_none());
            assert!(!parent.background_jobs.live_views.contains(&id));
            assert!(parent.state.subagent_transcript_path(&id).is_file());
        }
    }
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 4);
    for (index, request) in requests.iter().enumerate() {
        // Disabling automatic memory updates after construction does not undo
        // the constructor's structured-session registration in the shared store.
        let child_session = request.debug_session_id.as_deref().unwrap();
        assert_ne!(child_session, parent.session_id());
        assert!(
            parent
                .memory_manager
                .get_structured_session(child_session)
                .unwrap()
                .is_some()
        );
        assert_eq!(request.model, if index < 2 { "model-a" } else { "model-b" });
        assert_eq!(request.tools.len(), 1);
        assert_eq!(
            request.tools[0].name,
            if index % 2 == 0 {
                "RequestFloor"
            } else {
                "PostMessage"
            }
        );
    }
}

#[tokio::test]
async fn group_chat_preflight_unregistered_mutation_tools_are_unknown_even_with_bypass() {
    let root = tempfile::tempdir().unwrap();
    let mut settings = fixture_settings();
    settings.permission_mode = PermissionMode::Bypass;
    let engine = TestEngineBuilder::new(root.path())
        .settings(settings)
        .tool_registry(ToolRegistry::new().register(kcoder_tools::FileReadTool))
        .build_with_profile_directory();
    for tool in ["bash", "edit", "write", "Agent", "SendMessage"] {
        let (output, ..) = engine
            .execute_tool("preflight-denied", tool, json!({}), &AutoDenyPrompt)
            .await
            .unwrap();
        assert!(output.is_error);
        assert!(
            serde_json::to_string(&output.content)
                .unwrap()
                .contains("Unknown tool")
        );
    }
}

#[tokio::test]
async fn group_chat_preflight_dont_ask_needs_an_enabled_workspace_sandbox() {
    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let outside = root.path().join("outside.txt");
    std::fs::write(&outside, "OUTSIDE_WORKSPACE_SENTINEL").unwrap();
    std::fs::write(workspace.join("inside.txt"), "inside").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, workspace.join("outside-link.txt")).unwrap();
    for sandbox_enabled in [false, true] {
        let mut settings = fixture_settings();
        settings.permission_mode = PermissionMode::DontAsk;
        settings.allowed_tools = vec!["read".into()];
        settings.sandbox.enabled = sandbox_enabled;
        settings.sandbox.readonly = true;
        let engine = TestEngineBuilder::new(&workspace)
            .settings(settings)
            .tool_registry(ToolRegistry::new().register(kcoder_tools::FileReadTool))
            .build_with_profile_directory();
        let (inside, ..) = engine
            .execute_tool(
                "inside",
                "read",
                json!({"file_path":"inside.txt"}),
                &AutoDenyPrompt,
            )
            .await
            .unwrap();
        assert!(!inside.is_error, "{:?}", inside.content);
        let (outside, ..) = engine
            .execute_tool(
                "outside",
                "read",
                json!({"file_path":outside}),
                &AutoDenyPrompt,
            )
            .await
            .unwrap();
        assert_eq!(outside.is_error, sandbox_enabled);
        if sandbox_enabled {
            assert!(
                !serde_json::to_string(&outside.content)
                    .unwrap()
                    .contains("OUTSIDE_WORKSPACE_SENTINEL")
            );
        }
        #[cfg(unix)]
        {
            let (linked, ..) = engine
                .execute_tool(
                    "linked",
                    "read",
                    json!({"file_path":"outside-link.txt"}),
                    &AutoDenyPrompt,
                )
                .await
                .unwrap();
            assert_eq!(linked.is_error, sandbox_enabled);
            if sandbox_enabled {
                assert!(
                    !serde_json::to_string(&linked.content)
                        .unwrap()
                        .contains("OUTSIDE_WORKSPACE_SENTINEL")
                );
            }
        }
    }
}

#[test]
fn group_chat_preflight_parent_bypass_ignores_the_conditional_permission_override() {
    let root = tempfile::tempdir().unwrap();
    let mut settings = fixture_settings();
    settings.permission_mode = PermissionMode::Bypass;
    let parent = TestEngineBuilder::new(root.path())
        .settings(settings)
        .build();
    let child = SubagentContext::from_parent_with_agent_id(
        &parent,
        AppState::new(root.path()),
        SubagentContextOverrides {
            permission_mode_if_parent_asks: Some(PermissionMode::DontAsk),
            ..SubagentContextOverrides::default()
        },
        "preflight-child".into(),
    );
    assert_eq!(child.permissions.mode, PermissionMode::Bypass);
}
