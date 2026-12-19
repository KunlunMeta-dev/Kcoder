//! Author KCoder tool plugins as Rust stdio executables.

use std::borrow::Cow;
use std::collections::{BTreeMap, btree_map::Entry};
use std::future::Future;
use std::pin::Pin;

use anyhow::Context;
use rmcp::handler::server::tool::{parse_json_object, schema_for_input};
use rmcp::handler::server::tool_name_validation::validate_and_warn_tool_name;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, Implementation, JsonObject, ListToolsResult,
    PaginatedRequestParams, ProtocolVersion, ServerCapabilities, ServerConfig, Tool,
};
use rmcp::schemars::JsonSchema;
use rmcp::service::{QuitReason, RequestContext};
use rmcp::{ErrorData, RoleServer, ServerHandler, ServiceExt};
use serde::de::DeserializeOwned;

pub use rmcp::model::{CallToolResult, ContentBlock};

const PROTOCOL_VERSION: ProtocolVersion = ProtocolVersion::V_2024_11_05;

type ToolFuture = Pin<Box<dyn Future<Output = Result<CallToolResult, ErrorData>> + Send>>;

struct RegisteredTool {
    definition: Tool,
    invoke: Box<dyn Fn(JsonObject) -> ToolFuture + Send + Sync>,
}

/// An error configuring the tool list before the plugin starts.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum RegistrationError {
    #[error("invalid MCP tool name {0:?}")]
    InvalidName(String),
    #[error("tool {0:?} is already registered")]
    DuplicateTool(String),
    #[error("invalid input schema for tool {name:?}: {reason}")]
    InvalidInputSchema { name: String, reason: String },
}

/// A fixed set of typed tools served over KCoder's stdio MCP connection.
pub struct ToolPlugin {
    info: Implementation,
    tools: BTreeMap<String, RegisteredTool>,
}

impl ToolPlugin {
    /// Create an empty plugin with the implementation name and version announced to the host.
    pub fn new(name: impl Into<String>, version: impl Into<String>) -> Self {
        Self {
            info: Implementation::new(name, version),
            tools: BTreeMap::new(),
        }
    }

    /// Register an async handler. Derive `Deserialize` and `JsonSchema` on the input struct.
    /// Return [`CallToolResult::error`] for failures the tool caller can act on.
    pub fn register_tool<Args, Handler, HandlerFuture>(
        &mut self,
        name: impl Into<String>,
        description: impl Into<String>,
        handler: Handler,
    ) -> Result<(), RegistrationError>
    where
        Args: DeserializeOwned + JsonSchema + 'static,
        Handler: Fn(Args) -> HandlerFuture + Send + Sync + 'static,
        HandlerFuture: Future<Output = CallToolResult> + Send + 'static,
    {
        let name = name.into();
        if !validate_and_warn_tool_name(&name) {
            return Err(RegistrationError::InvalidName(name));
        }
        let entry = match self.tools.entry(name) {
            Entry::Vacant(entry) => entry,
            Entry::Occupied(entry) => {
                return Err(RegistrationError::DuplicateTool(entry.key().clone()));
            }
        };
        let input_schema =
            schema_for_input::<Args>().map_err(|reason| RegistrationError::InvalidInputSchema {
                name: entry.key().clone(),
                reason,
            })?;
        let definition = Tool::new(entry.key().clone(), description.into(), input_schema);
        let invoke = Box::new(move |arguments| -> ToolFuture {
            let arguments = parse_json_object(arguments);
            let future = arguments.map(&handler);
            Box::pin(async move { Ok(future?.await) })
        });
        entry.insert(RegisteredTool { definition, invoke });
        Ok(())
    }

    /// Serve the host until it closes the stdio connection. Write plugin logs to stderr.
    pub async fn serve_stdio(self) -> anyhow::Result<()> {
        let service = self
            .serve(rmcp::transport::stdio())
            .await
            .context("initialize the tool plugin")?;
        if let QuitReason::JoinError(error) = service.waiting().await? {
            return Err(error).context("run the tool plugin");
        }
        Ok(())
    }
}

impl ServerHandler for ToolPlugin {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_protocol_version(PROTOCOL_VERSION)
            .with_server_info(self.info.clone())
    }

    fn supported_protocol_versions(&self) -> Cow<'static, [ProtocolVersion]> {
        Cow::Borrowed(&[PROTOCOL_VERSION])
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let tools = self.tools.values().map(|tool| tool.definition.clone());
        Ok(ListToolsResult::with_all_items(tools.collect()))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let tool = self
            .tools
            .get(request.name.as_ref())
            .ok_or_else(|| ErrorData::invalid_params("unknown tool name", None))?;
        let result = (tool.invoke)(request.arguments.unwrap_or_default()).await?;
        Ok(result.into())
    }
}

#[cfg(test)]
mod tests;
