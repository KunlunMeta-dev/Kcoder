//! Opt-in adapter verification for the approved localhost Kunlun KB deployment.
//! Passed only a temporary sign-in session, in-memory credential storage and owned fixture data.
mod support;

use anyhow::{Context, Result, bail, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use futures::FutureExt as _;
use kcoder_config::CredentialStoreMode;
use kcoder_knowledge_hub::{
    ChatOwner, ChatTurn, DocUpload, KbDraft, KbPatch, KnowledgeHubService, LoginRequest,
    SearchRequest, SourceResult, UploadFile, UploadSource,
};
use kcoder_types::knowledge_hub::{
    KnowledgeHubChatEvent as Event, KnowledgeHubChatFinishReason as Finish, KnowledgeHubConnection,
    KnowledgeHubConsoleAction as Action, KnowledgeHubConsoleParams as Params,
    KnowledgeHubDocumentStatusKind as Status, KnowledgeHubErrorCode as Code,
    KnowledgeHubKnowledgeBase,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io::{Seek, Write},
    panic::AssertUnwindSafe,
    sync::Arc,
    time::Duration,
};
use tempfile::TempDir;
use tokio::time::{Instant, sleep, timeout};

const URL: &str = "http://127.0.0.1:18088";
const PART_BYTES: usize = 512 * 1024;
const STARTUP_CHECK: Duration = Duration::from_secs(90);
const WAIT_STEP: Duration = Duration::from_secs(2);

fn required(name: &str) -> Result<String> {
    let value = std::env::var(name)
        .with_context(|| format!("{name} must be supplied via the environment"))?;
    ensure!(!value.is_empty(), "{name} is empty");
    Ok(value)
}

fn safe<T>(result: SourceResult<T>, step: &str) -> Result<T> {
    result.map_err(|error| anyhow::anyhow!("{step}: {:?}", error.code))
}

fn operation() -> String {
    uuid::Uuid::new_v4().to_string()
}

struct Live {
    _profile: TempDir,
    hub: KnowledgeHubService,
    owner: ChatOwner,
    connection: KnowledgeHubConnection,
}

impl Live {
    async fn login() -> Result<Self> {
        let url = required("KH_LIVE_URL")?;
        ensure!(
            url.trim_end_matches('/') == URL,
            "this suite accepts only the approved localhost service"
        );
        let username = required("KH_LIVE_USER")?;
        let profile = tempfile::tempdir()?;
        let hub = support::service(
            profile.path(),
            CredentialStoreMode::Keyring,
            Arc::new(support::MemoryKeyring::default()),
        );
        let login = LoginRequest::new(
            URL.into(),
            username,
            required("KH_LIVE_PASSWORD")?,
            None,
            None,
        );
        let (connection, created) = safe(hub.login(login).await, "own localhost login")?;
        let live = Self {
            _profile: profile,
            hub,
            owner: ChatOwner::new(),
            connection,
        };
        if !created || live.connection.active_workspace_id.is_none() {
            let _ = live.logout().await;
            bail!("own login did not obtain an active workspace");
        }
        Ok(live)
    }

    fn id(&self) -> &str {
        &self.connection.connection_id
    }

    fn workspace(&self) -> &str {
        self.connection
            .active_workspace_id
            .as_deref()
            .expect("verified at login")
    }

    fn request(&self, action: Action, input: Value, operation_id: Option<String>) -> Params {
        Params {
            connection_id: self.id().into(),
            expected_revision: self.connection.revision,
            workspace_id: self.connection.active_workspace_id.clone(),
            operation_id,
            action,
            input: serde_json::from_value::<BTreeMap<_, _>>(input).expect("test-built object"),
        }
    }

    async fn console_for(
        &self,
        owner: &ChatOwner,
        action: Action,
        input: Value,
    ) -> SourceResult<kcoder_types::knowledge_hub::KnowledgeHubConsoleResult> {
        self.hub
            .console(owner, self.request(action, input, None), false)
            .await
    }

    async fn write(&self, action: Action, input: Value, step: &str) -> Result<Value> {
        let params = self.request(action, input, Some(operation()));
        let value = safe(self.hub.console(&self.owner, params, true).await, step)?;
        ensure!(
            value.connection_id == self.id()
                && value.workspace_id.as_deref() == Some(self.workspace()),
            "{step}: write scope mismatch"
        );
        Ok(value.data)
    }

    async fn read(&self, action: Action, input: Value, step: &str) -> Result<Value> {
        let value = safe(self.console_for(&self.owner, action, input).await, step)?;
        ensure!(
            value.connection_id == self.id()
                && value.workspace_id.as_deref() == Some(self.workspace()),
            "{step}: read scope mismatch"
        );
        Ok(value.data)
    }

    async fn logout(self) -> Result<()> {
        let (_, confirmed) = safe(self.hub.logout(self.id(), None).await, "revoke own session")?;
        ensure!(confirmed, "own sign-in revocation was not confirmed");
        Ok(())
    }
}

fn items<'a>(value: &'a Value, label: &str) -> Result<&'a [Value]> {
    value["items"]
        .as_array()
        .map(Vec::as_slice)
        .with_context(|| format!("{label}: expected an items array"))
}

fn combine(result: Result<()>, cleanup: Result<()>) -> Result<()> {
    match (result, cleanup) {
        (Ok(()), outcome) | (outcome, Ok(())) => outcome,
        (Err(error), Err(cleanup)) => {
            Err(error.context(format!("cleanup also failed: {cleanup:#}")))
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires approved KH_LIVE_URL, KH_LIVE_USER and KH_LIVE_PASSWORD at localhost:18088"]
async fn live_console_administrator_reads() -> Result<()> {
    let allowlisted = |object: &Value, allowed: &[&str]| {
        object
            .as_object()
            .is_some_and(|fields| fields.keys().all(|key| allowed.contains(&key.as_str())))
    };
    let live = Live::login().await?;
    let read = AssertUnwindSafe(async {
        let account = live.read(Action::Account, json!({}), "account").await?;
        ensure!(
            account["user"]["role"] == "admin" && account["user"]["mustChangePassword"] != true,
            "administrator account is not usable for read verification"
        );
        println!("console account: administrator session verified");
        let cases = [
            (Action::Models, json!({}), "models"),
            (Action::ModelProviders, json!({}), "modelProviders"),
            (Action::Users, json!({"limit":1}), "users"),
            (Action::Departments, json!({}), "departments"),
            (
                Action::WorkspaceMembers,
                json!({"limit":1}),
                "workspaceMembers",
            ),
            (Action::Audit, json!({"limit":1}), "audit"),
        ];
        for (action, request, label) in cases {
            let result = live.read(action, request, label).await?;
            let entries = items(&result, label)?;
            println!("console {label}: items={}", entries.len());
            if label == "audit" {
                ensure!(
                    allowlisted(&result, &["items", "nextCursor"])
                        && entries.iter().all(|row| allowlisted(
                            row,
                            &[
                                "id",
                                "at",
                                "actorId",
                                "actorName",
                                "action",
                                "outcome",
                                "targetType",
                                "targetId",
                                "workspaceId"
                            ]
                        ))
                        && !entries.is_empty(),
                    "audit projection included operational details or did not exercise a row"
                );
                println!("console audit: only allowed metadata returned");
            }
            if label == "models" {
                let local = |kind: &str| {
                    entries
                        .iter()
                        .filter(|row| row["type"] == kind && local_model(row))
                        .count()
                };
                println!(
                    "verified local model routes: embedding={}, chat={}, rerank={}",
                    local("embedding"),
                    local("chat"),
                    local("rerank")
                );
            }
        }
        let system = live.read(Action::System, json!({}), "system").await?;
        ensure!(
            system["database"]["ok"].is_boolean()
                && system["queue"].is_object()
                && system["storage"].is_object(),
            "system: missing service health fields"
        );
        ensure!(
            allowlisted(
                &system,
                &[
                    "version",
                    "database",
                    "queue",
                    "docreader",
                    "storage",
                    "limits",
                    "supportedFileTypes"
                ]
            ) && allowlisted(&system["database"], &["ok"])
                && allowlisted(
                    &system["queue"],
                    &["ok", "mode", "pending", "active", "failed", "deadLetters"]
                )
                && allowlisted(&system["storage"], &["ok", "kind"])
                && system.get("docreader").is_none_or(
                    |entry| entry.is_null() || allowlisted(entry, &["ok", "configured"])
                )
                && system.get("limits").is_none_or(|entry| entry.is_null()
                    || allowlisted(entry, &["maxUploadBytes", "maxSearchTopK", "maxPageSize"])),
            "system projection included endpoint or operational details"
        );
        println!("console system: health and redacted projection verified");
        Ok(())
    })
    .catch_unwind()
    .await
    .unwrap_or_else(|_| Err(anyhow::anyhow!("read-only verification panicked")));
    combine(read, live.logout().await)
}

fn local_model(model: &Value) -> bool {
    let Some(address) = model["baseUrl"]
        .as_str()
        .and_then(|address| url::Url::parse(address).ok())
    else {
        return false;
    };
    if !matches!(address.scheme(), "http" | "https")
        || !address.username().is_empty()
        || address.password().is_some()
    {
        return false;
    }
    let checked = std::env::var("KH_LIVE_VERIFIED_LOCAL_MODEL_HOSTS").unwrap_or_default();
    let listed = |host: &str| checked.split(',').any(|known| known == host);
    match address.host() {
        Some(url::Host::Ipv4(addr)) => {
            addr.is_loopback()
                || ((addr.is_private() || addr.is_link_local()) && listed(&addr.to_string()))
        }
        Some(url::Host::Ipv6(addr)) => {
            addr.is_loopback()
                || ((addr.is_unique_local() || addr.is_unicast_link_local())
                    && listed(&addr.to_string()))
        }
        Some(url::Host::Domain(host)) => listed(host),
        _ => false,
    }
}

async fn wait_ready(live: &Live, doc_id: &str) -> Result<()> {
    let deadline = Instant::now() + STARTUP_CHECK;
    loop {
        let result = safe(
            live.hub
                .doc_status_batch(live.id(), vec![doc_id.into()])
                .await,
            "owned document status",
        )?;
        let status = result
            .value
            .0
            .first()
            .context("owned document missing from status reply")?
            .status;
        match status {
            Status::Ready => return Ok(()),
            Status::Failed | Status::Cancelled | Status::Deleting | Status::Unknown => {
                bail!("synthetic document finished as {status:?}")
            }
            Status::Queued | Status::Processing | Status::Finalizing => {}
        }
        ensure!(
            Instant::now() < deadline,
            "owned document did not finish processing before the bounded deadline"
        );
        sleep(WAIT_STEP).await;
    }
}

async fn download(live: &Live, doc_id: &str, expected: &[u8]) -> Result<()> {
    let mut download_id: Option<String> = None;
    let mut offset = 0usize;
    let mut parts = 0;
    while offset < expected.len() {
        let mut args = json!({"docId": doc_id, "offset": offset});
        if let Some(id) = &download_id {
            args["downloadId"] = json!(id);
        }
        let part = live
            .read(Action::Download, args.clone(), "download owned original")
            .await?;
        ensure!(
            part["offset"].as_u64() == Some(offset as u64)
                && part["total"].as_u64() == Some(expected.len() as u64),
            "download range or total mismatch"
        );
        let token = part["downloadId"]
            .as_str()
            .context("missing download identity")?;
        if download_id.is_none() {
            download_id = Some(token.into());
        }
        ensure!(
            Some(token) == download_id.as_deref(),
            "download identity changed"
        );
        let bytes = STANDARD
            .decode(part["base64"].as_str().context("missing part bytes")?)
            .context("invalid base64 part")?;
        ensure!(
            !bytes.is_empty()
                && bytes.len() <= PART_BYTES
                && bytes.len() <= expected.len() - offset,
            "invalid bounded download part"
        );
        ensure!(
            bytes == expected[offset..offset + bytes.len()],
            "original bytes changed during download"
        );
        offset += bytes.len();
        parts += 1;
        if parts == 1 && offset < expected.len() {
            let result = live
                .console_for(
                    &ChatOwner::new(),
                    Action::Download,
                    json!({"docId": doc_id, "downloadId": token, "offset": offset}),
                )
                .await;
            ensure!(
                result.is_err_and(|error| error.code == Code::Conflict),
                "download continuation crossed its client owner"
            );
        }
    }
    ensure!(
        parts >= 2,
        "the original was not transferred in multiple parts"
    );
    println!("console original bytes verified: parts={parts}; other client denied");
    Ok(())
}

async fn verify_qa(
    live: &Live,
    kb: &KnowledgeHubKnowledgeBase,
    doc_id: &str,
    marker: &str,
    models: &[Value],
) -> Result<()> {
    let chat_id = kb
        .chat_model_id
        .as_deref()
        .context("optional Q&A has no selected chat model")?;
    ensure!(
        models
            .iter()
            .any(|model| model["id"] == chat_id && model["type"] == "chat" && local_model(model)),
        "optional Q&A does not have a verified local chat model"
    );
    ensure!(
        kb.retrieval
            .as_ref()
            .is_none_or(|retrieval| retrieval.query_rewrite != Some(true)),
        "optional Q&A would rewrite the query"
    );
    let session = safe(
        live.hub
            .chat_session_create(
                live.id(),
                vec![kb.id.clone()],
                Some("Owned console fixture".into()),
            )
            .await,
        "create owned QA session",
    )?
    .value;
    let check = AssertUnwindSafe(async {
        let session_model = live
            .write(
                Action::UpdateSession,
                json!({"sessionId":session.id,"body":{"chatModelId":chat_id}}),
                "bind approved model to owned QA session",
            )
            .await?;
        ensure!(
            session_model["id"] == session.id && session_model["chatModelId"] == chat_id,
            "deployment did not confirm the selected QA session model"
        );
        println!("console Q&A: owned session confirmed the same model as the owned knowledge base");
        let mut stream = safe(
            live.hub
                .chat_start(
                    &live.owner,
                    live.id(),
                    &session.id,
                    ChatTurn {
                        query: format!("What is the synthetic test marker {marker}?"),
                        kb_ids: vec![kb.id.clone()],
                        doc_ids: vec![doc_id.into()],
                        ..Default::default()
                    },
                )
                .await,
            "owned QA start",
        )?;
        timeout(STARTUP_CHECK, async {
            let mut last_seq = 0;
            let mut answered = false;
            let mut cited = false;
            while let Some(item) = stream.next().await {
                ensure!(item.seq >= last_seq, "QA stream sequence moved backwards");
                last_seq = item.seq;
                match item.event {
                    Event::Answer { delta } => answered |= !delta.trim().is_empty(),
                    Event::References { references } => {
                        ensure!(
                            references
                                .iter()
                                .all(|reference| reference.kb_id == kb.id
                                    && reference.doc_id == doc_id),
                            "QA cited content outside the owned fixture"
                        );
                        cited = !references.is_empty();
                    }
                    Event::Complete { finish_reason, .. } => {
                        ensure!(
                            finish_reason == Finish::Stop,
                            "owned QA did not finish normally: {finish_reason:?}"
                        );
                        ensure!(answered && cited, "QA did not answer with an owned source");
                        return Ok(());
                    }
                    Event::Interrupted { error, .. } => bail!("QA interrupted: {:?}", error.code),
                    _ => {}
                }
            }
            bail!("QA stream ended without completion");
        })
        .await
        .context("owned QA stream exceeded the deadline")??;
        let history = safe(
            live.hub
                .chat_messages(live.id(), &session.id, None, None)
                .await,
            "read back owned QA session",
        )?;
        ensure!(
            history.value.items.len() >= 2,
            "owned QA did not persist both messages"
        );
        Ok(())
    })
    .catch_unwind()
    .await
    .unwrap_or_else(|_| Err(anyhow::anyhow!("owned QA verification panicked")));
    let cleanup = safe(
        live.hub.chat_session_delete(live.id(), &session.id).await,
        "delete owned QA session",
    )
    .map(|_| ());
    combine(check, cleanup)?;
    println!("console Q&A: completed with owned references; test session removed");
    Ok(())
}

async fn owned_workflow(live: &Live, kb: &KnowledgeHubKnowledgeBase) -> Result<()> {
    ensure!(
        kb.workspace_readable == Some(false),
        "new owned knowledge base did not default to private"
    );
    for enabled in [true, false] {
        let patch = KbPatch {
            workspace_readable: Some(enabled),
            ..Default::default()
        };
        safe(
            live.hub
                .kb_update(live.id(), &operation(), &kb.id, patch, None)
                .await,
            "update owned workspace readability",
        )?
        .value
        .value
        .context("workspace visibility change had no receipt")?;
        let current = safe(
            live.hub.kb_read(live.id(), &kb.id).await,
            "read back owned workspace readability",
        )?
        .value;
        ensure!(
            current.workspace_readable == Some(enabled),
            "workspace visibility change was not persisted"
        );
    }
    println!("console owned KB workspace readability: enabled and disabled verified");

    let policy = live
        .read(
            Action::KbPolicy,
            json!({"kbId":kb.id}),
            "read owned KB policy",
        )
        .await?;
    ensure!(
        policy["memberAccess"].is_string()
            && policy["headAccess"].is_string()
            && policy["embeddingLocked"] == false,
        "owned KB initial policy is incomplete"
    );
    println!("console owned KB policy: department access and unlocked embedding verified");
    let embedding = policy["embeddingModelId"]
        .as_str()
        .context("owned KB has no selected embedding model")?;
    let candidates = live
        .read(Action::Models, json!({}), "model safety check")
        .await?;
    let models = items(&candidates, "models")?;
    ensure!(
        models.iter().any(|model| model["id"] == embedding
            && model["type"] == "embedding"
            && local_model(model)),
        "synthetic upload and search require the owned KB embedding model to use a verified local host"
    );
    println!("console owned KB embedding address: verified local ownership");
    let marker = format!(
        "kcsample{}",
        &uuid::Uuid::new_v4().simple().to_string()[..16]
    );
    let mut bytes =
        format!("# Owned console fixture\n\nThe synthetic inspection marker is {marker}.\n")
            .into_bytes();
    // Newline padding exercises original transfer while keeping the indexed text short.
    bytes.resize(PART_BYTES + 4096, b'\n');
    let mut file = tempfile::tempfile()?;
    file.write_all(&bytes)?;
    file.rewind()?;
    let upload = safe(
        UploadFile::from_file(file, "owned-console-multipart.md"),
        "open owned upload",
    )?;
    let source = DocUpload {
        kb_id: kb.id.clone(),
        source: UploadSource::File {
            file: upload,
            relative_path: None,
        },
        title: None,
        classification: Some(0),
    };
    let doc = safe(
        live.hub
            .doc_upload(live.id(), &operation(), source, None)
            .await,
        "upload owned fixture",
    )?
    .value
    .value
    .context("owned upload had no document receipt")?
    .document;
    ensure!(
        doc.kb_id == kb.id && doc.workspace_id == live.workspace(),
        "upload receipt points outside the owned knowledge base"
    );
    download(live, &doc.id, &bytes).await?;
    wait_ready(live, &doc.id).await?;
    let committed = live
        .read(
            Action::KbPolicy,
            json!({"kbId":kb.id}),
            "read owned KB indexed policy",
        )
        .await?;
    ensure!(
        committed["embeddingLocked"] == true && committed["embeddingModelId"] == embedding,
        "indexed policy did not lock the selected KB embedding model"
    );
    let hits = safe(
        live.hub
            .search(
                live.id(),
                SearchRequest {
                    kb_ids: vec![kb.id.clone()],
                    doc_ids: vec![doc.id.clone()],
                    query: marker.clone(),
                    top_k: Some(3),
                    mode: Some("hybrid".into()),
                    rerank: Some(false),
                    query_rewrite: Some(false),
                    ..Default::default()
                },
            )
            .await,
        "owned retrieval",
    )?
    .value
    .hits;
    ensure!(
        hits.iter()
            .all(|hit| hit.kb_id == kb.id && hit.doc_id == doc.id),
        "search returned a non-fixture document"
    );
    ensure!(
        hits.iter()
            .any(|hit| hit.content.contains(&marker) && !hit.citation_handle.is_empty()),
        "search did not retrieve the synthetic marker and citation"
    );
    println!("console owned retrieval: original marker and bound citation verified");
    if std::env::var("KCODER_E2E_LIVE_KNOWLEDGE").as_deref() == Ok("1") {
        let reranker = committed["rerankModelId"].as_str();
        ensure!(
            kb.rerank_model_configured != Some(true) || reranker.is_some(),
            "optional Q&A lacks the selected reranker identity"
        );
        if let Some(reranker) = reranker {
            ensure!(
                models.iter().any(|model| model["id"] == reranker
                    && model["type"] == "rerank"
                    && local_model(model)),
                "optional Q&A selected a non-local reranker"
            );
        }
        let local_chat = models
            .iter()
            .find(|model| model["type"] == "chat" && local_model(model))
            .and_then(|model| model["id"].as_str())
            .context("no registered chat model is on a verified local host")?;
        live.write(
            Action::UpdateKbPolicy,
            json!({"kbId":kb.id,"body":{"chatModelId":local_chat}}),
            "select approved model on owned knowledge base",
        )
        .await?;
        let next_policy = live
            .read(
                Action::KbPolicy,
                json!({"kbId":kb.id}),
                "verify owned QA model binding",
            )
            .await?;
        ensure!(
            next_policy["chatModelId"] == local_chat,
            "owned KB did not confirm the selected QA model"
        );
        let scoped_kb = safe(
            live.hub.kb_read(live.id(), &kb.id).await,
            "read the selected owned QA knowledge base",
        )?
        .value;
        verify_qa(live, &scoped_kb, &doc.id, &marker, models).await?;
    } else {
        println!("console Q&A: optional live-model gate not selected");
    }
    Ok(())
}

async fn delete_owned(
    live: &Live,
    name: &str,
    accepted_kb: Option<&KnowledgeHubKnowledgeBase>,
) -> Result<()> {
    let id = if let Some(kb) = accepted_kb {
        ensure!(
            kb.name == name && kb.workspace_id == live.workspace(),
            "creation receipt does not identify the owned KB"
        );
        kb.id.clone()
    } else {
        // Resolve only the exact single-use name when an HTTP create receipt was lost.
        let page = safe(
            live.hub
                .kb_list(live.id(), Some(name.into()), None, Some(10))
                .await,
            "find only the owned test name",
        )?
        .value;
        let mut matches = page
            .items
            .iter()
            .filter(|kb| kb.name == name && kb.workspace_id == live.workspace());
        let Some(kb) = matches.next() else {
            return Ok(());
        };
        ensure!(
            matches.next().is_none() && page.next_cursor.is_none(),
            "owned-name reconciliation was ambiguous"
        );
        kb.id.clone()
    };
    safe(
        live.hub.kb_delete(live.id(), &operation(), &id, name).await,
        "delete owned knowledge base",
    )?;
    let deadline = Instant::now() + STARTUP_CHECK;
    loop {
        match live.hub.kb_read(live.id(), &id).await {
            Err(error) if error.code == Code::NotFound => break,
            other => {
                safe(other, "verify owned knowledge base cleanup")?;
            }
        }
        ensure!(
            Instant::now() < deadline,
            "owned test knowledge base was not deleted"
        );
        sleep(WAIT_STEP).await;
    }
    println!("console owned knowledge base cleanup confirmed");
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires localhost KH_LIVE_* credentials, KH_LIVE_WRITE=1 and a verified local embedding model"]
async fn live_console_owned_kb_file_download_search() -> Result<()> {
    ensure!(
        required("KH_LIVE_WRITE")? == "1",
        "explicit KH_LIVE_WRITE=1 consent required"
    );
    let live = Live::login().await?;
    let name = format!("kcoder-qa-console-{}", uuid::Uuid::new_v4().simple());
    let mut receipt = None;
    let result = AssertUnwindSafe(async {
        let created = safe(
            live.hub
                .kb_create(
                    live.id(),
                    &operation(),
                    KbDraft {
                        workspace_readable: Some(false),
                        name: name.clone(),
                        classification: Some(0),
                        ..Default::default()
                    },
                )
                .await,
            "create unique owned knowledge base",
        )?
        .value
        .value
        .context("KB creation had no receipt")?;
        ensure!(
            created.name == name && created.workspace_id == live.workspace(),
            "creation receipt was outside the owned scope"
        );
        receipt = Some(created);
        owned_workflow(&live, receipt.as_ref().expect("assigned above")).await
    })
    .catch_unwind()
    .await
    .unwrap_or_else(|_| Err(anyhow::anyhow!("owned verification panicked")));
    let deleted = delete_owned(&live, &name, receipt.as_ref()).await;
    let logout = live.logout().await;
    combine(result, combine(deleted, logout))
}
