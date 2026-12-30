//! Durable source conflicts. A conflict is an unresolved disagreement between
//! sources (or between a source and human-written text) about the same subject
//! under the same conditions. It never blocks publication and never selects a
//! side: it is recorded on the published revision, anchored to exact body text,
//! and carried to later revisions only while that text remains. Decisions are
//! append-only human judgements bound to the revision they were made on.
use crate::{KnowledgeCatalog, KnowledgeScope, PageRevisionRef};
use anyhow::{Result, ensure};
use kcoder_types::knowledge::KnowledgePageDraft;
use kcoder_types::wiki_findings::{
    WikiConflictDecisionKind, WikiConflictRecord, WikiConflictSeverity, WikiConflictStatus,
    WikiConflictType, WikiPageConflict,
};
use rusqlite::{OptionalExtension, params};

/// Most open conflicts returned by one library listing.
pub const MAX_CONFLICT_LIST: usize = 200;

fn identity(parts: &[&str]) -> String {
    crate::objects::digest(parts.join("\0").as_bytes())[..32].to_owned()
}

fn enum_name<T: serde::Serialize>(value: &T) -> Result<String> {
    Ok(serde_json::to_value(value)?
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("enum did not serialize as a string"))?
        .to_owned())
}

fn enum_value<T: serde::de::DeserializeOwned>(raw: &str) -> rusqlite::Result<T> {
    serde_json::from_value(serde_json::Value::String(raw.into())).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
    })
}

/// 1-based body lines covered by the first occurrence of `anchor`.
pub(crate) fn anchor_lines(body: &str, anchor: &str) -> Option<(usize, usize)> {
    if anchor.trim().is_empty() {
        return None;
    }
    let start = body.find(anchor)?;
    let first = body[..start].matches('\n').count() + 1;
    let last = first + anchor.trim_end_matches('\n').matches('\n').count();
    Some((first, last))
}

/// Re-anchor open conflicts of `base` onto `revision` when their exact anchor
/// is still in the new body. Decided conflicts are never carried.
pub(crate) fn carry_forward(
    tx: &rusqlite::Connection,
    library: &str,
    page: &str,
    base: &str,
    revision: &str,
    body: &str,
) -> Result<()> {
    let mut statement = tx.prepare(
        "SELECT c.conflict_id,c.anchor FROM knowledge_conflict_placements p JOIN knowledge_page_conflicts c ON c.library_id=p.library_id AND c.conflict_id=p.conflict_id WHERE p.library_id=?1 AND p.page_id=?2 AND p.revision_id=?3 AND NOT EXISTS(SELECT 1 FROM knowledge_conflict_decisions d WHERE d.library_id=p.library_id AND d.conflict_id=p.conflict_id) ORDER BY c.conflict_id",
    )?;
    let open = statement
        .query_map(params![library, page, base], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (conflict, anchor) in open {
        if let Some((first, last)) = anchor_lines(body, &anchor) {
            tx.execute("INSERT OR IGNORE INTO knowledge_conflict_placements(library_id,conflict_id,page_id,revision_id,first_line,last_line) VALUES(?1,?2,?3,?4,?5,?6)",params![library,conflict,page,revision,first as i64,last as i64])?;
        }
    }
    Ok(())
}

/// Record new conflicts of one committed batch on the published revisions.
/// Idempotent; a conflict already carried to the revision with the same anchor
/// and type is not duplicated. Returns the number of conflicts now open on the
/// published revisions because of this batch.
#[allow(clippy::too_many_arguments)]
pub(crate) fn record(
    tx: &rusqlite::Connection,
    library: &str,
    job: &str,
    batch: usize,
    revisions: &[PageRevisionRef],
    pages: &[KnowledgePageDraft],
    conflicts: &[WikiConflictRecord],
    now: i64,
) -> Result<u32> {
    let mut recorded = 0;
    for conflict in conflicts.iter().take(WikiConflictRecord::MAX_PER_BATCH) {
        let Some(revision) = revisions
            .iter()
            .find(|revision| revision.page_id == conflict.page_id)
        else {
            continue;
        };
        let Some(page) = pages.iter().find(|page| page.page_id == conflict.page_id) else {
            continue;
        };
        if crate::objects::digest(page.markdown.as_bytes()) != conflict.body_hash {
            continue;
        }
        let Some((first, last)) = anchor_lines(&page.markdown, &conflict.anchor) else {
            continue;
        };
        let kind = enum_name(&conflict.conflict_type)?;
        let carried: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM knowledge_conflict_placements p JOIN knowledge_page_conflicts c ON c.library_id=p.library_id AND c.conflict_id=p.conflict_id WHERE p.library_id=?1 AND p.page_id=?2 AND p.revision_id=?3 AND c.anchor=?4 AND c.conflict_type=?5)",
            params![library, conflict.page_id, revision.revision_id, conflict.anchor, kind],
            |row| row.get(0),
        )?;
        if carried {
            continue;
        }
        let id = identity(&[
            "conflict",
            job,
            &batch.to_string(),
            &conflict.page_id,
            &kind,
            &conflict.anchor,
        ]);
        let inserted = tx.execute("INSERT OR IGNORE INTO knowledge_page_conflicts(library_id,conflict_id,page_id,recorded_revision,job_id,batch,conflict_type,severity,anchor,description,created_at_ms) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",params![library,id,conflict.page_id,revision.revision_id,job,batch as i64,kind,enum_name(&conflict.severity)?,conflict.anchor,conflict.description,now])?;
        tx.execute("INSERT OR IGNORE INTO knowledge_conflict_placements(library_id,conflict_id,page_id,revision_id,first_line,last_line) VALUES(?1,?2,?3,?4,?5,?6)",params![library,id,conflict.page_id,revision.revision_id,first as i64,last as i64])?;
        recorded += inserted as u32;
    }
    Ok(recorded)
}

/// Open conflicts on one revision; None when there are none.
pub(crate) fn open_count(
    connection: &rusqlite::Connection,
    library: &str,
    page: &str,
    revision: &str,
) -> Result<Option<u32>> {
    let count: i64 = connection.query_row(
        "SELECT COUNT(*) FROM knowledge_conflict_placements p WHERE p.library_id=?1 AND p.page_id=?2 AND p.revision_id=?3 AND NOT EXISTS(SELECT 1 FROM knowledge_conflict_decisions d WHERE d.library_id=p.library_id AND d.conflict_id=p.conflict_id)",
        params![library, page, revision],
        |row| row.get(0),
    )?;
    Ok((count > 0).then_some(count as u32))
}

const SELECT_CONFLICT: &str = "SELECT c.conflict_id,c.page_id,c.job_id,c.conflict_type,c.severity,c.anchor,c.description,c.created_at_ms,(SELECT p.revision_id FROM knowledge_conflict_placements p JOIN knowledge_page_revisions r ON r.library_id=p.library_id AND r.page_id=p.page_id AND r.revision_id=p.revision_id WHERE p.library_id=c.library_id AND p.conflict_id=c.conflict_id ORDER BY r.revision_sequence DESC LIMIT 1) AS placed,(SELECT current_revision FROM knowledge_pages g WHERE g.library_id=c.library_id AND g.page_id=c.page_id) AS current FROM knowledge_page_conflicts c";

struct Row {
    conflict_id: String,
    page_id: String,
    job_id: String,
    conflict_type: WikiConflictType,
    severity: WikiConflictSeverity,
    anchor: String,
    description: String,
    created_at_ms: i64,
    placed: Option<String>,
    current: Option<String>,
}

fn row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Row> {
    Ok(Row {
        conflict_id: row.get(0)?,
        page_id: row.get(1)?,
        job_id: row.get(2)?,
        conflict_type: enum_value(&row.get::<_, String>(3)?)?,
        severity: enum_value(&row.get::<_, String>(4)?)?,
        anchor: row.get(5)?,
        description: row.get(6)?,
        created_at_ms: row.get(7)?,
        placed: row.get(8)?,
        current: row.get(9)?,
    })
}

impl KnowledgeCatalog {
    fn conflict_from_row(&self, library: &str, row: Row) -> Result<WikiPageConflict> {
        let decision: Option<(String, i64)> = self
            .connection
            .query_row(
                "SELECT decision,created_at_ms FROM knowledge_conflict_decisions WHERE library_id=?1 AND conflict_id=?2 ORDER BY created_at_ms DESC,rowid DESC LIMIT 1",
                params![library, row.conflict_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let revision = row.placed.clone().unwrap_or_default();
        let (first_line, last_line): (i64, i64) = self
            .connection
            .query_row(
                "SELECT first_line,last_line FROM knowledge_conflict_placements WHERE library_id=?1 AND conflict_id=?2 AND revision_id=?3",
                params![library, row.conflict_id, revision],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .unwrap_or((1, 1));
        let status = match decision.as_ref().map(|(kind, _)| kind.as_str()) {
            Some("resolved") => WikiConflictStatus::Resolved,
            Some(_) => WikiConflictStatus::Dismissed,
            None if row.placed.is_some() && row.placed == row.current => WikiConflictStatus::Open,
            None => WikiConflictStatus::Stale,
        };
        Ok(WikiPageConflict {
            conflict_id: row.conflict_id,
            page_id: row.page_id,
            revision_id: revision,
            job_id: row.job_id,
            conflict_type: row.conflict_type,
            severity: row.severity,
            anchor: row.anchor,
            description: row.description,
            first_line: first_line as usize,
            last_line: last_line as usize,
            status,
            decided_at_ms: decision.map(|(_, at)| at as u64),
            created_at_ms: row.created_at_ms as u64,
        })
    }

    /// Conflicts recorded on one page. Without `include_closed`, only conflicts
    /// open on the current revision are returned.
    pub fn page_conflicts(
        &self,
        scope: &KnowledgeScope,
        library: &str,
        page: &str,
        include_closed: bool,
    ) -> Result<Vec<WikiPageConflict>> {
        self.read(scope, library)?;
        let mut statement = self.connection.prepare(&format!(
            "{SELECT_CONFLICT} WHERE c.library_id=?1 AND c.page_id=?2 ORDER BY c.created_at_ms,c.conflict_id LIMIT {MAX_CONFLICT_LIST}"
        ))?;
        let rows = statement
            .query_map(params![library, page], row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut conflicts = Vec::new();
        for row in rows {
            let conflict = self.conflict_from_row(library, row)?;
            if include_closed || conflict.status == WikiConflictStatus::Open {
                conflicts.push(conflict);
            }
        }
        conflicts.sort_by(|a, b| {
            a.severity
                .cmp(&b.severity)
                .then(a.first_line.cmp(&b.first_line))
        });
        Ok(conflicts)
    }

    /// Open conflicts across the library, most severe first, for review queues.
    pub fn open_conflicts(
        &self,
        scope: &KnowledgeScope,
        library: &str,
        limit: usize,
    ) -> Result<Vec<WikiPageConflict>> {
        self.read(scope, library)?;
        ensure!(
            (1..=MAX_CONFLICT_LIST).contains(&limit),
            "conflict limit must be 1..{MAX_CONFLICT_LIST}"
        );
        let mut statement = self.connection.prepare(&format!(
            "{SELECT_CONFLICT} WHERE c.library_id=?1 AND EXISTS(SELECT 1 FROM knowledge_conflict_placements p JOIN knowledge_pages g ON g.library_id=p.library_id AND g.page_id=p.page_id AND g.current_revision=p.revision_id WHERE p.library_id=c.library_id AND p.conflict_id=c.conflict_id) AND NOT EXISTS(SELECT 1 FROM knowledge_conflict_decisions d WHERE d.library_id=c.library_id AND d.conflict_id=c.conflict_id) ORDER BY CASE c.severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,c.created_at_ms,c.conflict_id LIMIT ?2"
        ))?;
        let rows = statement
            .query_map(params![library, limit as i64], row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows.into_iter()
            .map(|row| self.conflict_from_row(library, row))
            .collect()
    }

    /// Record a human decision on an open conflict. `expected_revision` must be
    /// the page revision the person reviewed; the request key makes retries safe.
    pub fn decide_conflict(
        &mut self,
        scope: &KnowledgeScope,
        library: &str,
        conflict: &str,
        expected_revision: &str,
        decision: WikiConflictDecisionKind,
        request_key: &str,
    ) -> Result<WikiPageConflict> {
        ensure!(
            !request_key.trim().is_empty() && request_key.len() <= 128,
            "invalid request key"
        );
        self.read(scope, library)?;
        let decision_name = enum_name(&decision)?;
        let tx = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        crate::pages::require_active(&tx, library)?;
        let prior: Option<(String, String, String)> = tx
            .query_row(
                "SELECT conflict_id,revision_id,decision FROM knowledge_conflict_decisions WHERE library_id=?1 AND request_key=?2",
                params![library, request_key],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        if let Some(prior) = prior {
            ensure!(
                prior
                    == (
                        conflict.to_owned(),
                        expected_revision.to_owned(),
                        decision_name.clone()
                    ),
                "idempotency conflict"
            );
        } else {
            let page: String = tx
                .query_row(
                    "SELECT page_id FROM knowledge_page_conflicts WHERE library_id=?1 AND conflict_id=?2",
                    params![library, conflict],
                    |row| row.get(0),
                )
                .optional()?
                .ok_or_else(|| anyhow::anyhow!("knowledge conflict not found"))?;
            let current: String = tx.query_row(
                "SELECT current_revision FROM knowledge_pages WHERE library_id=?1 AND page_id=?2",
                params![library, page],
                |row| row.get(0),
            )?;
            ensure!(
                current == expected_revision,
                "Wiki page changed; reload it before deciding this conflict"
            );
            let open: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM knowledge_conflict_placements WHERE library_id=?1 AND conflict_id=?2 AND revision_id=?3) AND NOT EXISTS(SELECT 1 FROM knowledge_conflict_decisions WHERE library_id=?1 AND conflict_id=?2)",
                params![library, conflict, current],
                |row| row.get(0),
            )?;
            ensure!(open, "knowledge conflict is not open");
            tx.execute("INSERT INTO knowledge_conflict_decisions(library_id,decision_id,conflict_id,revision_id,decision,request_key,created_at_ms) VALUES(?1,?2,?3,?4,?5,?6,?7)",params![library,identity(&["conflict-decision",request_key]),conflict,expected_revision,decision_name,request_key,crate::jobs::now_ms()?])?;
        }
        tx.commit()?;
        let mut statement = self.connection.prepare(&format!(
            "{SELECT_CONFLICT} WHERE c.library_id=?1 AND c.conflict_id=?2"
        ))?;
        let found = statement.query_row(params![library, conflict], row)?;
        drop(statement);
        self.conflict_from_row(library, found)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::KnowledgeCatalog;
    use kcoder_types::knowledge::{
        KnowledgeCitation, KnowledgePageDraft, KnowledgePageKind, KnowledgePageMeta,
    };
    use kcoder_types::wiki_findings::WikiConflictRecord;

    const P1: &str = "7f0c8a52-3b7e-4d6a-9a43-1f2e5d6c7b80";

    struct Setup {
        _dir: tempfile::TempDir,
        store: KnowledgeCatalog,
        scope: KnowledgeScope,
        library: String,
        citation: KnowledgeCitation,
    }

    fn setup() -> Result<Setup> {
        let dir = tempfile::tempdir()?;
        let mut store = KnowledgeCatalog::open(&dir.path().join("state.sqlite"))?;
        let scope = KnowledgeScope::from_authenticated_host("alice", "local")?;
        let library = store.create(&scope, "wiki", "Wiki", "")?.id;
        let source = store.import_text(
            &scope,
            &library,
            "source",
            "Guide",
            "Exports require sign-in. Exports work without sign-in.",
        )?;
        Ok(Setup {
            _dir: dir,
            store,
            scope,
            library,
            citation: KnowledgeCitation {
                source_id: source.source_id,
                revision_id: source.revision_id,
                chunk_id: "chunk-1".into(),
                quote: "Exports require sign-in.".into(),
            },
        })
    }

    fn page(
        id: &str,
        base: Option<&str>,
        body: &str,
        citation: &KnowledgeCitation,
    ) -> KnowledgePageDraft {
        KnowledgePageDraft {
            page_id: id.into(),
            expected_revision: base.map(String::from),
            kind: KnowledgePageKind::Comparison,
            title: "Export access".into(),
            markdown: body.into(),
            citations: vec![citation.clone()],
            related_page_ids: vec![],
            meta: KnowledgePageMeta {
                description: Some("Who may export reports and how.".into()),
                tags: vec!["export-access".into()],
                aliases: vec!["Report download".into()],
            },
        }
    }

    fn record_one(
        setup: &mut Setup,
        revision: &PageRevisionRef,
        draft: &KnowledgePageDraft,
        anchor: &str,
        severity: WikiConflictSeverity,
    ) -> Result<u32> {
        let (first_line, last_line) = anchor_lines(&draft.markdown, anchor).unwrap();
        let entry = WikiConflictRecord {
            page_id: draft.page_id.clone(),
            conflict_type: WikiConflictType::Fact,
            severity,
            anchor: anchor.into(),
            description: "Guide and policy disagree on sign-in.".into(),
            first_line,
            last_line,
            body_hash: crate::objects::digest(draft.markdown.as_bytes()),
        };
        let tx = setup.store.connection.transaction()?;
        let count = record(
            &tx,
            &setup.library,
            "job-1",
            0,
            std::slice::from_ref(revision),
            std::slice::from_ref(draft),
            &[entry.clone(), entry],
            1,
        )?;
        tx.commit()?;
        Ok(count)
    }

    #[test]
    fn metadata_is_stored_listed_and_searchable_by_alias_and_tag() -> Result<()> {
        let mut setup = setup()?;
        let draft = page(P1, None, "Exports require sign-in.", &setup.citation);
        let revision = setup.store.commit_generated_pages(
            &setup.scope,
            &setup.library,
            "c1",
            vec![draft.clone()],
        )?;
        let stored = setup
            .store
            .read_page(&setup.scope, &setup.library, P1, None)?;
        assert_eq!(stored.draft.meta, draft.meta);
        assert_eq!(stored.draft.kind, KnowledgePageKind::Comparison);
        let listed = setup
            .store
            .list_pages(&setup.scope, &setup.library, None, 10)?;
        assert_eq!(
            listed[0].description.as_deref(),
            Some("Who may export reports and how.")
        );
        for query in ["Report download", "export-access"] {
            let hits = setup.store.search(&setup.scope, &setup.library, query, 5)?;
            assert!(
                hits.iter().any(|hit| hit.document_id == P1),
                "{query}: {hits:?}"
            );
        }
        // Human edits keep metadata and attribute their new lines to a person.
        let edited = setup.store.edit_page(
            &setup.scope,
            &setup.library,
            P1,
            &revision[0].revision_id,
            "edit-1",
            "Export access",
            "Exports require sign-in.\nOnly admins may export payroll.",
        )?;
        let stored =
            setup
                .store
                .read_page(&setup.scope, &setup.library, P1, Some(&edited.revision_id))?;
        assert_eq!(stored.draft.meta, draft.meta);
        assert_eq!(stored.protected_lines, ["Only admins may export payroll."]);
        Ok(())
    }

    #[test]
    fn conflicts_are_recorded_carried_while_anchored_and_decided_once() -> Result<()> {
        let mut setup = setup()?;
        let anchor = "It is unclear whether export requires sign-in.";
        let body = format!("Exports require sign-in.\n{anchor}");
        let first = page(P1, None, &body, &setup.citation);
        let v1 = setup.store.commit_generated_pages(
            &setup.scope,
            &setup.library,
            "c1",
            vec![first.clone()],
        )?;
        assert_eq!(
            record_one(
                &mut setup,
                &v1[0],
                &first,
                anchor,
                WikiConflictSeverity::High
            )?,
            1
        );
        // Replaying the same batch records nothing new.
        assert_eq!(
            record_one(
                &mut setup,
                &v1[0],
                &first,
                anchor,
                WikiConflictSeverity::High
            )?,
            0
        );
        let open = setup
            .store
            .page_conflicts(&setup.scope, &setup.library, P1, false)?;
        assert_eq!(open.len(), 1);
        assert_eq!((open[0].first_line, open[0].last_line), (2, 2));
        assert_eq!(open[0].status, WikiConflictStatus::Open);
        let listed = setup
            .store
            .list_pages(&setup.scope, &setup.library, None, 10)?;
        assert_eq!(listed[0].open_conflict_count, Some(1));

        // A model update that keeps the anchor carries the conflict.
        let second = page(
            P1,
            Some(&v1[0].revision_id),
            &format!("Intro line.\n{body}"),
            &setup.citation,
        );
        let v2 = setup.store.commit_generated_pages(
            &setup.scope,
            &setup.library,
            "c2",
            vec![second.clone()],
        )?;
        let open = setup
            .store
            .page_conflicts(&setup.scope, &setup.library, P1, false)?;
        assert_eq!(open.len(), 1);
        assert_eq!(open[0].revision_id, v2[0].revision_id);
        assert_eq!(open[0].first_line, 3);
        // Re-recording the same anchor on the carried revision is not a duplicate.
        assert_eq!(
            record_one(
                &mut setup,
                &v2[0],
                &second,
                anchor,
                WikiConflictSeverity::Low
            )?,
            0
        );

        // A decision needs the reviewed revision and is idempotent by key.
        assert!(
            setup
                .store
                .decide_conflict(
                    &setup.scope,
                    &setup.library,
                    &open[0].conflict_id,
                    &v1[0].revision_id,
                    WikiConflictDecisionKind::Dismissed,
                    "d0",
                )
                .is_err()
        );
        let decided = setup.store.decide_conflict(
            &setup.scope,
            &setup.library,
            &open[0].conflict_id,
            &v2[0].revision_id,
            WikiConflictDecisionKind::Dismissed,
            "d1",
        )?;
        assert_eq!(decided.status, WikiConflictStatus::Dismissed);
        assert_eq!(
            setup.store.decide_conflict(
                &setup.scope,
                &setup.library,
                &open[0].conflict_id,
                &v2[0].revision_id,
                WikiConflictDecisionKind::Dismissed,
                "d1",
            )?,
            decided
        );
        assert!(
            setup
                .store
                .decide_conflict(
                    &setup.scope,
                    &setup.library,
                    &open[0].conflict_id,
                    &v2[0].revision_id,
                    WikiConflictDecisionKind::Resolved,
                    "d1",
                )
                .is_err()
        );
        assert!(
            setup
                .store
                .page_conflicts(&setup.scope, &setup.library, P1, false)?
                .is_empty()
        );
        Ok(())
    }

    #[test]
    fn editing_the_anchor_away_leaves_the_conflict_stale() -> Result<()> {
        let mut setup = setup()?;
        let anchor = "It is unclear whether export requires sign-in.";
        let low = "Background differs between drafts.";
        let first = page(
            P1,
            None,
            &format!("Exports require sign-in.\n{anchor}\n{low}"),
            &setup.citation,
        );
        let v1 = setup.store.commit_generated_pages(
            &setup.scope,
            &setup.library,
            "c1",
            vec![first.clone()],
        )?;
        record_one(
            &mut setup,
            &v1[0],
            &first,
            anchor,
            WikiConflictSeverity::Medium,
        )?;
        record_one(&mut setup, &v1[0], &first, low, WikiConflictSeverity::Low)?;
        let queue = setup
            .store
            .open_conflicts(&setup.scope, &setup.library, 10)?;
        assert_eq!(
            queue.iter().map(|c| c.severity).collect::<Vec<_>>(),
            [WikiConflictSeverity::Medium, WikiConflictSeverity::Low]
        );
        // A person removes the first anchor but keeps the second.
        let edited = setup.store.edit_page(
            &setup.scope,
            &setup.library,
            P1,
            &v1[0].revision_id,
            "edit",
            "Export access",
            &format!("Exports require sign-in for all users.\n{low}"),
        )?;
        let all = setup
            .store
            .page_conflicts(&setup.scope, &setup.library, P1, true)?;
        let status = |anchor: &str| all.iter().find(|c| c.anchor == anchor).unwrap().status;
        assert_eq!(status(anchor), WikiConflictStatus::Stale);
        assert_eq!(status(low), WikiConflictStatus::Open);
        let queue = setup
            .store
            .open_conflicts(&setup.scope, &setup.library, 10)?;
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0].revision_id, edited.revision_id);
        assert_eq!(queue[0].first_line, 2);
        Ok(())
    }

    #[test]
    fn anchors_resolve_to_body_lines() {
        let body = "# Title\n\nFirst claim.\nSecond claim spans\ntwo lines.";
        assert_eq!(anchor_lines(body, "First claim."), Some((3, 3)));
        assert_eq!(
            anchor_lines(body, "Second claim spans\ntwo lines."),
            Some((4, 5))
        );
        assert_eq!(anchor_lines(body, "missing"), None);
        assert_eq!(anchor_lines(body, "  "), None);
    }
}
