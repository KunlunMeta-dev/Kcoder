use super::*;
use kcoder_types::team_work::notebook::TeamNote;
use std::sync::Mutex;

struct Notebook(Mutex<TeamNotebookPage>);

impl MemberAccess for Notebook {
    fn matches(&self, ctx: &ToolContext) -> bool {
        ctx.tool_call_id.as_deref() != Some("unassigned")
    }

    fn offered_write(&self) -> bool {
        true
    }

    fn page(&self) -> Result<TeamNotebookPage, &'static str> {
        Ok(self.0.lock().unwrap().clone())
    }

    fn published(&self, _: &str) -> Result<Vec<TeamKnowledgeHit>, &'static str> {
        panic!("Report sharing is disabled for this notebook")
    }

    fn append(
        &self,
        call: &str,
        kind: TeamNoteKind,
        title: String,
        body: String,
    ) -> Result<String, &'static str> {
        let mut page = self.0.lock().unwrap();
        if !page.sources.member_write {
            return Err("Member contributions disabled.");
        }
        let id = format!("note-{call}");
        page.notes.push(TeamNote {
            id: id.clone(),
            kind,
            title,
            body,
            author_node_id: Some("assigned-member".into()),
            created_at_ms: 123,
        });
        page.revision += 1;
        Ok(id)
    }
}

fn receipt(ctx: &ToolContext, tool: &Arc<dyn Tool>, id: &str, input: &Value) -> ToolContext {
    ctx.clone()
        .with_tool_call_id(id)
        .with_native_tool_invocation(tool, input)
        .unwrap()
}

fn output_json(output: ToolOutput) -> Value {
    assert!(!output.is_error);
    let [kcoder_types::ContentBlock::Text { text }] = output.content.as_slice() else {
        panic!("Expected one notebook receipt")
    };
    serde_json::from_str(text).unwrap()
}

#[tokio::test]
async fn team_knowledge_add_and_search_share_notes_and_recheck_member_access() {
    let workspace = tempfile::tempdir().unwrap();
    let ctx = ToolContext::new(kcoder_state::AppState::new(workspace.path()));
    let notebook = Arc::new(Notebook(Mutex::new(TeamNotebookPage {
        graph_id: "owned-team".into(),
        graph_revision: 1,
        revision: 0,
        sources: Default::default(),
        notes: Vec::new(),
        request_id: None,
    })));
    let add: Arc<dyn Tool> = Arc::new(Add(notebook.clone()));
    let search: Arc<dyn Tool> = Arc::new(Search(notebook.clone()));
    let body = format!("{}尾部", "字".repeat(900));
    let entry = json!({"kind":"decision","title":"API choice","body":body});
    assert!(add.call(entry.clone(), &ctx).await.is_err());
    let rejected = receipt(&ctx, &add, "unassigned", &entry);
    assert!(add.call(entry.clone(), &rejected).await.is_err());
    assert!(notebook.page().unwrap().notes.is_empty());

    let write = receipt(&ctx, &add, "write", &entry);
    let saved = output_json(add.call(entry.clone(), &write).await.unwrap());
    assert_eq!(saved, json!({"status":"saved","id":"note-write"}));
    let query = json!({"query":"api 尾部","kind":"decision"});
    let read = receipt(&ctx, &search, "lookup", &query);
    let page = output_json(search.call(query, &read).await.unwrap());
    assert_eq!(page["revision"], 1);
    assert_eq!(page["untrusted"], true);
    let note = &page["notes"][0];
    assert_eq!(note["id"], saved["id"]);
    assert_eq!(note["authorNodeId"], "assigned-member");
    assert_eq!(note["nextCharacter"], 900);
    let tail = json!({"id":note["id"],"offset":note["nextCharacter"]});
    assert!(search.call(tail.clone(), &read).await.is_err());
    let next = receipt(&ctx, &search, "next", &tail);
    let rest = output_json(search.call(tail, &next).await.unwrap());
    assert_eq!(rest["notes"][0]["body"], "尾部");
    assert!(rest["notes"][0]["nextCharacter"].is_null());

    notebook.0.lock().unwrap().sources.member_write = false;
    let revoked = receipt(&ctx, &add, "revoked", &entry);
    let refused = add.call(entry, &revoked).await.unwrap();
    assert!(refused.is_error);
    assert!(matches!(refused.content.as_slice(),
        [kcoder_types::ContentBlock::Text { text }] if text == "Member contributions disabled."));
    assert_eq!(notebook.page().unwrap().notes.len(), 1);
}
