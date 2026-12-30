//! Connection-owned blocking metadata reads. No model, restore or workspace write runs here.
use anyhow::{Context, Result, ensure};
use kcoder_app_protocol::thread_workspace_lookup::{
    STANDALONE_CHECK_METHOD, STANDALONE_METHOD, StandaloneThreadCheckParams,
    StandaloneThreadListParams, ThreadWorkspaceLookupParams,
};
use kcoder_thread_metadata::workspace_lookup::ProfileWorkspaceLookup;
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

#[derive(Default)]
pub(super) struct WorkspaceLookupHost {
    profile: Option<PathBuf>,
    processor: Arc<Mutex<Option<ProfileWorkspaceLookup>>>,
    jobs: JoinSet<()>,
    cancel: CancellationToken,
}
struct CancelRead(CancellationToken);

enum ProfileRead {
    Workspace(ThreadWorkspaceLookupParams),
    Standalone(StandaloneThreadListParams),
    Check(StandaloneThreadCheckParams),
}

impl ProfileRead {
    fn parse(method: &str, params: Value) -> Result<Self> {
        if method == STANDALONE_METHOD {
            ensure!(params.is_object(), "THREAD_WORKSPACE_LOOKUP_PARAMS_INVALID");
            serde_json::from_value(params).map(Self::Standalone)
        } else if method == STANDALONE_CHECK_METHOD {
            ensure!(params.is_object(), "THREAD_WORKSPACE_LOOKUP_PARAMS_INVALID");
            serde_json::from_value(params).map(Self::Check)
        } else {
            serde_json::from_value(params).map(Self::Workspace)
        }
        .map_err(|_| anyhow::anyhow!("THREAD_WORKSPACE_LOOKUP_PARAMS_INVALID"))
    }

    fn run(
        self,
        profile: &mut ProfileWorkspaceLookup,
        cancellation: &CancellationToken,
    ) -> Result<Value> {
        match self {
            Self::Workspace(params) => {
                Ok(serde_json::to_value(profile.lookup(params, cancellation)?)?)
            }
            Self::Standalone(params) => Ok(serde_json::to_value(
                profile.standalone(params, cancellation)?,
            )?),
            Self::Check(params) => Ok(serde_json::to_value(
                profile.check_standalone(params, cancellation)?,
            )?),
        }
    }
}

impl std::fmt::Debug for WorkspaceLookupHost {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("WorkspaceLookupHost")
            .finish_non_exhaustive()
    }
}
impl Drop for CancelRead {
    fn drop(&mut self) {
        self.0.cancel();
    }
}
impl WorkspaceLookupHost {
    async fn read(&mut self, profile: &Path, request: ProfileRead) -> Result<Value> {
        ensure!(
            !self.cancel.is_cancelled(),
            "THREAD_WORKSPACE_LOOKUP_CLOSED"
        );
        if let Some(original) = &self.profile {
            ensure!(
                original == profile,
                "THREAD_WORKSPACE_LOOKUP_PROFILE_CHANGED"
            );
        } else {
            self.profile = Some(profile.to_owned());
        }
        while self.jobs.try_join_next().is_some() {}
        ensure!(self.jobs.len() < 2, "THREAD_WORKSPACE_LOOKUP_BUSY");
        let profile = profile.to_owned();
        let processor = self.processor.clone();
        let cancellation = self.cancel.child_token();
        let _request = CancelRead(cancellation.clone());
        let (send, receive) = tokio::sync::oneshot::channel();
        self.jobs.spawn_blocking(move || {
            let result = (|| {
                ensure!(
                    !cancellation.is_cancelled(),
                    "THREAD_WORKSPACE_LOOKUP_CANCELLED"
                );
                let mut processor = processor
                    .lock()
                    .map_err(|_| anyhow::anyhow!("THREAD_WORKSPACE_LOOKUP_STATE_UNAVAILABLE"))?;
                if processor.is_none() {
                    *processor = Some(
                        ProfileWorkspaceLookup::capture(&profile)
                            .context("THREAD_WORKSPACE_LOOKUP_PROFILE_CAPTURE")?,
                    );
                }
                request
                    .run(processor.as_mut().unwrap(), &cancellation)
                    .context("THREAD_WORKSPACE_LOOKUP_STORAGE_READ")
            })();
            let _ = send.send(result);
        });
        receive
            .await
            .context("THREAD_WORKSPACE_LOOKUP_WORKER_UNAVAILABLE")?
    }
    pub(super) async fn shutdown(&mut self) {
        self.cancel.cancel();
        // A started blocking reader cannot be aborted. The original host drains
        // its bounded work before releasing this connection's profile handles.
        while self.jobs.join_next().await.is_some() {}
        if let Ok(mut processor) = self.processor.lock() {
            *processor = None;
        }
    }
}
impl Drop for WorkspaceLookupHost {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.jobs.abort_all();
    }
}

pub(super) async fn dispatch(
    method: &str,
    id: Value,
    params: Value,
    workspace_engine: &kcoder_engine::QueryEngine,
    factory: &super::AppServerEngineFactory,
    outbound: &tokio::sync::mpsc::Sender<serde_json::Value>,
    state: &mut super::ConnectionState,
) -> Result<()> {
    let standalone = method == STANDALONE_METHOD;
    let check = method == STANDALONE_CHECK_METHOD;
    if check && (!state.thread_standalone_check_v1 || id.is_null()) {
        super::send(
            outbound,
            super::error_response(
                id,
                -32602,
                "threadStandaloneCheckV1 negotiation and a request ID are required",
            ),
        )
        .await?;
        return Ok(());
    }
    if standalone && !state.thread_standalone_index_v1 {
        super::send(
            outbound,
            super::error_response(
                id,
                -32602,
                "threadStandaloneIndexV1 negotiation is required",
            ),
        )
        .await?;
        return Ok(());
    }
    if standalone
        && params
            .get("searchQuery")
            .is_some_and(|query| !query.is_null())
        && !state.thread_standalone_search_v1
    {
        super::send(
            outbound,
            super::error_response(
                id,
                -32602,
                "threadStandaloneSearchV1 negotiation is required",
            ),
        )
        .await?;
        return Ok(());
    }
    let result = async {
        let request = ProfileRead::parse(method, params)?;
        // This is the startup loader's original profile, not a settings writer,
        // explicit read-only overlay, tool child source or request-provided path.
        ensure!(
            factory.peer_message_history_directory().is_some(),
            "THREAD_WORKSPACE_LOOKUP_HISTORY_UNAVAILABLE"
        );
        let paths = factory
            .profile_paths()
            .context("THREAD_WORKSPACE_LOOKUP_FACTORY_PATHS")?;
        let profile = kcoder_thread_metadata::workspace_lookup::original_profile_root(&paths)?;
        let check_origin = || -> Result<()> {
            if check {
                ensure!(
                    super::thread_metadata::standalone_profile(workspace_engine)? == profile,
                    "THREAD_WORKSPACE_LOOKUP_PROFILE_CHANGED"
                );
            }
            Ok(())
        };
        check_origin()?;
        let result = state.workspace_lookup.read(profile, request).await?;
        check_origin()?;
        ensure!(
            serde_json::to_vec(&result)?.len() <= 512 * 1024,
            "THREAD_WORKSPACE_LOOKUP_OUTPUT_LIMIT"
        );
        Ok::<_, anyhow::Error>(result)
    }
    .await;
    match result {
        Ok(result) => {
            super::send(outbound, super::success_response(id, result)).await?;
        }
        Err(error) => {
            let code = if error.to_string() == "THREAD_WORKSPACE_LOOKUP_PARAMS_INVALID" {
                -32602
            } else {
                -32057
            };
            // Only a fixed diagnostic class crosses this boundary, never paths or OS text.
            let reason = match error.to_string().as_str() {
                "THREAD_WORKSPACE_LOOKUP_FACTORY_PATHS" => "factory_paths",
                "THREAD_WORKSPACE_LOOKUP_PROFILE_CAPTURE" => "profile_capture",
                "THREAD_WORKSPACE_LOOKUP_STORAGE_READ" => "storage_read",
                "THREAD_WORKSPACE_LOOKUP_HISTORY_UNAVAILABLE" => "history_unavailable",
                "THREAD_WORKSPACE_LOOKUP_PROFILE_UNAVAILABLE" => "profile_unavailable",
                "THREAD_WORKSPACE_LOOKUP_PROFILE_CHANGED" => "profile_changed",
                "THREAD_WORKSPACE_LOOKUP_CURSOR_STALE" => "cursor_stale",
                "THREAD_WORKSPACE_LOOKUP_PARAMS_INVALID" => "params_invalid",
                _ => "metadata_unavailable",
            };
            tracing::debug!(code = reason, "Native workspace lookup refused");
            super::send(
                outbound,
                super::error_response(
                    id,
                    code,
                    if check {
                        "THREAD_STANDALONE_CHECK_UNAVAILABLE"
                    } else if standalone {
                        "THREAD_STANDALONE_LIST_UNAVAILABLE"
                    } else {
                        "THREAD_WORKSPACE_LOOKUP_UNAVAILABLE"
                    },
                ),
            )
            .await?;
        }
    }
    Ok(())
}
