//! Kunlun KB adapter (HTTP API v1). The server contract is Kunlun KB `docs/api.md`; its §13
//! maps the KCoder knowledge-server contract onto these endpoints.
//!
//! Kunlun KB answers every non-2xx with `{"error":{"code","message","requestId","details"}}`,
//! selects the workspace with `X-Workspace-ID`, rejects unknown request fields, and treats a
//! reused refresh token as theft (the whole session is revoked).
use crate::adapter::{
    ChatEventSource, ChatTurn, ChunkPatch, ChunkUpdateOutcome, DocAction, DocFilter, DocPatch,
    KbDraft, KbPatch, KnowledgeSourceAdapter, LoginOutcome, Me, Page, RequestScope, SearchOutcome,
    SearchRequest, ServerInfo, TokenPair, UploadReceipt, UploadRequest,
};
use crate::error::{SourceError, SourceResult, display_text, incompatible, source_error};
use crate::transport::{HttpRequest, HttpResponse, HttpTransport, ServerAddress};
use crate::upload::parse_file_types;
use async_trait::async_trait;
use kcoder_types::knowledge_hub::{
    KnowledgeHubAdapterKind, KnowledgeHubChatMessage, KnowledgeHubChatSession, KnowledgeHubChunk,
    KnowledgeHubChunkingSettings, KnowledgeHubClassificationLevel, KnowledgeHubDocument,
    KnowledgeHubDocumentError, KnowledgeHubDocumentPreview, KnowledgeHubDocumentStatusKind,
    KnowledgeHubErrorCode as Code, KnowledgeHubKbAccess, KnowledgeHubKbChunking, KnowledgeHubKbMmr,
    KnowledgeHubKbParentChild, KnowledgeHubKbQa, KnowledgeHubKbRerank, KnowledgeHubKbRetrieval,
    KnowledgeHubKbSettings, KnowledgeHubKbStats, KnowledgeHubKnowledgeBase, KnowledgeHubPrincipal,
    KnowledgeHubQueryRewriteOutcome, KnowledgeHubRetrievalSettings, KnowledgeHubSearchDiagnostics,
    KnowledgeHubSearchHit, KnowledgeHubSearchScores, KnowledgeHubServerIdentity,
    KnowledgeHubServerLimits, KnowledgeHubSnippet, KnowledgeHubSourceLocator, KnowledgeHubTextSpan,
    KnowledgeHubWorkspace,
};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use zeroize::Zeroizing;

#[path = "kunlun_chat.rs"]
mod chat;
#[path = "kunlun_console.rs"]
mod console;
#[path = "kunlun_write.rs"]
mod write;

pub const KUNLUN_KB_PRODUCT: &str = "kunlun-kb";
pub const KUNLUN_KB_API_VERSION: &str = "1";

/// How a 401 on this call is interpreted.
#[derive(Clone, Copy, PartialEq, Eq)]
enum CallKind {
    Public,
    Login,
    Refresh,
    Authenticated,
}

pub struct KunlunKbAdapter {
    http: HttpTransport,
}

impl KunlunKbAdapter {
    pub fn new(address: ServerAddress) -> SourceResult<Self> {
        Ok(Self {
            http: HttpTransport::new(address)?,
        })
    }

    pub fn address(&self) -> &ServerAddress {
        self.http.address()
    }

    async fn call<T: DeserializeOwned>(
        &self,
        request: HttpRequest<'_>,
        endpoint: &'static str,
        kind: CallKind,
    ) -> SourceResult<T> {
        let response = self.http.send(request).await?;
        // Auth responses carry tokens; wipe the raw bytes once parsed.
        let body = Zeroizing::new(response_body(&response, endpoint, kind)?);
        serde_json::from_slice(&body)
            .map_err(|_| incompatible(endpoint, "the server returned an unexpected response"))
    }

    fn scoped<'a>(request: HttpRequest<'a>, scope: RequestScope<'a>) -> HttpRequest<'a> {
        HttpRequest {
            bearer: Some(scope.access_token),
            workspace_id: scope.workspace_id,
            ..request
        }
    }
}

fn response_body(
    response: &HttpResponse,
    endpoint: &'static str,
    kind: CallKind,
) -> SourceResult<Vec<u8>> {
    if (200..300).contains(&response.status) {
        return Ok(response.body.clone());
    }
    Err(map_error(response, endpoint, kind))
}

#[derive(Deserialize)]
struct WireErrorEnvelope {
    error: WireError,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireError {
    code: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    request_id: Option<String>,
    #[serde(default)]
    details: Option<Value>,
}

// Newer servers return a reason instead of a flag. Never expose raw diagnostics.
fn skipped_branch(value: Option<&Value>) -> Option<bool> {
    match value? {
        Value::Bool(flag) => Some(*flag),
        Value::String(message) => Some(!message.trim().is_empty()),
        _ => None,
    }
}

fn safe_outcome(value: Option<String>) -> Option<String> {
    value.filter(|code| {
        !code.is_empty()
            && code.len() <= 64
            && code.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    })
}

fn map_error(response: &HttpResponse, endpoint: &'static str, kind: CallKind) -> SourceError {
    let envelope = serde_json::from_slice::<WireErrorEnvelope>(&response.body)
        .ok()
        .map(|envelope| envelope.error);
    let upstream = envelope
        .as_ref()
        .map(|error| error.code.as_str())
        .unwrap_or("");
    let server_message = envelope
        .as_ref()
        .map(|error| display_text(&error.message))
        .filter(|message| !message.is_empty());
    let message = |fallback: &str| {
        server_message
            .clone()
            .unwrap_or_else(|| fallback.to_owned())
    };
    let mut error = match (response.status, upstream) {
        (401, "invalid_credentials") if kind == CallKind::Login => source_error(
            Code::InvalidCredentials,
            "the username or password is incorrect",
        ),
        (401, "account_disabled") if kind == CallKind::Login => {
            source_error(Code::InvalidCredentials, "this account is disabled")
                .with_reason("accountDisabled")
        }
        (401, _) if kind == CallKind::Login => source_error(
            Code::InvalidCredentials,
            "the username or password is incorrect",
        ),
        (401, code) => {
            let reason = match code {
                "token_expired" => "tokenExpired",
                "token_revoked" => "tokenRevoked",
                _ => "tokenInvalid",
            };
            source_error(
                Code::SessionExpired,
                "the knowledge server session has expired; sign in again",
            )
            .with_reason(reason)
        }
        (403, code) => {
            let error = source_error(
                Code::Forbidden,
                message("your account is not allowed to do this"),
            );
            match code {
                "clearance_required" => error.with_reason("clearanceRequired"),
                "password_change_required" => error.with_reason("passwordChangeRequired"),
                _ => error,
            }
        }
        (404, _) if envelope.is_none() && kind == CallKind::Public => {
            source_error(Code::Unsupported, "this address is not a Kunlun KB server")
                .with_reason("unsupportedServer")
        }
        (404, _) => source_error(Code::NotFound, message("the item was not found")),
        (409, "session_busy") => source_error(
            Code::Conflict,
            "an answer is already being generated in this session",
        )
        .with_reason("sessionBusy"),
        (409, _) => source_error(
            Code::Conflict,
            message("the request conflicts with the current state"),
        ),
        (413, _) => {
            let mut error =
                source_error(Code::PayloadTooLarge, message("the request is too large"));
            error.limit = envelope
                .as_ref()
                .and_then(|error| error.details.as_ref())
                .and_then(|details| details.get("limit"))
                .and_then(Value::as_u64);
            error
        }
        (415, _) => {
            let mut error = source_error(Code::Unsupported, message("unsupported media type"))
                .with_reason("unsupportedMediaType");
            error.supported_file_types = envelope
                .as_ref()
                .and_then(|error| error.details.as_ref())
                .and_then(|details| details.get("supported"))
                .and_then(parse_file_types);
            error
        }
        (429, "account_locked") => source_error(
            Code::RateLimited,
            "too many failed sign-in attempts; the account is temporarily locked",
        )
        .with_reason("accountLocked"),
        (429, _) => source_error(Code::RateLimited, "too many requests; try again later"),
        (400 | 422, "workspace_required") => source_error(
            Code::InvalidRequest,
            "select a workspace on the knowledge server first",
        )
        .with_reason("workspaceRequired"),
        (400 | 422, _) => source_error(
            Code::InvalidRequest,
            message("the server rejected the request"),
        ),
        (status, _) if status >= 500 => {
            let mut error = source_error(Code::ServerError, message("the knowledge server failed"));
            error.retryable = status != 501;
            error
        }
        _ => incompatible(endpoint, "the server returned an unexpected status"),
    };
    if let Some(details) = envelope.as_ref().and_then(|e| e.details.as_ref()) {
        if response.status == 409 && details.get("replayUnavailable") == Some(&Value::Bool(true)) {
            error = error.with_reason("replay_unavailable");
        }
        if response.status == 400
            && details.get("fields").is_some_and(|fields| {
                fields.get("chatModelId").is_some()
                    || fields
                        .get("knowledgeBaseIds")
                        .and_then(Value::as_str)
                        .is_some_and(|s| s.contains("same chat model"))
            })
        {
            error = error.with_reason("chat_model_mismatch");
        }
    }
    if !upstream.is_empty() && upstream.len() <= 64 {
        error.upstream_code = Some(upstream.to_owned());
    }
    error.request_id = envelope
        .and_then(|error| error.request_id)
        .or_else(|| response.request_id.clone())
        .filter(|id| id.len() <= 128 && !id.chars().any(char::is_control));
    error.retry_after_secs = response.retry_after_secs;
    error
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireServerInfo {
    product: String,
    #[serde(default)]
    version: String,
    api_version: String,
    #[serde(default)]
    capabilities: BTreeMap<String, bool>,
    #[serde(default)]
    classification_levels: Vec<WireLevel>,
    #[serde(default)]
    limits: Option<WireLimits>,
    /// Accepted upload extensions; older servers omit it. Validated, never trusted blindly.
    #[serde(default)]
    supported_file_types: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireLevel {
    level: u8,
    key: String,
    #[serde(default)]
    label: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireLimits {
    #[serde(default = "default_upload")]
    max_upload_bytes: u64,
    #[serde(default = "default_top_k")]
    max_search_top_k: u32,
    #[serde(default = "default_page")]
    max_page_size: u32,
    #[serde(default = "default_page")]
    max_batch_ids: u32,
}

fn default_upload() -> u64 {
    50 * 1024 * 1024
}
fn default_top_k() -> u32 {
    30
}
fn default_page() -> u32 {
    100
}

impl Default for WireLimits {
    fn default() -> Self {
        Self {
            max_upload_bytes: default_upload(),
            max_search_top_k: default_top_k(),
            max_page_size: default_page(),
            max_batch_ids: default_page(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireUser {
    id: String,
    username: String,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    display_name: Option<String>,
    role: String,
    #[serde(default)]
    clearance: Option<u8>,
    #[serde(default)]
    must_change_password: bool,
}

impl From<WireUser> for KnowledgeHubPrincipal {
    fn from(user: WireUser) -> Self {
        Self {
            display_name: user
                .display_name
                .filter(|name| !name.trim().is_empty())
                .unwrap_or_else(|| user.username.clone()),
            user_id: user.id,
            login: user.username,
            email: user.email,
            role: user.role,
            clearance: user.clearance,
            must_change_password: user.must_change_password,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireMembership {
    id: String,
    name: String,
    role: String,
    #[serde(default)]
    implicit: bool,
}

impl From<WireMembership> for KnowledgeHubWorkspace {
    fn from(workspace: WireMembership) -> Self {
        Self {
            id: workspace.id,
            name: workspace.name,
            role: workspace.role,
            implicit: workspace.implicit,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireTokenPair {
    access_token: String,
    expires_in: i64,
    refresh_token: String,
    #[serde(default)]
    refresh_expires_in: i64,
    #[serde(default)]
    session_id: String,
    user: WireUser,
    #[serde(default)]
    workspaces: Vec<WireMembership>,
    #[serde(default)]
    active_workspace_id: Option<String>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn login_outcome(pair: WireTokenPair, endpoint: &'static str) -> SourceResult<LoginOutcome> {
    if pair.access_token.is_empty() || pair.refresh_token.is_empty() || pair.expires_in <= 0 {
        return Err(incompatible(
            endpoint,
            "the server returned an incomplete token pair",
        ));
    }
    let now = now_ms();
    Ok(LoginOutcome {
        tokens: TokenPair {
            access_token: Zeroizing::new(pair.access_token),
            refresh_token: Zeroizing::new(pair.refresh_token),
            access_expires_at_ms: now + pair.expires_in.saturating_mul(1000),
            refresh_expires_at_ms: now + pair.refresh_expires_in.max(0).saturating_mul(1000),
            session_id: pair.session_id,
        },
        principal: pair.user.into(),
        workspaces: pair.workspaces.into_iter().map(Into::into).collect(),
        active_workspace_id: pair.active_workspace_id,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireMe {
    user: WireUser,
    #[serde(default)]
    workspaces: Vec<WireMembership>,
    #[serde(default)]
    active_workspace_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WirePage<T> {
    items: Vec<T>,
    #[serde(default)]
    next_cursor: Option<String>,
}

#[derive(Deserialize)]
struct WireItems<T> {
    items: Vec<T>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct WireStats {
    document_count: u64,
    chunk_count: u64,
    processing_count: u64,
    failed_count: u64,
    storage_bytes: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireAccess {
    role: String,
    #[serde(default)]
    can_read: bool,
    #[serde(default)]
    can_upload: bool,
    #[serde(default)]
    can_edit: bool,
    #[serde(default)]
    can_manage: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireRetrieval {
    mode: String,
    top_k: u32,
    #[serde(default)]
    rerank: Option<WireRerank>,
    #[serde(default)]
    query_rewrite: Option<bool>,
    vector_threshold: Option<f64>,
    keyword_threshold: Option<f64>,
    vector_weight: Option<f64>,
    keyword_weight: Option<f64>,
    mmr: Option<WireMmr>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireRerank {
    #[serde(default)]
    enabled: bool,
    top_k: Option<u32>,
    threshold: Option<f64>,
}

#[derive(Deserialize)]
struct WireMmr {
    enabled: bool,
    lambda: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireChunking {
    strategy: String,
    chunk_size: u32,
    chunk_overlap: u32,
    separators: Option<Vec<String>>,
    parent_child: Option<WireParentChild>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireParentChild {
    enabled: bool,
    parent_chunk_size: Option<u32>,
    child_chunk_size: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireQa {
    system_prompt: Option<String>,
    temperature: Option<f64>,
    max_context_chunks: u32,
    no_match_reply: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireKnowledgeBase {
    workspace_readable: Option<bool>,
    chat_model_id: Option<String>,
    id: String,
    workspace_id: String,
    name: String,
    #[serde(default)]
    description: Option<String>,
    status: String,
    #[serde(default)]
    classification: u8,
    #[serde(default)]
    stats: WireStats,
    access: WireAccess,
    #[serde(default)]
    retrieval: Option<WireRetrieval>,
    #[serde(default)]
    chunking: Option<WireChunking>,
    qa: Option<WireQa>,
    rerank_model_id: Option<String>,
    created_at: String,
    updated_at: String,
}

impl WireKnowledgeBase {
    pub(super) fn into_detail(self) -> KnowledgeHubKnowledgeBase {
        let settings =
            self.access
                .can_manage
                .then(|| KnowledgeHubKbSettings {
                    chunking: self.chunking.as_ref().map(|value| KnowledgeHubKbChunking {
                        strategy: Some(value.strategy.clone()),
                        chunk_size: Some(value.chunk_size),
                        chunk_overlap: Some(value.chunk_overlap),
                        separators: value.separators.clone(),
                        parent_child: value.parent_child.as_ref().map(|pc| {
                            KnowledgeHubKbParentChild {
                                enabled: Some(pc.enabled),
                                parent_chunk_size: pc.parent_chunk_size,
                                child_chunk_size: pc.child_chunk_size,
                            }
                        }),
                    }),
                    retrieval: self
                        .retrieval
                        .as_ref()
                        .map(|value| KnowledgeHubKbRetrieval {
                            mode: Some(value.mode.clone()),
                            top_k: Some(value.top_k),
                            vector_threshold: value.vector_threshold,
                            keyword_threshold: value.keyword_threshold,
                            vector_weight: value.vector_weight,
                            keyword_weight: value.keyword_weight,
                            rerank: value.rerank.as_ref().map(|rerank| KnowledgeHubKbRerank {
                                enabled: Some(rerank.enabled),
                                top_k: rerank.top_k,
                                threshold: rerank.threshold,
                            }),
                            mmr: value.mmr.as_ref().map(|mmr| KnowledgeHubKbMmr {
                                enabled: Some(mmr.enabled),
                                lambda: mmr.lambda,
                            }),
                            query_rewrite: value.query_rewrite,
                        }),
                    qa: self.qa.as_ref().map(|qa| KnowledgeHubKbQa {
                        system_prompt: Some(qa.system_prompt.clone()),
                        temperature: Some(qa.temperature),
                        max_context_chunks: Some(qa.max_context_chunks),
                        no_match_reply: Some(qa.no_match_reply.clone()),
                    }),
                })
                .filter(|settings| settings != &KnowledgeHubKbSettings::default());
        let rerank_model_configured = settings.as_ref().map(|_| self.rerank_model_id.is_some());
        let mut kb = KnowledgeHubKnowledgeBase::from(self);
        kb.settings = settings;
        kb.rerank_model_configured = rerank_model_configured;
        kb
    }
}

impl From<WireKnowledgeBase> for KnowledgeHubKnowledgeBase {
    fn from(kb: WireKnowledgeBase) -> Self {
        Self {
            id: kb.id,
            workspace_id: kb.workspace_id,
            workspace_readable: kb.workspace_readable,
            chat_model_id: kb.chat_model_id,
            name: kb.name,
            description: kb.description.unwrap_or_default(),
            status: kb.status,
            classification: kb.classification,
            stats: KnowledgeHubKbStats {
                document_count: kb.stats.document_count,
                chunk_count: kb.stats.chunk_count,
                processing_count: kb.stats.processing_count,
                failed_count: kb.stats.failed_count,
                storage_bytes: kb.stats.storage_bytes,
            },
            access: KnowledgeHubKbAccess {
                role: kb.access.role,
                can_read: kb.access.can_read,
                can_upload: kb.access.can_upload,
                can_edit: kb.access.can_edit,
                can_manage: kb.access.can_manage,
            },
            retrieval: kb.retrieval.map(|retrieval| KnowledgeHubRetrievalSettings {
                mode: retrieval.mode,
                top_k: retrieval.top_k,
                rerank_enabled: retrieval.rerank.is_some_and(|rerank| rerank.enabled),
                query_rewrite: retrieval.query_rewrite,
            }),
            chunking: kb.chunking.map(|chunking| KnowledgeHubChunkingSettings {
                strategy: chunking.strategy,
                chunk_size: chunking.chunk_size,
                chunk_overlap: chunking.chunk_overlap,
            }),
            settings: None,
            rerank_model_configured: None,
            created_at: kb.created_at,
            updated_at: kb.updated_at,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireDocError {
    code: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    retryable: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireDocument {
    id: String,
    knowledge_base_id: String,
    workspace_id: String,
    title: String,
    source_type: String,
    #[serde(default)]
    file_name: Option<String>,
    #[serde(default)]
    file_type: Option<String>,
    #[serde(default)]
    mime_type: Option<String>,
    #[serde(default)]
    file_size: Option<u64>,
    #[serde(default)]
    source_url: Option<String>,
    #[serde(default)]
    classification: u8,
    status: String,
    #[serde(default)]
    stage: Option<String>,
    #[serde(default)]
    progress: Option<u32>,
    #[serde(default)]
    error: Option<WireDocError>,
    warnings: Option<Vec<kcoder_types::knowledge_hub::KnowledgeHubDocumentWarning>>,
    #[serde(default)]
    chunk_count: u64,
    created_at: String,
    updated_at: String,
    #[serde(default)]
    processed_at: Option<String>,
    #[serde(default)]
    content_hash: Option<String>,
}

pub(crate) fn document_status(value: &str) -> KnowledgeHubDocumentStatusKind {
    use KnowledgeHubDocumentStatusKind::*;
    match value {
        "queued" => Queued,
        "processing" => Processing,
        "finalizing" => Finalizing,
        "ready" => Ready,
        "failed" => Failed,
        "cancelled" => Cancelled,
        "deleting" => Deleting,
        _ => Unknown,
    }
}

fn document_status_wire(value: KnowledgeHubDocumentStatusKind) -> Option<&'static str> {
    use KnowledgeHubDocumentStatusKind::*;
    Some(match value {
        Queued => "queued",
        Processing => "processing",
        Finalizing => "finalizing",
        Ready => "ready",
        Failed => "failed",
        Cancelled => "cancelled",
        Deleting => "deleting",
        Unknown => return None,
    })
}

impl From<WireDocument> for KnowledgeHubDocument {
    fn from(doc: WireDocument) -> Self {
        Self {
            id: doc.id,
            kb_id: doc.knowledge_base_id,
            warnings: doc
                .warnings
                .unwrap_or_default()
                .into_iter()
                .take(16)
                .filter_map(|mut warning| {
                    warning.code = safe_outcome(Some(warning.code))?;
                    warning.message = warning.message.as_deref().map(display_text);
                    Some(warning)
                })
                .collect(),
            workspace_id: doc.workspace_id,
            title: doc.title,
            source_type: doc.source_type,
            file_name: doc.file_name,
            file_type: doc.file_type,
            mime_type: doc.mime_type,
            file_size: doc.file_size,
            source_url: doc.source_url,
            classification: doc.classification,
            status: document_status(&doc.status),
            stage: doc.stage,
            progress: doc.progress.map(|progress| progress.min(100) as u8),
            error: doc.error.map(|error| KnowledgeHubDocumentError {
                code: error.code,
                message: display_text(&error.message),
                retryable: error.retryable,
            }),
            chunk_count: doc.chunk_count,
            created_at: doc.created_at,
            updated_at: doc.updated_at,
            processed_at: doc.processed_at,
            content_hash: doc.content_hash.filter(|hash| hash.len() <= 128),
        }
    }
}

fn source_locator(value: Option<Value>) -> Option<KnowledgeHubSourceLocator> {
    let value = value?;
    let kind = value.get("kind")?.as_str()?.to_owned();
    let page = value
        .get("page")
        .and_then(Value::as_u64)
        .and_then(|page| u32::try_from(page).ok());
    Some(KnowledgeHubSourceLocator { kind, page })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireChunk {
    id: String,
    document_id: String,
    knowledge_base_id: String,
    #[serde(default)]
    document_title: String,
    #[serde(default)]
    knowledge_base_name: String,
    index: u32,
    #[serde(rename = "type", default)]
    chunk_type: String,
    #[serde(default)]
    parent_id: Option<String>,
    content: String,
    #[serde(default)]
    start_offset: Option<u64>,
    #[serde(default)]
    end_offset: Option<u64>,
    #[serde(default)]
    source_locator: Option<Value>,
    #[serde(default)]
    classification: u8,
    #[serde(default = "enabled_default")]
    enabled: bool,
    #[serde(default)]
    updated_at: String,
    #[serde(default)]
    content_hash: Option<String>,
    #[serde(default)]
    edited: bool,
}

fn enabled_default() -> bool {
    true
}

impl From<WireChunk> for KnowledgeHubChunk {
    fn from(chunk: WireChunk) -> Self {
        Self {
            id: chunk.id,
            doc_id: chunk.document_id,
            kb_id: chunk.knowledge_base_id,
            doc_title: chunk.document_title,
            kb_name: chunk.knowledge_base_name,
            index: chunk.index,
            chunk_type: chunk.chunk_type,
            parent_id: chunk.parent_id,
            content: chunk.content,
            start_offset: chunk.start_offset,
            end_offset: chunk.end_offset,
            source_locator: source_locator(chunk.source_locator),
            classification: chunk.classification,
            enabled: chunk.enabled,
            updated_at: chunk.updated_at,
            content_hash: chunk.content_hash.filter(|hash| hash.len() <= 128),
            edited: chunk.edited,
            citation_handle: String::new(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WirePreview {
    #[serde(default = "markdown")]
    format: String,
    content: String,
    #[serde(default)]
    truncated: bool,
    #[serde(default)]
    bytes: u64,
}

fn markdown() -> String {
    "markdown".into()
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct WireScores {
    vector: Option<f64>,
    keyword: Option<f64>,
    rerank: Option<f64>,
    fused: Option<f64>,
}

#[derive(Deserialize)]
struct WireSpan {
    start: u32,
    end: u32,
}

#[derive(Deserialize)]
struct WireSnippet {
    text: String,
    #[serde(default)]
    highlights: Vec<WireSpan>,
}

fn spans(spans: Vec<WireSpan>) -> Vec<KnowledgeHubTextSpan> {
    spans
        .into_iter()
        .filter(|span| span.start <= span.end)
        .map(|span| KnowledgeHubTextSpan {
            start: span.start,
            end: span.end,
        })
        .collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireHit {
    chunk_id: String,
    document_id: String,
    knowledge_base_id: String,
    #[serde(default)]
    document_title: String,
    #[serde(default)]
    knowledge_base_name: String,
    #[serde(default)]
    index: u32,
    content: String,
    #[serde(default)]
    parent_content: Option<String>,
    score: f64,
    #[serde(default)]
    scores: WireScores,
    #[serde(default)]
    match_type: String,
    #[serde(default)]
    start_offset: Option<u64>,
    #[serde(default)]
    end_offset: Option<u64>,
    #[serde(default)]
    source_locator: Option<Value>,
    #[serde(default)]
    highlights: Vec<WireSpan>,
    #[serde(default)]
    snippet: Option<WireSnippet>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireQuery {
    #[serde(default)]
    rewritten: Option<String>,
    #[serde(default)]
    rewrites: Option<Vec<String>>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct WireDiagnostics {
    rerank_outcome: Option<String>,
    keyword_skipped: Option<Value>,
    vector_skipped: Option<Value>,
    rerank_error: Option<String>,
    query_rewrite_outcome: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireSearch {
    items: Vec<WireHit>,
    #[serde(default)]
    query: Option<WireQuery>,
    #[serde(default)]
    took_ms: Option<u64>,
    #[serde(default)]
    diagnostics: Option<WireDiagnostics>,
}

fn finite(value: f64) -> f64 {
    if value.is_finite() { value } else { 0.0 }
}

impl From<WireHit> for KnowledgeHubSearchHit {
    fn from(hit: WireHit) -> Self {
        Self {
            chunk_id: hit.chunk_id,
            doc_id: hit.document_id,
            kb_id: hit.knowledge_base_id,
            doc_title: hit.document_title,
            kb_name: hit.knowledge_base_name,
            index: hit.index,
            content: hit.content,
            parent_content: hit.parent_content,
            score: finite(hit.score),
            scores: KnowledgeHubSearchScores {
                vector: hit.scores.vector.map(finite),
                keyword: hit.scores.keyword.map(finite),
                rerank: hit.scores.rerank.map(finite),
                fused: hit.scores.fused.map(finite),
            },
            match_type: hit.match_type,
            start_offset: hit.start_offset,
            end_offset: hit.end_offset,
            source_locator: source_locator(hit.source_locator),
            highlights: spans(hit.highlights),
            snippet: hit.snippet.map(|snippet| KnowledgeHubSnippet {
                text: snippet.text,
                highlights: spans(snippet.highlights),
            }),
            citation_handle: String::new(),
        }
    }
}

fn page_size(value: Option<u32>) -> Option<String> {
    value.map(|size| size.clamp(1, 100).to_string())
}

fn unsupported_server() -> crate::SourceError {
    source_error(Code::Unsupported, "this address is not a Kunlun KB server")
        .with_reason("unsupportedServer")
}

#[async_trait]
impl KnowledgeSourceAdapter for KunlunKbAdapter {
    async fn console(
        &self,
        scope: RequestScope<'_>,
        request: &kcoder_types::knowledge_hub::KnowledgeHubConsoleParams,
    ) -> SourceResult<Value> {
        self.console_request(scope, request).await
    }

    async fn download(&self, scope: RequestScope<'_>, id: &str) -> SourceResult<reqwest::Response> {
        self.open_download(scope, id).await
    }
    fn kind(&self) -> KnowledgeHubAdapterKind {
        KnowledgeHubAdapterKind::KunlunKb
    }

    async fn identify(&self) -> SourceResult<ServerInfo> {
        let health = self.http.send(HttpRequest::get("/health")).await?;
        if health.status >= 500 {
            return Err(map_error(&health, "health", CallKind::Public));
        }
        if health.status != 200 {
            return Err(unsupported_server());
        }
        self.server_info().await
    }

    async fn server_info(&self) -> SourceResult<ServerInfo> {
        let info = match self
            .call::<WireServerInfo>(
                HttpRequest::get("/api/v1/server/info"),
                "server/info",
                CallKind::Public,
            )
            .await
        {
            Ok(info) => info,
            Err(error) if matches!(error.code, Code::IncompatibleResponse | Code::NotFound) => {
                return Err(unsupported_server());
            }
            Err(error) => return Err(error),
        };
        if info.product != KUNLUN_KB_PRODUCT {
            return Err(unsupported_server());
        }
        if info.api_version != KUNLUN_KB_API_VERSION {
            return Err(source_error(
                Code::Unsupported,
                "this Kunlun KB API version is not supported by this KCoder version",
            )
            .with_reason("serverVersion"));
        }
        let limits = info.limits.unwrap_or_default();
        Ok(ServerInfo {
            identity: KnowledgeHubServerIdentity {
                product: info.product,
                version: display_text(&info.version),
                api_version: info.api_version,
            },
            capabilities: info.capabilities,
            limits: KnowledgeHubServerLimits {
                max_upload_bytes: limits.max_upload_bytes,
                max_search_top_k: limits.max_search_top_k,
                max_page_size: limits.max_page_size,
                max_batch_ids: limits.max_batch_ids,
                supported_file_types: info
                    .supported_file_types
                    .as_ref()
                    .and_then(parse_file_types),
            },
            classification_levels: info
                .classification_levels
                .into_iter()
                .map(|level| KnowledgeHubClassificationLevel {
                    level: level.level,
                    key: level.key,
                    label: display_text(&level.label),
                })
                .collect(),
        })
    }

    async fn login(&self, username: &str, password: &str) -> SourceResult<LoginOutcome> {
        let body = json!({"username": username, "password": password});
        let pair = self
            .call::<WireTokenPair>(
                HttpRequest::post("/api/v1/auth/login", Some(body)),
                "auth/login",
                CallKind::Login,
            )
            .await?;
        login_outcome(pair, "auth/login")
    }

    async fn refresh(&self, refresh_token: &str) -> SourceResult<LoginOutcome> {
        let body = json!({"refreshToken": refresh_token});
        let pair = self
            .call::<WireTokenPair>(
                HttpRequest::post("/api/v1/auth/refresh", Some(body)),
                "auth/refresh",
                CallKind::Refresh,
            )
            .await?;
        login_outcome(pair, "auth/refresh")
    }

    async fn logout(&self, access_token: &str) -> SourceResult<()> {
        let request = HttpRequest {
            bearer: Some(access_token),
            ..HttpRequest::post("/api/v1/auth/logout", None)
        };
        let response = self.http.send(request).await?;
        response_body(&response, "auth/logout", CallKind::Authenticated).map(drop)
    }

    async fn me(&self, scope: RequestScope<'_>) -> SourceResult<Me> {
        let me = self
            .call::<WireMe>(
                Self::scoped(HttpRequest::get("/api/v1/auth/me"), scope),
                "auth/me",
                CallKind::Authenticated,
            )
            .await?;
        Ok(Me {
            principal: me.user.into(),
            workspaces: me.workspaces.into_iter().map(Into::into).collect(),
            active_workspace_id: me.active_workspace_id,
        })
    }

    async fn kb_list(
        &self,
        scope: RequestScope<'_>,
        query: Option<&str>,
        cursor: Option<&str>,
        size: Option<u32>,
    ) -> SourceResult<Page<KnowledgeHubKnowledgeBase>> {
        let request = HttpRequest::get("/api/v1/knowledge-bases")
            .query("q", query.map(str::to_owned))
            .query("cursor", cursor.map(str::to_owned))
            .query("limit", page_size(size));
        let page = self
            .call::<WirePage<WireKnowledgeBase>>(
                Self::scoped(request, scope),
                "knowledge-bases",
                CallKind::Authenticated,
            )
            .await?;
        Ok(Page {
            items: page.items.into_iter().map(Into::into).collect(),
            next_cursor: page.next_cursor,
        })
    }

    async fn kb_get(
        &self,
        scope: RequestScope<'_>,
        kb_id: &str,
    ) -> SourceResult<KnowledgeHubKnowledgeBase> {
        let request = HttpRequest::get("/api/v1/knowledge-bases").segment(kb_id);
        self.call::<WireKnowledgeBase>(
            Self::scoped(request, scope),
            "knowledge-bases/{id}",
            CallKind::Authenticated,
        )
        .await
        .map(WireKnowledgeBase::into_detail)
    }

    async fn doc_list(
        &self,
        scope: RequestScope<'_>,
        kb_id: &str,
        filter: &DocFilter,
        cursor: Option<&str>,
        size: Option<u32>,
    ) -> SourceResult<Page<KnowledgeHubDocument>> {
        let request = HttpRequest::get("/api/v1/knowledge-bases")
            .segment(kb_id)
            .segment("documents")
            .query("q", filter.query.clone())
            .query(
                "status",
                filter
                    .status
                    .and_then(document_status_wire)
                    .map(str::to_owned),
            )
            .query("cursor", cursor.map(str::to_owned))
            .query("limit", page_size(size));
        let page = self
            .call::<WirePage<WireDocument>>(
                Self::scoped(request, scope),
                "knowledge-bases/{id}/documents",
                CallKind::Authenticated,
            )
            .await?;
        Ok(Page {
            items: page.items.into_iter().map(Into::into).collect(),
            next_cursor: page.next_cursor,
        })
    }

    async fn doc_get(
        &self,
        scope: RequestScope<'_>,
        doc_id: &str,
    ) -> SourceResult<KnowledgeHubDocument> {
        let request = HttpRequest::get("/api/v1/documents").segment(doc_id);
        self.call::<WireDocument>(
            Self::scoped(request, scope),
            "documents/{id}",
            CallKind::Authenticated,
        )
        .await
        .map(Into::into)
    }

    async fn doc_status_batch(
        &self,
        scope: RequestScope<'_>,
        doc_ids: &[String],
    ) -> SourceResult<Vec<KnowledgeHubDocument>> {
        let request =
            HttpRequest::post("/api/v1/documents/batch-get", Some(json!({"ids": doc_ids})));
        let items = self
            .call::<WireItems<WireDocument>>(
                Self::scoped(request, scope),
                "documents/batch-get",
                CallKind::Authenticated,
            )
            .await?;
        Ok(items.items.into_iter().map(Into::into).collect())
    }

    async fn doc_preview(
        &self,
        scope: RequestScope<'_>,
        doc_id: &str,
    ) -> SourceResult<KnowledgeHubDocumentPreview> {
        let request = HttpRequest::get("/api/v1/documents")
            .segment(doc_id)
            .segment("preview");
        let preview = self
            .call::<WirePreview>(
                Self::scoped(request, scope),
                "documents/{id}/preview",
                CallKind::Authenticated,
            )
            .await?;
        Ok(KnowledgeHubDocumentPreview {
            format: preview.format,
            content: preview.content,
            truncated: preview.truncated,
            bytes: preview.bytes,
        })
    }

    async fn chunk_list(
        &self,
        scope: RequestScope<'_>,
        doc_id: &str,
        cursor: Option<&str>,
        size: Option<u32>,
    ) -> SourceResult<Page<KnowledgeHubChunk>> {
        let request = HttpRequest::get("/api/v1/documents")
            .segment(doc_id)
            .segment("chunks")
            .query("cursor", cursor.map(str::to_owned))
            .query("limit", page_size(size));
        let page = self
            .call::<WirePage<WireChunk>>(
                Self::scoped(request, scope),
                "documents/{id}/chunks",
                CallKind::Authenticated,
            )
            .await?;
        Ok(Page {
            items: page.items.into_iter().map(Into::into).collect(),
            next_cursor: page.next_cursor,
        })
    }

    async fn chunk_get(
        &self,
        scope: RequestScope<'_>,
        chunk_id: &str,
    ) -> SourceResult<KnowledgeHubChunk> {
        let request = HttpRequest::get("/api/v1/chunks").segment(chunk_id);
        self.call::<WireChunk>(
            Self::scoped(request, scope),
            "chunks/{id}",
            CallKind::Authenticated,
        )
        .await
        .map(Into::into)
    }

    async fn search(
        &self,
        scope: RequestScope<'_>,
        search: &SearchRequest,
    ) -> SourceResult<SearchOutcome> {
        let mut body = serde_json::Map::new();
        body.insert("knowledgeBaseIds".into(), json!(search.kb_ids));
        if !search.doc_ids.is_empty() {
            body.insert("documentIds".into(), json!(search.doc_ids));
        }
        body.insert("query".into(), json!(search.query));
        let optional = [
            ("topK", search.top_k.map(|value| json!(value))),
            ("mode", search.mode.as_ref().map(|value| json!(value))),
            ("rerank", search.rerank.map(|value| json!(value))),
            (
                "queryRewrite",
                search.query_rewrite.map(|value| json!(value)),
            ),
            (
                "vectorThreshold",
                search.vector_threshold.map(|value| json!(value)),
            ),
            (
                "keywordThreshold",
                search.keyword_threshold.map(|value| json!(value)),
            ),
            (
                "rerankThreshold",
                search.rerank_threshold.map(|value| json!(value)),
            ),
        ];
        for (key, value) in optional {
            if let Some(value) = value {
                body.insert(key.into(), value);
            }
        }
        let request = HttpRequest::post("/api/v1/search", Some(Value::Object(body)));
        let result = self
            .call::<WireSearch>(
                Self::scoped(request, scope),
                "search",
                CallKind::Authenticated,
            )
            .await?;
        let (rewritten_query, query_rewrites) = result.query.map_or_else(
            || (None, Vec::new()),
            |query| (query.rewritten, query.rewrites.unwrap_or_default()),
        );
        Ok(SearchOutcome {
            hits: result.items.into_iter().map(Into::into).collect(),
            rewritten_query,
            query_rewrites,
            took_ms: result.took_ms,
            diagnostics: result
                .diagnostics
                .map(|diagnostics| KnowledgeHubSearchDiagnostics {
                    rerank_error: diagnostics.rerank_error.filter(|e| !e.is_empty()).map(|_| {
                        if diagnostics.rerank_outcome.as_deref() == Some("no_model") {
                            "no_model"
                        } else {
                            "rerank_failed"
                        }
                        .into()
                    }),
                    rerank_outcome: safe_outcome(diagnostics.rerank_outcome),
                    keyword_skipped: skipped_branch(diagnostics.keyword_skipped.as_ref()),
                    vector_skipped: skipped_branch(diagnostics.vector_skipped.as_ref()),
                    query_rewrite_outcome: diagnostics
                        .query_rewrite_outcome
                        .as_deref()
                        .and_then(KnowledgeHubQueryRewriteOutcome::from_code),
                }),
        })
    }

    async fn chat_session_list(
        &self,
        scope: RequestScope<'_>,
        cursor: Option<&str>,
        page_size: Option<u32>,
    ) -> SourceResult<Page<KnowledgeHubChatSession>> {
        self.sessions(scope, cursor, page_size).await
    }

    async fn chat_session_create(
        &self,
        scope: RequestScope<'_>,
        title: Option<&str>,
        kb_ids: &[String],
    ) -> SourceResult<KnowledgeHubChatSession> {
        self.session_create(scope, title, kb_ids).await
    }

    async fn chat_session_delete(
        &self,
        scope: RequestScope<'_>,
        session_id: &str,
    ) -> SourceResult<()> {
        self.session_delete(scope, session_id).await
    }

    async fn chat_messages(
        &self,
        scope: RequestScope<'_>,
        session_id: &str,
        before: Option<&str>,
        page_size: Option<u32>,
    ) -> SourceResult<Page<KnowledgeHubChatMessage>> {
        self.messages(scope, session_id, before, page_size).await
    }

    async fn chat_start(
        &self,
        scope: RequestScope<'_>,
        session_id: &str,
        turn: &ChatTurn,
    ) -> SourceResult<Box<dyn ChatEventSource>> {
        self.start(scope, session_id, turn).await
    }

    async fn chat_attach(
        &self,
        scope: RequestScope<'_>,
        session_id: &str,
        after_seq: u64,
    ) -> SourceResult<Option<Box<dyn ChatEventSource>>> {
        self.attach(scope, session_id, after_seq).await
    }

    async fn chat_stop(&self, scope: RequestScope<'_>, session_id: &str) -> SourceResult<bool> {
        self.stop(scope, session_id).await
    }

    async fn kb_create(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        draft: &KbDraft,
    ) -> SourceResult<KnowledgeHubKnowledgeBase> {
        self.create_kb(scope, operation_id, draft).await
    }

    async fn kb_update(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        kb_id: &str,
        patch: &KbPatch,
    ) -> SourceResult<KnowledgeHubKnowledgeBase> {
        self.update_kb(scope, operation_id, kb_id, patch).await
    }

    async fn kb_delete(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        kb_id: &str,
    ) -> SourceResult<KnowledgeHubKnowledgeBase> {
        self.delete_kb(scope, operation_id, kb_id).await
    }

    async fn doc_create(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        kb_id: &str,
        request: UploadRequest,
    ) -> SourceResult<UploadReceipt> {
        self.create_document(scope, operation_id, kb_id, request)
            .await
    }

    async fn doc_update(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        doc_id: &str,
        patch: &DocPatch,
    ) -> SourceResult<KnowledgeHubDocument> {
        self.update_document(scope, operation_id, doc_id, patch)
            .await
    }

    async fn doc_action(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        doc_id: &str,
        action: DocAction,
    ) -> SourceResult<KnowledgeHubDocument> {
        self.document_action(scope, operation_id, doc_id, action)
            .await
    }

    async fn chunk_update(
        &self,
        scope: RequestScope<'_>,
        operation_id: &str,
        chunk_id: &str,
        patch: &ChunkPatch,
    ) -> SourceResult<ChunkUpdateOutcome> {
        self.update_chunk(scope, operation_id, chunk_id, patch)
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn response(status: u16, body: Value) -> HttpResponse {
        HttpResponse {
            status,
            retry_after_secs: Some(7),
            request_id: None,
            replayed: false,
            body: serde_json::to_vec(&body).unwrap(),
        }
    }

    fn envelope(code: &str) -> Value {
        json!({"error": {"code": code, "message": "server text", "requestId": "req-1"}})
    }

    #[test]
    fn error_envelope_maps_to_unified_codes() {
        let cases = [
            (
                401,
                "invalid_credentials",
                CallKind::Login,
                Code::InvalidCredentials,
            ),
            (
                401,
                "account_disabled",
                CallKind::Login,
                Code::InvalidCredentials,
            ),
            (
                401,
                "token_expired",
                CallKind::Authenticated,
                Code::SessionExpired,
            ),
            (
                401,
                "token_revoked",
                CallKind::Refresh,
                Code::SessionExpired,
            ),
            (403, "forbidden", CallKind::Authenticated, Code::Forbidden),
            (
                403,
                "clearance_required",
                CallKind::Authenticated,
                Code::Forbidden,
            ),
            (404, "not_found", CallKind::Authenticated, Code::NotFound),
            (409, "conflict", CallKind::Authenticated, Code::Conflict),
            (409, "session_busy", CallKind::Authenticated, Code::Conflict),
            (
                413,
                "payload_too_large",
                CallKind::Authenticated,
                Code::PayloadTooLarge,
            ),
            (429, "account_locked", CallKind::Login, Code::RateLimited),
            (
                429,
                "rate_limited",
                CallKind::Authenticated,
                Code::RateLimited,
            ),
            (500, "internal", CallKind::Authenticated, Code::ServerError),
            (
                503,
                "service_unavailable",
                CallKind::Authenticated,
                Code::ServerError,
            ),
        ];
        for (status, code, kind, expected) in cases {
            let error = map_error(&response(status, envelope(code)), "test", kind);
            assert_eq!(error.code, expected, "{status} {code}");
            assert_eq!(error.upstream_code.as_deref(), Some(code));
            assert_eq!(error.request_id.as_deref(), Some("req-1"));
        }
        let locked = map_error(
            &response(429, envelope("account_locked")),
            "t",
            CallKind::Login,
        );
        assert!(locked.has_reason("accountLocked"));
        assert_eq!(locked.retry_after_secs, Some(7));
        let revoked = map_error(
            &response(401, envelope("token_revoked")),
            "t",
            CallKind::Refresh,
        );
        assert!(revoked.has_reason("tokenRevoked"));
    }

    #[test]
    fn unknown_document_status_is_preserved_as_unknown() {
        assert_eq!(
            document_status("ready"),
            KnowledgeHubDocumentStatusKind::Ready
        );
        assert_eq!(
            document_status("archived"),
            KnowledgeHubDocumentStatusKind::Unknown
        );
    }
}
