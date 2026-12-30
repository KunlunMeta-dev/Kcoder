//! The only path from the `KnowledgeServer` agent tool into a knowledge server.
//!
//! It exposes exactly the read adapter operations the design allows the agent channel
//! (`kb_get`, `doc_get`, `chunk_list`, `chunk_get`, `search`) and takes the workspace
//! explicitly from the session selection instead of the connection's current workspace.
//! Session management (sign-in, logout, removal, workspace selection) is unreachable here.
use crate::adapter::{Page, SearchOutcome, SearchRequest};
use crate::citation::CitationHandle;
use crate::error::SourceResult;
use crate::service::{KnowledgeHubService, require_id};
use crate::session::{Authorized, OpFuture, blocking};
use kcoder_types::knowledge_hub::{
    KnowledgeHubChunk, KnowledgeHubConnectionState, KnowledgeHubDocument,
    KnowledgeHubErrorCode as Code, KnowledgeHubKnowledgeBase, KnowledgeHubSearchHit,
};
use std::sync::Arc;

/// Connection facts the agent channel may see: no address, account or token.
#[derive(Debug, Clone)]
pub struct AgentConnection {
    pub connection_id: String,
    pub display_name: String,
    pub active: bool,
    pub workspace_ids: Vec<String>,
    pub max_search_top_k: u32,
    pub query_rewrite: bool,
}

#[derive(Clone)]
pub struct AgentReader {
    service: Arc<KnowledgeHubService>,
}

fn handle(connection: &str, workspace: &str, kb: &str, doc: &str, chunk: &str) -> String {
    CitationHandle {
        connection_id: connection.to_owned(),
        workspace_id: workspace.to_owned(),
        kb_id: kb.to_owned(),
        doc_id: doc.to_owned(),
        chunk_id: chunk.to_owned(),
    }
    .format()
}

impl AgentReader {
    /// Use the process-wide service ([`crate::shared_service`]) so refreshes stay single-flight.
    pub fn new(service: Arc<KnowledgeHubService>) -> Self {
        Self { service }
    }

    pub async fn connections(&self) -> SourceResult<Vec<AgentConnection>> {
        let store = self.service.sessions.store.clone();
        let records = blocking(move || store.list()).await?;
        Ok(records
            .into_iter()
            .map(|connection| AgentConnection {
                active: connection.state == KnowledgeHubConnectionState::Active,
                max_search_top_k: connection.server.limits.max_search_top_k,
                query_rewrite: connection.server.supports_query_rewrite(),
                workspace_ids: connection
                    .workspaces
                    .iter()
                    .map(|workspace| workspace.id.clone())
                    .collect(),
                connection_id: connection.connection_id,
                display_name: connection.display_name,
            })
            .collect())
    }

    /// Run one read in an explicit workspace the account still belongs to.
    async fn read<T, F>(&self, connection_id: &str, workspace_id: &str, op: F) -> SourceResult<T>
    where
        F: Fn(Authorized) -> OpFuture<T>,
    {
        require_id(connection_id, "connectionId")?;
        require_id(workspace_id, "workspaceId")?;
        let record = self.service.sessions.record(connection_id).await?;
        if !record
            .workspaces
            .iter()
            .any(|workspace| workspace.id == workspace_id)
        {
            return Err(crate::error::source_error(
                Code::Forbidden,
                "the workspace is not available to this account",
            )
            .with_reason("workspaceNotFound"));
        }
        let (_, value) = self
            .service
            .sessions
            .call(connection_id, Some(workspace_id.to_owned()), op)
            .await?;
        Ok(value)
    }

    pub async fn kb_get(
        &self,
        connection_id: &str,
        workspace_id: &str,
        kb_id: &str,
    ) -> SourceResult<KnowledgeHubKnowledgeBase> {
        require_id(kb_id, "kbId")?;
        let kb_id = kb_id.to_owned();
        self.read(connection_id, workspace_id, move |auth| -> OpFuture<_> {
            let kb_id = kb_id.clone();
            Box::pin(async move { auth.adapter.kb_get(auth.scope(), &kb_id).await })
        })
        .await
    }

    pub async fn doc_get(
        &self,
        connection_id: &str,
        workspace_id: &str,
        doc_id: &str,
    ) -> SourceResult<KnowledgeHubDocument> {
        require_id(doc_id, "docId")?;
        let doc_id = doc_id.to_owned();
        self.read(connection_id, workspace_id, move |auth| -> OpFuture<_> {
            let doc_id = doc_id.clone();
            Box::pin(async move { auth.adapter.doc_get(auth.scope(), &doc_id).await })
        })
        .await
    }

    pub async fn chunk_list(
        &self,
        connection_id: &str,
        workspace_id: &str,
        doc_id: &str,
        cursor: Option<String>,
        page_size: u32,
    ) -> SourceResult<Page<KnowledgeHubChunk>> {
        require_id(doc_id, "docId")?;
        let doc_id = doc_id.to_owned();
        let mut page = self
            .read(connection_id, workspace_id, move |auth| -> OpFuture<_> {
                let (doc_id, cursor) = (doc_id.clone(), cursor.clone());
                Box::pin(async move {
                    auth.adapter
                        .chunk_list(auth.scope(), &doc_id, cursor.as_deref(), Some(page_size))
                        .await
                })
            })
            .await?;
        for chunk in &mut page.items {
            chunk.citation_handle = handle(
                connection_id,
                workspace_id,
                &chunk.kb_id,
                &chunk.doc_id,
                &chunk.id,
            );
        }
        Ok(page)
    }

    pub async fn chunk_get(
        &self,
        connection_id: &str,
        workspace_id: &str,
        chunk_id: &str,
    ) -> SourceResult<KnowledgeHubChunk> {
        require_id(chunk_id, "chunkId")?;
        let chunk_id = chunk_id.to_owned();
        let mut chunk = self
            .read(connection_id, workspace_id, move |auth| -> OpFuture<_> {
                let chunk_id = chunk_id.clone();
                Box::pin(async move { auth.adapter.chunk_get(auth.scope(), &chunk_id).await })
            })
            .await?;
        chunk.citation_handle = handle(
            connection_id,
            workspace_id,
            &chunk.kb_id,
            &chunk.doc_id,
            &chunk.id,
        );
        Ok(chunk)
    }

    pub async fn search(
        &self,
        connection_id: &str,
        workspace_id: &str,
        kb_ids: &[String],
        query: &str,
        top_k: u32,
    ) -> SourceResult<Vec<KnowledgeHubSearchHit>> {
        self.search_with_rewrite(connection_id, workspace_id, kb_ids, query, top_k, None)
            .await
            .map(|outcome| outcome.hits)
    }

    /// Run a scoped search and retain the adapter's optional rewrite result.
    pub async fn search_with_rewrite(
        &self,
        connection_id: &str,
        workspace_id: &str,
        kb_ids: &[String],
        query: &str,
        top_k: u32,
        query_rewrite: Option<bool>,
    ) -> SourceResult<SearchOutcome> {
        if kb_ids.is_empty() || kb_ids.len() > 20 {
            return Err(crate::error::invalid_request(
                "kbIds must contain 1-20 identifiers",
            ));
        }
        for id in kb_ids {
            require_id(id, "kbIds")?;
        }
        if query.trim().is_empty() {
            return Err(crate::error::invalid_request("query is required"));
        }
        let request = Arc::new(SearchRequest {
            kb_ids: kb_ids.to_vec(),
            query: query.to_owned(),
            top_k: Some(top_k),
            query_rewrite,
            ..SearchRequest::default()
        });
        let mut outcome = self
            .read(connection_id, workspace_id, move |auth| -> OpFuture<_> {
                let request = request.clone();
                Box::pin(async move { auth.search(&request).await })
            })
            .await?;
        for hit in &mut outcome.hits {
            hit.citation_handle = handle(
                connection_id,
                workspace_id,
                &hit.kb_id,
                &hit.doc_id,
                &hit.chunk_id,
            );
        }
        Ok(outcome)
    }
}
