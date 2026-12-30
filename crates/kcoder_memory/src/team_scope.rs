//! A short-lived index of authorized references. Text never lives in this
//! cache. Recalling and opening evidence both require new target observations.
use kcoder_types::team_work::library::{TeamAudience, TeamCitation, TeamKnowledgeHit};
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};

pub struct TeamIndex {
    scope: TeamAudience,
    revisions: BTreeMap<String, u64>,
}
impl TeamIndex {
    pub fn capture<'a>(
        scope: TeamAudience,
        rows: impl IntoIterator<Item = &'a TeamCitation>,
    ) -> Self {
        let revisions = rows
            .into_iter()
            .filter(|c| c.spec.audience == scope && c.spec.valid())
            .map(|c| (c.id.clone(), c.source_revision))
            .collect();
        Self { scope, revisions }
    }
    pub fn keys(&self) -> BTreeSet<String> {
        self.revisions.keys().cloned().collect()
    }

    /// Consume fresh, authorized target observations only. A conflict is a
    /// prompt for human comparison, never a vote for the newer statement.
    pub fn lookup(
        &self,
        mut observations: Vec<TeamKnowledgeHit>,
        now: u64,
        query: &str,
        evidence: Option<&str>,
    ) -> Vec<TeamKnowledgeHit> {
        let mut unique = BTreeSet::new();
        observations.retain(|h| {
            let c = &h.citation;
            self.revisions.get(&c.id) == Some(&c.source_revision)
                && c.spec.audience == self.scope
                && c.spec.valid()
                && c.granted_at <= now
                && now < c.expires_at
                && c.expires_at.checked_sub(c.granted_at) == Some(u64::from(c.spec.days) * 86400)
                && !h.text.trim().is_empty()
                && h.text.len() <= kcoder_types::team_work::MAX_REPORT_BYTES
                && unique.insert(c.id.clone())
        });
        let group = |c: &TeamCitation| (c.spec.topic.to_lowercase(), c.spec.version.clone());
        let mut findings: BTreeMap<_, BTreeSet<String>> = BTreeMap::new();
        for row in &observations {
            findings
                .entry(group(&row.citation))
                .or_default()
                .insert(row.text.trim().into());
        }
        let term = query.trim().to_lowercase();
        let mut hits = vec![];
        for mut row in observations {
            let c = &row.citation;
            row.conflicting = findings
                .get(&group(c))
                .is_some_and(|values| values.len() > 1);
            if let Some(key) = evidence {
                if c.id == key {
                    return vec![row];
                }
                continue;
            }
            let topic = c.spec.topic.to_lowercase();
            let relevance = if term.is_empty() {
                0
            } else if topic == term {
                3
            } else if topic.contains(&term) || c.spec.version.to_lowercase().contains(&term) {
                2
            } else if row.text.to_lowercase().contains(&term) {
                1
            } else {
                continue;
            };
            if row.text.chars().count() > 160 {
                row.text = row
                    .text
                    .chars()
                    .take(159)
                    .chain(std::iter::once('…'))
                    .collect();
            }
            hits.push((
                (Reverse(relevance), Reverse(c.granted_at), c.id.clone()),
                row,
            ));
        }
        hits.sort_by(|a, b| a.0.cmp(&b.0));
        hits.into_iter().map(|(_, hit)| hit).collect()
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use kcoder_types::team_work::library::TeamShareSpec;
    fn hit(n: char, text: &str, version: &str) -> TeamKnowledgeHit {
        TeamKnowledgeHit {
            citation: TeamCitation {
                id: n.to_string().repeat(64),
                graph_id: "origin".into(),
                source_revision: 4,
                work_id: "work".into(),
                thread_id: "original".into(),
                node_id: n.to_string(),
                attempt_id: format!("try-{n}"),
                result_id: "f".repeat(64),
                author: "account".into(),
                granted_at: 10,
                expires_at: 86410,
                spec: TeamShareSpec {
                    audience: TeamAudience::Team,
                    topic: "登录".into(),
                    version: version.into(),
                    days: 1,
                },
            },
            text: text.into(),
            conflicting: false,
        }
    }

    #[test]
    fn revoked_source_is_not_recalled_from_cache() {
        for scope in [
            TeamAudience::Personal,
            TeamAudience::Project,
            TeamAudience::Team,
        ] {
            let mut source = hit('a', "Private evidence", "v1");
            source.citation.spec.audience = scope;
            let index = TeamIndex::capture(scope, [&source.citation]);
            assert!(index.lookup(vec![], 20, "", None).is_empty());
            for now in [9, 86410, 86411] {
                assert!(index.lookup(vec![source.clone()], now, "", None).is_empty());
            }
            let mut changed = source.clone();
            changed.citation.source_revision += 1;
            assert!(
                index
                    .lookup(vec![changed], 20, "", Some(&source.citation.id))
                    .is_empty()
            );
            assert_eq!(index.lookup(vec![source], 20, "EVIDENCE", None).len(), 1);
        }
    }

    #[test]
    fn different_findings_remain_separate_and_only_visible_versions_affect_conflicts() {
        let a = hit('a', "first result", "v1");
        let b = hit('b', "second result", "v1");
        let newer = hit('c', "newer", "v2");
        let index = TeamIndex::capture(
            TeamAudience::Team,
            [&a.citation, &b.citation, &newer.citation],
        );
        let hits = index.lookup(vec![a.clone(), b.clone(), newer.clone()], 20, "登录", None);
        assert_eq!(hits.len(), 3);
        assert_eq!(hits.iter().filter(|h| h.conflicting).count(), 2);
        assert!(index.lookup(vec![a.clone(), b], 20, "first", None)[0].conflicting);
        assert!(!index.lookup(vec![a, newer], 20, "first", None)[0].conflicting);
    }

    #[test]
    fn excerpts_do_not_grant_the_right_to_reopen_private_evidence() {
        let row = hit('a', &"文".repeat(500), "v3");
        let key = row.citation.id.clone();
        let index = TeamIndex::capture(TeamAudience::Team, [&row.citation]);
        let excerpt = index.lookup(vec![row.clone()], 20, "登录", None);
        assert!(excerpt[0].text.chars().count() <= 160);
        assert_eq!(
            index.lookup(vec![row.clone()], 20, "", Some(&key))[0].text,
            row.text
        );
        assert!(index.lookup(vec![], 20, "", Some(&key)).is_empty());
    }
}
