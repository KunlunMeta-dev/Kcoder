//! `knowledgeHub/*` RPC wiring. Parses typed params, calls the target-side
//! `kcoder_knowledge_hub` service and echoes the connection scope; no domain logic lives here.
//!
//! Requests run as connection-owned tasks. Token refresh runs in a detached service task, so
//! aborting a request on disconnect cannot interrupt a refresh-token rotation.
//!
//! Q&A streams (`chat/start`, `chat/attach`) are owned by the client connection that opened
//! them: their events go only to that connection, and closing it aborts the relay task,
//! which closes the upstream stream without stopping the run on the server.
#![expect(
    clippy::result_large_err,
    reason = "SourceError is the shared wire error; boxing it only adds indirection on a rare path"
)]
use super::{error_response, notification, send, success_response};
use crate::app_server::task_spawn::JoinSetExt as _;
use kcoder_app_protocol::{self as protocol, knowledge_hub_method as method};
use kcoder_config::CredentialStoreMode;
use kcoder_knowledge_hub::{
    ChatOwner, ChatStream, ChatTurn, ConnectionChange, ConnectionEvent, DocFilter,
    KnowledgeHubService, LoginRequest, SearchRequest, SourceError,
};
use kcoder_types::knowledge_hub::KnowledgeHubErrorCode as Code;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use tokio::sync::mpsc;
use zeroize::Zeroize;

/// In-flight Knowledge Hub requests per client connection.
const MAX_IN_FLIGHT: usize = 16;

/// The process-wide service for this profile; the agent tool's host access shares it, so
/// in-process refresh single-flight covers RPC and agent reads alike.
pub(crate) fn service_for(profile: &Path, mode: CredentialStoreMode) -> Arc<KnowledgeHubService> {
    kcoder_knowledge_hub::shared_service(profile, mode)
}

pub(super) fn supports(method: &str) -> bool {
    protocol::is_knowledge_hub_method(method)
}

/// Route one request. Returns after scheduling; the response is sent by the owned task.
#[allow(clippy::too_many_arguments)]
pub(super) async fn dispatch(
    method_name: &str,
    id: Value,
    params: Value,
    workspace_engine: &kcoder_engine::QueryEngine,
    attachments: &super::attachments::AttachmentDirectories,
    outbound_tx: &mpsc::Sender<Value>,
    tasks: &mut tokio::task::JoinSet<()>,
    owner: &ChatOwner,
) -> anyhow::Result<()> {
    tracing::debug!(
        target: "kcoder::knowledge_hub",
        method = method_name,
        params = %protocol::redact_knowledge_hub_params(method_name, &params),
        "knowledge hub request"
    );
    if tasks.len() >= MAX_IN_FLIGHT {
        let error = SourceError::new(Code::RateLimited, "knowledge hub is busy; try again")
            .with_reason("clientBusy");
        return send(outbound_tx, error_value(id, &error)).await;
    }
    let Some(profile) = workspace_engine
        .settings_persistence_path()
        .and_then(|path| path.parent().map(Path::to_path_buf))
    else {
        return send(
            outbound_tx,
            error_response(id, -32000, "knowledge hub profile is unavailable"),
        )
        .await;
    };
    let mode = workspace_engine
        .settings
        .read()
        .map(|settings| settings.credential_store)
        .unwrap_or_default();
    let service = service_for(&profile, mode);
    // Staged uploads are opened now, while this connection's attachment ownership is known.
    let prepared = super::knowledge_hub_writes::prepare(
        method_name,
        &params,
        &workspace_engine.cwd,
        attachments,
    );
    let method_name = method_name.to_owned();
    let outbound = outbound_tx.clone();
    let owner = owner.clone();
    tasks.spawn_shared(async move {
        let mut events = service.subscribe();
        let (response, stream) = match open_stream(&service, &owner, &method_name, &params).await {
            Some(Ok((result, stream))) => (success_response(id, result), stream),
            Some(Err(error)) => (error_value(id, &error), None),
            None => {
                let result = match super::knowledge_hub_writes::handle(
                    &service,
                    &method_name,
                    &params,
                    prepared,
                    &outbound,
                )
                .await
                {
                    Some(result) => result,
                    None => handle(&service, &owner, &method_name, params).await,
                };
                match result {
                    Ok(result) => (success_response(id, result), None),
                    Err(error) => (error_value(id, &error), None),
                }
            }
        };
        if send(&outbound, response).await.is_err() {
            return;
        }
        while let Ok(event) = events.try_recv() {
            let params = serde_json::to_value(changed_notification(event)).unwrap_or(Value::Null);
            if send(&outbound, notification(method::CONNECTION_CHANGED, params))
                .await
                .is_err()
            {
                return;
            }
        }
        if let Some(stream) = stream {
            relay(stream, &outbound).await;
        }
    });
    Ok(())
}

/// Open a Q&A stream for `chat/start` and `chat/attach`; `None` for other methods.
async fn open_stream(
    service: &KnowledgeHubService,
    owner: &ChatOwner,
    method_name: &str,
    params: &Value,
) -> Option<Result<(Value, Option<ChatStream>), SourceError>> {
    match method_name {
        method::CHAT_START => Some(
            async {
                let params = parse::<protocol::KnowledgeHubChatStartParams>(method_name, params)?;
                checked(params.validate())?;
                let turn = ChatTurn {
                    retry_message_id: params.retry_message_id,
                    query: params.query,
                    kb_ids: params.kb_ids,
                    doc_ids: params.doc_ids,
                };
                let stream = service
                    .chat_start(owner, &params.connection_id, &params.session_id, turn)
                    .await?;
                let result = to_value(protocol::KnowledgeHubChatStreamResult {
                    connection_id: stream.connection_id.clone(),
                    workspace_id: stream.workspace_id.clone(),
                    connection_revision: stream.connection_revision,
                    session_id: stream.session_id.clone(),
                    active: true,
                    stream_id: Some(stream.stream_id.clone()),
                })?;
                Ok((result, Some(stream)))
            }
            .await,
        ),
        method::CHAT_ATTACH => Some(
            async {
                let params = parse::<protocol::KnowledgeHubChatAttachParams>(method_name, params)?;
                checked(params.validate())?;
                let scoped = service
                    .chat_attach(
                        owner,
                        &params.connection_id,
                        &params.session_id,
                        params.after_seq.unwrap_or(0),
                    )
                    .await?;
                let result = to_value(protocol::KnowledgeHubChatStreamResult {
                    connection_id: scoped.connection_id,
                    workspace_id: scoped.workspace_id.unwrap_or_default(),
                    connection_revision: scoped.connection_revision,
                    session_id: params.session_id,
                    active: scoped.value.is_some(),
                    stream_id: scoped.value.as_ref().map(|stream| stream.stream_id.clone()),
                })?;
                Ok((result, scoped.value))
            }
            .await,
        ),
        _ => None,
    }
}

/// Forward stream events to the owning connection until the stream ends, the owner
/// detaches it, or the connection closes. Returning drops the stream, which closes the
/// upstream connection without stopping the run.
async fn relay(mut stream: ChatStream, outbound: &mpsc::Sender<Value>) {
    while let Some(item) = stream.next().await {
        let params = serde_json::to_value(protocol::KnowledgeHubChatEventNotification {
            stream_id: stream.stream_id.clone(),
            connection_id: stream.connection_id.clone(),
            session_id: stream.session_id.clone(),
            seq: item.seq,
            event: item.event,
        })
        .unwrap_or(Value::Null);
        if send(outbound, notification(method::CHAT_EVENT, params))
            .await
            .is_err()
        {
            return;
        }
    }
}

fn changed_notification(
    event: ConnectionEvent,
) -> protocol::KnowledgeHubConnectionChangedNotification {
    protocol::KnowledgeHubConnectionChangedNotification {
        connection_id: event.connection_id,
        change: match event.change {
            ConnectionChange::Created => protocol::KnowledgeHubConnectionChange::Created,
            ConnectionChange::Updated => protocol::KnowledgeHubConnectionChange::Updated,
            ConnectionChange::Removed => protocol::KnowledgeHubConnectionChange::Removed,
        },
        connection: event.connection,
    }
}

/// JSON-RPC error carrying `{"knowledgeHubError": ...}` in `error.data`.
pub(super) fn error_value(id: Value, error: &SourceError) -> Value {
    let mut response = error_response(id, protocol::KNOWLEDGE_HUB_ERROR_CODE, &error.message);
    response["error"]["data"] = serde_json::to_value(protocol::KnowledgeHubErrorData {
        knowledge_hub_error: error.clone(),
    })
    .unwrap_or(Value::Null);
    response
}

fn invalid(message: impl Into<String>) -> SourceError {
    SourceError::new(Code::InvalidRequest, message).with_reason("invalidParams")
}

/// Decode params without consuming them. Sensitive methods never echo serde details,
/// because a type error can quote the offending value.
fn parse<T: DeserializeOwned>(method_name: &str, params: &Value) -> Result<T, SourceError> {
    let empty = json!({});
    let params = if params.is_null() { &empty } else { params };
    T::deserialize(params).map_err(|error| {
        if protocol::KNOWLEDGE_HUB_SENSITIVE_METHODS.contains(&method_name) {
            invalid("invalid sign-in parameters")
        } else {
            invalid(format!("invalid params: {error}"))
        }
    })
}

fn checked(result: Result<(), &'static str>) -> Result<(), SourceError> {
    result.map_err(invalid)
}

fn to_value<T: serde::Serialize>(value: T) -> Result<Value, SourceError> {
    serde_json::to_value(value)
        .map_err(|_| SourceError::new(Code::ServerError, "could not encode the result"))
}

fn mode_name(mode: protocol::KnowledgeHubSearchMode) -> &'static str {
    match mode {
        protocol::KnowledgeHubSearchMode::Hybrid => "hybrid",
        protocol::KnowledgeHubSearchMode::Vector => "vector",
        protocol::KnowledgeHubSearchMode::Keyword => "keyword",
    }
}

pub(super) async fn handle(
    service: &KnowledgeHubService,
    owner: &ChatOwner,
    method_name: &str,
    mut params: Value,
) -> Result<Value, SourceError> {
    match method_name {
        method::CONSOLE_READ | method::CONSOLE_WRITE => {
            let input = serde_json::from_value::<protocol::KnowledgeHubConsoleParams>(params)
                .map_err(|_| invalid("invalid knowledge console request"))?;
            to_value(
                service
                    .console(owner, input, method_name == method::CONSOLE_WRITE)
                    .await?,
            )
        }
        method::SESSION_LIST => {
            let params =
                parse::<protocol::KnowledgeHubChatSessionListParams>(method_name, &params)?;
            checked(params.validate())?;
            let scoped = service
                .chat_sessions(&params.connection_id, params.cursor, params.page_size)
                .await?;
            to_value(protocol::KnowledgeHubChatSessionListResult {
                connection_id: scoped.connection_id,
                workspace_id: scoped.workspace_id.unwrap_or_default(),
                connection_revision: scoped.connection_revision,
                items: scoped.value.items,
                next_cursor: scoped.value.next_cursor,
            })
        }
        method::SESSION_CREATE => {
            let params =
                parse::<protocol::KnowledgeHubChatSessionCreateParams>(method_name, &params)?;
            checked(params.validate())?;
            let scoped = service
                .chat_session_create(&params.connection_id, params.kb_ids, params.title)
                .await?;
            to_value(protocol::KnowledgeHubChatSessionResult {
                connection_id: scoped.connection_id,
                workspace_id: scoped.workspace_id.unwrap_or_default(),
                connection_revision: scoped.connection_revision,
                session: scoped.value,
            })
        }
        method::SESSION_DELETE => {
            let params =
                parse::<protocol::KnowledgeHubChatSessionDeleteParams>(method_name, &params)?;
            checked(params.validate())?;
            let scoped = service
                .chat_session_delete(&params.connection_id, &params.session_id)
                .await?;
            to_value(protocol::KnowledgeHubChatSessionDeleteResult {
                connection_id: scoped.connection_id,
                workspace_id: scoped.workspace_id.unwrap_or_default(),
                connection_revision: scoped.connection_revision,
                session_id: params.session_id,
            })
        }
        method::SESSION_MESSAGES => {
            let params = parse::<protocol::KnowledgeHubChatMessagesParams>(method_name, &params)?;
            checked(params.validate())?;
            let scoped = service
                .chat_messages(
                    &params.connection_id,
                    &params.session_id,
                    params.before,
                    params.page_size,
                )
                .await?;
            to_value(protocol::KnowledgeHubChatMessagesResult {
                connection_id: scoped.connection_id,
                workspace_id: scoped.workspace_id.unwrap_or_default(),
                connection_revision: scoped.connection_revision,
                session_id: params.session_id,
                items: scoped.value.items,
                next_cursor: scoped.value.next_cursor,
            })
        }
        method::CHAT_STOP => {
            let params = parse::<protocol::KnowledgeHubChatStopParams>(method_name, &params)?;
            checked(params.validate())?;
            let stopped = service.chat_stop(owner, &params.stream_id).await?;
            to_value(protocol::KnowledgeHubChatStopResult {
                stream_id: params.stream_id,
                stopped,
            })
        }
        method::CHAT_DETACH => {
            let params = parse::<protocol::KnowledgeHubChatDetachParams>(method_name, &params)?;
            checked(params.validate())?;
            let detached = service.chat_detach(owner, &params.stream_id);
            to_value(protocol::KnowledgeHubChatDetachResult {
                stream_id: params.stream_id,
                detached,
            })
        }
        method::CHAT_START | method::CHAT_ATTACH => Err(SourceError::new(
            Code::Unsupported,
            "streams open only through the connection dispatcher",
        )
        .with_reason("methodNotFound")),
        method::CONNECTION_LIST => {
            parse::<protocol::KnowledgeHubConnectionListParams>(method_name, &params)?;
            to_value(protocol::KnowledgeHubConnectionListResult {
                connections: service.list().await?,
            })
        }
        method::ACCOUNT_LOGIN => {
            let parsed = parse::<protocol::KnowledgeHubLoginParams>(method_name, &params);
            // Wipe the raw JSON copy of the password as soon as it has been decoded.
            if let Some(Value::String(password)) = params.get_mut("password") {
                password.zeroize();
            }
            let params = parsed?;
            if let Err(message) = params.validate() {
                return Err(invalid(message));
            }
            let protocol::KnowledgeHubLoginParams {
                base_url,
                username,
                password,
                connection_id,
                display_name,
            } = params;
            let request =
                LoginRequest::new(base_url, username, password, connection_id, display_name);
            let (connection, created) = service.login(request).await?;
            to_value(protocol::KnowledgeHubLoginResult {
                connection,
                created,
            })
        }
        method::ACCOUNT_LOGOUT => {
            let params = parse::<protocol::KnowledgeHubLogoutParams>(method_name, &params)?;
            let (connection, server_confirmed) = service
                .logout(&params.connection_id, params.expected_revision)
                .await?;
            to_value(protocol::KnowledgeHubLogoutResult {
                connection,
                server_confirmed,
            })
        }
        method::CONNECTION_REMOVE => {
            let params =
                parse::<protocol::KnowledgeHubConnectionRemoveParams>(method_name, &params)?;
            let server_confirmed = service
                .remove(&params.connection_id, params.expected_revision)
                .await?;
            to_value(protocol::KnowledgeHubConnectionRemoveResult {
                connection_id: params.connection_id,
                server_confirmed,
            })
        }
        method::CONNECTION_RENAME => {
            let params =
                parse::<protocol::KnowledgeHubConnectionRenameParams>(method_name, &params)?;
            checked(params.validate())?;
            let connection = service
                .rename(
                    &params.connection_id,
                    &params.display_name,
                    params.expected_revision,
                )
                .await?;
            to_value(protocol::KnowledgeHubConnectionResult { connection })
        }
        method::CONNECTION_REFRESH => {
            let params =
                parse::<protocol::KnowledgeHubConnectionRefreshParams>(method_name, &params)?;
            let (connection, changed) = service
                .refresh_server_info(&params.connection_id, params.expected_revision)
                .await?;
            to_value(protocol::KnowledgeHubConnectionRefreshResult {
                connection,
                changed,
            })
        }
        method::WORKSPACE_SELECT => {
            let params =
                parse::<protocol::KnowledgeHubWorkspaceSelectParams>(method_name, &params)?;
            let connection = service
                .select_workspace(
                    &params.connection_id,
                    &params.workspace_id,
                    params.expected_revision,
                )
                .await?;
            to_value(protocol::KnowledgeHubConnectionResult { connection })
        }
        method::CAPABILITIES_READ => {
            let params =
                parse::<protocol::KnowledgeHubCapabilitiesReadParams>(method_name, &params)?;
            let scoped = service
                .capabilities(&params.connection_id, params.kb_id.as_deref())
                .await?;
            to_value(protocol::KnowledgeHubCapabilitiesResult {
                connection_id: scoped.connection_id,
                workspace_id: scoped.workspace_id,
                connection_revision: scoped.connection_revision,
                capabilities: scoped.value,
            })
        }
        method::KB_LIST => {
            let params = parse::<protocol::KnowledgeHubKbListParams>(method_name, &params)?;
            checked(params.validate())?;
            let scoped = service
                .kb_list(
                    &params.connection_id,
                    params.query,
                    params.cursor,
                    params.page_size,
                )
                .await?;
            to_value(protocol::KnowledgeHubKbListResult {
                connection_id: scoped.connection_id,
                workspace_id: scoped.workspace_id.unwrap_or_default(),
                connection_revision: scoped.connection_revision,
                items: scoped.value.items,
                next_cursor: scoped.value.next_cursor,
            })
        }
        method::KB_READ => {
            let params = parse::<protocol::KnowledgeHubKbReadParams>(method_name, &params)?;
            let scoped = service
                .kb_read(&params.connection_id, &params.kb_id)
                .await?;
            to_value(protocol::KnowledgeHubKbReadResult {
                connection_id: scoped.connection_id,
                workspace_id: scoped.workspace_id.unwrap_or_default(),
                connection_revision: scoped.connection_revision,
                knowledge_base: scoped.value,
            })
        }
        method::DOC_LIST => {
            let params = parse::<protocol::KnowledgeHubDocListParams>(method_name, &params)?;
            checked(params.validate())?;
            let filter = DocFilter {
                query: params.query,
                status: params.status,
            };
            let scoped = service
                .doc_list(
                    &params.connection_id,
                    &params.kb_id,
                    filter,
                    params.cursor,
                    params.page_size,
                )
                .await?;
            to_value(protocol::KnowledgeHubDocListResult {
                connection_id: scoped.connection_id,
                workspace_id: scoped.workspace_id.unwrap_or_default(),
                connection_revision: scoped.connection_revision,
                items: scoped.value.items,
                next_cursor: scoped.value.next_cursor,
            })
        }
        method::DOC_READ => {
            let params = parse::<protocol::KnowledgeHubDocReadParams>(method_name, &params)?;
            let scoped = service
                .doc_read(&params.connection_id, &params.doc_id)
                .await?;
            to_value(protocol::KnowledgeHubDocReadResult {
                connection_id: scoped.connection_id,
                workspace_id: scoped.workspace_id.unwrap_or_default(),
                connection_revision: scoped.connection_revision,
                document: scoped.value,
            })
        }
        method::DOC_STATUS_BATCH => {
            let params = parse::<protocol::KnowledgeHubDocStatusBatchParams>(method_name, &params)?;
            checked(params.validate())?;
            let scoped = service
                .doc_status_batch(&params.connection_id, params.doc_ids)
                .await?;
            let (items, missing) = scoped.value;
            to_value(protocol::KnowledgeHubDocStatusBatchResult {
                connection_id: scoped.connection_id,
                workspace_id: scoped.workspace_id.unwrap_or_default(),
                connection_revision: scoped.connection_revision,
                items,
                missing,
            })
        }
        method::DOC_PREVIEW => {
            let params = parse::<protocol::KnowledgeHubDocPreviewParams>(method_name, &params)?;
            let scoped = service
                .doc_preview(&params.connection_id, &params.doc_id)
                .await?;
            to_value(protocol::KnowledgeHubDocPreviewResult {
                connection_id: scoped.connection_id,
                workspace_id: scoped.workspace_id.unwrap_or_default(),
                connection_revision: scoped.connection_revision,
                preview: scoped.value,
            })
        }
        method::CHUNK_LIST => {
            let params = parse::<protocol::KnowledgeHubChunkListParams>(method_name, &params)?;
            checked(params.validate())?;
            let scoped = service
                .chunk_list(
                    &params.connection_id,
                    &params.doc_id,
                    params.cursor,
                    params.page_size,
                )
                .await?;
            to_value(protocol::KnowledgeHubChunkListResult {
                connection_id: scoped.connection_id,
                workspace_id: scoped.workspace_id.unwrap_or_default(),
                connection_revision: scoped.connection_revision,
                items: scoped.value.items,
                next_cursor: scoped.value.next_cursor,
            })
        }
        method::CHUNK_READ => {
            let params = parse::<protocol::KnowledgeHubChunkReadParams>(method_name, &params)?;
            let scoped = service
                .chunk_read(&params.connection_id, &params.chunk_id)
                .await?;
            to_value(protocol::KnowledgeHubChunkReadResult {
                connection_id: scoped.connection_id,
                workspace_id: scoped.workspace_id.unwrap_or_default(),
                connection_revision: scoped.connection_revision,
                chunk: scoped.value,
            })
        }
        method::SEARCH_TEST => {
            let params = parse::<protocol::KnowledgeHubSearchTestParams>(method_name, &params)?;
            checked(params.validate())?;
            let request = SearchRequest {
                kb_ids: params.kb_ids,
                doc_ids: params.doc_ids,
                query: params.query,
                top_k: params.top_k,
                mode: params.mode.map(|mode| mode_name(mode).to_owned()),
                rerank: params.rerank,
                query_rewrite: params.query_rewrite,
                vector_threshold: params.vector_threshold,
                keyword_threshold: params.keyword_threshold,
                rerank_threshold: params.rerank_threshold,
            };
            let scoped = service.search(&params.connection_id, request).await?;
            to_value(protocol::KnowledgeHubSearchTestResult {
                connection_id: scoped.connection_id,
                workspace_id: scoped.workspace_id.unwrap_or_default(),
                connection_revision: scoped.connection_revision,
                hits: scoped.value.hits,
                rewritten_query: scoped.value.rewritten_query,
                query_rewrites: scoped.value.query_rewrites,
                took_ms: scoped.value.took_ms,
                diagnostics: scoped.value.diagnostics,
            })
        }
        method::CITATION_RESOLVE => {
            let params =
                parse::<protocol::KnowledgeHubCitationResolveParams>(method_name, &params)?;
            let scoped = service.citation_resolve(&params.handle).await?;
            to_value(protocol::KnowledgeHubCitationResolveResult {
                connection_id: scoped.connection_id,
                workspace_id: scoped.workspace_id.unwrap_or_default(),
                connection_revision: scoped.connection_revision,
                available: scoped.value.available,
                citation: scoped.value.citation,
                content: scoped.value.content,
                reason: scoped.value.reason,
            })
        }
        _ => Err(
            SourceError::new(Code::Unsupported, "unknown knowledge hub method")
                .with_reason("methodNotFound"),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn service(profile: &Path) -> KnowledgeHubService {
        KnowledgeHubService::new(kcoder_knowledge_hub::ServiceOptions::for_profile(
            profile,
            CredentialStoreMode::File,
        ))
    }

    #[test]
    fn every_protocol_method_is_routed_here() {
        for (name, _) in protocol::KNOWLEDGE_HUB_METHODS {
            assert!(supports(name), "{name}");
        }
        assert!(!supports(method::CONNECTION_CHANGED));
        assert!(!supports("knowledge/search"));
    }

    #[tokio::test]
    async fn login_failures_never_echo_the_password() {
        let profile = tempfile::tempdir().unwrap();
        let service = service(profile.path());
        let secret = "Leak-Me-If-You-Can-9";
        // Wrong type: serde would normally quote the value.
        let error = handle(
            &service,
            &ChatOwner::new(),
            method::ACCOUNT_LOGIN,
            json!({"baseUrl": "https://kb.example", "username": "alice", "password": 9_876_543_210_u64}),
        )
        .await
        .unwrap_err();
        assert!(
            !serde_json::to_string(&error)
                .unwrap()
                .contains("9876543210")
        );
        // Unknown field with a secret value.
        let error = handle(
            &service,
            &ChatOwner::new(),
            method::ACCOUNT_LOGIN,
            json!({"baseUrl": "https://kb.example", "username": "alice", "password": secret, "otp": secret}),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, Code::InvalidRequest);
        // Policy refusal before any connection is made.
        let error = handle(
            &service,
            &ChatOwner::new(),
            method::ACCOUNT_LOGIN,
            json!({"baseUrl": "http://8.8.8.8:1", "username": "alice", "password": secret}),
        )
        .await
        .unwrap_err();
        assert!(error.has_reason("httpsRequired"));
        let response = error_value(json!(7), &error);
        assert_eq!(
            response["error"]["code"],
            protocol::KNOWLEDGE_HUB_ERROR_CODE
        );
        assert_eq!(
            response["error"]["data"]["knowledgeHubError"]["code"],
            "unsupported"
        );
        assert!(!response.to_string().contains(secret));
        let logged = protocol::redact_knowledge_hub_params(
            method::ACCOUNT_LOGIN,
            &json!({"baseUrl": "https://kb.example", "username": "alice", "password": secret}),
        );
        assert!(!logged.to_string().contains(secret));
    }

    #[tokio::test]
    async fn browsing_unknown_connections_reports_not_found_with_scope_free_errors() {
        let profile = tempfile::tempdir().unwrap();
        let service = service(profile.path());
        let listed = handle(
            &service,
            &ChatOwner::new(),
            method::CONNECTION_LIST,
            Value::Null,
        )
        .await
        .unwrap();
        assert_eq!(listed, json!({"connections": []}));
        let error = handle(
            &service,
            &ChatOwner::new(),
            method::KB_LIST,
            json!({"connectionId": "khc-missing"}),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, Code::NotFound);
        let error = handle(
            &service,
            &ChatOwner::new(),
            method::SEARCH_TEST,
            json!({"connectionId": "khc-1", "kbIds": [], "query": "x"}),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, Code::InvalidRequest);
    }
    #[tokio::test]
    async fn chat_streams_are_owned_by_their_connection_and_validated_first() {
        let profile = tempfile::tempdir().unwrap();
        let service = service(profile.path());
        let owner = ChatOwner::new();
        // Another connection's (or an unknown) stream is invisible: no stop reaches a server.
        let error = handle(
            &service,
            &owner,
            method::CHAT_STOP,
            json!({"streamId": "khs-other"}),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, Code::NotFound);
        assert!(error.has_reason("streamNotFound"));
        let detached = handle(
            &service,
            &owner,
            method::CHAT_DETACH,
            json!({"streamId": "khs-other"}),
        )
        .await
        .unwrap();
        assert_eq!(
            detached,
            json!({"streamId": "khs-other", "detached": false})
        );
        // Streams open only through the dispatcher, which validates before any request.
        let error = open_stream(
            &service,
            &owner,
            method::CHAT_START,
            &json!({"connectionId": "khc-1", "sessionId": "s-1", "query": "   "}),
        )
        .await
        .expect("chat/start opens a stream")
        .unwrap_err();
        assert_eq!(error.code, Code::InvalidRequest);
        let error = open_stream(
            &service,
            &owner,
            method::CHAT_ATTACH,
            &json!({"connectionId": "khc-missing", "sessionId": "s-1", "afterSeq": 3}),
        )
        .await
        .expect("chat/attach opens a stream")
        .unwrap_err();
        assert_eq!(error.code, Code::NotFound);
        assert!(
            open_stream(&service, &owner, method::KB_LIST, &json!({}))
                .await
                .is_none()
        );
        let error = handle(
            &service,
            &owner,
            method::CHAT_START,
            json!({"connectionId": "khc-1", "sessionId": "s-1", "query": "q"}),
        )
        .await
        .unwrap_err();
        assert!(error.has_reason("methodNotFound"));
        assert_eq!(service.open_chat_streams(), 0);
    }
}
