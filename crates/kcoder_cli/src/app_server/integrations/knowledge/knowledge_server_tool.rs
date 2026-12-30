//! Host access for the `local_knowledge_search` agent tool.
//!
//! Reads go through the process-wide Knowledge Hub service shared with the `knowledgeHub/*`
//! RPC layer, so token refresh stays single-flight across RPC and agent calls. Only the
//! service's read-only [`AgentReader`] channel is reachable from the tool.
use kcoder_engine::{
    QueryEngine,
    integrations::knowledge::{KnowledgeServerFactory, KnowledgeServerTurnGuard},
};
use kcoder_knowledge_hub::{AgentReader, KnowledgeHubService};
use kcoder_tools::ToolContext;
use kcoder_tools::knowledge_server::{
    KnowledgeServerAccess, KnowledgeServerAdmission, KnowledgeServerConnection,
    KnowledgeServerRefusal, KnowledgeServerSearchResult, KnowledgeServerTarget,
};
use kcoder_types::knowledge_hub::{
    KnowledgeHubChunk, KnowledgeHubDocument, KnowledgeHubError, KnowledgeHubKnowledgeBase,
    KnowledgeHubSessionScope,
};
use std::path::Path;
use std::sync::Arc;

struct Factory {
    service: Arc<KnowledgeHubService>,
}

struct Reader {
    engine: QueryEngine,
    reader: AgentReader,
}

fn shared_service(engine: &QueryEngine) -> Option<Arc<KnowledgeHubService>> {
    let profile = engine.settings_persistence_path()?;
    let profile = profile.parent().map(Path::to_path_buf)?;
    let mode = engine
        .settings
        .read()
        .map(|settings| settings.credential_store)
        .unwrap_or_default();
    Some(crate::app_server::knowledge_hub_requests::service_for(
        &profile, mode,
    ))
}

/// Install host access on an app-server Engine (the target negotiates
/// `knowledgeHubAgentToolV1`). Engines without a profile never expose the tool.
pub(crate) fn install(engine: QueryEngine) -> QueryEngine {
    match shared_service(&engine) {
        Some(service) => install_with(engine, service),
        None => engine,
    }
}

fn install_with(engine: QueryEngine, service: Arc<KnowledgeHubService>) -> QueryEngine {
    engine.with_knowledge_server_factory(Arc::new(Factory { service }))
}

impl KnowledgeServerFactory for Factory {
    fn bind(&self, actual: &QueryEngine) -> Arc<dyn KnowledgeServerAccess> {
        Arc::new(Reader {
            engine: actual.clone(),
            reader: AgentReader::new(self.service.clone()),
        })
    }
}

/// Fix this turn's knowledge base selection from the session's saved metadata. The guard
/// clears the snapshot when the turn ends. Missing or unreadable metadata selects nothing.
pub(crate) async fn begin_turn(engine: &QueryEngine) -> Option<KnowledgeServerTurnGuard> {
    let service = shared_service(engine)?;
    let selection = match crate::app_server::thread_metadata::read_thread_metadata(
        engine,
        &engine.session_id(),
    ) {
        Ok(metadata) => {
            crate::app_server::thread_metadata::stored_knowledge_hub_selection(metadata.as_ref())
        }
        Err(error) => {
            tracing::warn!(%error, "knowledge hub selection unavailable for this turn");
            Vec::new()
        }
    };
    if selection.is_empty()
        && let Some(member) = engine.team_member_access()
    {
        let scopes = tokio::task::spawn_blocking(move || {
            member
                .page()
                .map(|p| p.sources.server_scopes)
                .unwrap_or_default()
        })
        .await
        .unwrap_or_default();
        if !scopes.is_empty() {
            let active = any_active(&service, &scopes).await;
            return Some(
                engine
                    .knowledge_server_selection()
                    .begin_project_turn(scopes, active),
            );
        }
    }
    Some(begin_turn_with(engine, &service, selection).await)
}

async fn begin_turn_with(
    engine: &QueryEngine,
    service: &Arc<KnowledgeHubService>,
    selection: Vec<KnowledgeHubSessionScope>,
) -> KnowledgeServerTurnGuard {
    let any_active = !selection.is_empty() && any_active(service, &selection).await;
    engine
        .knowledge_server_selection()
        .begin_turn(selection, any_active)
}

async fn any_active(
    service: &Arc<KnowledgeHubService>,
    selection: &[KnowledgeHubSessionScope],
) -> bool {
    let Ok(connections) = AgentReader::new(service.clone()).connections().await else {
        return false;
    };
    selection.iter().any(|scope| {
        connections.iter().any(|connection| {
            connection.connection_id == scope.connection_id
                && connection.active
                && connection.workspace_ids.contains(&scope.workspace_id)
        })
    })
}

/// Apply a saved selection change to a resident session: removals take effect at once.
pub(crate) fn apply_saved_selection(
    engine: &QueryEngine,
    selection: Vec<KnowledgeHubSessionScope>,
) {
    engine.knowledge_server_selection().set_live(selection);
}

#[async_trait::async_trait]
impl KnowledgeServerAccess for Reader {
    fn admit(
        &self,
        actual: &ToolContext,
    ) -> Result<KnowledgeServerAdmission, KnowledgeServerRefusal> {
        let execution = self.engine.native_tool_execution_witness();
        if !execution.matches_state(&actual.state)
            || execution.session_id() != actual.state.session_id()
            || execution.attempt() != actual.state.current_history_attempt_identity().as_ref()
        {
            return Err(KnowledgeServerRefusal::NotAuthorized(
                "KNOWLEDGE_SERVER_NATIVE_EXECUTION_CHANGED".into(),
            ));
        }
        self.engine
            .knowledge_server_selection()
            .admit_with_project(|| {
                self.engine
                    .team_member_access()
                    .filter(|m| m.matches(actual))
                    .and_then(|m| m.page().ok())
                    .map(|p| p.sources.server_scopes)
                    .unwrap_or_default()
            })
    }

    async fn connections(&self) -> Result<Vec<KnowledgeServerConnection>, KnowledgeHubError> {
        Ok(self
            .reader
            .connections()
            .await?
            .into_iter()
            .map(|connection| KnowledgeServerConnection {
                connection_id: connection.connection_id,
                display_name: connection.display_name,
                active: connection.active,
                workspace_ids: connection.workspace_ids,
                max_search_top_k: connection.max_search_top_k,
                query_rewrite: connection.query_rewrite,
            })
            .collect())
    }

    async fn knowledge_base(
        &self,
        target: &KnowledgeServerTarget,
        kb_id: &str,
    ) -> Result<KnowledgeHubKnowledgeBase, KnowledgeHubError> {
        self.reader
            .kb_get(&target.connection_id, &target.workspace_id, kb_id)
            .await
    }

    async fn search(
        &self,
        target: &KnowledgeServerTarget,
        kb_ids: &[String],
        query: &str,
        top_k: u32,
        query_rewrite: Option<bool>,
    ) -> Result<KnowledgeServerSearchResult, KnowledgeHubError> {
        let outcome = self
            .reader
            .search_with_rewrite(
                &target.connection_id,
                &target.workspace_id,
                kb_ids,
                query,
                top_k,
                query_rewrite,
            )
            .await?;
        let rewrites = if outcome.query_rewrites.is_empty() {
            outcome.rewritten_query.into_iter().collect()
        } else {
            outcome.query_rewrites
        };
        Ok(KnowledgeServerSearchResult {
            hits: outcome.hits,
            rewrites,
            rewrite_outcome: outcome
                .diagnostics
                .and_then(|diagnostics| diagnostics.query_rewrite_outcome)
                .map(|outcome| outcome.code().to_owned()),
        })
    }

    async fn document(
        &self,
        target: &KnowledgeServerTarget,
        doc_id: &str,
    ) -> Result<KnowledgeHubDocument, KnowledgeHubError> {
        self.reader
            .doc_get(&target.connection_id, &target.workspace_id, doc_id)
            .await
    }

    async fn chunks(
        &self,
        target: &KnowledgeServerTarget,
        doc_id: &str,
        cursor: Option<&str>,
        page_size: u32,
    ) -> Result<(Vec<KnowledgeHubChunk>, Option<String>), KnowledgeHubError> {
        let page = self
            .reader
            .chunk_list(
                &target.connection_id,
                &target.workspace_id,
                doc_id,
                cursor.map(str::to_owned),
                page_size,
            )
            .await?;
        Ok((page.items, page.next_cursor))
    }

    async fn chunk(
        &self,
        target: &KnowledgeServerTarget,
        chunk_id: &str,
    ) -> Result<KnowledgeHubChunk, KnowledgeHubError> {
        self.reader
            .chunk_get(&target.connection_id, &target.workspace_id, chunk_id)
            .await
    }
}

#[cfg(test)]
#[path = "knowledge_server_tool_tests.rs"]
mod tests;
