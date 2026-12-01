//! Versioned Wiki commits. All base revisions and evidence are checked under one
//! SQLite write transaction; immutable Markdown is persisted before publication.
use crate::{
    EvidenceChunk, ExistingPage, KnowledgeCatalog, KnowledgeScope, objects::digest,
    validate_generated_changes,
};
use anyhow::{Result, ensure};
use kcoder_types::knowledge::{KnowledgePageDraft, KnowledgePageMeta};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageRevisionRef {
    pub page_id: String,
    pub revision_id: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredPage {
    pub revision_id: String,
    pub human_edited: bool,
    /// Non-blank body lines of this revision that a person introduced.
    /// Automated updates must keep them verbatim.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub protected_lines: Vec<String>,
    pub draft: KnowledgePageDraft,
}

/// Decode optional revision metadata; legacy revisions have none.
pub(crate) fn decode_meta(raw: Option<&str>) -> Result<KnowledgePageMeta> {
    Ok(match raw {
        Some(raw) => serde_json::from_str(raw)?,
        None => KnowledgePageMeta::default(),
    })
}

/// Stored form of revision metadata: NULL when empty, so legacy readers and
/// byte comparisons of metadata-free revisions are unchanged.
pub(crate) fn encode_meta(meta: &KnowledgePageMeta) -> Result<Option<String>> {
    Ok(if meta.is_empty() {
        None
    } else {
        Some(serde_json::to_string(meta)?)
    })
}

/// Lines trivial enough that protecting them would block ordinary edits.
fn protectable(line: &str) -> bool {
    line.chars().filter(|ch| ch.is_alphanumeric()).count() >= 2
}

/// Maximum revisions walked to attribute human lines; older history is
/// treated as model-authored, which only narrows protection.
const MAX_ATTRIBUTED_REVISIONS: i64 = 64;

/// Attribute each non-trivial line of `revision` to the author of the revision
/// that most recently introduced it, and return the human-authored ones in
/// body order. Restored revisions are human decisions and count as human.
pub(crate) fn human_authored_lines(
    connection: &rusqlite::Connection,
    objects: &crate::objects::ObjectStore,
    library: &str,
    page: &str,
    revision: &str,
) -> Result<Vec<String>> {
    let target: i64 = connection.query_row(
        "SELECT revision_sequence FROM knowledge_page_revisions WHERE library_id=?1 AND page_id=?2 AND revision_id=?3",
        params![library, page, revision],
        |row| row.get(0),
    )?;
    let mut statement = connection.prepare(
        "SELECT body_hash,author FROM knowledge_page_revisions WHERE library_id=?1 AND page_id=?2 AND revision_sequence<=?3 AND revision_sequence>?3-?4 ORDER BY revision_sequence",
    )?;
    let history = statement
        .query_map(
            params![library, page, target, MAX_ATTRIBUTED_REVISIONS],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut previous: BTreeSet<String> = BTreeSet::new();
    let mut human: BTreeSet<String> = BTreeSet::new();
    let mut last_body = String::new();
    for (hash, author) in history {
        let body = objects.read(library, &hash)?;
        let lines: BTreeSet<String> = body
            .lines()
            .map(|line| line.trim().to_owned())
            .filter(|line| protectable(line))
            .collect();
        let is_human = author.as_deref() == Some("human");
        for line in lines.difference(&previous) {
            if is_human {
                human.insert(line.clone());
            } else {
                human.remove(line);
            }
        }
        previous = lines;
        last_body = body;
    }
    let mut seen = BTreeSet::new();
    Ok(last_body
        .lines()
        .map(str::trim)
        .filter(|line| human.contains(*line) && seen.insert(*line))
        .map(str::to_owned)
        .collect())
}

impl KnowledgeCatalog {
    pub fn commit_generated_pages(
        &mut self,
        scope: &KnowledgeScope,
        library: &str,
        request_key: &str,
        pages: Vec<KnowledgePageDraft>,
    ) -> Result<Vec<PageRevisionRef>> {
        self.commit_pages(scope, library, request_key, pages, None)
    }

    pub(crate) fn commit_pages(
        &mut self,
        scope: &KnowledgeScope,
        library: &str,
        request_key: &str,
        pages: Vec<KnowledgePageDraft>,
        lease: Option<&crate::WikiJobLease>,
    ) -> Result<Vec<PageRevisionRef>> {
        ensure!(
            !self.read(scope, library)?.archived,
            "knowledge library is archived"
        );
        let tx = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let result = commit_in_transaction(&tx, &self.objects, library, request_key, pages, lease)?;
        tx.commit()?;
        Ok(result)
    }

    pub fn read_page(
        &self,
        scope: &KnowledgeScope,
        library: &str,
        page: &str,
        revision: Option<&str>,
    ) -> Result<StoredPage> {
        self.read(scope, library)?;
        let (current,human_edited):(String,bool)=self.connection.query_row("SELECT current_revision,human_edited FROM knowledge_pages WHERE library_id=?1 AND page_id=?2",params![library,page],|r|Ok((r.get(0)?,r.get(1)?))).optional()?.ok_or_else(||anyhow::anyhow!("knowledge page not found"))?;
        let revision = revision.unwrap_or(&current);
        let (base,title,kind,hash,citations,related,meta):(Option<String>,String,String,String,String,String,Option<String>)=self.connection.query_row("SELECT base_revision,title,kind,body_hash,citations_json,related_json,meta_json FROM knowledge_page_revisions WHERE library_id=?1 AND page_id=?2 AND revision_id=?3",params![library,page,revision],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?))).optional()?.ok_or_else(||anyhow::anyhow!("knowledge page revision not found"))?;
        let protected_lines = if human_edited {
            human_authored_lines(&self.connection, &self.objects, library, page, revision)?
        } else {
            Vec::new()
        };
        Ok(StoredPage {
            revision_id: revision.into(),
            human_edited,
            protected_lines,
            draft: KnowledgePageDraft {
                page_id: page.into(),
                expected_revision: base,
                title,
                kind: serde_json::from_str(&kind)?,
                markdown: self.objects.read(library, &hash)?,
                citations: serde_json::from_str(&citations)?,
                related_page_ids: serde_json::from_str(&related)?,
                meta: decode_meta(meta.as_deref())?,
            },
        })
    }
}

impl KnowledgeCatalog {
    pub fn list_pages(
        &self,
        scope: &KnowledgeScope,
        library: &str,
        after_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<kcoder_types::knowledge::KnowledgePageSummary>> {
        self.read(scope, library)?;
        ensure!((1..=100).contains(&limit), "page limit must be 1..100");
        let mut statement=self.connection.prepare("SELECT p.page_id,p.current_revision,r.title,r.kind,p.human_edited,r.meta_json FROM knowledge_pages p JOIN knowledge_page_revisions r ON r.library_id=p.library_id AND r.page_id=p.page_id AND r.revision_id=p.current_revision WHERE p.library_id=?1 AND p.page_id>?2 ORDER BY p.page_id LIMIT ?3")?;
        let rows = statement.query_map(
            params![library, after_id.unwrap_or(""), limit as i64],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, bool>(4)?,
                    r.get::<_, Option<String>>(5)?,
                ))
            },
        )?;
        rows.map(|row| {
            let (id, revision, title, kind, human, meta) = row?;
            let unverified_count = self.open_finding_count(library, &id, &revision)?;
            let open_conflict_count =
                crate::conflicts::open_count(&self.connection, library, &id, &revision)?;
            let description = decode_meta(meta.as_deref())?.description;
            Ok(kcoder_types::knowledge::KnowledgePageSummary {
                page_id: id,
                revision_id: revision,
                title,
                kind: serde_json::from_str(&kind)?,
                human_edited: human,
                unverified_count,
                open_conflict_count,
                description,
            })
        })
        .collect()
    }
}

pub(crate) fn commit_in_transaction(
    transaction: &rusqlite::Connection,
    objects: &crate::objects::ObjectStore,
    library: &str,
    request_key: &str,
    pages: Vec<KnowledgePageDraft>,
    lease: Option<&crate::WikiJobLease>,
) -> Result<Vec<PageRevisionRef>> {
    require_active(transaction, library)?;
    ensure!(
        !request_key.is_empty() && request_key.len() <= 128,
        "invalid request key"
    );
    ensure!(
        !pages.is_empty() && pages.len() <= 32,
        "invalid changeset size"
    );
    let payload = serde_json::to_vec(&pages)?;
    ensure!(
        payload.len() <= crate::ingest::WIKI_MAX_PROPOSAL_BYTES,
        "changeset too large"
    );
    let payload_hash = digest(&payload);
    if let Some(lease) = lease {
        crate::jobs::require_lease(transaction, library, lease)?;
    }
    let prior:Option<(String,String)>=transaction.query_row("SELECT payload_hash,result_json FROM knowledge_commits WHERE library_id=?1 AND request_key=?2",params![library,request_key],|r| Ok((r.get(0)?,r.get(1)?))).optional()?;
    if let Some((hash, result)) = prior {
        ensure!(hash == payload_hash, "idempotency conflict");
        return Ok(serde_json::from_str(&result)?);
    }
    let mut existing = BTreeMap::new();
    let mut ids = BTreeSet::new();
    for page in &pages {
        ids.insert(page.page_id.as_str());
        ids.extend(page.related_page_ids.iter().map(String::as_str));
    }
    for id in ids {
        let found=transaction.query_row("SELECT current_revision,human_edited FROM knowledge_pages WHERE library_id=?1 AND page_id=?2",params![library,id],|row| Ok(ExistingPage {revision:row.get(0)?,human_edited:row.get(1)?})).optional()?;
        if let Some(found) = found {
            existing.insert(id.to_owned(), found);
        }
    }
    let mut evidence = Vec::new();
    let mut evidence_keys = BTreeSet::new();
    let mut missing_evidence = None;
    for (page_index, page) in pages.iter().enumerate() {
        for (citation_index, citation) in page.citations.iter().enumerate() {
            let key = (
                &citation.source_id,
                &citation.revision_id,
                &citation.chunk_id,
            );
            if !evidence_keys.insert(key) {
                continue;
            }
            let text:Option<String>=transaction.query_row("SELECT text FROM knowledge_chunks WHERE library_id=?1 AND source_id=?2 AND revision_id=?3 AND chunk_id=?4",params![library,key.0,key.1,key.2],|r|r.get(0)).optional()?;
            if let Some(text) = text {
                evidence.push(EvidenceChunk {
                    source_id: key.0.clone(),
                    revision_id: key.1.clone(),
                    chunk_id: key.2.clone(),
                    text,
                });
            } else if missing_evidence.is_none() {
                missing_evidence = Some((
                    page_index,
                    citation_index,
                    citation.source_id.clone(),
                    citation.revision_id.clone(),
                ));
            }
        }
    }
    let validated = match validate_generated_changes(pages, &existing, &evidence) {
        Err(error)
            if error
                .downcast_ref::<crate::ingest::WikiCandidateFailure>()
                .is_some_and(|failure| failure.code == "wiki_evidence_reference_missing") =>
        {
            let (page, citation, source, revision) =
                missing_evidence.expect("missing evidence was resolved by the host");
            // Evidence rows contain only successfully matched tuples. Resolve the
            // failing identity against this authorized library, not that partial set.
            let source_exists: bool = transaction.query_row(
                "SELECT EXISTS(SELECT 1 FROM knowledge_sources WHERE library_id=?1 AND source_id=?2)",
                params![library, source], |row| row.get(0))?;
            let revision_exists: bool = transaction.query_row(
                "SELECT EXISTS(SELECT 1 FROM knowledge_sources WHERE library_id=?1 AND source_id=?2 AND revision_id=?3)",
                params![library, source, revision], |row| row.get(0))?;
            let (code, field) = if !source_exists {
                ("wiki_evidence_source_missing", "sourceId")
            } else if !revision_exists {
                ("wiki_evidence_revision_missing", "revisionId")
            } else {
                ("wiki_evidence_chunk_missing", "chunkId")
            };
            return Err(crate::ingest::WikiCandidateFailure {
                stage: "commit_validation",
                code,
                field: format!("/pages/{page}/citations/{citation}/{field}"),
            }
            .into());
        }
        result => result?,
    };
    if validated.requires_review() {
        let approved:bool=transaction.query_row("SELECT EXISTS(SELECT 1 FROM knowledge_review_receipts WHERE library_id=?1 AND commit_key=?2 AND payload_hash=?3 AND accepted=1)",params![library,request_key,payload_hash],|r|r.get(0))?;
        if !approved {
            return Err(crate::reviews::ReviewRequired.into());
        }
    }
    let mut result = Vec::new();
    for page in validated.pages() {
        let revision_id = uuid::Uuid::new_v4().to_string();
        let hash = objects.put(library, &page.markdown)?;
        let sequence:i64=transaction.query_row("SELECT COALESCE(MAX(revision_sequence),0)+1 FROM knowledge_page_revisions WHERE library_id=?1 AND page_id=?2",params![library,page.page_id],|r|r.get(0))?;
        transaction.execute("INSERT INTO knowledge_page_revisions(library_id,page_id,revision_id,base_revision,title,kind,body_hash,citations_json,related_json,revision_sequence,meta_json) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",params![library,page.page_id,revision_id,page.expected_revision,page.title,serde_json::to_string(&page.kind)?,hash,serde_json::to_string(&page.citations)?,serde_json::to_string(&page.related_page_ids)?,sequence,encode_meta(&page.meta)?])?;
        transaction.execute("INSERT INTO knowledge_pages(library_id,page_id,current_revision,human_edited) VALUES(?1,?2,?3,0) ON CONFLICT(library_id,page_id) DO UPDATE SET current_revision=excluded.current_revision",params![library,page.page_id,revision_id])?;
        crate::search::replace_index_with_meta(
            transaction,
            library,
            &page.page_id,
            &revision_id,
            &page.title,
            &page.markdown,
            &page.meta,
        )?;
        if let Some(base) = &page.expected_revision {
            crate::conflicts::carry_forward(
                transaction,
                library,
                &page.page_id,
                base,
                &revision_id,
                &page.markdown,
            )?;
        }
        result.push(PageRevisionRef {
            page_id: page.page_id.clone(),
            revision_id,
        });
    }
    transaction.execute("INSERT INTO knowledge_commits(library_id,request_key,payload_hash,result_json) VALUES(?1,?2,?3,?4)",params![library,request_key,payload_hash,serde_json::to_string(&result)?])?;
    Ok(result)
}

pub(crate) fn require_active(connection: &rusqlite::Connection, library: &str) -> Result<()> {
    let (archived, deleted_at_ms, purge_pending, purged_at_ms): (
        bool,
        Option<i64>,
        bool,
        Option<i64>,
    ) = connection.query_row(
        "SELECT archived,deleted_at_ms,purge_pending,purged_at_ms FROM libraries WHERE id=?1",
        [library],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )?;
    ensure!(
        deleted_at_ms.is_none() && !purge_pending && purged_at_ms.is_none(),
        "knowledge library is in the trash"
    );
    ensure!(!archived, "knowledge library is archived");
    Ok(())
}
