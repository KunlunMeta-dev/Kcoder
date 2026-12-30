use super::*;
use crate::{KnowledgeCatalog, KnowledgeScope, objects::ObjectStore};
use rusqlite::params;
use std::path::Path;

fn install_released_fixture_schema(db: &Connection, version: usize) -> Result<()> {
    for sql in &STEPS[..version] {
        db.execute_batch(sql)?;
    }
    db.pragma_update(None, "user_version", version)?;
    Ok(())
}

pub(crate) struct ReleasedWikiFixture {
    pub(crate) connection: Connection,
    pub(crate) library_id: String,
    pub(crate) source_id: String,
    objects: ObjectStore,
    version: usize,
}

impl ReleasedWikiFixture {
    pub(crate) fn new(path: &Path, version: usize, scope: &KnowledgeScope) -> Result<Self> {
        let connection = Connection::open(path)?;
        install_released_fixture_schema(&connection, version)?;
        let library_id = uuid::Uuid::new_v4().to_string();
        connection.execute(
            "INSERT INTO libraries(id,principal,target,name,purpose,request_key)
             VALUES(?1,?2,?3,'Wiki','','create')",
            params![library_id, scope.principal, scope.target],
        )?;
        Ok(Self {
            connection,
            library_id,
            source_id: uuid::Uuid::new_v4().to_string(),
            objects: ObjectStore::open(path.with_extension("objects"))?,
            version,
        })
    }

    pub(crate) fn insert_text_revision(&mut self, request_key: &str, text: &str) -> Result<String> {
        let revision = uuid::Uuid::new_v4().to_string();
        let hash = self.objects.put(&self.library_id, text)?;
        let transaction = self.connection.transaction()?;
        transaction.execute(
            "INSERT INTO knowledge_sources(library_id,source_id,revision_id,request_key,title,body_hash)
             VALUES(?1,?2,?3,?4,'Source',?5)",
            params![self.library_id, self.source_id, revision, request_key, hash],
        )?;
        transaction.execute(
            "INSERT INTO knowledge_chunks(library_id,source_id,revision_id,chunk_id,ordinal,first_line,last_line,text)
             VALUES(?1,?2,?3,'chunk-1',1,1,1,?4)",
            params![self.library_id, self.source_id, revision, text],
        )?;
        if self.version >= 12 {
            transaction.execute(
                "INSERT INTO knowledge_source_lifecycle(library_id,source_id,current_revision)
                 VALUES(?1,?2,?3) ON CONFLICT(library_id,source_id)
                 DO UPDATE SET current_revision=excluded.current_revision",
                params![self.library_id, self.source_id, revision],
            )?;
        }
        transaction.commit()?;
        Ok(revision)
    }
}

#[test]
fn version_eleven_migration_selects_last_source_revision_without_erasing_history() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let path = temp.path().join("migration.sqlite");
    let owner = KnowledgeScope::from_authenticated_host("alice", "local")?;
    let mut legacy = ReleasedWikiFixture::new(&path, 11, &owner)?;
    let first = legacy.insert_text_revision("original", "first")?;
    let newer = legacy.insert_text_revision("update", "second")?;
    let ReleasedWikiFixture {
        library_id,
        source_id,
        connection,
        ..
    } = legacy;
    drop(connection);

    let store = KnowledgeCatalog::open(&path)?;
    let status = store.source_status(&owner, &library_id, &source_id)?;
    assert_eq!(status.current_revision, newer);
    assert!(!status.removed);
    assert_eq!(store.list_sources(&owner, &library_id, None, 10)?.len(), 1);
    assert_eq!(
        store.read_source(&owner, &library_id, &source_id, &first)?,
        "first"
    );
    assert_eq!(
        store.read_source(&owner, &library_id, &source_id, &newer)?,
        "second"
    );
    Ok(())
}

#[test]
fn migration_keeps_existing_jobs_legacy_and_enables_only_new_jobs() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("wiki.db");
    let scope = KnowledgeScope::from_authenticated_host("owner", "local")?;
    let mut legacy = ReleasedWikiFixture::new(&path, 16, &scope)?;
    let revision = legacy.insert_text_revision("source", "Evidence")?;
    let ReleasedWikiFixture {
        library_id,
        source_id,
        connection,
        ..
    } = legacy;
    let old_id = uuid::Uuid::new_v4().to_string();
    connection.execute(
        "INSERT INTO knowledge_jobs(library_id,job_id,request_key,source_id,source_revision,recipe_key,language,status)
         VALUES(?1,?2,'old',?3,?4,'recipe','en','queued')",
        params![library_id, old_id, source_id, revision],
    )?;
    drop(connection);

    let mut store = KnowledgeCatalog::open(&path)?;
    assert!(!store.job_pipeline_enabled(&scope, &library_id, &old_id)?);
    assert!(
        store
            .read_job(&scope, &library_id, &old_id)?
            .pipeline
            .is_none()
    );
    let new = store.enqueue_ingest(
        &scope,
        &library_id,
        "new",
        &source_id,
        &revision,
        "new-recipe",
        "en",
    )?;
    assert!(store.job_pipeline_enabled(&scope, &library_id, &new.id)?);
    Ok(())
}

#[test]
fn every_released_schema_upgrades_and_preserves_library_data() {
    for version in 0..=SCHEMA_VERSION {
        let mut db = Connection::open_in_memory().unwrap();
        install_released_fixture_schema(&db, version as usize).unwrap();
        if version > 0 {
            db.execute("INSERT INTO libraries(id,principal,target,name,purpose,request_key) VALUES('kept','owner','target','name','purpose','request')", []).unwrap();
        }
        upgrade(&mut db).unwrap();
        let actual: i64 = db
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(actual, SCHEMA_VERSION);
        if version > 0 {
            let name: String = db
                .query_row("SELECT name FROM libraries WHERE id='kept'", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(name, "name");
        }
        let schema: String = db
            .query_row(
                "SELECT group_concat(sql) FROM (SELECT sql FROM sqlite_schema ORDER BY name)",
                [],
                |row| row.get(0),
            )
            .unwrap();
        upgrade(&mut db).unwrap();
        let reopened: String = db
            .query_row(
                "SELECT group_concat(sql) FROM (SELECT sql FROM sqlite_schema ORDER BY name)",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(reopened, schema);
    }
}

#[test]
fn failed_upgrade_rolls_back_all_steps_and_can_be_retried() {
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch(STEPS[0]).unwrap();
    db.pragma_update(None, "user_version", 1).unwrap();
    // Fail after v2 has created its virtual table, exercising multi-step rollback.
    db.execute_batch("CREATE TABLE knowledge_sources(block_upgrade INTEGER)")
        .unwrap();
    assert!(upgrade(&mut db).is_err());
    let version: i64 = db
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(version, 1);
    let fts_count: i64 = db
        .query_row(
            "SELECT count(*) FROM sqlite_schema WHERE name='knowledge_fts'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(fts_count, 0);
    db.execute_batch("DROP TABLE knowledge_sources").unwrap();
    upgrade(&mut db).unwrap();
}

#[test]
fn future_version_is_not_changed() {
    let mut db = Connection::open_in_memory().unwrap();
    db.pragma_update(None, "user_version", SCHEMA_VERSION + 1)
        .unwrap();
    assert!(upgrade(&mut db).is_err());
    let version: i64 = db
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION + 1);
}

#[test]
fn file_contract_upgrade_keeps_legacy_jobs_and_null_checkpoints_unchanged() {
    let mut db = Connection::open_in_memory().unwrap();
    install_released_fixture_schema(&db, 18).unwrap();
    db.execute("INSERT INTO libraries(id,principal,target,name,purpose,request_key) VALUES('l','owner','target','name','purpose','request')", []).unwrap();
    for (job, version, checkpoint) in [("v0", 0, None), ("v1", 1, Some("{}"))] {
        db.execute(
            "INSERT INTO knowledge_jobs(library_id,job_id,request_key,source_id,source_revision,recipe_key,language,status,pipeline_version,checkpoint_json) VALUES('l',?1,?1,'s','r','recipe','en','queued',?2,?3)",
            rusqlite::params![job, version, checkpoint],
        )
        .unwrap();
    }
    upgrade(&mut db).unwrap();
    type Row = (String, i64, Option<String>, Option<String>, Option<String>);
    let rows: Vec<Row> = db
        .prepare("SELECT job_id,pipeline_version,checkpoint_json,publication_json,notice_code FROM knowledge_jobs ORDER BY job_id")
        .unwrap()
        .query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?))
        })
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(
        rows,
        vec![
            ("v0".into(), 0, None, None, None),
            ("v1".into(), 1, Some("{}".into()), None, None)
        ]
    );
    for table in [
        "knowledge_tool_loop_steps",
        "knowledge_page_findings",
        "knowledge_pending_units",
        "knowledge_finding_decisions",
        "knowledge_job_outcomes",
        "knowledge_revision_assessments",
    ] {
        let count: i64 = db
            .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(count, 0);
    }
}
