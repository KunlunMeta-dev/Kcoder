ALTER TABLE knowledge_page_revisions ADD COLUMN meta_json TEXT;
CREATE TABLE knowledge_page_conflicts (
    library_id TEXT NOT NULL,
    conflict_id TEXT NOT NULL,
    page_id TEXT NOT NULL,
    recorded_revision TEXT NOT NULL,
    job_id TEXT NOT NULL,
    batch INTEGER NOT NULL CHECK(batch >= 0),
    conflict_type TEXT NOT NULL CHECK(conflict_type IN ('human_conclusion','opinion','fact')),
    severity TEXT NOT NULL CHECK(severity IN ('high','medium','low')),
    anchor TEXT NOT NULL,
    description TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY(library_id,conflict_id)
);
CREATE INDEX knowledge_page_conflicts_page ON knowledge_page_conflicts(library_id,page_id);
CREATE TABLE knowledge_conflict_placements (
    library_id TEXT NOT NULL,
    conflict_id TEXT NOT NULL,
    page_id TEXT NOT NULL,
    revision_id TEXT NOT NULL,
    first_line INTEGER NOT NULL CHECK(first_line >= 1),
    last_line INTEGER NOT NULL CHECK(last_line >= first_line),
    PRIMARY KEY(library_id,conflict_id,revision_id)
);
CREATE INDEX knowledge_conflict_placements_revision ON knowledge_conflict_placements(library_id,page_id,revision_id);
CREATE TABLE knowledge_conflict_decisions (
    library_id TEXT NOT NULL,
    decision_id TEXT NOT NULL,
    conflict_id TEXT NOT NULL,
    revision_id TEXT NOT NULL,
    decision TEXT NOT NULL CHECK(decision IN ('resolved','dismissed')),
    request_key TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY(library_id,decision_id),
    UNIQUE(library_id,request_key)
);
CREATE INDEX knowledge_conflict_decisions_conflict ON knowledge_conflict_decisions(library_id,conflict_id);
