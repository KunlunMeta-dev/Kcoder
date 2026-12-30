//! Allow-listed account and management endpoints; callers cannot supply a URL, headers or verb.
use super::{CallKind, KunlunKbAdapter, RequestScope, map_error};
use crate::error::{SourceResult, incompatible, invalid_request};
use crate::service::require_id;
use crate::transport::{HttpRequest, StreamOpen, WriteIdentity};
use kcoder_types::knowledge_hub::{
    KnowledgeHubChatSession, KnowledgeHubConsoleAction as Action,
    KnowledgeHubConsoleParams as Params,
};
use reqwest::Method;
use serde_json::{Value, json};
use std::time::Duration;

const MODELS: &str = "/api/v1/models";
const USERS: &str = "/api/v1/admin/users";
const WORKSPACES: &str = "/api/v1/workspaces";
const DEPARTMENTS: &str = "/api/v1/departments";
const KBS: &str = "/api/v1/knowledge-bases";
const MODEL_FIELDS: &[&str] = &[
    "name",
    "type",
    "provider",
    "model",
    "baseUrl",
    "apiKey",
    "dimension",
    "contextWindow",
    "supportsVision",
    "isDefault",
    "extra",
];

fn route(p: &Params) -> SourceResult<HttpRequest<'_>> {
    use Action::*;
    let mut keys = Vec::new();
    let mut id = |field: &'static str| -> SourceResult<&str> {
        keys.push(field);
        let value = p
            .input
            .get(field)
            .and_then(Value::as_str)
            .ok_or_else(|| invalid_request("missing resource ID"))?;
        require_id(value, field)?;
        Ok(value)
    };
    let workspace = || {
        p.workspace_id
            .as_deref()
            .ok_or_else(|| invalid_request("missing workspace"))
    };
    let (verb, path, segments, fields): (Method, &'static str, Vec<&str>, &[&str]) = match p.action
    {
        Account => (Method::GET, "/api/v1/auth/me", vec![], &[]),
        UpdateAccount => (
            Method::PATCH,
            "/api/v1/auth/me",
            vec![],
            &["displayName", "defaultWorkspaceId"],
        ),
        ChangePassword => (
            Method::POST,
            "/api/v1/auth/password",
            vec![],
            &["currentPassword", "newPassword"],
        ),
        Sessions => (Method::GET, "/api/v1/auth/sessions", vec![], &[]),
        RevokeSession => (
            Method::DELETE,
            "/api/v1/auth/sessions",
            vec![id("sessionId")?],
            &[],
        ),
        Workspaces => (Method::GET, WORKSPACES, vec![], &[]),
        CreateWorkspace => (
            Method::POST,
            WORKSPACES,
            vec![],
            &["name", "description", "ownerId"],
        ),
        UpdateWorkspace => (
            Method::PATCH,
            WORKSPACES,
            vec![workspace()?],
            &["name", "description"],
        ),
        DeleteWorkspace => (Method::DELETE, WORKSPACES, vec![workspace()?], &[]),
        WorkspaceMembers => (Method::GET, WORKSPACES, vec![workspace()?, "members"], &[]),
        SetWorkspaceMember => (
            Method::PUT,
            WORKSPACES,
            vec![workspace()?, "members", id("userId")?],
            &["role"],
        ),
        RemoveWorkspaceMember => (
            Method::DELETE,
            WORKSPACES,
            vec![workspace()?, "members", id("userId")?],
            &[],
        ),
        Departments => (Method::GET, DEPARTMENTS, vec![], &[]),
        CreateDepartment => (Method::POST, DEPARTMENTS, vec![], &["name", "parentId"]),
        UpdateDepartment => (
            Method::PATCH,
            DEPARTMENTS,
            vec![id("departmentId")?],
            &["name", "parentId"],
        ),
        DeleteDepartment => (Method::DELETE, DEPARTMENTS, vec![id("departmentId")?], &[]),
        DepartmentMembers => (
            Method::GET,
            DEPARTMENTS,
            vec![id("departmentId")?, "members"],
            &[],
        ),
        SetDepartmentMember => (
            Method::PUT,
            DEPARTMENTS,
            vec![id("departmentId")?, "members", id("userId")?],
            &["position", "primary"],
        ),
        RemoveDepartmentMember => (
            Method::DELETE,
            DEPARTMENTS,
            vec![id("departmentId")?, "members", id("userId")?],
            &[],
        ),
        Users => (Method::GET, USERS, vec![], &[]),
        User => (Method::GET, USERS, vec![id("userId")?], &[]),
        CreateUser => (
            Method::POST,
            USERS,
            vec![],
            &[
                "username",
                "email",
                "password",
                "displayName",
                "role",
                "clearance",
                "workspaces",
            ],
        ),
        UpdateUser => (
            Method::PATCH,
            USERS,
            vec![id("userId")?],
            &["email", "displayName", "role", "clearance", "disabled"],
        ),
        DeleteUser => (Method::DELETE, USERS, vec![id("userId")?], &[]),
        UnlockUser => (Method::POST, USERS, vec![id("userId")?, "unlock"], &[]),
        ResetPassword => (
            Method::POST,
            USERS,
            vec![id("userId")?, "password"],
            &["newPassword", "temporary", "generate"],
        ),
        Models => (Method::GET, MODELS, vec![], &[]),
        ModelProviders => (Method::GET, MODELS, vec!["providers"], &[]),
        CreateModel => (Method::POST, MODELS, vec![], MODEL_FIELDS),
        UpdateModel => (Method::PATCH, MODELS, vec![id("modelId")?], MODEL_FIELDS),
        DeleteModel => (Method::DELETE, MODELS, vec![id("modelId")?], &[]),
        TestModel => (
            Method::POST,
            MODELS,
            vec![id("modelId")?, "test"],
            MODEL_FIELDS,
        ),
        TestModelDraft => (Method::POST, MODELS, vec!["test"], MODEL_FIELDS),
        Grants => (Method::GET, KBS, vec![id("kbId")?, "grants"], &[]),
        SetGrant => (
            Method::PUT,
            KBS,
            vec![id("kbId")?, "grants"],
            &["subjectId", "subjectType", "role", "includeSubtree"],
        ),
        RemoveGrant => (
            Method::DELETE,
            KBS,
            vec![id("kbId")?, "grants", id("grantId")?],
            &[],
        ),
        EffectiveAccess => (Method::GET, KBS, vec![id("kbId")?, "effective-access"], &[]),
        KbPolicy => (Method::GET, KBS, vec![id("kbId")?], &[]),
        UpdateKbPolicy => (
            Method::PATCH,
            KBS,
            vec![id("kbId")?],
            &[
                "departmentId",
                "memberAccess",
                "headAccess",
                "embeddingModelId",
                "chatModelId",
                "rerankModelId",
                "vlm",
            ],
        ),
        System => (Method::GET, "/api/v1/admin/system", vec![], &[]),
        Audit => (Method::GET, "/api/v1/admin/audit-logs", vec![], &[]),
        UpdateSession => (
            Method::PATCH,
            "/api/v1/sessions",
            vec![id("sessionId")?],
            &["title", "chatModelId", "knowledgeBaseIds"],
        ),
        Download => return Err(invalid_request("use the document stream")),
    };
    let mut request = HttpRequest::get(path);
    request.method = verb;
    request.segments = segments;
    if !fields.is_empty() && (p.action != TestModel || p.input.contains_key("body")) {
        keys.push("body");
        let body = p
            .input
            .get("body")
            .and_then(Value::as_object)
            .ok_or_else(|| invalid_request("missing request body"))?;
        if body.is_empty() || body.keys().any(|field| !fields.contains(&field.as_str())) {
            return Err(invalid_request("unsupported management field"));
        }
        if p.action == UpdateKbPolicy
            && let Some(value) = body.get("vlm")
        {
            let vlm = value
                .as_object()
                .ok_or_else(|| invalid_request("invalid image model settings"))?;
            if vlm
                .keys()
                .any(|k| !matches!(k.as_str(), "enabled" | "modelId"))
                || !value["enabled"].is_boolean()
            {
                return Err(invalid_request("invalid image model settings"));
            }
            if value["enabled"] == true || !value["modelId"].is_null() {
                require_id(value["modelId"].as_str().unwrap_or_default(), "modelId")?;
            }
        }
        request.body = Some(Value::Object(body.clone()));
    }
    let query: &[&'static str] = match p.action {
        Users => &["limit", "cursor", "q", "role", "disabled"],
        WorkspaceMembers => &["limit", "cursor", "q"],
        DepartmentMembers => &["limit", "cursor", "includeSubtree"],
        Models => &["type"],
        EffectiveAccess => &["userId"],
        Audit => &[
            "cursor",
            "limit",
            "action",
            "actorId",
            "workspaceId",
            "since",
            "until",
        ],
        _ => &[],
    };
    for &key in query {
        if let Some(value) = p.input.get(key) {
            keys.push(key);
            let value = match value {
                Value::String(v) if v.len() <= 1024 && !v.chars().any(char::is_control) => {
                    v.clone()
                }
                Value::Bool(_) | Value::Number(_) => value.to_string(),
                _ => return Err(invalid_request("invalid filter")),
            };
            request = request.query(key, Some(value));
        }
    }
    if p.action == EffectiveAccess {
        require_id(
            p.input
                .get("userId")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            "userId",
        )?;
    }
    if p.input.keys().any(|key| !keys.contains(&key.as_str())) {
        return Err(invalid_request("unexpected management parameter"));
    }
    if let Some(op) = &p.operation_id {
        request = request.identified(WriteIdentity {
            operation_id: op,
            idempotent: false,
        });
    }
    if matches!(p.action, TestModel | TestModelDraft) {
        request.timeout = Duration::from_secs(45);
    }
    request.max_body_bytes = 3 * 1024 * 1024;
    Ok(request)
}

fn select(value: &mut Value, allowed: &[&str]) {
    if let Some(fields) = value.as_object_mut() {
        fields.retain(|k, _| allowed.contains(&k.as_str()));
    }
}

// Never forward raw operational logs, endpoint diagnostics or provider error bodies.
fn project(action: Action, data: &mut Value) {
    use Action::*;
    match action {
        Audit | Sessions => {
            select(data, &["items", "nextCursor"]);
            if let Some(rows) = data["items"].as_array_mut() {
                for row in rows {
                    if action == Audit {
                        // Preserve all 64 bits across the JavaScript boundary.
                        if let Some(id) = row.get("id").and_then(Value::as_i64) {
                            row["id"] = Value::String(id.to_string());
                        }
                        select(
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
                                "workspaceId",
                            ],
                        );
                    } else {
                        select(row, &["id", "createdAt", "lastUsedAt", "current"]);
                    }
                }
            }
        }
        TestModel | TestModelDraft => {
            let failure = match data["message"].as_str() {
                Some("The model connection test timed out") => Some("timeout"),
                Some("The model endpoint rejected the credentials or access") => {
                    Some("accessDenied")
                }
                Some("The model endpoint or model was not found") => Some("notFound"),
                Some("Cannot reach the model endpoint") => Some("unreachable"),
                Some("The model returned vectors of a different dimension than configured") => {
                    Some("dimensionMismatch")
                }
                Some("The vision model returned no text for the test image") => Some("emptyVision"),
                _ => None,
            };
            select(data, &["ok", "latencyMs", "dimension"]);
            if data["ok"] == false
                && let Some(reason) = failure
            {
                data["failure"] = json!(reason);
            }
        }
        System => {
            select(
                data,
                &[
                    "version",
                    "database",
                    "queue",
                    "docreader",
                    "storage",
                    "limits",
                    "supportedFileTypes",
                ],
            );
            for (field, allowed) in [
                ("database", &["ok"][..]),
                (
                    "queue",
                    &["ok", "mode", "pending", "active", "failed", "deadLetters"],
                ),
                ("docreader", &["ok", "configured"]),
                ("storage", &["ok", "kind"]),
                (
                    "limits",
                    &["maxUploadBytes", "maxSearchTopK", "maxPageSize"],
                ),
            ] {
                if let Some(value) = data.get_mut(field) {
                    select(value, allowed)
                }
            }
        }
        _ => {}
    }
}

fn clean(value: &mut Value) {
    match value {
        Value::Array(rows) => rows.iter_mut().for_each(clean),
        Value::Object(fields) => {
            fields.retain(|key, _| {
                !matches!(
                    key.to_ascii_lowercase().replace(['_', '-'], "").as_str(),
                    "password"
                        | "passwordhash"
                        | "newpassword"
                        | "currentpassword"
                        | "temporarypassword"
                        | "token"
                        | "accesstoken"
                        | "refreshtoken"
                        | "authorization"
                        | "apikey"
                        | "encryptedapikey"
                        | "secret"
                        | "clientsecret"
                )
            });
            fields.values_mut().for_each(clean);
        }
        _ => {}
    }
}

impl KunlunKbAdapter {
    pub(super) async fn console_request(
        &self,
        scope: RequestScope<'_>,
        p: &Params,
    ) -> SourceResult<Value> {
        use Action::*;
        let request = route(p)?;
        let response = self.http.send(Self::scoped(request, scope)).await?;
        if !(200..300).contains(&response.status) {
            let mut error = map_error(&response, "console", CallKind::Authenticated);
            // Never retain an arbitrary upstream error from a credential-bearing operation.
            if !p.action.is_read() {
                error.message = "The knowledge server rejected the operation".into();
                error.upstream_code = None;
                error.request_id = None;
            }
            return Err(error);
        }
        let malformed = || incompatible("console", "invalid knowledge server response");
        if response.status == 204 {
            if p.action == ResetPassword && p.input["body"]["generate"] == true {
                return Err(malformed());
            }
            return match p.action {
                ChangePassword
                | RevokeSession
                | DeleteWorkspace
                | SetWorkspaceMember
                | RemoveWorkspaceMember
                | DeleteDepartment
                | SetDepartmentMember
                | RemoveDepartmentMember
                | DeleteUser
                | UnlockUser
                | ResetPassword
                | DeleteModel
                | RemoveGrant => Ok(json!({})),
                _ => Err(malformed()),
            };
        }
        let mut data: Value = serde_json::from_slice(&response.body).map_err(|_| malformed())?;
        if !data.is_object() {
            return Err(malformed());
        }
        if p.action == KbPolicy {
            if data["id"] != p.input["kbId"]
                || data["workspaceId"].as_str() != scope.workspace_id
                || scope.workspace_id.is_none()
            {
                return Err(malformed());
            }
            if data["access"]["canManage"] != true {
                return Err(super::source_error(
                    super::Code::Forbidden,
                    "Management permission is required",
                ));
            }
            let fields = [
                "departmentId",
                "memberAccess",
                "headAccess",
                "embeddingModelId",
                "chatModelId",
                "rerankModelId",
                "vlm",
                "embeddingLocked",
            ];
            data.as_object_mut()
                .ok_or_else(malformed)?
                .retain(|key, _| fields.contains(&key.as_str()));
            if let Some(vlm) = data.get_mut("vlm") {
                select(vlm, &["enabled", "modelId"]);
            }
            if !data["memberAccess"].is_string()
                || !data["headAccess"].is_string()
                || !data["embeddingLocked"].is_boolean()
            {
                return Err(malformed());
            }
            return Ok(data);
        }
        if matches!(p.action, UpdateSession) {
            let wire: super::chat::WireSession =
                serde_json::from_value(data).map_err(|_| malformed())?;
            let session = KnowledgeHubChatSession::from(wire);
            if Some(session.workspace_id.as_str()) != scope.workspace_id
                || p.input["sessionId"] != session.id
            {
                return Err(malformed());
            }
            return serde_json::to_value(session).map_err(|_| malformed());
        }
        if matches!(p.action, ResetPassword) && p.input["body"]["generate"] == true {
            if data["mustChangePassword"] != true {
                return Err(malformed());
            }
            let password = data["temporaryPassword"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 1024)
                .ok_or_else(malformed)?;
            return Ok(json!({"temporaryPassword":password,"mustChangePassword":true}));
        }
        clean(&mut data);
        project(p.action, &mut data);
        let good = match p.action {
            Workspaces | Sessions | WorkspaceMembers | Departments | DepartmentMembers | Users
            | Models | ModelProviders | Grants | Audit => data["items"].is_array(),
            Account => data["user"]["id"].is_string() && data["workspaces"].is_array(),
            TestModel | TestModelDraft => data["ok"].is_boolean(),
            EffectiveAccess => data["userId"] == p.input["userId"] && data["canRead"].is_boolean(),
            System => {
                data["database"]["ok"].is_boolean()
                    && data["queue"].is_object()
                    && data["storage"].is_object()
            }
            UpdateKbPolicy => {
                data["id"] == p.input["kbId"] && data["workspaceId"].as_str() == scope.workspace_id
            }
            UpdateModel => data["id"] == p.input["modelId"],
            UpdateWorkspace => data["id"].as_str() == scope.workspace_id,
            UpdateDepartment => data["id"] == p.input["departmentId"],
            UpdateUser | User => data["id"] == p.input["userId"],
            _ => data["id"].is_string(),
        };
        if !good {
            return Err(malformed());
        }
        Ok(data)
    }

    pub(super) async fn open_download(
        &self,
        scope: RequestScope<'_>,
        id: &str,
    ) -> SourceResult<reqwest::Response> {
        let request = HttpRequest::get("/api/v1/documents")
            .segment(id)
            .segment("download");
        match self
            .http
            .open_body(Self::scoped(request, scope), true)
            .await?
        {
            StreamOpen::Streaming(response) => Ok(response),
            StreamOpen::Answered(response) => {
                Err(map_error(&response, "download", CallKind::Authenticated))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_test_failure_only_exposes_known_categories() {
        let mut data = json!({"ok":false,"message":"The model endpoint rejected the credentials or access","requestId":"internal"});
        project(Action::TestModel, &mut data);
        assert_eq!(data, json!({"ok":false,"failure":"accessDenied"}));
        let mut unknown = json!({"ok":false,"message":"private model response","failure":"server-selected","latencyMs":4});
        project(Action::TestModelDraft, &mut unknown);
        assert_eq!(unknown, json!({"ok":false,"latencyMs":4}));
    }

    #[test]
    fn audit_projection_preserves_integer_keys_and_omits_internal_metadata() {
        let mut page = json!({"items":[
            {"id":9007199254740993_i64, "action":"kb.updated", "details":{"x":1}, "ip":"internal"},
            {"id":"legacy", "action":"login", "userAgent":"internal"}
        ], "nextCursor":"next"});
        project(Action::Audit, &mut page);
        assert_eq!(
            page,
            json!({"items":[
            {"id":"9007199254740993", "action":"kb.updated"},
            {"id":"legacy", "action":"login"}
        ],"nextCursor":"next"})
        );
    }
}
