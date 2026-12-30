//! Target-side Wiki catalog RPC. No client-supplied path, identity or model key.
use anyhow::{Result, ensure};
use kcoder_app_protocol::{knowledge_method as km, *};
use kcoder_knowledge::{KnowledgeCatalog, KnowledgeScope};
use serde_json::{Value, json};
use std::path::Path;

pub fn supports(method: &str) -> bool {
    matches!(
        method,
        km::IMAGE_IMPORT_LIST
            | km::IMAGE_IMPORT_CANCEL
            | km::FILE_CAPABILITIES
            | km::PAGE_LINKS
            | km::JOB_CANCEL
            | km::DEFAULT_READ
            | km::DEFAULT_SET
            | km::JOB_BUDGET
            | km::JOB_BUDGET_EXTEND
            | km::JOB_OVERVIEW
            | km::SOURCE_REMOVE
            | km::SOURCE_REMOVED
            | km::ARCHIVE
            | km::TRASH_LIST
            | km::TRASH_UPDATE
            | km::PURGE
            | km::REINDEX
            | km::INSPECT
            | km::UPDATE
            | km::PAGE_EDIT
            | km::PAGE_HISTORY
            | km::PAGE_RESTORE
            | km::REVIEW_READ
            | km::REVIEW_PAGE
            | km::REVIEW_DECIDE
            | km::CITATION_RESOLVE
            | km::JOB_LIST
            | km::JOB_GET
            | km::JOB_PAUSE
            | km::JOB_PAUSE_ALL
            | km::STATUS
            | km::CONFIGURE
            | km::LIST
            | km::CREATE
            | km::READ
            | km::SEARCH
            | km::IMPORT_TEXT
            | km::SOURCE_LIST
            | km::SOURCE_READ
            | km::PAGE_LIST
            | km::PAGE_READ
            | km::FINDINGS_LIST
            | km::FINDINGS_DECIDE
            | km::PENDING_LIST
            | km::CONFLICTS_LIST
            | km::CONFLICTS_DECIDE
    )
}

pub fn settings(path: &Path) -> Result<kcoder_config::KnowledgeSettings> {
    let document = kcoder_config::read_settings_file(path)?;
    Ok(serde_json::from_value(
        document
            .get("knowledge")
            .cloned()
            .unwrap_or_else(|| json!({})),
    )?)
}
pub fn enabled(path: &Path) -> Result<bool> {
    Ok(settings(path)?.is_available())
}
pub fn organization_enabled(path: &Path) -> Result<bool> {
    Ok(settings(path)?.can_organize())
}
fn status(path: &Path) -> Result<Value> {
    let settings = settings(path)?;
    Ok(json!(KnowledgeStatusResult {
        enabled: settings.is_available(),
        retrieval_enabled: settings.can_retrieve(),
        organization_enabled: settings.can_organize()
    }))
}

pub fn request(path: &Path, method: &str, params: Value) -> Result<Value> {
    if matches!(method, km::IMAGE_IMPORT_LIST | km::IMAGE_IMPORT_CANCEL) {
        if !path
            .parent()
            .is_some_and(|root| root.join("knowledge/state.sqlite").is_file())
        {
            ensure!(method == km::IMAGE_IMPORT_LIST, "image import not found");
            let _: KnowledgeImageImportListParams = serde_json::from_value(params)?;
            return Ok(serde_json::to_value(KnowledgeImageImportListResult {
                supported: true,
                items: Vec::new(),
                next_after_id: None,
            })?);
        }
        let (mut store, scope) = open_catalog(path)?;
        return match method {
            km::IMAGE_IMPORT_LIST => {
                let p: KnowledgeImageImportListParams = serde_json::from_value(params)?;
                let items =
                    store.list_image_imports(&scope, &p.library_id, p.after_id.as_deref())?;
                let next_after_id =
                    (items.len() == 100).then(|| items.last().expect("full page").id.clone());
                Ok(serde_json::to_value(KnowledgeImageImportListResult {
                    supported: true,
                    items,
                    next_after_id,
                })?)
            }
            _ => {
                let p: KnowledgeImageImportParams = serde_json::from_value(params)?;
                ensure!(
                    p.additional_call_budget == 0,
                    "cancel cannot authorize model calls"
                );
                store.cancel_image_import(&scope, &p.library_id, &p.import_id)?;
                Ok(serde_json::to_value(store.read_image_import(
                    &scope,
                    &p.library_id,
                    &p.import_id,
                )?)?)
            }
        };
    }
    if method == km::FILE_CAPABILITIES {
        let _: KnowledgeStatusParams = serde_json::from_value(params)?;
        let items = serde_json::from_value(serde_json::to_value(
            kcoder_tools::wiki_document::runtime_file_capabilities(),
        )?)?;
        return Ok(serde_json::to_value(KnowledgeFileCapabilitiesResult {
            supported: true,
            items,
            batch_max_files: 10,
            batch_max_bytes: 128 * 1024 * 1024,
        })?);
    }
    if method == km::JOB_PAUSE_ALL {
        let _: KnowledgePauseAllParams = serde_json::from_value(params)?;
        let paused_jobs = if path
            .parent()
            .is_some_and(|root| root.join("knowledge/state.sqlite").is_file())
        {
            let (mut store, scope) = open_catalog(path)?;
            store.pause_all_jobs(&scope)?
        } else {
            0
        };
        return Ok(json!(KnowledgePauseAllResult { paused_jobs }));
    }
    if method == km::STATUS {
        let _: KnowledgeStatusParams = serde_json::from_value(params)?;
        return status(path);
    }
    if method == km::CONFIGURE {
        let input: KnowledgeConfigureParams = serde_json::from_value(params)?;
        ensure!(
            input.enabled.is_some()
                || input.retrieval_enabled.is_some()
                || input.organization_enabled.is_some(),
            "provide a Wiki switch"
        );
        ensure!(
            input.enabled.is_none()
                || (input.retrieval_enabled.is_none() && input.organization_enabled.is_none()),
            "set either legacy enabled or individual switches"
        );
        let mut pause = false;
        kcoder_config::update_settings_file(path, |document| {
            let mut settings: kcoder_config::KnowledgeSettings = serde_json::from_value(
                document
                    .get("knowledge")
                    .cloned()
                    .unwrap_or_else(|| json!({})),
            )?;
            if let Some(value) = input.enabled {
                settings.set_both(value);
            }
            if let Some(value) = input.retrieval_enabled {
                settings.retrieval_enabled = Some(value);
            }
            if let Some(value) = input.organization_enabled {
                settings.organization_enabled = Some(value);
            }
            let retrieval = settings.can_retrieve();
            let organization = settings.can_organize();
            settings.enabled = retrieval || organization;
            settings.retrieval_enabled = Some(retrieval);
            settings.organization_enabled = Some(organization);
            pause = !organization;
            document["knowledge"] = serde_json::to_value(settings)?;
            Ok(())
        })?;
        if pause
            && path
                .parent()
                .is_some_and(|root| root.join("knowledge/state.sqlite").is_file())
        {
            let (mut store, scope) = open_catalog(path)?;
            store.pause_all_jobs(&scope)?;
            store.pause_image_imports(&scope)?;
        }
        return status(path);
    }
    ensure!(supports(method), "unknown knowledge operation");
    // The switch is authoritative on the execution target. Disabled operations
    // must not even materialize the catalog or trigger model/index work.
    ensure!(enabled(path)?, "Wiki is disabled");
    if method == km::SEARCH {
        ensure!(settings(path)?.can_retrieve(), "Wiki retrieval is disabled");
    }
    if matches!(
        method,
        km::UPDATE
            | km::PAGE_EDIT
            | km::PAGE_RESTORE
            | km::REVIEW_DECIDE
            | km::SOURCE_REMOVE
            | km::REINDEX
            | km::JOB_BUDGET_EXTEND
    ) {
        ensure!(organization_enabled(path)?, "Wiki organization is disabled");
    }

    let (mut store, scope) = open_catalog(path)?;
    Ok(match method {
        km::PAGE_LINKS => {
            let p: KnowledgePageLinksParams = serde_json::from_value(params)?;
            json!(store.page_links(&scope, &p.library_id, &p.page_id, 20)?)
        }

        km::JOB_CANCEL => {
            let p: KnowledgeJobParams = serde_json::from_value(params)?;
            store.cancel_job(&scope, &p.library_id, &p.job_id)?;
            json!(store.read_job(&scope, &p.library_id, &p.job_id)?)
        }

        km::DEFAULT_READ => {
            let _: KnowledgeStatusParams = serde_json::from_value(params)?;
            match store.resolve_library(&scope, None, None)? {
                kcoder_knowledge::LibrarySelection::Selected(library) => {
                    json!({"libraryId":library.id})
                }
                _ => json!({"libraryId":null}),
            }
        }
        km::DEFAULT_SET => {
            let p: KnowledgeReadParams = serde_json::from_value(params)?;
            store.set_default_library(&scope, &p.library_id)?;
            json!({"libraryId":p.library_id})
        }

        km::JOB_BUDGET => {
            let p: KnowledgeJobParams = serde_json::from_value(params)?;
            json!(store.budget_read(&scope, &p.library_id, &p.job_id)?)
        }
        km::JOB_BUDGET_EXTEND => {
            let p: KnowledgeBudgetExtendParams = serde_json::from_value(params)?;
            json!(store.budget_extend(
                &scope,
                &p.library_id,
                &p.job_id,
                p.expected_limit,
                p.new_limit
            )?)
        }

        km::JOB_OVERVIEW => {
            let p: KnowledgeJobOverviewParams = serde_json::from_value(params)?;
            json!(store.job_overview_page(
                &scope,
                &p.library_id,
                p.cursor.as_deref(),
                p.limit.unwrap_or(16)
            )?)
        }

        km::SOURCE_REMOVE => {
            let p: KnowledgeSourceRemoveParams = serde_json::from_value(params)?;
            json!(store.set_source_removed(
                &scope,
                &p.library_id,
                &p.source_id,
                &p.expected_revision,
                p.removed
            )?)
        }
        km::SOURCE_REMOVED => {
            let p: KnowledgeContentsParams = serde_json::from_value(params)?;
            let items = store.list_removed_sources(
                &scope,
                &p.library_id,
                p.after_id.as_deref(),
                p.limit,
            )?;
            let next = (items.len() == p.limit)
                .then(|| items.last().map(|item| item.source_id.clone()))
                .flatten();
            let items = items
                .into_iter()
                .map(|source| -> Result<Value> {
                    let extraction = store.source_extraction(
                        &scope,
                        &p.library_id,
                        &source.source_id,
                        &source.revision_id,
                    )?;
                    let mut value = serde_json::to_value(source)?;
                    if let Some(extraction) = extraction {
                        value["extraction"] = extraction;
                    }
                    Ok(value)
                })
                .collect::<Result<Vec<_>>>()?;
            json!({"items":items,"nextAfterId":next})
        }

        km::ARCHIVE => {
            let p: KnowledgeArchiveParams = serde_json::from_value(params)?;
            json!(store.set_archived(&scope, &p.library_id, p.expected_revision, p.archived)?)
        }
        km::TRASH_LIST => {
            let input: KnowledgeListParams = serde_json::from_value(params)?;
            let items = store.list_trash(&scope, input.after_id.as_deref(), input.limit)?;
            let next_after_id = (items.len() == input.limit)
                .then(|| items.last().map(|item| item.id.clone()))
                .flatten();
            json!(KnowledgeListResult {
                items,
                next_after_id
            })
        }
        km::TRASH_UPDATE => {
            let input: KnowledgeTrashUpdateParams = serde_json::from_value(params)?;
            json!(store.set_trashed(
                &scope,
                &input.library_id,
                input.expected_revision,
                input.trashed
            )?)
        }
        km::PURGE => {
            let input: KnowledgeLibraryPurgeParams = serde_json::from_value(params)?;
            store.purge_library(&scope, &input.library_id, input.expected_revision)?;
            json!({"deleted":true})
        }
        km::REINDEX => {
            let p: KnowledgeReadParams = serde_json::from_value(params)?;
            json!(store.rebuild_index(&scope, &p.library_id)?)
        }
        km::INSPECT => {
            let p: KnowledgeContentsParams = serde_json::from_value(params)?;
            json!(store.inspect_library(&scope, &p.library_id, p.after_id.as_deref(), p.limit)?)
        }
        km::UPDATE => {
            let p: KnowledgeLibraryUpdateParams = serde_json::from_value(params)?;
            json!(store.update_library(
                &scope,
                &p.library_id,
                p.expected_revision,
                &p.name,
                &p.purpose
            )?)
        }
        km::PAGE_EDIT => {
            let p: KnowledgePageEditParams = serde_json::from_value(params)?;
            json!(store.edit_page(
                &scope,
                &p.library_id,
                &p.page_id,
                &p.expected_revision,
                &p.idempotency_key,
                &p.title,
                &p.markdown
            )?)
        }
        km::PAGE_HISTORY => {
            let p: KnowledgePageHistoryParams = serde_json::from_value(params)?;
            let items = store.page_history(
                &scope,
                &p.library_id,
                &p.page_id,
                p.before_sequence,
                p.limit,
            )?;
            let next = (items.len() == p.limit)
                .then(|| items.last().map(|v| v.sequence))
                .flatten();
            json!({"items":items,"nextBeforeSequence":next})
        }
        km::PAGE_RESTORE => {
            let p: KnowledgePageRestoreParams = serde_json::from_value(params)?;
            json!(store.restore_page(
                &scope,
                &p.library_id,
                &p.page_id,
                &p.expected_revision,
                &p.revision_id,
                &p.idempotency_key
            )?)
        }
        km::REVIEW_READ => {
            let input: KnowledgeJobParams = serde_json::from_value(params)?;
            json!(store.pending_review(&scope, &input.library_id, &input.job_id)?)
        }
        km::REVIEW_PAGE => {
            let input: KnowledgeReviewPageParams = serde_json::from_value(params)?;
            json!(store.review_excerpt(
                &scope,
                &input.library_id,
                &input.job_id,
                &input.token,
                &input.page_id,
                input.offset
            )?)
        }
        km::REVIEW_DECIDE => {
            let input: KnowledgeReviewDecisionParams = serde_json::from_value(params)?;
            json!(store.decide_review(
                &scope,
                &input.library_id,
                &input.job_id,
                &input.token,
                input.decision == KnowledgeReviewDecision::Accept
            )?)
        }
        km::CITATION_RESOLVE => {
            let input: KnowledgeCitationParams = serde_json::from_value(params)?;
            let (source, chunk) = store.resolve_citation(
                &scope,
                &input.library_id,
                &input.source_id,
                &input.revision_id,
                &input.chunk_id,
            )?;
            json!({"source":source,"chunk":chunk})
        }
        km::JOB_LIST => {
            let input: KnowledgeContentsParams = serde_json::from_value(params)?;
            let items = store.list_jobs(
                &scope,
                &input.library_id,
                input.after_id.as_deref(),
                input.limit,
            )?;
            let next = (items.len() == input.limit)
                .then(|| items.last().map(|i| i.id.clone()))
                .flatten();
            json!({"items":items,"nextAfterId":next})
        }
        km::JOB_GET | km::JOB_PAUSE => {
            let input: KnowledgeJobParams = serde_json::from_value(params)?;
            if method == km::JOB_PAUSE {
                store.pause_job(&scope, &input.library_id, &input.job_id)?;
            }
            json!(store.read_job(&scope, &input.library_id, &input.job_id)?)
        }
        km::LIST => {
            let input: KnowledgeListParams = serde_json::from_value(params)?;
            let items = store.list(&scope, input.after_id.as_deref(), input.limit)?;
            let next_after_id = (items.len() == input.limit)
                .then(|| items.last().map(|i| i.id.clone()))
                .flatten();
            json!(KnowledgeListResult {
                items,
                next_after_id
            })
        }
        km::CREATE => {
            let input: KnowledgeCreateParams = serde_json::from_value(params)?;
            json!(store.create(&scope, &input.idempotency_key, &input.name, &input.purpose)?)
        }
        km::READ => {
            let input: KnowledgeReadParams = serde_json::from_value(params)?;
            json!(store.read(&scope, &input.library_id)?)
        }
        km::SEARCH => {
            let input: KnowledgeSearchParams = serde_json::from_value(params)?;
            json!({"items":store.search(&scope,&input.library_id,&input.query,input.limit)?})
        }
        km::IMPORT_TEXT => {
            let input: KnowledgeImportTextParams = serde_json::from_value(params)?;
            ensure!(
                input.text.len() <= 256 * 1024,
                "inline import is limited to 256 KiB; use attachment upload for larger sources"
            );
            json!(store.import_text(
                &scope,
                &input.library_id,
                &input.idempotency_key,
                &input.title,
                &input.text
            )?)
        }
        km::SOURCE_LIST => {
            let input: KnowledgeContentsParams = serde_json::from_value(params)?;
            let items = store.list_sources(
                &scope,
                &input.library_id,
                input.after_id.as_deref(),
                input.limit,
            )?;
            let next = (items.len() == input.limit)
                .then(|| items.last().map(|i| i.source_id.clone()))
                .flatten();
            let items = items
                .into_iter()
                .map(|source| -> Result<Value> {
                    let extraction = store.source_extraction(
                        &scope,
                        &input.library_id,
                        &source.source_id,
                        &source.revision_id,
                    )?;
                    let mut value = serde_json::to_value(source)?;
                    if let Some(extraction) = extraction {
                        value["extraction"] = extraction;
                    }
                    Ok(value)
                })
                .collect::<Result<Vec<_>>>()?;
            json!({"items":items,"nextAfterId":next})
        }
        km::SOURCE_READ => {
            let input: KnowledgeSourceReadParams = serde_json::from_value(params)?;
            ensure!(
                (1..=16).contains(&input.limit),
                "source read limit must be 1..16"
            );
            let items = store.source_chunks(
                &scope,
                &input.library_id,
                &input.source_id,
                &input.revision_id,
                input.after_chunk,
                input.limit,
            )?;
            let next = (items.len() == input.limit)
                .then(|| items.last().map(|i| i.ordinal))
                .flatten();
            json!({"items":items,"nextAfterChunk":next,"extraction":store.source_extraction(&scope,&input.library_id,&input.source_id,&input.revision_id)?})
        }
        km::PAGE_LIST => {
            let input: KnowledgeContentsParams = serde_json::from_value(params)?;
            let items = store.list_pages(
                &scope,
                &input.library_id,
                input.after_id.as_deref(),
                input.limit,
            )?;
            let next = (items.len() == input.limit)
                .then(|| items.last().map(|i| i.page_id.clone()))
                .flatten();
            json!({"items":items,"nextAfterId":next})
        }
        km::PAGE_READ => {
            let input: KnowledgePageReadParams = serde_json::from_value(params)?;
            let page = store.read_page(
                &scope,
                &input.library_id,
                &input.page_id,
                input.revision_id.as_deref(),
            )?;
            let verification = store.page_verification(
                &scope,
                &input.library_id,
                &input.page_id,
                &page.revision_id,
            )?;
            let mut value = json!(page);
            value["verification"] = json!(verification);
            value
        }
        km::FINDINGS_LIST => {
            let input: kcoder_app_protocol::WikiFindingsListParams =
                serde_json::from_value(params)?;
            let (items, next_after_id) = store.list_findings(
                &scope,
                &input.library_id,
                input.page_id.as_deref(),
                input.job_id.as_deref(),
                input.include_decided,
                input.after_id.as_deref(),
                input.limit,
            )?;
            json!(kcoder_app_protocol::WikiFindingsListResult {
                items,
                next_after_id
            })
        }
        km::FINDINGS_DECIDE => {
            let input: kcoder_app_protocol::WikiFindingDecideParams =
                serde_json::from_value(params)?;
            json!(store.decide_finding(
                &scope,
                &input.library_id,
                &input.finding_id,
                &input.expected_revision,
                input.decision == kcoder_app_protocol::WikiFindingDecision::Confirm,
                &input.idempotency_key,
            )?)
        }
        km::PENDING_LIST => {
            let input: kcoder_app_protocol::WikiPendingListParams = serde_json::from_value(params)?;
            let (items, next_after_id) = store.list_pending(
                &scope,
                &input.library_id,
                input.source_id.as_deref(),
                input.include_closed,
                input.after_id.as_deref(),
                input.limit,
            )?;
            json!(kcoder_app_protocol::WikiPendingListResult {
                items,
                next_after_id
            })
        }
        km::CONFLICTS_LIST => {
            let input: kcoder_app_protocol::WikiConflictsListParams =
                serde_json::from_value(params)?;
            ensure!(
                (1..=kcoder_knowledge::MAX_CONFLICT_LIST).contains(&input.limit),
                "conflict limit must be 1..{}",
                kcoder_knowledge::MAX_CONFLICT_LIST
            );
            let mut items = match &input.page_id {
                Some(page) => {
                    store.page_conflicts(&scope, &input.library_id, page, input.include_closed)?
                }
                None => store.open_conflicts(&scope, &input.library_id, input.limit)?,
            };
            items.truncate(input.limit);
            json!(kcoder_app_protocol::WikiConflictsListResult { items })
        }
        km::CONFLICTS_DECIDE => {
            let input: kcoder_app_protocol::WikiConflictDecideParams =
                serde_json::from_value(params)?;
            json!(store.decide_conflict(
                &scope,
                &input.library_id,
                &input.conflict_id,
                &input.expected_revision,
                match input.decision {
                    kcoder_app_protocol::WikiConflictDecision::Resolve => {
                        kcoder_types::wiki_findings::WikiConflictDecisionKind::Resolved
                    }
                    kcoder_app_protocol::WikiConflictDecision::Dismiss => {
                        kcoder_types::wiki_findings::WikiConflictDecisionKind::Dismissed
                    }
                },
                &input.idempotency_key,
            )?)
        }
        _ => unreachable!("supported method dispatched above"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn evidence_import_respects_independent_switches() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("settings.json");
        for (index, (retrieval, organization)) in
            [(false, false), (true, false), (false, true), (true, true)]
                .into_iter()
                .enumerate()
        {
            std::fs::write(
                &path,
                serde_json::to_vec(&json!({"knowledge":{
                    "retrieval_enabled":retrieval,"organization_enabled":organization
                }}))?,
            )?;
            let library = request(
                &path,
                km::CREATE,
                json!({
                    "idempotencyKey":format!("create-{index}"),"name":format!("Evidence {index}")
                }),
            );
            if !retrieval && !organization {
                assert!(library.is_err());
                assert!(!root.path().join("knowledge").exists());
                assert!(request(&path,km::IMPORT_TEXT, json!({
                    "libraryId":"unknown","idempotencyKey":"text","title":"Source","text":"Original"
                })).is_err());
                continue;
            }
            let library = library?;
            let input = json!({"libraryId":library["id"],"idempotencyKey":"text","title":"Source","text":"Text with evidence"});
            let source = request(&path, km::IMPORT_TEXT, input.clone())?;
            assert_eq!(request(&path, km::IMPORT_TEXT, input)?, source);
            assert_eq!(
                request(&path, km::JOB_OVERVIEW, json!({"libraryId":library["id"]}))?["items"],
                json!([])
            );
            let search = request(
                &path,
                km::SEARCH,
                json!({"libraryId":library["id"],"query":"evidence"}),
            );
            if retrieval {
                assert!(!search?["items"].as_array().unwrap().is_empty());
            } else {
                assert!(search.is_err());
            }
        }
        Ok(())
    }

    #[test]
    fn switch_is_target_authoritative_and_disabled_calls_have_no_catalog_side_effects() -> Result<()>
    {
        let dir = tempfile::tempdir()?;
        let settings = dir.path().join("settings.json");
        std::fs::write(&settings, "{}")?;
        assert_eq!(request(&settings, km::STATUS, json!({}))?["enabled"], false);
        assert_eq!(
            request(&settings, km::JOB_PAUSE_ALL, json!({}))?["pausedJobs"],
            0
        );
        assert!(request(&settings, km::JOB_PAUSE_ALL, json!({"principal":"other"})).is_err());
        assert!(request(&settings, km::LIST, json!({})).is_err());
        assert!(!dir.path().join("knowledge").exists());
        request(&settings, km::CONFIGURE, json!({"enabled":true}))?;
        let library = request(
            &settings,
            km::CREATE,
            json!({"idempotencyKey":"create","name":"Wiki"}),
        )?;
        let source = request(
            &settings,
            km::IMPORT_TEXT,
            json!({"libraryId":library["id"],"idempotencyKey":"source","title":"资料","text":"原始内容"}),
        )?;
        let content = request(
            &settings,
            km::SOURCE_READ,
            json!({"libraryId":library["id"],"sourceId":source["sourceId"],"revisionId":source["revisionId"]}),
        )?;
        assert_eq!(content["items"][0]["text"], "原始内容");
        let (mut store, scope) = open_catalog(&settings)?;
        let pending = store.enqueue_ingest(
            &scope,
            library["id"].as_str().unwrap(),
            "pause-fixture",
            source["sourceId"].as_str().unwrap(),
            source["revisionId"].as_str().unwrap(),
            "fixture",
            "zh",
        )?;
        assert_eq!(
            request(&settings, km::JOB_PAUSE_ALL, json!({}))?["pausedJobs"],
            1
        );
        assert_eq!(
            store
                .read_job(&scope, library["id"].as_str().unwrap(), &pending.id)?
                .status,
            "paused"
        );
        assert!(enabled(&settings)?);
        request(&settings, km::CONFIGURE, json!({"enabled":false}))?;
        assert!(request(&settings, km::READ, json!({"libraryId":library["id"]})).is_err());
        request(&settings, km::CONFIGURE, json!({"enabled":true}))?;
        assert_eq!(
            request(&settings, km::LIST, json!({}))?["items"][0]["id"],
            library["id"]
        );
        assert!(
            request(
                &settings,
                km::CREATE,
                json!({"idempotencyKey":"other","name":"Wiki","owner":"victim"})
            )
            .is_err()
        );
        Ok(())
    }
}

pub fn open_catalog(path: &Path) -> Result<(KnowledgeCatalog, KnowledgeScope)> {
    let (profile, scope) = catalog_scope_for_profile(path)?;
    let root = profile.join("knowledge");
    kcoder_config::PrivateDirectory::open_or_create(&root)?;
    let store = KnowledgeCatalog::open(&root.join("state.sqlite"))?;
    Ok((store, scope))
}

/// Existing authenticated host identity only; this getter creates no catalog or objects.
pub use crate::publication_reader::catalog_scope_for_profile;

#[cfg(test)]
mod independent_modes {
    use super::*;
    #[test]
    fn legacy_scope_observation_does_not_initialize_a_catalog() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let before = std::fs::read_dir(temp.path())?.count();
        let (profile, _scope) = catalog_scope_for_profile(&temp.path().join("settings.json"))?;
        assert_eq!(profile, temp.path().canonicalize()?);
        assert_eq!(std::fs::read_dir(temp.path())?.count(), before);
        assert!(!profile.join("knowledge").exists());
        Ok(())
    }
    #[test]
    fn retrieval_and_organization_are_independent_and_only_organization_off_pauses() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("settings.json");
        std::fs::write(&path, "{}")?;
        let status = request(&path, km::CONFIGURE, json!({"organizationEnabled":true}))?;
        assert_eq!(status["retrievalEnabled"], false);
        let library = request(
            &path,
            km::CREATE,
            json!({"name":"Wiki","idempotencyKey":"create"}),
        )?;
        let id = library["id"].as_str().unwrap();
        let source = request(
            &path,
            km::IMPORT_TEXT,
            json!({"libraryId":id,"idempotencyKey":"source","title":"Source","text":"Evidence"}),
        )?;
        let (mut store, scope) = open_catalog(&path)?;
        let job = store.enqueue_ingest(
            &scope,
            id,
            "job",
            source["sourceId"].as_str().unwrap(),
            source["revisionId"].as_str().unwrap(),
            "recipe",
            "en",
        )?;
        request(&path, km::CONFIGURE, json!({"retrievalEnabled":false}))?;
        assert_eq!(store.read_job(&scope, id, &job.id)?.status, "queued");
        assert!(
            request(
                &path,
                km::SEARCH,
                json!({"libraryId":id,"query":"Evidence"})
            )
            .is_err()
        );
        request(&path, km::CONFIGURE, json!({"retrievalEnabled":true}))?;
        request(&path, km::CONFIGURE, json!({"organizationEnabled":false}))?;
        assert_eq!(store.read_job(&scope, id, &job.id)?.status, "paused");
        assert!(
            !request(
                &path,
                km::SEARCH,
                json!({"libraryId":id,"query":"Evidence"})
            )?["items"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        let imported = request(
            &path,
            km::IMPORT_TEXT,
            json!({"libraryId":id,"idempotencyKey":"source-only","title":"Source only","text":"Available for retrieval"}),
        )?;
        assert_ne!(imported["sourceId"], source["sourceId"]);
        let jobs = store.job_overview(&scope, id)?;
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].id, job.id);
        assert_eq!(jobs[0].status, "paused");
        request(&path, km::CONFIGURE, json!({"organizationEnabled":true}))?;
        assert_eq!(store.read_job(&scope, id, &job.id)?.status, "paused");
        Ok(())
    }
}

#[cfg(test)]
mod extraction_assembly_tests {
    use super::*;
    #[test]
    fn source_read_and_removed_list_keep_exact_revision_report() -> Result<()> {
        let root = tempfile::tempdir()?;
        let profile = root.path().join("settings.json");
        std::fs::write(&profile, r#"{"knowledge":{"enabled":true}}"#)?;
        let (mut store, scope) = open_catalog(&profile)?;
        let library = store.create(&scope, "create", "Reports", "")?;
        let chunk = kcoder_knowledge::SourceChunk {
            chunk_id: "chunk-1".into(),
            ordinal: 1,
            text: "body".into(),
            first_line: 1,
            last_line: 1,
            page: None,
        };
        let report = json!({"format":"text","textBytes":4,"chunkCount":1,"warnings":[]});
        let source = store.import_extracted_with_report(
            &scope,
            &library.id,
            "source",
            "text.txt",
            b"body",
            "text",
            vec![chunk],
            &report,
        )?;
        drop(store);
        let read = request(
            &profile,
            km::SOURCE_READ,
            json!({"libraryId":library.id,"sourceId":source.source_id,"revisionId":source.revision_id}),
        )?;
        assert_eq!(read["extraction"], report);
        request(
            &profile,
            km::SOURCE_REMOVE,
            json!({"libraryId":library.id,"sourceId":source.source_id,"expectedRevision":source.revision_id,"removed":true}),
        )?;
        let removed = request(
            &profile,
            km::SOURCE_REMOVED,
            json!({"libraryId":library.id}),
        )?;
        assert_eq!(removed["items"][0]["extraction"], report);
        assert_eq!(removed["items"][0]["revisionId"], source.revision_id);
        Ok(())
    }
}

#[cfg(test)]
mod job_overview_paging_tests {
    use super::*;
    #[test]
    fn overview_rpc_defaults_to_sixteen_and_accepts_cursor_without_client_authority() -> Result<()>
    {
        let root = tempfile::tempdir()?;
        let path = root.path().join("settings.json");
        std::fs::write(&path, r#"{"knowledge":{"enabled":true}}"#)?;
        let (mut store, scope) = open_catalog(&path)?;
        let library = store.create(&scope, "create", "Wiki", "")?;
        let source = store.import_text(
            &scope,
            &library.id,
            "source",
            "Actual source title",
            "Evidence",
        )?;
        for index in 0..20 {
            store.enqueue_ingest(
                &scope,
                &library.id,
                &format!("job-{index}"),
                &source.source_id,
                &source.revision_id,
                "recipe",
                "en",
            )?;
        }
        let first = request(&path, km::JOB_OVERVIEW, json!({"libraryId":library.id}))?;
        assert_eq!(first["items"].as_array().unwrap().len(), 16);
        assert_eq!(first["items"][0]["sourceTitle"], "Actual source title");
        let second = request(
            &path,
            km::JOB_OVERVIEW,
            json!({"libraryId":library.id,"cursor":first["nextCursor"],"limit":16}),
        )?;
        assert_eq!(second["items"].as_array().unwrap().len(), 4);
        assert!(second["nextCursor"].is_null());
        assert!(
            request(
                &path,
                km::JOB_OVERVIEW,
                json!({"libraryId":library.id,"owner":"foreign"})
            )
            .is_err()
        );
        Ok(())
    }
}

#[cfg(test)]
mod conflict_rpc_tests {
    use super::*;
    #[test]
    fn conflict_rpc_lists_page_metadata_and_rejects_unknown_decisions() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("settings.json");
        std::fs::write(&path, r#"{"knowledge":{"enabled":true}}"#)?;
        let (mut store, scope) = open_catalog(&path)?;
        let library = store.create(&scope, "create", "Wiki", "")?;
        let source = store.import_text(&scope, &library.id, "source", "Guide", "Evidence")?;
        let page_id = uuid::Uuid::new_v4().to_string();
        store.commit_generated_pages(
            &scope,
            &library.id,
            "commit",
            vec![kcoder_types::knowledge::KnowledgePageDraft {
                page_id: page_id.clone(),
                expected_revision: None,
                kind: kcoder_types::knowledge::KnowledgePageKind::Method,
                title: "Procedure".into(),
                markdown: "Evidence".into(),
                citations: vec![kcoder_types::knowledge::KnowledgeCitation {
                    source_id: source.source_id,
                    revision_id: source.revision_id,
                    chunk_id: "chunk-1".into(),
                    quote: "Evidence".into(),
                }],
                related_page_ids: vec![],
                meta: kcoder_types::knowledge::KnowledgePageMeta {
                    description: Some("How the procedure runs.".into()),
                    ..Default::default()
                },
            }],
        )?;
        drop(store);
        let listed = request(&path, km::PAGE_LIST, json!({"libraryId":library.id}))?;
        let listed_text = listed.to_string();
        assert!(
            listed_text.contains("How the procedure runs."),
            "{listed_text}"
        );
        assert!(listed_text.contains("\"method\""));
        let queue = request(&path, km::CONFLICTS_LIST, json!({"libraryId":library.id}))?;
        assert_eq!(queue["items"], json!([]));
        let for_page = request(
            &path,
            km::CONFLICTS_LIST,
            json!({"libraryId":library.id,"pageId":page_id,"includeClosed":true}),
        )?;
        assert_eq!(for_page["items"], json!([]));
        assert!(
            request(
                &path,
                km::CONFLICTS_LIST,
                json!({"libraryId":library.id,"limit":0})
            )
            .is_err()
        );
        assert!(
            request(
                &path,
                km::CONFLICTS_DECIDE,
                json!({"libraryId":library.id,"conflictId":"missing","expectedRevision":"r","decision":"dismiss","idempotencyKey":"k"}),
            )
            .is_err()
        );
        Ok(())
    }
}
