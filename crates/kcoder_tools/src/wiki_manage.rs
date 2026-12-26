//! Explicit conversational Wiki maintenance; never accepts a caller-supplied identity.
use crate::{Tool, ToolContext, ToolError, ToolOutput};
use anyhow::{Context, Result, ensure};
use async_trait::async_trait;
use kcoder_knowledge::{KnowledgeCatalog, KnowledgeScope, LibrarySelection};
use kcoder_types::knowledge::KnowledgePageDraft;
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::Path;

pub struct WikiManageTool;
pub struct WikiEvidenceImportTool;
#[cfg(test)]
#[path = "wiki_manage_directory_tests.rs"]
mod directory_tests;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    action: String,
    library: Option<String>,
    request_key: Option<String>,
    name: Option<String>,
    purpose: Option<String>,
    expected_revision: Option<u64>,
    title: Option<String>,
    text: Option<String>,
    pages: Option<Vec<KnowledgePageDraft>>,
    job: Option<String>,
    cursor: Option<String>,
    query: Option<String>,
    page: Option<String>,
    revision: Option<String>,
    source: Option<String>,
    chunk: Option<String>,
}
#[async_trait]
impl Tool for WikiManageTool {
    fn name(&self) -> String {
        "WikiManage".into()
    }
    fn description(&self) -> String {
        "Maintain the user's personal KCoder Wiki on this target only when the user requests it. Use Wiki for ordinary personal Wiki retrieval and local_knowledge_search for the session's selected server or team knowledge bases. Collect bounded maintenance evidence with find_pages/read_page/sources/source/citation. A page hit's follow-up read becomes action=read_page here; keep its returned page ID and revision. import_text saves original evidence without organizing it. Read that source revision or its citation chunks before composing pages. Obtain new page IDs with allocate_ids; updates use the current page's expectedRevision. propose_pages commits pages when validation succeeds. Confirm status=committed in the result. review_required means Studio review is needed and no proposal was queued or committed. Keep the same request_key for an identical write retry. Use a fresh key for a changed proposal after rereading stale inputs. create needs request_key + name; rename needs name + numeric library expected_revision; import_text needs request_key + title + text; propose_pages needs request_key + pages; pause needs a job ID from jobs. For read_page continuation use the returned page revision with its cursor. source requires source + revision on the first call as well; citation also requires chunk. Use real returned IDs. Library selection applies to management and evidence reads.".into()
    }
    fn input_schema(&self) -> Value {
        let citation = json!({"type":"object","additionalProperties":false,"required":["sourceId","revisionId","chunkId","quote"],"properties":{"sourceId":{"type":"string"},"revisionId":{"type":"string"},"chunkId":{"type":"string"},"quote":{"type":"string","maxLength":16384,"description":"Nonempty exact substring of the identified source revision/chunk, at most 16 KiB UTF-8; never paraphrase."}}});
        let page = json!({"type":"object","additionalProperties":false,"required":["pageId","kind","title","markdown","citations"],"properties":{"pageId":{"type":"string","description":"UUID; obtain new IDs with allocate_ids."},"expectedRevision":{"type":["string","null"],"description":"Current page revision ID required when updating; omit/null for a new page. Read the page first."},"kind":{"type":"string","enum":["overview","source","concept","entity","method","comparison","synthesis","query"],"description":"method: a transferable procedure with prerequisites, ordered steps and verification. comparison: subjects compared on the same evidence-supported dimensions."},"title":{"type":"string","maxLength":240},"markdown":{"type":"string","maxLength":kcoder_knowledge::WIKI_MAX_PAGE_BYTES,"description":"Complete Markdown body, at most 1 MiB of decoded UTF-8 bytes. JSON Schema maxLength counts Unicode characters; the backend independently enforces the byte limit, including Chinese and emoji. This page storage limit is separate from model response and automatic summary budgets."},"citations":{"type":"array","minItems":1,"maxItems":128,"items":citation},"relatedPageIds":{"type":"array","maxItems":128,"items":{"type":"string"}},"meta":{"type":"object","additionalProperties":false,"description":"Optional retrieval metadata.","properties":{"description":{"type":"string","maxLength":300,"description":"One sentence naming the subject and one concrete detail."},"tags":{"type":"array","maxItems":8,"items":{"type":"string","maxLength":40}},"aliases":{"type":"array","maxItems":8,"items":{"type":"string","maxLength":120}}}}}});
        json!({"type":"object","additionalProperties":false,"required":["action"],"properties":{
            "action":{"type":"string","enum":["create","set_default","rename","import_text","allocate_ids","propose_pages","jobs","pause","find_pages","read_page","sources","source","citation"]},
            "query":{"type":"string","maxLength":4096,"description":"Required nonempty query for find_pages."},"page":{"type":"string","description":"Required page ID for read_page."},"revision":{"type":"string","description":"Required source revision ID for source/citation, including first call. Required page revision for read_page with cursor. Obtain from sources/find_pages/read_page; distinct from numeric expected_revision."},"source":{"type":"string","description":"Required source ID for source/citation."},"chunk":{"type":"string","description":"Required citation chunk ID from source/find_pages or imported evidence."},
            "library":{"type":"string","description":"Returned library ID; defaults to existing preferred/sole library."},
            "request_key":{"type":"string","maxLength":128,"description":"Stable key required for create/import_text/propose_pages."},
            "name":{"type":"string","maxLength":120},"purpose":{"type":"string","maxLength":32768},
            "expected_revision":{"type":"integer","minimum":0,"description":"Library metadata revision required for rename."},
            "title":{"type":"string","maxLength":240},"text":{"type":"string","maxLength":262144,"description":"Required nonempty original text for import_text; at most 256 KiB UTF-8 bytes."},
            "pages":{"type":"array","minItems":1,"maxItems":32,"items":page},
            "job":{"type":"string","description":"Required job ID for pause; obtain from jobs."},"cursor":{"type":"string","description":"Use next_cursor from the same action, preserving library and other arguments; pin revision for read_page. Stop when null."}
        }})
    }
    fn input_schema_is_stable(&self) -> bool {
        true
    }
    fn is_read_only(&self) -> bool {
        false
    }
    fn is_concurrency_safe(&self, _: &Value) -> bool {
        false
    }
    async fn call(&self, input: Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        call_management(self, input, ctx, false).await
    }
}

#[async_trait]
impl Tool for WikiEvidenceImportTool {
    fn name(&self) -> String {
        "WikiManage".into()
    }
    fn description(&self) -> String {
        "Save original text as evidence in an existing personal Wiki library on this target when the user requests it. This tool only accepts import_text and never starts organization. Reuse request_key for an identical retry.".into()
    }
    fn input_schema(&self) -> Value {
        json!({"type":"object","additionalProperties":false,
        "required":["action","request_key","title","text"],"properties":{
            "action":{"type":"string","enum":["import_text"]},
            "library":{"type":"string","description":"Existing library ID; defaults to the preferred or sole library."},
            "request_key":{"type":"string","maxLength":128},
            "title":{"type":"string","maxLength":240},
            "text":{"type":"string","maxLength":262144,"description":"Nonempty original text; at most 256 KiB UTF-8."}
        }})
    }
    fn input_schema_is_stable(&self) -> bool {
        true
    }
    async fn call(&self, input: Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        if input.get("action").and_then(Value::as_str) != Some("import_text")
            || input.as_object().is_none_or(|fields| {
                fields.keys().any(|key| {
                    !matches!(
                        key.as_str(),
                        "action" | "library" | "request_key" | "title" | "text"
                    )
                })
            })
        {
            return Err(ToolError::InvalidInput(
                "This Wiki tool only accepts import_text.".into(),
            ));
        }
        call_management(self, input, ctx, true).await
    }
}

async fn call_management<T: Tool>(
    tool: &T,
    input: Value,
    ctx: &ToolContext,
    evidence_only: bool,
) -> Result<ToolOutput, ToolError> {
    let render = |mut result: Value| {
        if evidence_only {
            result["next"] = json!("The source revision is saved. No organization was started.");
        }
        ToolOutput::text(result.to_string())
    };
    if ctx.native_wiki_read_access.is_some() && !ctx.authorizes_native_tool_invocation(tool, &input)
    {
        return Err(ToolError::Execution("WIKI_NATIVE_DISPATCH_REQUIRED".into()));
    }
    let native_input = input.clone();
    let input: Input =
        serde_json::from_value(input).map_err(|e| ToolError::InvalidInput(e.to_string()))?;
    if matches!(input.action.as_str(), "search" | "read") {
        return Err(ToolError::InvalidInput("WikiManage has no search/read action. Ordinary retrieval uses Wiki action=search/read. For explicitly requested organization only, use WikiManage action=find_pages/read_page; do not bypass disabled retrieval.".into()));
    }
    let read_action = match input.action.as_str() {
        "find_pages" => Some("search"),
        "read_page" => Some("read"),
        "sources" => Some("sources"),
        "source" => Some("source"),
        "citation" => Some("citation"),
        _ => None,
    };
    if let Some(action) = read_action {
        return crate::wiki::read_for_organization(
            json!({"action":action,"library":input.library,"query":input.query,"page":input.page,"revision":input.revision,"source":input.source,"chunk":input.chunk,"cursor":input.cursor}),
            ctx,
        );
    }
    let native_guard = if let Some(access) = &ctx.native_wiki_read_access {
        if input.action == "jobs" {
            return access.read_jobs(native_input, ctx);
        }
        Some(access.begin_management(&native_input, ctx)?)
    } else {
        None
    };
    if let Some(guard) = native_guard {
        verify_management_target(ctx, &input.action)
            .map_err(|error| ToolError::Execution(format!("{error:#}")))?;
        let result = guard.execute(native_input, ctx);
        // Check the actual source even after an execution error. A failed
        // receipt does not prove that a transaction or object did not commit.
        guard.finish(ctx)?;
        return Ok(render(guard.project_result(result?)?));
    }
    let result = (|| -> Result<Value> {
        let settings = ctx
            .settings_persistence_path
            .as_deref()
            .context("Wiki target settings unavailable")?;
        require_enabled(settings, &input.action)?;
        let profile = settings
            .parent()
            .context("Wiki profile unavailable")?
            .canonicalize()?;
        let root = profile.join("knowledge");
        if let Some(sandbox) = ctx.sandbox.as_deref() {
            for path in [
                &root,
                &root.join("state.sqlite"),
                &root.join("state.objects"),
            ] {
                sandbox
                    .check_path(path, true)
                    .map_err(|e| anyhow::anyhow!("Wiki write rejected by sandbox: {e}"))?;
            }
        }
        let scope = match std::env::var("KCODER_ACCOUNT_PRINCIPAL_ID") {
            Ok(id) => KnowledgeScope::from_authenticated_host(
                &uuid::Uuid::parse_str(&id)
                    .context("invalid host account identity")?
                    .to_string(),
                "execution-host",
            )?,
            Err(std::env::VarError::NotPresent) => {
                kcoder_knowledge::personal_profile_scope(&profile)?
            }
            Err(e) => return Err(e.into()),
        };
        if let Ok(metadata) = std::fs::symlink_metadata(&root) {
            ensure!(
                !metadata.file_type().is_symlink() && metadata.is_dir(),
                "Wiki root must be a private directory"
            );
        }
        kcoder_config::PrivateDirectory::open_or_create(&root)?;
        let mut store = KnowledgeCatalog::open(&root.join("state.sqlite"))?;
        require_enabled(settings, &input.action)?;
        execute(&mut store, &scope, input)
    })()
    .map_err(|e| ToolError::Execution(format!("{e:#}")))?;
    Ok(render(result))
}

fn verify_management_target(ctx: &ToolContext, action: &str) -> Result<()> {
    let settings = ctx
        .settings_persistence_path
        .as_deref()
        .context("Wiki target settings unavailable")?;
    require_enabled(settings, action)?;
    let root = settings
        .parent()
        .context("Wiki profile unavailable")?
        .canonicalize()?
        .join("knowledge");
    if let Some(sandbox) = ctx.sandbox.as_deref() {
        for path in [
            &root,
            &root.join("state.sqlite"),
            &root.join("state.objects"),
        ] {
            sandbox
                .check_path(path, true)
                .map_err(|error| anyhow::anyhow!("Wiki write rejected by sandbox: {error}"))?;
        }
    }
    Ok(())
}

/// The host supplies an owned native catalog and its authenticated current data
/// scope. This helper grants no permission and never resolves a filesystem path.
pub fn execute_native_catalog(
    input: Value,
    catalog: &mut KnowledgeCatalog,
    scope: &KnowledgeScope,
) -> Result<Value> {
    execute(catalog, scope, serde_json::from_value(input)?)
}

/// Rendering on a host-verified existing read-only catalog; this supplies no authority.
pub fn read_jobs_observed(
    input: Value,
    catalog: &mut KnowledgeCatalog,
    current: &KnowledgeScope,
    original: &KnowledgeScope,
) -> Result<ToolOutput> {
    let input: Input = serde_json::from_value(input)?;
    ensure!(input.action == "jobs", "Wiki jobs action required");
    let scope = if let Some(library) = &input.library {
        match catalog.read(current, library) {
            Ok(_) => current,
            Err(error) if error.to_string() == "knowledge library not found" => {
                catalog.read(original, library)?;
                original
            }
            Err(error) => return Err(error),
        }
    } else if catalog.list(current, None, 1)?.is_empty() {
        original
    } else {
        current
    };
    Ok(ToolOutput::text(
        execute(catalog, scope, input)?.to_string(),
    ))
}
pub fn require_enabled(path: &Path, action: &str) -> Result<()> {
    let document = kcoder_config::read_settings_file(path)?;
    let settings: kcoder_config::KnowledgeSettings = serde_json::from_value(
        document
            .get("knowledge")
            .cloned()
            .unwrap_or_else(|| json!({})),
    )?;
    if action == "import_text" {
        ensure!(settings.is_available(), "Wiki is disabled for this target");
    } else {
        ensure!(
            settings.can_organize(),
            "Wiki organization is disabled for this target"
        );
    }
    Ok(())
}
fn required<'a>(value: &'a Option<String>, name: &str) -> Result<&'a str> {
    value
        .as_deref()
        .filter(|v| !v.trim().is_empty())
        .with_context(|| format!("{name} is required"))
}
fn execute(store: &mut KnowledgeCatalog, scope: &KnowledgeScope, input: Input) -> Result<Value> {
    ensure!(
        matches!(
            input.action.as_str(),
            "create"
                | "set_default"
                | "rename"
                | "import_text"
                | "allocate_ids"
                | "propose_pages"
                | "jobs"
                | "pause"
        ),
        "unsupported WikiManage action"
    );
    if input.action == "import_text" {
        required(&input.request_key, "request_key")?;
        required(&input.title, "title")?;
        ensure!(
            required(&input.text, "text")?.len() <= 256 * 1024,
            "text exceeds 256 KiB"
        );
    }
    if input.action == "create" {
        return Ok(serde_json::to_value(store.create(
            scope,
            required(&input.request_key, "request_key")?,
            required(&input.name, "name")?,
            input.purpose.as_deref().unwrap_or(""),
        )?)?);
    }
    let selection = if input.action == "import_text" && input.library.is_none() {
        store.ensure_import_library(scope, "Wiki")?
    } else {
        store.resolve_library(scope, input.library.as_deref(), None)?
    };
    let library = match selection {
        LibrarySelection::Selected(library) => library,
        LibrarySelection::Empty => {
            return Ok(json!({"status":"empty","message":"Create a Wiki first."}));
        }
        LibrarySelection::NeedsChoice => {
            return Ok(json!({"status":"choose_library","libraries":store.list(scope,None,10)?}));
        }
    };
    match input.action.as_str() {
        "set_default" => {
            store.set_default_library(scope, &library.id)?;
            Ok(json!({"library":library,"status":"selected"}))
        }
        "rename" => Ok(serde_json::to_value(
            store.update_library(
                scope,
                &library.id,
                input
                    .expected_revision
                    .context("expected_revision is required")?,
                required(&input.name, "name")?,
                input.purpose.as_deref().unwrap_or(&library.purpose),
            )?,
        )?),
        "allocate_ids" => Ok(
            json!({"page_ids":(0..8).map(|_|uuid::Uuid::new_v4().to_string()).collect::<Vec<_>>() }),
        ),
        "import_text" => {
            let text = required(&input.text, "text")?;
            ensure!(text.len() <= 256 * 1024, "text exceeds 256 KiB");
            let source = store.import_text(
                scope,
                &library.id,
                required(&input.request_key, "request_key")?,
                required(&input.title, "title")?,
                text,
            )?;
            let chunks = store.source_chunks(
                scope,
                &library.id,
                &source.source_id,
                &source.revision_id,
                0,
                100,
            )?;
            Ok(
                json!({"status":"imported","library":library.id,"source":source,"first_chunk":chunks.first(),"chunks":chunks.iter().map(|chunk|json!({"chunk":chunk.chunk_id,"firstLine":chunk.first_line,"lastLine":chunk.last_line})).collect::<Vec<_>>(),"next":"Read further source evidence with WikiManage action=source or action=citation, then WikiManage action=propose_pages. Import alone does not organize."}),
            )
        }
        "propose_pages" => {
            let pages = input.pages.context("pages is required")?;
            match store.commit_generated_pages(
                scope,
                &library.id,
                required(&input.request_key, "request_key")?,
                pages,
            ) {
                Ok(revisions) => Ok(json!({"status":"committed","revisions":revisions})),
                Err(e) if e.is::<kcoder_knowledge::ReviewRequired>() => Ok(
                    json!({"status":"review_required","committed":false,"message":"Human-edited content is protected. No changes committed; use Studio review/edit. This proposal was not queued for approval."}),
                ),
                Err(e) => Err(e),
            }
        }
        "jobs" => {
            let jobs = store.list_jobs(scope, &library.id, input.cursor.as_deref(), 10)?;
            let next = if jobs.len() == 10 {
                jobs.last().map(|j| j.id.clone())
            } else {
                None
            };
            Ok(json!({"jobs":jobs,"next_cursor":next}))
        }
        "pause" => {
            let job = required(&input.job, "job")?;
            store.pause_job(scope, &library.id, job)?;
            Ok(json!({"status":"paused","job":job}))
        }
        _ => anyhow::bail!("unsupported WikiManage action"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn input(value: Value) -> Input {
        serde_json::from_value(value).unwrap()
    }
    #[tokio::test]
    async fn misplaced_retrieval_actions_explain_the_tool_boundary() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = ToolContext::new(kcoder_state::AppState::new(dir.path()));
        for action in ["search", "read"] {
            let error = WikiManageTool
                .call(json!({"action":action}), &ctx)
                .await
                .unwrap_err();
            assert!(matches!(error, ToolError::InvalidInput(_)));
            assert!(error.to_string().contains("Wiki action=search/read"));
            assert!(
                error
                    .to_string()
                    .contains("do not bypass disabled retrieval")
            );
        }
    }
    #[tokio::test]
    async fn imported_evidence_remains_readable_for_organization_with_retrieval_disabled()
    -> Result<()> {
        fn response(output: ToolOutput) -> Value {
            let kcoder_types::ContentBlock::Text { text } = &output.content[0] else {
                panic!("Wiki response must be JSON text");
            };
            serde_json::from_str(text).unwrap()
        }
        let tmp = tempfile::tempdir()?;
        let path = tmp.path().join("settings.json");
        std::fs::write(
            &path,
            r#"{"knowledge":{"organization_enabled":true,"retrieval_enabled":false}}"#,
        )?;
        let ctx = ToolContext::new(kcoder_state::AppState::new(tmp.path()))
            .with_settings_persistence_path(Some(path));
        let imported = response(WikiManageTool.call(
            json!({"action":"import_text","request_key":"evidence","title":"Launch","text":"Launch on Friday."}), &ctx).await?);
        assert!(
            imported["next"]
                .as_str()
                .unwrap()
                .contains("WikiManage action=source or action=citation")
        );
        let citation = json!({"action":"citation","library":imported["library"],
            "source":imported["source"]["sourceId"],"revision":imported["source"]["revisionId"],
            "chunk":imported["first_chunk"]["chunkId"]});
        let evidence = response(WikiManageTool.call(citation.clone(), &ctx).await?);
        assert!(evidence.to_string().contains("Launch on Friday."));
        let unavailable = crate::wiki::WikiTool
            .call(citation, &ctx)
            .await
            .unwrap_err();
        assert!(
            unavailable
                .to_string()
                .contains("Wiki retrieval is disabled")
        );
        Ok(())
    }
    #[test]
    fn conversational_import_is_idempotent_scoped_and_does_not_claim_generation() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let mut store = KnowledgeCatalog::open(&tmp.path().join("state.sqlite"))?;
        let alice = KnowledgeScope::from_authenticated_host("alice", "execution-host")?;
        let bob = KnowledgeScope::from_authenticated_host("bob", "execution-host")?;
        let args = json!({"action":"import_text","request_key":"source-1","title":"Plan","text":"Launch on Friday."});
        let first = execute(&mut store, &alice, input(args.clone()))?;
        let again = execute(&mut store, &alice, input(args))?;
        assert_eq!(first["source"], again["source"]);
        assert!(first["next"].as_str().unwrap().contains("WikiManage"));
        assert!(first["next"].as_str().unwrap().contains("citation"));
        let library = first["library"].as_str().unwrap();
        assert!(store.list_pages(&alice, library, None, 10)?.is_empty());
        assert!(
            execute(
                &mut store,
                &bob,
                input(json!({"action":"pause","library":library,"job":"anything"}))
            )
            .is_err()
        );
        assert!(
            serde_json::from_value::<Input>(json!({"action":"create","owner":"alice"})).is_err()
        );
        let selected = execute(
            &mut store,
            &alice,
            input(json!({"action":"set_default","library":library})),
        )?;
        assert_eq!(selected["status"], "selected");
        Ok(())
    }
    #[test]
    fn generated_commit_validates_evidence_and_cannot_override_human_content() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let mut store = KnowledgeCatalog::open(&tmp.path().join("state.sqlite"))?;
        let scope = KnowledgeScope::from_authenticated_host("alice", "execution-host")?;
        let imported = execute(
            &mut store,
            &scope,
            input(
                json!({"action":"import_text","request_key":"s","title":"Launch","text":"Friday launch"}),
            ),
        )?;
        let library = imported["library"].as_str().unwrap();
        let page_id = uuid::Uuid::new_v4().to_string();
        let page = json!({"pageId":page_id,"kind":"concept","title":"Launch","markdown":"Friday launch","citations":[{"sourceId":imported["source"]["sourceId"],"revisionId":imported["source"]["revisionId"],"chunkId":imported["first_chunk"]["chunkId"],"quote":"Friday"}]});
        let output = execute(
            &mut store,
            &scope,
            input(json!({"action":"propose_pages","request_key":"p","pages":[page]})),
        )?;
        assert_eq!(output["status"], "committed");
        let mut invalid = store.read_page(&scope, library, &page_id, None)?.draft;
        invalid.expected_revision = Some(
            output["revisions"][0]["revisionId"]
                .as_str()
                .unwrap()
                .into(),
        );
        invalid.citations[0].quote = "fabricated".into();
        assert!(
            execute(
                &mut store,
                &scope,
                input(json!({"action":"propose_pages","request_key":"bad","pages":[invalid]}))
            )
            .is_err()
        );
        let current = store.read_page(&scope, library, &page_id, None)?;
        let human = store.edit_page(
            &scope,
            library,
            &page_id,
            &current.revision_id,
            "human",
            "Launch",
            "Human decision",
        )?;
        let mut proposal = current.draft;
        proposal.expected_revision = Some(human.revision_id);
        proposal.markdown = "Model overwrite".into();
        let protected = execute(
            &mut store,
            &scope,
            input(json!({"action":"propose_pages","request_key":"overwrite","pages":[proposal]})),
        )?;
        assert_eq!(protected["status"], "review_required");
        assert_eq!(
            store
                .read_page(&scope, library, &page_id, None)?
                .draft
                .markdown,
            "Human decision"
        );
        assert!(!WikiManageTool.is_read_only());
        assert!(!WikiManageTool.is_concurrency_safe(&json!({})));
        assert!(
            serde_json::from_value::<Input>(
                json!({"action":"propose_pages","user_confirmed":true})
            )
            .is_err()
        );
        Ok(())
    }
    #[tokio::test]
    async fn fresh_profile_creates_private_catalog_and_obeys_sandbox() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let path = tmp.path().join("settings.json");
        std::fs::write(&path, r#"{"knowledge":{"enabled":true}}"#)?;
        let ctx = ToolContext::new(kcoder_state::AppState::new(tmp.path()))
            .with_settings_persistence_path(Some(path));
        WikiManageTool
            .call(
                json!({"action":"create","request_key":"one","name":"Personal"}),
                &ctx,
            )
            .await?;
        assert!(tmp.path().join("knowledge/state.sqlite").is_file());
        let other = tempfile::tempdir()?;
        let sandbox = crate::Sandbox::new(
            other.path(),
            kcoder_types::SandboxConfig {
                enabled: true,
                allowed_paths: vec![other.path().display().to_string()],
                ..Default::default()
            },
        );
        let ctx = ctx.with_sandbox(std::sync::Arc::new(sandbox));
        assert!(
            WikiManageTool
                .call(
                    json!({"action":"create","request_key":"two","name":"Denied"}),
                    &ctx
                )
                .await
                .is_err()
        );
        Ok(())
    }
    #[test]
    fn disabled_profile_is_rejected_without_creating_catalog() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let path = tmp.path().join("settings.json");
        std::fs::write(&path, "{}")?;
        assert!(require_enabled(&path, "create").is_err());
        assert!(!tmp.path().join("knowledge").exists());
        Ok(())
    }
}
