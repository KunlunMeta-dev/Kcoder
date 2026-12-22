//! Server knowledge base (Knowledge Hub) on the run target.
//!
//! Connection records, token storage, session refresh and source adapters live here; the
//! app-server only routes RPC into [`KnowledgeHubService`]. Requests to a knowledge server
//! leave from the run target's network.
#![expect(
    clippy::result_large_err,
    reason = "SourceError is the shared wire error; failures are rare per request and boxing would only add indirection"
)]

mod adapter;
mod agent_reader;
mod chat;
mod citation;
mod console;
mod error;
mod journal;
mod kb_settings;
mod kunlun;
mod registry;
mod service;
mod session;
mod sse;
mod store;
mod transport;
mod upload;
mod vault;
mod write;
mod write_reconcile;

pub use adapter::{
    ChatEventSource, ChatTurn, ChunkPatch, DocAction, DocFilter, DocPatch, KbDraft, KbPatch,
    KnowledgeSourceAdapter, LoginOutcome, Me, Page, RequestScope, SearchOutcome, SearchRequest,
    ServerInfo, TokenPair, UpstreamChatItem,
};
pub use agent_reader::{AgentConnection, AgentReader};
pub use chat::{
    CHAT_IDLE_TIMEOUT, CHAT_STREAMS_PER_CONNECTION, ChatOwner, ChatStream, ChatStreamEvent,
};
pub use citation::CitationHandle;
pub use error::{SourceError, SourceResult};
pub use kunlun::KunlunKbAdapter;
pub use registry::shared_service;
pub use service::{
    ConnectionChange, ConnectionEvent, KnowledgeHubService, LoginRequest, Scoped, ServiceOptions,
};
pub use session::UPLOADS_PER_CONNECTION;
pub use store::{ConnectionRecord, ConnectionStore};
pub use transport::{ServerAddress, TransportClass};
pub use upload::{ProgressSink, UploadFile, open_workspace_file};
pub use vault::TokenVault;
pub use write::{
    ChunkEdit, DocUpload, MAX_TEXT_BYTES, UploadSource, UploadedDocument, WriteOutcome,
};
pub use write_reconcile::Reconciled;
