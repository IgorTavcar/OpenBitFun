//! Resource metadata and the supported MCP Apps message methods.
use super::MCPService;
use serde::{Deserialize, Serialize};

pub async fn ensure_unscoped_host_mcp_access(
    manager: &super::MCPServerManager,
    server_id: &str,
) -> Result<(), String> {
    manager
        .server_available_for_context(server_id, None, false)
        .await
        .then_some(())
        .ok_or_else(|| "MCP server is unavailable in this product surface".to_string())
}

/// Content Security Policy configuration for MCP App UI (aligned with VSCode/MCP Apps spec).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct McpUiResourceCsp {
    /// Origins for network requests (fetch/XHR/WebSocket).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connect_domains: Option<Vec<String>>,
    /// Origins for static resources (scripts, images, styles, fonts).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_domains: Option<Vec<String>>,
    /// Origins for nested iframes (frame-src directive).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame_domains: Option<Vec<String>>,
    /// Allowed base URIs for the document (base-uri directive).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_uri_domains: Option<Vec<String>>,
}

/// Sandbox permissions requested by the UI resource (aligned with VSCode/MCP Apps spec).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct McpUiResourcePermissions {
    /// Request camera access.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub camera: Option<serde_json::Value>,
    /// Request microphone access.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub microphone: Option<serde_json::Value>,
    /// Request geolocation access.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub geolocation: Option<serde_json::Value>,
    /// Request clipboard write access.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clipboard_write: Option<serde_json::Value>,
}

/// Request to fetch MCP App UI resource (ui:// scheme).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchMCPAppResourceRequest {
    /// Authoritative MCP server ID for the tool/app.
    pub server_id: String,
    /// Full resource URI, e.g. "ui://my-server/widget"
    pub resource_uri: String,
}

/// Response containing MCP App UI resource content.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchMCPAppResourceResponse {
    pub contents: Vec<MCPAppResourceContent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MCPAppResourceContent {
    pub uri: String,
    /// Text content (for HTML, etc.). Omitted when resource has blob only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    /// Base64-encoded binary content (MCP spec). Used for video, images, etc.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blob: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    /// Content Security Policy configuration for MCP App UI.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub csp: Option<McpUiResourceCsp>,
    /// Sandbox permissions requested by the UI resource.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permissions: Option<McpUiResourcePermissions>,
}

pub async fn fetch_mcp_app_resource(
    mcp_service: &MCPService,
    request: FetchMCPAppResourceRequest,
) -> Result<FetchMCPAppResourceResponse, String> {
    if !request.resource_uri.starts_with("ui://") {
        return Err("Resource URI must use ui:// scheme".to_string());
    }

    let manager = mcp_service.server_manager();
    ensure_unscoped_host_mcp_access(&manager, &request.server_id).await?;
    let connection = manager
        .get_connection(&request.server_id)
        .await
        .ok_or_else(|| format!("MCP server not connected: {}", request.server_id))?;

    let result = connection
        .read_resource(&request.resource_uri)
        .await
        .map_err(|e| e.to_string())?;

    let contents = result
        .contents
        .into_iter()
        .map(|c| {
            // Extract CSP and permissions from _meta.ui (MCP Apps spec path)
            let (csp, permissions) = c
                .meta
                .as_ref()
                .and_then(|meta| meta.ui.as_ref())
                .map(|ui| {
                    let csp = ui.csp.as_ref().map(|core_csp| McpUiResourceCsp {
                        connect_domains: core_csp.connect_domains.clone(),
                        resource_domains: core_csp.resource_domains.clone(),
                        frame_domains: core_csp.frame_domains.clone(),
                        base_uri_domains: core_csp.base_uri_domains.clone(),
                    });
                    let permissions =
                        ui.permissions
                            .as_ref()
                            .map(|core_perm| McpUiResourcePermissions {
                                camera: core_perm.camera.clone(),
                                microphone: core_perm.microphone.clone(),
                                geolocation: core_perm.geolocation.clone(),
                                clipboard_write: core_perm.clipboard_write.clone(),
                            });
                    (csp, permissions)
                })
                .unwrap_or((None, None));
            MCPAppResourceContent {
                uri: c.uri,
                content: c.content,
                blob: c.blob,
                mime_type: c.mime_type,
                csp,
                permissions,
            }
        })
        .collect();

    Ok(FetchMCPAppResourceResponse { contents })
}

/// JSON-RPC message from MCP App iframe (guest) to be forwarded to MCP server or handled by host.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendMCPAppMessageRequest {
    pub server_id: String,
    /// JSON-RPC 2.0 request: { "jsonrpc": "2.0", "method": "...", "params": {...}, "id": ... }
    #[serde(flatten)]
    pub message: serde_json::Value,
}

/// Response is the JSON-RPC response to send back to the iframe (result or error).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendMCPAppMessageResponse {
    /// Full JSON-RPC 2.0 response object to postMessage back to iframe.
    #[serde(flatten)]
    pub response: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitMCPInteractionError {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitMCPInteractionResponseRequest {
    pub interaction_id: String,
    pub approve: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<SubmitMCPInteractionError>,
}

pub async fn send_mcp_app_message(
    mcp_service: &MCPService,
    request: SendMCPAppMessageRequest,
) -> Result<SendMCPAppMessageResponse, String> {
    let manager = mcp_service.server_manager();
    ensure_unscoped_host_mcp_access(&manager, &request.server_id).await?;
    let connection = manager
        .get_connection(&request.server_id)
        .await
        .ok_or_else(|| format!("MCP server not connected: {}", request.server_id))?;

    let msg = &request.message;
    let method = msg
        .get("method")
        .and_then(|m| m.as_str())
        .ok_or_else(|| "Missing method".to_string())?;
    let id = msg.get("id").cloned();
    let params = msg
        .get("params")
        .cloned()
        .unwrap_or(serde_json::Value::Null);

    let result_value: serde_json::Value = match method {
        "tools/call" => {
            let name = params
                .get("name")
                .and_then(|n| n.as_str())
                .ok_or_else(|| "tools/call: missing name".to_string())?;
            let arguments = params.get("arguments").cloned();
            let result = connection
                .call_tool(name, arguments)
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_value(result).map_err(|e| e.to_string())?
        }
        "resources/read" => {
            let uri = params
                .get("uri")
                .and_then(|u| u.as_str())
                .ok_or_else(|| "resources/read: missing uri".to_string())?;
            let result = connection
                .read_resource(uri)
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_value(result).map_err(|e| e.to_string())?
        }
        "ping" => {
            connection.ping().await.map_err(|e| e.to_string())?;
            serde_json::json!({})
        }
        _ => {
            let code = -32601;
            let error_msg = format!("Method not found: {}", method);
            let response = serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": code, "message": error_msg }
            });
            return Ok(SendMCPAppMessageResponse { response });
        }
    };

    let response = serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result_value
    });
    Ok(SendMCPAppMessageResponse { response })
}

pub async fn submit_mcp_interaction_response(
    mcp_service: &MCPService,
    request: SubmitMCPInteractionResponseRequest,
) -> Result<(), String> {
    let error_message = request.error.as_ref().and_then(|e| e.message.clone());
    let error_code = request.error.as_ref().and_then(|e| e.code);
    let error_data = request.error.as_ref().and_then(|e| e.data.clone());

    mcp_service
        .server_manager()
        .submit_interaction_response(
            &request.interaction_id,
            request.approve,
            request.result,
            error_message,
            error_code,
            error_data,
        )
        .await
        .map_err(|e| e.to_string())?;

    Ok(())
}
