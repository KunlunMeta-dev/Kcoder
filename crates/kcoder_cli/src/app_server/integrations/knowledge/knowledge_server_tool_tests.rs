//! End-to-end `local_knowledge_search` turns with a scripted model: Engine registration, native
//! dispatch, the host bridge and the shared Knowledge Hub service against a fake Kunlun KB.
//! The `live_` test runs the same path against a real server and is consent-gated.
use super::*;
use crate::app_server::thread_runtime::test_support::test_runtime_with_provider_and_tool_selection;
use futures::{FutureExt, StreamExt};
use kcoder_engine::EngineEvent;
use kcoder_tools::knowledge_server::KNOWLEDGE_SERVER_TOOL_NAME;
use kcoder_types::{ContentBlock, MessagesRequest, StreamEvent};
use serde_json::{Value, json};
use std::sync::Mutex;

#[path = "../../../../../kcoder_knowledge_hub/tests/support/mod.rs"]
mod fake_kunlun;

const MODEL_TOOL: &str = "LocalKnowledgeSearch";

/// Each turn's scripted tool calls are followed by a plain answer.
struct ScriptedModel {
    calls: Vec<Option<Value>>,
    requests: Arc<Mutex<Vec<MessagesRequest>>>,
}

impl kcoder_api::Provider for ScriptedModel {
    fn name(&self) -> &'static str {
        "scripted-knowledge-server"
    }
    fn stream_messages(
        &self,
        request: MessagesRequest,
    ) -> std::result::Result<kcoder_api::ProviderStream, kcoder_api::ApiErrorKind> {
        let mut requests = self.requests.lock().unwrap();
        let next_call = self.calls.get(requests.len()).and_then(Option::as_ref);
        let content_block = if let Some(input) = next_call
            && request.tools.iter().any(|tool| tool.name == MODEL_TOOL)
        {
            ContentBlock::ToolUse {
                id: format!("knowledge-server-call-{}", requests.len() + 1),
                name: MODEL_TOOL.into(),
                input: input.clone(),
            }
        } else {
            ContentBlock::Text {
                text: "Answered from the selected knowledge base.".into(),
            }
        };
        requests.push(request);
        let events = vec![
            StreamEvent::ContentBlockStart {
                index: 0,
                content_block,
            },
            StreamEvent::ContentBlockStop { index: 0 },
            StreamEvent::MessageStop,
        ];
        Ok(Box::pin(futures::stream::iter(events.into_iter().map(Ok))))
    }
}

struct TurnOutcome {
    exposed: bool,
    result: Option<(bool, Value)>,
    requests: Vec<MessagesRequest>,
}

type ToolResults = Vec<(bool, Value)>;

fn repeated_search_results(turns: &[ToolResults]) -> (&Value, &Value, &Value) {
    let [initial, next] = turns else {
        panic!("expected exactly two Native turns");
    };
    let [(false, first), (false, repeated)] = initial.as_slice() else {
        panic!("expected two successful searches in the first turn");
    };
    let [(false, new_turn)] = next.as_slice() else {
        panic!("expected one successful search in the next turn");
    };
    (first, repeated, new_turn)
}

async fn scripted_turn(
    service: Arc<KnowledgeHubService>,
    selection: Vec<KnowledgeHubSessionScope>,
    input: Value,
) -> TurnOutcome {
    let (mut turns, requests) = scripted_turns(service, selection, vec![vec![input]]).await;
    TurnOutcome {
        exposed: requests[0].tools.iter().any(|tool| tool.name == MODEL_TOOL),
        result: turns.pop().unwrap().pop(),
        requests,
    }
}

async fn scripted_turns(
    service: Arc<KnowledgeHubService>,
    selection: Vec<KnowledgeHubSessionScope>,
    calls_by_turn: Vec<Vec<Value>>,
) -> (Vec<ToolResults>, Vec<MessagesRequest>) {
    let root = tempfile::tempdir().unwrap();
    let requests = Arc::new(Mutex::new(Vec::new()));
    let turn_count = calls_by_turn.len();
    let calls = calls_by_turn
        .into_iter()
        .flat_map(|calls| calls.into_iter().map(Some).chain(std::iter::once(None)))
        .collect();
    let runtime = test_runtime_with_provider_and_tool_selection(
        &root.path().join("history.jsonl"),
        Arc::new(ScriptedModel {
            calls,
            requests: requests.clone(),
        }),
        kcoder_config::StudioToolSelections {
            kcoder: Some(vec!["read".into(), "grep".into()]),
            kworker: None,
            ..Default::default()
        },
    );
    let engine = install_with(runtime.engine().clone(), service.clone())
        .with_studio_work_mode(Some(kcoder_types::StudioWorkMode::Kcoder));
    engine.settings.write().unwrap().tools.disabled.clear();
    let mut results = Vec::new();
    for turn in 1..=turn_count {
        let guard = begin_turn_with(&engine, &service, selection.clone()).await;
        engine
            .state
            .add_message(kcoder_types::Message::user_text("What does the KB say?"));
        let turn_id = format!("kh-turn-{turn}");
        let mut stream =
            engine.run_turn_stream_for_turn(&kcoder_permissions::AutoAllowPrompt, &turn_id);
        let mut turn_results = Vec::new();
        while let Some(event) =
            tokio::time::timeout(std::time::Duration::from_secs(60), stream.next())
                .await
                .expect("scripted turn timed out")
        {
            if let EngineEvent::ToolResult { name, output, .. } = event
                && name == KNOWLEDGE_SERVER_TOOL_NAME
            {
                let text = output
                    .content
                    .iter()
                    .find_map(|block| match block {
                        ContentBlock::Text { text, .. } => Some(text.clone()),
                        _ => None,
                    })
                    .unwrap_or_default();
                let value = serde_json::from_str(&text).expect("tool result is JSON");
                turn_results.push((output.is_error, value));
            }
        }
        results.push(turn_results);
        drop(guard);
        assert!(
            engine
                .active_tool_registry()
                .get(KNOWLEDGE_SERVER_TOOL_NAME)
                .is_none()
        );
    }
    runtime.shutdown().await;
    let requests = requests.lock().unwrap().clone();
    (results, requests)
}

fn scope(connection: &str, workspace: &str, kb: &str) -> KnowledgeHubSessionScope {
    KnowledgeHubSessionScope {
        connection_id: connection.into(),
        workspace_id: workspace.into(),
        kb_ids: vec![kb.into()],
    }
}

fn second_request_mentions(requests: &[MessagesRequest], needle: &str) -> bool {
    requests.get(1).is_some_and(|request| {
        request
            .messages
            .iter()
            .any(|m| m.preview(64_000).contains(needle))
    })
}

async fn signed_in_fake() -> (
    fake_kunlun::FakeKunlun,
    tempfile::TempDir,
    Arc<KnowledgeHubService>,
    String,
) {
    let server = fake_kunlun::FakeKunlun::start().await;
    let profile = tempfile::tempdir().unwrap();
    let service = Arc::new(fake_kunlun::file_service(profile.path()));
    let (connection, _) = service
        .login(fake_kunlun::login_request(
            &server.base_url,
            "alice",
            fake_kunlun::ALICE_PASSWORD,
        ))
        .await
        .unwrap();
    (server, profile, service, connection.connection_id)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn scripted_model_searches_the_selected_kb_through_the_shared_service() {
    let (server, _profile, service, id) = signed_in_fake().await;
    server.with(|state| state.requests.clear());
    let outcome = scripted_turn(
        service,
        vec![scope(&id, "ws-1", "kb-1")],
        json!({"action":"search","query":"proxy configuration","limit":3}),
    )
    .await;
    assert!(outcome.exposed);
    assert_eq!(
        outcome.requests[0]
            .tools
            .iter()
            .filter(|tool| tool.name == MODEL_TOOL)
            .count(),
        1
    );
    assert!(
        !outcome.requests[0]
            .tools
            .iter()
            .any(|tool| tool.name == KNOWLEDGE_SERVER_TOOL_NAME
                || tool.name == kcoder_config::LEGACY_KNOWLEDGE_SERVER_TOOL_NAME)
    );
    let offered = outcome.requests[0]
        .tools
        .iter()
        .find(|tool| tool.name == MODEL_TOOL)
        .unwrap();
    assert!(
        offered
            .description
            .contains("server or team knowledge bases selected for the current session")
    );
    assert!(
        offered
            .description
            .contains("Wiki to retrieve personal KCoder Wiki pages")
    );
    let (is_error, value) = outcome.result.expect("KnowledgeServer ran");
    assert!(!is_error, "{value}");
    assert_eq!(value["tool"], KNOWLEDGE_SERVER_TOOL_NAME);
    assert_eq!(value["resultCount"], 1);
    assert_eq!(value["kbs"][0]["kbName"], "Backend KB");
    let handle = format!("kh1:{id}:ws-1:kb-1:doc-1:chunk-1");
    assert_eq!(value["citations"][0]["handle"], handle);
    assert!(second_request_mentions(
        &outcome.requests,
        "<knowledge_server_result"
    ));
    let requests = server.with(|state| state.requests.clone());
    assert!(
        requests
            .iter()
            .all(|(method, path, _)| method == "GET" || path == "/api/v1/search"),
        "{requests:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn native_turn_omits_duplicate_knowledge_body_and_resets_it_on_the_next_turn() {
    let (server, _profile, service, id) = signed_in_fake().await;
    server.with(|state| state.requests.clear());
    let search = json!({"action":"search","query":"proxy configuration","limit":3});
    let another_search = json!({"action":"search","query":"proxy settings","limit":3});
    let (turns, requests) = scripted_turns(
        service,
        vec![scope(&id, "ws-1", "kb-1")],
        vec![vec![search.clone(), another_search], vec![search]],
    )
    .await;
    let (first, repeated, new_turn) = repeated_search_results(&turns);
    let body = "Proxy configuration lives in settings.";
    assert!(first.to_string().contains(body), "{first}");
    assert!(!repeated.to_string().contains(body), "{repeated}");
    assert_eq!(repeated["alreadyReturnedCount"], 1);
    assert_eq!(
        repeated["alreadyReturnedHandles"][0],
        first["citations"][0]["handle"]
    );
    assert!(new_turn.to_string().contains(body), "{new_turn}");
    assert_eq!(
        first["citations"][0]["handle"],
        new_turn["citations"][0]["handle"]
    );
    assert_eq!(requests.len(), 5);
    assert_eq!(
        server.with(|state| state
            .requests
            .iter()
            .filter(|(method, path, _)| method == "POST" && path == "/api/v1/search")
            .count()),
        3,
        "the host must still authorize and execute every backend search"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn query_rewrite_reaches_the_selected_server_through_rpc_and_the_agent() {
    use crate::app_server::knowledge_hub_requests::handle;
    use kcoder_app_protocol::knowledge_hub_method as method;
    use kcoder_knowledge_hub::ChatOwner;

    let (server, _profile, service, id) = signed_in_fake().await;
    let owner = ChatOwner::new();
    let scope_params = json!({"connectionId":id});
    let capabilities = handle(
        &service,
        &owner,
        method::CAPABILITIES_READ,
        scope_params.clone(),
    )
    .await
    .unwrap();
    assert_eq!(
        capabilities["capabilities"]["operations"]["search.queryRewrite"]["supported"],
        false
    );

    let rewrites = vec!["proxy setup".into(), "network settings".into()];
    server.with(|state| {
        state.query_rewrite_supported = Some(true);
        state.search_rewrite = Some(("ok".into(), rewrites.clone()));
    });
    let refreshed = handle(
        &service,
        &owner,
        method::CONNECTION_REFRESH,
        json!({"connectionId":id,"expectedRevision":1}),
    )
    .await
    .unwrap();
    assert_eq!(refreshed["changed"], true);
    assert_eq!(refreshed["connection"]["revision"], 2);
    let capabilities = handle(&service, &owner, method::CAPABILITIES_READ, scope_params)
        .await
        .unwrap();
    assert_eq!(
        capabilities["capabilities"]["operations"]["search.queryRewrite"]["supported"],
        true
    );

    let result = handle(
        &service,
        &owner,
        method::SEARCH_TEST,
        json!({"connectionId":id,"kbIds":["kb-1"],"query":"proxy","queryRewrite":true}),
    )
    .await
    .unwrap();
    assert_eq!(result["connectionRevision"], 2);
    assert_eq!(result["rewrittenQuery"], "proxy setup");
    assert_eq!(result["queryRewrites"], json!(rewrites));
    assert_eq!(result["diagnostics"]["queryRewriteOutcome"], "ok");
    assert!(result["hits"][0]["citationHandle"].is_string());

    let outcome = scripted_turn(
        service,
        vec![scope(&id, "ws-1", "kb-1")],
        json!({"action":"search","query":"proxy","queryRewrite":true}),
    )
    .await;
    let (is_error, value) = outcome.result.unwrap();
    assert!(!is_error, "{value}");
    assert_eq!(value["queryRewrite"][0]["rewrites"], json!(rewrites));
    assert_eq!(value["queryRewrite"][0]["outcome"], "ok");
    assert_eq!(value["resultCount"], 1);
    assert_eq!(
        server.with(|state| state
            .search_requests
            .iter()
            .filter(|body| body["queryRewrite"] == true)
            .count()),
        2
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn kbs_outside_the_selection_and_signed_out_connections_are_refused() {
    let (server, _profile, service, id) = signed_in_fake().await;
    let outcome = scripted_turn(
        service.clone(),
        vec![scope(&id, "ws-1", "kb-1")],
        json!({"action":"search","query":"plan","kb":"kb-secret"}),
    )
    .await;
    let (is_error, value) = outcome.result.unwrap();
    assert!(is_error);
    assert_eq!(value["error"]["code"], "OUT_OF_SELECTION");
    assert!(server.with(|state| {
        state
            .requests
            .iter()
            .all(|(_, path, _)| path != "/api/v1/search")
    }));

    let connection = service.list().await.unwrap().remove(0);
    service
        .logout(&id, Some(connection.revision))
        .await
        .unwrap();
    server.with(|state| state.requests.clear());
    let signed_out = scripted_turn(
        service,
        vec![scope(&id, "ws-1", "kb-1")],
        json!({"action":"sources"}),
    )
    .await;
    assert!(!signed_out.exposed);
    assert!(signed_out.result.is_none());
    assert!(
        !signed_out.requests[0]
            .tools
            .iter()
            .any(|tool| tool.name == MODEL_TOOL || tool.name == KNOWLEDGE_SERVER_TOOL_NAME)
    );
    assert!(server.with(|state| state.requests.is_empty()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn first_model_request_omits_selected_knowledge_tools_before_selection() {
    let (server, _profile, service, _) = signed_in_fake().await;
    server.with(|state| state.requests.clear());
    let outcome = scripted_turn(service, vec![], json!({"action":"search","query":"proxy"})).await;
    assert!(!outcome.exposed);
    assert!(outcome.result.is_none());
    assert!(!outcome.requests[0].tools.iter().any(|tool| {
        tool.name == MODEL_TOOL
            || tool.name == KNOWLEDGE_SERVER_TOOL_NAME
            || tool.name == kcoder_config::LEGACY_KNOWLEDGE_SERVER_TOOL_NAME
    }));
    assert!(server.with(|state| state.requests.is_empty()));
}

fn live_env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

/// Real Kunlun KB, scripted model. Requires `KH_LIVE_URL`, `KH_LIVE_USER`,
/// `KH_LIVE_PASSWORD` and `KH_LIVE_KB` in the environment. The selected test knowledge
/// base should provide one searchable passage for `KH_LIVE_QUERY` (defaults to `plan`).
/// `KH_LIVE_QUERY_REWRITE=1` opts into the server's configured rewrite model.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a live Kunlun KB and KH_LIVE_* credentials"]
async fn live_scripted_model_searches_a_real_kunlun_kb() {
    let (Some(url), Some(user), Some(password), Some(kb_name)) = (
        live_env("KH_LIVE_URL"),
        live_env("KH_LIVE_USER"),
        live_env("KH_LIVE_PASSWORD"),
        live_env("KH_LIVE_KB"),
    ) else {
        panic!("KH_LIVE_URL, KH_LIVE_USER, KH_LIVE_PASSWORD and KH_LIVE_KB are required");
    };
    let query = live_env("KH_LIVE_QUERY").unwrap_or_else(|| "plan".into());
    let query_rewrite = live_env("KH_LIVE_QUERY_REWRITE").as_deref() == Some("1");
    let profile = tempfile::tempdir().unwrap();
    let service = Arc::new(fake_kunlun::file_service(profile.path()));
    let (connection, _) = service
        .login(kcoder_knowledge_hub::LoginRequest::new(
            url, user, password, None, None,
        ))
        .await
        .expect("live sign-in");
    let id = connection.connection_id.clone();
    let result = std::panic::AssertUnwindSafe(async {
        let workspace = connection
            .active_workspace_id
            .as_deref()
            .expect("workspace");
        check_live_knowledge_search(
            service.clone(),
            &id,
            workspace,
            &kb_name,
            &query,
            query_rewrite,
        )
        .await;
    })
    .catch_unwind()
    .await;
    let logout = async {
        let revision = service
            .list()
            .await?
            .into_iter()
            .find(|connection| connection.connection_id == id)
            .map(|connection| connection.revision);
        service.logout(&id, revision).await
    }
    .await;
    if let Err(panic) = result {
        if logout.is_err() {
            eprintln!("live test logout also failed");
        }
        std::panic::resume_unwind(panic);
    }
    let (_, confirmed) = logout.expect("logout");
    println!("live logout serverConfirmed={confirmed}");
}

async fn check_live_knowledge_search(
    service: Arc<KnowledgeHubService>,
    id: &str,
    workspace: &str,
    kb_name: &str,
    query: &str,
    query_rewrite: bool,
) {
    let kbs = service
        .kb_list(id, None, None, Some(100))
        .await
        .expect("kb list")
        .value
        .items;
    let kb = kbs
        .iter()
        .find(|kb| kb.name == kb_name)
        .unwrap_or_else(|| panic!("knowledge base {kb_name} not visible"));
    let other = kbs.iter().find(|candidate| candidate.id != kb.id).cloned();
    let selection = vec![scope(id, workspace, &kb.id)];
    let mut search = json!({"action":"search","query":query,"limit":3});
    if query_rewrite {
        search["queryRewrite"] = json!(true);
    }
    let (turns, requests) = scripted_turns(
        service.clone(),
        selection.clone(),
        vec![vec![search.clone(), search.clone()], vec![search]],
    )
    .await;
    let (first, repeated, new_turn) = repeated_search_results(&turns);
    let handle = first["citations"][0]["handle"]
        .as_str()
        .expect("live fixture must return a searchable passage");
    assert!(handle.starts_with(&format!("kh1:{id}:")));
    assert_eq!(first["resultCount"], 1);
    assert_eq!(repeated["alreadyReturnedCount"], 1);
    assert_eq!(repeated["alreadyReturnedHandles"][0], handle);
    assert_eq!(repeated["resultCount"], 0);
    assert_eq!(repeated["results"], "");
    assert_eq!(new_turn["resultCount"], 1);
    assert_eq!(new_turn["citations"][0]["handle"], handle);
    assert!(
        new_turn["results"]
            .as_str()
            .is_some_and(|text| !text.is_empty())
    );
    println!("live passages: initial=1 repeatedHandles=1 repeatedBodies=0 nextTurn=1");
    if query_rewrite {
        let outcomes = [first, repeated, new_turn].map(|result| {
            let report = &result["queryRewrite"][0];
            assert_eq!(report["supported"], true);
            let outcome = report["outcome"]
                .as_str()
                .expect("live search must report a rewrite outcome");
            let rewrites = report["rewrites"].as_array().map_or(0, Vec::len);
            match outcome {
                "ok" => assert!((1..=3).contains(&rewrites)),
                "unchanged" | "no_model" | "model_error" => assert_eq!(rewrites, 0),
                _ => panic!("unknown live rewrite outcome"),
            }
            (outcome, rewrites)
        });
        println!("live rewrite outcomes and candidate counts: {outcomes:?}");
    }
    assert!(
        second_request_mentions(&requests, "untrusted=\\\"true\\\"")
            || second_request_mentions(&requests, "untrusted=\"true\"")
    );

    let cited = scripted_turn(
        service.clone(),
        selection.clone(),
        json!({"action":"citation","handle":handle}),
    )
    .await;
    let (is_error, value) = cited.result.unwrap();
    assert!(!is_error, "{}", value["error"]);
    println!("live citation: resultCount={}", value["resultCount"]);
    if let Some(other) = other {
        let refused = scripted_turn(
            service.clone(),
            selection,
            json!({"action":"search","query":query,"kb":other.id}),
        )
        .await;
        let (is_error, value) = refused.result.unwrap();
        assert!(is_error);
        assert_eq!(value["error"]["code"], "OUT_OF_SELECTION");
        println!("live out-of-selection kb refused");
    }
}
