//! Reconciling a write whose receipt was lost: read the server state and decide whether
//! the change is there. Reconciliation only reads; it never resends.
//!
//! | Operation | Evidence |
//! | --- | --- |
//! | document upload | the receipt's document, else the newest documents of the knowledge base with the same `contentHash` (file, text) or source URL |
//! | knowledge base create | knowledge bases with the same name created after the operation started |
//! | knowledge base / document update | the requested fields equal the current ones |
//! | delete | the object is gone or `deleting` |
//! | reparse | processing restarted (active status, or processed after the operation started) |
//! | cancel | the document is `cancelled` |
//! | chunk edit | the current content hash equals the edited content's hash (`notApplied` when it still equals the base version) |
use crate::adapter::{DocFilter, DocPatch, KbPatch};
use crate::error::SourceResult;
use crate::session::Authorized;
use crate::upload::sha256_hex;
use crate::write::{doc_digest, kb_digest};
use kcoder_types::knowledge_hub::{
    KnowledgeHubChunk, KnowledgeHubDocument, KnowledgeHubDocumentStatusKind as Status,
    KnowledgeHubErrorCode as Code, KnowledgeHubKnowledgeBase, KnowledgeHubOperation,
    KnowledgeHubOperationKind as Kind, KnowledgeHubReconcileOutcome as Outcome,
    KnowledgeHubUploadSourceKind,
};

/// Clock difference tolerated between the run target and the server.
const SKEW_MS: i64 = 10 * 60 * 1000;
/// Newest documents scanned for an upload without a recorded document ID.
const SCAN_PAGES: usize = 3;
const SCAN_PAGE_SIZE: u32 = 100;

/// The reconciled journal entry and the server object it was checked against.
#[derive(Debug, Clone)]
pub struct Reconciled {
    pub operation: KnowledgeHubOperation,
    pub document: Option<KnowledgeHubDocument>,
    pub knowledge_base: Option<KnowledgeHubKnowledgeBase>,
    pub chunk: Option<KnowledgeHubChunk>,
}

#[derive(Debug, Clone)]
pub(crate) struct Decision {
    pub outcome: Outcome,
    pub doc_id: Option<String>,
    pub kb_id: Option<String>,
    pub document: Option<KnowledgeHubDocument>,
    pub knowledge_base: Option<KnowledgeHubKnowledgeBase>,
    pub chunk: Option<KnowledgeHubChunk>,
}

impl Decision {
    fn of(outcome: Outcome) -> Self {
        Self {
            outcome,
            doc_id: None,
            kb_id: None,
            document: None,
            knowledge_base: None,
            chunk: None,
        }
    }

    fn document(outcome: Outcome, document: KnowledgeHubDocument) -> Self {
        Self {
            doc_id: Some(document.id.clone()),
            kb_id: Some(document.kb_id.clone()),
            document: Some(document),
            ..Self::of(outcome)
        }
    }

    fn knowledge_base(outcome: Outcome, kb: KnowledgeHubKnowledgeBase) -> Self {
        Self {
            kb_id: Some(kb.id.clone()),
            knowledge_base: Some(kb),
            ..Self::of(outcome)
        }
    }
}

/// Milliseconds since the epoch of an RFC 3339 UTC timestamp (`...Z` or `+00:00`).
pub(crate) fn parse_rfc3339_ms(value: &str) -> Option<i64> {
    let bytes = value.as_bytes();
    if bytes.len() < 20 || bytes[4] != b'-' || bytes[7] != b'-' || bytes[10] != b'T' {
        return None;
    }
    let number = |range: std::ops::Range<usize>| value.get(range)?.parse::<i64>().ok();
    let (year, month, day) = (number(0..4)?, number(5..7)?, number(8..10)?);
    let (hour, minute, second) = (number(11..13)?, number(14..16)?, number(17..19)?);
    let rest = &value[19..];
    let (fraction, zone) = match rest.strip_prefix('.') {
        Some(tail) => {
            let digits = tail.bytes().take_while(u8::is_ascii_digit).count();
            let millis = tail[..digits.min(3)]
                .parse::<i64>()
                .ok()
                .map(|value| value * 10_i64.pow(3 - digits.min(3) as u32))
                .unwrap_or(0);
            (millis, &tail[digits..])
        }
        None => (0, rest),
    };
    let offset_minutes = match zone {
        "Z" | "z" => 0,
        zone if zone.len() == 6 && matches!(&zone[..1], "+" | "-") => {
            let sign = if zone.starts_with('-') { -1 } else { 1 };
            sign * (zone[1..3].parse::<i64>().ok()? * 60 + zone[4..6].parse::<i64>().ok()?)
        }
        _ => return None,
    };
    // Days from the civil date (Howard Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let seconds = days * 86_400 + hour * 3600 + minute * 60 + second - offset_minutes * 60;
    Some(seconds * 1000 + fraction)
}

fn after_start(timestamp: &str, operation: &KnowledgeHubOperation) -> bool {
    parse_rfc3339_ms(timestamp).is_some_and(|at| at >= operation.created_at_ms - SKEW_MS)
}

fn gone(error: &crate::SourceError) -> bool {
    error.code == Code::NotFound
}

/// Decide what the server state shows for `operation`.
pub(crate) async fn decide(
    auth: &Authorized,
    operation: &KnowledgeHubOperation,
) -> SourceResult<Decision> {
    let scope = auth.scope();
    let adapter = &auth.adapter;
    let target = &operation.target;
    match operation.kind {
        Kind::DocUpload => {
            if let Some(doc_id) = &target.doc_id {
                return match adapter.doc_get(scope, doc_id).await {
                    Ok(document) => Ok(Decision::document(Outcome::Applied, document)),
                    Err(error) if gone(&error) => Ok(Decision::of(Outcome::Indeterminate)),
                    Err(error) => Err(error),
                };
            }
            let Some(kb_id) = &target.kb_id else {
                return Ok(Decision::of(Outcome::Indeterminate));
            };
            let Some(source) = &operation.source else {
                return Ok(Decision::of(Outcome::Indeterminate));
            };
            let mut cursor: Option<String> = None;
            let mut url_candidates = Vec::new();
            for _ in 0..SCAN_PAGES {
                let page = match adapter
                    .doc_list(
                        scope,
                        kb_id,
                        &DocFilter::default(),
                        cursor.as_deref(),
                        Some(SCAN_PAGE_SIZE),
                    )
                    .await
                {
                    Ok(page) => page,
                    Err(error) if gone(&error) => return Ok(Decision::of(Outcome::NotApplied)),
                    Err(error) => return Err(error),
                };
                for document in page.items {
                    let matched = match source.kind {
                        KnowledgeHubUploadSourceKind::File | KnowledgeHubUploadSourceKind::Text => {
                            source.sha256.as_ref().is_some_and(|sha| {
                                document.content_hash.as_deref()
                                    == Some(format!("sha256:{sha}").as_str())
                            })
                        }
                        KnowledgeHubUploadSourceKind::Url => {
                            let same_url = document.source_url.as_ref().is_some_and(|url| {
                                source.sha256.as_deref()
                                    == Some(sha256_hex(url.as_bytes()).as_str())
                            });
                            if !same_url
                                && document.source_type == "url"
                                && after_start(&document.created_at, operation)
                                && document.source_url.as_ref().is_some_and(|url| {
                                    url::Url::parse(url)
                                        .ok()
                                        .and_then(|url| url.host_str().map(str::to_owned))
                                        == source.url_host
                                })
                            {
                                url_candidates.push(document.clone());
                            }
                            same_url
                        }
                    };
                    if matched {
                        return Ok(Decision::document(Outcome::Applied, document));
                    }
                }
                match page.next_cursor {
                    Some(next) => cursor = Some(next),
                    None => break,
                }
            }
            Ok(match url_candidates.len() {
                0 => Decision::of(Outcome::NotApplied),
                1 => Decision::document(Outcome::Applied, url_candidates.remove(0)),
                _ => Decision::of(Outcome::Indeterminate),
            })
        }
        Kind::Console => Ok(Decision::of(Outcome::Indeterminate)),
        Kind::KbCreate => {
            if let Some(kb_id) = &target.kb_id {
                return match adapter.kb_get(scope, kb_id).await {
                    Ok(kb) => Ok(Decision::knowledge_base(Outcome::Applied, kb)),
                    Err(error) if gone(&error) => Ok(Decision::of(Outcome::Indeterminate)),
                    Err(error) => Err(error),
                };
            }
            let Some(name) = &operation.label else {
                return Ok(Decision::of(Outcome::Indeterminate));
            };
            let page = adapter
                .kb_list(scope, Some(name), None, Some(SCAN_PAGE_SIZE))
                .await?;
            let mut matches: Vec<_> = page
                .items
                .into_iter()
                .filter(|kb| &kb.name == name && after_start(&kb.created_at, operation))
                .collect();
            Ok(match matches.len() {
                0 => Decision::of(Outcome::NotApplied),
                1 => Decision::knowledge_base(Outcome::Applied, matches.remove(0)),
                _ => Decision::of(Outcome::Indeterminate),
            })
        }
        Kind::KbUpdate | Kind::KbDelete => {
            let Some(kb_id) = &target.kb_id else {
                return Ok(Decision::of(Outcome::Indeterminate));
            };
            let kb = match adapter.kb_get(scope, kb_id).await {
                Ok(kb) => kb,
                Err(error) if gone(&error) => {
                    return Ok(Decision::of(if operation.kind == Kind::KbDelete {
                        Outcome::Applied
                    } else {
                        Outcome::Indeterminate
                    }));
                }
                Err(error) => return Err(error),
            };
            let outcome = if operation.kind == Kind::KbDelete {
                if kb.status == "deleting" {
                    Outcome::Applied
                } else {
                    Outcome::NotApplied
                }
            } else {
                kb_update_outcome(operation, &kb)
            };
            Ok(Decision::knowledge_base(outcome, kb))
        }
        Kind::DocUpdate | Kind::DocDelete | Kind::DocReparse | Kind::DocCancel => {
            let Some(doc_id) = &target.doc_id else {
                return Ok(Decision::of(Outcome::Indeterminate));
            };
            let document = match adapter.doc_get(scope, doc_id).await {
                Ok(document) => document,
                Err(error) if gone(&error) => {
                    return Ok(Decision::of(if operation.kind == Kind::DocDelete {
                        Outcome::Applied
                    } else {
                        Outcome::Indeterminate
                    }));
                }
                Err(error) => return Err(error),
            };
            let outcome = match operation.kind {
                Kind::DocDelete => {
                    if document.status == Status::Deleting {
                        Outcome::Applied
                    } else {
                        Outcome::NotApplied
                    }
                }
                Kind::DocReparse => {
                    let restarted = matches!(
                        document.status,
                        Status::Queued | Status::Processing | Status::Finalizing
                    ) || document
                        .processed_at
                        .as_deref()
                        .is_some_and(|at| after_start(at, operation));
                    if restarted {
                        Outcome::Applied
                    } else {
                        Outcome::NotApplied
                    }
                }
                Kind::DocCancel => {
                    if document.status == Status::Cancelled {
                        Outcome::Applied
                    } else {
                        Outcome::NotApplied
                    }
                }
                _ => doc_update_outcome(operation, &document),
            };
            Ok(Decision::document(outcome, document))
        }
        Kind::ChunkUpdate => {
            let Some(chunk_id) = &target.chunk_id else {
                return Ok(Decision::of(Outcome::Indeterminate));
            };
            let chunk = match adapter.chunk_get(scope, chunk_id).await {
                Ok(chunk) => chunk,
                Err(error) if gone(&error) => return Ok(Decision::of(Outcome::Indeterminate)),
                Err(error) => return Err(error),
            };
            let requested = operation.request_digest.as_deref();
            let outcome = match requested.and_then(|digest| digest.strip_prefix("enabled:")) {
                Some(enabled) => {
                    if enabled == chunk.enabled.to_string() {
                        Outcome::Applied
                    } else {
                        Outcome::NotApplied
                    }
                }
                None => {
                    let current = chunk.content_hash.as_deref();
                    if current.is_some() && current == requested {
                        Outcome::Applied
                    } else if current.is_some() && current == operation.prior_digest.as_deref() {
                        Outcome::NotApplied
                    } else {
                        Outcome::Indeterminate
                    }
                }
            };
            Ok(Decision {
                doc_id: Some(chunk.doc_id.clone()),
                kb_id: Some(chunk.kb_id.clone()),
                chunk: Some(chunk),
                ..Decision::of(outcome)
            })
        }
    }
}

/// Compare only the fields the update named: recompute the digest from the current values
/// of those fields.
fn kb_update_outcome(
    operation: &KnowledgeHubOperation,
    current: &KnowledgeHubKnowledgeBase,
) -> Outcome {
    let Some(requested) = operation.request_digest.as_deref() else {
        return Outcome::Indeterminate;
    };
    if let Some(matches) = crate::kb_settings::matches(requested, current) {
        return if matches {
            Outcome::Applied
        } else {
            Outcome::Indeterminate
        };
    }
    let candidates = subsets3(
        Some(current.name.clone()),
        Some(current.description.clone()),
        Some(current.classification),
    );
    let applied = candidates
        .iter()
        .any(|(name, description, classification)| {
            kb_digest(&KbPatch {
                name: name.clone(),
                description: description.clone(),
                classification: *classification,
                workspace_readable: None,
                settings: None,
            }) == requested
        });
    if applied {
        Outcome::Applied
    } else {
        Outcome::NotApplied
    }
}

fn doc_update_outcome(
    operation: &KnowledgeHubOperation,
    document: &KnowledgeHubDocument,
) -> Outcome {
    let Some(requested) = operation.request_digest.as_deref() else {
        return Outcome::Indeterminate;
    };
    let title = [None, Some(document.title.clone())];
    let classification = [None, Some(document.classification)];
    let applied = title.iter().any(|title| {
        classification.iter().any(|classification| {
            doc_digest(&DocPatch {
                title: title.clone(),
                classification: *classification,
            }) == requested
        })
    });
    if applied {
        Outcome::Applied
    } else {
        Outcome::NotApplied
    }
}

type KbFields = (Option<String>, Option<String>, Option<u8>);

/// Every combination of present/absent fields, since the digest covers only named fields.
fn subsets3(
    name: Option<String>,
    description: Option<String>,
    classification: Option<u8>,
) -> Vec<KbFields> {
    let mut out = Vec::new();
    for mask in 0..8u8 {
        out.push((
            if mask & 1 != 0 { name.clone() } else { None },
            if mask & 2 != 0 {
                description.clone()
            } else {
                None
            },
            if mask & 4 != 0 { classification } else { None },
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timestamps_parse_in_utc() {
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_rfc3339_ms("2026-11-30T08:00:00.250Z"),
            Some(1_796_025_600_250)
        );
        assert_eq!(
            parse_rfc3339_ms("2026-11-30T09:00:00+01:00"),
            parse_rfc3339_ms("2026-11-30T08:00:00Z")
        );
        assert_eq!(parse_rfc3339_ms("yesterday"), None);
    }
}
