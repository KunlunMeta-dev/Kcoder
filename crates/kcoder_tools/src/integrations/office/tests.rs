//! Consumer tests only: these providers do not establish native authorization or generation.
use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
struct TestBackend {
    calls: AtomicUsize,
}

fn manifest(
    id: &str,
    title: &str,
    format: AgentResourceFormat,
    sources: &[AgentResourceRef],
) -> Value {
    json!({"manifest":{
        "schemaVersion":1, "id":id, "revision":1, "title":title, "format":format,
        "owner":{"accountId":"fixture", "targetId":"local", "workspaceId":null},
        "task":{"threadId":"thread", "turnId":"turn"}, "kind":"document",
        "bytes":64, "sha256":"a".repeat(64), "sourceRefs":sources, "createdAtMs":1,
        "verification":{
            "status":"pending", "readerStatus":"pending", "formulaCalculation":"not_applicable",
            "completedChecks":[], "pendingChecks":["reader"]
        }
    }})
}

#[async_trait]
impl OfficeToolBackend for TestBackend {
    fn source_revision(&self) -> &str {
        "fixture-native-component-revision"
    }
    async fn create_document(
        &self,
        specification: OfficeGenerationSpec,
        sources: Vec<AgentResourceRef>,
        original: Value,
        ctx: &ToolContext,
    ) -> Result<Value, ToolError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        assert_eq!(ctx.tool_call_id.as_deref(), Some("document"));
        assert_eq!(specification.kind, OfficeGenerationKind::Docx);
        assert_eq!(
            original["specification"]["paragraphs"][0]["text"],
            "Owned text"
        );
        assert_eq!(sources[0].id, "input");
        Ok(manifest(
            "report",
            &specification.title,
            AgentResourceFormat::Docx,
            &sources,
        ))
    }
    async fn create_card(
        &self,
        title: String,
        presentation: OfficeArtifactPresentation,
        sources: Vec<AgentResourceRef>,
        original: Value,
        ctx: &ToolContext,
    ) -> Result<Value, ToolError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        assert_eq!(ctx.tool_call_id.as_deref(), Some("card"));
        assert_eq!(original["presentation"], json!(presentation));
        assert_eq!(presentation.kind(), AgentOutputKind::Document);
        assert_eq!(sources[0].id, "report");
        Ok(manifest(
            "summary",
            &title,
            AgentResourceFormat::Json,
            &sources,
        ))
    }
    async fn read_input(
        &self,
        reference: OfficeArtifactRef,
        cursor: Option<String>,
        limit: usize,
        ctx: &ToolContext,
    ) -> Result<Value, ToolError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        assert_eq!(ctx.tool_call_id.as_deref(), Some("read"));
        assert_eq!(reference.id, "input");
        assert_eq!(reference.revision, 1);
        assert!(cursor.is_none());
        assert_eq!(limit, 1);
        Ok(json!({"chunks":[{"text":"Owned text"}],"complete":true}))
    }
    async fn export_artifact(
        &self,
        source: OfficeExportSource,
        reference: OfficeArtifactRef,
        format: AgentResourceFormat,
        ctx: &ToolContext,
    ) -> Result<Value, ToolError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        assert_eq!(ctx.tool_call_id.as_deref(), Some("export"));
        assert_eq!(source, OfficeExportSource::Artifact);
        assert_eq!(reference.id, "report");
        assert_eq!(reference.revision, 1);
        assert_eq!(format, AgentResourceFormat::Docx);
        Ok(json!({"exportId":"owned-export","reference":reference,"leaseRevision":"lease-1"}))
    }
    async fn read_data(
        &self,
        action: OfficeDataAction,
        reference: OfficeArtifactRef,
        query: Option<OfficeDatasetQuery>,
        ctx: &ToolContext,
    ) -> Result<Value, ToolError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        if action == OfficeDataAction::ReadManifest {
            assert_eq!(ctx.tool_call_id.as_deref(), Some("data"));
            assert_eq!(reference.id, "report");
            assert_eq!(reference.revision, 1);
            assert!(query.is_none());
            return Ok(json!({"artifactRef":reference,"title":"Owned report"}));
        }
        Ok(json!({"rows":[["x".repeat(40000)]],"totalRows":1,"numberText":[[null]]}))
    }
}
fn context() -> (tempfile::TempDir, ToolContext) {
    let root = tempfile::tempdir().unwrap();
    let state = kcoder_state::AppState::new(root.path());
    let ctx = ToolContext::new(state).with_tool_call_id("real-native-call-fixture");
    (root, ctx)
}

#[tokio::test]
async fn office_tools_dispatch_valid_inputs_and_preserve_artifact_references() {
    let (_root, ctx) = context();
    let backend = Arc::new(TestBackend {
        calls: AtomicUsize::new(0),
    });
    let output = |result: ToolOutput| -> Value {
        assert!(!result.is_error);
        let [kcoder_types::ContentBlock::Text { text }] = result.content.as_slice() else {
            panic!("Expected one JSON receipt");
        };
        serde_json::from_str(text).unwrap()
    };
    let read = OfficeReadTool::new(backend.clone()).unwrap();
    let document = OfficeDocumentTool::new(backend.clone()).unwrap();
    let data = OfficeDataTool::new(backend.clone()).unwrap();
    let card = OfficeCardTool::new(backend.clone()).unwrap();
    let export = OfficeExportTool::new(backend.clone()).unwrap();
    let call = |id: &str| ctx.clone().with_tool_call_id(id);
    let material = output(
        read.call(
            json!({"reference":{"id":"input","revision":1},"limit":1}),
            &call("read"),
        )
        .await
        .unwrap(),
    );
    assert_eq!(material["complete"], true);

    let request = json!({
        "specification":{"schemaVersion":1,"kind":"docx","title":"Owned report",
            "paragraphs":[{"text":material["chunks"][0]["text"]}]},
        "sourceRefs":[{"kind":"input","id":"input","revision":"1"}]
    });
    let report = output(document.call(request, &call("document")).await.unwrap());
    assert_eq!(report["artifactRef"], json!({"id":"report","revision":1}));
    assert_eq!(report["format"], "docx");
    assert_eq!(report["sourceRefs"][0]["id"], "input");
    assert_eq!(report["businessComplete"], false);
    assert!(report.get("owner").is_none());

    let lookup = json!({"action":"read_manifest","reference":report["artifactRef"]});
    let metadata = output(data.call(lookup, &call("data")).await.unwrap());
    assert_eq!(metadata["artifactRef"], report["artifactRef"]);
    let summary = json!({
        "title":"Summary", "presentation":{"kind":"document","paragraphs":[metadata["title"]]},
        "sourceRefs":[{"kind":"artifact","id":metadata["artifactRef"]["id"],"revision":"1"}]
    });
    let result = output(card.call(summary, &call("card")).await.unwrap());
    assert_eq!(result["artifactRef"]["id"], "summary");
    assert_eq!(result["verification"]["status"], "pending");
    assert_eq!(result["sourceRefs"][0]["id"], "report");

    let request =
        json!({"source":"artifact","reference":report["artifactRef"],"format":report["format"]});
    let receipt = output(export.call(request, &call("export")).await.unwrap());
    assert_eq!(receipt["exportId"], "owned-export");
    assert_eq!(receipt["reference"], report["artifactRef"]);
    assert_eq!(backend.calls.load(Ordering::SeqCst), 5);
}

#[tokio::test]
async fn model_arguments_cannot_replace_scope_or_supply_a_program() {
    let backend = Arc::new(TestBackend {
        calls: AtomicUsize::new(0),
    });
    let tool = OfficeDocumentTool::new(backend.clone()).unwrap();
    let (_root, ctx) = context();
    for field in ["scope", "task", "path", "program", "operationId"] {
        let mut input = json!({"specification":{"schemaVersion":1,"kind":"docx","title":"test","paragraphs":[]}});
        input[field] = json!("cannot-override-native-owner");
        assert!(matches!(
            tool.call(input, &ctx).await,
            Err(ToolError::InvalidInput(_))
        ));
    }
    assert_eq!(backend.calls.load(Ordering::SeqCst), 0);
    assert!(!tool.is_read_only());
    assert!(!tool.is_concurrency_safe(&json!({})));
}
#[tokio::test]
async fn unsupported_dates_and_layouts_fail_before_backend_side_effects() {
    let backend = Arc::new(TestBackend {
        calls: AtomicUsize::new(0),
    });
    let tool = OfficeDocumentTool::new(backend.clone()).unwrap();
    let (_root, ctx) = context();
    let input = json!({"specification":{"schemaVersion":1,"kind":"xlsx","title":"test","sheets":[{"name":"data","columns":[{"key":"date","title":"Date","type":"date"}],"rows":[["2026-02-30"]]}]}});
    assert!(matches!(
        tool.call(input, &ctx).await,
        Err(ToolError::InvalidInput(_))
    ));
    let input = json!({"specification":{"schemaVersion":1,"kind":"pptx","title":"test","slides":[{"title":"overflow","paragraphs":["长".repeat(401)]}]}});
    assert!(matches!(
        tool.call(input, &ctx).await,
        Err(ToolError::InvalidInput(_))
    ));
    assert_eq!(backend.calls.load(Ordering::SeqCst), 0);
}
#[tokio::test]
async fn oversized_native_data_is_referenced_instead_of_truncated_into_false_values() {
    let backend = Arc::new(TestBackend {
        calls: AtomicUsize::new(0),
    });
    let tool = OfficeDataTool::new(backend).unwrap();
    let (_root, ctx) = context();
    let output=tool.call(json!({"action":"page","reference":{"id":"actual-dataset","revision":1},"query":{"limit":10}}),&ctx).await.unwrap();
    let kcoder_types::ContentBlock::Text { text } = &output.content[0] else {
        panic!("text expected")
    };
    let value: Value = serde_json::from_str(text).unwrap();
    assert_eq!(value["modelPreviewRows"], 0);
    assert_eq!(value["availableRows"], 1);
    assert_eq!(value["reference"]["id"], "actual-dataset");
    assert_eq!(value["omittedFromModel"], true);
    assert!(text.len() < 1024);
    assert!(tool.is_read_only());
    assert!(!tool.is_concurrency_safe(&json!({})));
}
#[test]
fn schema_contains_full_office_shape_and_flat_scalar_cell_constraint() {
    let backend = Arc::new(TestBackend {
        calls: AtomicUsize::new(0),
    });
    let tool = OfficeDocumentTool::new(backend).unwrap();
    let schema = tool.input_schema();
    assert!(
        schema
            .pointer("/definitions/OfficeGenerationSpec")
            .is_some()
    );
    assert_eq!(
        schema
            .pointer("/definitions/OfficeSheetSpec/properties/rows/items/items/type")
            .unwrap(),
        &json!(["string", "number", "boolean", "null"])
    );
    assert!(
        !schema["properties"]
            .as_object()
            .unwrap()
            .contains_key("scope")
    );
}

#[tokio::test]
async fn model_cannot_publish_a_fake_native_operation_receipt() {
    let backend = Arc::new(TestBackend {
        calls: AtomicUsize::new(0),
    });
    let tool = OfficeCardTool::new(backend.clone()).unwrap();
    let (_root, ctx) = context();
    let input = json!({"title":"fake approval","presentation":{"kind":"operation_receipt","operationId":"invented","phase":"completed","detail":"model claim"}});
    assert!(matches!(
        tool.call(input, &ctx).await,
        Err(ToolError::InvalidInput(_))
    ));
    assert_eq!(backend.calls.load(Ordering::SeqCst), 0);
}
