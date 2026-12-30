//! Re-admit interrupted jobs on a new local app-server connection.
use super::{engine_factory::AppServerEngineFactory, knowledge_job_runner, knowledge_requests};
use anyhow::Result;
use futures::StreamExt;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

pub(in crate::app_server) async fn resume_local_jobs(
    path: PathBuf,
    factory: AppServerEngineFactory,
) -> Result<()> {
    if super::knowledge_worker::is_remote()
        || kcoder_native_scope::NativeIntegrationContext::organization_launch_required()?
        || !path
            .parent()
            .is_some_and(|profile| profile.join("knowledge/state.sqlite").is_file())
        || !knowledge_requests::organization_enabled(&path)?
    {
        return Ok(());
    }
    let candidates = {
        let (catalog, scope) = knowledge_requests::open_catalog(&path)?;
        catalog.recovery_candidates(&scope)?
    };
    // Convert the whole snapshot to absolute deadlines before waiting. The
    // global execution slots limit model work, not the number of lease timers.
    let now = tokio::time::Instant::now();
    futures::stream::iter(candidates)
        .for_each_concurrent(None, |(library, job_id, delay)| {
            let factory = factory.clone();
            let path = &path;
            async move {
                if !delay.is_zero() {
                    tokio::time::sleep_until(now + delay + Duration::from_millis(50)).await;
                }
                if run_if_reclaimed(path, &library, &job_id, &factory)
                    .await
                    .is_err()
                {
                    tracing::warn!("Interrupted local Wiki job could not be resumed");
                }
            }
        })
        .await;
    Ok(())
}

async fn run_if_reclaimed(
    path: &Path,
    library: &str,
    job_id: &str,
    factory: &AppServerEngineFactory,
) -> Result<()> {
    let _slot = knowledge_job_runner::slots().acquire_owned().await?;
    if !knowledge_requests::organization_enabled(path)? {
        return Ok(());
    }
    let (lease, settings, model) = {
        let (mut catalog, scope) = knowledge_requests::open_catalog(path)?;
        let Some(lease) = catalog.claim_job(&scope, library, job_id)? else {
            return Ok(());
        };
        let purpose = catalog.read(&scope, library)?.purpose;
        let (settings, model) = match factory.knowledge_model() {
            Ok(prepared) => prepared,
            Err(_) => {
                catalog.stop_job_with_reason(
                    &scope,
                    library,
                    &lease,
                    "paused",
                    "provider_error",
                )?;
                return Ok(());
            }
        };
        if factory.knowledge_recipe(path, &settings, &model, &purpose)? != lease.job.recipe_key {
            catalog.stop_job_with_reason(
                &scope,
                library,
                &lease,
                "paused",
                "configuration_changed",
            )?;
            return Ok(());
        }
        (lease, settings, model)
    };
    let cancel = CancellationToken::new();
    knowledge_job_runner::run_claimed(
        path,
        library,
        lease,
        &model,
        settings.context_window_tokens.unwrap_or(32_768),
        &cancel,
    )
    .await
}
